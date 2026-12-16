import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FactoryRunId } from "./factory.ts";
import { Sha256Hex } from "./factoryEvidence.ts";
import { AttributableRunOutcome } from "./factoryOrg.ts";
import { SteeringAuthorId } from "./factorySteering.ts";

/**
 * Milestone F (`F-4`..`F-10`): Recurring failure signature clustering, strictly disjoint three-way
 * data splits, sanitized improvement proposals with anti-self-blessing guard, matched-case offline
 * evaluation with zero false-pass increase tolerance, owner promotion scope review, single-project
 * canary with automatic rollback on first false pass, and post-promotion outcome reporting.
 */

export const FailureClusterId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryFailureClusterId"));
export type FailureClusterId = typeof FailureClusterId.Type;

export const SplitManifestId = TrimmedNonEmptyString.pipe(Schema.brand("FactorySplitManifestId"));
export type SplitManifestId = typeof SplitManifestId.Type;

export const ProposalId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryProposalId"));
export type ProposalId = typeof ProposalId.Type;

export const OfflineEvalId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryOfflineEvalId"));
export type OfflineEvalId = typeof OfflineEvalId.Type;

export const CanaryRolloutId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryCanaryRolloutId"));
export type CanaryRolloutId = typeof CanaryRolloutId.Type;

export const OutcomeReportId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryOutcomeReportId"));
export type OutcomeReportId = typeof OutcomeReportId.Type;

/** F-5: Strictly disjoint three-way data split roles. */
export const DataSplitRole = Schema.Literals([
  "proposal_formation",
  "held_out_eval",
  "canary_project",
]);
export type DataSplitRole = typeof DataSplitRole.Type;

export const SplitEntityKind = Schema.Literals(["run", "fixture", "project"]);
export type SplitEntityKind = typeof SplitEntityKind.Type;

/** F-6: Allowed target kinds for concrete versioned improvement proposals. */
export const ProposalTargetKind = Schema.Literals([
  "prompt_template",
  "workflow_default",
  "verifier_fixture",
]);
export type ProposalTargetKind = typeof ProposalTargetKind.Type;

/** F-6 / F-8: Allowed promotion scopes decided explicitly by an authorized owner. */
export const PromotionScope = Schema.Literals(["single_project", "cross_project_sanitized"]);
export type PromotionScope = typeof PromotionScope.Type;

/** F-4: Clustered recurring failure signature traced to exact attributable run IDs. */
export const FailureClusterView = Schema.Struct({
  clusterId: FailureClusterId,
  projectId: ProjectId,
  signature: TrimmedNonEmptyString,
  normalizedCategory: TrimmedNonEmptyString,
  runCount: NonNegativeInt,
  sourceRunIds: Schema.Array(FactoryRunId),
  sampleSummary: Schema.String,
  firstSeenAtMs: NonNegativeInt,
  lastSeenAtMs: NonNegativeInt,
});
export type FailureClusterView = typeof FailureClusterView.Type;

export const SplitMemberEntry = Schema.Struct({
  entityKind: SplitEntityKind,
  entityId: TrimmedNonEmptyString,
  role: DataSplitRole,
});
export type SplitMemberEntry = typeof SplitMemberEntry.Type;

/**
 * F-5: Immutable three-way data split manifest partitioning runs, fixtures, and projects across
 * `proposal_formation`, `held_out_eval`, and `canary_project` with zero overlap.
 */
export const SplitManifestView = Schema.Struct({
  splitManifestId: SplitManifestId,
  projectId: ProjectId,
  proposalFormationRunIds: Schema.Array(FactoryRunId),
  proposalFormationFixtureIds: Schema.Array(TrimmedNonEmptyString),
  heldOutEvalRunIds: Schema.Array(FactoryRunId),
  heldOutEvalFixtureIds: Schema.Array(TrimmedNonEmptyString),
  canaryProjectIds: Schema.Array(ProjectId),
  members: Schema.Array(SplitMemberEntry),
  manifestSha256: Sha256Hex,
  createdAtMs: NonNegativeInt,
});
export type SplitManifestView = typeof SplitManifestView.Type;

/**
 * F-6: Concrete versioned improvement proposal citing exact failure cluster, immutable split
 * manifest, and verified sanitization (anti-self-blessing enforced at creation).
 */
export const ImprovementProposal = Schema.Struct({
  proposalId: ProposalId,
  projectId: ProjectId,
  clusterId: FailureClusterId,
  splitManifestId: SplitManifestId,
  targetKind: ProposalTargetKind,
  targetRef: TrimmedNonEmptyString,
  title: Schema.optional(TrimmedNonEmptyString),
  rationale: Schema.optional(Schema.String),
  candidatePatchJson: Schema.Json,
  sourceRunIds: Schema.Array(FactoryRunId),
  requestedScope: PromotionScope,
  sanitizationVerified: Schema.Literal(true),
  sanitizationDigestSha256: Schema.optional(Sha256Hex),
  createdBy: Schema.optional(SteeringAuthorId),
  createdAtMs: NonNegativeInt,
});
export type ImprovementProposal = typeof ImprovementProposal.Type;

/**
 * F-7: Any false-pass increase yields `fail_false_pass_increase`; sparse matched data yields
 * `inconclusive`, never `pass`. `invalid`: the trials did not compare like with like (another
 * model, tool set or fixture, or an unapplied candidate), so no other verdict can be trusted.
 */
export const OfflineEvalVerdict = Schema.Literals([
  "pass",
  "fail_false_pass_increase",
  "fail_regression",
  "inconclusive",
  "invalid",
]);
export type OfflineEvalVerdict = typeof OfflineEvalVerdict.Type;

/** What one evaluation trial reported about how it actually ran. */
export const OfflineEvalTrialProvenance = Schema.Struct({
  /** The model that answered, which a fallback can change under the same request. */
  observedModel: Schema.NullOr(TrimmedNonEmptyString),
  toolSetSha256: Schema.NullOr(Sha256Hex),
  fixtureSha256: Schema.NullOr(Sha256Hex),
  /** Whether the trial confirmed it ran with the proposal's change in place. */
  candidateApplied: Schema.Boolean,
});
export type OfflineEvalTrialProvenance = typeof OfflineEvalTrialProvenance.Type;

export const OfflineEvalCaseDiff = Schema.Struct({
  caseId: TrimmedNonEmptyString,
  baselinePassed: Schema.Boolean,
  candidatePassed: Schema.Boolean,
  groundTruthPassed: Schema.Boolean,
  baselineFalsePass: Schema.Boolean,
  candidateFalsePass: Schema.Boolean,
  baselineFalseFailure: Schema.Boolean,
  candidateFalseFailure: Schema.Boolean,
  baselineCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  candidateCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  notes: Schema.optional(Schema.String),
  baselineTrial: Schema.optional(OfflineEvalTrialProvenance),
  candidateTrial: Schema.optional(OfflineEvalTrialProvenance),
});
export type OfflineEvalCaseDiff = typeof OfflineEvalCaseDiff.Type;

export const OfflineEvalTrialSide = Schema.Literals(["baseline", "candidate"]);
export type OfflineEvalTrialSide = typeof OfflineEvalTrialSide.Type;

/** Why baseline and candidate trials are not comparable, as a code the client translates. */
export const OfflineEvalInvalidReason = Schema.Union([
  Schema.Struct({
    code: Schema.Literals([
      "trials_unrecorded",
      "model_unreported",
      "tool_set_unreported",
      "fixture_unreported",
    ]),
    trials: Schema.Array(
      Schema.Struct({ caseId: TrimmedNonEmptyString, side: OfflineEvalTrialSide }),
    ),
  }),
  Schema.Struct({
    code: Schema.Literals(["fixtures_differ", "candidate_not_applied", "baseline_has_candidate"]),
    caseIds: Schema.Array(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    code: Schema.Literal("models_differ"),
    models: Schema.Array(TrimmedNonEmptyString),
  }),
  Schema.Struct({ code: Schema.Literal("tool_sets_differ"), count: PositiveInt }),
]);
export type OfflineEvalInvalidReason = typeof OfflineEvalInvalidReason.Type;

/** Reports stored before reason codes hold English sentences; clients show those unchanged. */
export const OfflineEvalInvalidReasonEntry = Schema.Union([
  TrimmedNonEmptyString,
  OfflineEvalInvalidReason,
]);
export type OfflineEvalInvalidReasonEntry = typeof OfflineEvalInvalidReasonEntry.Type;

/** F-7: Matched-case offline evaluation report on strictly held-out cases. */
export const OfflineEvalReport = Schema.Struct({
  evalId: OfflineEvalId,
  proposalId: ProposalId,
  splitManifestId: SplitManifestId,
  matchedCaseCount: NonNegativeInt,
  minRequiredCases: PositiveInt,
  baselineFalsePasses: NonNegativeInt,
  candidateFalsePasses: NonNegativeInt,
  baselineFalseFailures: NonNegativeInt,
  candidateFalseFailures: NonNegativeInt,
  baselineMedianCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  candidateMedianCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  verdict: OfflineEvalVerdict,
  caseDiffs: Schema.Array(OfflineEvalCaseDiff),
  completedAtMs: NonNegativeInt,
  /** SHA-256 of the held-out case set the evaluation ran; absent on reports made before it. */
  caseSetSha256: Schema.optional(Sha256Hex),
  /** Why the verdict is `invalid`; empty otherwise. */
  invalidReasons: Schema.optional(Schema.Array(OfflineEvalInvalidReasonEntry)),
});
export type OfflineEvalReport = typeof OfflineEvalReport.Type;

export const OwnerDecisionKind = Schema.Literals(["approve", "reject"]);
export type OwnerDecisionKind = typeof OwnerDecisionKind.Type;

/** F-8: Explicit typed owner approval/rejection decision with allowed promotion scope. */
export const OwnerDecisionRecord = Schema.Struct({
  proposalId: ProposalId,
  evalId: OfflineEvalId,
  ownerId: SteeringAuthorId,
  decision: OwnerDecisionKind,
  allowedScope: PromotionScope,
  rationale: TrimmedNonEmptyString,
  decidedAtMs: NonNegativeInt,
});
export type OwnerDecisionRecord = typeof OwnerDecisionRecord.Type;

/** F-9: Immutable rollback pointer stored on every promotion/canary rollout. */
export const RollbackPointer = Schema.Struct({
  targetKind: ProposalTargetKind,
  targetRef: TrimmedNonEmptyString,
  previousVersion: PositiveInt,
  previousContentSha256: Sha256Hex,
});
export type RollbackPointer = typeof RollbackPointer.Type;

export const CanaryRolloutStatus = Schema.Literals([
  "active",
  "promoted",
  "auto_rolled_back",
  "manual_rolled_back",
]);
export type CanaryRolloutStatus = typeof CanaryRolloutStatus.Type;

/** F-9: Single-project canary rollout state with immutable rollback pointer & false-pass counter. */
export const CanaryRolloutState = Schema.Struct({
  rolloutId: CanaryRolloutId,
  proposalId: ProposalId,
  canaryProjectId: ProjectId,
  status: CanaryRolloutStatus,
  rollbackPointer: RollbackPointer,
  candidateVersion: Schema.optional(PositiveInt),
  candidateContentSha256: Schema.optional(Sha256Hex),
  falsePassCount: NonNegativeInt,
  runCount: NonNegativeInt,
  rollbackReason: Schema.optional(Schema.NullOr(Schema.String)),
  startedAtMs: NonNegativeInt,
  endedAtMs: Schema.NullOr(NonNegativeInt),
});
export type CanaryRolloutState = typeof CanaryRolloutState.Type;

/** F-10: Post-promotion outcome report comparing baseline vs promoted runs with exact run counts. */
export const PromotionOutcomeReport = Schema.Struct({
  reportId: OutcomeReportId,
  proposalId: ProposalId,
  rolloutId: CanaryRolloutId,
  baselineRunCount: NonNegativeInt,
  promotedRunCount: NonNegativeInt,
  baselineRecurrenceRate: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  promotedRecurrenceRate: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  baselineFalsePasses: NonNegativeInt,
  promotedFalsePasses: NonNegativeInt,
  baselineFalseFailures: NonNegativeInt,
  promotedFalseFailures: NonNegativeInt,
  baselineMeanCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  promotedMeanCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  generatedAtMs: NonNegativeInt,
});
export type PromotionOutcomeReport = typeof PromotionOutcomeReport.Type;

export const FACTORY_IMPROVEMENT_WS_METHODS = {
  listFailureClusters: "factory.improvement.listFailureClusters",
  getClusterRuns: "factory.improvement.getClusterRuns",
  createDataSplit: "factory.improvement.createDataSplit",
  createProposal: "factory.improvement.createProposal",
  runOfflineEval: "factory.improvement.runOfflineEval",
  recordOwnerDecision: "factory.improvement.recordOwnerDecision",
  startCanary: "factory.improvement.startCanary",
  rollbackCanary: "factory.improvement.rollbackCanary",
  getOutcomeReport: "factory.improvement.getOutcomeReport",
  listLessons: "factory.improvement.listLessons",
  decideLesson: "factory.improvement.decideLesson",
  withdrawLesson: "factory.improvement.withdrawLesson",
} as const;

export const FactoryImprovementListFailureClustersInput = Schema.Struct({
  projectId: ProjectId,
  sinceMs: Schema.optional(NonNegativeInt),
  limit: Schema.optional(PositiveInt),
});
export type FactoryImprovementListFailureClustersInput =
  typeof FactoryImprovementListFailureClustersInput.Type;

export const FactoryImprovementListFailureClustersResult = Schema.Struct({
  clusters: Schema.Array(FailureClusterView),
});
export type FactoryImprovementListFailureClustersResult =
  typeof FactoryImprovementListFailureClustersResult.Type;

export const FactoryImprovementGetClusterRunsInput = Schema.Struct({
  projectId: ProjectId,
  clusterId: FailureClusterId,
});
export type FactoryImprovementGetClusterRunsInput =
  typeof FactoryImprovementGetClusterRunsInput.Type;

export const FactoryImprovementGetClusterRunsResult = Schema.Struct({
  cluster: FailureClusterView,
  runs: Schema.Array(AttributableRunOutcome),
});
export type FactoryImprovementGetClusterRunsResult =
  typeof FactoryImprovementGetClusterRunsResult.Type;

export const FactoryImprovementCreateDataSplitInput = Schema.Struct({
  projectId: ProjectId,
  proposalFormationRunIds: Schema.Array(FactoryRunId),
  proposalFormationFixtureIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  heldOutEvalRunIds: Schema.Array(FactoryRunId),
  heldOutEvalFixtureIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  canaryProjectIds: Schema.Array(ProjectId),
});
export type FactoryImprovementCreateDataSplitInput =
  typeof FactoryImprovementCreateDataSplitInput.Type;

export const FactoryImprovementCreateDataSplitResult = Schema.Struct({
  manifest: SplitManifestView,
});
export type FactoryImprovementCreateDataSplitResult =
  typeof FactoryImprovementCreateDataSplitResult.Type;

export const FactoryImprovementCreateProposalInput = Schema.Struct({
  projectId: ProjectId,
  clusterId: FailureClusterId,
  splitManifestId: SplitManifestId,
  targetKind: ProposalTargetKind,
  targetRef: TrimmedNonEmptyString,
  title: Schema.optional(TrimmedNonEmptyString),
  rationale: Schema.optional(Schema.String),
  candidatePatchJson: Schema.Json,
  sourceRunIds: Schema.Array(FactoryRunId),
  requestedScope: PromotionScope,
});
export type FactoryImprovementCreateProposalInput =
  typeof FactoryImprovementCreateProposalInput.Type;

export const FactoryImprovementCreateProposalResult = Schema.Struct({
  proposal: ImprovementProposal,
});
export type FactoryImprovementCreateProposalResult =
  typeof FactoryImprovementCreateProposalResult.Type;

export const FactoryImprovementRunOfflineEvalInput = Schema.Struct({
  projectId: ProjectId,
  proposalId: ProposalId,
  minRequiredCases: Schema.optional(PositiveInt),
});
export type FactoryImprovementRunOfflineEvalInput =
  typeof FactoryImprovementRunOfflineEvalInput.Type;

export const FactoryImprovementRunOfflineEvalResult = Schema.Struct({
  report: OfflineEvalReport,
});
export type FactoryImprovementRunOfflineEvalResult =
  typeof FactoryImprovementRunOfflineEvalResult.Type;

export const FactoryImprovementRecordOwnerDecisionInput = Schema.Struct({
  projectId: ProjectId,
  proposalId: ProposalId,
  evalId: OfflineEvalId,
  decision: OwnerDecisionKind,
  allowedScope: PromotionScope,
  rationale: TrimmedNonEmptyString,
});
export type FactoryImprovementRecordOwnerDecisionInput =
  typeof FactoryImprovementRecordOwnerDecisionInput.Type;

export const FactoryImprovementRecordOwnerDecisionResult = Schema.Struct({
  ownerDecision: OwnerDecisionRecord,
});
export type FactoryImprovementRecordOwnerDecisionResult =
  typeof FactoryImprovementRecordOwnerDecisionResult.Type;

export const FactoryImprovementStartCanaryInput = Schema.Struct({
  projectId: ProjectId,
  proposalId: ProposalId,
  canaryProjectId: ProjectId,
  rollbackPointer: RollbackPointer,
  candidateVersion: Schema.optional(PositiveInt),
  candidateContentSha256: Schema.optional(Sha256Hex),
});
export type FactoryImprovementStartCanaryInput = typeof FactoryImprovementStartCanaryInput.Type;

export const FactoryImprovementStartCanaryResult = Schema.Struct({
  rollout: CanaryRolloutState,
});
export type FactoryImprovementStartCanaryResult = typeof FactoryImprovementStartCanaryResult.Type;

export const FactoryImprovementRollbackCanaryInput = Schema.Struct({
  projectId: ProjectId,
  rolloutId: CanaryRolloutId,
  reason: TrimmedNonEmptyString,
});
export type FactoryImprovementRollbackCanaryInput =
  typeof FactoryImprovementRollbackCanaryInput.Type;

export const FactoryImprovementRollbackCanaryResult = Schema.Struct({
  rollout: CanaryRolloutState,
});
export type FactoryImprovementRollbackCanaryResult =
  typeof FactoryImprovementRollbackCanaryResult.Type;

export const FactoryImprovementGetOutcomeReportInput = Schema.Struct({
  projectId: ProjectId,
  proposalId: ProposalId,
  rolloutId: CanaryRolloutId,
});
export type FactoryImprovementGetOutcomeReportInput =
  typeof FactoryImprovementGetOutcomeReportInput.Type;

export const FactoryImprovementGetOutcomeReportResult = Schema.Struct({
  report: PromotionOutcomeReport,
});
export type FactoryImprovementGetOutcomeReportResult =
  typeof FactoryImprovementGetOutcomeReportResult.Type;

export class FactoryImprovementError extends Schema.TaggedError<FactoryImprovementError>()(
  "FactoryImprovementError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "split_overlap_rejected",
      "split_role_mismatch",
      "self_blessing_refused",
      "sanitization_failed",
      "eval_not_passed",
      "owner_decision_required",
      "canary_project_not_in_split",
      "canary_already_closed",
      "invalid_input",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
    projectId: Schema.optional(ProjectId),
  },
) {}

/** A builder lesson's lifecycle. `approved` and `flagged` lessons reach builder prompts. */
export const BuilderLessonStatus = Schema.Literals([
  "proposed",
  "approved",
  "rejected",
  "flagged",
  "withdrawn",
]);
export type BuilderLessonStatus = typeof BuilderLessonStatus.Type;

/** A failing run and the run that passed after the correction, behind one lesson. */
export const BuilderLessonEvidence = Schema.Struct({
  sourceKind: Schema.String,
  failingRunId: Schema.String,
  passingRunId: Schema.String,
  /** Absent on lessons proposed before evidence recorded its request. */
  requestId: Schema.optionalKey(Schema.String),
});
export type BuilderLessonEvidence = typeof BuilderLessonEvidence.Type;

export const BuilderLessonView = Schema.Struct({
  lessonId: Schema.String,
  projectId: ProjectId,
  signature: Schema.String,
  text: Schema.String,
  status: BuilderLessonStatus,
  proposalId: Schema.String,
  createdBy: Schema.String,
  createdAtMs: NonNegativeInt,
  decidedBy: Schema.NullOr(Schema.String),
  decidedAtMs: Schema.NullOr(NonNegativeInt),
  decisionNote: Schema.NullOr(Schema.String),
  /** Why the regression check flagged an approved lesson, which still reaches builders. */
  flaggedReason: Schema.NullOr(Schema.String),
  /** Optional so a newer client still reads lessons from an older server. */
  evidence: Schema.optionalKey(Schema.Array(BuilderLessonEvidence)),
});
export type BuilderLessonView = typeof BuilderLessonView.Type;

export const FactoryImprovementListLessonsInput = Schema.Struct({ projectId: ProjectId });
export type FactoryImprovementListLessonsInput = typeof FactoryImprovementListLessonsInput.Type;

export const FactoryImprovementListLessonsResult = Schema.Struct({
  lessons: Schema.Array(BuilderLessonView),
});
export type FactoryImprovementListLessonsResult = typeof FactoryImprovementListLessonsResult.Type;

export const FactoryImprovementDecideLessonInput = Schema.Struct({
  projectId: ProjectId,
  lessonId: TrimmedNonEmptyString,
  decision: OwnerDecisionKind,
  note: TrimmedNonEmptyString,
});
export type FactoryImprovementDecideLessonInput = typeof FactoryImprovementDecideLessonInput.Type;

export const FactoryImprovementWithdrawLessonInput = Schema.Struct({
  projectId: ProjectId,
  lessonId: TrimmedNonEmptyString,
  note: TrimmedNonEmptyString,
});
export type FactoryImprovementWithdrawLessonInput =
  typeof FactoryImprovementWithdrawLessonInput.Type;

export const FactoryImprovementLessonResult = Schema.Struct({ lesson: BuilderLessonView });
export type FactoryImprovementLessonResult = typeof FactoryImprovementLessonResult.Type;
