import * as Schema from "effect/Schema";

import { ProjectId } from "./baseSchemas.ts";
import { FactoryIntentRevision } from "./factory.ts";
import { SteeringDecisionId } from "./factorySteering.ts";

/**
 * Factory Execution Plane WS RPC contracts:
 * correlation inspection, candidate manifest lookup, verified PR delivery,
 * checked application-code revert, and durable approval-wakeup resume.
 */

export const FACTORY_EXECUTION_WS_METHODS = {
  getCorrelation: "factory.execution.getCorrelation",
  getCandidateManifest: "factory.execution.getCandidateManifest",
  deliverMergedPr: "factory.execution.deliverMergedPr",
  revertRun: "factory.execution.revertRun",
  resumeApprovedRuns: "factory.execution.resumeApprovedRuns",
} as const;

export const FactoryExecutionMergeMethod = Schema.Literals(["merge", "squash", "rebase"]);
export type FactoryExecutionMergeMethod = typeof FactoryExecutionMergeMethod.Type;

export const FactoryExecutionSensitiveClearedBy = Schema.Literals(["engineer", "yolo", "none"]);
export type FactoryExecutionSensitiveClearedBy = typeof FactoryExecutionSensitiveClearedBy.Type;

export const FactoryExecutionRevertStatus = Schema.Literals([
  "planned",
  "checking",
  "pr_opened",
  "merged",
  "verified_restored",
  "conflict_parked",
  "failed",
]);
export type FactoryExecutionRevertStatus = typeof FactoryExecutionRevertStatus.Type;

export const FactoryExecutionInterpretedStatus = Schema.Literals([
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
  "budget_exceeded",
]);
export type FactoryExecutionInterpretedStatus = typeof FactoryExecutionInterpretedStatus.Type;

export const FactoryExecutionErrorReason = Schema.Literals([
  "not_permitted",
  "not_found",
  "invalid_input",
  "eligibility_failed",
  "conflict_parked",
  "remote_unknown_parked",
  "execution_failed",
  "unimplemented",
]);
export type FactoryExecutionErrorReason = typeof FactoryExecutionErrorReason.Type;

export class FactoryExecutionError extends Schema.TaggedError<FactoryExecutionError>()(
  "FactoryExecutionError",
  {
    reason: FactoryExecutionErrorReason,
    message: Schema.String,
  },
) {}

export const FactoryExecutionCorrelationView = Schema.Struct({
  correlationId: Schema.String,
  projectId: Schema.String,
  requestId: Schema.String,
  pmThreadId: Schema.NullOr(Schema.String),
  pmActorId: Schema.NullOr(Schema.String),
  outerRunId: Schema.NullOr(Schema.String),
  interpretedRunId: Schema.NullOr(Schema.String),
  workflowId: Schema.NullOr(Schema.String),
  workflowVersion: Schema.NullOr(Schema.Number),
  workflowDigest: Schema.NullOr(Schema.String),
  intentRevision: Schema.Number,
  specId: Schema.NullOr(Schema.String),
  criteriaHash: Schema.NullOr(Schema.String),
  yoloEnabled: Schema.Boolean,
  yeetEnabled: Schema.Boolean,
  yoloBuilt: Schema.Boolean,
  yeetBuilt: Schema.Boolean,
  prNumber: Schema.NullOr(Schema.Number),
  prUrl: Schema.NullOr(Schema.String),
  prBranch: Schema.NullOr(Schema.String),
  prHeadSha: Schema.NullOr(Schema.String),
  mergeCommitSha: Schema.NullOr(Schema.String),
  mergeMethod: Schema.NullOr(FactoryExecutionMergeMethod),
  preRunTreeSha: Schema.NullOr(Schema.String),
  repo: Schema.optional(Schema.NullOr(Schema.String)),
  baseBranch: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.String,
  createdAtMs: Schema.Number,
  updatedAtMs: Schema.Number,
});
export type FactoryExecutionCorrelationView = typeof FactoryExecutionCorrelationView.Type;

export const FactoryExecutionCandidateManifestView = Schema.Struct({
  candidateId: Schema.String,
  correlationId: Schema.String,
  projectId: Schema.String,
  requestId: Schema.String,
  runId: Schema.String,
  stepId: Schema.String,
  attemptId: Schema.String,
  workerId: Schema.String,
  leaseId: Schema.String,
  leaseFence: Schema.Number,
  baseSha: Schema.String,
  headSha: Schema.String,
  branchName: Schema.String,
  workspacePath: Schema.String,
  buildId: Schema.String,
  buildDigest: Schema.String,
  changedPaths: Schema.Array(Schema.String),
  testReport: Schema.NullOr(Schema.Json),
  sensitiveClearedBy: Schema.NullOr(FactoryExecutionSensitiveClearedBy),
  sensitivePaths: Schema.Array(Schema.String),
  status: Schema.String,
  createdAtMs: Schema.Number,
});
export type FactoryExecutionCandidateManifestView =
  typeof FactoryExecutionCandidateManifestView.Type;

export const FactoryExecutionPrDeliveryView = Schema.Struct({
  correlationId: Schema.String,
  prNumber: Schema.Number,
  prUrl: Schema.String,
  prBranch: Schema.String,
  headSha: Schema.String,
  mergeCommitSha: Schema.String,
  mergeMethod: FactoryExecutionMergeMethod,
  adoptedExistingPr: Schema.Boolean,
  alreadyMerged: Schema.Boolean,
  body: Schema.String,
});
export type FactoryExecutionPrDeliveryView = typeof FactoryExecutionPrDeliveryView.Type;

export const FactoryExecutionRevertOperationView = Schema.Struct({
  revertId: Schema.String,
  sourceCorrelationId: Schema.String,
  sourcePrNumber: Schema.NullOr(Schema.Number),
  sourceMergeSha: Schema.String,
  sourceMergeMethod: FactoryExecutionMergeMethod,
  preRunTreeSha: Schema.NullOr(Schema.String),
  revertBranch: Schema.String,
  revertCommitSha: Schema.NullOr(Schema.String),
  revertPrNumber: Schema.NullOr(Schema.Number),
  revertPrUrl: Schema.NullOr(Schema.String),
  postRevertTreeSha: Schema.NullOr(Schema.String),
  exactTreeMatch: Schema.NullOr(Schema.Boolean),
  status: FactoryExecutionRevertStatus,
  actorId: Schema.String,
  reason: Schema.String,
  errorMessage: Schema.NullOr(Schema.String),
  createdAtMs: Schema.Number,
  completedAtMs: Schema.NullOr(Schema.Number),
});
export type FactoryExecutionRevertOperationView = typeof FactoryExecutionRevertOperationView.Type;

export const FactoryExecutionRevertResultView = Schema.Struct({
  operation: FactoryExecutionRevertOperationView,
  adoptedExisting: Schema.Boolean,
  exactTreeMatch: Schema.NullOr(Schema.Boolean),
});
export type FactoryExecutionRevertResultView = typeof FactoryExecutionRevertResultView.Type;

export const FactoryExecutionWakeupOutcomeView = Schema.Struct({
  wakeupId: Schema.String,
  decisionId: Schema.String,
  correlationId: Schema.String,
  interpretedRunId: Schema.String,
  status: Schema.Literals(["completed", "failed"]),
  interpretedStatus: Schema.NullOr(FactoryExecutionInterpretedStatus),
  outerRunUpdated: Schema.Boolean,
  errorMessage: Schema.NullOr(Schema.String),
});
export type FactoryExecutionWakeupOutcomeView = typeof FactoryExecutionWakeupOutcomeView.Type;

export const FactoryExecutionGetCorrelationInput = Schema.Struct({
  correlationId: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
});
export type FactoryExecutionGetCorrelationInput = typeof FactoryExecutionGetCorrelationInput.Type;

export const FactoryExecutionGetCorrelationResult = Schema.Struct({
  correlation: FactoryExecutionCorrelationView,
});
export type FactoryExecutionGetCorrelationResult = typeof FactoryExecutionGetCorrelationResult.Type;

export const FactoryExecutionGetCandidateManifestInput = Schema.Struct({
  candidateId: Schema.optional(Schema.String),
  correlationId: Schema.optional(Schema.String),
});
export type FactoryExecutionGetCandidateManifestInput =
  typeof FactoryExecutionGetCandidateManifestInput.Type;

export const FactoryExecutionGetCandidateManifestResult = Schema.Struct({
  manifest: FactoryExecutionCandidateManifestView,
});
export type FactoryExecutionGetCandidateManifestResult =
  typeof FactoryExecutionGetCandidateManifestResult.Type;

export const FactoryExecutionDeliverMergedPrInput = Schema.Struct({
  correlationId: Schema.String,
  /** Deprecated: server derives repo from ExecutionLedgerStore correlation; mismatched values are rejected. */
  repo: Schema.optional(Schema.String),
  /** Deprecated: server derives baseBranch from ExecutionLedgerStore correlation; mismatched values are rejected. */
  baseBranch: Schema.optional(Schema.String),
  title: Schema.String,
  summary: Schema.String,
  decisionId: SteeringDecisionId,
  expectedHeadSha: Schema.String,
  expectedBuildId: Schema.String,
  expectedIntentRevision: FactoryIntentRevision,
  mergeMethod: Schema.optional(FactoryExecutionMergeMethod),
  disallowExceptions: Schema.optional(Schema.Boolean),
});
export type FactoryExecutionDeliverMergedPrInput = typeof FactoryExecutionDeliverMergedPrInput.Type;

export const FactoryExecutionDeliverMergedPrResult = Schema.Struct({
  delivery: FactoryExecutionPrDeliveryView,
});
export type FactoryExecutionDeliverMergedPrResult =
  typeof FactoryExecutionDeliverMergedPrResult.Type;

export const FactoryExecutionRevertRunInput = Schema.Struct({
  sourceCorrelationId: Schema.String,
  /** Deprecated: server derives repo from ExecutionLedgerStore correlation; mismatched values are rejected. */
  repo: Schema.optional(Schema.String),
  /** Deprecated: server derives repoPath from ExecutionLedgerStore correlation; mismatched values are rejected. */
  repoPath: Schema.optional(Schema.String),
  /** Deprecated: server derives worktreeRoot from ExecutionLedgerStore correlation; mismatched values are rejected. */
  worktreeRoot: Schema.optional(Schema.String),
  /** Deprecated: server derives baseBranch from ExecutionLedgerStore correlation; mismatched values are rejected. */
  baseBranch: Schema.optional(Schema.String),
  reason: Schema.String,
  /** Deprecated: server derives sourceLandedShas from ExecutionLedgerStore correlation; mismatched values are rejected. */
  sourceLandedShas: Schema.optional(Schema.Array(Schema.String)),
  revertMergeMethod: Schema.optional(FactoryExecutionMergeMethod),
});
export type FactoryExecutionRevertRunInput = typeof FactoryExecutionRevertRunInput.Type;

export const FactoryExecutionRevertRunResult = Schema.Struct({
  revert: FactoryExecutionRevertResultView,
});
export type FactoryExecutionRevertRunResult = typeof FactoryExecutionRevertRunResult.Type;

export const FactoryExecutionResumeApprovedRunsInput = Schema.Struct({
  projectId: ProjectId,
  claimerId: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Number),
});
export type FactoryExecutionResumeApprovedRunsInput =
  typeof FactoryExecutionResumeApprovedRunsInput.Type;

export const FactoryExecutionResumeApprovedRunsResult = Schema.Struct({
  outcomes: Schema.Array(FactoryExecutionWakeupOutcomeView),
});
export type FactoryExecutionResumeApprovedRunsResult =
  typeof FactoryExecutionResumeApprovedRunsResult.Type;
