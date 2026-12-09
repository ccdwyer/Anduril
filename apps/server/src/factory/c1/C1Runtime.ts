import { SteeringAuthorId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import * as CheckpointRpc from "../fleet/checkpoints/CheckpointRpc.ts";
import * as CheckpointStore from "../fleet/checkpoints/CheckpointStore.ts";
import * as IsolationProbe from "../fleet/isolation/IsolationProbe.ts";
import * as LeaseFenceVerifier from "../fleet/leases/LeaseFenceVerifier.ts";
import * as LeaseStore from "../fleet/leases/LeaseStore.ts";
import * as FleetRegistryRpc from "../fleet/registry/FleetRegistryRpc.ts";
import * as WorkerAuthMiddleware from "../fleet/registry/WorkerAuthMiddleware.ts";
import * as WorkerHttpHandler from "../fleet/registry/WorkerHttpHandler.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import * as FleetScheduler from "../fleet/scheduler/FleetScheduler.ts";
import * as SchedulerRpc from "../fleet/scheduler/SchedulerRpc.ts";
import * as WorkerAgent from "../fleet/worker/WorkerAgent.ts";
import * as ProjectAccessGuard from "../roles/ProjectAccessGuard.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import * as RolesRpc from "../roles/RolesRpc.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import * as C1Gateways from "./ports/C1Gateways.ts";

export interface C1RuntimeOptions {
  readonly workerRegistry?: WorkerRegistry.WorkerRegistryOptions;
  readonly leaseStore?: LeaseStore.LeaseStoreOptions;
  readonly leaseFenceVerifier?: LeaseFenceVerifier.LeaseFenceVerifierOptions;
  readonly projectRoleStore?: ProjectRoleStore.ProjectRoleStoreOptions;
  readonly checkpointStore?: CheckpointStore.CheckpointStoreOptions;
  readonly isolationProbe?: IsolationProbe.IsolationProbeOptions;
  readonly workerAgent?: WorkerAgent.WorkerAgentOptions;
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
      revokeWorker: fleetRegistry.revokeWorker,
      listLeases: fleetRegistry.listLeases,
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

// Share exact C1 guard-port layer references so Effect memoizes one instance across
// `C1Runtime.layerGuardPorts` (provided into `FactoryCoordinator.layer` & `ERuntime.layer` in
// `runtimeLayer.ts` without circularity) and `C1Runtime.layer` (S1-03).
const sharedWorkerRegistryLayer = WorkerRegistry.layer;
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

/**
 * Composes live SQLite-backed C1 fleet services across registry, leases, roles, scheduler,
 * checkpoints, isolation probe, and worker HTTP/RPC gateways, sharing `FactoryCoordinator.layer`.
 */
export const layerWith = (options: C1RuntimeOptions = {}) => {
  const layerWorkerRegistry =
    options.workerRegistry === undefined
      ? sharedWorkerRegistryLayer
      : WorkerRegistry.layerWith(options.workerRegistry);

  const layerLeaseStore =
    options.leaseStore === undefined && options.workerRegistry === undefined
      ? sharedLeaseStoreLayer
      : (options.leaseStore === undefined
          ? LeaseStore.layer
          : LeaseStore.layerWith(options.leaseStore)
        ).pipe(Layer.provide(layerWorkerRegistry));

  const layerLeaseFenceVerifier =
    options.leaseFenceVerifier === undefined &&
    options.leaseStore === undefined &&
    options.workerRegistry === undefined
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

  const layerScheduler = FleetScheduler.liveLayer.pipe(
    Layer.provide(Layer.mergeAll(layerWorkerRegistry, forwardAmbientFactoryCoordinator)),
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
      Layer.mergeAll(layerWorkerRegistry, layerLeaseStore, layerCheckpoints, layerWorkerAuth),
    ),
  );

  const layerWorkerHttpGateway = WorkerHttpHandler.gatewayLayer.pipe(
    Layer.provide(layerWorkerHttp),
  );

  const layerFleetRegistryRpc = FleetRegistryRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerWorkerRegistry,
        layerLeaseStore,
        SteeringIdentity.layer,
        layerProjectRoles,
        layerScheduler,
      ),
    ),
  );

  const layerRolesRpc = RolesRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(layerProjectRoles, layerProjectAccessGuard)),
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
  );
};

/**
 * Live Milestone C1 runtime layer mounted in `apps/server/src/orchestration-v2/runtimeLayer.ts`.
 */
export const layer = layerWith();
