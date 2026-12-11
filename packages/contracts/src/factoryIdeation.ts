import * as Schema from "effect/Schema";

/**
 * Factory PM Ideation, YOLO/YEET modes, and Screenshot Annotations WS RPC contracts.
 */

export const FACTORY_IDEATION_WS_METHODS = {
  getSession: "factory.ideation.getSession",
  listScreenshotAnnotations: "factory.ideation.listScreenshotAnnotations",
  startSession: "factory.ideation.startSession",
  submitAnswers: "factory.ideation.submitAnswers",
  overrideAnswer: "factory.ideation.overrideAnswer",
  acceptVersion: "factory.ideation.acceptVersion",
  selectShortPath: "factory.ideation.selectShortPath",
  approveDrafts: "factory.ideation.approveDrafts",
  setYolo: "factory.ideation.setYolo",
  setYeet: "factory.ideation.setYeet",
  submitScreenshotAnnotations: "factory.ideation.submitScreenshotAnnotations",
} as const;

export const FactoryIdeationStage = Schema.Literals([
  "discuss",
  "feasibility",
  "plan",
  "draft",
  "spec_review",
  "revise",
  "ready_for_build",
]);
export type FactoryIdeationStage = typeof FactoryIdeationStage.Type;

export const FactoryIdeationQuestionAudience = Schema.Literals(["product", "engineer"]);
export type FactoryIdeationQuestionAudience = typeof FactoryIdeationQuestionAudience.Type;

export const FactoryIdeationQuestionStatus = Schema.Literals(["open", "answered", "overridden"]);
export type FactoryIdeationQuestionStatus = typeof FactoryIdeationQuestionStatus.Type;

export const FactoryIdeationAnsweredByMode = Schema.Literals([
  "yolo",
  "yeet",
  "routine",
  "wait",
  "carry",
]);
export type FactoryIdeationAnsweredByMode = typeof FactoryIdeationAnsweredByMode.Type;

export const FactoryScreenshotMarkDispositionResult = Schema.Literals([
  "changed",
  "unchanged",
  "unchecked",
]);
export type FactoryScreenshotMarkDispositionResult =
  typeof FactoryScreenshotMarkDispositionResult.Type;

export const FactoryIdeationErrorReason = Schema.Literals([
  "not_found",
  "not_permitted",
  "invalid_state",
  "invalid_input",
  "noop_revision",
  "stale_version",
  "short_path_unavailable",
  "store",
  "unimplemented",
]);
export type FactoryIdeationErrorReason = typeof FactoryIdeationErrorReason.Type;

export class FactoryIdeationError extends Schema.TaggedError<FactoryIdeationError>()(
  "FactoryIdeationError",
  {
    reason: FactoryIdeationErrorReason,
    message: Schema.String,
  },
) {}

export const FactoryYoloClearedEntryView = Schema.Struct({
  sha: Schema.String,
  diffHash: Schema.String,
  paths: Schema.Array(Schema.String),
  by: Schema.Literal("YOLO mode"),
});
export type FactoryYoloClearedEntryView = typeof FactoryYoloClearedEntryView.Type;

export const FactoryIdeationQuestionView = Schema.Struct({
  questionId: Schema.String,
  sessionId: Schema.String,
  stage: FactoryIdeationStage,
  text: Schema.String,
  audience: FactoryIdeationQuestionAudience,
  ownerDecides: Schema.Boolean,
  isSetup: Schema.Boolean,
  recommended: Schema.NullOr(Schema.String),
  options: Schema.Array(Schema.String),
  whyItMatters: Schema.NullOr(Schema.String),
  status: FactoryIdeationQuestionStatus,
  answerText: Schema.NullOr(Schema.String),
  answeredBy: Schema.NullOr(Schema.String),
  answeredRole: Schema.NullOr(Schema.String),
  answeredByMode: Schema.NullOr(FactoryIdeationAnsweredByMode),
  answerSeq: Schema.Number,
  createdAtMs: Schema.Number,
  updatedAtMs: Schema.Number,
});
export type FactoryIdeationQuestionView = typeof FactoryIdeationQuestionView.Type;

export const FactoryIdeationVersionView = Schema.Struct({
  versionId: Schema.String,
  sessionId: Schema.String,
  stage: FactoryIdeationStage,
  versionNumber: Schema.Number,
  content: Schema.Unknown,
  contentSha256: Schema.String,
  acceptedBy: Schema.NullOr(Schema.String),
  acceptedAtMs: Schema.NullOr(Schema.Number),
  revisionReason: Schema.NullOr(Schema.String),
  createdAtMs: Schema.Number,
});
export type FactoryIdeationVersionView = typeof FactoryIdeationVersionView.Type;

export const FactoryIdeationEngineerNoteView = Schema.Struct({
  noteId: Schema.String,
  sessionId: Schema.String,
  text: Schema.String,
  status: Schema.Literals(["open", "accepted"]),
  acceptedBy: Schema.NullOr(Schema.String),
  acceptedByMode: Schema.NullOr(Schema.String),
  createdAtMs: Schema.Number,
  acceptedAtMs: Schema.NullOr(Schema.Number),
});
export type FactoryIdeationEngineerNoteView = typeof FactoryIdeationEngineerNoteView.Type;

export const FactoryIdeationScenarioCriterionView = Schema.Struct({
  criterionId: Schema.String,
  title: Schema.String,
  setup: Schema.String,
  steps: Schema.Array(Schema.String),
  expectedObservations: Schema.Array(Schema.String),
});
export type FactoryIdeationScenarioCriterionView = typeof FactoryIdeationScenarioCriterionView.Type;

export const FactoryScreenshotMark = Schema.Struct({
  n: Schema.Number,
  kind: Schema.Literals(["pin", "box"]),
  x: Schema.Number,
  y: Schema.Number,
  w: Schema.optional(Schema.Number),
  h: Schema.optional(Schema.Number),
  comment: Schema.String,
});
export type FactoryScreenshotMark = typeof FactoryScreenshotMark.Type;

export const FactoryScreenshotMarkDisposition = Schema.Struct({
  markNumber: Schema.Number,
  result: FactoryScreenshotMarkDispositionResult,
  reason: Schema.String,
});
export type FactoryScreenshotMarkDisposition = typeof FactoryScreenshotMarkDisposition.Type;

export const FactoryScreenshotAnnotationView = Schema.Struct({
  annotationId: Schema.String,
  projectId: Schema.String,
  requestId: Schema.String,
  artifactId: Schema.String,
  artifactSha256: Schema.String,
  headSha: Schema.String,
  buildId: Schema.String,
  criterionId: Schema.String,
  intentRevision: Schema.Number,
  authorId: Schema.String,
  submissionId: Schema.String,
  marks: Schema.Array(FactoryScreenshotMark),
  dispositions: Schema.Array(FactoryScreenshotMarkDisposition),
  note: Schema.String,
  historical: Schema.Boolean,
  createdAtMs: Schema.Number,
});
export type FactoryScreenshotAnnotationView = typeof FactoryScreenshotAnnotationView.Type;

export const FactoryIdeationSessionView = Schema.Struct({
  sessionId: Schema.String,
  projectId: Schema.String,
  requestId: Schema.String,
  ownerActorId: Schema.String,
  stage: FactoryIdeationStage,
  currentVersion: Schema.Number,
  intentRevision: Schema.Number,
  shortPathOfferedVersion: Schema.NullOr(Schema.Number),
  shortPathReason: Schema.NullOr(Schema.String),
  shortPathSelected: Schema.Boolean,
  yoloEnabled: Schema.Boolean,
  yeetEnabled: Schema.Boolean,
  yoloBuilt: Schema.Boolean,
  yeetBuilt: Schema.Boolean,
  yoloSensitive: Schema.Array(FactoryYoloClearedEntryView),
  ownerWaitStartedAtMs: Schema.NullOr(Schema.Number),
  updateWaitStartedAtMs: Schema.NullOr(Schema.Number),
  approvedDraftIds: Schema.Array(Schema.String),
  frozenCriteria: Schema.NullOr(Schema.Array(FactoryIdeationScenarioCriterionView)),
  frozenCriteriaSha256: Schema.NullOr(Schema.String),
  createdAtMs: Schema.Number,
  updatedAtMs: Schema.Number,
  questions: Schema.Array(FactoryIdeationQuestionView),
  versions: Schema.Array(FactoryIdeationVersionView),
  engineerNotes: Schema.Array(FactoryIdeationEngineerNoteView),
  annotations: Schema.Array(FactoryScreenshotAnnotationView),
});
export type FactoryIdeationSessionView = typeof FactoryIdeationSessionView.Type;

export const FactoryYoloYeetSessionStateView = Schema.Struct({
  sessionId: Schema.String,
  projectId: Schema.String,
  requestId: Schema.String,
  ownerActorId: Schema.String,
  stage: FactoryIdeationStage,
  currentVersion: Schema.Number,
  intentRevision: Schema.Number,
  yoloEnabled: Schema.Boolean,
  yeetEnabled: Schema.Boolean,
  yoloBuilt: Schema.Boolean,
  yeetBuilt: Schema.Boolean,
  yoloSensitive: Schema.Array(FactoryYoloClearedEntryView),
  ownerWaitStartedAtMs: Schema.NullOr(Schema.Number),
  updateWaitStartedAtMs: Schema.NullOr(Schema.Number),
});
export type FactoryYoloYeetSessionStateView = typeof FactoryYoloYeetSessionStateView.Type;

export const FactoryIdeationOverrideAnswerResultView = Schema.Struct({
  questionId: Schema.String,
  answerText: Schema.String,
  answerSeq: Schema.Number,
  revisionTriggered: Schema.Boolean,
  newStage: FactoryIdeationStage,
  intentRevision: Schema.Number,
});
export type FactoryIdeationOverrideAnswerResultView =
  typeof FactoryIdeationOverrideAnswerResultView.Type;

export const FactoryIdeationGetSessionInput = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
});
export type FactoryIdeationGetSessionInput = typeof FactoryIdeationGetSessionInput.Type;

export const FactoryIdeationGetSessionResult = Schema.Struct({
  session: FactoryIdeationSessionView,
});
export type FactoryIdeationGetSessionResult = typeof FactoryIdeationGetSessionResult.Type;

export const FactoryIdeationStartSessionInput = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  projectId: Schema.String,
  requestId: Schema.String,
  nowMs: Schema.optional(Schema.Number),
});
export type FactoryIdeationStartSessionInput = typeof FactoryIdeationStartSessionInput.Type;

export const FactoryIdeationStartSessionResult = Schema.Struct({
  session: FactoryIdeationSessionView,
});
export type FactoryIdeationStartSessionResult = typeof FactoryIdeationStartSessionResult.Type;

export const FactoryIdeationSubmitAnswersInput = Schema.Struct({
  sessionId: Schema.String,
  answers: Schema.Array(
    Schema.Struct({
      questionId: Schema.String,
      answerText: Schema.String,
    }),
  ),
  nowMs: Schema.optional(Schema.Number),
});
export type FactoryIdeationSubmitAnswersInput = typeof FactoryIdeationSubmitAnswersInput.Type;

export const FactoryIdeationSubmitAnswersResult = Schema.Struct({
  session: FactoryIdeationSessionView,
});
export type FactoryIdeationSubmitAnswersResult = typeof FactoryIdeationSubmitAnswersResult.Type;

export const FactoryIdeationOverrideAnswerInput = Schema.Struct({
  sessionId: Schema.String,
  questionId: Schema.String,
  answerText: Schema.String,
  nowMs: Schema.optional(Schema.Number),
});
export type FactoryIdeationOverrideAnswerInput = typeof FactoryIdeationOverrideAnswerInput.Type;

export const FactoryIdeationOverrideAnswerResult = Schema.Struct({
  override: FactoryIdeationOverrideAnswerResultView,
});
export type FactoryIdeationOverrideAnswerResult = typeof FactoryIdeationOverrideAnswerResult.Type;

export const FactoryIdeationAcceptVersionInput = Schema.Struct({
  sessionId: Schema.String,
  stage: FactoryIdeationStage,
  versionNumber: Schema.Number,
  nextStage: Schema.optional(FactoryIdeationStage),
  carryRecommended: Schema.optional(Schema.Boolean),
  nowMs: Schema.optional(Schema.Number),
});
export type FactoryIdeationAcceptVersionInput = typeof FactoryIdeationAcceptVersionInput.Type;

export const FactoryIdeationAcceptVersionResult = Schema.Struct({
  session: FactoryIdeationSessionView,
});
export type FactoryIdeationAcceptVersionResult = typeof FactoryIdeationAcceptVersionResult.Type;

export const FactoryIdeationSelectShortPathInput = Schema.Struct({
  sessionId: Schema.String,
  offeredVersion: Schema.Number,
  nowMs: Schema.optional(Schema.Number),
});
export type FactoryIdeationSelectShortPathInput = typeof FactoryIdeationSelectShortPathInput.Type;

export const FactoryIdeationSelectShortPathResult = Schema.Struct({
  session: FactoryIdeationSessionView,
});
export type FactoryIdeationSelectShortPathResult = typeof FactoryIdeationSelectShortPathResult.Type;

export const FactoryIdeationApproveDraftsInput = Schema.Struct({
  sessionId: Schema.String,
  versionNumber: Schema.Number,
  selectedDraftIds: Schema.Array(Schema.String),
  carryRecommended: Schema.optional(Schema.Boolean),
  nowMs: Schema.optional(Schema.Number),
});
export type FactoryIdeationApproveDraftsInput = typeof FactoryIdeationApproveDraftsInput.Type;

export const FactoryIdeationApproveDraftsResult = Schema.Struct({
  session: FactoryIdeationSessionView,
});
export type FactoryIdeationApproveDraftsResult = typeof FactoryIdeationApproveDraftsResult.Type;

export const FactoryIdeationToggleModeInput = Schema.Struct({
  sessionId: Schema.String,
  enabled: Schema.Boolean,
  nowMs: Schema.optional(Schema.Number),
});
export type FactoryIdeationToggleModeInput = typeof FactoryIdeationToggleModeInput.Type;

export const FactoryIdeationToggleModeResult = Schema.Struct({
  mode: FactoryYoloYeetSessionStateView,
});
export type FactoryIdeationToggleModeResult = typeof FactoryIdeationToggleModeResult.Type;

export const FactoryIdeationSubmitScreenshotAnnotationsInput = Schema.Struct({
  projectId: Schema.String,
  requestId: Schema.String,
  artifactId: Schema.String,
  artifactSha256: Schema.String,
  headSha: Schema.String,
  buildId: Schema.String,
  criterionId: Schema.String,
  intentRevision: Schema.Number,
  submissionId: Schema.String,
  marks: Schema.Array(FactoryScreenshotMark),
  note: Schema.optional(Schema.String),
  nowMs: Schema.optional(Schema.Number),
});
export type FactoryIdeationSubmitScreenshotAnnotationsInput =
  typeof FactoryIdeationSubmitScreenshotAnnotationsInput.Type;

export const FactoryIdeationSubmitScreenshotAnnotationsResult = Schema.Struct({
  annotation: FactoryScreenshotAnnotationView,
});
export type FactoryIdeationSubmitScreenshotAnnotationsResult =
  typeof FactoryIdeationSubmitScreenshotAnnotationsResult.Type;

export const FactoryIdeationListScreenshotAnnotationsInput = Schema.Struct({
  projectId: Schema.String,
  requestId: Schema.String,
  includeHistorical: Schema.optional(Schema.Boolean),
});
export type FactoryIdeationListScreenshotAnnotationsInput =
  typeof FactoryIdeationListScreenshotAnnotationsInput.Type;

export const FactoryIdeationListScreenshotAnnotationsResult = Schema.Struct({
  annotations: Schema.Array(FactoryScreenshotAnnotationView),
});
export type FactoryIdeationListScreenshotAnnotationsResult =
  typeof FactoryIdeationListScreenshotAnnotationsResult.Type;
