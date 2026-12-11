// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto for durable execution ledger entity identifiers.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export const ExecutionProviderFamilySchema = Schema.Literals(["claude", "codex", "grok", "gemini"]);
export type ExecutionProviderFamily = typeof ExecutionProviderFamilySchema.Type;

export const ExecutionMergeMethodSchema = Schema.Literals(["merge", "squash", "rebase"]);
export type ExecutionMergeMethod = typeof ExecutionMergeMethodSchema.Type;

export const DispatchOutboxStatusSchema = Schema.Literals([
  "reserved",
  "dispatched",
  "completed",
  "failed",
  "interrupted",
  "timed_out",
  "budget_halted",
]);
export type DispatchOutboxStatus = typeof DispatchOutboxStatusSchema.Type;

export const PricingSourceSchema = Schema.Literals([
  "provider_reported",
  "tariff_estimate",
  "unknown",
]);
export type PricingSource = typeof PricingSourceSchema.Type;

export const ApprovalWakeupStatusSchema = Schema.Literals([
  "pending",
  "claimed",
  "completed",
  "failed",
]);
export type ApprovalWakeupStatus = typeof ApprovalWakeupStatusSchema.Type;

export const RevertOperationStatusSchema = Schema.Literals([
  "planned",
  "checking",
  "pr_opened",
  "merged",
  "verified_restored",
  "conflict_parked",
  "failed",
]);
export type RevertOperationStatus = typeof RevertOperationStatusSchema.Type;

export const SensitiveClearedBySchema = Schema.Literals(["engineer", "yolo", "none"]);
export type SensitiveClearedBy = typeof SensitiveClearedBySchema.Type;

export class ExecutionLedgerError extends Schema.TaggedError<ExecutionLedgerError>()(
  "ExecutionLedgerError",
  {
    reason: Schema.Literals(["not_found", "conflict", "invalid_input", "store"]),
    message: Schema.String,
  },
) {}

export interface ExecutionCorrelationRecord {
  readonly correlationId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly pmThreadId: string | null;
  readonly pmActorId: string | null;
  readonly outerRunId: string | null;
  readonly interpretedRunId: string | null;
  readonly workflowId: string | null;
  readonly workflowVersion: number | null;
  readonly workflowDigest: string | null;
  readonly intentRevision: number;
  readonly specId: string | null;
  readonly criteriaHash: string | null;
  readonly yoloEnabled: boolean;
  readonly yeetEnabled: boolean;
  readonly yoloBuilt: boolean;
  readonly yeetBuilt: boolean;
  readonly prNumber: number | null;
  readonly prUrl: string | null;
  readonly prBranch: string | null;
  readonly prHeadSha: string | null;
  readonly mergeCommitSha: string | null;
  readonly mergeMethod: ExecutionMergeMethod | null;
  readonly preRunTreeSha: string | null;
  readonly repo: string | null;
  readonly repoPath: string | null;
  readonly worktreeRoot: string | null;
  readonly baseBranch: string | null;
  readonly workspacePath: string | null;
  readonly baseSha: string | null;
  readonly sourceLandedShas: ReadonlyArray<string>;
  readonly status: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface CreateCorrelationInput {
  readonly correlationId?: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly pmThreadId?: string | null;
  readonly pmActorId?: string | null;
  readonly outerRunId?: string | null;
  readonly interpretedRunId?: string | null;
  readonly workflowId?: string | null;
  readonly workflowVersion?: number | null;
  readonly workflowDigest?: string | null;
  readonly intentRevision?: number;
  readonly specId?: string | null;
  readonly criteriaHash?: string | null;
  readonly yoloEnabled?: boolean;
  readonly yeetEnabled?: boolean;
  readonly yoloBuilt?: boolean;
  readonly yeetBuilt?: boolean;
  readonly preRunTreeSha?: string | null;
  readonly repo?: string | null;
  readonly repoPath?: string | null;
  readonly worktreeRoot?: string | null;
  readonly baseBranch?: string | null;
  readonly workspacePath?: string | null;
  readonly baseSha?: string | null;
  readonly sourceLandedShas?: ReadonlyArray<string>;
  readonly status?: string;
  readonly nowMs?: number;
}

export interface UpdateCorrelationPatch {
  readonly pmThreadId?: string | null;
  readonly pmActorId?: string | null;
  readonly outerRunId?: string | null;
  readonly interpretedRunId?: string | null;
  readonly workflowId?: string | null;
  readonly workflowVersion?: number | null;
  readonly workflowDigest?: string | null;
  readonly intentRevision?: number;
  readonly specId?: string | null;
  readonly criteriaHash?: string | null;
  readonly yoloEnabled?: boolean;
  readonly yeetEnabled?: boolean;
  readonly prNumber?: number | null;
  readonly prUrl?: string | null;
  readonly prBranch?: string | null;
  readonly prHeadSha?: string | null;
  readonly mergeCommitSha?: string | null;
  readonly mergeMethod?: ExecutionMergeMethod | null;
  readonly preRunTreeSha?: string | null;
  readonly repo?: string | null;
  readonly repoPath?: string | null;
  readonly worktreeRoot?: string | null;
  readonly baseBranch?: string | null;
  readonly workspacePath?: string | null;
  readonly baseSha?: string | null;
  readonly sourceLandedShas?: ReadonlyArray<string>;
  readonly status?: string;
  readonly nowMs?: number;
}

export interface MarkBuiltModesInput {
  readonly correlationId: string;
  readonly yoloBuilt?: boolean;
  readonly yeetBuilt?: boolean;
  readonly yoloEnabled?: boolean;
  readonly yeetEnabled?: boolean;
  readonly nowMs?: number;
}

export interface CandidateManifestRecord {
  readonly candidateId: string;
  readonly correlationId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly runId: string;
  readonly stepId: string;
  readonly attemptId: string;
  readonly workerId: string;
  readonly leaseId: string;
  readonly leaseFence: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly branchName: string;
  readonly workspacePath: string;
  readonly buildId: string;
  readonly buildDigest: string;
  readonly changedPaths: ReadonlyArray<string>;
  readonly testReport: Schema.Json | null;
  readonly sensitiveClearedBy: SensitiveClearedBy | null;
  readonly sensitivePaths: ReadonlyArray<string>;
  readonly status: string;
  readonly createdAtMs: number;
}

export interface RecordCandidateManifestInput {
  readonly candidateId?: string;
  readonly correlationId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly runId: string;
  readonly stepId: string;
  readonly attemptId: string;
  readonly workerId: string;
  readonly leaseId: string;
  readonly leaseFence: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly branchName: string;
  readonly workspacePath: string;
  readonly buildId: string;
  readonly buildDigest: string;
  readonly changedPaths: ReadonlyArray<string>;
  readonly testReport?: Schema.Json | null;
  readonly sensitiveClearedBy?: SensitiveClearedBy | null;
  readonly sensitivePaths?: ReadonlyArray<string>;
  readonly status?: string;
  readonly nowMs?: number;
}

export interface DispatchOutboxRecord {
  readonly dispatchId: string;
  readonly correlationId: string;
  readonly nodeId: string;
  readonly stepId: string;
  readonly attemptId: string;
  readonly providerFamily: ExecutionProviderFamily;
  readonly model: string;
  readonly threadId: string | null;
  readonly turnId: string | null;
  readonly status: DispatchOutboxStatus;
  readonly structuredOutput: Schema.Json | null;
  readonly usage: Schema.Json | null;
  readonly costUsd: number | null;
  readonly durationMs: number | null;
  readonly pricingSource: PricingSource;
  readonly settledAtMs: number | null;
  readonly errorMessage: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ReserveDispatchInput {
  readonly dispatchId?: string;
  readonly correlationId: string;
  readonly nodeId: string;
  readonly stepId: string;
  readonly attemptId: string;
  readonly providerFamily: ExecutionProviderFamily;
  readonly model: string;
  readonly pricingSource?: PricingSource;
  readonly nowMs?: number;
}

export interface MarkDispatchedInput {
  readonly dispatchId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly nowMs?: number;
}

export type TerminalDispatchStatus =
  | "completed"
  | "failed"
  | "interrupted"
  | "timed_out"
  | "budget_halted";

export interface SettleDispatchInput {
  readonly dispatchId: string;
  readonly status: TerminalDispatchStatus;
  readonly structuredOutput?: Schema.Json | null;
  readonly usage?: Schema.Json | null;
  readonly costUsd?: number | null;
  readonly durationMs?: number | null;
  readonly pricingSource?: PricingSource;
  readonly errorMessage?: string | null;
  readonly nowMs?: number;
}

export interface SettleDispatchResult {
  readonly settled: boolean;
  readonly record: DispatchOutboxRecord;
}

export interface ApprovalWakeupRecord {
  readonly wakeupId: string;
  readonly decisionId: string;
  readonly correlationId: string;
  readonly interpretedRunId: string;
  readonly gateId: string;
  readonly intentRevision: number;
  readonly status: ApprovalWakeupStatus;
  readonly claimedBy: string | null;
  readonly claimedAtMs: number | null;
  readonly completedAtMs: number | null;
  readonly attemptCount: number;
  readonly lastError: string | null;
  readonly createdAtMs: number;
}

export interface EnqueueApprovalWakeupInput {
  readonly wakeupId?: string;
  readonly decisionId: string;
  readonly correlationId: string;
  readonly interpretedRunId: string;
  readonly gateId: string;
  readonly intentRevision: number;
  readonly nowMs?: number;
}

export interface EnqueueApprovalWakeupResult {
  readonly created: boolean;
  readonly wakeup: ApprovalWakeupRecord;
}

export interface RevertOperationRecord {
  readonly revertId: string;
  readonly sourceCorrelationId: string;
  readonly sourcePrNumber: number | null;
  readonly sourceMergeSha: string;
  readonly sourceMergeMethod: ExecutionMergeMethod;
  readonly preRunTreeSha: string | null;
  readonly revertBranch: string;
  readonly revertCommitSha: string | null;
  readonly revertPrNumber: number | null;
  readonly revertPrUrl: string | null;
  readonly postRevertTreeSha: string | null;
  readonly exactTreeMatch: boolean | null;
  readonly status: RevertOperationStatus;
  readonly actorId: string;
  readonly reason: string;
  readonly errorMessage: string | null;
  readonly createdAtMs: number;
  readonly completedAtMs: number | null;
}

export interface RecordRevertOperationInput {
  readonly revertId?: string;
  readonly sourceCorrelationId: string;
  readonly sourcePrNumber?: number | null;
  readonly sourceMergeSha: string;
  readonly sourceMergeMethod: ExecutionMergeMethod;
  readonly preRunTreeSha?: string | null;
  readonly revertBranch: string;
  readonly revertCommitSha?: string | null;
  readonly revertPrNumber?: number | null;
  readonly revertPrUrl?: string | null;
  readonly postRevertTreeSha?: string | null;
  readonly exactTreeMatch?: boolean | null;
  readonly status?: RevertOperationStatus;
  readonly actorId: string;
  readonly reason: string;
  readonly errorMessage?: string | null;
  readonly nowMs?: number;
}

export interface UpdateRevertOperationPatch {
  readonly revertCommitSha?: string | null;
  readonly revertPrNumber?: number | null;
  readonly revertPrUrl?: string | null;
  readonly postRevertTreeSha?: string | null;
  readonly exactTreeMatch?: boolean | null;
  readonly status?: RevertOperationStatus;
  readonly errorMessage?: string | null;
  readonly completedAtMs?: number | null;
}

export interface ExecutionLedgerStoreOptions {
  readonly now?: () => number;
}

export class ExecutionLedgerStore extends Context.Service<
  ExecutionLedgerStore,
  {
    readonly createCorrelation: (
      input: CreateCorrelationInput,
    ) => Effect.Effect<ExecutionCorrelationRecord, ExecutionLedgerError>;
    readonly getCorrelationByRequest: (
      requestId: string,
    ) => Effect.Effect<Option.Option<ExecutionCorrelationRecord>, ExecutionLedgerError>;
    readonly getCorrelationById: (
      correlationId: string,
    ) => Effect.Effect<Option.Option<ExecutionCorrelationRecord>, ExecutionLedgerError>;
    readonly getCorrelationByInterpretedRun: (
      interpretedRunId: string,
    ) => Effect.Effect<Option.Option<ExecutionCorrelationRecord>, ExecutionLedgerError>;
    readonly updateCorrelation: (
      correlationId: string,
      patch: UpdateCorrelationPatch,
    ) => Effect.Effect<ExecutionCorrelationRecord, ExecutionLedgerError>;
    readonly markBuiltModes: (
      input: MarkBuiltModesInput,
    ) => Effect.Effect<ExecutionCorrelationRecord, ExecutionLedgerError>;

    readonly recordCandidateManifest: (
      input: RecordCandidateManifestInput,
    ) => Effect.Effect<CandidateManifestRecord, ExecutionLedgerError>;
    readonly getLatestCandidateManifest: (
      correlationId: string,
    ) => Effect.Effect<Option.Option<CandidateManifestRecord>, ExecutionLedgerError>;
    readonly getCandidateManifestById: (
      candidateId: string,
    ) => Effect.Effect<Option.Option<CandidateManifestRecord>, ExecutionLedgerError>;

    readonly reserveDispatch: (
      input: ReserveDispatchInput,
    ) => Effect.Effect<DispatchOutboxRecord, ExecutionLedgerError>;
    readonly markDispatched: (
      input: MarkDispatchedInput,
    ) => Effect.Effect<DispatchOutboxRecord, ExecutionLedgerError>;
    readonly settleDispatchOnce: (
      input: SettleDispatchInput,
    ) => Effect.Effect<SettleDispatchResult, ExecutionLedgerError>;
    readonly getDispatchById: (
      dispatchId: string,
    ) => Effect.Effect<Option.Option<DispatchOutboxRecord>, ExecutionLedgerError>;

    readonly enqueueApprovalWakeup: (
      input: EnqueueApprovalWakeupInput,
    ) => Effect.Effect<EnqueueApprovalWakeupResult, ExecutionLedgerError>;
    readonly claimPendingWakeups: (input: {
      readonly claimerId: string;
      readonly projectId?: string;
      readonly excludeRunIds?: ReadonlyArray<string>;
      readonly limit?: number;
      readonly nowMs?: number;
      readonly staleClaimTtlMs?: number;
      readonly maxAttempts?: number;
    }) => Effect.Effect<ReadonlyArray<ApprovalWakeupRecord>, ExecutionLedgerError>;
    readonly touchWakeupClaim: (input: {
      readonly wakeupId: string;
      readonly claimerId: string;
      readonly nowMs?: number;
    }) => Effect.Effect<boolean, ExecutionLedgerError>;
    readonly completeWakeup: (input: {
      readonly wakeupId: string;
      readonly claimerId?: string;
      readonly nowMs?: number;
    }) => Effect.Effect<ApprovalWakeupRecord, ExecutionLedgerError>;
    readonly failWakeup: (input: {
      readonly wakeupId: string;
      readonly claimerId?: string;
      readonly errorMessage?: string | null;
      readonly nowMs?: number;
    }) => Effect.Effect<ApprovalWakeupRecord, ExecutionLedgerError>;
    readonly getWakeupByDecisionId: (
      decisionId: string,
    ) => Effect.Effect<Option.Option<ApprovalWakeupRecord>, ExecutionLedgerError>;

    readonly recordRevertOperation: (
      input: RecordRevertOperationInput,
    ) => Effect.Effect<RevertOperationRecord, ExecutionLedgerError>;
    readonly getRevertOperation: (
      revertId: string,
    ) => Effect.Effect<Option.Option<RevertOperationRecord>, ExecutionLedgerError>;
    readonly updateRevertOperation: (
      revertId: string,
      patch: UpdateRevertOperationPatch,
    ) => Effect.Effect<RevertOperationRecord, ExecutionLedgerError>;
    readonly findRevertBySourceCorrelation: (
      sourceCorrelationId: string,
    ) => Effect.Effect<Option.Option<RevertOperationRecord>, ExecutionLedgerError>;
  }
>()("t3/factory/execution/ExecutionLedgerStore") {}

interface CorrelationRow {
  readonly correlation_id: string;
  readonly project_id: string;
  readonly request_id: string;
  readonly pm_thread_id: string | null;
  readonly pm_actor_id: string | null;
  readonly outer_run_id: string | null;
  readonly interpreted_run_id: string | null;
  readonly workflow_id: string | null;
  readonly workflow_version: number | null;
  readonly workflow_digest: string | null;
  readonly intent_revision: number;
  readonly spec_id: string | null;
  readonly criteria_hash: string | null;
  readonly yolo_enabled: number;
  readonly yeet_enabled: number;
  readonly yolo_built: number;
  readonly yeet_built: number;
  readonly pr_number: number | null;
  readonly pr_url: string | null;
  readonly pr_branch: string | null;
  readonly pr_head_sha: string | null;
  readonly merge_commit_sha: string | null;
  readonly merge_method: ExecutionMergeMethod | null;
  readonly pre_run_tree_sha: string | null;
  readonly repo: string | null;
  readonly repo_path: string | null;
  readonly worktree_root: string | null;
  readonly base_branch: string | null;
  readonly workspace_path: string | null;
  readonly base_sha: string | null;
  readonly source_landed_shas_json: string | null;
  readonly status: string;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

interface CandidateManifestRow {
  readonly candidate_id: string;
  readonly correlation_id: string;
  readonly project_id: string;
  readonly request_id: string;
  readonly run_id: string;
  readonly step_id: string;
  readonly attempt_id: string;
  readonly worker_id: string;
  readonly lease_id: string;
  readonly lease_fence: number;
  readonly base_sha: string;
  readonly head_sha: string;
  readonly branch_name: string;
  readonly workspace_path: string;
  readonly build_id: string;
  readonly build_digest: string;
  readonly changed_paths_json: string;
  readonly test_report_json: string | null;
  readonly sensitive_cleared_by: SensitiveClearedBy | null;
  readonly sensitive_paths_json: string;
  readonly status: string;
  readonly created_at_ms: number;
}

interface DispatchOutboxRow {
  readonly dispatch_id: string;
  readonly correlation_id: string;
  readonly node_id: string;
  readonly step_id: string;
  readonly attempt_id: string;
  readonly provider_family: ExecutionProviderFamily;
  readonly model: string;
  readonly thread_id: string | null;
  readonly turn_id: string | null;
  readonly status: DispatchOutboxStatus;
  readonly structured_output_json: string | null;
  readonly usage_json: string | null;
  readonly cost_usd: number | null;
  readonly duration_ms: number | null;
  readonly pricing_source: PricingSource;
  readonly settled_at_ms: number | null;
  readonly error_message: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

interface ApprovalWakeupRow {
  readonly wakeup_id: string;
  readonly decision_id: string;
  readonly correlation_id: string;
  readonly interpreted_run_id: string;
  readonly gate_id: string;
  readonly intent_revision: number;
  readonly status: ApprovalWakeupStatus;
  readonly claimed_by: string | null;
  readonly claimed_at_ms: number | null;
  readonly completed_at_ms: number | null;
  readonly attempt_count: number;
  readonly last_error: string | null;
  readonly created_at_ms: number;
}

interface RevertOperationRow {
  readonly revert_id: string;
  readonly source_correlation_id: string;
  readonly source_pr_number: number | null;
  readonly source_merge_sha: string;
  readonly source_merge_method: ExecutionMergeMethod;
  readonly pre_run_tree_sha: string | null;
  readonly revert_branch: string;
  readonly revert_commit_sha: string | null;
  readonly revert_pr_number: number | null;
  readonly revert_pr_url: string | null;
  readonly post_revert_tree_sha: string | null;
  readonly exact_tree_match: number | null;
  readonly status: RevertOperationStatus;
  readonly actor_id: string;
  readonly reason: string;
  readonly error_message: string | null;
  readonly created_at_ms: number;
  readonly completed_at_ms: number | null;
}

const isLedgerError = Schema.is(ExecutionLedgerError);

const mapStoreError =
  (operation: string) =>
  (cause: unknown): ExecutionLedgerError => {
    if (isLedgerError(cause)) return cause;
    const message = String(cause);
    if (message.includes("UNIQUE constraint failed") || message.includes("PRIMARY KEY")) {
      return new ExecutionLedgerError({
        reason: "conflict",
        message: `${operation} conflict: ${message}`,
      });
    }
    return new ExecutionLedgerError({
      reason: "store",
      message: `${operation} failed: ${message}`,
    });
  };

const encodeJson = (value: unknown): string => JSON.stringify(value);

const decodeStringArray = (raw: string): ReadonlyArray<string> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed;
    }
    return [];
  } catch {
    return [];
  }
};

const decodeJsonOrNull = (raw: string | null): Schema.Json | null => {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as Schema.Json;
  } catch {
    return null;
  }
};

const rowToCorrelation = (row: CorrelationRow): ExecutionCorrelationRecord => ({
  correlationId: row.correlation_id,
  projectId: row.project_id,
  requestId: row.request_id,
  pmThreadId: row.pm_thread_id,
  pmActorId: row.pm_actor_id,
  outerRunId: row.outer_run_id,
  interpretedRunId: row.interpreted_run_id,
  workflowId: row.workflow_id,
  workflowVersion: row.workflow_version,
  workflowDigest: row.workflow_digest,
  intentRevision: row.intent_revision,
  specId: row.spec_id,
  criteriaHash: row.criteria_hash,
  yoloEnabled: row.yolo_enabled === 1,
  yeetEnabled: row.yeet_enabled === 1,
  yoloBuilt: row.yolo_built === 1,
  yeetBuilt: row.yeet_built === 1,
  prNumber: row.pr_number,
  prUrl: row.pr_url,
  prBranch: row.pr_branch,
  prHeadSha: row.pr_head_sha,
  mergeCommitSha: row.merge_commit_sha,
  mergeMethod: row.merge_method,
  preRunTreeSha: row.pre_run_tree_sha,
  repo: row.repo ?? null,
  repoPath: row.repo_path ?? null,
  worktreeRoot: row.worktree_root ?? null,
  baseBranch: row.base_branch ?? null,
  workspacePath: row.workspace_path ?? null,
  baseSha: row.base_sha ?? null,
  sourceLandedShas:
    row.source_landed_shas_json === null || row.source_landed_shas_json === undefined
      ? []
      : decodeStringArray(row.source_landed_shas_json),
  status: row.status,
  createdAtMs: row.created_at_ms,
  updatedAtMs: row.updated_at_ms,
});

const rowToCandidateManifest = (row: CandidateManifestRow): CandidateManifestRecord => ({
  candidateId: row.candidate_id,
  correlationId: row.correlation_id,
  projectId: row.project_id,
  requestId: row.request_id,
  runId: row.run_id,
  stepId: row.step_id,
  attemptId: row.attempt_id,
  workerId: row.worker_id,
  leaseId: row.lease_id,
  leaseFence: row.lease_fence,
  baseSha: row.base_sha,
  headSha: row.head_sha,
  branchName: row.branch_name,
  workspacePath: row.workspace_path,
  buildId: row.build_id,
  buildDigest: row.build_digest,
  changedPaths: decodeStringArray(row.changed_paths_json),
  testReport: decodeJsonOrNull(row.test_report_json),
  sensitiveClearedBy: row.sensitive_cleared_by,
  sensitivePaths: decodeStringArray(row.sensitive_paths_json),
  status: row.status,
  createdAtMs: row.created_at_ms,
});

const rowToDispatch = (row: DispatchOutboxRow): DispatchOutboxRecord => ({
  dispatchId: row.dispatch_id,
  correlationId: row.correlation_id,
  nodeId: row.node_id,
  stepId: row.step_id,
  attemptId: row.attempt_id,
  providerFamily: row.provider_family,
  model: row.model,
  threadId: row.thread_id,
  turnId: row.turn_id,
  status: row.status,
  structuredOutput: decodeJsonOrNull(row.structured_output_json),
  usage: decodeJsonOrNull(row.usage_json),
  costUsd: row.cost_usd,
  durationMs: row.duration_ms,
  pricingSource: row.pricing_source,
  settledAtMs: row.settled_at_ms,
  errorMessage: row.error_message,
  createdAtMs: row.created_at_ms,
  updatedAtMs: row.updated_at_ms,
});

const rowToWakeup = (row: ApprovalWakeupRow): ApprovalWakeupRecord => ({
  wakeupId: row.wakeup_id,
  decisionId: row.decision_id,
  correlationId: row.correlation_id,
  interpretedRunId: row.interpreted_run_id,
  gateId: row.gate_id,
  intentRevision: row.intent_revision,
  status: row.status,
  claimedBy: row.claimed_by,
  claimedAtMs: row.claimed_at_ms,
  completedAtMs: row.completed_at_ms,
  attemptCount: row.attempt_count ?? 0,
  lastError: row.last_error ?? null,
  createdAtMs: row.created_at_ms,
});

const rowToRevert = (row: RevertOperationRow): RevertOperationRecord => ({
  revertId: row.revert_id,
  sourceCorrelationId: row.source_correlation_id,
  sourcePrNumber: row.source_pr_number,
  sourceMergeSha: row.source_merge_sha,
  sourceMergeMethod: row.source_merge_method,
  preRunTreeSha: row.pre_run_tree_sha,
  revertBranch: row.revert_branch,
  revertCommitSha: row.revert_commit_sha,
  revertPrNumber: row.revert_pr_number,
  revertPrUrl: row.revert_pr_url,
  postRevertTreeSha: row.post_revert_tree_sha,
  exactTreeMatch: row.exact_tree_match === null ? null : row.exact_tree_match === 1,
  status: row.status,
  actorId: row.actor_id,
  reason: row.reason,
  errorMessage: row.error_message,
  createdAtMs: row.created_at_ms,
  completedAtMs: row.completed_at_ms,
});

const requireNonEmpty = (
  value: string,
  fieldName: string,
): Effect.Effect<string, ExecutionLedgerError> => {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return Effect.fail(
      new ExecutionLedgerError({
        reason: "invalid_input",
        message: `${fieldName} must be a non-empty string.`,
      }),
    );
  }
  return Effect.succeed(trimmed);
};

const make = Effect.fn("ExecutionLedgerStore.make")(function* (
  options: ExecutionLedgerStoreOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const selectCorrelationById = (correlationId: string) =>
    sql<CorrelationRow>`
      SELECT * FROM factory_execution_correlations WHERE correlation_id = ${correlationId} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? Option.some(rowToCorrelation(rows[0])) : Option.none())),
      Effect.mapError(mapStoreError("getCorrelationById")),
    );

  const createCorrelation: ExecutionLedgerStore["Service"]["createCorrelation"] = Effect.fn(
    "ExecutionLedgerStore.createCorrelation",
  )(function* (input) {
    const projectId = yield* requireNonEmpty(input.projectId, "projectId");
    const requestId = yield* requireNonEmpty(input.requestId, "requestId");
    const correlationId =
      input.correlationId !== undefined
        ? yield* requireNonEmpty(input.correlationId, "correlationId")
        : `corr:${NodeCrypto.randomUUID()}`;
    const nowMs = yield* currentTimeMs(input.nowMs);
    const yoloEnabled = input.yoloEnabled ? 1 : 0;
    const yeetEnabled = input.yeetEnabled ? 1 : 0;
    const yoloBuilt = input.yoloBuilt ? 1 : 0;
    const yeetBuilt = input.yeetBuilt ? 1 : 0;
    const intentRevision = input.intentRevision ?? 0;
    const status = input.status?.trim() || "admitted";

    const sourceLandedShasJson =
      input.sourceLandedShas !== undefined ? encodeJson([...input.sourceLandedShas]) : null;

    yield* sql`
      INSERT INTO factory_execution_correlations (
        correlation_id, project_id, request_id, pm_thread_id, pm_actor_id,
        outer_run_id, interpreted_run_id, workflow_id, workflow_version, workflow_digest,
        intent_revision, spec_id, criteria_hash,
        yolo_enabled, yeet_enabled, yolo_built, yeet_built,
        pre_run_tree_sha, repo, repo_path, worktree_root, base_branch,
        workspace_path, base_sha, source_landed_shas_json,
        status, created_at_ms, updated_at_ms
      ) VALUES (
        ${correlationId}, ${projectId}, ${requestId}, ${input.pmThreadId ?? null}, ${input.pmActorId ?? null},
        ${input.outerRunId ?? null}, ${input.interpretedRunId ?? null}, ${input.workflowId ?? null},
        ${input.workflowVersion ?? null}, ${input.workflowDigest ?? null},
        ${intentRevision}, ${input.specId ?? null}, ${input.criteriaHash ?? null},
        ${yoloEnabled}, ${yeetEnabled}, ${yoloBuilt}, ${yeetBuilt},
        ${input.preRunTreeSha ?? null}, ${input.repo ?? null}, ${input.repoPath ?? null},
        ${input.worktreeRoot ?? null}, ${input.baseBranch ?? null},
        ${input.workspacePath ?? null}, ${input.baseSha ?? null}, ${sourceLandedShasJson},
        ${status}, ${nowMs}, ${nowMs}
      )
    `.pipe(Effect.mapError(mapStoreError("createCorrelation")));

    const created = yield* selectCorrelationById(correlationId);
    if (Option.isNone(created)) {
      return yield* new ExecutionLedgerError({
        reason: "store",
        message: `Correlation ${correlationId} disappeared immediately after insert.`,
      });
    }
    return created.value;
  });

  const getCorrelationByRequest: ExecutionLedgerStore["Service"]["getCorrelationByRequest"] =
    Effect.fn("ExecutionLedgerStore.getCorrelationByRequest")(function* (requestId) {
      const rows = yield* sql<CorrelationRow>`
        SELECT * FROM factory_execution_correlations WHERE request_id = ${requestId} LIMIT 1
      `.pipe(Effect.mapError(mapStoreError("getCorrelationByRequest")));
      return rows[0] ? Option.some(rowToCorrelation(rows[0])) : Option.none();
    });

  const getCorrelationById: ExecutionLedgerStore["Service"]["getCorrelationById"] = Effect.fn(
    "ExecutionLedgerStore.getCorrelationById",
  )(function* (correlationId) {
    return yield* selectCorrelationById(correlationId);
  });

  const getCorrelationByInterpretedRun: ExecutionLedgerStore["Service"]["getCorrelationByInterpretedRun"] =
    Effect.fn("ExecutionLedgerStore.getCorrelationByInterpretedRun")(function* (interpretedRunId) {
      const rows = yield* sql<CorrelationRow>`
        SELECT * FROM factory_execution_correlations WHERE interpreted_run_id = ${interpretedRunId} LIMIT 1
      `.pipe(Effect.mapError(mapStoreError("getCorrelationByInterpretedRun")));
      return rows[0] ? Option.some(rowToCorrelation(rows[0])) : Option.none();
    });

  const updateCorrelation: ExecutionLedgerStore["Service"]["updateCorrelation"] = Effect.fn(
    "ExecutionLedgerStore.updateCorrelation",
  )(function* (correlationId, patch) {
    const existingOpt = yield* selectCorrelationById(correlationId);
    if (Option.isNone(existingOpt)) {
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Execution correlation ${correlationId} not found.`,
      });
    }
    const prev = existingOpt.value;
    const nowMs = yield* currentTimeMs(patch.nowMs);
    const pmThreadId = patch.pmThreadId !== undefined ? patch.pmThreadId : prev.pmThreadId;
    const pmActorId = patch.pmActorId !== undefined ? patch.pmActorId : prev.pmActorId;
    const outerRunId = patch.outerRunId !== undefined ? patch.outerRunId : prev.outerRunId;
    const interpretedRunId =
      patch.interpretedRunId !== undefined ? patch.interpretedRunId : prev.interpretedRunId;
    const workflowId = patch.workflowId !== undefined ? patch.workflowId : prev.workflowId;
    const workflowVersion =
      patch.workflowVersion !== undefined ? patch.workflowVersion : prev.workflowVersion;
    const workflowDigest =
      patch.workflowDigest !== undefined ? patch.workflowDigest : prev.workflowDigest;
    const intentRevision =
      patch.intentRevision !== undefined ? patch.intentRevision : prev.intentRevision;
    const specId = patch.specId !== undefined ? patch.specId : prev.specId;
    const criteriaHash = patch.criteriaHash !== undefined ? patch.criteriaHash : prev.criteriaHash;
    const yoloEnabled = (patch.yoloEnabled ?? prev.yoloEnabled) ? 1 : 0;
    const yeetEnabled = (patch.yeetEnabled ?? prev.yeetEnabled) ? 1 : 0;
    const prNumber = patch.prNumber !== undefined ? patch.prNumber : prev.prNumber;
    const prUrl = patch.prUrl !== undefined ? patch.prUrl : prev.prUrl;
    const prBranch = patch.prBranch !== undefined ? patch.prBranch : prev.prBranch;
    const prHeadSha = patch.prHeadSha !== undefined ? patch.prHeadSha : prev.prHeadSha;
    const mergeCommitSha =
      patch.mergeCommitSha !== undefined ? patch.mergeCommitSha : prev.mergeCommitSha;
    const mergeMethod = patch.mergeMethod !== undefined ? patch.mergeMethod : prev.mergeMethod;
    const preRunTreeSha =
      patch.preRunTreeSha !== undefined ? patch.preRunTreeSha : prev.preRunTreeSha;
    const repo = patch.repo !== undefined ? patch.repo : prev.repo;
    const repoPath = patch.repoPath !== undefined ? patch.repoPath : prev.repoPath;
    const worktreeRoot = patch.worktreeRoot !== undefined ? patch.worktreeRoot : prev.worktreeRoot;
    const baseBranch = patch.baseBranch !== undefined ? patch.baseBranch : prev.baseBranch;
    const workspacePath =
      patch.workspacePath !== undefined ? patch.workspacePath : prev.workspacePath;
    const baseSha = patch.baseSha !== undefined ? patch.baseSha : prev.baseSha;
    const sourceLandedShasJson =
      patch.sourceLandedShas !== undefined
        ? encodeJson([...patch.sourceLandedShas])
        : prev.sourceLandedShas.length > 0
          ? encodeJson([...prev.sourceLandedShas])
          : null;
    const status = patch.status !== undefined ? patch.status.trim() : prev.status;

    yield* sql`
      UPDATE factory_execution_correlations
      SET pm_thread_id = ${pmThreadId},
          pm_actor_id = ${pmActorId},
          outer_run_id = ${outerRunId},
          interpreted_run_id = ${interpretedRunId},
          workflow_id = ${workflowId},
          workflow_version = ${workflowVersion},
          workflow_digest = ${workflowDigest},
          intent_revision = ${intentRevision},
          spec_id = ${specId},
          criteria_hash = ${criteriaHash},
          yolo_enabled = ${yoloEnabled},
          yeet_enabled = ${yeetEnabled},
          pr_number = ${prNumber},
          pr_url = ${prUrl},
          pr_branch = ${prBranch},
          pr_head_sha = ${prHeadSha},
          merge_commit_sha = ${mergeCommitSha},
          merge_method = ${mergeMethod},
          pre_run_tree_sha = ${preRunTreeSha},
          repo = ${repo},
          repo_path = ${repoPath},
          worktree_root = ${worktreeRoot},
          base_branch = ${baseBranch},
          workspace_path = ${workspacePath},
          base_sha = ${baseSha},
          source_landed_shas_json = ${sourceLandedShasJson},
          status = ${status},
          updated_at_ms = ${nowMs}
      WHERE correlation_id = ${correlationId}
    `.pipe(Effect.mapError(mapStoreError("updateCorrelation")));

    const updatedOpt = yield* selectCorrelationById(correlationId);
    if (Option.isNone(updatedOpt)) {
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Execution correlation ${correlationId} not found after update.`,
      });
    }
    return updatedOpt.value;
  });

  /**
   * Sticky mode provenance: once `yolo_built` or `yeet_built` is set to true, turning
   * `yolo_enabled` or `yeet_enabled` off NEVER clears `yolo_built` / `yeet_built`.
   */
  const markBuiltModes: ExecutionLedgerStore["Service"]["markBuiltModes"] = Effect.fn(
    "ExecutionLedgerStore.markBuiltModes",
  )(function* (input) {
    const existingOpt = yield* selectCorrelationById(input.correlationId);
    if (Option.isNone(existingOpt)) {
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Execution correlation ${input.correlationId} not found.`,
      });
    }
    const prev = existingOpt.value;
    const nowMs = yield* currentTimeMs(input.nowMs);
    const nextYoloEnabled = (input.yoloEnabled ?? prev.yoloEnabled) ? 1 : 0;
    const nextYeetEnabled = (input.yeetEnabled ?? prev.yeetEnabled) ? 1 : 0;
    const markYolo = input.yoloBuilt ? 1 : 0;
    const markYeet = input.yeetBuilt ? 1 : 0;

    yield* sql`
      UPDATE factory_execution_correlations
      SET yolo_enabled = ${nextYoloEnabled},
          yeet_enabled = ${nextYeetEnabled},
          yolo_built = CASE WHEN yolo_built = 1 OR ${markYolo} = 1 THEN 1 ELSE 0 END,
          yeet_built = CASE WHEN yeet_built = 1 OR ${markYeet} = 1 THEN 1 ELSE 0 END,
          updated_at_ms = ${nowMs}
      WHERE correlation_id = ${input.correlationId}
    `.pipe(Effect.mapError(mapStoreError("markBuiltModes")));

    const updatedOpt = yield* selectCorrelationById(input.correlationId);
    if (Option.isNone(updatedOpt)) {
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Execution correlation ${input.correlationId} not found after markBuiltModes.`,
      });
    }
    return updatedOpt.value;
  });

  const recordCandidateManifest: ExecutionLedgerStore["Service"]["recordCandidateManifest"] =
    Effect.fn("ExecutionLedgerStore.recordCandidateManifest")(function* (input) {
      const candidateId =
        input.candidateId !== undefined
          ? yield* requireNonEmpty(input.candidateId, "candidateId")
          : `cand:${NodeCrypto.randomUUID()}`;
      const correlationId = yield* requireNonEmpty(input.correlationId, "correlationId");
      const projectId = yield* requireNonEmpty(input.projectId, "projectId");
      const requestId = yield* requireNonEmpty(input.requestId, "requestId");
      const runId = yield* requireNonEmpty(input.runId, "runId");
      const stepId = yield* requireNonEmpty(input.stepId, "stepId");
      const attemptId = yield* requireNonEmpty(input.attemptId, "attemptId");
      const workerId = yield* requireNonEmpty(input.workerId, "workerId");
      const leaseId = yield* requireNonEmpty(input.leaseId, "leaseId");
      const baseSha = yield* requireNonEmpty(input.baseSha, "baseSha");
      const headSha = yield* requireNonEmpty(input.headSha, "headSha");
      const branchName = yield* requireNonEmpty(input.branchName, "branchName");
      const workspacePath = yield* requireNonEmpty(input.workspacePath, "workspacePath");
      const buildId = yield* requireNonEmpty(input.buildId, "buildId");
      const buildDigest = yield* requireNonEmpty(input.buildDigest, "buildDigest");
      const status = input.status?.trim() || "committed";
      const rawNowMs = yield* currentTimeMs(input.nowMs);
      let nowMs = rawNowMs;
      if (input.nowMs === undefined) {
        const prevRows = yield* sql<{ readonly max_ts: number | null }>`
          SELECT MAX(created_at_ms) AS max_ts
          FROM factory_candidate_manifests
          WHERE correlation_id = ${correlationId}
        `.pipe(Effect.mapError(mapStoreError("recordCandidateManifest")));
        const prevMax = prevRows[0]?.max_ts ?? null;
        if (prevMax !== null && prevMax >= nowMs) {
          nowMs = prevMax + 1;
        }
      }
      const changedPathsJson = encodeJson([...input.changedPaths]);
      const testReportJson =
        input.testReport === undefined || input.testReport === null
          ? null
          : encodeJson(input.testReport);
      const sensitivePathsJson = encodeJson([...(input.sensitivePaths ?? [])]);

      yield* sql`
        INSERT INTO factory_candidate_manifests (
          candidate_id, correlation_id, project_id, request_id, run_id, step_id, attempt_id,
          worker_id, lease_id, lease_fence, base_sha, head_sha, branch_name, workspace_path,
          build_id, build_digest, changed_paths_json, test_report_json,
          sensitive_cleared_by, sensitive_paths_json, status, created_at_ms
        ) VALUES (
          ${candidateId}, ${correlationId}, ${projectId}, ${requestId}, ${runId}, ${stepId}, ${attemptId},
          ${workerId}, ${leaseId}, ${input.leaseFence}, ${baseSha}, ${headSha}, ${branchName}, ${workspacePath},
          ${buildId}, ${buildDigest}, ${changedPathsJson}, ${testReportJson},
          ${input.sensitiveClearedBy ?? null}, ${sensitivePathsJson}, ${status}, ${nowMs}
        )
      `.pipe(Effect.mapError(mapStoreError("recordCandidateManifest")));

      const rows = yield* sql<CandidateManifestRow>`
        SELECT * FROM factory_candidate_manifests WHERE candidate_id = ${candidateId} LIMIT 1
      `.pipe(Effect.mapError(mapStoreError("recordCandidateManifest")));
      if (!rows[0]) {
        return yield* new ExecutionLedgerError({
          reason: "store",
          message: `Candidate manifest ${candidateId} missing after insert.`,
        });
      }
      return rowToCandidateManifest(rows[0]);
    });

  const getLatestCandidateManifest: ExecutionLedgerStore["Service"]["getLatestCandidateManifest"] =
    Effect.fn("ExecutionLedgerStore.getLatestCandidateManifest")(function* (correlationId) {
      const rows = yield* sql<CandidateManifestRow>`
        SELECT * FROM factory_candidate_manifests
        WHERE correlation_id = ${correlationId}
        ORDER BY created_at_ms DESC, candidate_id DESC
        LIMIT 1
      `.pipe(Effect.mapError(mapStoreError("getLatestCandidateManifest")));
      return rows[0] ? Option.some(rowToCandidateManifest(rows[0])) : Option.none();
    });

  const getCandidateManifestById: ExecutionLedgerStore["Service"]["getCandidateManifestById"] =
    Effect.fn("ExecutionLedgerStore.getCandidateManifestById")(function* (candidateId) {
      const rows = yield* sql<CandidateManifestRow>`
        SELECT * FROM factory_candidate_manifests WHERE candidate_id = ${candidateId} LIMIT 1
      `.pipe(Effect.mapError(mapStoreError("getCandidateManifestById")));
      return rows[0] ? Option.some(rowToCandidateManifest(rows[0])) : Option.none();
    });

  const selectDispatchById = (dispatchId: string) =>
    sql<DispatchOutboxRow>`
      SELECT * FROM factory_dispatch_outbox WHERE dispatch_id = ${dispatchId} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? Option.some(rowToDispatch(rows[0])) : Option.none())),
      Effect.mapError(mapStoreError("getDispatchById")),
    );

  const reserveDispatch: ExecutionLedgerStore["Service"]["reserveDispatch"] = Effect.fn(
    "ExecutionLedgerStore.reserveDispatch",
  )(function* (input) {
    const dispatchId =
      input.dispatchId !== undefined
        ? yield* requireNonEmpty(input.dispatchId, "dispatchId")
        : `disp:${NodeCrypto.randomUUID()}`;
    const correlationId = yield* requireNonEmpty(input.correlationId, "correlationId");
    const nodeId = yield* requireNonEmpty(input.nodeId, "nodeId");
    const stepId = yield* requireNonEmpty(input.stepId, "stepId");
    const attemptId = yield* requireNonEmpty(input.attemptId, "attemptId");
    const model = yield* requireNonEmpty(input.model, "model");
    const pricingSource = input.pricingSource ?? "unknown";
    const nowMs = yield* currentTimeMs(input.nowMs);

    yield* sql`
      INSERT INTO factory_dispatch_outbox (
        dispatch_id, correlation_id, node_id, step_id, attempt_id,
        provider_family, model, status, pricing_source,
        created_at_ms, updated_at_ms
      ) VALUES (
        ${dispatchId}, ${correlationId}, ${nodeId}, ${stepId}, ${attemptId},
        ${input.providerFamily}, ${model}, 'reserved', ${pricingSource},
        ${nowMs}, ${nowMs}
      )
    `.pipe(Effect.mapError(mapStoreError("reserveDispatch")));

    const created = yield* selectDispatchById(dispatchId);
    if (Option.isNone(created)) {
      return yield* new ExecutionLedgerError({
        reason: "store",
        message: `Dispatch ${dispatchId} missing after reserve.`,
      });
    }
    return created.value;
  });

  const markDispatched: ExecutionLedgerStore["Service"]["markDispatched"] = Effect.fn(
    "ExecutionLedgerStore.markDispatched",
  )(function* (input) {
    const threadId = yield* requireNonEmpty(input.threadId, "threadId");
    const turnId = yield* requireNonEmpty(input.turnId, "turnId");
    const nowMs = yield* currentTimeMs(input.nowMs);

    const existingOpt = yield* selectDispatchById(input.dispatchId);
    if (Option.isNone(existingOpt)) {
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Dispatch ${input.dispatchId} not found.`,
      });
    }
    const existing = existingOpt.value;
    if (
      existing.status === "dispatched" &&
      existing.threadId === threadId &&
      existing.turnId === turnId
    ) {
      return existing;
    }
    if (existing.status !== "reserved") {
      return yield* new ExecutionLedgerError({
        reason: "conflict",
        message: `Dispatch ${input.dispatchId} cannot transition from "${existing.status}" to "dispatched".`,
      });
    }

    yield* sql`
      UPDATE factory_dispatch_outbox
      SET status = 'dispatched',
          thread_id = ${threadId},
          turn_id = ${turnId},
          updated_at_ms = ${nowMs}
      WHERE dispatch_id = ${input.dispatchId} AND status = 'reserved'
    `.pipe(Effect.mapError(mapStoreError("markDispatched")));

    const updatedOpt = yield* selectDispatchById(input.dispatchId);
    if (Option.isNone(updatedOpt)) {
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Dispatch ${input.dispatchId} not found after markDispatched.`,
      });
    }
    return updatedOpt.value;
  });

  const settleDispatchOnce: ExecutionLedgerStore["Service"]["settleDispatchOnce"] = Effect.fn(
    "ExecutionLedgerStore.settleDispatchOnce",
  )(function* (input) {
    const nowMs = yield* currentTimeMs(input.nowMs);
    const structuredOutputJson =
      input.structuredOutput === undefined || input.structuredOutput === null
        ? null
        : encodeJson(input.structuredOutput);
    const usageJson =
      input.usage === undefined || input.usage === null ? null : encodeJson(input.usage);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const beforeOpt = yield* selectDispatchById(input.dispatchId);
          if (Option.isNone(beforeOpt)) {
            return yield* new ExecutionLedgerError({
              reason: "not_found",
              message: `Dispatch ${input.dispatchId} not found.`,
            });
          }
          const before = beforeOpt.value;
          if (before.settledAtMs !== null) {
            return { settled: false, record: before };
          }

          const pricingSource = input.pricingSource ?? before.pricingSource;
          const rows = yield* sql<{ readonly dispatch_id: string }>`
          UPDATE factory_dispatch_outbox
          SET status = ${input.status},
              structured_output_json = ${structuredOutputJson},
              usage_json = ${usageJson},
              cost_usd = ${input.costUsd ?? null},
              duration_ms = ${input.durationMs ?? null},
              pricing_source = ${pricingSource},
              settled_at_ms = ${nowMs},
              error_message = ${input.errorMessage ?? null},
              updated_at_ms = ${nowMs}
          WHERE dispatch_id = ${input.dispatchId} AND settled_at_ms IS NULL
          RETURNING dispatch_id
        `.pipe(Effect.mapError(mapStoreError("settleDispatchOnce")));

          const afterOpt = yield* selectDispatchById(input.dispatchId);
          if (Option.isNone(afterOpt)) {
            return yield* new ExecutionLedgerError({
              reason: "not_found",
              message: `Dispatch ${input.dispatchId} disappeared during settleDispatchOnce.`,
            });
          }
          return {
            settled: rows.length > 0,
            record: afterOpt.value,
          };
        }),
      )
      .pipe(Effect.mapError(mapStoreError("settleDispatchOnce")));
  });

  const getDispatchById: ExecutionLedgerStore["Service"]["getDispatchById"] = Effect.fn(
    "ExecutionLedgerStore.getDispatchById",
  )(function* (dispatchId) {
    return yield* selectDispatchById(dispatchId);
  });

  const selectWakeupByDecisionId = (decisionId: string) =>
    sql<ApprovalWakeupRow>`
      SELECT * FROM factory_approval_wakeups WHERE decision_id = ${decisionId} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? Option.some(rowToWakeup(rows[0])) : Option.none())),
      Effect.mapError(mapStoreError("getWakeupByDecisionId")),
    );

  const selectWakeupById = (wakeupId: string) =>
    sql<ApprovalWakeupRow>`
      SELECT * FROM factory_approval_wakeups WHERE wakeup_id = ${wakeupId} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? Option.some(rowToWakeup(rows[0])) : Option.none())),
      Effect.mapError(mapStoreError("getWakeupById")),
    );

  const enqueueApprovalWakeup: ExecutionLedgerStore["Service"]["enqueueApprovalWakeup"] = Effect.fn(
    "ExecutionLedgerStore.enqueueApprovalWakeup",
  )(function* (input) {
    const decisionId = yield* requireNonEmpty(input.decisionId, "decisionId");
    const correlationId = yield* requireNonEmpty(input.correlationId, "correlationId");
    const interpretedRunId = yield* requireNonEmpty(input.interpretedRunId, "interpretedRunId");
    const gateId = yield* requireNonEmpty(input.gateId, "gateId");
    const wakeupId =
      input.wakeupId !== undefined
        ? yield* requireNonEmpty(input.wakeupId, "wakeupId")
        : `wk:${NodeCrypto.randomUUID()}`;
    const nowMs = yield* currentTimeMs(input.nowMs);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const inserted = yield* sql<{ readonly wakeup_id: string }>`
          INSERT OR IGNORE INTO factory_approval_wakeups (
            wakeup_id, decision_id, correlation_id, interpreted_run_id, gate_id,
            intent_revision, status, created_at_ms
          ) VALUES (
            ${wakeupId}, ${decisionId}, ${correlationId}, ${interpretedRunId}, ${gateId},
            ${input.intentRevision}, 'pending', ${nowMs}
          )
          RETURNING wakeup_id
        `.pipe(Effect.mapError(mapStoreError("enqueueApprovalWakeup")));

          const recordOpt = yield* selectWakeupByDecisionId(decisionId);
          if (Option.isNone(recordOpt)) {
            return yield* new ExecutionLedgerError({
              reason: "store",
              message: `Approval wakeup for decision ${decisionId} missing after enqueue.`,
            });
          }
          return {
            created: inserted.length > 0,
            wakeup: recordOpt.value,
          };
        }),
      )
      .pipe(Effect.mapError(mapStoreError("enqueueApprovalWakeup")));
  });

  const claimPendingWakeups: ExecutionLedgerStore["Service"]["claimPendingWakeups"] = Effect.fn(
    "ExecutionLedgerStore.claimPendingWakeups",
  )(function* (input) {
    const claimerId = yield* requireNonEmpty(input.claimerId, "claimerId");
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 20)));
    const nowMs = yield* currentTimeMs(input.nowMs);
    const staleClaimTtlMs = Math.max(1_000, Math.floor(input.staleClaimTtlMs ?? 60_000));
    const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? 3));
    const staleCutoffMs = nowMs - staleClaimTtlMs;
    const scopedProjectId =
      input.projectId !== undefined && input.projectId.trim().length > 0
        ? input.projectId.trim()
        : null;

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const pending =
            scopedProjectId !== null
              ? yield* sql<ApprovalWakeupRow>`
                  SELECT w.*
                  FROM factory_approval_wakeups w
                  JOIN factory_execution_correlations c
                    ON c.correlation_id = w.correlation_id
                  WHERE c.project_id = ${scopedProjectId}
                    AND w.attempt_count < ${maxAttempts}
                    AND (
                      w.status = 'pending'
                      OR (w.status = 'claimed' AND w.claimed_at_ms IS NOT NULL AND w.claimed_at_ms < ${staleCutoffMs})
                      OR w.status = 'failed'
                    )
                  ORDER BY w.created_at_ms ASC, w.wakeup_id ASC
                  LIMIT ${limit}
                `
              : yield* sql<ApprovalWakeupRow>`
                  SELECT *
                  FROM factory_approval_wakeups
                  WHERE attempt_count < ${maxAttempts}
                    AND (
                      status = 'pending'
                      OR (status = 'claimed' AND claimed_at_ms IS NOT NULL AND claimed_at_ms < ${staleCutoffMs})
                      OR status = 'failed'
                    )
                  ORDER BY created_at_ms ASC, wakeup_id ASC
                  LIMIT ${limit}
                `;

          const excludedRuns = new Set(
            (input.excludeRunIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
          );
          const claimed: Array<ApprovalWakeupRecord> = [];
          for (const row of pending) {
            if (excludedRuns.has(row.interpreted_run_id)) {
              continue;
            }
            const updated = yield* sql<ApprovalWakeupRow>`
              UPDATE factory_approval_wakeups
              SET status = 'claimed',
                  claimed_by = ${claimerId},
                  claimed_at_ms = ${nowMs},
                  attempt_count = attempt_count + 1
              WHERE wakeup_id = ${row.wakeup_id}
                AND attempt_count < ${maxAttempts}
                AND (
                  status = 'pending'
                  OR (status = 'claimed' AND claimed_at_ms IS NOT NULL AND claimed_at_ms < ${staleCutoffMs})
                  OR status = 'failed'
                )
              RETURNING *
            `;
            if (updated[0]) {
              claimed.push(rowToWakeup(updated[0]));
            }
          }
          return claimed;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("claimPendingWakeups")));
  });

  const touchWakeupClaim: ExecutionLedgerStore["Service"]["touchWakeupClaim"] = Effect.fn(
    "ExecutionLedgerStore.touchWakeupClaim",
  )(function* (input) {
    const nowMs = yield* currentTimeMs(input.nowMs);
    const updated = yield* sql<{ readonly wakeup_id: string }>`
      UPDATE factory_approval_wakeups
      SET claimed_at_ms = ${nowMs}
      WHERE wakeup_id = ${input.wakeupId}
        AND status = 'claimed'
        AND claimed_by = ${input.claimerId}
      RETURNING wakeup_id
    `.pipe(Effect.mapError(mapStoreError("touchWakeupClaim")));
    return updated.length > 0;
  });

  const completeWakeup: ExecutionLedgerStore["Service"]["completeWakeup"] = Effect.fn(
    "ExecutionLedgerStore.completeWakeup",
  )(function* (input) {
    const nowMs = yield* currentTimeMs(input.nowMs);
    const existingOpt = yield* selectWakeupById(input.wakeupId);
    if (Option.isNone(existingOpt)) {
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Approval wakeup ${input.wakeupId} not found.`,
      });
    }
    const existing = existingOpt.value;
    if (existing.status === "completed") {
      return existing;
    }
    if (input.claimerId !== undefined && existing.claimedBy !== input.claimerId) {
      return yield* new ExecutionLedgerError({
        reason: "conflict",
        message: `Approval wakeup ${input.wakeupId} is claimed by "${existing.claimedBy}", not "${input.claimerId}".`,
      });
    }

    yield* sql`
      UPDATE factory_approval_wakeups
      SET status = 'completed',
          completed_at_ms = ${nowMs}
      WHERE wakeup_id = ${input.wakeupId} AND status = 'claimed'
    `.pipe(Effect.mapError(mapStoreError("completeWakeup")));

    const updatedOpt = yield* selectWakeupById(input.wakeupId);
    if (Option.isNone(updatedOpt)) {
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Approval wakeup ${input.wakeupId} not found after complete.`,
      });
    }
    return updatedOpt.value;
  });

  const failWakeup: ExecutionLedgerStore["Service"]["failWakeup"] = Effect.fn(
    "ExecutionLedgerStore.failWakeup",
  )(function* (input) {
    const nowMs = yield* currentTimeMs(input.nowMs);
    const existingOpt = yield* selectWakeupById(input.wakeupId);
    if (Option.isNone(existingOpt)) {
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Approval wakeup ${input.wakeupId} not found.`,
      });
    }
    const existing = existingOpt.value;
    if (existing.status === "failed") {
      return existing;
    }
    if (input.claimerId !== undefined && existing.claimedBy !== input.claimerId) {
      return yield* new ExecutionLedgerError({
        reason: "conflict",
        message: `Approval wakeup ${input.wakeupId} is claimed by "${existing.claimedBy}", not "${input.claimerId}".`,
      });
    }

    yield* sql`
      UPDATE factory_approval_wakeups
      SET status = 'failed',
          last_error = ${input.errorMessage ?? null},
          completed_at_ms = ${nowMs}
      WHERE wakeup_id = ${input.wakeupId} AND status IN ('pending', 'claimed')
    `.pipe(Effect.mapError(mapStoreError("failWakeup")));

    const updatedOpt = yield* selectWakeupById(input.wakeupId);
    if (Option.isNone(updatedOpt)) {
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Approval wakeup ${input.wakeupId} not found after fail.`,
      });
    }
    return updatedOpt.value;
  });

  const getWakeupByDecisionId: ExecutionLedgerStore["Service"]["getWakeupByDecisionId"] = Effect.fn(
    "ExecutionLedgerStore.getWakeupByDecisionId",
  )(function* (decisionId) {
    return yield* selectWakeupByDecisionId(decisionId);
  });

  const selectRevertById = (revertId: string) =>
    sql<RevertOperationRow>`
      SELECT * FROM factory_revert_operations WHERE revert_id = ${revertId} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? Option.some(rowToRevert(rows[0])) : Option.none())),
      Effect.mapError(mapStoreError("getRevertOperation")),
    );

  const recordRevertOperation: ExecutionLedgerStore["Service"]["recordRevertOperation"] = Effect.fn(
    "ExecutionLedgerStore.recordRevertOperation",
  )(function* (input) {
    const revertId =
      input.revertId !== undefined
        ? yield* requireNonEmpty(input.revertId, "revertId")
        : `rev:${NodeCrypto.randomUUID()}`;
    const sourceCorrelationId = yield* requireNonEmpty(
      input.sourceCorrelationId,
      "sourceCorrelationId",
    );
    const sourceMergeSha = yield* requireNonEmpty(input.sourceMergeSha, "sourceMergeSha");
    const revertBranch = yield* requireNonEmpty(input.revertBranch, "revertBranch");
    const actorId = yield* requireNonEmpty(input.actorId, "actorId");
    const reason = yield* requireNonEmpty(input.reason, "reason");
    const status = input.status ?? "planned";
    const nowMs = yield* currentTimeMs(input.nowMs);
    const exactTreeMatch =
      input.exactTreeMatch === undefined || input.exactTreeMatch === null
        ? null
        : input.exactTreeMatch
          ? 1
          : 0;

    yield* sql`
      INSERT INTO factory_revert_operations (
        revert_id, source_correlation_id, source_pr_number, source_merge_sha, source_merge_method,
        pre_run_tree_sha, revert_branch, revert_commit_sha, revert_pr_number, revert_pr_url,
        post_revert_tree_sha, exact_tree_match, status, actor_id, reason, error_message,
        created_at_ms, completed_at_ms
      ) VALUES (
        ${revertId}, ${sourceCorrelationId}, ${input.sourcePrNumber ?? null}, ${sourceMergeSha},
        ${input.sourceMergeMethod}, ${input.preRunTreeSha ?? null}, ${revertBranch},
        ${input.revertCommitSha ?? null}, ${input.revertPrNumber ?? null}, ${input.revertPrUrl ?? null},
        ${input.postRevertTreeSha ?? null}, ${exactTreeMatch}, ${status}, ${actorId}, ${reason},
        ${input.errorMessage ?? null}, ${nowMs}, NULL
      )
    `.pipe(Effect.mapError(mapStoreError("recordRevertOperation")));

    const created = yield* selectRevertById(revertId);
    if (Option.isNone(created)) {
      return yield* new ExecutionLedgerError({
        reason: "store",
        message: `Revert operation ${revertId} missing after insert.`,
      });
    }
    return created.value;
  });

  const getRevertOperation: ExecutionLedgerStore["Service"]["getRevertOperation"] = Effect.fn(
    "ExecutionLedgerStore.getRevertOperation",
  )(function* (revertId) {
    return yield* selectRevertById(revertId);
  });

  const updateRevertOperation: ExecutionLedgerStore["Service"]["updateRevertOperation"] = Effect.fn(
    "ExecutionLedgerStore.updateRevertOperation",
  )(function* (revertId, patch) {
    const existingOpt = yield* selectRevertById(revertId);
    if (Option.isNone(existingOpt)) {
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Revert operation ${revertId} not found.`,
      });
    }
    const prev = existingOpt.value;
    const revertCommitSha =
      patch.revertCommitSha !== undefined ? patch.revertCommitSha : prev.revertCommitSha;
    const revertPrNumber =
      patch.revertPrNumber !== undefined ? patch.revertPrNumber : prev.revertPrNumber;
    const revertPrUrl = patch.revertPrUrl !== undefined ? patch.revertPrUrl : prev.revertPrUrl;
    const postRevertTreeSha =
      patch.postRevertTreeSha !== undefined ? patch.postRevertTreeSha : prev.postRevertTreeSha;
    const exactTreeMatchBool =
      patch.exactTreeMatch !== undefined ? patch.exactTreeMatch : prev.exactTreeMatch;
    const exactTreeMatch = exactTreeMatchBool === null ? null : exactTreeMatchBool ? 1 : 0;
    const status = patch.status ?? prev.status;
    const errorMessage = patch.errorMessage !== undefined ? patch.errorMessage : prev.errorMessage;
    const completedAtMs =
      patch.completedAtMs !== undefined ? patch.completedAtMs : prev.completedAtMs;

    yield* sql`
      UPDATE factory_revert_operations
      SET revert_commit_sha = ${revertCommitSha},
          revert_pr_number = ${revertPrNumber},
          revert_pr_url = ${revertPrUrl},
          post_revert_tree_sha = ${postRevertTreeSha},
          exact_tree_match = ${exactTreeMatch},
          status = ${status},
          error_message = ${errorMessage},
          completed_at_ms = ${completedAtMs}
      WHERE revert_id = ${revertId}
    `.pipe(Effect.mapError(mapStoreError("updateRevertOperation")));

    const updatedOpt = yield* selectRevertById(revertId);
    if (Option.isNone(updatedOpt)) {
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Revert operation ${revertId} missing after update.`,
      });
    }
    return updatedOpt.value;
  });

  const findRevertBySourceCorrelation: ExecutionLedgerStore["Service"]["findRevertBySourceCorrelation"] =
    Effect.fn("ExecutionLedgerStore.findRevertBySourceCorrelation")(
      function* (sourceCorrelationId) {
        const rows = yield* sql<RevertOperationRow>`
        SELECT * FROM factory_revert_operations
        WHERE source_correlation_id = ${sourceCorrelationId}
        ORDER BY created_at_ms DESC, revert_id DESC
        LIMIT 1
      `.pipe(Effect.mapError(mapStoreError("findRevertBySourceCorrelation")));
        return rows[0] ? Option.some(rowToRevert(rows[0])) : Option.none();
      },
    );

  return ExecutionLedgerStore.of({
    createCorrelation,
    getCorrelationByRequest,
    getCorrelationById,
    getCorrelationByInterpretedRun,
    updateCorrelation,
    markBuiltModes,
    recordCandidateManifest,
    getLatestCandidateManifest,
    getCandidateManifestById,
    reserveDispatch,
    markDispatched,
    settleDispatchOnce,
    getDispatchById,
    enqueueApprovalWakeup,
    claimPendingWakeups,
    touchWakeupClaim,
    completeWakeup,
    failWakeup,
    getWakeupByDecisionId,
    recordRevertOperation,
    getRevertOperation,
    updateRevertOperation,
    findRevertBySourceCorrelation,
  });
});

export const layerWith = (
  options: ExecutionLedgerStoreOptions = {},
): Layer.Layer<ExecutionLedgerStore, never, SqlClient.SqlClient> =>
  Layer.effect(ExecutionLedgerStore, make(options));

export const layer: Layer.Layer<ExecutionLedgerStore, never, SqlClient.SqlClient> = layerWith();
