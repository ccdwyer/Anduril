import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "./factory.ts";

/**
 * C1-1 / C1-2 / C1-3 / C1-8: Shared Machine Fleet contracts.
 * Branded IDs keep worker, slot, lease, and credential identifiers distinct at compile time.
 * `SlotPoolKind` strictly partitions interactive (GUI/simulator) and headless (build/test) pools.
 */

export const WorkerId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryWorkerId"));
export type WorkerId = typeof WorkerId.Type;

export const SlotId = TrimmedNonEmptyString.pipe(Schema.brand("FactorySlotId"));
export type SlotId = typeof SlotId.Type;

export const LeaseId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryLeaseId"));
export type LeaseId = typeof LeaseId.Type;

export const WorkerCredentialId = TrimmedNonEmptyString.pipe(
  Schema.brand("FactoryWorkerCredentialId"),
);
export type WorkerCredentialId = typeof WorkerCredentialId.Type;

export const WorkerOs = Schema.Literals(["macos", "linux", "windows"]);
export type WorkerOs = typeof WorkerOs.Type;

export const WorkerStatus = Schema.Literals(["active", "draining", "revoked", "offline"]);
export type WorkerStatus = typeof WorkerStatus.Type;

/** Compile-time separation between interactive GUI/simulator slots and headless build/test slots. */
export const SlotPoolKind = Schema.Literals(["interactive", "headless"]);
export type SlotPoolKind = typeof SlotPoolKind.Type;

export const KnownWorkerCapability = Schema.Literals([
  "os.macos",
  "os.linux",
  "os.windows",
  "browser.chromium",
  "ios.simulator",
  "android.emulator",
  "node.build",
  "xcode.build",
  "capture.window",
]);
export type KnownWorkerCapability = typeof KnownWorkerCapability.Type;

/** Well-known capability tags plus extensible custom capability tags. */
export const WorkerCapability = Schema.Union([KnownWorkerCapability, TrimmedNonEmptyString]);
export type WorkerCapability = typeof WorkerCapability.Type;

/** N10 empirical isolation mode: per-project OS user + exclusive interactive slot, or dedicated host fallback. */
export const WorkerIsolationMode = Schema.Literals([
  "os_user_and_exclusive_slot",
  "one_worker_per_project",
]);
export type WorkerIsolationMode = typeof WorkerIsolationMode.Type;

export const WorkerDescriptor = Schema.Struct({
  workerId: WorkerId,
  hostName: TrimmedNonEmptyString,
  os: WorkerOs,
  labels: Schema.Record(Schema.String, TrimmedNonEmptyString),
  /** Null allows any project; non-null restricts the worker to the named projects. */
  allowedProjectIds: Schema.NullOr(Schema.Array(ProjectId)),
  capabilities: Schema.Array(WorkerCapability),
  interactiveSlotsTotal: NonNegativeInt,
  headlessSlotsTotal: NonNegativeInt,
  status: WorkerStatus,
  isolationMode: WorkerIsolationMode,
  enrolledAtMs: NonNegativeInt,
  lastCheckInAtMs: Schema.NullOr(NonNegativeInt),
  clockOffsetMs: Schema.NullOr(Schema.Number),
  clockUncertaintyMs: Schema.NullOr(Schema.Number),
});
export type WorkerDescriptor = typeof WorkerDescriptor.Type;

export const LeaseRecord = Schema.Struct({
  leaseId: LeaseId,
  workerId: WorkerId,
  projectId: ProjectId,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  stepId: FactoryStepId,
  attemptId: FactoryAttemptId,
  slotId: SlotId,
  poolKind: SlotPoolKind,
  fenceToken: FactoryLeaseFence,
  emitterId: FactoryEmitterId,
  emitterEpoch: FactoryEmitterEpoch,
  acquiredAtMs: NonNegativeInt,
  expiresAtMs: NonNegativeInt,
  revokedAtMs: Schema.NullOr(NonNegativeInt),
  releasedAtMs: Schema.NullOr(NonNegativeInt),
});
export type LeaseRecord = typeof LeaseRecord.Type;

/** Live queue wait descriptor powering dynamic PM-visible scheduler waits (C1-2). */
export const SchedulerQueueState = Schema.Struct({
  requestId: FactoryRequestId,
  projectId: ProjectId,
  requiredPool: SlotPoolKind,
  requiredCapabilities: Schema.Array(WorkerCapability),
  waitingReason: TrimmedNonEmptyString,
  occupiedCount: NonNegativeInt,
  totalMatchingSlots: NonNegativeInt,
  enqueuedAtMs: NonNegativeInt,
});
export type SchedulerQueueState = typeof SchedulerQueueState.Type;

export const AffinityReassignmentReason = Schema.Literals([
  "preferred_worker_draining",
  "preferred_worker_revoked",
  "preferred_worker_offline",
  "slot_occupied_timeout",
  "capability_mismatch",
  "lease_expired",
  "operator_override",
]);
export type AffinityReassignmentReason = typeof AffinityReassignmentReason.Type;

export const PlacementHistoryEntry = Schema.Struct({
  workerId: WorkerId,
  slotId: Schema.NullOr(SlotId),
  poolKind: SlotPoolKind,
  fromWorkerId: Schema.NullOr(WorkerId),
  reassignmentReason: Schema.NullOr(AffinityReassignmentReason),
  reasonText: Schema.NullOr(Schema.String),
  recordedAtMs: NonNegativeInt,
});
export type PlacementHistoryEntry = typeof PlacementHistoryEntry.Type;

export const RequestPlacementView = Schema.Struct({
  requestId: FactoryRequestId,
  projectId: ProjectId,
  preferredWorkerId: Schema.NullOr(WorkerId),
  activeWorkerId: Schema.NullOr(WorkerId),
  activeSlotId: Schema.NullOr(SlotId),
  activePoolKind: Schema.NullOr(SlotPoolKind),
  lastReassignmentReason: Schema.NullOr(AffinityReassignmentReason),
  lastReassignmentMessage: Schema.NullOr(Schema.String),
  queueWait: Schema.NullOr(SchedulerQueueState),
  history: Schema.Array(PlacementHistoryEntry),
});
export type RequestPlacementView = typeof RequestPlacementView.Type;

export const FACTORY_FLEET_WS_METHODS = {
  listWorkers: "factory.fleet.listWorkers",
  enrollWorker: "factory.fleet.enrollWorker",
  updateLabels: "factory.fleet.updateLabels",
  drainWorker: "factory.fleet.drainWorker",
  revokeWorker: "factory.fleet.revokeWorker",
  listLeases: "factory.fleet.listLeases",
  getSchedulerState: "factory.fleet.getSchedulerState",
  getRequestPlacement: "factory.fleet.getRequestPlacement",
} as const;

export const FactoryFleetListWorkersInput = Schema.Struct({
  status: Schema.optional(WorkerStatus),
  os: Schema.optional(WorkerOs),
  projectId: Schema.optional(ProjectId),
});
export type FactoryFleetListWorkersInput = typeof FactoryFleetListWorkersInput.Type;

export const FactoryFleetListWorkersResult = Schema.Struct({
  workers: Schema.Array(WorkerDescriptor),
});
export type FactoryFleetListWorkersResult = typeof FactoryFleetListWorkersResult.Type;

export const FactoryFleetEnrollWorkerInput = Schema.Struct({
  workerId: Schema.optional(WorkerId),
  hostName: TrimmedNonEmptyString,
  os: WorkerOs,
  labels: Schema.optional(Schema.Record(Schema.String, TrimmedNonEmptyString)),
  allowedProjectIds: Schema.optional(Schema.NullOr(Schema.Array(ProjectId))),
  capabilities: Schema.Array(WorkerCapability),
  interactiveSlotsTotal: NonNegativeInt,
  headlessSlotsTotal: NonNegativeInt,
  isolationMode: Schema.optional(WorkerIsolationMode),
});
export type FactoryFleetEnrollWorkerInput = typeof FactoryFleetEnrollWorkerInput.Type;

export const FactoryFleetEnrollWorkerResult = Schema.Struct({
  worker: WorkerDescriptor,
  enrollmentToken: TrimmedNonEmptyString,
  credentialId: WorkerCredentialId,
});
export type FactoryFleetEnrollWorkerResult = typeof FactoryFleetEnrollWorkerResult.Type;

export const FactoryFleetUpdateLabelsInput = Schema.Struct({
  workerId: WorkerId,
  labels: Schema.Record(Schema.String, TrimmedNonEmptyString),
  allowedProjectIds: Schema.optional(Schema.NullOr(Schema.Array(ProjectId))),
  capabilities: Schema.optional(Schema.Array(WorkerCapability)),
});
export type FactoryFleetUpdateLabelsInput = typeof FactoryFleetUpdateLabelsInput.Type;

export const FactoryFleetUpdateLabelsResult = Schema.Struct({
  worker: WorkerDescriptor,
});
export type FactoryFleetUpdateLabelsResult = typeof FactoryFleetUpdateLabelsResult.Type;

export const FactoryFleetDrainWorkerInput = Schema.Struct({
  workerId: WorkerId,
  reason: Schema.optional(Schema.String),
});
export type FactoryFleetDrainWorkerInput = typeof FactoryFleetDrainWorkerInput.Type;

export const FactoryFleetDrainWorkerResult = Schema.Struct({
  worker: WorkerDescriptor,
});
export type FactoryFleetDrainWorkerResult = typeof FactoryFleetDrainWorkerResult.Type;

export const FactoryFleetRevokeWorkerInput = Schema.Struct({
  workerId: WorkerId,
  reason: TrimmedNonEmptyString,
});
export type FactoryFleetRevokeWorkerInput = typeof FactoryFleetRevokeWorkerInput.Type;

export const FactoryFleetRevokeWorkerResult = Schema.Struct({
  worker: WorkerDescriptor,
  revokedLeasesCount: NonNegativeInt,
  wipeRequested: Schema.Boolean,
  /** Explicit honest revocation guarantee: bytes downloaded prior to revocation cannot be cryptographically recalled. */
  auditNote: Schema.String,
});
export type FactoryFleetRevokeWorkerResult = typeof FactoryFleetRevokeWorkerResult.Type;

export const FactoryFleetListLeasesInput = Schema.Struct({
  workerId: Schema.optional(WorkerId),
  projectId: Schema.optional(ProjectId),
  requestId: Schema.optional(FactoryRequestId),
  activeOnly: Schema.optional(Schema.Boolean),
});
export type FactoryFleetListLeasesInput = typeof FactoryFleetListLeasesInput.Type;

export const FactoryFleetListLeasesResult = Schema.Struct({
  leases: Schema.Array(LeaseRecord),
});
export type FactoryFleetListLeasesResult = typeof FactoryFleetListLeasesResult.Type;

export const FactoryFleetGetSchedulerStateInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
});
export type FactoryFleetGetSchedulerStateInput = typeof FactoryFleetGetSchedulerStateInput.Type;

export const FactoryFleetGetSchedulerStateResult = Schema.Struct({
  queues: Schema.Array(SchedulerQueueState),
  interactiveOccupied: NonNegativeInt,
  interactiveTotal: NonNegativeInt,
  headlessOccupied: NonNegativeInt,
  headlessTotal: NonNegativeInt,
});
export type FactoryFleetGetSchedulerStateResult = typeof FactoryFleetGetSchedulerStateResult.Type;

export const FactoryFleetGetRequestPlacementInput = Schema.Struct({
  requestId: FactoryRequestId,
});
export type FactoryFleetGetRequestPlacementInput = typeof FactoryFleetGetRequestPlacementInput.Type;

export const FactoryFleetGetRequestPlacementResult = Schema.Struct({
  placement: Schema.NullOr(RequestPlacementView),
});
export type FactoryFleetGetRequestPlacementResult =
  typeof FactoryFleetGetRequestPlacementResult.Type;

export class FactoryFleetError extends Schema.TaggedError<FactoryFleetError>()(
  "FactoryFleetError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "operator_required",
      "worker_revoked",
      "worker_draining",
      "stale_fence",
      "lease_conflict",
      "slot_unavailable",
      "invalid_input",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
  },
) {}
