import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import { AuditLogPort } from "../e/ports/AuditLogPort.ts";
import { OrgRolePolicyPort } from "../e/ports/OrgRolePolicyPort.ts";
import * as LiveViewingPolicyService from "./auth/LiveViewingPolicyService.ts";
import type { LiveViewingHttpGateway, LiveViewingRpcGateway } from "./ports/LiveViewingGateways.ts";
import type { LiveViewingPolicyPort } from "./ports/LiveViewingPolicyPort.ts";
import type { LiveViewingRelayPort } from "./ports/LiveViewingRelayPort.ts";
import type { LiveViewingStreamPort } from "./ports/LiveViewingStreamPort.ts";
import * as LiveViewingSessionManager from "./stream/LiveViewingSessionManager.ts";
import * as LiveViewingHttpHandler from "./transport/LiveViewingHttpHandler.ts";
import * as LiveViewingRelayService from "./transport/LiveViewingRelayService.ts";
import * as LiveViewingRpc from "./transport/LiveViewingRpc.ts";

export interface LiveViewingRuntimeOptions {
  readonly policy?: LiveViewingPolicyService.LiveViewingPolicyServiceOptions;
  readonly relay?: LiveViewingRelayService.LiveViewingRelayServiceOptions;
  readonly sessionManager?: LiveViewingSessionManager.LiveViewingSessionManagerOptions;
  readonly rpc?: LiveViewingRpc.LiveViewingRpcOptions;
  readonly http?: LiveViewingHttpHandler.LiveViewingHttpHandlerOptions;
}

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
      ? LiveViewingRelayService.layer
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
      ),
    ),
  );

  const layerHttp = (
    options.http === undefined
      ? LiveViewingHttpHandler.layer
      : LiveViewingHttpHandler.layerWith(options.http)
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerSessionManager,
        layerRelay,
        forwardAmbientOrgRolePolicy,
        forwardAmbientProjectRoles,
        forwardAmbientEnvironmentAuth,
      ),
    ),
  );

  return Layer.mergeAll(layerPolicy, layerRelay, layerSessionManager, layerRpc, layerHttp);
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
