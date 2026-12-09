import {
  FactorySnapshotError,
  type FactorySnapshotsListByRunInput,
  type FactorySnapshotsListByRunResult,
  type FactorySnapshotsSetProjectConfigInput,
  type FactorySnapshotsSetProjectConfigResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { B2RpcSession } from "../../b2/ports/B2Gateways.ts";
import { SnapshotStorePort, type SnapshotStoreError } from "../../b2/ports/SnapshotStorePort.ts";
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

  const listSnapshotsByRun: SnapshotRpc["Service"]["listSnapshotsByRun"] = Effect.fn(
    "SnapshotRpc.listSnapshotsByRun",
  )(function* (input, _session) {
    const result = yield* store
      .listByRun(input.runId, input.limit === undefined ? undefined : { limit: input.limit })
      .pipe(Effect.mapError(mapSnapshotError));
    return {
      snapshots: [...result.snapshots],
      usage: result.usage,
      config: result.config,
    };
  });

  const setSnapshotProjectConfig: SnapshotRpc["Service"]["setSnapshotProjectConfig"] = Effect.fn(
    "SnapshotRpc.setSnapshotProjectConfig",
  )(function* (input, session) {
    const actor = identity.actorOf(session);
    if (actor === null) {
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
