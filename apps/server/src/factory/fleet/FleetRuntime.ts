import { LOCAL_COORDINATOR_WORKER_ID } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import * as CheckpointRpc from "./checkpoints/CheckpointRpc.ts";
import * as CheckpointStore from "./checkpoints/CheckpointStore.ts";
import * as IsolationProbe from "./isolation/IsolationProbe.ts";
import * as LeaseFenceVerifier from "./leases/LeaseFenceVerifier.ts";
import * as LeaseStore from "./leases/LeaseStore.ts";
import * as FleetRegistryRpc from "./registry/FleetRegistryRpc.ts";
import * as WorkerAuthMiddleware from "./registry/WorkerAuthMiddleware.ts";
import * as WorkerHttpHandler from "./registry/WorkerHttpHandler.ts";
import * as WorkerRegistry from "./registry/WorkerRegistry.ts";
import * as FleetScheduler from "./scheduler/FleetScheduler.ts";
import * as SchedulerRpc from "./scheduler/SchedulerRpc.ts";
import * as WorkerAgent from "./worker/WorkerAgent.ts";
import * as ProjectAccessGuard from "../roles/ProjectAccessGuard.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import * as RolesRpc from "../roles/RolesRpc.ts";
import * as C1Gateways from "./FleetGateways.ts";

export interface C1LeaseReaperOptions {
  /** Whether the periodic expired lease & slot reaper runs automatically (default: true). */
  readonly enabled?: boolean;
  /** Interval between reaper passes in ms (default: 30_000). */
  readonly intervalMs?: number;
  /** Max age (ms) for abandoned scheduler queue entries before pruning (default: 5 minutes, N-4). */
  readonly staleQueueTtlMs?: number;
}

export interface C1RuntimeOptions {
  readonly stateDir?: string;
  readonly workerRegistry?: WorkerRegistry.WorkerRegistryOptions;
  readonly leaseStore?: LeaseStore.LeaseStoreOptions;
  readonly leaseFenceVerifier?: LeaseFenceVerifier.LeaseFenceVerifierOptions;
  readonly projectRoleStore?: ProjectRoleStore.ProjectRoleStoreOptions;
  readonly checkpointStore?: CheckpointStore.CheckpointStoreOptions;
  readonly isolationProbe?: IsolationProbe.IsolationProbeOptions;
  readonly workerAgent?: WorkerAgent.WorkerAgentOptions;
  readonly leaseReaper?: C1LeaseReaperOptions;
}

const layerRpcGateway = Layer.effect(
  C1Gateways.C1RpcGateway,
  Effect.gen(function* () {
    const fleetRegistry = yield* FleetRegistryRpc.FleetRegistryRpc;
    const roles = yield* RolesRpc.RolesRpc;
    const scheduler = yield* SchedulerRpc.SchedulerRpc;
    const checkpoints = yield* CheckpointRpc.CheckpointRpc;

    return C1Gateways.C1RpcGateway.of({
      listWorkers: fleetRegistry.listWorkers,
      enrollWorker: fleetRegistry.enrollWorker,
      updateLabels: fleetRegistry.updateLabels,
      drainWorker: fleetRegistry.drainWorker,
      resumeWorker: fleetRegistry.resumeWorker,
      revokeWorker: fleetRegistry.revokeWorker,
      listLeases: fleetRegistry.listLeases,
      registerCheck: fleetRegistry.registerCheck,
      reissueWorkerSetup: fleetRegistry.reissueWorkerSetup,
      removeCheck: fleetRegistry.removeCheck,
      setBuilder: fleetRegistry.setBuilder,
      setCheckRoute: fleetRegistry.setCheckRoute,
      listCheckScripts: fleetRegistry.listCheckScripts,
      getSchedulerState: scheduler.getSchedulerState,
      getRequestPlacement: scheduler.getRequestPlacement,
      whoami: roles.whoami,
      listProjectMembers: roles.listProjectMembers,
      setProjectRole: roles.setProjectRole,
      revokeProjectRole: roles.revokeProjectRole,
      listCheckpointsForRequest: checkpoints.listForRequest,
      getCheckpoint: checkpoints.getCheckpoint,
    });
  }),
);

/**
 * R2: Reads boot-time initial owner bootstrap configuration from environment variables
 * (`T3CODE_FACTORY_INITIAL_OWNER_SUBJECT`, optional `T3CODE_FACTORY_INITIAL_OWNER_ACTOR_ID`,
 * optional `T3CODE_FACTORY_INITIAL_OWNER_DISPLAY_NAME`). Applied strictly when zero principals
 * exist in `factory_project_principals`, and never permits `MCP_CLIENT_SUBJECT`.
 */
const resolveInitialOwnerFromEnv = (): ProjectRoleStore.BootstrapInitialOwnerInput | undefined => {
  const subject = process.env.T3CODE_FACTORY_INITIAL_OWNER_SUBJECT?.trim();
  if (subject === undefined || subject.length === 0) return undefined;
  const rawActorId = process.env.T3CODE_FACTORY_INITIAL_OWNER_ACTOR_ID?.trim();
  const rawDisplayName = process.env.T3CODE_FACTORY_INITIAL_OWNER_DISPLAY_NAME?.trim();
  return {
    subject,
    ...(rawActorId !== undefined && rawActorId.length > 0
      ? { actorId: SteeringAuthorId.make(rawActorId) }
      : {}),
    ...(rawDisplayName !== undefined && rawDisplayName.length > 0
      ? { displayName: rawDisplayName }
      : {}),
  };
};

// R2-S2-10: Persist worker signing key across restarts when ServerConfig / T3_FACTORY_STATE_DIR is available.
const resolveWorkerRegistryLayer = (
  explicitStateDir?: string,
  workerRegistryOptions?: WorkerRegistry.WorkerRegistryOptions,
): Layer.Layer<
  | import("./registry/WorkerRegistryPort.ts").WorkerRegistryPort
  | WorkerRegistry.WorkerRegistryAdmin,
  never,
  SqlClient.SqlClient
> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const envStateDirOpt = yield* Config.option(Config.String("T3_FACTORY_STATE_DIR")).pipe(
        Effect.orElseSucceed(() => Option.none<string>()),
      );
      const resolvedStateDir: string | undefined =
        workerRegistryOptions?.stateDir ??
        explicitStateDir ??
        (Option.isSome(serverConfigOpt) ? serverConfigOpt.value.stateDir : undefined) ??
        Option.getOrUndefined(envStateDirOpt);
      const mergedOptions: WorkerRegistry.WorkerRegistryOptions = {
        ...workerRegistryOptions,
        ...(workerRegistryOptions?.signingSecret === undefined && resolvedStateDir !== undefined
          ? { stateDir: resolvedStateDir }
          : {}),
      };
      return WorkerRegistry.layerWithAdmin(mergedOptions);
    }),
  );

// Share exact C1 guard-port layer references so Effect memoizes one instance across
// `C1Runtime.layerGuardPorts` (provided into `FactoryCoordinator.layer` & `ERuntime.layer` in
// `runtimeLayer.ts` without circularity) and `C1Runtime.layer` (S1-03).
const sharedWorkerRegistryLayer = resolveWorkerRegistryLayer();
const sharedLeaseStoreLayer = LeaseStore.layer.pipe(Layer.provide(sharedWorkerRegistryLayer));
const sharedLeaseFenceVerifierLayer = LeaseFenceVerifier.layer.pipe(
  Layer.provide(Layer.mergeAll(sharedLeaseStoreLayer, sharedWorkerRegistryLayer)),
);
const sharedProjectRolesLayer = Layer.unwrap(
  Effect.sync(() => {
    const initialOwner = resolveInitialOwnerFromEnv();
    return initialOwner === undefined
      ? ProjectRoleStore.layer
      : ProjectRoleStore.layerWith({ initialOwner });
  }),
);

/**
 * S1-03: Shared C1 guard-port layer (`WorkerRegistry`, `LeaseStore`, `LeaseFenceVerifierPort`,
 * `ProjectRolePort`) with zero dependency on `FactoryCoordinator`, ready for `runtimeLayer.ts`
 * to provide into `FactoryCoordinator.layer` and `ERuntime.layer` without circularity.
 */
export const layerGuardPorts = Layer.mergeAll(
  sharedWorkerRegistryLayer,
  sharedLeaseStoreLayer,
  sharedLeaseFenceVerifierLayer,
  sharedProjectRolesLayer,
);

const forwardAmbientFactoryCoordinator = Layer.unwrap(
  Effect.serviceOption(FactoryCoordinator.FactoryCoordinator).pipe(
    Effect.map((opt) =>
      Option.isSome(opt)
        ? Layer.succeed(FactoryCoordinator.FactoryCoordinator, opt.value)
        : FactoryCoordinator.layer,
    ),
  ),
);

// Only the local worker dies with this server. Recover before exposing the scheduler,
// since even a very old reservation can belong to a live start after that point.
const recoverLocalSlots = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [slots] =
      yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_scheduler_slots'`;
    if (!slots) return;
    yield* sql`UPDATE factory_scheduler_slots
      SET occupied_by_request_id=NULL, occupied_by_run_id=NULL, occupied_by_step_id=NULL,
          occupied_by_project_id=NULL, assigned_at_ms=NULL
      WHERE worker_id=${LOCAL_COORDINATOR_WORKER_ID} AND occupied_by_request_id IS NOT NULL
        AND occupied_lease_id IS NULL`;
  }).pipe(Effect.orDie),
);

/**
 * Composes live SQLite-backed C1 fleet services across registry, leases, roles, scheduler,
 * checkpoints, isolation probe, and worker HTTP/RPC gateways, sharing `FactoryCoordinator.layer`.
 */
export const layerWith = (options: C1RuntimeOptions = {}) => {
  const layerWorkerRegistry =
    options.workerRegistry === undefined && options.stateDir === undefined
      ? sharedWorkerRegistryLayer
      : resolveWorkerRegistryLayer(options.stateDir, options.workerRegistry);

  const layerLeaseStore =
    options.leaseStore === undefined &&
    options.workerRegistry === undefined &&
    options.stateDir === undefined
      ? sharedLeaseStoreLayer
      : (options.leaseStore === undefined
          ? LeaseStore.layer
          : LeaseStore.layerWith(options.leaseStore)
        ).pipe(Layer.provide(layerWorkerRegistry));

  const layerLeaseFenceVerifier =
    options.leaseFenceVerifier === undefined &&
    options.leaseStore === undefined &&
    options.workerRegistry === undefined &&
    options.stateDir === undefined
      ? sharedLeaseFenceVerifierLayer
      : (options.leaseFenceVerifier === undefined
          ? LeaseFenceVerifier.layer
          : LeaseFenceVerifier.layerWith(options.leaseFenceVerifier)
        ).pipe(Layer.provide(Layer.mergeAll(layerLeaseStore, layerWorkerRegistry)));

  const layerProjectRoles =
    options.projectRoleStore === undefined
      ? sharedProjectRolesLayer
      : Layer.unwrap(
          Effect.sync(() => {
            const envOwner =
              options.projectRoleStore?.initialOwner === undefined
                ? resolveInitialOwnerFromEnv()
                : undefined;
            const resolvedOptions =
              envOwner === undefined
                ? options.projectRoleStore
                : { ...options.projectRoleStore, initialOwner: envOwner };
            return ProjectRoleStore.layerWith(resolvedOptions);
          }),
        );

  const layerProjectAccessGuard = ProjectAccessGuard.layer.pipe(Layer.provide(layerProjectRoles));

  const staleQueueTtlMs =
    options.leaseReaper?.staleQueueTtlMs ?? FleetScheduler.DEFAULT_STALE_QUEUE_TTL_MS;
  const layerScheduler = FleetScheduler.liveLayerWith({ staleQueueTtlMs }).pipe(
    Layer.provide(
      Layer.mergeAll(layerWorkerRegistry, forwardAmbientFactoryCoordinator, recoverLocalSlots),
    ),
  );

  const layerCheckpoints = (
    options.checkpointStore === undefined
      ? CheckpointStore.liveLayer
      : CheckpointStore.liveLayerWith(options.checkpointStore)
  ).pipe(Layer.provide(Layer.mergeAll(layerWorkerRegistry, layerLeaseStore)));

  const layerIsolationProbe =
    options.isolationProbe === undefined
      ? IsolationProbe.layer
      : IsolationProbe.makeLayer(options.isolationProbe);

  const layerWorkerAgent = (
    options.workerAgent === undefined
      ? WorkerAgent.layer
      : WorkerAgent.makeLayer(options.workerAgent)
  ).pipe(
    Layer.provide(
      Layer.mergeAll(layerWorkerRegistry, layerLeaseStore, layerCheckpoints, layerIsolationProbe),
    ),
  );

  const layerWorkerAuth = WorkerAuthMiddleware.layer.pipe(
    Layer.provide(Layer.mergeAll(layerWorkerRegistry, layerLeaseStore)),
  );

  const layerWorkerHttp = WorkerHttpHandler.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerWorkerRegistry,
        layerLeaseStore,
        layerCheckpoints,
        layerWorkerAuth,
        layerScheduler,
      ),
    ),
  );

  const layerWorkerHttpGateway = WorkerHttpHandler.gatewayLayer.pipe(
    Layer.provide(layerWorkerHttp),
  );

  const layerSteeringIdentity = ProjectRoleStore.steeringIdentityLayer.pipe(
    Layer.provide(layerProjectRoles),
  );

  const layerFleetRegistryRpc = FleetRegistryRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerWorkerRegistry,
        layerLeaseStore,
        layerSteeringIdentity,
        layerProjectRoles,
        layerScheduler,
      ),
    ),
  );

  const layerRolesRpc = RolesRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(layerProjectRoles, layerProjectAccessGuard, layerWorkerRegistry)),
  );

  const layerSchedulerRpc = SchedulerRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(layerScheduler, layerProjectRoles, layerWorkerRegistry)),
  );

  const layerCheckpointRpc = CheckpointRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(layerCheckpoints, layerProjectRoles)),
  );

  const layerGateways = Layer.mergeAll(
    layerRpcGateway.pipe(
      Layer.provide(
        Layer.mergeAll(layerFleetRegistryRpc, layerRolesRpc, layerSchedulerRpc, layerCheckpointRpc),
      ),
    ),
    layerWorkerHttpGateway,
  );

  // R2-S2-12 & N-4: Periodic background reaper for expired leases, orphaned slots, and stale queue entries (every 30 s).
  const reaperEnabled = options.leaseReaper?.enabled ?? true;
  const reaperIntervalMs = Math.max(100, Math.trunc(options.leaseReaper?.intervalMs ?? 30_000));
  const layerLeaseReaper = reaperEnabled
    ? Layer.effectDiscard(
        Effect.gen(function* () {
          const reapLoop = Effect.sleep(Duration.millis(reaperIntervalMs)).pipe(
            Effect.andThen(
              FleetScheduler.reapExpiredLeasesAndSlots({ staleQueueTtlMs }).pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning("factory.c1.periodic-lease-reaper-failed", { cause }),
                ),
                Effect.repeat(Schedule.spaced(Duration.millis(reaperIntervalMs))),
              ),
            ),
          );
          yield* Effect.forkScoped(reapLoop);
        }),
      ).pipe(Layer.provide(forwardAmbientFactoryCoordinator))
    : Layer.empty;

  return Layer.mergeAll(
    layerGateways,
    layerWorkerRegistry,
    layerLeaseStore,
    layerLeaseFenceVerifier,
    layerProjectRoles,
    layerProjectAccessGuard,
    layerScheduler,
    layerCheckpoints,
    layerIsolationProbe,
    layerWorkerAgent,
    layerWorkerAuth,
    layerWorkerHttp,
    layerFleetRegistryRpc,
    layerRolesRpc,
    layerSchedulerRpc,
    layerCheckpointRpc,
    layerLeaseReaper,
  );
};

/**
 * Live Milestone C1 runtime layer mounted in `apps/server/src/orchestration-v2/runtimeLayer.ts`.
 */
export const layer = layerWith();
