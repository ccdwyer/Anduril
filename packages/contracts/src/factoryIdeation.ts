import * as Option from "effect/Option";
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

/** The chat was created while Factory was stopped, so it can never be queued. */
export const FactoryIdeationStoppedChat = Schema.Struct({
  /** Factory's mode now: `open` once the stop has been lifted. */
  mode: Schema.Literals(["open", "drain", "freeze"]),
  /** Who set the stop that is still in force; null once lifted. */
  setBy: Schema.NullOr(Schema.String),
});
export type FactoryIdeationStoppedChat = typeof FactoryIdeationStoppedChat.Type;

export class FactoryIdeationError extends Schema.TaggedError<FactoryIdeationError>()(
  "FactoryIdeationError",
  {
    reason: FactoryIdeationErrorReason,
    message: Schema.String,
    stoppedChat: Schema.optionalKey(FactoryIdeationStoppedChat),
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
  platform: Schema.optional(Schema.Literals(["web", "ios", "android"])),
  stepId: Schema.optional(Schema.String),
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
  brief: Schema.optional(Schema.String),
  platform: Schema.optional(Schema.Literals(["web", "ios", "android"])),
  reviseFrom: Schema.optional(Schema.String),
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

/** The criterion a PM saw for a guided visible change, as the server would freeze it. */
export const FactoryIdeationShownCriterion = Schema.Struct({
  platform: Schema.Literals(["web", "ios", "android"]),
  title: Schema.String,
  /** Omitted by older clients, which only show the start-screen text check. */
  steps: Schema.optional(Schema.Array(Schema.String)),
  expectedObservations: Schema.Array(Schema.String),
});
export type FactoryIdeationShownCriterion = typeof FactoryIdeationShownCriterion.Type;

export const FactoryFeatureTickets = Schema.Array(
  Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/)),
    title: Schema.String.check(Schema.isMaxLength(256)),
    text: Schema.String.check(Schema.isMaxLength(4096)),
    dependsOn: Schema.Array(Schema.String),
    paths: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
).check(Schema.isMinLength(2), Schema.isMaxLength(32));

export const FactoryIdeationAcceptVersionInput = Schema.Struct({
  tickets: Schema.optionalKey(FactoryFeatureTickets),
  wholeFeatureCheck: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  sessionId: Schema.String,
  stage: FactoryIdeationStage,
  versionNumber: Schema.Number,
  nextStage: Schema.optional(FactoryIdeationStage),
  carryRecommended: Schema.optional(Schema.Boolean),
  nowMs: Schema.optional(Schema.Number),
  /** Guided visible change only: accept and freeze in one step, refused unless it matches. */
  shownCriterion: Schema.optional(FactoryIdeationShownCriterion),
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

export const webStepLimit = 5;
export const webStepTextLimit = 64;
const WebCheckStep = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(["button", "link", "tick", "untick"]),
    name: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literals(["type", "select"]),
    name: Schema.String,
    value: Schema.String,
  }),
]);
export type WebCheckStep = typeof WebCheckStep.Type;
const WebCheckSequence = Schema.Struct({
  steps: Schema.Array(WebCheckStep),
  gone: Schema.Boolean,
  reload: Schema.Boolean,
});
export type WebCheckSequence = typeof WebCheckSequence.Type;
const readSequence = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ text: Schema.String, sequence: WebCheckSequence })),
);

export interface FactoryVisibleCheck {
  readonly text: string;
  readonly action?: { readonly button: string; readonly reload: boolean };
  readonly sequence?: WebCheckSequence;
  /** The text says what a person looks for. The computer only checks that the page opens. */
  readonly look?: true;
}

const plainLine = (text: string) => !!text && text.length <= 256 && !/["\\\r\n]/.test(text);

const verbs = {
  button: "Press button",
  link: "Follow link",
  tick: "Tick",
  untick: "Untick",
  type: "Type",
  select: "Choose",
};
const past = {
  button: "Pressed",
  link: "Followed",
  tick: "Ticked",
  untick: "Unticked",
  type: "Typed",
  select: "Chose",
};

export function webStepSentence(step: WebCheckStep, completed = false) {
  const verb = (completed ? past : verbs)[step.kind];
  const value = "value" in step ? `"${step.value}" ${step.kind === "type" ? "in" : "from"} ` : "";
  return `${verb} ${value}"${step.name}".`;
}

function webExpectation(text: string, sequence: WebCheckSequence) {
  return [
    ...sequence.steps.map((step) => webStepSentence(step)),
    `Then "${text}" is ${sequence.gone ? "gone" : "shown"}${sequence.reload ? ", even after reload" : ""}.`,
  ].join(" ");
}

// Quoted fields cannot contain quotes. Only the exact rendering of a bounded sequence is executable.
export function parseWebExpectation(
  sentence: string,
): { text: string; sequence: WebCheckSequence } | null {
  if (sentence.length > 1000) return null;
  const parts = sentence.split(/(?<=")\. /);
  const [, text, outcome] = parts.pop()!.split('"');
  if (!text || !outcome || !parts.length || parts.length > webStepLimit) return null;
  const valid = (field: string) =>
    plainLine(field) && field.trim() === field && !/\p{Cc}/u.test(field);
  if (!valid(text)) return null;
  const steps: WebCheckStep[] = [];
  for (const part of parts) {
    const [prefix, first, , second] = part.split('"');
    const kind = (Object.keys(verbs) as WebCheckStep["kind"][]).find(
      (key) => prefix === verbs[key] + " ",
    );
    if (!kind || !first || !valid(first) || first.length > webStepTextLimit) return null;
    if (kind === "type" || kind === "select") {
      if (!second || !valid(second) || second.length > webStepTextLimit) return null;
      steps.push({ kind, name: second, value: first });
    } else steps.push({ kind, name: first });
  }
  const sequence = {
    steps,
    gone: outcome.startsWith(" is gone"),
    reload: outcome.endsWith(", even after reload."),
  };
  return webExpectation(text, sequence) === sentence ? { text, sequence } : null;
}

export function matchesWebSteps(
  platform: string | undefined,
  steps: readonly string[],
  expectation: string,
) {
  const check = parseWebExpectation(expectation);
  return (
    !check ||
    (platform === "web" &&
      steps.length === check.sequence.steps.length &&
      check.sequence.steps.every((step, i) => steps[i] === webStepSentence(step)))
  );
}

// Four lines cannot be mistaken for either legacy answer shape.
const sequencePrefix = "Web steps\n\n\n";
// An older app or server cannot read this shape, so it refuses it instead of searching for the words.
const lookPrefix = "Person looks\n\n\n";
export const lookSentence = "The page opens without errors. A person looks for: ";
/** The state of a website build whose page opened while the change itself waits for a person. */
export const LOOK_WAITS = "The page opens without errors. Nobody has checked the change yet.";
export const lookTextLimit = 256;
const lookLine = (text: string) =>
  !!text &&
  text.length <= lookTextLimit &&
  text.trim() === text &&
  !/[\p{Cc}\u2028\u2029]/u.test(text);

/** What a person must look for, or null unless the sentence is exactly the one frozen for that. */
export function parsePersonLook(expectation: string) {
  if (!expectation.startsWith(lookSentence)) return null;
  const text = expectation.slice(lookSentence.length);
  return lookLine(text) ? text : null;
}

const validatedSequence = (text: string, sequence: WebCheckSequence) => {
  if (
    !plainLine(text) ||
    sequence.steps.some(
      (step) => !plainLine(step.name) || ("value" in step && !plainLine(step.value)),
    )
  )
    return null;
  return parseWebExpectation(webExpectation(text, sequence));
};

export function encodeVisibleAnswer({ text, action, sequence, look }: FactoryVisibleCheck) {
  if (look) return lookPrefix + text;
  if (sequence) {
    // Only unfinished drafts need a representation for empty fields. Older clients print saved answers verbatim.
    return (
      sequencePrefix +
      (validatedSequence(text, sequence)
        ? webExpectation(text, sequence)
        : JSON.stringify({ text, sequence }))
    );
  }
  return action ? [text, action.button, action.reload ? "reload" : ""].join("\n") : text;
}

export function webCheckDraft(answer: string) {
  if (!answer.startsWith(sequencePrefix) || answer.length > 4096) return null;
  const value = answer.slice(sequencePrefix.length);
  if (!value.startsWith("{")) return parseWebExpectation(value);
  const draft = Option.getOrNull(readSequence(value));
  return draft && draft.sequence.steps.length > 0 && draft.sequence.steps.length <= webStepLimit
    ? draft
    : null;
}

/** The typed sentence of an answer a person checks, finished or not. */
export const lookDraft = (answer: string) =>
  answer.startsWith(lookPrefix) ? answer.slice(lookPrefix.length) : null;

export function decodeVisibleAnswer(answer: string): FactoryVisibleCheck | null {
  if (answer.startsWith(lookPrefix)) {
    const text = answer.slice(lookPrefix.length).trim();
    return lookLine(text) ? { text, look: true } : null;
  }
  if (answer.startsWith(sequencePrefix)) {
    const draft = webCheckDraft(answer);
    return draft && validatedSequence(draft.text, draft.sequence);
  }
  const [text = "", button, reload, ...rest] = answer.split("\n").map((line) => line.trim());
  if (!plainLine(text) || rest.length) return null;
  if (button === undefined) return { text };
  if (!plainLine(button) || (reload !== undefined && reload !== "" && reload !== "reload"))
    return null;
  return { text, action: { button, reload: reload === "reload" } };
}

const outerQuotes = [
  '""',
  "\u201c\u201d",
  "\u201d\u201d",
  "\u201e\u201c",
  "\u201e\u201d",
  "\u00ab\u00bb",
  "\u00bb\u00ab",
  "\u300c\u300d",
];

/** Takes one pair of quotes off the exact words of a typed answer. Quotes that belong to two spans stay. */
export function withoutOuterQuotes(answer: string) {
  const trim = (text: string) => {
    const words = text.trim();
    const inner = words.slice(1, -1);
    const quoted = outerQuotes.some(
      ([open, close]) =>
        words.length > 2 &&
        words.startsWith(open!) &&
        words.endsWith(close!) &&
        !inner.includes(open!) &&
        !inner.includes(close!),
    );
    return quoted ? inner.trim() : words;
  };
  const draft = webCheckDraft(answer);
  if (draft) return encodeVisibleAnswer({ ...draft, text: trim(draft.text) });
  const [text = "", ...rest] = answer.split("\n");
  return [trim(text), ...rest].join("\n");
}

export function featureCheckPlan(checks: readonly FactoryVisibleCheck[]) {
  const actions = checks.filter((check) => check.action || check.sequence);
  const last = actions.at(-1);
  if (!last || actions.length < 2) return { required: false, suggestion: "" };
  const steps = actions.flatMap<WebCheckStep>(
    (check) => check.sequence?.steps ?? [{ kind: "button", name: check.action!.button }],
  );
  const answer =
    steps.length <= webStepLimit
      ? encodeVisibleAnswer({
          text: last.text,
          sequence: {
            steps,
            gone: last.sequence?.gone ?? false,
            reload: last.sequence?.reload ?? last.action?.reload ?? false,
          },
        })
      : "";
  return { required: true, suggestion: decodeVisibleAnswer(answer) ? answer : "" };
}

export const projectCriterionQuestion = "What result should a person look for in this build?";
export const projectCriterionStep = "Review the candidate change.";
export function projectCriterion(text: string) {
  return { steps: [projectCriterionStep], expectedObservations: [text] };
}

export function visibleCriterion({ text, action, sequence, look }: FactoryVisibleCheck) {
  if (look)
    return { steps: ["Open the start screen."], expectedObservations: [lookSentence + text] };
  if (sequence)
    return {
      steps: sequence.steps.map((step) => webStepSentence(step)),
      expectedObservations: [webExpectation(text, sequence)],
    };
  return action
    ? {
        steps: [`Click "${action.button}".`],
        expectedObservations: [
          `After clicking "${action.button}", the page shows "${text}"${action.reload ? " and still shows it after reload" : ""}.`,
        ],
      }
    : { steps: ["Inspect the start screen."], expectedObservations: [`Displays "${text}"`] };
}

export const briefSuggestsRemoval = (brief: string) =>
  /\b(?:remov(?:e[ds]?|ing)|clear(?:s|ed|ing)?|delet(?:e[ds]?|ing)|hid(?:es?|ing)|clos(?:e[ds]?|ing))\b/i.test(
    brief,
  );

/** Deterministic and deliberately broad: a match only preselects the action shape. */
export const briefNamesAction = (brief: string) =>
  /\b(?:tap|taps|tapped|tapping|click|clicks|clicked|clicking|press|presses|pressed|pressing|submit|submits|submitted|submitting|save|saves|saving|reload|reloads|reloading|refresh|refreshes|after)\b/i.test(
    brief,
  );
