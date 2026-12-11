import { useGT } from "gt-react";
import { useState } from "react";

import { MODE_PROVENANCE_LABELS, type IdeationQuestionView } from "./ideationTypes";

export interface PmQuestionsCardProps {
  readonly questions: ReadonlyArray<IdeationQuestionView>;
  readonly viewerRole: "owner" | "pm" | "engineer";
  readonly busy?: boolean;
  readonly onSubmitAnswers: (
    answers: ReadonlyArray<{ readonly questionId: string; readonly answerText: string }>,
  ) => void | Promise<void>;
  readonly onOverrideAnswer?: (questionId: string, answerText: string) => void | Promise<void>;
}

/**
 * Port of `damage-control/web/src/cards/QuestionsBody.tsx`: renders product vs engineer questions
 * with Factory's recommended answer chip, one-click accept recommendation or free-text reply,
 * and inline human override for YOLO/YEET-answered questions.
 */
export function PmQuestionsCard(props: PmQuestionsCardProps) {
  const gt = useGT();
  const { questions, viewerRole, busy = false, onSubmitAnswers, onOverrideAnswer } = props;

  // Draft map for open questions: undefined means use Factory's recommended answer when present.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [overrideOpenId, setOverrideOpenId] = useState<string | null>(null);
  const [overrideText, setOverrideText] = useState<string>("");

  const openQuestions = questions.filter((q) => q.status === "open");
  const answeredQuestions = questions.filter((q) => q.status !== "open");

  const recommendedOf = (q: IdeationQuestionView): string => (q.recommended ?? "").trim();

  const effectiveAnswer = (q: IdeationQuestionView): string => {
    if (q.questionId in drafts) return drafts[q.questionId] ?? "";
    return recommendedOf(q);
  };

  const differsFromRecommendation = (q: IdeationQuestionView): boolean => {
    const rec = recommendedOf(q);
    return rec.length > 0 && effectiveAnswer(q).trim() !== rec;
  };

  const setAnswer = (questionId: string, value: string) => {
    setDrafts((prev) => ({ ...prev, [questionId]: value }));
  };

  const restoreRecommendation = (q: IdeationQuestionView) => {
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[q.questionId];
      return next;
    });
  };

  const restoreAllRecommendations = () => {
    setDrafts((prev) => {
      const next = { ...prev };
      for (const q of openQuestions) {
        if (recommendedOf(q).length > 0) {
          delete next[q.questionId];
        }
      }
      return next;
    });
  };

  const filledEntries = openQuestions
    .map((q) => ({ questionId: q.questionId, answerText: effectiveAnswer(q).trim() }))
    .filter((entry) => entry.answerText.length > 0);

  const recommendedCount = openQuestions.filter((q) => {
    const rec = recommendedOf(q);
    return rec.length > 0 && effectiveAnswer(q).trim() === rec;
  }).length;
  const ownCount = filledEntries.length - recommendedCount;
  const anyDiffers = openQuestions.some(differsFromRecommendation);

  const canOverrideQuestion = (q: IdeationQuestionView): boolean => {
    if (onOverrideAnswer === undefined) return false;
    if (q.answeredByMode === null) return false;
    const isYeetFamily =
      q.audience === "product" ||
      q.answeredByMode === "yeet" ||
      q.answeredByMode === "routine" ||
      q.answeredByMode === "wait" ||
      q.answeredByMode === "carry";
    if (isYeetFamily) {
      return viewerRole === "owner";
    }
    return viewerRole === "owner" || viewerRole === "pm" || viewerRole === "engineer";
  };

  const handleSend = () => {
    if (filledEntries.length === 0 || busy) return;
    void onSubmitAnswers(filledEntries);
  };

  const handleOverrideSubmit = (questionId: string) => {
    const trimmed = overrideText.trim();
    if (trimmed.length === 0 || busy || onOverrideAnswer === undefined) return;
    void onOverrideAnswer(questionId, trimmed);
    setOverrideOpenId(null);
    setOverrideText("");
  };

  return (
    <section
      aria-label={gt`Ideation questions`}
      data-testid="pm-questions-card"
      className="space-y-3 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold text-foreground">{gt`Questions`}</h3>
        <span className="text-2xs text-muted-foreground">
          {gt`${{ open: openQuestions.length }} open · ${{ answered: answeredQuestions.length }} answered`}
        </span>
      </div>

      {questions.length === 0 ? (
        <p className="text-muted-foreground">{gt`No questions in this round.`}</p>
      ) : (
        <ol className="space-y-3">
          {questions.map((q) => {
            const rec = recommendedOf(q);
            const isOpen = q.status === "open";
            const answer = isOpen ? effectiveAnswer(q) : (q.answerText ?? "");
            const isOverridable = !isOpen && canOverrideQuestion(q);

            return (
              <li
                key={q.questionId}
                data-testid={`question-item-${q.questionId}`}
                className="space-y-2 rounded-md border border-border/80 bg-muted/20 p-2.5"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs font-semibold text-foreground">
                    {q.questionId}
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

                <p className="font-medium text-foreground">{q.text}</p>

                {q.whyItMatters && (
                  <p className="text-2xs text-muted-foreground">{q.whyItMatters}</p>
                )}

                {rec.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      data-testid={`question-recommended-${q.questionId}`}
                      className="rounded border border-primary/30 bg-primary/10 px-2 py-0.5 text-2xs text-foreground"
                    >
                      {gt`Recommended:`} <strong>{rec}</strong>
                    </span>
                    {isOpen && differsFromRecommendation(q) && (
                      <button
                        type="button"
                        data-testid={`use-rec-${q.questionId}`}
                        disabled={busy}
                        onClick={() => restoreRecommendation(q)}
                        className="rounded border border-border bg-background px-2 py-0.5 text-2xs font-medium hover:bg-muted"
                      >
                        {gt`Use recommendation`}
                      </button>
                    )}
                  </div>
                )}

                {isOpen && q.options && q.options.length > 0 && (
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
                  <textarea
                    rows={2}
                    aria-label={gt`Answer for ${{ id: q.questionId }}`}
                    data-testid={`question-input-${q.questionId}`}
                    value={answer}
                    disabled={busy}
                    placeholder={gt`Write your answer…`}
                    onChange={(event) => setAnswer(q.questionId, event.target.value)}
                    className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
                  />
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
                      {isOverridable && overrideOpenId !== q.questionId && (
                        <button
                          type="button"
                          data-testid={`open-override-${q.questionId}`}
                          disabled={busy}
                          onClick={() => {
                            setOverrideOpenId(q.questionId);
                            setOverrideText("");
                          }}
                          className="rounded border border-border bg-background px-2 py-0.5 text-2xs font-medium hover:bg-muted"
                        >
                          {gt`Override answer`}
                        </button>
                      )}
                    </div>
                    <p data-testid={`question-answer-${q.questionId}`} className="text-foreground">
                      {q.answerText}
                    </p>

                    {!isOverridable &&
                      q.answeredByMode !== null &&
                      q.audience === "product" &&
                      viewerRole !== "owner" && (
                        <p className="text-3xs text-muted-foreground">
                          {gt`Only the owning PM can override YEET/product answers.`}
                        </p>
                      )}

                    {overrideOpenId === q.questionId && (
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
                          onChange={(event) => setOverrideText(event.target.value)}
                          className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
                        />
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            data-testid={`override-submit-${q.questionId}`}
                            disabled={busy || overrideText.trim().length === 0}
                            onClick={() => handleOverrideSubmit(q.questionId)}
                            className="rounded bg-primary px-2.5 py-1 text-2xs font-medium text-primary-foreground disabled:opacity-50"
                          >
                            {gt`Save override`}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setOverrideOpenId(null);
                              setOverrideText("");
                            }}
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

      {openQuestions.length > 0 && (
        <div className="space-y-2 border-t border-border pt-2">
          <p data-testid="questions-summary" className="text-2xs text-muted-foreground">
            {filledEntries.length === 0
              ? gt`Answer one or more questions, then send.`
              : recommendedCount === openQuestions.length
                ? gt`All answers are Factory's recommendations.`
                : ownCount === openQuestions.length
                  ? gt`All answers are yours.`
                  : gt`${{ rec: recommendedCount }} recommended · ${{ own: ownCount }} yours`}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="submit-answers-btn"
              disabled={busy || filledEntries.length === 0}
              onClick={handleSend}
              className="rounded bg-primary px-3 py-1.5 font-medium text-primary-foreground disabled:opacity-50"
            >
              {gt`Send answers (${{ count: filledEntries.length }})`}
            </button>
            {anyDiffers && (
              <button
                type="button"
                data-testid="use-all-recommendations-btn"
                disabled={busy}
                onClick={restoreAllRecommendations}
                className="rounded border border-border bg-background px-2.5 py-1.5 font-medium hover:bg-muted"
              >
                {gt`Use all recommendations`}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
