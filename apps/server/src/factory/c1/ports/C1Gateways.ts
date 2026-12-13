import {
  FactoryCheckpointError,
  type FactoryCheckpointId,
  type FactoryCheckpointsGetInput,
  type FactoryCheckpointsGetResult,
  type FactoryCheckpointsListForRequestInput,
  type FactoryCheckpointsListForRequestResult,
  type FactoryFleetDrainWorkerInput,
  type FactoryFleetDrainWorkerResult,
  type FactoryFleetResumeWorkerInput,
  type FactoryFleetResumeWorkerResult,
  type FactoryFleetEnrollWorkerInput,
  type FactoryFleetEnrollWorkerResult,
  type FactoryFleetReissueWorkerSetupInput,
  FactoryFleetError,
  type FactoryFleetGetRequestPlacementInput,
  type FactoryFleetGetRequestPlacementResult,
  type FactoryFleetGetSchedulerStateInput,
  type FactoryFleetGetSchedulerStateResult,
  type FactoryFleetListLeasesInput,
  type FactoryFleetListLeasesResult,
  type FactoryFleetRegisterCheckInput,
  type FactoryFleetRegisterCheckResult,
  type FactoryFleetRemoveCheckInput,
  type FactoryFleetRemoveCheckResult,
  type FactoryFleetSetCheckRouteInput,
  type FactoryFleetSetCheckRouteResult,
  type FactoryFleetListWorkersInput,
  type FactoryFleetListWorkersResult,
  type FactoryFleetRevokeWorkerInput,
  type FactoryFleetRevokeWorkerResult,
  type FactoryFleetUpdateLabelsInput,
  type FactoryFleetUpdateLabelsResult,
  FactoryRolesError,
  type FactoryRolesListProjectMembersInput,
  type FactoryRolesListProjectMembersResult,
  type FactoryRolesRevokeProjectRoleInput,
  type FactoryRolesRevokeProjectRoleResult,
  type FactoryRolesSetProjectRoleInput,
  type FactoryRolesSetProjectRoleResult,
  type FactoryRolesWhoamiInput,
  type FactoryRolesWhoamiResult,
  type WorkerId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { AuthenticatedSession } from "../../../auth/EnvironmentAuth.ts";

export type C1RpcSession = Pick<AuthenticatedSession, "scopes" | "subject">;

/** Single gateway for all C1 WS RPC methods, routed from `apps/server/src/ws.ts`. */
export class C1RpcGateway extends Context.Service<
  C1RpcGateway,
  {
    readonly listWorkers: (
      input: FactoryFleetListWorkersInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetListWorkersResult, FactoryFleetError>;
    readonly enrollWorker: (
      input: FactoryFleetEnrollWorkerInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetEnrollWorkerResult, FactoryFleetError>;
    readonly updateLabels: (
      input: FactoryFleetUpdateLabelsInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetUpdateLabelsResult, FactoryFleetError>;
    readonly drainWorker: (
      input: FactoryFleetDrainWorkerInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetDrainWorkerResult, FactoryFleetError>;
    readonly resumeWorker: (
      input: FactoryFleetResumeWorkerInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetResumeWorkerResult, FactoryFleetError>;
    readonly revokeWorker: (
      input: FactoryFleetRevokeWorkerInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetRevokeWorkerResult, FactoryFleetError>;
    readonly listLeases: (
      input: FactoryFleetListLeasesInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetListLeasesResult, FactoryFleetError>;
    readonly reissueWorkerSetup: (
      input: FactoryFleetReissueWorkerSetupInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetEnrollWorkerResult, FactoryFleetError>;
    readonly registerCheck: (
      input: FactoryFleetRegisterCheckInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetRegisterCheckResult, FactoryFleetError>;
    readonly removeCheck: (
      input: FactoryFleetRemoveCheckInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetRemoveCheckResult, FactoryFleetError>;
    readonly setCheckRoute: (
      input: FactoryFleetSetCheckRouteInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetSetCheckRouteResult, FactoryFleetError>;
    readonly getSchedulerState: (
      input: FactoryFleetGetSchedulerStateInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetGetSchedulerStateResult, FactoryFleetError>;
    readonly getRequestPlacement: (
      input: FactoryFleetGetRequestPlacementInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetGetRequestPlacementResult, FactoryFleetError>;

    readonly whoami: (
      input: FactoryRolesWhoamiInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryRolesWhoamiResult, FactoryRolesError>;
    readonly listProjectMembers: (
      input: FactoryRolesListProjectMembersInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryRolesListProjectMembersResult, FactoryRolesError>;
    readonly setProjectRole: (
      input: FactoryRolesSetProjectRoleInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryRolesSetProjectRoleResult, FactoryRolesError>;
    readonly revokeProjectRole: (
      input: FactoryRolesRevokeProjectRoleInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryRolesRevokeProjectRoleResult, FactoryRolesError>;

    readonly listCheckpointsForRequest: (
      input: FactoryCheckpointsListForRequestInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryCheckpointsListForRequestResult, FactoryCheckpointError>;
    readonly getCheckpoint: (
      input: FactoryCheckpointsGetInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryCheckpointsGetResult, FactoryCheckpointError>;
  }
>()("t3/factory/c1/ports/C1Gateways/C1RpcGateway") {}

export type C1WorkerHttpResult =
  | {
      readonly _tag: "Json";
      readonly status: number;
      readonly body: unknown;
    }
  | {
      readonly _tag: "Bytes";
      readonly status: number;
      readonly bytes: Uint8Array;
      readonly mimeType: string;
    }
  | {
      readonly _tag: "Error";
      readonly status: number;
      readonly code: string;
      readonly message: string;
    };

export interface C1WorkerCheckInHttpInput {
  readonly workerId: WorkerId;
  readonly authorizationHeader: string | null;
  readonly body: unknown;
}

export interface C1WorkerLeaseHeartbeatHttpInput {
  readonly workerId: WorkerId;
  readonly authorizationHeader: string | null;
  readonly body: unknown;
}

export interface C1WorkerAcquireLeaseHttpInput {
  readonly workerId: WorkerId;
  readonly authorizationHeader: string | null;
  readonly body: unknown;
}

export interface C1WorkerReleaseLeaseHttpInput {
  readonly workerId: WorkerId;
  readonly authorizationHeader: string | null;
  readonly body: unknown;
}

export interface C1WorkerRequestSlotHttpInput {
  readonly workerId: WorkerId;
  readonly authorizationHeader: string | null;
  readonly body: unknown;
}

export interface C1WorkerConfirmWipeHttpInput {
  readonly workerId: WorkerId;
  readonly authorizationHeader: string | null;
  readonly body: unknown;
}

export interface C1GetCheckpointBundleHttpInput {
  readonly checkpointId: FactoryCheckpointId;
  readonly authorizationHeader: string | null;
  readonly workerIdHeader: string | null;
  readonly leaseTokenHeader: string | null;
}

export interface C1PutCheckpointBundleHttpInput {
  readonly checkpointId: FactoryCheckpointId;
  readonly authorizationHeader: string | null;
  readonly workerIdHeader: string | null;
  readonly leaseFenceHeader: string | null;
  readonly body: Uint8Array;
}

/**
 * Single HTTP gateway for C1 worker check-in, lease heartbeat, and checkpoint bundle routes
 * mounted in `apps/server/src/http.ts`.
 */
export class C1WorkerHttpGateway extends Context.Service<
  C1WorkerHttpGateway,
  {
    readonly workerCheckIn: (input: C1WorkerCheckInHttpInput) => Effect.Effect<C1WorkerHttpResult>;
    readonly workerLeaseHeartbeat: (
      input: C1WorkerLeaseHeartbeatHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
    readonly getCheckpointBundle: (
      input: C1GetCheckpointBundleHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
    readonly putCheckpointBundle: (
      input: C1PutCheckpointBundleHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
    readonly handleAcquireLease: (
      input: C1WorkerAcquireLeaseHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
    readonly handleReleaseLease: (
      input: C1WorkerReleaseLeaseHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
    readonly handleRequestSlot: (
      input: C1WorkerRequestSlotHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
    readonly handleConfirmWipe: (
      input: C1WorkerConfirmWipeHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
  }
>()("t3/factory/c1/ports/C1Gateways/C1WorkerHttpGateway") {}

const unimplementedFleet = (method: string) =>
  Effect.fail(
    new FactoryFleetError({
      reason: "unimplemented",
      message: `${method} is not wired yet (C1 Wave 0 stub).`,
    }),
  );

const unimplementedRoles = (method: string) =>
  Effect.fail(
    new FactoryRolesError({
      reason: "unimplemented",
      message: `${method} is not wired yet (C1 Wave 0 stub).`,
    }),
  );

const unimplementedCheckpoint = (method: string) =>
  Effect.fail(
    new FactoryCheckpointError({
      reason: "unimplemented",
      message: `${method} is not wired yet (C1 Wave 0 stub).`,
    }),
  );

const unimplementedWorkerHttp = (route: string): Effect.Effect<C1WorkerHttpResult> =>
  Effect.succeed({
    _tag: "Error",
    status: 501,
    code: "unimplemented",
    message: `${route} is not wired yet (C1 Wave 0 stub).`,
  });

/** Wave 0 stub layer; replaced in C1 Wave 2 with live Builder 1 + Builder 2 RPC implementations. */
export const layerRpcStub = Layer.succeed(
  C1RpcGateway,
  C1RpcGateway.of({
    listWorkers: Effect.fn("C1RpcGateway.listWorkers")(() =>
      unimplementedFleet("factory.fleet.listWorkers"),
    ),
    enrollWorker: Effect.fn("C1RpcGateway.enrollWorker")(() =>
      unimplementedFleet("factory.fleet.enrollWorker"),
    ),
    updateLabels: Effect.fn("C1RpcGateway.updateLabels")(() =>
      unimplementedFleet("factory.fleet.updateLabels"),
    ),
    drainWorker: Effect.fn("C1RpcGateway.drainWorker")(() =>
      unimplementedFleet("factory.fleet.drainWorker"),
    ),
    resumeWorker: Effect.fn("C1RpcGateway.resumeWorker")(() =>
      unimplementedFleet("factory.fleet.resumeWorker"),
    ),
    revokeWorker: Effect.fn("C1RpcGateway.revokeWorker")(() =>
      unimplementedFleet("factory.fleet.revokeWorker"),
    ),
    listLeases: Effect.fn("C1RpcGateway.listLeases")(() =>
      unimplementedFleet("factory.fleet.listLeases"),
    ),
    reissueWorkerSetup: Effect.fn("C1RpcGateway.reissueWorkerSetup")(() =>
      unimplementedFleet("factory.fleet.reissueWorkerSetup"),
    ),
    registerCheck: Effect.fn("C1RpcGateway.registerCheck")(() =>
      unimplementedFleet("factory.fleet.registerCheck"),
    ),
    removeCheck: Effect.fn("C1RpcGateway.removeCheck")(() =>
      unimplementedFleet("factory.fleet.removeCheck"),
    ),
    setCheckRoute: Effect.fn("C1RpcGateway.setCheckRoute")(() =>
      unimplementedFleet("factory.fleet.setCheckRoute"),
    ),
    getSchedulerState: Effect.fn("C1RpcGateway.getSchedulerState")(() =>
      unimplementedFleet("factory.fleet.getSchedulerState"),
    ),
    getRequestPlacement: Effect.fn("C1RpcGateway.getRequestPlacement")(() =>
      unimplementedFleet("factory.fleet.getRequestPlacement"),
    ),

    whoami: Effect.fn("C1RpcGateway.whoami")(() => unimplementedRoles("factory.roles.whoami")),
    listProjectMembers: Effect.fn("C1RpcGateway.listProjectMembers")(() =>
      unimplementedRoles("factory.roles.listProjectMembers"),
    ),
    setProjectRole: Effect.fn("C1RpcGateway.setProjectRole")(() =>
      unimplementedRoles("factory.roles.setProjectRole"),
    ),
    revokeProjectRole: Effect.fn("C1RpcGateway.revokeProjectRole")(() =>
      unimplementedRoles("factory.roles.revokeProjectRole"),
    ),

    listCheckpointsForRequest: Effect.fn("C1RpcGateway.listCheckpointsForRequest")(() =>
      unimplementedCheckpoint("factory.checkpoints.listForRequest"),
    ),
    getCheckpoint: Effect.fn("C1RpcGateway.getCheckpoint")(() =>
      unimplementedCheckpoint("factory.checkpoints.getCheckpoint"),
    ),
  }),
);

/** Wave 0 HTTP stub layer; replaced in C1 Wave 2 with live worker check-in & checkpoint handlers. */
export const layerWorkerHttpStub = Layer.succeed(
  C1WorkerHttpGateway,
  C1WorkerHttpGateway.of({
    workerCheckIn: Effect.fn("C1WorkerHttpGateway.workerCheckIn")(() =>
      unimplementedWorkerHttp("POST /api/factory/fleet/workers/:workerId/checkin"),
    ),
    workerLeaseHeartbeat: Effect.fn("C1WorkerHttpGateway.workerLeaseHeartbeat")(() =>
      unimplementedWorkerHttp("POST /api/factory/fleet/workers/:workerId/lease-heartbeat"),
    ),
    getCheckpointBundle: Effect.fn("C1WorkerHttpGateway.getCheckpointBundle")(() =>
      unimplementedWorkerHttp("GET /api/factory/fleet/checkpoints/:checkpointId/bundle"),
    ),
    putCheckpointBundle: Effect.fn("C1WorkerHttpGateway.putCheckpointBundle")(() =>
      unimplementedWorkerHttp("PUT /api/factory/fleet/checkpoints/:checkpointId/bundle"),
    ),
    handleAcquireLease: Effect.fn("C1WorkerHttpGateway.handleAcquireLease")(() =>
      unimplementedWorkerHttp("POST /api/factory/fleet/workers/:workerId/leases/acquire"),
    ),
    handleReleaseLease: Effect.fn("C1WorkerHttpGateway.handleReleaseLease")(() =>
      unimplementedWorkerHttp("POST /api/factory/fleet/workers/:workerId/leases/release"),
    ),
    handleRequestSlot: Effect.fn("C1WorkerHttpGateway.handleRequestSlot")(() =>
      unimplementedWorkerHttp("POST /api/factory/fleet/workers/:workerId/slots/request"),
    ),
    handleConfirmWipe: Effect.fn("C1WorkerHttpGateway.handleConfirmWipe")(() =>
      unimplementedWorkerHttp("POST /api/factory/fleet/workers/:workerId/wipe-confirm"),
    ),
  }),
);
