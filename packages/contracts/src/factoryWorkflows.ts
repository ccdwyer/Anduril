import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FactoryRunId, FactoryStepId } from "./factory.ts";
import { SlotId } from "./factoryFleet.ts";

/**
 * C2-9 / C2-10 / C2-11 / C2-12: Reusable workflow composition contracts.
 * Covers version-pinned synchronous child `Call`, detached `Send Task` with independent budgets
 * and cancellation policies, interactive slot handoff modes, and composition-tree RPCs.
 */

export const WorkflowEdgeId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryWorkflowEdgeId"));
export type WorkflowEdgeId = typeof WorkflowEdgeId.Type;

export const DetachedTaskId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryDetachedTaskId"));
export type DetachedTaskId = typeof DetachedTaskId.Type;

/** Exact `(workflowName, version)` pin so child workflows never float to latest mid-run (C2-9). */
export const WorkflowPin = Schema.Struct({
  workflowName: TrimmedNonEmptyString,
  version: PositiveInt,
});
export type WorkflowPin = typeof WorkflowPin.Type;

export const DetachedCancellationPolicy = Schema.Literals(["independent", "cancel_with_parent"]);
export type DetachedCancellationPolicy = typeof DetachedCancellationPolicy.Type;

/**
 * Independent budget limits on detached `Send Task` runs (C2-10). The turn limit is checked
 * before each turn; spending and time are checked after it, so the turn that crosses them finishes.
 */
export const WorkflowBudget = Schema.Struct({
  maxTurns: Schema.optional(PositiveInt),
  maxDurationMs: Schema.optional(PositiveInt),
  maxCostUsd: Schema.optional(Schema.Number),
});
export type WorkflowBudget = typeof WorkflowBudget.Type;

/**
 * Slot handoff policy when a parent holding a scarce slot invokes a child `Call` (C2-11):
 * - `"none"`: child does not need parent's slot
 * - `"release_before_call"`: parent releases slot before invoking child
 * - `"transfer_to_child"`: parent atomically transfers slot via `SchedulerPort.transferSlot`
 */
export const SlotHandoffMode = Schema.Literals([
  "none",
  "release_before_call",
  "transfer_to_child",
]);
export type SlotHandoffMode = typeof SlotHandoffMode.Type;

export const WorkflowCompositionEdgeKind = Schema.Literals(["call", "send_task"]);
export type WorkflowCompositionEdgeKind = typeof WorkflowCompositionEdgeKind.Type;

export const WorkflowCompositionNodeStatus = Schema.Literals([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
]);
export type WorkflowCompositionNodeStatus = typeof WorkflowCompositionNodeStatus.Type;

export const WorkflowCallSpec = Schema.Struct({
  parentRunId: FactoryRunId,
  parentStepId: FactoryStepId,
  projectId: ProjectId,
  child: WorkflowPin,
  input: Schema.Json,
  timeoutMs: PositiveInt,
  slotHandoff: SlotHandoffMode,
  slotId: Schema.NullOr(SlotId),
});
export type WorkflowCallSpec = typeof WorkflowCallSpec.Type;

export const WorkflowSendTaskSpec = Schema.Struct({
  parentRunId: FactoryRunId,
  parentStepId: FactoryStepId,
  projectId: ProjectId,
  correlationId: TrimmedNonEmptyString,
  dedupKey: TrimmedNonEmptyString,
  target: WorkflowPin,
  input: Schema.Json,
  budget: WorkflowBudget,
  cancellationPolicy: DetachedCancellationPolicy,
});
export type WorkflowSendTaskSpec = typeof WorkflowSendTaskSpec.Type;

export const WorkflowCompositionNode = Schema.Struct({
  edgeId: WorkflowEdgeId,
  runId: FactoryRunId,
  parentRunId: Schema.NullOr(FactoryRunId),
  edgeKind: WorkflowCompositionEdgeKind,
  workflowName: TrimmedNonEmptyString,
  version: PositiveInt,
  status: WorkflowCompositionNodeStatus,
  correlationId: Schema.NullOr(TrimmedNonEmptyString),
  dedupKey: Schema.NullOr(TrimmedNonEmptyString),
  cancellationPolicy: Schema.NullOr(DetachedCancellationPolicy),
  budget: Schema.NullOr(WorkflowBudget),
  slotHandoff: SlotHandoffMode,
  slotTransferred: Schema.Boolean,
  startedAtMs: NonNegativeInt,
  endedAtMs: Schema.NullOr(NonNegativeInt),
});
export type WorkflowCompositionNode = typeof WorkflowCompositionNode.Type;

export const PilotWorkflowSummary = Schema.Struct({
  workflowName: TrimmedNonEmptyString,
  version: PositiveInt,
  title: TrimmedNonEmptyString,
  description: Schema.String,
  calls: Schema.Array(WorkflowPin),
  detachedTasks: Schema.Array(WorkflowPin),
  requiresInteractiveSlot: Schema.Boolean,
});
export type PilotWorkflowSummary = typeof PilotWorkflowSummary.Type;

export const FACTORY_WORKFLOW_COMP_WS_METHODS = {
  getCompositionTree: "factory.workflows.getCompositionTree",
  cancelNode: "factory.workflows.cancelNode",
  listPilotWorkflows: "factory.workflows.listPilotWorkflows",
} as const;

export const FactoryWorkflowsGetCompositionTreeInput = Schema.Struct({
  rootRunId: FactoryRunId,
});
export type FactoryWorkflowsGetCompositionTreeInput =
  typeof FactoryWorkflowsGetCompositionTreeInput.Type;

export const FactoryWorkflowsGetCompositionTreeResult = Schema.Struct({
  rootRunId: FactoryRunId,
  nodes: Schema.Array(WorkflowCompositionNode),
});
export type FactoryWorkflowsGetCompositionTreeResult =
  typeof FactoryWorkflowsGetCompositionTreeResult.Type;

export const FactoryWorkflowsCancelNodeInput = Schema.Struct({
  runId: FactoryRunId,
  reason: TrimmedNonEmptyString,
  reviewedDescendantIds: Schema.optionalKey(Schema.Array(FactoryRunId)),
});
export type FactoryWorkflowsCancelNodeInput = typeof FactoryWorkflowsCancelNodeInput.Type;

export const FactoryWorkflowsCancelNodeResult = Schema.Struct({
  cancelledRunIds: Schema.Array(FactoryRunId),
  releasedSlotIds: Schema.Array(SlotId),
});
export type FactoryWorkflowsCancelNodeResult = typeof FactoryWorkflowsCancelNodeResult.Type;

export const FactoryWorkflowsListPilotWorkflowsInput = Schema.Struct({});
export type FactoryWorkflowsListPilotWorkflowsInput =
  typeof FactoryWorkflowsListPilotWorkflowsInput.Type;

export const FactoryWorkflowsListPilotWorkflowsResult = Schema.Struct({
  workflows: Schema.Array(PilotWorkflowSummary),
});
export type FactoryWorkflowsListPilotWorkflowsResult =
  typeof FactoryWorkflowsListPilotWorkflowsResult.Type;

export class FactoryWorkflowCompError extends Schema.TaggedError<FactoryWorkflowCompError>()(
  "FactoryWorkflowCompError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "version_mismatch",
      "timeout",
      "cancelled",
      "budget_exceeded",
      "slot_handoff_failed",
      "invalid_input",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
  },
) {}
