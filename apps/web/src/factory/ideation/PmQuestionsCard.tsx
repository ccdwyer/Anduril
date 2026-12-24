import {
  type FactoryIdeationAcceptVersionInput,
  type FactoryVisibleCheck,
  briefNamesAction,
  briefSuggestsRemoval,
  featureCheckPlan,
  webCheckDraft,
  webStepLimit,
  webStepTextLimit,
  type WebCheckSequence,
  type WebCheckStep,
  decodeVisibleAnswer,
  encodeVisibleAnswer,
  lookDraft,
  lookTextLimit,
  visibleCriterion,
  withoutOuterQuotes,
  projectCriterionQuestion,
} from "@t3tools/contracts/factoryIdeation";
import { briefSuggestsLook } from "@t3tools/shared/factoryLookSuggestion";
import { useGT } from "gt-react";
import { useState } from "react";

import { Textarea } from "../../components/ui/textarea";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { MODE_PROVENANCE_LABELS, type IdeationQuestionView } from "./ideationTypes";

export interface PmQuestionsCardProps {
  readonly cost?: React.ReactNode;
  readonly questions: ReadonlyArray<IdeationQuestionView>;
  readonly viewerRole: "owner" | "pm" | "engineer";
  readonly busy?: boolean;
  readonly guided?: boolean;
  readonly guidedAnswer?: { value: string; onChange: (value: string) => void };
  /** Unsent answers kept by the caller, so they outlive this card. */
  readonly answerDrafts?: {
    value: Readonly<Record<string, string>>;
    onChange: (value: Readonly<Record<string, string>>) => void;
  };
  /** The single guided change: show the criterion the answer freezes and accept it in one step. */
  readonly guidedCriterion?: { readonly title: string; readonly platform: string };
  /** The one step also queues the build: the viewer may submit work. */
  readonly acceptQueues?: boolean;
  readonly focusAnswer?: boolean;
  readonly canAnswer?: boolean;
  readonly requireExplicitAnswers?: boolean;
  readonly onSubmitAnswers: (
    answers: ReadonlyArray<{ readonly questionId: string; readonly answerText: string }>,
    tickets?: FactoryIdeationAcceptVersionInput["tickets"],
    wholeFeatureCheck?: string,
  ) => void | Promise<void>;
  readonly onOverrideAnswer?: (questionId: string, answerText: string) => void | Promise<void>;
}

/**
 * Ported from an earlier factory: renders product vs engineer questions
 * with Factory's recommended answer chip, one-click accept recommendation or free-text reply,
 * and inline human override for YOLO/YEET-answered questions.
 */
/** The short path freezes a start-screen text check; it never exercises an action. */
export const isDisplayOnly = (criterion: {
  readonly steps?: readonly string[];
  readonly expectedObservations: readonly string[];
}) =>
  criterion.steps?.length === 1 &&
  criterion.steps[0] === "Inspect the start screen." &&
  criterion.expectedObservations.every((observation) => observation.startsWith('Displays "'));

/** A saved guided answer as the PM saw it: an encoded button action reads as its check. */
export function visibleAnswerText(answer: string) {
  const check: FactoryVisibleCheck | null = webCheckDraft(answer) ?? decodeVisibleAnswer(answer);
  return check?.sequence || check?.action || check?.look
    ? (visibleCriterion(check).expectedObservations[0] ?? answer)
    : answer;
}

function WebSteps({
  sequence,
  disabled,
  onChange,
  questionId,
}: {
  sequence: WebCheckSequence;
  disabled: boolean;
  onChange: (next: WebCheckSequence) => void;
  questionId: string;
}) {
  const gt = useGT();
  const { steps, gone, reload } = sequence;
  const update = (index: number, next: WebCheckStep) =>
    onChange({ ...sequence, steps: steps.map((step, i) => (i === index ? next : step)) });
  const kinds = {
    button: gt`Press a button`,
    link: gt`Follow a link`,
    tick: gt`Tick a box`,
    untick: gt`Untick a box`,
    type: gt`Type in a field`,
    select: gt`Choose an option`,
  };
  return (
    <fieldset className="space-y-2" disabled={disabled}>
      {steps.map((step, i) => (
        // oxlint-disable-next-line react/no-array-index-key -- Each numbered slot is controlled and may repeat the same step.
        <div key={i} className="space-y-1">
          <div className="flex items-center gap-2">
            <span>{i + 1}.</span>
            <select
              className="min-w-0 flex-1 rounded border bg-background p-1"
              aria-label={gt`Step ${{ number: i + 1 }}`}
              value={step.kind}
              onChange={(event) => {
                const kind = event.target.value as WebCheckStep["kind"];
                update(
                  i,
                  kind === "select" || kind === "type"
                    ? { kind, name: step.name, value: "" }
                    : { kind, name: step.name },
                );
              }}
            >
              {Object.entries(kinds).map(([kind, title]) => (
                <option key={kind} value={kind}>
                  {title}
                </option>
              ))}
            </select>
            {steps.length > 1 && (
              <Button
                size="compact"
                variant="ghost"
                type="button"
                onClick={() => onChange({ ...sequence, steps: steps.filter((_, j) => j !== i) })}
              >{gt`Remove`}</Button>
            )}
          </div>
          <Input
            size="sm"
            aria-label={
              step.kind === "button" ? gt`Button label` : gt`Label for step ${{ number: i + 1 }}`
            }
            data-testid={`question-button-${questionId}${i === steps.length - 1 ? "" : "-" + i}`}
            value={step.name}
            maxLength={
              steps.length === 1 && !gone && step.kind === "button" ? 256 : webStepTextLimit
            }
            placeholder={
              step.kind === "button"
                ? gt`Button label, exactly as shown`
                : gt`Label, exactly as shown`
            }
            onChange={(event) => update(i, { ...step, name: event.target.value })}
          />
          {"value" in step && (
            <Input
              size="sm"
              maxLength={webStepTextLimit}
              value={step.value}
              aria-label={step.kind === "type" ? gt`Text to type` : gt`Option label`}
              placeholder={step.kind === "type" ? gt`Text to type` : gt`Option label`}
              onChange={(event) => update(i, { ...step, value: event.target.value })}
            />
          )}
          {step.kind === "type" && (
            <p className="text-muted-foreground">{gt`Typed text is saved with this check. Never enter passwords or secrets.`}</p>
          )}
        </div>
      ))}
      {steps.length < webStepLimit && (
        <Button
          type="button"
          variant="outline"
          size="compact"
          onClick={() =>
            onChange({
              ...sequence,
              steps: [...steps.slice(0, -1), { kind: "tick", name: "" }, steps.at(-1)!],
            })
          }
        >{gt`Add a step first`}</Button>
      )}
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        <label className="flex items-center gap-1">
          <input
            type="radio"
            checked={!gone}
            onChange={() => onChange({ ...sequence, gone: false })}
          />
          {gt`Text is shown`}
        </label>
        <label className="flex items-center gap-1">
          <input
            type="radio"
            checked={gone}
            onChange={() => onChange({ ...sequence, gone: true })}
          />
          {gt`Text is gone`}
        </label>
      </div>
      <label className="flex items-center gap-1">
        <input
          type="checkbox"
          checked={reload}
          onChange={(event) => onChange({ ...sequence, reload: event.target.checked })}
        />
        {gone ? gt`Still gone after reload` : gt`Still shows after reload`}
      </label>
    </fieldset>
  );
}

const savedAction = (answer: string) => {
  const lines = answer.split("\n");
  return lines.length === 2 || (lines.length === 3 && (lines[2] === "" || lines[2] === "reload"));
};

function actionFields(raw: string, removal = false) {
  const draft = webCheckDraft(raw);
  const [legacyText = "", button = "", reload] = raw.split("\n");
  const actionText = draft?.text ?? legacyText;
  const sequence: WebCheckSequence = draft?.sequence ?? {
    steps: [{ kind: "button", name: button }],
    gone: removal && !raw.includes("\n"),
    reload: reload === "reload",
  };
  const actionAnswer = (text: string, next: WebCheckSequence, trim = false) => {
    const steps = next.steps.map((step) => (trim ? { ...step, name: step.name.trim() } : step));
    const first = steps[0]!;
    return steps.length === 1 && first.kind === "button" && !next.gone && !removal
      ? encodeVisibleAnswer({ text, action: { button: first.name, reload: next.reload } })
      : encodeVisibleAnswer({ text, sequence: { ...next, steps } });
  };
  return { actionText, sequence, actionAnswer };
}

function TicketCheck({
  id,
  value,
  web,
  busy,
  onChange,
}: {
  id: string;
  value: string;
  web: boolean;
  busy: boolean;
  onChange: (value: string) => void;
}) {
  const gt = useGT();
  const { actionText, sequence, actionAnswer } = actionFields(value);
  const action = web && value.includes("\n");
  return (
    <>
      {web && (
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            disabled={busy}
            checked={action}
            onChange={() => onChange(action ? actionText : actionAnswer(actionText, sequence))}
          />
          {gt`After a button click`}
        </label>
      )}
      {action && (
        <WebSteps
          sequence={sequence}
          disabled={busy}
          questionId={id}
          onChange={(next) => onChange(actionAnswer(actionText, next))}
        />
      )}
      <label>
        {action ? gt`Exact text` : gt`Text on the start screen`}
        <Input
          disabled={busy}
          maxLength={256}
          value={actionText}
          onChange={(event) =>
            onChange(
              action
                ? actionAnswer(event.currentTarget.value, sequence)
                : event.currentTarget.value,
            )
          }
        />
      </label>
    </>
  );
}

export function DisplayOnlyScope({ testId }: { testId: string }) {
  const gt = useGT();
  return (
    <p data-testid={testId} className="text-2xs text-muted-foreground">
      {gt`Checks only that this text is visible on the start screen. No tap, save or reload is tested.`}
    </p>
  );
}

export function PmQuestionsCard(props: PmQuestionsCardProps) {
  const gt = useGT();
  const { questions, viewerRole, busy = false, onSubmitAnswers, onOverrideAnswer } = props;

  const canReply = (q: IdeationQuestionView) =>
    props.canAnswer !== false &&
    (viewerRole === "owner" ||
      (viewerRole === "engineer" && q.audience === "engineer" && !q.ownerDecides));
  const [localDrafts, setLocalDrafts] = useState<Readonly<Record<string, string>>>({});
  const drafts = props.answerDrafts?.value ?? localDrafts;
  const setDrafts = (
    update: (prev: Readonly<Record<string, string>>) => Readonly<Record<string, string>>,
  ) => (props.answerDrafts ? props.answerDrafts.onChange(update(drafts)) : setLocalDrafts(update));
  const [overrideDrafts, setOverrideDrafts] = useState(() => new Map<string, string>());
  const [shapeChoice, setShapeChoice] = useState<"display" | "action" | "look" | null>(null);
  // Exact words and a sentence for a person mean different things, so neither is carried into the other.
  const [setAside, setSetAside] = useState("");

  const setOverrideDraft = (key: string, text: string | null) => {
    setOverrideDrafts((prev) => {
      const next = new Map(prev);
      if (text === null) next.delete(key);
      else next.set(key, text);
      return next;
    });
  };

  const openQuestions = questions.filter((q) => q.status === "open");
  const editable = openQuestions.filter(canReply);
  const answeredQuestions = questions.filter((q) => q.status !== "open");
  const singlePrompt = props.guided && questions.length === 1 && editable.length === 1;
  const oneStep = singlePrompt && props.guidedAnswer ? props.guidedCriterion : undefined;
  const guidedQuestion = singlePrompt && props.guidedAnswer ? editable[0] : undefined;
  const manual = guidedQuestion?.text === projectCriterionQuestion;
  const guidedPlatform =
    guidedQuestion && /^visible-(web|ios|android)-[0-9]+$/.exec(guidedQuestion.questionId)?.[1];
  const namesAction = briefNamesAction(guidedQuestion?.whyItMatters ?? "");
  const raw = props.guidedAnswer?.value ?? "";

  const removal =
    guidedPlatform === "web" && briefSuggestsRemoval(guidedQuestion?.whyItMatters ?? "");
  const looks = guidedPlatform === "web" && !manual;
  const suggested =
    looks && !namesAction && !removal
      ? briefSuggestsLook(guidedQuestion?.whyItMatters ?? "")
      : null;
  const look = lookDraft(raw);
  // Unsure means every shape is offered; a mobile action brief waits for the PM's explicit choice.
  const shape =
    manual || !guidedPlatform
      ? "display"
      : guidedPlatform === "web"
        ? (shapeChoice ??
          (look !== null || (suggested && !raw)
            ? "look"
            : webCheckDraft(raw) || savedAction(raw) || namesAction || removal
              ? "action"
              : "display"))
        : (shapeChoice ?? (namesAction ? null : "display"));
  const { actionText, sequence, actionAnswer } = actionFields(raw, removal);
  const writeAction = (text: string, next = sequence) =>
    props.guidedAnswer?.onChange(actionAnswer(text.replace(/[\r\n]+/g, " "), next));
  const writeLook = (text: string) =>
    props.guidedAnswer?.onChange(
      text ? encodeVisibleAnswer({ text: text.replace(/[\r\n]+/g, " "), look: true }) : "",
    );
  const chooseShape = (next: "display" | "action" | "look") => {
    setShapeChoice(next);
    if (next === shape) return;
    if (next === "look" || shape === "look") {
      setSetAside(raw);
      const words = actionFields(setAside, removal);
      return props.guidedAnswer?.onChange(
        next === "look"
          ? setAside
          : next === "action"
            ? words.actionAnswer(words.actionText, words.sequence)
            : words.actionText,
      );
    }
    if (next === "display") props.guidedAnswer?.onChange(shape === "action" ? actionText : raw);
    else writeAction(raw);
  };

  const recommendedOf = (q: IdeationQuestionView): string => (q.recommended ?? "").trim();

  const effectiveAnswer = (q: IdeationQuestionView): string => {
    if (shape === "action" && q === guidedQuestion) return actionText;
    if (shape === "look" && q === guidedQuestion) return look ?? "";
    if (singlePrompt && props.guidedAnswer) return props.guidedAnswer.value;
    if (Object.hasOwn(drafts, q.questionId)) return drafts[q.questionId] ?? "";
    return props.requireExplicitAnswers ? "" : recommendedOf(q);
  };

  const differsFromRecommendation = (q: IdeationQuestionView): boolean => {
    const rec = recommendedOf(q);
    return rec.length > 0 && effectiveAnswer(q).trim() !== rec;
  };

  const setAnswer = (questionId: string, value: string) => {
    if (shape === "action" && questionId === guidedQuestion?.questionId) return writeAction(value);
    if (shape === "look" && questionId === guidedQuestion?.questionId) return writeLook(value);
    if (singlePrompt && props.guidedAnswer) return props.guidedAnswer.onChange(value);
    setDrafts((prev) => ({ ...prev, [questionId]: value }));
  };

  const restoreAllRecommendations = () => {
    if (singlePrompt && props.guidedAnswer && editable[0])
      return props.guidedAnswer.onChange(recommendedOf(editable[0]));
    setDrafts((prev) => {
      const next = { ...prev };
      for (const q of editable) {
        if (!effectiveAnswer(q).trim() && recommendedOf(q)) next[q.questionId] = recommendedOf(q);
      }
      return next;
    });
  };

  const filledEntries = editable
    .filter((q) => effectiveAnswer(q).trim().length > 0)
    .map((q) => {
      const answer =
        shape === "action" && q === guidedQuestion
          ? actionAnswer(actionText.trim(), sequence, true)
          : shape === "look" && q === guidedQuestion
            ? encodeVisibleAnswer({ text: (look ?? "").trim(), look: true })
            : effectiveAnswer(q).trim();
      return {
        questionId: q.questionId,
        answerText: props.guided ? withoutOuterQuotes(answer) : answer,
      };
    });

  const recommendedCount = editable.filter((q) => {
    const rec = recommendedOf(q);
    return rec.length > 0 && effectiveAnswer(q).trim() === rec;
  }).length;
  const ownCount = filledEntries.length - recommendedCount;
  const anyDiffers = editable.some((q) => !effectiveAnswer(q).trim() && recommendedOf(q));
  const incompleteSteps =
    shape === "action" &&
    filledEntries.length > 0 &&
    sequence.steps.some((step) => !step.name.trim() || ("value" in step && !step.value.trim()));
  const invalid =
    props.guided &&
    !incompleteSteps &&
    filledEntries.some(({ answerText }) => decodeVisibleAnswer(answerText) === null);
  const [extra, setExtra] = useState<Array<{ id: string; text: string; dependsOn: string[] }>>([]);
  const multiple = !!oneStep && extra.length > 0;
  const [customCheck, setCustomCheck] = useState<string>();
  const [confirmed, setConfirmed] = useState<string>();
  const added = extra.map((t) => ({ ...t, text: withoutOuterQuotes(t.text) }));
  const answers = [filledEntries[0]?.answerText ?? "", ...added.map((t) => t.text)];
  const decoded = multiple ? answers.map(decodeVisibleAnswer) : [];
  const incompleteTicket = decoded.indexOf(null);
  const checks = decoded.filter((c) => c !== null);
  const { required, suggestion } = featureCheckPlan(checks);
  const typedWhole = customCheck ?? suggestion;
  const whole = withoutOuterQuotes(typedWhole);
  const needsConfirmation = required || whole.length > 0;
  const combined = decodeVisibleAnswer(whole);
  const duplicate =
    combined &&
    checks.some(
      (c) =>
        visibleCriterion(c).expectedObservations[0] ===
        visibleCriterion(combined).expectedObservations[0],
    );
  const confirmation = multiple ? JSON.stringify([answers[0], extra, whole]) : undefined;
  const blocked =
    (multiple && needsConfirmation && (!combined || duplicate || confirmed !== confirmation)) ||
    invalid ||
    incompleteSteps ||
    shape === null ||
    incompleteTicket !== -1;
  const check = filledEntries[0] && !blocked && decodeVisibleAnswer(filledEntries[0].answerText);
  // Exactly what the build will be checked against: the server freezes this text or nothing.
  const criterion =
    oneStep && check
      ? manual
        ? `${oneStep.title} · ${check.text}`
        : `${oneStep.title} · ${oneStep.platform} · ${visibleCriterion(check).expectedObservations[0]}`
      : null;

  const canOverrideQuestion = (q: IdeationQuestionView): boolean => {
    if (props.canAnswer === false || q.status !== "answered" || onOverrideAnswer === undefined)
      return false;
    if (q.answeredByMode === null) return false;
    const ownerOnly =
      q.ownerDecides ||
      q.audience === "product" ||
      q.answeredByMode === "yeet" ||
      q.answeredByMode === "routine" ||
      q.answeredByMode === "wait" ||
      q.answeredByMode === "carry";
    if (ownerOnly) {
      return viewerRole === "owner";
    }
    return viewerRole === "owner" || viewerRole === "engineer";
  };

  const handleSend = () => {
    if (blocked || filledEntries.length === 0 || busy) return;
    if (multiple && check) {
      void onSubmitAnswers(
        filledEntries,
        [
          { id: "1", title: oneStep.title, text: encodeVisibleAnswer(check), dependsOn: [] },
          ...added.map((t) => ({
            id: t.id,
            title: decodeVisibleAnswer(t.text)!.text,
            text: encodeVisibleAnswer(decodeVisibleAnswer(t.text)!),
            dependsOn: t.dependsOn,
          })),
        ],
        whole || undefined,
      );
    } else void onSubmitAnswers(filledEntries);
  };

  const handleOverrideSubmit = (questionId: string, overrideText: string) => {
    const trimmed = overrideText.trim();
    if (trimmed.length === 0 || busy || onOverrideAnswer === undefined) return;
    void onOverrideAnswer(questionId, trimmed);
  };

  return (
    <section
      aria-label={gt`Ideation questions`}
      data-testid="pm-questions-card"
      className="space-y-3 rounded-lg border border-border bg-background p-3 text-xs"
    >
      {!singlePrompt && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold text-foreground">{gt`Questions`}</h3>
          <span role="status" className="text-2xs text-muted-foreground">
            {gt`${{ open: openQuestions.length }} open · ${{ answered: answeredQuestions.length }} answered`}
          </span>
        </div>
      )}

      {questions.length === 0 ? (
        <p className="text-muted-foreground">{gt`No questions in this round.`}</p>
      ) : (
        <ol className="space-y-3">
          {[...openQuestions, ...answeredQuestions].map((q) => {
            const platform =
              props.guided && /^visible-(web|ios|android)-[0-9]+$/.exec(q.questionId)?.[1];
            const prompt =
              q.text === projectCriterionQuestion
                ? gt`What result should a person look for in this build?`
                : shape === "action" && q === guidedQuestion
                  ? gt`What text should we look for after the last step?`
                  : shape === "look" && q === guidedQuestion
                    ? gt`What should a person see when this is done?`
                    : platform &&
                        [
                          `Which exact words should appear on the ${platform} start screen?`,
                          // Stored by servers from before quotes were accepted.
                          `What exact text should appear on the ${platform} start screen? Enter the visible text without quotation marks.`,
                        ].includes(q.text)
                      ? gt`Which exact words should appear on the ${{ platform: platform === "ios" ? "iOS" : platform === "android" ? "Android" : "web" }} start screen?`
                      : q.text;
            const rec = recommendedOf(q);
            const isOpen = q.status === "open";
            const answer = isOpen ? effectiveAnswer(q) : (q.answerText ?? "");
            const isOverridable = !isOpen && canOverrideQuestion(q);
            const overrideKey = JSON.stringify([q.questionId, q.answerSeq]);
            const overrideText = overrideDrafts.get(overrideKey);

            return (
              <li
                key={q.questionId}
                data-testid={`question-item-${q.questionId}`}
                className="space-y-2 wrap-anywhere rounded-md border border-border/80 bg-muted/20 p-2.5"
              >
                {!singlePrompt && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold">
                      {isOpen ? gt`Needs an answer` : gt`Answered`}
                    </span>
                    <span
                      data-testid={`question-audience-${q.questionId}`}
                      className={`rounded px-1.5 py-0.5 text-3xs font-medium ${
                        q.audience === "product"
                          ? "bg-info/15 text-info-foreground"
                          : "bg-muted text-muted-foreground"
                      }`}
                    >
                      {q.audience === "product" ? gt`Product` : gt`Engineer`}
                    </span>
                    {q.isSetup && (
                      <span className="rounded bg-warning-surface px-1.5 py-0.5 text-3xs font-medium text-warning-foreground">
                        {gt`Setup`}
                      </span>
                    )}
                    {q.status === "overridden" && (
                      <span className="rounded bg-success/15 px-1.5 py-0.5 text-3xs font-medium text-success-foreground">
                        {gt`Overridden by human`}
                      </span>
                    )}
                  </div>
                )}

                <p className="font-medium text-foreground">{prompt}</p>

                {criterion ? (
                  <p
                    data-testid="guided-criterion"
                    className="text-2xs font-medium text-foreground"
                  >
                    {criterion}
                  </p>
                ) : (
                  q.whyItMatters && (
                    <p className="text-2xs text-muted-foreground">{q.whyItMatters}</p>
                  )
                )}

                {!manual && q === guidedQuestion && (guidedPlatform === "web" || namesAction) && (
                  <div
                    role="radiogroup"
                    aria-label={gt`What Factory checks`}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1"
                  >
                    <label className="flex items-center gap-1">
                      <input
                        type="radio"
                        disabled={busy}
                        checked={shape === "display"}
                        onChange={() => chooseShape("display")}
                      />
                      {gt`Text on the start screen`}
                    </label>
                    <label className="flex items-center gap-1">
                      <input
                        type="radio"
                        disabled={busy || guidedPlatform !== "web"}
                        checked={shape === "action"}
                        onChange={() => chooseShape("action")}
                      />
                      {gt`After a button click`}
                    </label>
                    {looks && (
                      <label className="flex items-center gap-1">
                        <input
                          type="radio"
                          disabled={busy || multiple}
                          checked={shape === "look"}
                          onChange={() => chooseShape("look")}
                        />
                        {gt`I’ll look at it myself`}
                      </label>
                    )}
                    {shape === "look" && (
                      <p className="basis-full text-muted-foreground">
                        {shapeChoice === null && suggested && (
                          <>
                            {suggested === "phone"
                              ? gt`Suggested because this is about how it looks on a phone.`
                              : gt`Suggested because this is about how it looks.`}{" "}
                          </>
                        )}
                        {gt`Factory only checks that the page opens without errors. Somebody who can approve has to open the build and tick your sentence first.`}
                      </p>
                    )}
                    {guidedPlatform !== "web" && (
                      <p className="basis-full text-muted-foreground">
                        {gt`Factory can check a button action only on web. Use the full spec, or describe a visible text change.`}
                      </p>
                    )}
                  </div>
                )}

                {/* The guided prompt already starts from the brief's quoted text. */}
                {rec.length > 0 && !(singlePrompt && props.guidedAnswer) && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      data-testid={`question-recommended-${q.questionId}`}
                      className="rounded border border-primary/30 bg-primary/10 px-2 py-0.5 text-2xs text-foreground"
                    >
                      {gt`Recommended:`} <strong>{rec}</strong>
                    </span>
                    {isOpen && canReply(q) && differsFromRecommendation(q) && (
                      <button
                        type="button"
                        data-testid={`use-rec-${q.questionId}`}
                        disabled={busy}
                        onClick={() => setAnswer(q.questionId, rec)}
                        className="rounded border border-border bg-background px-2 py-0.5 text-2xs font-medium hover:bg-muted"
                      >
                        {gt`Use recommendation`}
                      </button>
                    )}
                  </div>
                )}

                {isOpen && canReply(q) && q.options && q.options.length > 0 && (
                  <div className="flex flex-wrap gap-1.5" role="group" aria-label={gt`Options`}>
                    {q.options.map((option) => {
                      const active = answer.trim() === option;
                      return (
                        <button
                          key={option}
                          type="button"
                          aria-pressed={active}
                          disabled={busy}
                          onClick={() => setAnswer(q.questionId, active ? "" : option)}
                          className={`rounded border px-2 py-0.5 text-2xs ${
                            active
                              ? "border-primary bg-primary text-primary-foreground"
                              : "border-border bg-background text-foreground hover:bg-muted"
                          }`}
                        >
                          {option}
                        </button>
                      );
                    })}
                  </div>
                )}

                {isOpen ? (
                  !canReply(q) ? (
                    <p className="text-muted-foreground">
                      {q.audience === "engineer" && !q.ownerDecides
                        ? gt`Waiting for an engineer or the request author.`
                        : gt`Waiting for the request author.`}
                    </p>
                  ) : (
                    <>
                      {shape === "action" && q === guidedQuestion && (
                        <WebSteps
                          sequence={sequence}
                          questionId={q.questionId}
                          disabled={!!busy}
                          onChange={(next) => writeAction(actionText, next)}
                        />
                      )}
                      <Textarea
                        size="sm"
                        autoFocus={props.focusAnswer && singlePrompt}
                        aria-invalid={Boolean(invalid)}
                        rows={2}
                        aria-label={prompt}
                        data-testid={`question-input-${q.questionId}`}
                        value={answer}
                        disabled={busy}
                        placeholder={
                          shape === "action"
                            ? gt`Exact text`
                            : shape === "look"
                              ? gt`For example: The order button is green`
                              : gt`Write your answer…`
                        }
                        maxLength={shape === "look" ? lookTextLimit : undefined}
                        onChange={(event) => setAnswer(q.questionId, event.target.value)}
                      />
                      {props.guided && !criterion && (
                        <p
                          role={invalid ? "alert" : undefined}
                          className={invalid ? "text-destructive" : "text-muted-foreground"}
                        >
                          {shape === "look"
                            ? gt`One sentence, up to 256 characters.`
                            : gt`One line, up to 256 characters. Quotes around it are fine. Double quotes or backslashes inside it are not.`}
                        </p>
                      )}
                    </>
                  )
                ) : (
                  <div className="space-y-1.5 rounded border border-border/60 bg-background/80 p-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span
                        data-testid={`question-provenance-${q.questionId}`}
                        className="text-2xs font-medium text-muted-foreground"
                      >
                        {q.answeredByMode !== null
                          ? MODE_PROVENANCE_LABELS[q.answeredByMode]
                          : gt`Answered by ${{ who: q.answeredBy ?? "human" }}`}
                      </span>
                      {isOverridable && overrideText === undefined && (
                        <button
                          type="button"
                          data-testid={`open-override-${q.questionId}`}
                          disabled={busy}
                          onClick={() => setOverrideDraft(overrideKey, "")}
                          className="rounded border border-border bg-background px-2 py-0.5 text-2xs font-medium hover:bg-muted"
                        >
                          {gt`Override answer`}
                        </button>
                      )}
                    </div>
                    <p data-testid={`question-answer-${q.questionId}`} className="text-foreground">
                      {platform && q.answerText ? visibleAnswerText(q.answerText) : q.answerText}
                    </p>

                    {!isOverridable &&
                      q.answeredByMode !== null &&
                      q.audience === "product" &&
                      viewerRole !== "owner" && (
                        <p className="text-3xs text-muted-foreground">
                          {gt`Only the owning PM can override YEET/product answers.`}
                        </p>
                      )}

                    {isOverridable && overrideText !== undefined && (
                      <div
                        data-testid={`override-form-${q.questionId}`}
                        className="mt-1.5 space-y-1.5 border-t border-border pt-1.5"
                      >
                        <input
                          type="text"
                          aria-label={gt`Override answer for ${{ id: q.questionId }}`}
                          data-testid={`override-input-${q.questionId}`}
                          value={overrideText}
                          disabled={busy}
                          placeholder={gt`New answer (overrides Factory)…`}
                          onChange={(event) => setOverrideDraft(overrideKey, event.target.value)}
                          className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
                        />
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            data-testid={`override-submit-${q.questionId}`}
                            disabled={busy || overrideText.trim().length === 0}
                            onClick={() => handleOverrideSubmit(q.questionId, overrideText)}
                            className="rounded bg-primary px-2.5 py-1 text-2xs font-medium text-primary-foreground disabled:opacity-50"
                          >
                            {gt`Save override`}
                          </button>
                          <button
                            type="button"
                            onClick={() => setOverrideDraft(overrideKey, null)}
                            className="rounded border border-border px-2 py-1 text-2xs hover:bg-muted"
                          >
                            {gt`Cancel`}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}

      {editable.length > 0 && (
        <div className="space-y-2 border-t border-border pt-2">
          {!manual && oneStep && (
            <div className="space-y-2">
              {multiple && (
                <p>{gt`Ticket 1 is your first answer. Each new ticket adds another change to the same feature.`}</p>
              )}
              {extra.map((ticket, i) => (
                <fieldset key={ticket.id} className="space-y-1 rounded-md border p-2">
                  <legend>
                    {gt`Ticket`} {i + 2}
                  </legend>
                  <TicketCheck
                    id={ticket.id}
                    value={ticket.text}
                    busy={busy}
                    web={guidedPlatform === "web"}
                    onChange={(text) =>
                      setExtra(extra.map((t, j) => (j === i ? { ...t, text } : t)))
                    }
                  />
                  <div className="flex flex-wrap gap-2">
                    {gt`Build this ticket after`}
                    {Array.from({ length: i + 1 }, (_, j) => String(j + 1)).map((id) => (
                      <label key={id} className="flex items-center gap-1">
                        <input
                          type="checkbox"
                          disabled={busy}
                          checked={ticket.dependsOn.includes(id)}
                          onChange={(event) => {
                            const dependsOn = event.currentTarget.checked
                              ? [...ticket.dependsOn, id]
                              : ticket.dependsOn.filter((p) => p !== id);
                            setExtra(extra.map((t, k) => (k === i ? { ...t, dependsOn } : t)));
                          }}
                        />
                        {gt`Ticket`} {id}
                      </label>
                    ))}
                  </div>
                </fieldset>
              ))}
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  disabled={busy || extra.length >= 31 || shape === "look"}
                  onClick={() =>
                    setExtra([...extra, { id: String(extra.length + 2), text: "", dependsOn: [] }])
                  }
                >
                  {gt`Add ticket`}
                </Button>
                {multiple && (
                  <Button
                    type="button"
                    size="compact"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setExtra(extra.slice(0, -1))}
                  >
                    {gt`Remove ticket ${{ number: extra.length + 1 }}`}
                  </Button>
                )}
              </div>
              {(shape === "look" || (multiple && looks)) && (
                <p className="text-muted-foreground">{gt`A change you look at yourself has to be its own request for now.`}</p>
              )}
              {multiple && (
                <fieldset className="space-y-2 rounded-md border p-2" disabled={busy}>
                  <legend>{gt`Whole feature`}</legend>
                  <p>
                    {required
                      ? gt`Check how the steps work together on the combined build.`
                      : gt`An extra check is optional because the combined build runs every ticket’s check again.`}
                  </p>
                  <p className="text-muted-foreground">{gt`Use only text and buttons the tickets above add or the app already has.`}</p>
                  <TicketCheck
                    id="whole-feature"
                    value={typedWhole}
                    web={guidedPlatform === "web"}
                    busy={busy}
                    onChange={setCustomCheck}
                  />
                  {duplicate && (
                    <p role="alert">{gt`Choose a different check from the individual tickets.`}</p>
                  )}
                  {needsConfirmation && (
                    <label className="flex items-center gap-1">
                      <input
                        type="checkbox"
                        disabled={!combined || !!duplicate || checks.length !== answers.length}
                        checked={confirmed === confirmation}
                        onChange={(event) =>
                          setConfirmed(event.currentTarget.checked ? confirmation : undefined)
                        }
                      />
                      {gt`Use this check for the whole feature`}
                    </label>
                  )}
                </fieldset>
              )}
            </div>
          )}
          {incompleteTicket !== -1 && (
            <p role="status">{gt`Finish the check for ticket ${{ number: incompleteTicket + 1 }}.`}</p>
          )}
          {!oneStep && (
            <p data-testid="questions-summary" className="text-2xs text-muted-foreground">
              {props.guided
                ? gt`Review the wording before approving the draft.`
                : filledEntries.length === 0
                  ? gt`Send what you know now. Unanswered questions stay open.`
                  : recommendedCount === openQuestions.length
                    ? gt`All answers are Factory's recommendations.`
                    : ownCount === openQuestions.length
                      ? gt`All answers are yours.`
                      : gt`${{ rec: recommendedCount }} recommended · ${{ own: ownCount }} yours`}
            </p>
          )}
          {oneStep && !multiple && props.acceptQueues && props.cost}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="compact"
              type="button"
              data-testid="submit-answers-btn"
              disabled={busy || blocked || filledEntries.length === 0}
              onClick={handleSend}
            >
              {multiple
                ? gt`Review`
                : oneStep
                  ? props.acceptQueues
                    ? gt`Accept and queue`
                    : gt`Accept and freeze`
                  : props.guided
                    ? gt`Review wording`
                    : gt`Send answers (${{ count: filledEntries.length }})`}
            </Button>
            {anyDiffers && (
              <Button
                size="compact"
                type="button"
                variant="outline"
                data-testid="use-all-recommendations-btn"
                disabled={busy}
                onClick={restoreAllRecommendations}
              >
                {gt`Fill blanks with recommendations`}
              </Button>
            )}
          </div>
          {!manual && !multiple && criterion && shape === "display" && (
            <DisplayOnlyScope testId="guided-criterion-scope" />
          )}
        </div>
      )}
    </section>
  );
}
