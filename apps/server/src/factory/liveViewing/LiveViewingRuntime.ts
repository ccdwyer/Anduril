import { serverValue } from "../ServerEnvironment.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import { OrgRolePolicyPort } from "../org/policies/OrgRolePolicyPort.ts";
import * as LiveViewingPolicyService from "./auth/LiveViewingPolicyService.ts";
import type { LiveViewingHttpGateway, LiveViewingRpcGateway } from "./ports/LiveViewingGateways.ts";
import type { LiveViewingPolicyPort } from "./ports/LiveViewingPolicyPort.ts";
import type { LiveViewingRelayPort } from "./ports/LiveViewingRelayPort.ts";
import type { LiveViewingStreamPort } from "./ports/LiveViewingStreamPort.ts";
import * as LiveViewingSessionManager from "./stream/LiveViewingSessionManager.ts";
import * as LiveViewingHttpHandler from "./transport/LiveViewingHttpHandler.ts";
import * as LiveViewingRelayService from "./transport/LiveViewingRelayService.ts";
import * as LiveViewingRpc from "./transport/LiveViewingRpc.ts";

export interface LiveViewingSessionPrunerOptions {
  /** Whether the periodic session stall/expiry pruner fiber runs automatically (default: true). */
  readonly enabled?: boolean;
  /** Interval between session evaluation & pruning passes in ms (default: 10_000). */
  readonly intervalMs?: number;
}

export interface LiveViewingRuntimeOptions {
  readonly policy?: LiveViewingPolicyService.LiveViewingPolicyServiceOptions;
  readonly relay?: LiveViewingRelayService.LiveViewingRelayServiceOptions;
  readonly sessionManager?: LiveViewingSessionManager.LiveViewingSessionManagerOptions;
  readonly rpc?: LiveViewingRpc.LiveViewingRpcOptions;
  readonly http?: LiveViewingHttpHandler.LiveViewingHttpHandlerOptions;
  readonly sessionPruner?: LiveViewingSessionPrunerOptions;
}

export const relayOptionsFromEnvironment = (
  env: NodeJS.ProcessEnv,
): LiveViewingRelayService.LiveViewingRelayServiceOptions => {
  const relayEndpointUrl = env.T3CODE_FACTORY_LIVE_VIEWING_RELAY_URL?.trim();
  const relayId = env.T3CODE_FACTORY_LIVE_VIEWING_RELAY_ID?.trim();
  const signingSecret = env.T3CODE_FACTORY_LIVE_VIEWING_RELAY_SECRET?.trim();
  if (!relayEndpointUrl || !relayId || !signingSecret) return {};
  const url = URL.parse(relayEndpointUrl);
  if (url?.protocol !== "https:" || url.username || url.password || url.hash) return {};
  return { relayEndpointUrl, relayId, signingSecret };
};

const forwardAmbientEnvironmentAuth = Layer.unwrap(
  Effect.serviceOption(EnvironmentAuth.EnvironmentAuth).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(EnvironmentAuth.EnvironmentAuth, opt.value) : Layer.empty,
    ),
  ),
);

const forwardAmbientOrgRolePolicy = Layer.unwrap(
  Effect.serviceOption(OrgRolePolicyPort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(OrgRolePolicyPort, opt.value) : Layer.empty,
    ),
  ),
);

const forwardAmbientProjectRoles = Layer.unwrap(
  Effect.serviceOption(ProjectRolePort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(ProjectRolePort, opt.value) : Layer.empty,
    ),
  ),
);

const forwardAmbientAuditLog = Layer.unwrap(
  Effect.serviceOption(AuditLogPort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(AuditLogPort, opt.value) : Layer.empty,
    ),
  ),
);

/**
 * Composes live `LV-1`..`LV-5` services with shared policy/session-manager/relay singletons so
 * revocations fan out synchronously and projects stay off by default (`LV-5`).
 */
export const layerWith = (
  options: LiveViewingRuntimeOptions = {},
): Layer.Layer<
  | LiveViewingPolicyService.LiveViewingPolicyService
  | LiveViewingPolicyPort
  | LiveViewingRelayPort
  | LiveViewingStreamPort
  | LiveViewingSessionManager.LiveViewingSessionManager
  | LiveViewingRpcGateway
  | LiveViewingHttpGateway,
  never,
  SqlClient.SqlClient
> => {
  const layerPolicy = (
    options.policy === undefined
      ? LiveViewingPolicyService.layer
      : LiveViewingPolicyService.layerWith(options.policy)
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        forwardAmbientOrgRolePolicy,
        forwardAmbientProjectRoles,
        forwardAmbientAuditLog,
      ),
    ),
  );

  const layerRelay =
    options.relay === undefined
      ? Layer.unwrap(
          Effect.sync(() =>
            LiveViewingRelayService.layerWith(
              relayOptionsFromEnvironment({
                T3CODE_FACTORY_LIVE_VIEWING_RELAY_SECRET: serverValue(
                  "T3CODE_FACTORY_LIVE_VIEWING_RELAY_SECRET",
                ),
                T3CODE_FACTORY_LIVE_VIEWING_RELAY_URL: serverValue(
                  "T3CODE_FACTORY_LIVE_VIEWING_RELAY_URL",
                ),
                T3CODE_FACTORY_LIVE_VIEWING_RELAY_ID: serverValue(
                  "T3CODE_FACTORY_LIVE_VIEWING_RELAY_ID",
                ),
              }),
            ),
          ),
        )
      : LiveViewingRelayService.layerWith(options.relay);

  const layerSessionManager = (
    options.sessionManager === undefined
      ? LiveViewingSessionManager.layer
      : LiveViewingSessionManager.layerWith(options.sessionManager)
  ).pipe(Layer.provide(Layer.mergeAll(layerPolicy, layerRelay)));

  const layerRpc = (
    options.rpc === undefined ? LiveViewingRpc.layer : LiveViewingRpc.layerWith(options.rpc)
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerPolicy,
        layerSessionManager,
        forwardAmbientOrgRolePolicy,
        forwardAmbientProjectRoles,
        forwardAmbientAuditLog,
      ),
    ),
  );

  // R2-S4-11 & R2-S4-18: Provide layerPolicy into layerHttp and default requirePayloadBytes: true.
  const layerHttp = (
    options.http === undefined
      ? LiveViewingHttpHandler.layer
      : LiveViewingHttpHandler.layerWith({
          ...options.http,
          requirePayloadBytes: options.http.requirePayloadBytes ?? true,
        })
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerPolicy,
        layerSessionManager,
        layerRelay,
        forwardAmbientOrgRolePolicy,
        forwardAmbientProjectRoles,
        forwardAmbientEnvironmentAuth,
      ),
    ),
  );

  // R2-S4-10: Periodic fiber evaluating active sessions for stall/expiry and pruning terminal sessions (every 10 s).
  const prunerEnabled = options.sessionPruner?.enabled ?? true;
  const prunerIntervalMs = Math.max(100, Math.trunc(options.sessionPruner?.intervalMs ?? 10_000));
  const layerSessionPruner = prunerEnabled
    ? Layer.effectDiscard(
        Effect.gen(function* () {
          const manager = yield* LiveViewingSessionManager.LiveViewingSessionManager;
          const pruneLoop = Effect.sleep(Duration.millis(prunerIntervalMs)).pipe(
            Effect.andThen(
              manager.evaluateAllSessionsAndPrune().pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning("factory.liveViewing.session-pruner-failed", { cause }),
                ),
                Effect.repeat(Schedule.spaced(Duration.millis(prunerIntervalMs))),
              ),
            ),
          );
          yield* Effect.forkScoped(pruneLoop);
        }),
      ).pipe(Layer.provide(layerSessionManager))
    : Layer.empty;

  return Layer.mergeAll(
    layerPolicy,
    layerRelay,
    layerSessionManager,
    layerRpc,
    layerHttp,
    layerSessionPruner,
  );
};

/**
 * Live Optional Release · Live Viewing runtime layer mounted in
 * `apps/server/src/orchestration-v2/runtimeLayer.ts`.
 */
export const layer: Layer.Layer<
  | LiveViewingPolicyService.LiveViewingPolicyService
  | LiveViewingPolicyPort
  | LiveViewingRelayPort
  | LiveViewingStreamPort
  | LiveViewingSessionManager.LiveViewingSessionManager
  | LiveViewingRpcGateway
  | LiveViewingHttpGateway,
  never,
  SqlClient.SqlClient
> = layerWith();
