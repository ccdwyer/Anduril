import { REVIEW_NODE_ID } from "@t3tools/shared/factoryWorkflowProposals";
// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto for durable execution ledger entity identifiers.
import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import * as NodeCrypto from "node:crypto";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import type { WorkflowDefinitionV1 } from "@t3tools/contracts/factoryAuthoring";
import type { FactoryBugfixProofView } from "@t3tools/contracts/factoryExecution";
import { PROJECT_CHECKS } from "@t3tools/contracts/factoryPlugins";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { canonicalDefinitionSha256 } from "../authoring/registry/CanonicalSerializer.ts";
import { FACTORY_FROZEN, readInstalledControlMode } from "../steering/FactoryDrainControl.ts";
import { STOCK_SEND_STOPPED } from "../steering/FactoryStockSendGate.ts";
import { makeHeldThreadOf } from "../steering/SteeringStopHolds.ts";
import {
  type BudgetExceededReason,
  detachedBudgetRefusal,
  recordDetachedTurn,
} from "../workflows/DetachedTaskBudget.ts";
import { featureTurnHold } from "../features/FeatureBudget.ts";
import { localDeliveryIntent } from "./LocalDeliveryIntent.ts";
import type { BaselineFinding } from "./BaselineTightening.ts";
import { allowsMemberProviderReservation } from "./MemberProviders.ts";
import { pinCandidatePresets } from "../plugins/host/CandidateVerifierPresets.ts";
import { personLookCriteria } from "./PersonLook.ts";
import { readBugfixProof } from "../verification/BugfixProof.ts";
import { buildsDecision, buildsOffMessage, REVIEW_SWITCH_UNREADABLE } from "./BuildsSwitch.ts";
import type { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";

/** Starts the error of a turn a project owner settled at its estimate. */
export const OWNER_SETTLED = "Settled by project owner";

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
  "cancelled",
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
    reason: Schema.Literals([
      "not_found",
      "conflict",
      "invalid_input",
      "store",
      "budget_cap_reached",
      "frozen",
      "step_stopped",
      "workspace_not_leased",
      "task_limit_reached",
      "builds_disabled",
    ]),
    message: Schema.String,
  },
) {}

export const isExecutionStopped = (status: string) =>
  ["cancelled", "failed", "timed_out", "budget_exceeded", "superseded"].includes(status);

export const matchesWorkflowDefinition = (
  binding: ExecutionCorrelationRecord,
  definition: WorkflowDefinitionV1,
) =>
  (binding.workflowId === null || binding.workflowId === definition.workflowId) &&
  (binding.workflowVersion === null || binding.workflowVersion === definition.version) &&
  (binding.workflowDigest === null ||
    binding.workflowDigest === canonicalDefinitionSha256(definition));

export type ReviewRequirement =
  | { readonly status: "known"; readonly approvals: number }
  | { readonly status: "unprotected" | "unreadable" };

const requiredApprovals = (requirement: ReviewRequirement | undefined) =>
  requirement?.status === "known" ? requirement.approvals : null;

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
  readonly localDelivery?: boolean;
  readonly localDeliveryIssue?: string | null;
  readonly pendingDelivery?: "create" | "merge" | null;
  readonly pendingMergeMethod?: "squash" | "merge" | null;
  readonly pendingMergeBaseSha?: string | null;
  readonly prDecisionId?: string | null;
  readonly prHost?: string;
  /** What review GitHub required of the base branch when the PR opened. Absent on older rows. */
  readonly reviewRequirement?: ReviewRequirement;
  readonly repairHeadSha?: string | null;
  readonly repairReason?: "changes_requested" | "ci_failed" | null;
  readonly prNumber: number | null;
  readonly prUrl: string | null;
  readonly prBranch: string | null;
  readonly prHeadSha: string | null;
  readonly mergeCommitSha: string | null;
  readonly mergeMethod: ExecutionMergeMethod | null;
  readonly landedBaseSha?: string | null;
  readonly landedTreeSha?: string | null;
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
  readonly verifyLease?: Effect.Effect<void, { readonly message: string }>;
  readonly expectedDelivery?: ExecutionCorrelationRecord;
  readonly expectedCandidateId?: string;
  readonly pendingDelivery?: "create" | "merge" | null;
  readonly pendingMergeMethod?: "squash" | "merge" | null;
  readonly pendingMergeBaseSha?: string | null;
  readonly prDecisionId?: string | null;
  readonly prHost?: string | null;
  readonly reviewRequirement?: ReviewRequirement;
  readonly repairHeadSha?: string | null;
  readonly repairReason?: "changes_requested" | "ci_failed" | null;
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
  readonly landedBaseSha?: string | null;
  readonly landedTreeSha?: string | null;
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
  /** What loosens a baseline or edits a policy file; null on candidates recorded before the check. */
  readonly baselineFindings: ReadonlyArray<BaselineFinding> | null;
  readonly status: string;
  readonly createdAtMs: number;
}

export interface RecordCandidateManifestInput {
  readonly verifyLease?: Effect.Effect<void, { readonly message: string }>;
  readonly builtModes?: Omit<MarkBuiltModesInput, "correlationId" | "nowMs">;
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
  /** Required so no recording path can skip the check; an empty list means it ran clean. */
  readonly baselineFindings: ReadonlyArray<BaselineFinding>;
  readonly status?: string;
  readonly nowMs?: number;
}

export interface DispatchOutboxRecord {
  readonly providerInstanceId?: string;
  readonly tariff?: Schema.Json;
  readonly inputDigest: string | null;
  readonly projectId: string | null;
  readonly requestId: string | null;
  readonly debitPending: boolean;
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
  readonly metering?: {
    readonly providerInstanceId?: string;
    readonly tariff?: Schema.Json;
    readonly projectId: ProjectId;
    readonly requestId: FactoryRequestId;
    readonly inputDigest: string;
    readonly continuationThreadId: string | null;
    readonly budget: BudgetEnforcementPort["Service"];
    readonly verifyLease?: Effect.Effect<void, { readonly message: string }>;
  };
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

export interface DispatchResolutionRecord {
  readonly dispatchId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly actorId: string;
  readonly reason: string;
  readonly outcome: "settled_estimate" | "released";
  readonly costUsd: number;
  readonly createdAtMs: number;
}

export interface ResolveUnresolvedDispatchInput {
  readonly dispatchId: string;
  readonly actorId: string;
  readonly reason: string;
  /** Release only a reservation the provider has no message for. Otherwise charge `costUsd`. */
  readonly outcome: "settled_estimate" | "released";
  readonly costUsd: number;
  readonly budget: BudgetEnforcementPort["Service"];
  /** The reservation the owner looked at. A newer one under the same id is left alone. */
  readonly reservation: Pick<DispatchOutboxRecord, "inputDigest" | "createdAtMs">;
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
  readonly revertMergeMethod?: "squash" | "merge" | null;
  readonly revertMergeSha?: string | null;
  readonly revertMergeBaseSha?: string | null;
  readonly postRevertTreeSha: string | null;
  readonly exactTreeMatch: boolean | null;
  readonly status: RevertOperationStatus;
  readonly actorId: string;
  readonly reason: string;
  readonly errorMessage: string | null;
  readonly createdAtMs: number;
  readonly completedAtMs: number | null;
  /** An owner published this revert without its blocked build check. Never cleared. */
  readonly checkSkip?: RevertCheckSkip | null;
}

export interface RevertCheckSkip {
  readonly actorId: string;
  readonly atMs: number;
  readonly reason: string;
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
  readonly expectedOperation?: RevertOperationRecord;
  readonly expectedSource?: ExecutionCorrelationRecord;
  readonly revertMergeMethod?: "squash" | "merge";
  readonly revertMergeSha?: string;
  readonly revertMergeBaseSha?: string;
  readonly revertCommitSha?: string | null;
  readonly revertPrNumber?: number | null;
  readonly revertPrUrl?: string | null;
  readonly postRevertTreeSha?: string | null;
  readonly exactTreeMatch?: boolean | null;
  readonly status?: RevertOperationStatus;
  readonly errorMessage?: string | null;
  readonly completedAtMs?: number | null;
  readonly checkSkip?: RevertCheckSkip;
}

export interface ExecutionLedgerStoreOptions {
  readonly now?: () => number;
  /** Refuse new work for a project whose builds are off. On unless a test opts out. */
  readonly checkBuilds?: boolean;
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
    readonly isLocalReceiptCurrent: (
      expected: ExecutionCorrelationRecord,
      manifest: CandidateManifestRecord,
    ) => Effect.Effect<boolean, ExecutionLedgerError>;
    readonly isDeliveryCurrent: (
      expected: ExecutionCorrelationRecord,
      candidateId: string,
    ) => Effect.Effect<boolean, ExecutionLedgerError>;
    readonly isRevertSourceCurrent: (
      source: ExecutionCorrelationRecord,
    ) => Effect.Effect<boolean, ExecutionLedgerError>;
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
    readonly getCandidateVerification: (candidateId: string) => Effect.Effect<
      | {
          readonly intentRevision: number | null;
          readonly status: string;
          readonly detail: string | null;
          readonly bugfixProof?: FactoryBugfixProofView;
          /** A website whose page check passed. A person still has to judge the change. */
          readonly look?: true;
        }
      | undefined,
      ExecutionLedgerError
    >;
    readonly getLatestCandidateManifest: (
      correlationId: string,
    ) => Effect.Effect<Option.Option<CandidateManifestRecord>, ExecutionLedgerError>;
    readonly getCandidateManifestById: (
      candidateId: string,
    ) => Effect.Effect<Option.Option<CandidateManifestRecord>, ExecutionLedgerError>;

    readonly reserveDispatch: (
      input: ReserveDispatchInput,
    ) => Effect.Effect<DispatchOutboxRecord, ExecutionLedgerError>;
    readonly verifyNewWork: Effect.Effect<void, ExecutionLedgerError>;
    readonly verifyBuilds: (projectId: string) => Effect.Effect<void, ExecutionLedgerError>;
    readonly verifyDispatchStart: (
      reservation: Pick<DispatchOutboxRecord, "dispatchId" | "inputDigest" | "createdAtMs">,
      budget: BudgetEnforcementPort["Service"],
      verifyLease?: Effect.Effect<void, { readonly message: string }>,
    ) => Effect.Effect<void, ExecutionLedgerError>;
    readonly releaseUnlaunched: (
      reservation: DispatchOutboxRecord,
    ) => Effect.Effect<boolean, ExecutionLedgerError>;
    /** Put back a reservation another process released, once its turn is known to be sent. */
    readonly restoreReleased: (
      reservation: DispatchOutboxRecord,
    ) => Effect.Effect<void, ExecutionLedgerError>;
    readonly markDispatched: (
      input: MarkDispatchedInput,
    ) => Effect.Effect<DispatchOutboxRecord, ExecutionLedgerError>;
    readonly settleDispatchOnce: (
      input: SettleDispatchInput,
    ) => Effect.Effect<SettleDispatchResult, ExecutionLedgerError>;
    readonly getDispatchById: (
      dispatchId: string,
    ) => Effect.Effect<Option.Option<DispatchOutboxRecord>, ExecutionLedgerError>;
    /**
     * Owner-settled turns: one audit row, one charge. A repeat returns the first result, except a
     * release once a newer reservation exists under its id.
     */
    readonly getDispatchResolution: (
      dispatchId: string,
    ) => Effect.Effect<Option.Option<DispatchResolutionRecord>, ExecutionLedgerError>;
    readonly resolveUnresolvedDispatch: (
      input: ResolveUnresolvedDispatchInput,
    ) => Effect.Effect<DispatchResolutionRecord, ExecutionLedgerError>;

    readonly listRecoverableDispatches: () => Effect.Effect<
      ReadonlyArray<DispatchOutboxRecord>,
      ExecutionLedgerError
    >;
    readonly applyDispatchDebit: (
      dispatchId: string,
      budget: BudgetEnforcementPort["Service"],
    ) => Effect.Effect<void, ExecutionLedgerError>;

    readonly enqueueApprovalWakeup: (
      input: EnqueueApprovalWakeupInput,
    ) => Effect.Effect<EnqueueApprovalWakeupResult, ExecutionLedgerError>;
    readonly claimPendingWakeups: (input: {
      readonly claimerId: string;
      readonly projectId?: string;
      readonly excludeRunIds?: ReadonlyArray<string>;
      readonly excludeWakeupIds?: ReadonlyArray<string>;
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
      readonly claimerId: string;
      readonly nowMs?: number;
    }) => Effect.Effect<ApprovalWakeupRecord, ExecutionLedgerError>;
    readonly failWakeup: (input: {
      readonly wakeupId: string;
      readonly claimerId: string;
      readonly errorMessage?: string | null;
      readonly held?: boolean;
      readonly checkpointFailed?: boolean;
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
    /** Every rollback attempt for a source, oldest first. */
    readonly listRevertOperationsBySource: (
      sourceCorrelationId: string,
    ) => Effect.Effect<ReadonlyArray<RevertOperationRecord>, ExecutionLedgerError>;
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
  readonly pending_delivery: "create" | "merge" | null;
  readonly pending_merge_method: "squash" | "merge" | null;
  readonly pending_merge_base_sha: string | null;
  readonly pr_decision_id: string | null;
  readonly pr_host: string | null;
  readonly required_approvals: number | null;
  readonly review_requirement: ReviewRequirement["status"] | null;
  readonly repair_head_sha: string | null;
  readonly repair_reason: "changes_requested" | "ci_failed" | null;
  readonly pr_number: number | null;
  readonly pr_url: string | null;
  readonly pr_branch: string | null;
  readonly pr_head_sha: string | null;
  readonly local_delivery: string | null;
  readonly local_delivery_issue: string | null;
  readonly merge_commit_sha: string | null;
  readonly merge_method: ExecutionMergeMethod | null;
  readonly landed_base_sha: string | null;
  readonly landed_tree_sha: string | null;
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
  readonly detached_path?: string | null;
  readonly build_id: string;
  readonly build_digest: string;
  readonly changed_paths_json: string;
  readonly test_report_json: string | null;
  readonly sensitive_cleared_by: SensitiveClearedBy | null;
  readonly sensitive_paths_json: string;
  readonly baseline_findings_json: string | null;
  readonly status: string;
  readonly created_at_ms: number;
}

interface DispatchOutboxRow {
  readonly provider_instance_id: string | null;
  readonly tariff_json: string | null;
  readonly input_digest: string | null;
  readonly project_id: string | null;
  readonly request_id: string | null;
  readonly debit_pending: number;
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
  readonly revert_merge_method: "squash" | "merge" | null;
  readonly revert_merge_sha: string | null;
  readonly revert_merge_base_sha: string | null;
  readonly post_revert_tree_sha: string | null;
  readonly exact_tree_match: number | null;
  readonly status: RevertOperationStatus;
  readonly actor_id: string;
  readonly reason: string;
  readonly error_message: string | null;
  readonly created_at_ms: number;
  readonly completed_at_ms: number | null;
  readonly check_skipped_by?: string | null;
  readonly check_skipped_at_ms?: number | null;
  readonly check_skipped_reason?: string | null;
}

const isLedgerError = Schema.is(ExecutionLedgerError);

const mapStoreError =
  (operation: string) =>
  (cause: unknown): ExecutionLedgerError => {
    if (isLedgerError(cause)) return cause;
    if (SqlError.isSqlError(cause)) {
      if (String(cause.reason.cause).includes("Execution run already bound")) {
        return new ExecutionLedgerError({
          reason: "conflict",
          message:
            "This workflow run already belongs to a request. Check the existing binding before retrying.",
        });
      }
      if (cause.reason._tag === "UniqueViolation") {
        return new ExecutionLedgerError({
          reason: "conflict",
          message: `${operation} conflicts with an existing ledger record. Refresh before retrying.`,
        });
      }
    }
    return new ExecutionLedgerError({
      reason: "store",
      message: `Could not complete ${operation}. Check the execution ledger before retrying.`,
    });
  };

export const readMemberBudgetHold = Effect.fn("ExecutionLedgerStore.readMemberBudgetHold")(
  function* (
    sql: SqlClient.SqlClient,
    projectId: string,
    actor: string | null,
    excludeDispatchId: string | null = null,
  ) {
    if (!actor) {
      const [capped] = yield* sql`SELECT 1 FROM factory_member_settings
        WHERE project_id=${projectId} AND max_cost_usd IS NOT NULL LIMIT 1`;
      return capped ? ("owner" as const) : null;
    }
    const [limit] = yield* sql<{ max_cost_usd: number }>`
      SELECT max_cost_usd FROM factory_member_settings
      WHERE project_id=${projectId} AND actor_id=${actor} AND max_cost_usd IS NOT NULL
    `;
    if (!limit) return null;
    const [usage] = yield* sql<{ spent: number; pending: number }>`
      SELECT ROUND(COALESCE(SUM(cost_usd),0),6) AS spent,
        COUNT(*) FILTER (WHERE settled_at_ms IS NULL OR cost_usd IS NULL OR debit_pending=1) AS pending
      FROM factory_dispatch_outbox WHERE project_id=${projectId} AND billing_actor_id=${actor}
        AND input_digest IS NOT NULL AND dispatch_id IS DISTINCT FROM ${excludeDispatchId}
    `;
    if (usage?.pending) return "pending" as const;
    return !usage || usage.spent >= limit.max_cost_usd ? ("limit" as const) : null;
  },
);

export const readBudgetReservation = Effect.fn("ExecutionLedgerStore.readBudgetReservation")(
  function* (
    sql: SqlClient.SqlClient,
    projectId: string,
    requestId: string,
    projectCapped: boolean,
    excludeDispatchId: string | null = null,
  ) {
    const [other] = yield* sql<{ readonly dispatch_id: string }>`
      SELECT dispatch_id FROM factory_dispatch_outbox
      WHERE project_id = ${projectId} AND dispatch_id IS DISTINCT FROM ${excludeDispatchId}
        AND (${projectCapped ? 1 : 0} = 1 OR request_id = ${requestId})
        AND (settled_at_ms IS NULL OR debit_pending = 1) LIMIT 1
    `;
    return other?.dispatch_id ?? null;
  },
);

export const readUnresolvedDispatches = Effect.fn("ExecutionLedgerStore.readUnresolvedDispatches")(
  function* (bootTime: number) {
    const sql = yield* SqlClient.SqlClient;
    // Legacy turns without input digests cannot be automatically replayed or recharged.
    return yield* sql<{
      dispatchId: string;
      recovery: "legacy" | "debit" | "acceptance" | "result";
    }>`
    SELECT dispatch_id AS dispatchId,
      CASE WHEN input_digest IS NULL THEN 'legacy' WHEN debit_pending = 1 THEN 'debit'
           WHEN status='reserved' THEN 'acceptance' ELSE 'result' END AS recovery
    FROM factory_dispatch_outbox
    WHERE created_at_ms < ${bootTime} AND (settled_at_ms IS NULL OR debit_pending=1)
    ORDER BY created_at_ms,dispatch_id LIMIT 20
  `.pipe(Effect.mapError(mapStoreError("readUnresolvedDispatches")));
  },
);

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

const BaselineFindingsJson = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      kind: Schema.Literals([
        "policy_file",
        "baseline_file",
        "skip_added",
        "threshold_loosened",
        "unchecked",
      ]),
      path: Schema.String,
      detail: Schema.String,
    }),
  ),
);
const decodeBaselineFindingsJson = Schema.decodeUnknownOption(BaselineFindingsJson);
const encodeBaselineFindingsJson = Schema.encodeSync(BaselineFindingsJson);

// Unreadable findings cannot clear a candidate.
const decodeBaselineFindings = (raw: string | null): ReadonlyArray<BaselineFinding> | null =>
  raw === null
    ? null
    : Option.getOrElse(decodeBaselineFindingsJson(raw), () => [
        {
          kind: "unchecked" as const,
          path: "",
          detail: "Factory could not read the recorded baseline check for this candidate.",
        },
      ]);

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
  pendingDelivery: row.pending_delivery,
  pendingMergeMethod: row.pending_merge_method,
  pendingMergeBaseSha: row.pending_merge_base_sha,
  prDecisionId: row.pr_decision_id,
  ...(row.pr_host != null ? { prHost: row.pr_host } : {}),
  ...(row.review_requirement === "known" && row.required_approvals != null
    ? { reviewRequirement: { status: "known" as const, approvals: row.required_approvals } }
    : row.review_requirement === "unprotected" || row.review_requirement === "unreadable"
      ? { reviewRequirement: { status: row.review_requirement } }
      : {}),
  repairHeadSha: row.repair_head_sha,
  repairReason: row.repair_reason,
  prNumber: row.pr_number,
  prUrl: row.pr_url,
  prBranch: row.pr_branch,
  prHeadSha: row.pr_head_sha,
  ...(row.local_delivery
    ? { localDelivery: row.status === "merged", localDeliveryIssue: row.local_delivery_issue }
    : {}),
  mergeCommitSha: row.merge_commit_sha,
  mergeMethod: row.merge_method,
  landedBaseSha: row.landed_base_sha,
  landedTreeSha: row.landed_tree_sha,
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
  workspacePath: row.detached_path ?? row.workspace_path,
  buildId: row.build_id,
  buildDigest: row.build_digest,
  changedPaths: decodeStringArray(row.changed_paths_json),
  testReport: decodeJsonOrNull(row.test_report_json),
  sensitiveClearedBy: row.sensitive_cleared_by,
  sensitivePaths: decodeStringArray(row.sensitive_paths_json),
  baselineFindings: decodeBaselineFindings(row.baseline_findings_json ?? null),
  status: row.status,
  createdAtMs: row.created_at_ms,
});

const rowToDispatch = (row: DispatchOutboxRow): DispatchOutboxRecord => ({
  ...(row.provider_instance_id == null ? {} : { providerInstanceId: row.provider_instance_id }),
  ...(row.tariff_json == null ? {} : { tariff: decodeJsonOrNull(row.tariff_json) }),
  dispatchId: row.dispatch_id,
  inputDigest: row.input_digest,
  projectId: row.project_id,
  requestId: row.request_id,
  debitPending: row.debit_pending === 1,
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
  revertMergeMethod: row.revert_merge_method,
  revertMergeSha: row.revert_merge_sha,
  revertMergeBaseSha: row.revert_merge_base_sha,
  postRevertTreeSha: row.post_revert_tree_sha,
  exactTreeMatch: row.exact_tree_match === null ? null : row.exact_tree_match === 1,
  status: row.status,
  actorId: row.actor_id,
  reason: row.reason,
  errorMessage: row.error_message,
  createdAtMs: row.created_at_ms,
  completedAtMs: row.completed_at_ms,
  checkSkip:
    row.check_skipped_by && row.check_skipped_at_ms != null && row.check_skipped_reason
      ? {
          actorId: row.check_skipped_by,
          atMs: row.check_skipped_at_ms,
          reason: row.check_skipped_reason,
        }
      : null,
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
        SELECT * FROM factory_execution_correlations WHERE interpreted_run_id = ${interpretedRunId} LIMIT 2
      `.pipe(Effect.mapError(mapStoreError("getCorrelationByInterpretedRun")));
      if (rows.length > 1)
        return yield* new ExecutionLedgerError({
          reason: "conflict",
          message:
            "Multiple requests reference this workflow run. Reconcile the request bindings before resuming.",
        });
      return rows[0] ? Option.some(rowToCorrelation(rows[0])) : Option.none();
    });

  // A delayed provider reply must not replace another run's target, claim or receipt.
  const deliverySnapshot = (expected: ExecutionCorrelationRecord, candidateId?: string) => {
    const candidateGuard =
      candidateId !== undefined
        ? sql`AND ${candidateId} = (
          SELECT CASE WHEN status = 'committed' THEN candidate_id END
          FROM factory_candidate_manifests
          WHERE correlation_id = ${expected.correlationId}
          ORDER BY created_at_ms DESC, candidate_id DESC LIMIT 1
        )`
        : sql``;
    return sql`AND intent_revision = ${expected.intentRevision}
            AND (status = ${expected.status} OR
              (pr_number IS NULL AND status IN ('running','waiting_approval','completed')))
            AND pm_thread_id IS NOT DISTINCT FROM ${expected.pmThreadId}
            AND pm_actor_id IS NOT DISTINCT FROM ${expected.pmActorId}
            AND interpreted_run_id IS NOT DISTINCT FROM ${expected.interpretedRunId}
            AND repo IS NOT DISTINCT FROM ${expected.repo}
            AND base_sha IS NOT DISTINCT FROM ${expected.baseSha}
            AND pre_run_tree_sha IS NOT DISTINCT FROM ${expected.preRunTreeSha}
            AND repo_path IS NOT DISTINCT FROM ${expected.repoPath}
            AND worktree_root IS NOT DISTINCT FROM ${expected.worktreeRoot}
            AND workspace_path IS NOT DISTINCT FROM ${expected.workspacePath}
            AND base_branch IS NOT DISTINCT FROM ${expected.baseBranch}
            AND pr_number IS NOT DISTINCT FROM ${expected.prNumber}
            AND pr_url IS NOT DISTINCT FROM ${expected.prUrl}
            AND pr_branch IS NOT DISTINCT FROM ${expected.prBranch}
            AND pr_head_sha IS NOT DISTINCT FROM ${expected.prHeadSha}
            AND merge_commit_sha IS NOT DISTINCT FROM ${expected.mergeCommitSha}
            AND merge_method IS NOT DISTINCT FROM ${expected.mergeMethod}
            AND landed_base_sha IS NOT DISTINCT FROM ${expected.landedBaseSha ?? null}
            AND landed_tree_sha IS NOT DISTINCT FROM ${expected.landedTreeSha ?? null}
            AND pending_delivery IS NOT DISTINCT FROM ${expected.pendingDelivery ?? null}
            AND pending_merge_method IS NOT DISTINCT FROM ${expected.pendingMergeMethod ?? null}
            AND pending_merge_base_sha IS NOT DISTINCT FROM ${expected.pendingMergeBaseSha ?? null}
            AND pr_decision_id IS NOT DISTINCT FROM ${expected.prDecisionId ?? null}
            AND pr_host IS NOT DISTINCT FROM ${expected.prHost ?? null}
            AND review_requirement IS NOT DISTINCT FROM ${expected.reviewRequirement?.status ?? null}
            AND required_approvals IS NOT DISTINCT FROM ${requiredApprovals(expected.reviewRequirement)}
            AND repair_head_sha IS NOT DISTINCT FROM ${expected.repairHeadSha ?? null}
            AND repair_reason IS NOT DISTINCT FROM ${expected.repairReason ?? null}
            ${candidateGuard}`;
  };

  const deliveryGuard = (expected: ExecutionCorrelationRecord, candidateId?: string) =>
    sql`AND local_delivery IS NULL ${deliverySnapshot(expected, candidateId)}`;

  // The saved intent becomes a receipt only after the branch update. It never authorizes a PR.
  const decodeReceipt = Schema.decodeUnknownOption(localDeliveryIntent, {
    onExcessProperty: "error",
  });
  const isLocalReceiptCurrent: ExecutionLedgerStore["Service"]["isLocalReceiptCurrent"] = Effect.fn(
    "ExecutionLedgerStore.isLocalReceiptCurrent",
  )(function* (expected, manifest) {
    if (
      !expected.localDelivery ||
      expected.status !== "merged" ||
      expected.interpretedRunId !== manifest.runId ||
      expected.correlationId !== manifest.correlationId ||
      expected.mergeCommitSha !== manifest.headSha ||
      expected.landedBaseSha !== manifest.baseSha
    )
      return false;
    const [row] = yield* sql<{ local_delivery: string }>`
      SELECT local_delivery FROM factory_execution_correlations
      WHERE correlation_id = ${expected.correlationId} AND status = 'merged'
        AND project_id = ${manifest.projectId} AND request_id = ${manifest.requestId}
        AND repo IS NULL AND pr_number IS NULL AND pending_delivery IS NULL
        ${deliverySnapshot(expected, manifest.candidateId)}
    `.pipe(Effect.mapError(mapStoreError("isLocalReceiptCurrent")));
    const receipt = Option.getOrUndefined(decodeReceipt(row?.local_delivery));
    return (
      !!receipt &&
      receipt.decisionId.trim().length > 0 &&
      receipt.candidateId === manifest.candidateId &&
      receipt.headSha === manifest.headSha &&
      receipt.buildId === manifest.buildId &&
      receipt.revision === expected.intentRevision &&
      receipt.baseSha === manifest.baseSha &&
      receipt.baseSha === expected.baseSha &&
      receipt.baseBranch === expected.baseBranch &&
      receipt.repoPath === expected.repoPath
    );
  });

  const isDeliveryCurrent: ExecutionLedgerStore["Service"]["isDeliveryCurrent"] = Effect.fn(
    "ExecutionLedgerStore.isDeliveryCurrent",
  )(function* (expected, candidateId) {
    const rows = yield* sql`
      SELECT 1 FROM factory_execution_correlations
      WHERE correlation_id = ${expected.correlationId} AND status <> 'cancelled'
        ${deliveryGuard(expected, candidateId)}
    `.pipe(Effect.mapError(mapStoreError("isDeliveryCurrent")));
    return rows.length === 1;
  });

  const revertSourceGuard = (source: ExecutionCorrelationRecord) =>
    sql`correlation_id = ${source.correlationId} AND status = 'merged'
      AND COALESCE(source_landed_shas_json, '[]') = ${encodeJson(source.sourceLandedShas)}
      ${deliveryGuard(source)}`;

  const isRevertSourceCurrent: ExecutionLedgerStore["Service"]["isRevertSourceCurrent"] = Effect.fn(
    "ExecutionLedgerStore.isRevertSourceCurrent",
  )(function* (source) {
    const rows = yield* sql`
      SELECT 1 FROM factory_execution_correlations WHERE ${revertSourceGuard(source)}
    `.pipe(Effect.mapError(mapStoreError("isRevertSourceCurrent")));
    return rows.length === 1;
  });

  const updateCorrelation: ExecutionLedgerStore["Service"]["updateCorrelation"] = Effect.fn(
    "ExecutionLedgerStore.updateCorrelation",
  )(function* (correlationId, patch) {
    // A successful refresh can leave the PR fields unchanged. Fence older review results
    // even if both reads finish in the same millisecond.
    const review =
      patch.expectedCandidateId !== undefined && patch.expectedDelivery?.prNumber != null
        ? patch.expectedDelivery
        : null;
    const now = yield* currentTimeMs(patch.nowMs);
    const changes = {
      pm_thread_id: patch.pmThreadId,
      pm_actor_id: patch.pmActorId,
      outer_run_id: patch.outerRunId,
      interpreted_run_id: patch.interpretedRunId,
      workflow_id: patch.workflowId,
      workflow_version: patch.workflowVersion,
      workflow_digest: patch.workflowDigest,
      intent_revision: patch.intentRevision,
      spec_id: patch.specId,
      criteria_hash: patch.criteriaHash,
      yolo_enabled: patch.yoloEnabled === undefined ? undefined : Number(patch.yoloEnabled),
      yeet_enabled: patch.yeetEnabled === undefined ? undefined : Number(patch.yeetEnabled),
      pending_delivery: patch.pendingDelivery,
      pending_merge_method: patch.pendingMergeMethod,
      pending_merge_base_sha: patch.pendingMergeBaseSha,
      pr_decision_id: patch.prDecisionId,
      pr_host: patch.prHost,
      review_requirement: patch.reviewRequirement?.status,
      required_approvals:
        patch.reviewRequirement === undefined
          ? undefined
          : requiredApprovals(patch.reviewRequirement),
      repair_head_sha: patch.repairHeadSha,
      repair_reason: patch.repairReason,
      pr_number: patch.prNumber,
      pr_url: patch.prUrl,
      pr_branch: patch.prBranch,
      pr_head_sha: patch.prHeadSha,
      merge_commit_sha: patch.mergeCommitSha,
      merge_method: patch.mergeMethod,
      landed_base_sha: patch.landedBaseSha,
      landed_tree_sha: patch.landedTreeSha,
      pre_run_tree_sha: patch.preRunTreeSha,
      repo: patch.repo,
      repo_path: patch.repoPath,
      worktree_root: patch.worktreeRoot,
      base_branch: patch.baseBranch,
      workspace_path: patch.workspacePath,
      base_sha: patch.baseSha,
      source_landed_shas_json:
        patch.sourceLandedShas === undefined ? undefined : encodeJson(patch.sourceLandedShas),
      status: patch.status?.trim(),
    };
    const fields = Object.fromEntries(
      Object.entries(changes).filter(([, value]) => value !== undefined),
    );
    const update = sql<CorrelationRow>`
      UPDATE factory_execution_correlations
      SET updated_at_ms = MAX(updated_at_ms + ${review ? 1 : 0}, ${now})
          ${Object.keys(fields).length ? sql`, ${sql.update(fields)}` : sql``}
      WHERE correlation_id = ${correlationId} AND intent_revision <= COALESCE(${patch.intentRevision ?? null}, intent_revision)
      ${patch.expectedDelivery ? deliveryGuard(patch.expectedDelivery, patch.expectedCandidateId) : sql``}
      ${review ? sql`AND updated_at_ms = ${review.updatedAtMs}` : sql``}
      RETURNING *
    `;
    const [updated] = yield* (
      patch.verifyLease
        ? sql.withTransaction(
            patch.verifyLease.pipe(
              Effect.mapError(
                ({ message }) => new ExecutionLedgerError({ reason: "conflict", message }),
              ),
              Effect.andThen(update),
            ),
          )
        : update
    ).pipe(Effect.mapError(mapStoreError("updateCorrelation")));
    if (updated) return rowToCorrelation(updated);
    if (Option.isSome(yield* selectCorrelationById(correlationId))) {
      return yield* new ExecutionLedgerError({
        reason: "conflict",
        message: "This request has a newer revision. Refresh the request before retrying.",
      });
    }
    return yield* new ExecutionLedgerError({
      reason: "not_found",
      message: `Execution correlation ${correlationId} not found.`,
    });
  });

  /**
   * Sticky mode provenance: once `yolo_built` or `yeet_built` is set to true, turning
   * `yolo_enabled` or `yeet_enabled` off NEVER clears `yolo_built` / `yeet_built`.
   */
  const markBuiltModes: ExecutionLedgerStore["Service"]["markBuiltModes"] = Effect.fn(
    "ExecutionLedgerStore.markBuiltModes",
  )(function* (input) {
    const nowMs = yield* currentTimeMs(input.nowMs);
    const nextYoloEnabled = input.yoloEnabled === undefined ? null : Number(input.yoloEnabled);
    const nextYeetEnabled = input.yeetEnabled === undefined ? null : Number(input.yeetEnabled);
    const markYolo = input.yoloBuilt ? 1 : 0;
    const markYeet = input.yeetBuilt ? 1 : 0;

    const [updated] = yield* sql<CorrelationRow>`
      UPDATE factory_execution_correlations
      SET yolo_enabled = COALESCE(${nextYoloEnabled}, yolo_enabled),
          yeet_enabled = COALESCE(${nextYeetEnabled}, yeet_enabled),
          yolo_built = MAX(yolo_built, ${markYolo}),
          yeet_built = MAX(yeet_built, ${markYeet}),
          updated_at_ms = MAX(updated_at_ms, ${nowMs})
      WHERE correlation_id = ${input.correlationId}
      RETURNING *
    `.pipe(Effect.mapError(mapStoreError("markBuiltModes")));
    if (!updated)
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Execution correlation ${input.correlationId} not found.`,
      });
    return rowToCorrelation(updated);
  });

  const recordCandidateManifest: ExecutionLedgerStore["Service"]["recordCandidateManifest"] =
    Effect.fn("ExecutionLedgerStore.recordCandidateManifest")(
      function* (input) {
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
        const verifyLease = input.verifyLease?.pipe(
          Effect.mapError(
            ({ message }) => new ExecutionLedgerError({ reason: "conflict", message }),
          ),
        );
        // Two workers can read the same paid receipt before either saves the candidate.
        if (verifyLease && status === "committed") {
          const [saved] = yield* sql<CandidateManifestRow>`
            SELECT * FROM factory_candidate_manifests
            WHERE correlation_id=${correlationId} AND run_id=${runId}
              AND step_id=${stepId} AND attempt_id=${attemptId} AND status='committed'
            ORDER BY created_at_ms DESC, candidate_id DESC LIMIT 1
          `.pipe(Effect.mapError(mapStoreError("recordCandidateManifest")));
          if (saved) {
            yield* verifyLease;
            if (
              saved.project_id !== projectId ||
              saved.request_id !== requestId ||
              saved.workspace_path !== workspacePath ||
              saved.branch_name !== branchName ||
              saved.base_sha !== baseSha ||
              saved.head_sha !== headSha ||
              saved.build_digest !== buildDigest
            ) {
              return yield* new ExecutionLedgerError({
                reason: "conflict",
                message:
                  "Could not save the workflow receipt. Reconcile the existing run before resubmitting.",
              });
            }
            return rowToCandidateManifest(saved);
          }
        }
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
        const baselineFindingsJson = encodeBaselineFindingsJson(input.baselineFindings);

        yield* sql`
        INSERT INTO factory_candidate_manifests (
          candidate_id, correlation_id, project_id, request_id, run_id, step_id, attempt_id,
          worker_id, lease_id, lease_fence, base_sha, head_sha, branch_name, workspace_path,
          build_id, build_digest, changed_paths_json, test_report_json,
          sensitive_cleared_by, sensitive_paths_json, baseline_findings_json, status, created_at_ms
        ) VALUES (
          ${candidateId}, ${correlationId}, ${projectId}, ${requestId}, ${runId}, ${stepId}, ${attemptId},
          ${workerId}, ${leaseId}, ${input.leaseFence}, ${baseSha}, ${headSha}, ${branchName}, ${workspacePath},
          ${buildId}, ${buildDigest}, ${changedPathsJson}, ${testReportJson},
          ${input.sensitiveClearedBy ?? null}, ${sensitivePathsJson}, ${baselineFindingsJson},
          ${status}, ${nowMs}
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
        if (status === "committed") {
          // Select at insertion only. A replay or later opt-in never schedules earlier builds.
          yield* sql`INSERT OR IGNORE INTO factory_project_checks(candidate_id,script,command,head)
            SELECT ${candidateId},j.key,CASE j.key WHEN 'test' THEN 'npm test' ELSE 'npm run '||j.key END,${headSha}
            FROM factory_plugin_project_bindings b, json_each(b.config_json) j
            WHERE b.project_id=${projectId} AND b.plugin_name=${PROJECT_CHECKS} AND b.enabled=1
              AND b.requires_review=0 AND j.key IN ('test','lint','typecheck') AND j.type='true'
              AND NOT EXISTS(SELECT 1 FROM factory_project_admissions WHERE request_id=${requestId})`.pipe(
            Effect.ignore,
          );
          if (input.builtModes) {
            yield* markBuiltModes({ ...input.builtModes, correlationId, nowMs });
          }
          yield* pinCandidatePresets(sql, projectId, candidateId).pipe(
            Effect.mapError(mapStoreError("recordCandidateManifest")),
          );
        }
        // The manifest and its verification job must roll back together on lease loss.
        if (verifyLease) yield* verifyLease;
        return rowToCandidateManifest(rows[0]);
      },
      (effect) =>
        sql.withTransaction(effect).pipe(Effect.mapError(mapStoreError("recordCandidateManifest"))),
    );

  // Keep the immutable historical manifest, but never hand its path to a live
  // checkout reader. The SQLite file itself cannot contain a worktree.
  const candidateColumns = sql`m.*, CASE WHEN EXISTS (
    SELECT 1 FROM factory_candidate_job_history h WHERE h.rerun_command_id='restore:'||m.candidate_id
      AND h.candidate_id=m.candidate_id AND h.rerun_by='system:restore'
  ) THEN (SELECT file FROM pragma_database_list WHERE name='main') || '/detached/worktree' END AS detached_path`;

  const getLatestCandidateManifest: ExecutionLedgerStore["Service"]["getLatestCandidateManifest"] =
    Effect.fn("ExecutionLedgerStore.getLatestCandidateManifest")(function* (correlationId) {
      const rows = yield* sql<CandidateManifestRow>`
        SELECT ${candidateColumns} FROM factory_candidate_manifests m
        WHERE correlation_id = ${correlationId}
        ORDER BY created_at_ms DESC, candidate_id DESC
        LIMIT 1
      `.pipe(Effect.mapError(mapStoreError("getLatestCandidateManifest")));
      return rows[0] ? Option.some(rowToCandidateManifest(rows[0])) : Option.none();
    });

  const getCandidateManifestById: ExecutionLedgerStore["Service"]["getCandidateManifestById"] =
    Effect.fn("ExecutionLedgerStore.getCandidateManifestById")(function* (candidateId) {
      const rows = yield* sql<CandidateManifestRow>`
        SELECT ${candidateColumns} FROM factory_candidate_manifests m WHERE candidate_id = ${candidateId} LIMIT 1
      `.pipe(Effect.mapError(mapStoreError("getCandidateManifestById")));
      return rows[0] ? Option.some(rowToCandidateManifest(rows[0])) : Option.none();
    });

  const checkReceiptOwner = Effect.fn("ExecutionLedgerStore.checkReceiptOwner")(function* (
    row: DispatchOutboxRow | undefined,
  ) {
    if (!row?.turn_id || !row.thread_id) return;
    const [other] = yield* sql`SELECT 1 FROM factory_dispatch_outbox
      WHERE thread_id=${row.thread_id} AND turn_id=${row.turn_id} AND dispatch_id!=${row.dispatch_id}
      LIMIT 1`;
    if (other) {
      return yield* new ExecutionLedgerError({
        reason: "conflict",
        message:
          "This dispatch no longer matches the provider receipt. Reconcile the original thread and turn before retrying.",
      });
    }
  });

  const selectDispatchById = (dispatchId: string) =>
    sql<DispatchOutboxRow>`
      SELECT * FROM factory_dispatch_outbox WHERE dispatch_id = ${dispatchId} LIMIT 1
    `.pipe(
      Effect.tap(([row]) => checkReceiptOwner(row)),
      Effect.map((rows) => (rows[0] ? Option.some(rowToDispatch(rows[0])) : Option.none())),
      Effect.mapError(mapStoreError("getDispatchById")),
    );

  const heldThreadOf = yield* makeHeldThreadOf;
  const verifyNewWork = Effect.gen(function* () {
    if ((yield* readInstalledControlMode(sql)) === "freeze") {
      return yield* new ExecutionLedgerError({ reason: "frozen", message: FACTORY_FROZEN });
    }
  }).pipe(Effect.mapError(mapStoreError("verifyNewWork")));
  const verifyBuilds = Effect.fn("ExecutionLedgerStore.verifyBuilds")(function* (
    projectId: string,
    review = false,
  ) {
    if (options.checkBuilds === false) return;
    const off = yield* buildsDecision(sql, projectId);
    // A switch that couldn't be read refuses as a storage failure, which retries; only a
    // confirmed off is final.
    if (off)
      return yield* new ExecutionLedgerError({
        reason:
          off === "unchecked" || (review && off === "unreadable") ? "store" : "builds_disabled",
        message:
          review && (off === "unchecked" || off === "unreadable")
            ? REVIEW_SWITCH_UNREADABLE
            : buildsOffMessage(off),
      });
  });

  const verifyDispatchStart: ExecutionLedgerStore["Service"]["verifyDispatchStart"] = Effect.fn(
    "ExecutionLedgerStore.verifyDispatchStart",
  )(
    function* ({ dispatchId, inputDigest, createdAtMs }, budget, verifyLease) {
      const [reservation] = yield* sql<{
        node_id: string;
        project_id: string;
        request_id: string;
        billing_actor_id: string | null;
        thread_id: string | null;
      }>`
        SELECT project_id, request_id, billing_actor_id, thread_id, node_id FROM factory_dispatch_outbox
        WHERE dispatch_id=${dispatchId} AND input_digest=${inputDigest} AND created_at_ms=${createdAtMs}
          AND status='reserved' AND turn_id IS NULL AND settled_at_ms IS NULL
      `;
      if (!reservation) {
        return yield* new ExecutionLedgerError({
          reason: "conflict",
          message: "Reconcile the request bindings before resuming.",
        });
      }
      // Builds switched off refuse before anything else is checked or held.
      yield* verifyBuilds(reservation.project_id, reservation.node_id === REVIEW_NODE_ID);
      const projectId = ProjectId.make(reservation.project_id);
      const requestId = FactoryRequestId.make(reservation.request_id);
      if (requestId.startsWith("freq:")) {
        const [stopped] = yield* sql`SELECT 1 FROM factory_feature_children t
          JOIN factory_feature_runs f ON f.feature_id=t.feature_id
          WHERE t.request_id=${requestId} AND f.project_id=${projectId}
          AND (f.retired=1 OR NOT EXISTS (
            SELECT 1 FROM factory_execution_correlations c JOIN factory_workflow_starter_runs s ON s.run_id=c.outer_run_id
            WHERE c.outer_run_id=f.active_run_id AND c.project_id=f.project_id AND c.request_id=f.request_id
            AND c.status='running' AND s.status='pending'))`;
        if (stopped)
          return yield* new ExecutionLedgerError({
            reason: "conflict",
            message: "The parent feature is no longer running.",
          });
      }
      const memberHold = yield* readMemberBudgetHold(
        sql,
        projectId,
        reservation.billing_actor_id,
        dispatchId,
      );
      if (memberHold) {
        return yield* new ExecutionLedgerError({
          reason: "budget_cap_reached",
          message: {
            pending: "Member budget is awaiting settlement of a previous turn.",
            limit: "Member spending limit reached for this project.",
            owner: "A project with member limits requires an authenticated request owner.",
          }[memberHold],
        });
      }
      const decision = yield* budget.checkCanProceed({ projectId, requestId });
      if (!decision.allowed) {
        return yield* new ExecutionLedgerError({
          reason: "budget_cap_reached",
          message: decision.message,
        });
      }
      // A sent task's turn limit also counts its turns still in flight, under this transaction,
      // so parallel steps cannot each take the last turn.
      const [task] = yield* sql<{
        max_turns: number | null;
        turns_used: number;
        exceeded_reason: BudgetExceededReason | null;
        open_turns: number;
      }>`
        SELECT b.max_turns, b.turns_used, b.exceeded_reason,
          (SELECT COUNT(*) FROM factory_dispatch_outbox o
            WHERE o.request_id=b.run_id AND o.project_id=b.project_id AND o.dispatch_id<>${dispatchId}
              AND o.input_digest IS NOT NULL AND (o.settled_at_ms IS NULL OR o.debit_pending=1)
          ) AS open_turns
        FROM factory_workflow_budgets b WHERE b.run_id=${requestId} AND b.project_id=${projectId}
      `;
      const taskLimit =
        task?.exceeded_reason ??
        (task && task.max_turns !== null && task.turns_used + task.open_turns >= task.max_turns
          ? "max_turns"
          : null);
      if (taskLimit !== null) {
        return yield* new ExecutionLedgerError({
          reason: "task_limit_reached",
          message: detachedBudgetRefusal(taskLimit),
        });
      }
      // A feature child is charged to its own request; its PM request's cap covers them all.
      const featureHold = yield* featureTurnHold(sql, budget, { projectId, requestId });
      if (featureHold !== undefined) {
        return yield* new ExecutionLedgerError({
          reason: "budget_cap_reached",
          message: featureHold,
        });
      }
      const { projectBudget, requestBudget } = yield* budget.getBudgetUsage({
        projectId,
        requestId,
      });
      // A turn has no guaranteed upper USD bound. Serialize only within capped scopes.
      if (projectBudget || requestBudget) {
        const other = yield* readBudgetReservation(
          sql,
          projectId,
          requestId,
          !!projectBudget,
          dispatchId,
        );
        if (other) {
          return yield* new ExecutionLedgerError({
            reason: "budget_cap_reached",
            message: `Budget reserved by ${other}. Reconcile that turn before retrying.`,
          });
        }
      }
      // Budget reads can outlive the lease, and the PM can stop work during either check.
      if (verifyLease) {
        yield* verifyLease.pipe(
          Effect.mapError(
            ({ message }) => new ExecutionLedgerError({ reason: "workspace_not_leased", message }),
          ),
        );
      }
      yield* verifyNewWork;
      // Settle can cancel the request after this turn was reserved, and some callers bring no
      // lease check: read the binding here, at reservation and again at launch.
      const [binding] = yield* sql<{ status: string }>`
        SELECT c.status FROM factory_dispatch_outbox o
        JOIN factory_execution_correlations c ON c.correlation_id=o.correlation_id
        WHERE o.dispatch_id=${dispatchId}
      `;
      if (binding && isExecutionStopped(binding.status)) {
        return yield* new ExecutionLedgerError({
          reason: "step_stopped",
          message: "This request was stopped, so Factory started no new turn for it.",
        });
      }
      if (reservation.thread_id !== null) {
        const [steering] = yield* sql`SELECT 1 FROM sqlite_schema WHERE type='table'
          AND name IN ('factory_steering_sql_migrations','factory_steering_stop_holds') LIMIT 1`;
        if (steering && (yield* heldThreadOf(reservation.thread_id)) !== null) {
          return yield* new ExecutionLedgerError({
            reason: "step_stopped",
            message: STOCK_SEND_STOPPED,
          });
        }
      }
    },
    sql.withTransaction,
    Effect.mapError(mapStoreError("verifyDispatchStart")),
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

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const metering = input.metering;
          yield* sql`
            INSERT INTO factory_dispatch_outbox (
              project_id, request_id, input_digest, thread_id,
              dispatch_id, correlation_id, node_id, step_id, attempt_id,
              provider_family, model, provider_instance_id, status, pricing_source, tariff_json,
              created_at_ms, updated_at_ms
            ) VALUES (
              ${metering?.projectId ?? null}, ${metering?.requestId ?? null}, ${metering?.inputDigest ?? null}, ${metering?.continuationThreadId ?? null},
              ${dispatchId}, ${correlationId}, ${nodeId}, ${stepId}, ${attemptId},
              ${input.providerFamily}, ${model}, ${metering?.providerInstanceId ?? null}, 'reserved', ${pricingSource}, ${metering?.tariff ? encodeJson(metering.tariff) : null},
              ${nowMs}, ${nowMs}
            )
          `.pipe(Effect.mapError(mapStoreError("reserveDispatch")));

          if (metering) {
            // The insert takes SQLite's writer lock. Admission sees all outstanding reservations
            // and settled, unposted debits. A rejected reservation rolls back with this transaction.
            const { projectId, requestId, budget } = metering;
            const [binding] = yield* sql<{
              pm_actor_id: string | null;
              status: string;
              matches: number;
            }>`
              SELECT pm_actor_id, status,
                correlation_id = ${correlationId} AND project_id = ${projectId} AND request_id = ${requestId} AS matches
              FROM factory_execution_correlations
              WHERE correlation_id = ${correlationId} OR request_id = ${requestId}
            `;
            if (binding && !binding.matches) {
              return yield* new ExecutionLedgerError({
                reason: "conflict",
                message: "Reconcile the request bindings before resuming.",
              });
            }
            if (binding && isExecutionStopped(binding.status)) {
              return yield* new ExecutionLedgerError({
                reason: binding.status === "budget_exceeded" ? "budget_cap_reached" : "conflict",
                message: `${binding.status}. Refresh the workflow status before retrying.`,
              });
            }
            const actor = binding?.pm_actor_id;
            if (!(yield* allowsMemberProviderReservation(projectId, actor, input.providerFamily))) {
              return yield* new ExecutionLedgerError({
                reason: "conflict",
                message: `No unique provider assignment for this project member. Check ${APP_ENV_PREFIX}FACTORY_MEMBER_PROVIDERS.`,
              });
            }
            if (actor) {
              yield* sql`UPDATE factory_dispatch_outbox SET billing_actor_id=${actor} WHERE dispatch_id=${dispatchId}`;
            }
            yield* verifyDispatchStart(
              { dispatchId, inputDigest: metering.inputDigest, createdAtMs: nowMs },
              budget,
              metering.verifyLease,
            ).pipe(Effect.interruptible);
          }
          const created = yield* selectDispatchById(dispatchId);
          if (Option.isNone(created)) {
            return yield* new ExecutionLedgerError({
              reason: "store",
              message: `Dispatch ${dispatchId} missing after reserve.`,
            });
          }
          return created.value;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("reserveDispatch")));
  });

  const releaseUnlaunched = Effect.fn("ExecutionLedgerStore.releaseUnlaunched")(function* (
    reservation: DispatchOutboxRecord,
  ) {
    const rows = yield* sql`
      DELETE FROM factory_dispatch_outbox
      WHERE dispatch_id=${reservation.dispatchId} AND input_digest=${reservation.inputDigest}
        AND created_at_ms=${reservation.createdAtMs} AND status='reserved'
        AND turn_id IS NULL AND settled_at_ms IS NULL
      RETURNING dispatch_id
    `.pipe(Effect.mapError(mapStoreError("releaseUnlaunched")));
    return rows.length === 1;
  });

  const restoreReleased = Effect.fn("ExecutionLedgerStore.restoreReleased")(function* (
    reservation: DispatchOutboxRecord,
  ) {
    const r = reservation;
    yield* sql`
      INSERT INTO factory_dispatch_outbox (
        project_id, request_id, input_digest, thread_id,
        dispatch_id, correlation_id, node_id, step_id, attempt_id,
        provider_family, model, provider_instance_id, status, pricing_source, tariff_json,
        billing_actor_id, created_at_ms, updated_at_ms
      ) VALUES (
        ${r.projectId}, ${r.requestId}, ${r.inputDigest}, ${r.threadId},
        ${r.dispatchId}, ${r.correlationId}, ${r.nodeId}, ${r.stepId}, ${r.attemptId},
        ${r.providerFamily}, ${r.model}, ${r.providerInstanceId ?? null}, 'reserved', ${r.pricingSource},
        ${r.tariff === undefined ? null : encodeJson(r.tariff)},
        (SELECT pm_actor_id FROM factory_execution_correlations
          WHERE correlation_id=${r.correlationId} AND project_id=${r.projectId} AND request_id=${r.requestId}),
        ${r.createdAtMs}, ${r.updatedAtMs}
      )
      ON CONFLICT(dispatch_id) DO NOTHING
    `.pipe(Effect.mapError(mapStoreError("restoreReleased")));
  });

  const markDispatched: ExecutionLedgerStore["Service"]["markDispatched"] = Effect.fn(
    "ExecutionLedgerStore.markDispatched",
  )(function* (input) {
    const threadId = yield* requireNonEmpty(input.threadId, "threadId");
    const turnId = yield* requireNonEmpty(input.turnId, "turnId");
    const nowMs = yield* currentTimeMs(input.nowMs);

    const [updated] = yield* sql<DispatchOutboxRow>`
      UPDATE factory_dispatch_outbox
      SET status='dispatched', thread_id=${threadId}, turn_id=${turnId}, updated_at_ms=${nowMs}
      WHERE dispatch_id=${input.dispatchId} AND status='reserved' AND settled_at_ms IS NULL
        AND (thread_id IS NULL OR thread_id=${threadId}) AND turn_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM factory_dispatch_outbox WHERE thread_id=${threadId} AND turn_id=${turnId}
        )
      RETURNING *
    `.pipe(Effect.mapError(mapStoreError("markDispatched")));
    if (updated) return rowToDispatch(updated);
    const existing = yield* selectDispatchById(input.dispatchId);
    if (Option.isNone(existing))
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Dispatch ${input.dispatchId} not found.`,
      });
    if (
      existing.value.status === "dispatched" &&
      existing.value.threadId === threadId &&
      existing.value.turnId === turnId
    )
      return existing.value;
    return yield* new ExecutionLedgerError({
      reason: "conflict",
      message:
        "This dispatch no longer matches the provider receipt. Reconcile the original thread and turn before retrying.",
    });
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
    const unclaimed =
      (input.status === "interrupted" || input.status === "failed") &&
      input.costUsd === 0 &&
      input.durationMs === 0 &&
      input.usage != null &&
      typeof input.usage === "object" &&
      "cancelledBeforePickup" in input.usage &&
      input.usage.cancelledBeforePickup === true;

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
          if (
            before.inputDigest !== null &&
            (before.status !== "dispatched" || !before.threadId?.trim() || !before.turnId?.trim())
          ) {
            return yield* new ExecutionLedgerError({
              reason: "conflict",
              message:
                "This dispatch no longer matches the provider receipt. Reconcile the original thread and turn before retrying.",
            });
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
              debit_pending = CASE WHEN input_digest IS NULL OR ${unclaimed ? 1 : 0} THEN 0 ELSE 1 END,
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

  const selectResolution = (dispatchId: string) =>
    sql<DispatchResolutionRecord>`
      SELECT dispatch_id AS dispatchId, project_id AS projectId, request_id AS requestId,
        actor_id AS actorId, reason, outcome, cost_usd AS costUsd, created_at_ms AS createdAtMs
      FROM factory_dispatch_resolutions WHERE dispatch_id=${dispatchId}
    `.pipe(
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
      Effect.mapError(mapStoreError("getDispatchResolution")),
    );

  // A release deleted its reservation, so a row under its id now is a newer one, settled on its own.
  const releasedEarlier = (resolution: DispatchResolutionRecord) =>
    resolution.outcome !== "released"
      ? Effect.succeed(false)
      : sql`SELECT 1 FROM factory_dispatch_outbox WHERE dispatch_id=${resolution.dispatchId}`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(mapStoreError("getDispatchResolution")),
        );
  const getDispatchResolution = Effect.fn("ExecutionLedgerStore.getDispatchResolution")(function* (
    dispatchId: string,
  ) {
    const found = yield* selectResolution(dispatchId);
    return Option.isSome(found) && (yield* releasedEarlier(found.value)) ? Option.none() : found;
  });

  const resolveUnresolvedDispatch: ExecutionLedgerStore["Service"]["resolveUnresolvedDispatch"] =
    Effect.fn("ExecutionLedgerStore.resolveUnresolvedDispatch")(function* (input) {
      const actorId = yield* requireNonEmpty(input.actorId, "actorId");
      const reason = yield* requireNonEmpty(input.reason, "reason");
      const nowMs = yield* currentTimeMs(input.nowMs);
      const costUsd = input.outcome === "released" ? 0 : input.costUsd;
      if (!Number.isFinite(costUsd) || costUsd < 0) {
        return yield* new ExecutionLedgerError({
          reason: "invalid_input",
          message: `Cannot settle ${input.dispatchId} at ${costUsd} USD.`,
        });
      }
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const first = yield* selectResolution(input.dispatchId);
            if (Option.isSome(first) && !(yield* releasedEarlier(first.value))) return first.value;
            const { inputDigest, createdAtMs } = input.reservation;
            const [row] =
              input.outcome === "released"
                ? yield* sql<DispatchOutboxRow>`
                DELETE FROM factory_dispatch_outbox
                WHERE dispatch_id=${input.dispatchId} AND status='reserved' AND turn_id IS NULL
                  AND settled_at_ms IS NULL AND input_digest=${inputDigest}
                  AND created_at_ms=${createdAtMs}
                RETURNING *
              `
                : yield* sql<DispatchOutboxRow>`
                UPDATE factory_dispatch_outbox
                SET status='failed', cost_usd=${costUsd}, duration_ms=0,
                    pricing_source='tariff_estimate', settled_at_ms=${nowMs}, debit_pending=0,
                    error_message=${`${OWNER_SETTLED} ${actorId} at the tariff estimate: ${reason}`},
                    updated_at_ms=${nowMs}
                WHERE dispatch_id=${input.dispatchId} AND status IN ('reserved','dispatched','interrupted')
                  AND settled_at_ms IS NULL AND input_digest=${inputDigest}
                  AND created_at_ms=${createdAtMs}
                RETURNING *
              `;
            if (!row?.project_id || !row.request_id) {
              return yield* new ExecutionLedgerError({
                reason: "conflict",
                message: `Dispatch ${input.dispatchId} has no unresolved metered turn to settle.`,
              });
            }
            const resolution: DispatchResolutionRecord = {
              dispatchId: input.dispatchId,
              projectId: row.project_id,
              requestId: row.request_id,
              actorId,
              reason,
              outcome: input.outcome,
              costUsd,
              createdAtMs: nowMs,
            };
            yield* sql`
              INSERT INTO factory_dispatch_resolutions
                (dispatch_id, project_id, request_id, actor_id, reason, outcome, cost_usd, created_at_ms)
              VALUES (${resolution.dispatchId}, ${resolution.projectId}, ${resolution.requestId},
                ${actorId}, ${reason}, ${input.outcome}, ${costUsd}, ${nowMs})
              ON CONFLICT (dispatch_id) DO UPDATE SET
                project_id=excluded.project_id, request_id=excluded.request_id,
                actor_id=excluded.actor_id, reason=excluded.reason, outcome=excluded.outcome,
                cost_usd=excluded.cost_usd, created_at_ms=excluded.created_at_ms
              WHERE factory_dispatch_resolutions.outcome='released'
            `;
            if (input.outcome === "settled_estimate") {
              yield* input.budget.recordUsage({
                projectId: ProjectId.make(row.project_id),
                requestId: FactoryRequestId.make(row.request_id),
                turnsDelta: 1,
                durationMsDelta: 0,
                costUsdDelta: costUsd,
                nowMs,
              });
              yield* recordDetachedTurn(sql, row.request_id, { turns: 1, costUsd }, nowMs);
            }
            return resolution;
          }),
        )
        .pipe(Effect.mapError(mapStoreError("resolveUnresolvedDispatch")));
    });

  const listRecoverableDispatches = Effect.fn("ExecutionLedgerStore.listRecoverableDispatches")(
    function* () {
      const rows = yield* sql<DispatchOutboxRow>`
      SELECT * FROM factory_dispatch_outbox
      WHERE input_digest IS NOT NULL AND (debit_pending = 1 OR (settled_at_ms IS NULL AND status<>'interrupted'))
      ORDER BY debit_pending DESC, created_at_ms, dispatch_id
    `.pipe(Effect.mapError(mapStoreError("listRecoverableDispatches")));
      return rows.map(rowToDispatch);
    },
  );

  const applyDispatchDebit: ExecutionLedgerStore["Service"]["applyDispatchDebit"] = Effect.fn(
    "ExecutionLedgerStore.applyDispatchDebit",
  )(function* (dispatchId, budget) {
    // The tracker uses the same SQLite client. Its nested writes and our CAS commit
    // together. A crash or tracker failure leaves the debit pending for replay.
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<DispatchOutboxRow>`
        UPDATE factory_dispatch_outbox SET debit_pending = 0
        WHERE dispatch_id = ${dispatchId} AND debit_pending = 1
        RETURNING *
      `;
          if (!row) return;
          yield* checkReceiptOwner(row);
          if (
            !row.project_id ||
            !row.request_id ||
            !row.thread_id?.trim() ||
            !row.turn_id?.trim() ||
            row.settled_at_ms === null ||
            row.duration_ms === null ||
            row.cost_usd === null
          ) {
            return yield* new ExecutionLedgerError({
              reason: "invalid_input",
              message: `Incomplete debit for ${dispatchId}.`,
            });
          }
          yield* budget.recordUsage({
            projectId: ProjectId.make(row.project_id),
            requestId: FactoryRequestId.make(row.request_id),
            turnsDelta: 1,
            durationMsDelta: row.duration_ms,
            costUsdDelta: row.cost_usd,
            nowMs: row.settled_at_ms,
          });
          // A sent task's own limits move with the request's debit, once.
          yield* recordDetachedTurn(
            sql,
            row.request_id,
            { turns: 1, durationMs: row.duration_ms, costUsd: row.cost_usd },
            row.settled_at_ms,
          );
        }),
      )
      .pipe(Effect.mapError(mapStoreError("applyDispatchDebit")));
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
          INSERT INTO factory_approval_wakeups (
            wakeup_id, decision_id, correlation_id, interpreted_run_id, gate_id,
            intent_revision, status, created_at_ms
          ) VALUES (
            ${wakeupId}, ${decisionId}, ${correlationId}, ${interpretedRunId}, ${gateId},
            ${input.intentRevision}, 'pending', ${nowMs}
          )
          ON CONFLICT(decision_id) DO NOTHING RETURNING wakeup_id
        `.pipe(Effect.mapError(mapStoreError("enqueueApprovalWakeup")));

          const recordOpt = yield* selectWakeupByDecisionId(decisionId);
          if (Option.isNone(recordOpt)) {
            return yield* new ExecutionLedgerError({
              reason: "store",
              message: `Approval wakeup for decision ${decisionId} missing after enqueue.`,
            });
          }
          const existing = recordOpt.value;
          if (
            existing.correlationId !== correlationId ||
            existing.interpretedRunId !== interpretedRunId ||
            existing.gateId !== gateId ||
            existing.intentRevision !== input.intentRevision
          ) {
            return yield* new ExecutionLedgerError({
              reason: "conflict",
              message:
                "This decision belongs to a different approval. Review the current run and revision before resuming.",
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

  const interpreterTables = sql<{ localActions: number }>`
    SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE type='table'
      AND name='factory_interpreter_local_actions') AS localActions
    FROM sqlite_schema WHERE type='table' AND name='factory_interpreter_runs'`;

  const savedStep = (localActions: number) => {
    const localResult = localActions
      ? sql`EXISTS (SELECT 1 FROM factory_interpreter_local_actions a
          WHERE a.run_id=r.run_id AND a.node_id=r.current_node_id AND a.result_json IS NOT NULL)`
      : sql`0`;
    return sql`EXISTS (
      SELECT 1 FROM factory_execution_correlations c
      JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id AND r.project_id=c.project_id
      WHERE c.correlation_id=factory_approval_wakeups.correlation_id
        AND c.intent_revision=factory_approval_wakeups.intent_revision
        AND r.run_id=factory_approval_wakeups.interpreted_run_id AND r.status='running'
        AND c.status IN ('running','waiting_approval')
        AND (${localResult} OR EXISTS (SELECT 1 FROM factory_dispatch_outbox d
          WHERE d.correlation_id=c.correlation_id AND d.project_id=c.project_id AND d.request_id=c.request_id
            AND d.node_id=r.current_node_id AND d.step_id=r.current_node_id
            AND d.attempt_id=r.run_id || ':' || r.current_node_id AND d.input_digest IS NOT NULL))
    )`;
  };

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
      input.projectId === undefined ? null : yield* requireNonEmpty(input.projectId, "projectId");
    const excluded = encodeJson((input.excludeRunIds ?? []).map((id) => id.trim()).filter(Boolean));
    const idleRun = sql`interpreted_run_id NOT IN (
      SELECT interpreted_run_id FROM factory_approval_wakeups
      WHERE status='claimed' AND claimed_at_ms >= ${staleCutoffMs}
    )`;
    const scope = sql`
      (${scopedProjectId} IS NULL OR correlation_id IN (
        SELECT correlation_id FROM factory_execution_correlations WHERE project_id = ${scopedProjectId}
      ))
      AND interpreted_run_id NOT IN (SELECT value FROM json_each(${excluded}))
      AND wakeup_id NOT IN (SELECT value FROM json_each(${encodeJson(input.excludeWakeupIds ?? [])}))
    `;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [interpreter] = yield* interpreterTables;
          const terminal = interpreter
            ? sql`EXISTS (SELECT 1 FROM factory_interpreter_runs r
                WHERE r.run_id=factory_approval_wakeups.interpreted_run_id
                  AND r.status IN ('completed','failed','cancelled','budget_exceeded'))`
            : sql`0`;
          // Recover an existing receipt after a crash on the last claim. A running
          // cursor needs its own dispatch or a saved script result, and still respects a freeze.
          if (interpreter) {
            yield* sql`
              UPDATE factory_approval_wakeups
              SET status='pending', claimed_by=NULL, attempt_count=attempt_count-1
              WHERE status='claimed' AND claimed_at_ms < ${staleCutoffMs}
                AND attempt_count = ${maxAttempts} AND ${scope} AND (${terminal} OR ${savedStep(interpreter.localActions)})
            `;
          }
          const expired = yield* sql<{ wakeup_id: string }>`
            UPDATE factory_approval_wakeups
            SET status='failed', completed_at_ms=${nowMs},
              last_error='The final approval claim expired. Check the workflow checkpoint and provider receipts before retrying.'
            WHERE status='claimed' AND claimed_at_ms < ${staleCutoffMs}
              AND attempt_count >= ${maxAttempts} AND ${scope}
            RETURNING wakeup_id
          `;
          // Leave new steps queued without consuming their retries during freeze.
          const eligible = (yield* readInstalledControlMode(sql)) === "freeze" ? terminal : sql`1`;
          const pending = yield* sql<{ wakeup_id: string }>`
            SELECT wakeup_id FROM factory_approval_wakeups
            WHERE attempt_count < ${maxAttempts} AND ${scope} AND ${idleRun} AND ${eligible} AND (
              status IN ('pending','failed') OR (status='claimed' AND claimed_at_ms < ${staleCutoffMs})
            )
            ORDER BY COALESCE(claimed_at_ms, created_at_ms), wakeup_id LIMIT ${limit}
          `;
          const claimed: Array<ApprovalWakeupRecord> = [];
          for (const row of pending) {
            const updated = yield* sql<ApprovalWakeupRow>`
              UPDATE factory_approval_wakeups
              SET status = 'claimed',
                  claimed_by = ${claimerId},
                  claimed_at_ms = ${nowMs},
                  completed_at_ms = NULL,
                  attempt_count = attempt_count + 1
              WHERE wakeup_id = ${row.wakeup_id}
                AND attempt_count < ${maxAttempts}
                AND ${idleRun}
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
          return { claimed, expired };
        }),
      )
      .pipe(
        Effect.mapError(mapStoreError("claimPendingWakeups")),
        Effect.tap(({ expired }) =>
          expired.length
            ? Effect.logWarning("factory.execution.approval-claims-expired", {
                count: expired.length,
                wakeupIds: expired.slice(0, 20).map((row) => row.wakeup_id),
                action:
                  "Check workflow checkpoints and provider receipts before retrying expired approvals.",
              })
            : Effect.void,
        ),
        Effect.map(({ claimed }) => claimed),
      );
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

  const finishWakeup = Effect.fn("ExecutionLedgerStore.finishWakeup")(function* (
    input: { readonly wakeupId: string; readonly claimerId: string; readonly nowMs?: number },
    status: "completed" | "failed" | "pending",
    errorMessage: string | null,
  ) {
    const claimerId = yield* requireNonEmpty(input.claimerId, "claimerId");
    const nowMs = yield* currentTimeMs(input.nowMs);
    const [updated] = yield* sql<ApprovalWakeupRow>`
      UPDATE factory_approval_wakeups
      SET status=${status}, completed_at_ms=${status === "pending" ? null : nowMs},
          last_error=${errorMessage}, attempt_count=attempt_count-${status === "pending" ? 1 : 0}
      WHERE wakeup_id=${input.wakeupId} AND status='claimed' AND claimed_by=${claimerId}
      RETURNING *
    `.pipe(Effect.mapError(mapStoreError("finishWakeup")));
    if (updated) return rowToWakeup(updated);
    const existing = yield* selectWakeupById(input.wakeupId);
    if (Option.isNone(existing))
      return yield* new ExecutionLedgerError({
        reason: "not_found",
        message: `Approval wakeup ${input.wakeupId} not found.`,
      });
    if (existing.value.status === status && existing.value.claimedBy === claimerId)
      return existing.value;
    return yield* new ExecutionLedgerError({
      reason: "conflict",
      message:
        "This approval claim is no longer active. Refresh the workflow status before retrying.",
    });
  });
  const completeWakeup: ExecutionLedgerStore["Service"]["completeWakeup"] = (input) =>
    finishWakeup(input, "completed", null);
  const failWakeup: ExecutionLedgerStore["Service"]["failWakeup"] = (input) => {
    const finish = (held: boolean) =>
      finishWakeup(input, held ? "pending" : "failed", input.errorMessage ?? null);
    if (!input.checkpointFailed || input.held) return finish(input.held === true);
    return sql
      .withTransaction(
        Effect.gen(function* () {
          const [interpreter] = yield* interpreterTables;
          if (!interpreter) return yield* finish(false);
          const [saved] = yield* sql`
        SELECT 1 FROM factory_approval_wakeups
        WHERE wakeup_id=${input.wakeupId} AND ${savedStep(interpreter.localActions)}
      `;
          return yield* finish(saved !== undefined);
        }),
      )
      .pipe(Effect.mapError(mapStoreError("failWakeup")));
  };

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

    // The in-process service lock cannot serialize two coordinators sharing a ledger.
    const [created] = yield* sql<RevertOperationRow>`
      INSERT INTO factory_revert_operations (
        revert_id, source_correlation_id, source_pr_number, source_merge_sha, source_merge_method,
        pre_run_tree_sha, revert_branch, revert_commit_sha, revert_pr_number, revert_pr_url,
        post_revert_tree_sha, exact_tree_match, status, actor_id, reason, error_message,
        created_at_ms, completed_at_ms
      ) SELECT
        ${revertId}, ${sourceCorrelationId}, ${input.sourcePrNumber ?? null}, ${sourceMergeSha},
        ${input.sourceMergeMethod}, ${input.preRunTreeSha ?? null}, ${revertBranch},
        ${input.revertCommitSha ?? null}, ${input.revertPrNumber ?? null}, ${input.revertPrUrl ?? null},
        ${input.postRevertTreeSha ?? null}, ${exactTreeMatch}, ${status}, ${actorId}, ${reason},
        ${input.errorMessage ?? null}, ${nowMs}, NULL
      WHERE NOT EXISTS (
        SELECT 1 FROM factory_revert_operations
        WHERE source_correlation_id = ${sourceCorrelationId}
          AND (status NOT IN ('failed', 'conflict_parked') OR revert_pr_number IS NOT NULL)
      )
      RETURNING *
    `.pipe(Effect.mapError(mapStoreError("recordRevertOperation")));

    if (!created) {
      return yield* new ExecutionLedgerError({
        reason: "conflict",
        message: "Revert already in progress. Wait for the current attempt to finish.",
      });
    }
    return rowToRevert(created);
  });

  const getRevertOperation: ExecutionLedgerStore["Service"]["getRevertOperation"] = Effect.fn(
    "ExecutionLedgerStore.getRevertOperation",
  )(function* (revertId) {
    return yield* selectRevertById(revertId);
  });

  const updateRevertOperation: ExecutionLedgerStore["Service"]["updateRevertOperation"] = Effect.fn(
    "ExecutionLedgerStore.updateRevertOperation",
  )(function* (revertId, patch) {
    const existingOpt = patch.expectedOperation
      ? Option.some(patch.expectedOperation)
      : yield* selectRevertById(revertId);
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
    const checkSkip = prev.checkSkip ?? patch.checkSkip ?? null;

    const source = patch.expectedSource;
    const sourceGuard = source
      ? sql`AND EXISTS (
      SELECT 1 FROM factory_execution_correlations
      WHERE correlation_id = factory_revert_operations.source_correlation_id
        AND ${revertSourceGuard(source)}
    )`
      : sql``;
    const [updated] = yield* sql<RevertOperationRow>`
      UPDATE factory_revert_operations
      SET revert_commit_sha = ${revertCommitSha},
          revert_pr_number = ${revertPrNumber},
          revert_pr_url = ${revertPrUrl},
          revert_merge_method = ${patch.revertMergeMethod ?? prev.revertMergeMethod ?? null},
          revert_merge_sha = ${patch.revertMergeSha ?? prev.revertMergeSha ?? null},
          revert_merge_base_sha = ${patch.revertMergeBaseSha ?? prev.revertMergeBaseSha ?? null},
          post_revert_tree_sha = ${postRevertTreeSha},
          exact_tree_match = ${exactTreeMatch},
          status = ${status},
          error_message = ${errorMessage},
          completed_at_ms = ${completedAtMs},
          check_skipped_by = ${checkSkip?.actorId ?? null},
          check_skipped_at_ms = ${checkSkip?.atMs ?? null},
          check_skipped_reason = ${checkSkip?.reason ?? null}
      WHERE revert_id = ${revertId} AND revert_id = ${prev.revertId}
        AND status = ${prev.status}
        AND revert_commit_sha IS NOT DISTINCT FROM ${prev.revertCommitSha}
        AND revert_pr_number IS NOT DISTINCT FROM ${prev.revertPrNumber}
        AND revert_pr_url IS NOT DISTINCT FROM ${prev.revertPrUrl}
        AND revert_merge_method IS NOT DISTINCT FROM ${prev.revertMergeMethod ?? null}
        AND revert_merge_sha IS NOT DISTINCT FROM ${prev.revertMergeSha ?? null}
        AND revert_merge_base_sha IS NOT DISTINCT FROM ${prev.revertMergeBaseSha ?? null}
        AND error_message IS NOT DISTINCT FROM ${prev.errorMessage}
        AND post_revert_tree_sha IS NOT DISTINCT FROM ${prev.postRevertTreeSha}
        AND completed_at_ms IS NOT DISTINCT FROM ${prev.completedAtMs}
        AND check_skipped_by IS NOT DISTINCT FROM ${prev.checkSkip?.actorId ?? null}
        ${sourceGuard}
      RETURNING *
    `.pipe(Effect.mapError(mapStoreError("updateRevertOperation")));

    if (!updated) {
      return yield* new ExecutionLedgerError({
        reason: "conflict",
        message: "The delivery target or recorded PR changed. Refresh before retrying.",
      });
    }
    return rowToRevert(updated);
  });

  const findRevertBySourceCorrelation: ExecutionLedgerStore["Service"]["findRevertBySourceCorrelation"] =
    Effect.fn("ExecutionLedgerStore.findRevertBySourceCorrelation")(
      function* (sourceCorrelationId) {
        const rows = yield* sql<RevertOperationRow>`
        SELECT * FROM factory_revert_operations
        WHERE source_correlation_id = ${sourceCorrelationId}
        ORDER BY (status NOT IN ('failed', 'conflict_parked') OR revert_pr_number IS NOT NULL) DESC,
                 created_at_ms DESC, revert_id DESC
        LIMIT 1
      `.pipe(Effect.mapError(mapStoreError("findRevertBySourceCorrelation")));
        return rows[0] ? Option.some(rowToRevert(rows[0])) : Option.none();
      },
    );

  const listRevertOperationsBySource: ExecutionLedgerStore["Service"]["listRevertOperationsBySource"] =
    Effect.fn("ExecutionLedgerStore.listRevertOperationsBySource")(function* (sourceCorrelationId) {
      const rows = yield* sql<RevertOperationRow>`
        SELECT * FROM factory_revert_operations
        WHERE source_correlation_id = ${sourceCorrelationId}
        ORDER BY created_at_ms, revert_id
      `.pipe(Effect.mapError(mapStoreError("listRevertOperationsBySource")));
      return rows.map(rowToRevert);
    });

  return ExecutionLedgerStore.of({
    createCorrelation,
    getCorrelationByRequest,
    getCorrelationById,
    getCorrelationByInterpretedRun,
    isLocalReceiptCurrent,
    isDeliveryCurrent,
    isRevertSourceCurrent,
    updateCorrelation,
    markBuiltModes,
    recordCandidateManifest,
    getCandidateVerification: Effect.fn("ExecutionLedgerStore.getCandidateVerification")(
      function* (candidateId: string) {
        const [job] = yield* sql<{
          intentRevision: number | null;
          status: string;
          detail: string | null;
        }>`
      SELECT intent_revision AS intentRevision,status,detail FROM factory_candidate_jobs WHERE candidate_id=${candidateId}
    `;
        if (!job) return undefined;
        const [manifest] =
          job.status === "project_checks_passed"
            ? yield* sql<{ requestId: string }>`
            SELECT request_id AS requestId FROM factory_candidate_manifests WHERE candidate_id=${candidateId}`
            : [];
        const look =
          !!manifest &&
          (yield* personLookCriteria(sql, manifest.requestId, job.intentRevision)).length > 0;
        const bugfixProof = yield* readBugfixProof(candidateId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        return {
          ...job,
          ...(look ? { look: true as const } : {}),
          ...(bugfixProof ? { bugfixProof } : {}),
        };
      },
      Effect.mapError(mapStoreError("getCandidateVerification")),
    ),
    getLatestCandidateManifest,
    getCandidateManifestById,
    reserveDispatch,
    verifyNewWork,
    verifyBuilds,
    verifyDispatchStart,
    releaseUnlaunched,
    restoreReleased,
    markDispatched,
    settleDispatchOnce,
    getDispatchById,
    getDispatchResolution,
    resolveUnresolvedDispatch,
    applyDispatchDebit,
    listRecoverableDispatches,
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
    listRevertOperationsBySource,
  });
});

export const layerWith = (
  options: ExecutionLedgerStoreOptions = {},
): Layer.Layer<ExecutionLedgerStore, never, SqlClient.SqlClient> =>
  Layer.effect(ExecutionLedgerStore, make(options));

export const layer: Layer.Layer<ExecutionLedgerStore, never, SqlClient.SqlClient> = layerWith();
