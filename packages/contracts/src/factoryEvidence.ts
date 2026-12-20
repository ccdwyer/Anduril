import * as Schema from "effect/Schema";

import { CommandId, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "./factory.ts";
import { SteeringAuthorId, SteeringDecisionCard, SteeringDecisionId } from "./factorySteering.ts";
import { SteeringCommandId } from "./factorySteeringRpc.ts";

/**
 * B2-2 / B2-3: verification artifacts, N7 verdicts, suite accounting, and acceptance derivation.
 * ArtifactId carries its own brand so an ambient SnapshotId can never be passed as proof.
 */

export const ArtifactId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryArtifactId"));
export type ArtifactId = typeof ArtifactId.Type;

export const CriterionId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryCriterionId"));
export type CriterionId = typeof CriterionId.Type;

export const VerdictId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryVerdictId"));
export type VerdictId = typeof VerdictId.Type;

export const ExceptionWaiverId = TrimmedNonEmptyString.pipe(
  Schema.brand("FactoryExceptionWaiverId"),
);
export type ExceptionWaiverId = typeof ExceptionWaiverId.Type;

export const FactoryEvidenceStore = Schema.Literals(["ambient", "verification"]);
export type FactoryEvidenceStore = typeof FactoryEvidenceStore.Type;

export const Sha256Hex = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export type Sha256Hex = typeof Sha256Hex.Type;

/** § 3.7 verification artifact binding: all 8 fields are required and non-empty. */
export const ArtifactBinding = Schema.Struct({
  buildId: TrimmedNonEmptyString,
  headRevision: TrimmedNonEmptyString,
  attemptId: FactoryAttemptId,
  criterionId: CriterionId,
  toolCallId: TrimmedNonEmptyString,
  contentSha256: Sha256Hex,
  intentRevision: FactoryIntentRevision,
  viewers: Schema.NonEmptyArray(SteeringAuthorId),
});
export type ArtifactBinding = typeof ArtifactBinding.Type;

export const VerificationArtifactKind = Schema.Literals([
  "screenshot",
  "dom_snapshot",
  "console_log",
  "accessibility_tree",
  "network_trace",
  "crash_log",
  "other",
]);
export type VerificationArtifactKind = typeof VerificationArtifactKind.Type;

export const VerificationArtifact = Schema.Struct({
  artifactId: ArtifactId,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  stepId: FactoryStepId,
  store: Schema.Literal("verification"),
  kind: VerificationArtifactKind,
  mimeType: TrimmedNonEmptyString,
  bytes: NonNegativeInt,
  binding: ArtifactBinding,
  recordedAtMs: NonNegativeInt,
  invalidatedAtMs: Schema.NullOr(NonNegativeInt),
  invalidatedByCommandId: Schema.NullOr(CommandId),
  valid: Schema.Boolean,
});
export type VerificationArtifact = typeof VerificationArtifact.Type;

export const ArtifactRefusalReason = Schema.Literals([
  "missing_binding",
  "invalid_sha256",
  "sha256_mismatch",
  "ambient_snapshot_forbidden",
  "not_permitted",
  "not_found",
  "store",
]);
export type ArtifactRefusalReason = typeof ArtifactRefusalReason.Type;

export const CriterionPlatform = Schema.Literals(["web", "ios", "android"]);
export type CriterionPlatform = typeof CriterionPlatform.Type;

export const CriterionSpec = Schema.Struct({
  criterionId: CriterionId,
  requestId: FactoryRequestId,
  intentRevision: FactoryIntentRevision,
  platform: CriterionPlatform,
  title: TrimmedNonEmptyString,
  expectationText: TrimmedNonEmptyString,
  textSha256: Sha256Hex,
  scopeStepIds: Schema.NonEmptyArray(FactoryStepId),
  createdAtMs: NonNegativeInt,
});
export type CriterionSpec = typeof CriterionSpec.Type;

/** N7 verdict enum: exact 4 values. */
export const CriterionVerdict = Schema.Literals(["pass", "fail", "blocked", "exception"]);
export type CriterionVerdict = typeof CriterionVerdict.Type;

export const BlockedCause = Schema.Literals([
  "no_check_executed",
  "result_without_click",
  "no_verdict_recorded",
  "plugin_disabled",
  "head_mismatch",
  "build_mismatch",
  "driver_unavailable",
  "missing_artifact",
  "invalidated",
  // Why a verifier's own build of the head failed; its full log is attached to the verdict.
  "restore_failed",
  "registry_auth",
  "pods_failed",
  "build_failed",
  "timeout",
  "other",
]);
export type BlockedCause = typeof BlockedCause.Type;

export const ExceptionWaiver = Schema.Struct({
  waiverId: ExceptionWaiverId,
  decisionId: SteeringDecisionId,
  intentRevision: FactoryIntentRevision,
  grantedBy: SteeringAuthorId,
  rationale: TrimmedNonEmptyString,
  alternativesConsidered: Schema.Array(Schema.String),
  grantedAtMs: NonNegativeInt,
});
export type ExceptionWaiver = typeof ExceptionWaiver.Type;

export const VerdictRecord = Schema.Struct({
  headRevision: Schema.optional(Schema.NullOr(Schema.String)),
  buildId: Schema.optional(Schema.NullOr(Schema.String)),
  verdictId: VerdictId,
  criterionId: CriterionId,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  attemptId: FactoryAttemptId,
  intentRevision: FactoryIntentRevision,
  pluginName: TrimmedNonEmptyString,
  pluginVersion: TrimmedNonEmptyString,
  verdict: CriterionVerdict,
  executed: Schema.Boolean,
  expectedSummary: Schema.String,
  observedSummary: Schema.String,
  blockedCause: Schema.NullOr(BlockedCause),
  waiver: Schema.NullOr(ExceptionWaiver),
  artifactIds: Schema.Array(ArtifactId),
  recordedAtMs: NonNegativeInt,
  invalidatedAtMs: Schema.NullOr(NonNegativeInt),
  invalidatedByCommandId: Schema.NullOr(CommandId),
  valid: Schema.Boolean,
});
export type VerdictRecord = typeof VerdictRecord.Type;

export const SuiteAccounting = Schema.Struct({
  total: NonNegativeInt,
  executed: NonNegativeInt,
  passed: NonNegativeInt,
  failed: NonNegativeInt,
  blocked: NonNegativeInt,
  excepted: NonNegativeInt,
});
export type SuiteAccounting = typeof SuiteAccounting.Type;

export const RunAcceptance = Schema.Struct({
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  intentRevision: FactoryIntentRevision,
  accepted: Schema.Boolean,
  accounting: SuiteAccounting,
  blockingReasons: Schema.Array(Schema.String),
});
export type RunAcceptance = typeof RunAcceptance.Type;

export const FACTORY_EVIDENCE_WS_METHODS = {
  listArtifacts: "factory.evidence.listArtifacts",
  getArtifact: "factory.evidence.getArtifact",
  getRunReport: "factory.evidence.getRunReport",
  openWaiverDecision: "factory.evidence.openWaiverDecision",
  grantException: "factory.evidence.grantException",
} as const;

export const FactoryEvidenceListArtifactsInput = Schema.Struct({
  requestId: FactoryRequestId,
  runId: Schema.optional(FactoryRunId),
});
export type FactoryEvidenceListArtifactsInput = typeof FactoryEvidenceListArtifactsInput.Type;

export const FactoryEvidenceListArtifactsResult = Schema.Struct({
  artifacts: Schema.Array(VerificationArtifact),
  /** With a run: the listed proof its current verdicts reference; the rest is superseded. */
  currentArtifactIds: Schema.optional(Schema.Array(ArtifactId)),
  /** Listed proof whose stored bytes are missing or changed, so it cannot be opened. */
  unavailableArtifactIds: Schema.optional(Schema.Array(ArtifactId)),
});
export type FactoryEvidenceListArtifactsResult = typeof FactoryEvidenceListArtifactsResult.Type;

export const FactoryEvidenceGetArtifactInput = Schema.Struct({
  artifactId: ArtifactId,
});
export type FactoryEvidenceGetArtifactInput = typeof FactoryEvidenceGetArtifactInput.Type;

export const FactoryEvidenceGetArtifactResult = Schema.Struct({
  artifact: VerificationArtifact,
  /** Authenticated server content route, e.g. `/api/factory/evidence/<artifactId>/content`. */
  contentPath: TrimmedNonEmptyString,
});
export type FactoryEvidenceGetArtifactResult = typeof FactoryEvidenceGetArtifactResult.Type;

export const FactoryEvidenceGetRunReportInput = Schema.Struct({
  requestId: FactoryRequestId,
  runId: FactoryRunId,
});
export type FactoryEvidenceGetRunReportInput = typeof FactoryEvidenceGetRunReportInput.Type;

export const FactoryEvidenceGetRunReportResult = Schema.Struct({
  criteria: Schema.Array(CriterionSpec),
  verdicts: Schema.Array(VerdictRecord),
  accounting: SuiteAccounting,
  acceptance: RunAcceptance,
});
export type FactoryEvidenceGetRunReportResult = typeof FactoryEvidenceGetRunReportResult.Type;

// A distinct namespace rejects legacy approvals that never identified a run or criterion.
// JSON framing keeps delimiter-bearing IDs unambiguous. The command stays a steering ID.
type WaiverScope = {
  readonly runId: FactoryRunId;
  readonly criterionId: CriterionId;
  readonly verdictId?: VerdictId | undefined;
};
const waiverPrefix = (scope: WaiverScope) =>
  scope.verdictId === undefined
    ? `waiver-v2:${JSON.stringify([scope.runId, scope.criterionId])}:`
    : `waiver-v3:${JSON.stringify([scope.runId, scope.criterionId, scope.verdictId])}:`;

export const waiverDecisionId = (input: WaiverScope & { readonly commandId: CommandId }) =>
  SteeringDecisionId.make(waiverPrefix(input) + input.commandId);

const isWaiverCommandId = Schema.is(SteeringCommandId);
export const waiverCommandId = (scope: WaiverScope, decisionId: SteeringDecisionId) => {
  const prefix = waiverPrefix(scope);
  if (!decisionId.startsWith(prefix)) return null;
  const command = decisionId.slice(prefix.length);
  return isWaiverCommandId(command) ? command : null;
};

export const FactoryEvidenceOpenWaiverDecisionInput = Schema.Struct({
  verdictId: Schema.optional(VerdictId),
  commandId: SteeringCommandId,
  runId: FactoryRunId,
  requestId: FactoryRequestId,
  criterionId: CriterionId,
  headRevision: Schema.optional(Schema.NullOr(Schema.String)),
  build: Schema.optional(Schema.NullOr(Schema.String)),
  sourceThreadId: Schema.optional(ThreadId),
  title: Schema.optional(TrimmedNonEmptyString),
  projectId: Schema.optional(TrimmedNonEmptyString),
});
export type FactoryEvidenceOpenWaiverDecisionInput =
  typeof FactoryEvidenceOpenWaiverDecisionInput.Type;

export const FactoryEvidenceOpenWaiverDecisionResult = Schema.Struct({
  decisionId: SteeringDecisionId,
  duplicate: Schema.Boolean,
  card: SteeringDecisionCard,
});
export type FactoryEvidenceOpenWaiverDecisionResult =
  typeof FactoryEvidenceOpenWaiverDecisionResult.Type;

export const FactoryEvidenceGrantExceptionInput = Schema.Struct({
  verdictId: Schema.optional(VerdictId),
  commandId: SteeringCommandId,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  criterionId: CriterionId,
  rationale: TrimmedNonEmptyString,
  alternativesConsidered: Schema.Array(Schema.String),
});
export type FactoryEvidenceGrantExceptionInput = typeof FactoryEvidenceGrantExceptionInput.Type;

export const FactoryEvidenceGrantExceptionResult = Schema.Struct({
  verdict: VerdictRecord,
  waiver: ExceptionWaiver,
});
export type FactoryEvidenceGrantExceptionResult = typeof FactoryEvidenceGrantExceptionResult.Type;

export class FactoryEvidenceError extends Schema.TaggedError<FactoryEvidenceError>()(
  "FactoryEvidenceError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "owner_required",
      "invalid_state",
      "missing_binding",
      "ambient_snapshot_forbidden",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
  },
) {}
