import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  FactorySnapshotError,
  type FactorySnapshotsListByRunInput,
  type FactorySnapshotsListByRunResult,
  type FactorySnapshotsSetProjectConfigInput,
  type FactorySnapshotsSetProjectConfigResult,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import type { B2RpcSession } from "../../b2/ports/B2Gateways.ts";
import { SnapshotStorePort, type SnapshotStoreError } from "../../b2/ports/SnapshotStorePort.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";

/**
 * B2-1 WS RPC handler implementing `FACTORY_SNAPSHOT_WS_METHODS`:
 * - `factory.snapshots.listByRun`
 * - `factory.snapshots.setProjectConfig`
 */
export class SnapshotRpc extends Context.Service<
  SnapshotRpc,
  {
    readonly listSnapshotsByRun: (
      input: FactorySnapshotsListByRunInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactorySnapshotsListByRunResult, FactorySnapshotError>;
    readonly setSnapshotProjectConfig: (
      input: FactorySnapshotsSetProjectConfigInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactorySnapshotsSetProjectConfigResult, FactorySnapshotError>;
  }
>()("t3/factory/evidence/snapshots/SnapshotRpc") {}

const mapSnapshotError = (error: SnapshotStoreError): FactorySnapshotError => {
  switch (error.reason) {
    case "not_found":
      return new FactorySnapshotError({ reason: "not_found", message: error.message });
    case "bounds_reached":
      return new FactorySnapshotError({ reason: "bounds_reached", message: error.message });
    case "unknown_source":
      return new FactorySnapshotError({ reason: "unknown_source", message: error.message });
    case "invalid_config":
      return new FactorySnapshotError({ reason: "invalid_config", message: error.message });
    case "capture_disabled":
    case "store":
      return new FactorySnapshotError({ reason: "store", message: error.message });
  }
};

const make = Effect.gen(function* () {
  const store = yield* SnapshotStorePort;
  const identity = yield* SteeringIdentity.SteeringIdentity;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );

  const listSnapshotsByRun: SnapshotRpc["Service"]["listSnapshotsByRun"] = Effect.fn(
    "SnapshotRpc.listSnapshotsByRun",
  )(function* (input, session) {
    if (!session.scopes.includes(AuthOrchestrationReadScope)) {
      return yield* new FactorySnapshotError({
        reason: "not_permitted",
        message: "Authenticated session lacks orchestration read scope.",
      });
    }

    const projectRoles = yield* resolveProjectRoles();
    let actorId: Parameters<ProjectRolePort["Service"]["canAccessProject"]>[0]["actorId"] | null =
      null;
    if (Option.isSome(projectRoles)) {
      const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
        Effect.mapError(
          (error) =>
            new FactorySnapshotError({
              reason: "not_permitted",
              message: `Project role resolution failed: ${error.message}`,
            }),
        ),
      );
      if (Option.isNone(principalOpt)) {
        return yield* new FactorySnapshotError({
          reason: "not_permitted",
          message: "Authenticated session has no registered project principal.",
        });
      }
      actorId = principalOpt.value.actorId;
    }

    const result = yield* store
      .listByRun(input.runId, input.limit === undefined ? undefined : { limit: input.limit })
      .pipe(Effect.mapError(mapSnapshotError));

    // R2-S1-20: Authorize EVERY distinct projectId present in the run's snapshots (and config
    // fallback when empty) rather than checking only snapshots[0].
    if (Option.isSome(projectRoles) && actorId !== null) {
      const distinctProjectIds = new Set<ProjectId>();
      for (const snapshot of result.snapshots) {
        distinctProjectIds.add(snapshot.projectId);
      }
      if (distinctProjectIds.size === 0) {
        distinctProjectIds.add(result.config.projectId);
      }
      for (const projectId of distinctProjectIds) {
        const allowed = yield* projectRoles.value
          .canAccessProject({
            actorId,
            projectId,
            action: "read_snapshot",
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new FactorySnapshotError({
                  reason: "not_permitted",
                  message: `Project access check failed: ${error.message}`,
                }),
            ),
          );
        if (!allowed) {
          return yield* new FactorySnapshotError({
            reason: "not_permitted",
            message: `Principal ${actorId} is not permitted to view snapshots for project ${projectId}.`,
          });
        }
      }
    }

    return {
      snapshots: [...result.snapshots],
      usage: result.usage,
      config: result.config,
    };
  });

  const setSnapshotProjectConfig: SnapshotRpc["Service"]["setSnapshotProjectConfig"] = Effect.fn(
    "SnapshotRpc.setSnapshotProjectConfig",
  )(function* (input, session) {
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isSome(projectRoles)) {
      if (
        session.subject === MCP_CLIENT_SUBJECT ||
        !session.scopes.includes(AuthOrchestrationOperateScope)
      ) {
        return yield* new FactorySnapshotError({
          reason: "not_permitted",
          message: "Authenticated session is not permitted to modify snapshot project config.",
        });
      }
      const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
        Effect.mapError(
          (error) =>
            new FactorySnapshotError({
              reason: "not_permitted",
              message: `Principal resolution failed: ${error.message}`,
            }),
        ),
      );
      if (Option.isNone(principalOpt)) {
        return yield* new FactorySnapshotError({
          reason: "not_permitted",
          message: "Authenticated session is not mapped to a registered project principal.",
        });
      }
      const actor = principalOpt.value.actorId;
      const allowed = yield* projectRoles.value
        .canAccessProject({
          actorId: actor,
          projectId: input.projectId,
          action: "manage_fleet",
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new FactorySnapshotError({
                reason: "not_permitted",
                message: `Project access check failed: ${error.message}`,
              }),
          ),
        );
      if (!allowed) {
        return yield* new FactorySnapshotError({
          reason: "not_permitted",
          message: `Principal ${actor} is not permitted to modify snapshot config for project ${input.projectId}.`,
        });
      }
    } else if (identity.actorOf(session) === null) {
      return yield* new FactorySnapshotError({
        reason: "not_permitted",
        message: "Authenticated session is not permitted to modify snapshot project config.",
      });
    }
    const config = yield* store
      .setProjectCaptureEnabled({
        projectId: input.projectId,
        enabled: input.enabled,
        ...(input.maxFrames === undefined ? {} : { maxFrames: input.maxFrames }),
        ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
        ...(input.retentionDays === undefined ? {} : { retentionDays: input.retentionDays }),
        ...(input.samplerIntervalMs === undefined
          ? {}
          : { samplerIntervalMs: input.samplerIntervalMs }),
        ...(input.sensitivePatterns === undefined
          ? {}
          : { sensitivePatterns: input.sensitivePatterns }),
      })
      .pipe(Effect.mapError(mapSnapshotError));
    return { config };
  });

  return SnapshotRpc.of({
    listSnapshotsByRun,
    setSnapshotProjectConfig,
  });
});

export const layer = Layer.effect(SnapshotRpc, make);
