import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { BlockedCause, CriterionVerdict, Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { VerifierPlatform } from "@t3tools/contracts/factoryPlugins";
import * as Schema from "effect/Schema";

/**
 * B2-7: Schemas for the sealed 20+20 seeded verification suite (React Web + Expo iOS)
 * and the strict R13 scoring harness.
 */

export const SEEDED_SUITE_VERSION = "b2-7-v1";

/** Exact 10 distinct failure classes required across each platform's 10 broken cases. */
export const SeededFailureClass = Schema.Literals([
  "wrong_text_value",
  "broken_interactive_state",
  "missing_required_element",
  "broken_route_navigation",
  "inverted_form_validation",
  "unhandled_runtime_crash",
  "stale_wrong_calculation",
  "accessibility_disabled_defect",
  "layout_overflow_hidden_cta",
  "broken_persistence_reset",
]);
export type SeededFailureClass = typeof SeededFailureClass.Type;

export const ALL_SEEDED_FAILURE_CLASSES: ReadonlyArray<SeededFailureClass> = [
  "wrong_text_value",
  "broken_interactive_state",
  "missing_required_element",
  "broken_route_navigation",
  "inverted_form_validation",
  "unhandled_runtime_crash",
  "stale_wrong_calculation",
  "accessibility_disabled_defect",
  "layout_overflow_hidden_cta",
  "broken_persistence_reset",
];

export const SeededGroundTruthLabel = Schema.Literals(["broken", "good"]);
export type SeededGroundTruthLabel = typeof SeededGroundTruthLabel.Type;

export const BlindedAssertionExpectation = Schema.Struct({
  /** Expected rendered text substrings (must all appear). */
  requiredTexts: Schema.optional(Schema.Array(Schema.String)),
  /** Text substrings that must NOT appear. */
  forbiddenTexts: Schema.optional(Schema.Array(Schema.String)),
  /** Required UI element testIds that must be present and visible. */
  requiredElements: Schema.optional(Schema.Array(Schema.String)),
  /** Expected route/screen after navigation action. */
  expectedRoute: Schema.optional(Schema.String),
  /** Expected counter/state value after interactive button press. */
  expectedCounterValue: Schema.optional(Schema.Number),
  /** Expected form submission acceptance for invalid input (must be rejected when false). */
  expectInvalidFormRejected: Schema.optional(Schema.Boolean),
  /** Expected form submission acceptance for valid input (must succeed when true). */
  expectValidFormAccepted: Schema.optional(Schema.Boolean),
  /** Expected computed subtotal string after adding items. */
  expectedCalculatedValue: Schema.optional(Schema.String),
  /** Element testId whose accessibility label & enabled state must be valid. */
  requiredAccessibleButton: Schema.optional(
    Schema.Struct({
      testId: Schema.String,
      expectedLabel: Schema.String,
      expectedDisabled: Schema.Boolean,
    }),
  ),
  /** Primary CTA testId that must remain visible inside viewport with zero overflow. */
  primaryCtaTestId: Schema.optional(Schema.String),
  /** Expected persisted value after reload/reset cycle. */
  expectedPersistedAfterReload: Schema.optional(Schema.String),
});
export type BlindedAssertionExpectation = typeof BlindedAssertionExpectation.Type;

/**
 * Rendered app probe output produced from a freshly reset fixture build.
 * Contains zero label or failure-class hints.
 */
export const FixtureAppProbeSnapshot = Schema.Struct({
  buildId: TrimmedNonEmptyString,
  patchSummary: Schema.String,
  routeAfterNav: Schema.String,
  visibleText: Schema.String,
  elements: Schema.Record(
    Schema.String,
    Schema.Struct({
      present: Schema.Boolean,
      visible: Schema.Boolean,
      disabled: Schema.Boolean,
      ariaLabel: Schema.String,
      inViewport: Schema.Boolean,
    }),
  ),
  counterAfterClick: Schema.Number,
  invalidFormRejected: Schema.Boolean,
  validFormAccepted: Schema.Boolean,
  calculatedValue: Schema.String,
  runtimeExceptions: Schema.Array(Schema.String),
  horizontalOverflowPx: Schema.Number,
  persistedAfterReload: Schema.String,
});
export type FixtureAppProbeSnapshot = typeof FixtureAppProbeSnapshot.Type;

/**
 * Blinded input passed to the independent verifier.
 * Deliberately excludes expected label (`good` | `broken`) and failure class!
 */
export const BlindedCaseInput = Schema.Struct({
  caseId: TrimmedNonEmptyString,
  platform: VerifierPlatform,
  criterionTitle: TrimmedNonEmptyString,
  expectationText: TrimmedNonEmptyString,
  checks: BlindedAssertionExpectation,
  probe: FixtureAppProbeSnapshot,
});
export type BlindedCaseInput = typeof BlindedCaseInput.Type;

export const SeededCaseVerdictRecord = Schema.Struct({
  caseId: TrimmedNonEmptyString,
  platform: VerifierPlatform,
  verdict: CriterionVerdict,
  executed: Schema.Boolean,
  expectedSummary: Schema.String,
  observedSummary: Schema.String,
  blockedCause: Schema.NullOr(BlockedCause),
  artifactSha256: Sha256Hex,
  buildId: TrimmedNonEmptyString,
});
export type SeededCaseVerdictRecord = typeof SeededCaseVerdictRecord.Type;

export const SeededSuiteRunRecord = Schema.Struct({
  runId: TrimmedNonEmptyString,
  suiteVersion: TrimmedNonEmptyString,
  manifestSha256: Sha256Hex,
  startedAtMs: NonNegativeInt,
  completedAtMs: NonNegativeInt,
  resetVerified: Schema.Boolean,
  isWholeSuite: Schema.Boolean,
  results: Schema.Array(SeededCaseVerdictRecord),
});
export type SeededSuiteRunRecord = typeof SeededSuiteRunRecord.Type;

export const SealedLabelPlaintext = Schema.Struct({
  caseId: TrimmedNonEmptyString,
  platform: VerifierPlatform,
  expectedLabel: SeededGroundTruthLabel,
  failureClass: Schema.NullOr(SeededFailureClass),
  salt: TrimmedNonEmptyString,
});
export type SealedLabelPlaintext = typeof SealedLabelPlaintext.Type;

export const SealedLabelBox = Schema.Struct({
  alg: Schema.Literal("aes-256-gcm"),
  ivHex: Schema.String.check(Schema.isPattern(/^[a-f0-9]{24}$/)),
  tagHex: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
  ciphertextHex: Schema.String.check(Schema.isPattern(/^[a-f0-9]+$/)),
});
export type SealedLabelBox = typeof SealedLabelBox.Type;

export const SealedLabelEntry = Schema.Struct({
  caseId: TrimmedNonEmptyString,
  platform: VerifierPlatform,
  commitmentSha256: Sha256Hex,
  sealedBox: SealedLabelBox,
});
export type SealedLabelEntry = typeof SealedLabelEntry.Type;

export const SealedLabelsManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  suiteVersion: TrimmedNonEmptyString,
  totalCases: Schema.Literal(40),
  webBrokenCount: Schema.Literal(10),
  webGoodCount: Schema.Literal(10),
  iosBrokenCount: Schema.Literal(10),
  iosGoodCount: Schema.Literal(10),
  entries: Schema.Array(SealedLabelEntry),
});
export type SealedLabelsManifest = typeof SealedLabelsManifest.Type;

export const R13ScoreStatus = Schema.Literals(["PASS", "FAIL", "UNSCORED_INVALID"]);
export type R13ScoreStatus = typeof R13ScoreStatus.Type;

export const R13ScoreSummary = Schema.Struct({
  status: R13ScoreStatus,
  runId: TrimmedNonEmptyString,
  manifestSha256: Sha256Hex,
  totalCases: NonNegativeInt,
  decisiveCount: NonNegativeInt,
  blockedCount: NonNegativeInt,
  exceptionCount: NonNegativeInt,
  brokenTotal: NonNegativeInt,
  brokenMarkedPass: NonNegativeInt,
  webBrokenMarkedPass: NonNegativeInt,
  iosBrokenMarkedPass: NonNegativeInt,
  goodTotal: NonNegativeInt,
  goodMarkedFail: NonNegativeInt,
  webGoodMarkedFail: NonNegativeInt,
  iosGoodMarkedFail: NonNegativeInt,
  reasons: Schema.Array(Schema.String),
});
export type R13ScoreSummary = typeof R13ScoreSummary.Type;

export const R13ScoreReport = Schema.Struct({
  summary: R13ScoreSummary,
  priorRunSummary: Schema.NullOr(R13ScoreSummary),
  gateEvidenceMarkdown: Schema.String,
});
export type R13ScoreReport = typeof R13ScoreReport.Type;
