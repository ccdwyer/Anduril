import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import type {
  AffinityReassignmentReason,
  FactoryFleetGetSchedulerStateResult,
  PlacementHistoryEntry,
  RequestPlacementView,
  SchedulerQueueState,
  SlotId,
  SlotPoolKind,
  WorkerCapability,
  WorkerId,
  WorkerIsolationMode,
} from "@t3tools/contracts/factoryFleet";
import type { FactoryAgentRole, ProviderFamily } from "@t3tools/contracts/factoryProviders";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class SchedulerPortError extends Schema.TaggedError<SchedulerPortError>()(
  "SchedulerPortError",
  {
    reason: Schema.Literals([
      "not_found",
      "slot_unavailable",
      "pool_mismatch",
      "capability_mismatch",
      "project_not_allowed",
      "worker_unavailable",
      "invalid_input",
      "store",
    ]),
    message: Schema.String,
    slotId: Schema.optional(Schema.String),
  },
) {}

export interface SlotRecord {
  readonly slotId: SlotId;
  readonly workerId: WorkerId;
  readonly poolKind: SlotPoolKind;
  readonly occupiedByRequestId: FactoryRequestId | null;
  readonly occupiedByRunId: FactoryRunId | null;
  readonly occupiedByStepId: FactoryStepId | null;
  readonly occupiedByProjectId: ProjectId | null;
  readonly assignedAtMs: number | null;
}

export interface RequestSlotInput {
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId;
  readonly projectId: ProjectId;
  readonly requiredPool: SlotPoolKind;
  readonly requiredCapabilities: ReadonlyArray<WorkerCapability>;
  /** Optional N10 isolation mode requirement enforced strictly by the scheduler. */
  readonly requiredIsolationMode?: WorkerIsolationMode;
  readonly preferredWorkerId?: WorkerId | null;
  readonly graceWindowMs?: number;
  readonly nowMs?: number;
  /** Optional Milestone E harness qualification context checked when `HarnessCapabilityPolicyPort` is active. */
  readonly harnessFamily?: ProviderFamily;
  readonly harnessName?: string;
  readonly agentRole?: FactoryAgentRole;
}

export type RequestSlotResult =
  | {
      readonly _tag: "Assigned";
      readonly slot: SlotRecord;
      readonly workerId: WorkerId;
      readonly reassignmentReason: AffinityReassignmentReason | null;
      readonly reassignmentMessage: string | null;
    }
  | {
      readonly _tag: "Queued";
      readonly queueState: SchedulerQueueState;
    };

/** C2-11 slot handoff input: transfers an occupied slot from a parent run to a child run. */
export interface TransferSlotInput {
  readonly slotId: SlotId;
  readonly fromRunId: FactoryRunId;
  readonly toRunId: FactoryRunId;
  readonly toStepId: FactoryStepId;
  readonly toRequestId?: FactoryRequestId;
  readonly projectId: ProjectId;
  readonly nowMs?: number;
}

export interface RecordPlacementInput {
  readonly requestId: FactoryRequestId;
  readonly projectId: ProjectId;
  readonly workerId: WorkerId;
  readonly slotId: SlotId | null;
  readonly poolKind: SlotPoolKind;
  readonly fromWorkerId?: WorkerId | null;
  readonly reassignmentReason?: AffinityReassignmentReason | null;
  readonly reasonText?: string | null;
  readonly recordedAtMs?: number;
}

export type PoolOccupancyCounts = Omit<FactoryFleetGetSchedulerStateResult, "queues">;

export interface ListSlotsFilter {
  readonly workerId?: WorkerId;
  readonly poolKind?: SlotPoolKind;
  readonly occupiedOnly?: boolean;
}

/**
 * C1-2 / C1-8 / C2-11 port: slot pool scheduler enforcing strict interactive vs headless pool
 * separation, project allowlists, capability matching, sticky machine affinity, explicit queue
 * waits, and parent-to-child slot transfer.
 */
export class SchedulerPort extends Context.Service<
  SchedulerPort,
  {
    readonly requestSlot: (
      input: RequestSlotInput,
    ) => Effect.Effect<RequestSlotResult, SchedulerPortError>;
    readonly releaseSlot: (
      slotId: SlotId,
      expectedRunIdOrNowMs?:
        | FactoryRunId
        | number
        | { readonly expectedRunId?: FactoryRunId; readonly nowMs?: number },
      nowMs?: number,
    ) => Effect.Effect<SlotRecord, SchedulerPortError>;
    readonly transferSlot: (
      input: TransferSlotInput,
    ) => Effect.Effect<SlotRecord, SchedulerPortError>;
    readonly getQueueState: (filter?: {
      readonly projectId?: ProjectId;
    }) => Effect.Effect<ReadonlyArray<SchedulerQueueState>, SchedulerPortError>;
    readonly getPoolOccupancy: (filter?: {
      readonly projectId?: ProjectId;
      readonly workerIds?: ReadonlyArray<WorkerId>;
    }) => Effect.Effect<PoolOccupancyCounts, SchedulerPortError>;
    readonly listSlots: (
      filter?: ListSlotsFilter,
    ) => Effect.Effect<ReadonlyArray<SlotRecord>, SchedulerPortError>;
    readonly recordPlacement: (
      input: RecordPlacementInput,
    ) => Effect.Effect<PlacementHistoryEntry, SchedulerPortError>;
    readonly getRequestPlacement: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<Option.Option<RequestPlacementView>, SchedulerPortError>;
  }
>()("t3/factory/fleet/scheduler/SchedulerPort") {}
