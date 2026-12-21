import { FactoryCheckScript } from "./factoryPlugins.ts";
import * as Schema from "effect/Schema";

import { ProjectId } from "./baseSchemas.ts";
import {
  CriterionPlatform,
  CriterionSpec,
  RunAcceptance,
  VerdictRecord,
} from "./factoryEvidence.ts";
import { FactoryIntentRevision, FactoryRequestId, FactoryRunId } from "./factory.ts";
import { parsePersonLook } from "./factoryIdeation.ts";
import { SteeringDecisionId } from "./factorySteering.ts";

/**
 * Factory Execution Plane WS RPC contracts:
 * correlation inspection, candidate manifest lookup, verified PR delivery,
 * checked application-code revert, and durable approval-wakeup resume.
 */

export const FACTORY_EXECUTION_WS_METHODS = {
  getRunTrace: "factory.execution.getRunTrace",
  getCorrelation: "factory.execution.getCorrelation",
  getCandidateManifest: "factory.execution.getCandidateManifest",
  addLocal: "factory.execution.addLocal",
  openPr: "factory.execution.openPr",
  checkPr: "factory.execution.checkPr",
  deliverMergedPr: "factory.execution.deliverMergedPr",
  revertRun: "factory.execution.revertRun",
  resumeApprovedRuns: "factory.execution.resumeApprovedRuns",
  settleUnresolvedDispatch: "factory.execution.settleUnresolvedDispatch",
  retryProjectCheck: "factory.execution.retryProjectCheck",
  rerunWorkerCheck: "factory.execution.rerunWorkerCheck",
  rerunCandidateVerification: "factory.execution.rerunCandidateVerification",
  verifyHead: "factory.execution.verifyHead",
  getVerifyHead: "factory.execution.getVerifyHead",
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

/** An authorized projection of the pinned graph. No prompts, outputs or unredacted failure messages. */
export const FactoryExecutionGetRunTraceInput = Schema.Struct({
  projectId: ProjectId,
  requestId: FactoryRequestId,
});
export type FactoryExecutionGetRunTraceInput = typeof FactoryExecutionGetRunTraceInput.Type;
export const FactoryExecutionGetRunTraceResult = Schema.Struct({
  ...FactoryExecutionGetRunTraceInput.fields,
  runId: FactoryRunId,
  workflowId: Schema.String,
  version: Schema.Number,
  startedAtMs: Schema.Number,
  nodes: Schema.Array(
    Schema.Struct({
      nodeId: Schema.String,
      label: Schema.String,
      kind: Schema.String,
      role: Schema.NullOr(Schema.String),
    }),
  ),
  edges: Schema.Array(
    Schema.Struct({
      edgeId: Schema.String,
      fromNodeId: Schema.String,
      toNodeId: Schema.String,
      route: Schema.NullOr(Schema.String),
    }),
  ),
  completed: Schema.Array(Schema.String),
  /** The run is stopped at this worker check, which did not run and can run again. */
  pausedCheck: Schema.optionalKey(Schema.String),
  /** That check waits or runs again, so no approval of this run can be given. */
  waitsForCheck: Schema.optionalKey(Schema.Boolean),
  checkpoints: Schema.Array(
    Schema.Struct({
      seq: Schema.Number,
      atMs: Schema.Number,
      status: FactoryExecutionInterpretedStatus,
      nodeId: Schema.NullOr(Schema.String),
      completedCount: Schema.Number,
    }),
  ),
  truncated: Schema.Boolean,
  dispatches: Schema.Array(
    Schema.Struct({
      nodeId: Schema.String,
      attemptId: Schema.String,
      pendingDebitDispatchId: Schema.optional(Schema.NullOr(Schema.String)),
      unconfirmedDispatchId: Schema.optional(Schema.NullOr(Schema.String)),
      /** What an owner's settle would charge for an unconfirmed turn; null: no tariff pinned. */
      estimatedCostUsd: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      resolution: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            actorId: Schema.String,
            outcome: Schema.Literals(["settled_estimate", "released"]),
            costUsd: Schema.Number,
            createdAtMs: Schema.Number,
          }),
        ),
      ),
      provider: Schema.String,
      model: Schema.String,
      effort: Schema.optionalKey(Schema.String),
      status: Schema.String,
      costUsd: Schema.NullOr(Schema.Number),
      pricingSource: Schema.String,
      /** Why part of the charge is an estimate, in plain words; null when nothing to say. */
      pricingNote: Schema.optionalKey(Schema.NullOr(Schema.String)),
      durationMs: Schema.NullOr(Schema.Number),
      updatedAtMs: Schema.Number,
    }),
  ),
  activity: Schema.Array(
    Schema.Struct({
      seq: Schema.Number,
      atMs: Schema.Number,
      stepId: Schema.NullOr(Schema.String),
      label: Schema.String,
      kind: Schema.String,
    }),
  ),
  /** The request's top-level runs, oldest first, such as a failed run and its restart. */
  runs: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        runId: FactoryRunId,
        status: FactoryExecutionInterpretedStatus,
        startedAtMs: Schema.Number,
      }),
    ),
  ),
});
export type FactoryExecutionGetRunTraceResult = typeof FactoryExecutionGetRunTraceResult.Type;

/** Runs a paused worker check again. `presses` is the count the person saw, so it is taken once. */
export const FactoryCheckRerunInput = Schema.Struct({
  runId: FactoryRunId,
  nodeId: Schema.NonEmptyString,
  presses: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type FactoryCheckRerunInput = typeof FactoryCheckRerunInput.Type;
export const FactoryCheckRerunRefusal = Schema.Literals([
  "frozen",
  "builds_off",
  "unavailable",
  "expired",
  "check_changed",
  "build_changed",
  "ended",
  "stale",
]);
export type FactoryCheckRerunRefusal = typeof FactoryCheckRerunRefusal.Type;
/**
 * Without `refused`, the check is queued. `refused` is one of the values above, but open here: a
 * closed reply value would raise the minimum client version each time one is added.
 */
export const FactoryCheckRerunResult = Schema.Struct({
  refused: Schema.optionalKey(Schema.String),
});
export type FactoryCheckRerunResult = typeof FactoryCheckRerunResult.Type;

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

/** Why an owner cannot settle a turn yet: something can still answer for it. */
export const FactoryExecutionSettleRefusal = Schema.Literals([
  "active",
  "readback_available",
  "not_unresolved",
  "pricing_unknown",
]);
export type FactoryExecutionSettleRefusal = typeof FactoryExecutionSettleRefusal.Type;

/** Narrows a settle refusal; clients that do not know it show the refusal alone. */
export const FactoryExecutionSettleDetail = Schema.Literals(["still_running"]);
export type FactoryExecutionSettleDetail = typeof FactoryExecutionSettleDetail.Type;

/** Why a rollback was not published: its build check failed, or could not run. */
export const FactoryExecutionRevertCheckRefusal = Schema.Struct({
  status: Schema.Literals(["failed", "blocked"]),
  detail: Schema.String,
});
export type FactoryExecutionRevertCheckRefusal = typeof FactoryExecutionRevertCheckRefusal.Type;

/** Why a merge was refused: the branch now requires fewer approvals than when its PR opened. */
export const FactoryExecutionReviewRequirementRefusal = Schema.Struct({
  required: Schema.Number,
  /** Null when the branch's review rules can no longer be read. */
  live: Schema.NullOr(Schema.Number),
});
export type FactoryExecutionReviewRequirementRefusal =
  typeof FactoryExecutionReviewRequirementRefusal.Type;

export const FactoryGitHubIssue = Schema.Struct({
  kind: Schema.Literals(["tool", "login", "push", "create", "branch"]),
  detail: Schema.String,
});

export const FactoryGitHubObservation = Schema.Struct({
  checkedAt: Schema.NullOr(Schema.Number),
  failed: Schema.Boolean,
  checks: Schema.Array(Schema.String),
  reviewers: Schema.Array(Schema.String),
  landing: Schema.optional(Schema.Literals(["history", "unavailable"])),
});
export type FactoryGitHubObservation = typeof FactoryGitHubObservation.Type;

export class FactoryExecutionError extends Schema.TaggedError<FactoryExecutionError>()(
  "FactoryExecutionError",
  {
    reason: FactoryExecutionErrorReason,
    message: Schema.String,
    settleRefusal: Schema.optional(FactoryExecutionSettleRefusal),
    settleDetail: Schema.optional(FactoryExecutionSettleDetail),
    revertCheck: Schema.optional(FactoryExecutionRevertCheckRefusal),
    githubIssue: Schema.optional(FactoryGitHubIssue),
    reviewRequirement: Schema.optional(FactoryExecutionReviewRequirementRefusal),
  },
) {}

// Add new server states here too. The wire stays open so older clients can isolate unfamiliar replies.
export const FactoryKnownRunStatus = Schema.Literals([
  ...FactoryExecutionInterpretedStatus.literals,
  "pending",
  "timed_out",
]);
export const FactoryKnownExecutionStatus = Schema.Literals([
  ...FactoryKnownRunStatus.literals,
  "admitted",
  "superseded",
  "remote_unknown_parked",
  "pr_opened",
  "pr_changes_requested",
  "pr_ci_failed",
  "pr_pending_review",
  "pr_pending_checks",
  "pr_conflict",
  "pr_closed",
  "pr_blocked",
  "merged",
]);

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
  prHost: Schema.optional(Schema.String),
  githubObservation: Schema.optional(FactoryGitHubObservation),
  prBranch: Schema.NullOr(Schema.String),
  prHeadSha: Schema.NullOr(Schema.String),
  prDecisionId: Schema.optional(Schema.NullOr(Schema.String)),
  localDelivery: Schema.optional(Schema.Boolean),
  localDeliveryIssue: Schema.optional(Schema.NullOr(Schema.String)),
  pendingDelivery: Schema.optional(Schema.NullOr(Schema.Literals(["create", "merge"]))),
  repairHeadSha: Schema.optional(Schema.NullOr(Schema.String)),
  repairReason: Schema.optional(Schema.NullOr(Schema.Literals(["ci_failed", "changes_requested"]))),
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

export const FactoryKnownManifestStatus = Schema.Literal("committed");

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
  /** Set once when an owner published without the blocked build check. Never cleared. */
  checkSkip: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ actorId: Schema.String, atMs: Schema.Number, reason: Schema.String }),
    ),
  ),
});
export type FactoryExecutionRevertOperationView = typeof FactoryExecutionRevertOperationView.Type;
/** Starts a revert's errorMessage when GitHub refused to create its PR; a retry creates it again. */
export const REVERT_PR_NOT_CREATED = "Revert PR was not created: ";
/** Begins the reason a rollback is held after an unanswered PR request; an owner can release it. */
export const REVERT_HELD_UNOPENED = "Base advanced after a revert PR was requested from ";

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
  localUndo: Schema.optional(
    Schema.Struct({
      title: Schema.String,
      paths: Schema.Array(Schema.String),
      issue: Schema.optional(Schema.String),
      completed: Schema.Boolean,
    }),
  ),
  /** The latest rollback of this merged delivery, so its state survives a reload. */
  revert: Schema.optional(Schema.NullOr(FactoryExecutionRevertOperationView)),
});
export type FactoryExecutionGetCorrelationResult = typeof FactoryExecutionGetCorrelationResult.Type;

export const FactoryExecutionGetCandidateManifestInput = Schema.Struct({
  candidateId: Schema.optional(Schema.String),
  correlationId: Schema.optional(Schema.String),
});
export type FactoryExecutionGetCandidateManifestInput =
  typeof FactoryExecutionGetCandidateManifestInput.Type;

/**
 * Why a verified build must be verified again before approval: its proof is missing or changed for
 * the viewer, its verifier settings changed, or a verifier it needs is turned off.
 */
export const FactoryCandidateReverifyReason = Schema.Literals([
  "proof_lost",
  "settings_changed",
  "verifier_off",
]);
export type FactoryCandidateReverifyReason = typeof FactoryCandidateReverifyReason.Type;

/** Why a bug fix could not be proven either way; a person decides. */
export const FactoryBugfixProofUnprovenReason = Schema.Literals([
  "no_test_changes",
  "dependencies_changed",
  "no_test_command",
  "conflicting_test_commands",
  "base_did_not_run",
  "nothing_failed_on_base",
  "head_did_not_run",
]);
export type FactoryBugfixProofUnprovenReason = typeof FactoryBugfixProofUnprovenReason.Type;

/** A bug ticket's fix, with its own new or changed tests run on the base and on the head commit. */
export const FactoryBugfixProofView = Schema.Struct({
  outcome: Schema.Literals(["proven", "disproven", "unproven"]),
  reason: Schema.NullOr(FactoryBugfixProofUnprovenReason),
  baseSha: Schema.String,
  headSha: Schema.String,
  detail: Schema.String,
  testFiles: Schema.Array(Schema.String),
  /** Cases with a real assertion failure on the base commit. */
  failedOnBase: Schema.Array(Schema.String),
  /** Cases from failedOnBase that did not pass on the head commit. */
  notPassingOnHead: Schema.Array(Schema.String),
  recordedAtMs: Schema.Number,
});
export type FactoryBugfixProofView = typeof FactoryBugfixProofView.Type;

export const ProjectCheck = Schema.Struct({
  script: FactoryCheckScript,
  command: Schema.String,
  head: Schema.String,
  status: Schema.Literals([
    "pending",
    "running",
    "passed",
    "failed",
    "restarted",
    "cancelled",
    "snapshot",
    "restore",
    "isolation",
    "missing",
    "limit",
    "tool",
    "error",
  ]),
  changed: Schema.Array(Schema.String),
  log: Schema.String,
});
export type ProjectCheck = typeof ProjectCheck.Type;
export const retryableProjectCheckStatuses: readonly ProjectCheck["status"][] = [
  "restarted",
  "restore",
  "isolation",
  "tool",
  "snapshot",
  "error",
];
export const RetryProjectCheck = Schema.Struct({
  candidateId: Schema.String,
  script: FactoryCheckScript,
});
export type RetryProjectCheck = typeof RetryProjectCheck.Type;
export const ProjectJudgment = Schema.Struct({
  criteria: Schema.Array(
    Schema.Struct({ id: Schema.String, title: Schema.String, expectation: Schema.String }),
  ),
  commands: Schema.Array(
    Schema.Struct({
      command: Schema.String,
      status: ProjectCheck.fields.status,
      log: Schema.optionalKey(Schema.String),
      changed: Schema.Array(Schema.String),
      changedCount: Schema.Int,
    }),
  ),
  confirmed: Schema.optionalKey(Schema.Struct({ actor: Schema.String, atMs: Schema.Number })),
});
/** Whether a person judges a website build. The computer only checked that its page opens. */
export const isPersonLook = (judgment: typeof ProjectJudgment.Type) =>
  !judgment.commands.length &&
  judgment.criteria.some((criterion) => parsePersonLook(criterion.expectation) !== null);
/** The candidate job's states; verified, failed, blocked and superseded are final. */
export const FactoryVerifyHeadStatus = Schema.Literals([
  "pending",
  "running",
  "verified",
  "failed",
  "blocked",
  "superseded",
]);
export type FactoryVerifyHeadStatus = typeof FactoryVerifyHeadStatus.Type;

export const FactoryKnownVerificationStatus = Schema.Literals([
  ...FactoryVerifyHeadStatus.literals,
  "project_checks_passed",
]);
export const FactoryKnownCandidateVerificationStatus = Schema.Literals([
  ...FactoryKnownVerificationStatus.literals,
  "stale",
]);

export const FactoryExecutionGetCandidateManifestResult = Schema.Struct({
  projectJudgment: Schema.optionalKey(ProjectJudgment),
  secondReviews: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ticket: Schema.NullOr(Schema.String),
        head: Schema.String,
        builder: Schema.NullOr(Schema.String),
        reviewer: Schema.NullOr(Schema.String),
        status: Schema.Literals([
          "opinion",
          "failed",
          "unknown",
          "skipped",
          "estimated",
          "missing",
        ]),
        text: Schema.String.check(Schema.isMaxLength(8000)),
      }),
    ),
  ),
  projectChecks: Schema.optional(Schema.Array(ProjectCheck)),
  movedBase: Schema.optional(
    Schema.Struct({
      restartStatus: Schema.optionalKey(Schema.Literals(["queued", "start_failed", "settled"])),
      workItemId: Schema.NullOr(Schema.String),
      title: Schema.NullOr(Schema.String),
    }),
  ),
  /** A folder name, null for a closed branch, or omitted if the location is unknown. */
  checkoutFolder: Schema.optional(Schema.NullOr(Schema.String)),
  manifest: FactoryExecutionCandidateManifestView,
  verification: Schema.optional(
    Schema.Struct({
      status: Schema.String,
      detail: Schema.NullOr(Schema.String),
      reverify: Schema.optional(FactoryCandidateReverifyReason),
      bugfixProof: Schema.optional(FactoryBugfixProofView),
    }),
  ),
});
export type FactoryExecutionGetCandidateManifestResult =
  typeof FactoryExecutionGetCandidateManifestResult.Type;

export const FactoryExecutionOpenPrInput = Schema.Struct({
  correlationId: Schema.String,
  expectedPrHost: Schema.optional(Schema.String),
  expectedPrNumber: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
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
  disallowExceptions: Schema.optional(Schema.Boolean),
});
export type FactoryExecutionOpenPrInput = typeof FactoryExecutionOpenPrInput.Type;

export const FactoryExecutionLocalInput = Schema.Struct({
  ...FactoryExecutionOpenPrInput.fields,
  undoPaths: Schema.optional(Schema.Array(Schema.String)),
});
export type FactoryExecutionLocalInput = typeof FactoryExecutionLocalInput.Type;

export const FactoryExecutionCheckPrInput = Schema.Struct({
  ...FactoryExecutionOpenPrInput.fields,
  expectedPrNumber: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type FactoryExecutionCheckPrInput = typeof FactoryExecutionCheckPrInput.Type;

export const FactoryExecutionDeliverMergedPrInput = Schema.Struct({
  ...FactoryExecutionOpenPrInput.fields,
  mergeMethod: Schema.optional(FactoryExecutionMergeMethod),
});
export type FactoryExecutionDeliverMergedPrInput = typeof FactoryExecutionDeliverMergedPrInput.Type;

export const FactoryExecutionDeliverMergedPrResult = Schema.Struct({
  delivery: FactoryExecutionPrDeliveryView,
});
export type FactoryExecutionDeliverMergedPrResult =
  typeof FactoryExecutionDeliverMergedPrResult.Type;

export const FactoryExecutionRevertRunInput = Schema.Struct({
  expectedMergeCommitSha: Schema.optional(Schema.String),
  expectedPrUrl: Schema.optional(Schema.String),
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
  /** Owner-only: publish without a blocked build check, quoting the blocked reason shown. */
  skipBlockedCheck: Schema.optional(Schema.Struct({ blockedReason: Schema.String })),
  /** Owner or global operator: retire a rollback held on an unanswered PR request GitHub never opened. */
  releaseUnopenedPr: Schema.optional(Schema.Struct({ revertBranch: Schema.String })),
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

/** Owner-only: charge the pinned tariff estimate once for a turn no provider receipt can settle. */
export const FactoryExecutionSettleUnresolvedDispatchInput = Schema.Struct({
  projectId: ProjectId,
  dispatchId: Schema.String,
  reason: Schema.String,
});
export type FactoryExecutionSettleUnresolvedDispatchInput =
  typeof FactoryExecutionSettleUnresolvedDispatchInput.Type;

export const FactoryExecutionSettleUnresolvedDispatchResult = Schema.Struct({
  resolution: Schema.Struct({
    dispatchId: Schema.String,
    projectId: ProjectId,
    requestId: FactoryRequestId,
    actorId: Schema.String,
    reason: Schema.String,
    /** `released`: the provider had no message for the turn, so nothing was charged. */
    outcome: Schema.Literals(["settled_estimate", "released"]),
    costUsd: Schema.Number,
    pricingSource: Schema.Literal("tariff_estimate"),
    createdAtMs: Schema.Number,
  }),
});
export type FactoryExecutionSettleUnresolvedDispatchResult =
  typeof FactoryExecutionSettleUnresolvedDispatchResult.Type;

/** Queues a blocked candidate's checks again on the same commit; a new commandId is a new rerun. */
export const FactoryExecutionRerunCandidateVerificationInput = Schema.Struct({
  candidateId: Schema.String,
  commandId: Schema.String,
});
export type FactoryExecutionRerunCandidateVerificationInput =
  typeof FactoryExecutionRerunCandidateVerificationInput.Type;

export const FactoryExecutionRerunCandidateVerificationResult = Schema.Struct({
  status: Schema.String,
  replayed: Schema.Boolean,
});
export type FactoryExecutionRerunCandidateVerificationResult =
  typeof FactoryExecutionRerunCandidateVerificationResult.Type;

/** The platforms a verification of an existing head can run on. */
export const FactoryVerifyHeadPlatform = CriterionPlatform;
export type FactoryVerifyHeadPlatform = typeof FactoryVerifyHeadPlatform.Type;

export const FactoryVerifyHeadRefKind = Schema.Literals(["commit", "branch", "pull_request"]);
export type FactoryVerifyHeadRefKind = typeof FactoryVerifyHeadRefKind.Type;

/**
 * Verify a head a person or agent chose: a commit id, a branch, or `pr:N`. `criteria` holds one
 * criterion per line; `platforms` defaults to every verifier the project has turned on.
 */
export const FactoryExecutionVerifyHeadInput = Schema.Struct({
  projectId: ProjectId,
  ref: Schema.String,
  criteria: Schema.String,
  platforms: Schema.optional(Schema.Array(FactoryVerifyHeadPlatform)),
  commandId: Schema.String,
});
export type FactoryExecutionVerifyHeadInput = typeof FactoryExecutionVerifyHeadInput.Type;

export const FactoryExecutionGetVerifyHeadInput = Schema.Struct({
  verificationId: Schema.String,
});
export type FactoryExecutionGetVerifyHeadInput = typeof FactoryExecutionGetVerifyHeadInput.Type;

export const FactoryVerifyHeadRun = Schema.Struct({
  verificationId: Schema.String,
  /** Never a builder's candidate: the head came from outside a factory run. */
  origin: Schema.Literal("verify_head"),
  projectId: ProjectId,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  ref: Schema.String,
  refKind: FactoryVerifyHeadRefKind,
  headSha: Schema.String,
  baseSha: Schema.String,
  pullRequestUrl: Schema.NullOr(Schema.String),
  platforms: Schema.Array(FactoryVerifyHeadPlatform),
  requestedBy: Schema.String,
  requestedVia: Schema.Literals(["rpc", "mcp"]),
  createdAtMs: Schema.Number,
  status: FactoryVerifyHeadStatus,
  detail: Schema.NullOr(Schema.String),
  criteria: Schema.Array(CriterionSpec),
  verdicts: Schema.Array(VerdictRecord),
  /** Whether the verdicts accept this head, with their counts; null until any are judged. */
  acceptance: Schema.NullOr(RunAcceptance),
  /** Criteria outside the supported grammar, which the verifiers will report as blocked. */
  warnings: Schema.Array(Schema.String),
});
export type FactoryVerifyHeadRun = typeof FactoryVerifyHeadRun.Type;
