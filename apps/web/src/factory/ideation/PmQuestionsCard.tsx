import {
  type FactoryIdeationAcceptVersionInput,
  briefNamesAction,
  decodeVisibleAnswer,
  encodeVisibleAnswer,
  visibleCriterion,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { Textarea } from "../../components/ui/textarea";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { MODE_PROVENANCE_LABELS, type IdeationQuestionView } from "./ideationTypes";

export interface PmQuestionsCardProps {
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
  const check = decodeVisibleAnswer(answer);
  return check?.action ? (visibleCriterion(check).expectedObservations[0] ?? answer) : answer;
}

const savedAction = (answer: string) => {
  const lines = answer.split("\n");
  return lines.length === 3 && (lines[2] === "" || lines[2] === "reload");
};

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
  const [shapeChoice, setShapeChoice] = useState<"display" | "action" | null>(null);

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
  const guidedPlatform =
    guidedQuestion && /^visible-(web|ios|android)-[0-9]+$/.exec(guidedQuestion.questionId)?.[1];
  const namesAction = briefNamesAction(guidedQuestion?.whyItMatters ?? "");
  const raw = props.guidedAnswer?.value ?? "";
  // Unsure means both shapes are offered; a mobile action brief waits for the PM's explicit choice.
  const shape = !guidedPlatform
    ? "display"
    : guidedPlatform === "web"
      ? (shapeChoice ?? (savedAction(raw) || namesAction ? "action" : "display"))
      : (shapeChoice ?? (namesAction ? null : "display"));
  const [actionText = "", actionButton = "", actionReload] =
    shape === "action" ? raw.split("\n") : [];
  const writeAction = (next: { text?: string; button?: string; reload?: boolean }) =>
    props.guidedAnswer?.onChange(
      [
        (next.text ?? actionText).replace(/[\r\n]+/g, " "),
        (next.button ?? actionButton).replace(/[\r\n]+/g, " "),
        (next.reload ?? actionReload === "reload") ? "reload" : "",
      ].join("\n"),
    );
  const chooseShape = (next: "display" | "action") => {
    setShapeChoice(next);
    if (next === shape) return;
    if (next === "display") props.guidedAnswer?.onChange(shape === "action" ? actionText : raw);
    else props.guidedAnswer?.onChange([raw.replace(/[\r\n]+/g, " "), "", ""].join("\n"));
  };

  const recommendedOf = (q: IdeationQuestionView): string => (q.recommended ?? "").trim();

  const effectiveAnswer = (q: IdeationQuestionView): string => {
    if (shape === "action" && q === guidedQuestion) return actionText;
    if (singlePrompt && props.guidedAnswer) return props.guidedAnswer.value;
    if (Object.hasOwn(drafts, q.questionId)) return drafts[q.questionId] ?? "";
    return props.requireExplicitAnswers ? "" : recommendedOf(q);
  };

  const differsFromRecommendation = (q: IdeationQuestionView): boolean => {
    const rec = recommendedOf(q);
    return rec.length > 0 && effectiveAnswer(q).trim() !== rec;
  };

  const setAnswer = (questionId: string, value: string) => {
    if (shape === "action" && questionId === guidedQuestion?.questionId)
      return writeAction({ text: value });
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
    .map((q) => ({
      questionId: q.questionId,
      answerText:
        shape === "action" && q === guidedQuestion
          ? encodeVisibleAnswer({
              text: actionText.trim(),
              action: { button: actionButton.trim(), reload: actionReload === "reload" },
            })
          : effectiveAnswer(q).trim(),
    }));

  const recommendedCount = editable.filter((q) => {
    const rec = recommendedOf(q);
    return rec.length > 0 && effectiveAnswer(q).trim() === rec;
  }).length;
  const ownCount = filledEntries.length - recommendedCount;
  const anyDiffers = editable.some((q) => !effectiveAnswer(q).trim() && recommendedOf(q));
  const needsButton = shape === "action" && filledEntries.length > 0 && !actionButton.trim();
  const invalid =
    props.guided &&
    !needsButton &&
    filledEntries.some(({ answerText }) => decodeVisibleAnswer(answerText) === null);
  const [extra, setExtra] = useState<Array<{ id: string; text: string; dependsOn: string[] }>>([]);
  const multiple = !!oneStep && shape === "display" && extra.length > 0;
  const blocked =
    invalid ||
    needsButton ||
    shape === null ||
    (multiple && extra.some((t) => !t.text.trim() || !decodeVisibleAnswer(t.text.trim())));
  const check = filledEntries[0] && !blocked && decodeVisibleAnswer(filledEntries[0].answerText);
  // Exactly what the build will be checked against: the server freezes this text or nothing.
  const criterion =
    oneStep && check
      ? `${oneStep.title} · ${oneStep.platform} · ${visibleCriterion(check).expectedObservations[0]}`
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
      void onSubmitAnswers(filledEntries, [
        { id: "1", title: oneStep.title, text: check.text, dependsOn: [] },
        ...extra.map((t) => ({
          id: t.id,
          title: t.text.trim(),
          text: t.text.trim(),
          dependsOn: t.dependsOn,
        })),
      ]);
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
              shape === "action" && q === guidedQuestion
                ? gt`What text should the page show after the button is clicked? Enter it without quotation marks.`
                : platform &&
                    q.text ===
                      `What exact text should appear on the ${platform} start screen? Enter the visible text without quotation marks.`
                  ? gt`What exact text should appear on the ${{ platform: platform === "ios" ? "iOS" : platform === "android" ? "Android" : "web" }} start screen? Enter the visible text without quotation marks.`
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

                {q === guidedQuestion && (guidedPlatform === "web" || namesAction) && (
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
                      <Textarea
                        size="sm"
                        autoFocus={props.focusAnswer && singlePrompt}
                        aria-invalid={Boolean(invalid)}
                        rows={2}
                        aria-label={prompt}
                        data-testid={`question-input-${q.questionId}`}
                        value={answer}
                        disabled={busy}
                        placeholder={gt`Write your answer…`}
                        onChange={(event) => setAnswer(q.questionId, event.target.value)}
                      />
                      {shape === "action" && q === guidedQuestion && (
                        <>
                          <Input
                            size="sm"
                            aria-label={gt`Button label`}
                            data-testid={`question-button-${q.questionId}`}
                            value={actionButton}
                            disabled={busy}
                            placeholder={gt`Button label, exactly as shown`}
                            onChange={(event) => writeAction({ button: event.target.value })}
                          />
                          <label className="flex items-center gap-1">
                            <input
                              type="checkbox"
                              disabled={busy}
                              checked={actionReload === "reload"}
                              onChange={(event) => writeAction({ reload: event.target.checked })}
                            />
                            {gt`Still shows after reload`}
                          </label>
                        </>
                      )}
                      {props.guided && !criterion && (
                        <p
                          role={invalid ? "alert" : undefined}
                          className={invalid ? "text-destructive" : "text-muted-foreground"}
                        >{gt`Use one line, up to 256 characters, without double quotes or backslashes.`}</p>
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
          {oneStep && shape === "display" && (
            <div className="space-y-2">
              {extra.map((ticket, i) => (
                <fieldset key={ticket.id} className="space-y-1 rounded-md border p-2">
                  <legend>
                    {gt`Ticket`} {i + 2}
                  </legend>
                  <label>
                    {gt`Text on the start screen`}
                    <Input
                      disabled={busy}
                      maxLength={256}
                      value={ticket.text}
                      onChange={(event) => {
                        const text = event.currentTarget.value;
                        setExtra(extra.map((t, j) => (j === i ? { ...t, text } : t)));
                      }}
                    />
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {gt`Waiting on`}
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
                  disabled={busy || extra.length >= 31}
                  onClick={() =>
                    setExtra([...extra, { id: String(extra.length + 2), text: "", dependsOn: [] }])
                  }
                >
                  {gt`Add`} · {gt`Ticket`}
                </Button>
                {multiple && (
                  <Button
                    type="button"
                    size="compact"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setExtra(extra.slice(0, -1))}
                  >
                    {gt`Remove`} · {gt`Ticket`} {extra.length + 1}
                  </Button>
                )}
              </div>
            </div>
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
          {criterion && shape !== "action" && <DisplayOnlyScope testId="guided-criterion-scope" />}
        </div>
      )}
    </section>
  );
}
