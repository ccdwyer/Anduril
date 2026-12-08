/* oxlint-disable t3code/no-untranslated-copy -- internal R17 grading harness stays English; mounted FactoryActivityPanelView uses GT i18n */
import { useEffect, useRef, useState } from "react";

import { FactoryActivityPanelView } from "./FactoryActivityPanelView";
import {
  buildWalkthroughSnapshot,
  formatElapsedTenthsNoRound,
  formatWalkthroughRecordJson,
  formatWalkthroughRecordMarkdown,
  pickRandomizedScoredOrder,
  R17_FIXED_OFFSET_MS,
  type R17CaptureSnapshot,
  type R17KeyboardCheckVerdict,
  type R17ScenarioAnswers,
  type R17ScenarioResult,
  type R17ScoredCaptureId,
  type R17WalkthroughRecord,
} from "./r17WalkthroughCaptures";

export interface R17WalkthroughHarnessProps {
  readonly commitSha?: string;
  readonly order?: readonly [R17ScoredCaptureId, R17ScoredCaptureId];
  readonly nowPerf?: () => number;
  readonly userAgent?: string;
  readonly windowSize?: string;
}

type WalkthroughStage =
  | { readonly kind: "intro" }
  | { readonly kind: "practice_revealed"; readonly startedAtMs: number }
  | { readonly kind: "practice_done"; readonly elapsedMs: number }
  | { readonly kind: "scenario_ready"; readonly index: 0 | 1 }
  | {
      readonly kind: "scenario_revealed";
      readonly index: 0 | 1;
      readonly startedAtMs: number;
      readonly revealWindowSize: string;
    }
  | {
      readonly kind: "scenario_answering";
      readonly index: 0 | 1;
      readonly elapsedMs: number;
      readonly revealWindowSize: string;
    }
  | { readonly kind: "complete"; readonly recordedAtIso: string };

const EMPTY_ANSWERS: R17ScenarioAnswers = {
  lastAction: "",
  currentState: "",
  whetherToIntervene: "",
};

const PRACTICE_SNAPSHOT: R17CaptureSnapshot = buildWalkthroughSnapshot(
  "gui-interaction",
  R17_FIXED_OFFSET_MS,
);

const SCORED_SNAPSHOTS: Readonly<Record<R17ScoredCaptureId, R17CaptureSnapshot>> = {
  "quiet-build": buildWalkthroughSnapshot("quiet-build", R17_FIXED_OFFSET_MS),
  "dead-worker": buildWalkthroughSnapshot("dead-worker", R17_FIXED_OFFSET_MS),
};

function currentWindowSize(): string {
  if (typeof window === "undefined") return "unknown";
  return `${window.innerWidth}x${window.innerHeight}`;
}

function currentUserAgent(): string {
  if (typeof navigator === "undefined") return "unknown";
  return navigator.userAgent;
}

/**
 * Deterministic R17 walkthrough harness (Fable 2026-12-08 06:23 UTC). Mounts the real panel over
 * unmodified A-gate captures strictly at `anchor_ms + 120_000` ms with no wall-clock ticking.
 */
export function R17WalkthroughHarness(props: R17WalkthroughHarnessProps) {
  const nowPerf = props.nowPerf ?? (() => performance.now());
  const commitSha = props.commitSha || "unknown";

  const [order, setOrder] = useState<readonly [R17ScoredCaptureId, R17ScoredCaptureId]>(
    () => props.order ?? pickRandomizedScoredOrder(),
  );
  const [stage, setStage] = useState<WalkthroughStage>({ kind: "intro" });
  const [practiceRevealUsed, setPracticeRevealUsed] = useState(false);
  const [practiceElapsedMs, setPracticeElapsedMs] = useState<number | null>(null);
  const [draftAnswers, setDraftAnswers] = useState<R17ScenarioAnswers>(EMPTY_ANSWERS);
  const [completedResults, setCompletedResults] = useState<ReadonlyArray<R17ScenarioResult>>([]);
  const [revealedWindowSize, setRevealedWindowSize] = useState<string | null>(null);
  const [keyboardCheck, setKeyboardCheck] = useState<R17KeyboardCheckVerdict>("not_recorded");
  const [copiedKind, setCopiedKind] = useState<"markdown" | "json" | null>(null);
  const stopSpaceHeldRef = useRef(false);

  const scoredSnapshots: readonly [R17CaptureSnapshot, R17CaptureSnapshot] = [
    SCORED_SNAPSHOTS[order[0]],
    SCORED_SNAPSHOTS[order[1]],
  ];

  // Sol S3: suppress auto-repeat Space events from the timer-stopping keypress until Space is
  // released, so holding Space slightly past the transition cannot insert whitespace into the
  // newly focused first answer textarea.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes window key listeners to suppress Space repeat bleed after stopping the clock
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!stopSpaceHeldRef.current) return;
      if (event.code === "Space" || event.key === " ") {
        if (event.repeat) {
          event.preventDefault();
        } else {
          stopSpaceHeldRef.current = false;
        }
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space" || event.key === " ") {
        stopSpaceHeldRef.current = false;
      }
    };
    const onBlur = () => {
      stopSpaceHeldRef.current = false;
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes window keydown while a panel is revealed so Space stops the timer and covers it immediately
  useEffect(() => {
    if (stage.kind !== "practice_revealed" && stage.kind !== "scenario_revealed") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat) return;
      if (event.code === "Space" || event.key === " ") {
        event.preventDefault();
        stopSpaceHeldRef.current = true;
        const elapsedMs = Math.max(0, nowPerf() - stage.startedAtMs);
        if (stage.kind === "practice_revealed") {
          setPracticeElapsedMs(elapsedMs);
          setStage({ kind: "practice_done", elapsedMs });
        } else {
          setDraftAnswers(EMPTY_ANSWERS);
          setStage({
            kind: "scenario_answering",
            index: stage.index,
            elapsedMs,
            revealWindowSize: stage.revealWindowSize,
          });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [nowPerf, stage]);

  const firstAnswerRef = useRef<HTMLTextAreaElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the first blank answer textarea in the DOM once answering starts
  useEffect(() => {
    if (stage.kind === "scenario_answering") {
      firstAnswerRef.current?.focus();
    }
  }, [stage.kind]);

  const handleStartPractice = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.blur();
    setPracticeRevealUsed(true);
    setStage({ kind: "practice_revealed", startedAtMs: nowPerf() });
  };

  const handleStartScenarioA = () => {
    setStage({ kind: "scenario_ready", index: 0 });
  };

  const handleRevealScenario = (index: 0 | 1, event: React.MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.blur();
    // Sol R2 nit: capture viewport size at each scored reveal so per-scenario dimensions are preserved.
    const revealWindowSize = props.windowSize ?? currentWindowSize();
    setRevealedWindowSize((prev) => prev ?? revealWindowSize);
    setStage({ kind: "scenario_revealed", index, startedAtMs: nowPerf(), revealWindowSize });
  };

  const handleSubmitAnswers = (index: 0 | 1, elapsedMs: number, revealWindowSize: string) => {
    const snapshot = scoredSnapshots[index];
    const slot = index === 0 ? "Scenario A" : "Scenario B";
    const result: R17ScenarioResult = {
      slot,
      captureId: order[index],
      capturePath: snapshot.capturePath,
      anchorMs: snapshot.anchorMs,
      evaluatedAtMs: snapshot.evaluatedAtMs,
      windowSize: revealWindowSize,
      elapsed: formatElapsedTenthsNoRound(elapsedMs),
      elapsedMs,
      answers: {
        lastAction: draftAnswers.lastAction,
        currentState: draftAnswers.currentState,
        whetherToIntervene: draftAnswers.whetherToIntervene,
      },
    };
    const nextResults = [...completedResults, result];
    setCompletedResults(nextResults);
    setDraftAnswers(EMPTY_ANSWERS);
    if (index === 0) {
      setStage({ kind: "scenario_ready", index: 1 });
    } else {
      setStage({ kind: "complete", recordedAtIso: new Date().toISOString() });
    }
  };

  const handleReset = () => {
    setOrder(props.order ?? pickRandomizedScoredOrder());
    setStage({ kind: "intro" });
    setPracticeRevealUsed(false);
    setPracticeElapsedMs(null);
    setDraftAnswers(EMPTY_ANSWERS);
    setCompletedResults([]);
    setRevealedWindowSize(null);
    setKeyboardCheck("not_recorded");
    setCopiedKind(null);
    stopSpaceHeldRef.current = false;
  };

  const record: R17WalkthroughRecord | null =
    stage.kind === "complete" && completedResults.length === 2
      ? {
          commitSha,
          recordedAtIso: stage.recordedAtIso,
          browserUserAgent: props.userAgent ?? currentUserAgent(),
          windowSize: revealedWindowSize ?? props.windowSize ?? currentWindowSize(),
          fixedOffsetMs: R17_FIXED_OFFSET_MS,
          practiceRevealUsed,
          practiceCaptureId: "gui-interaction",
          practiceCapturePath: PRACTICE_SNAPSHOT.capturePath,
          practiceElapsed:
            practiceElapsedMs === null ? null : formatElapsedTenthsNoRound(practiceElapsedMs),
          practiceElapsedMs,
          randomizedOrder: {
            scenarioA: order[0],
            scenarioB: order[1],
          },
          scenarios: [completedResults[0]!, completedResults[1]!],
          keyboardCheck,
        }
      : null;

  const markdownExport = record === null ? "" : formatWalkthroughRecordMarkdown(record);
  const jsonExport = record === null ? "" : formatWalkthroughRecordJson(record);

  const handleCopy = async (kind: "markdown" | "json", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKind(kind);
    } catch {
      setCopiedKind(null);
    }
  };

  return (
    <main
      data-testid="r17-walkthrough-harness"
      className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col gap-5 bg-background px-6 py-8 text-foreground"
    >
      <header className="space-y-1 border-b border-border pb-4">
        <h1 className="text-lg font-semibold">R17 Activity Panel Walkthrough</h1>
        <p className="text-xs text-muted-foreground">
          Deterministic offline harness (fixed view at anchor + 120 s, no wall-clock ticking).
        </p>
      </header>

      {stage.kind === "intro" ? (
        <section data-testid="r17-stage-intro" className="space-y-4">
          <div className="space-y-2 rounded-lg border border-border p-4 text-sm">
            <p className="font-medium">Procedure</p>
            <ol className="list-decimal space-y-1 pl-5 text-xs text-muted-foreground">
              <li>
                Two scenarios (Scenario A and Scenario B) are assigned in randomized order. Their
                names stay hidden until both scenarios are submitted.
              </li>
              <li>
                Click Reveal to uncover the Activity Panel and start the timer. Press{" "}
                <kbd className="rounded border border-border px-1.5 py-0.5 font-mono text-2xs text-foreground">
                  Space
                </kbd>{" "}
                as soon as you can answer to stop the timer and cover the panel immediately.
              </li>
              <li>
                Off the clock, type your answers into three blank boxes: (1) Last action, (2)
                Current state, (3) Whether to intervene.
              </li>
              <li>
                Optionally try one Practice Reveal first on a separate capture to test clicking
                Reveal and pressing Space.
              </li>
            </ol>
          </div>
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              data-testid="r17-practice-button"
              onClick={handleStartPractice}
              className="rounded-md border border-border bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:opacity-90"
            >
              Practice Reveal
            </button>
            <button
              type="button"
              data-testid="r17-start-button"
              onClick={handleStartScenarioA}
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              Start Scenario A
            </button>
          </div>
        </section>
      ) : null}

      {stage.kind === "practice_revealed" ? (
        <section data-testid="r17-stage-practice-revealed" className="space-y-4">
          <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
            <span className="font-medium">Practice Reveal (timer running)</span>
            <span className="text-muted-foreground">
              Press{" "}
              <kbd className="rounded border border-border px-1.5 py-0.5 font-mono text-2xs text-foreground">
                Space
              </kbd>{" "}
              to stop timer and cover panel
            </span>
          </div>
          <FactoryActivityPanelView
            data={PRACTICE_SNAPSHOT.clientState}
            now={PRACTICE_SNAPSHOT.fixedNowMs}
            offline={false}
          />
        </section>
      ) : null}

      {stage.kind === "practice_done" ? (
        <section data-testid="r17-stage-practice-done" className="space-y-4">
          <div className="space-y-1 rounded-lg border border-border p-4 text-sm">
            <p className="font-medium">Practice complete</p>
            <p data-testid="r17-practice-elapsed" className="text-xs text-muted-foreground">
              Practice elapsed: {formatElapsedTenthsNoRound(stage.elapsedMs)} (panel covered).
            </p>
          </div>
          <button
            type="button"
            data-testid="r17-start-button"
            onClick={handleStartScenarioA}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            Start Scenario A
          </button>
        </section>
      ) : null}

      {stage.kind === "scenario_ready" ? (
        <section data-testid="r17-stage-scenario-ready" className="space-y-4">
          <div className="space-y-2 rounded-lg border border-border p-4">
            <h2 className="text-base font-semibold">
              {stage.index === 0 ? "Scenario A" : "Scenario B"}
            </h2>
            <p className="text-xs text-muted-foreground">
              The panel is covered. Click Reveal to start the clock, then press{" "}
              <kbd className="rounded border border-border px-1.5 py-0.5 font-mono text-2xs text-foreground">
                Space
              </kbd>{" "}
              as soon as you are ready to answer.
            </p>
          </div>
          <button
            type="button"
            data-testid="r17-reveal-button"
            onClick={(event) => handleRevealScenario(stage.index, event)}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            {stage.index === 0 ? "Reveal Scenario A" : "Reveal Scenario B"}
          </button>
        </section>
      ) : null}

      {stage.kind === "scenario_revealed" ? (
        <section data-testid="r17-stage-scenario-revealed" className="space-y-4">
          <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
            <span className="font-medium">
              {stage.index === 0 ? "Scenario A" : "Scenario B"} (timer running)
            </span>
            <span className="text-muted-foreground">
              Press{" "}
              <kbd className="rounded border border-border px-1.5 py-0.5 font-mono text-2xs text-foreground">
                Space
              </kbd>{" "}
              to stop timer and cover panel
            </span>
          </div>
          <FactoryActivityPanelView
            data={scoredSnapshots[stage.index].clientState}
            now={scoredSnapshots[stage.index].fixedNowMs}
            offline={false}
          />
        </section>
      ) : null}

      {stage.kind === "scenario_answering" ? (
        <section data-testid="r17-stage-scenario-answering" className="space-y-4">
          <div className="space-y-1 rounded-lg border border-border bg-muted/30 p-3 text-xs">
            <p className="font-medium">
              {stage.index === 0 ? "Scenario A" : "Scenario B"}: panel covered, clock stopped
            </p>
            <p data-testid="r17-recorded-elapsed" className="text-muted-foreground">
              Elapsed time: {formatElapsedTenthsNoRound(stage.elapsedMs)}
            </p>
          </div>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              handleSubmitAnswers(stage.index, stage.elapsedMs, stage.revealWindowSize);
            }}
          >
            <label className="block space-y-1.5">
              <span className="text-xs font-medium">1. Last action</span>
              <textarea
                ref={firstAnswerRef}
                data-testid="r17-answer-last-action"
                rows={2}
                value={draftAnswers.lastAction}
                onChange={(event) =>
                  setDraftAnswers((prev) => ({ ...prev, lastAction: event.target.value }))
                }
                className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-inset"
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium">2. Current state</span>
              <textarea
                data-testid="r17-answer-current-state"
                rows={2}
                value={draftAnswers.currentState}
                onChange={(event) =>
                  setDraftAnswers((prev) => ({ ...prev, currentState: event.target.value }))
                }
                className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-inset"
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium">3. Whether to intervene</span>
              <textarea
                data-testid="r17-answer-intervene"
                rows={2}
                value={draftAnswers.whetherToIntervene}
                onChange={(event) =>
                  setDraftAnswers((prev) => ({ ...prev, whetherToIntervene: event.target.value }))
                }
                className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-inset"
              />
            </label>
            <button
              type="submit"
              data-testid="r17-submit-answers"
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              {stage.index === 0 ? "Continue to Scenario B" : "Finish and View Record"}
            </button>
          </form>
        </section>
      ) : null}

      {stage.kind === "complete" && record !== null ? (
        <section data-testid="r17-stage-complete" className="space-y-5">
          <div className="space-y-3 rounded-lg border border-border p-4">
            <h2 className="text-sm font-semibold">Unclocked Keyboard Check (Separate)</h2>
            <p className="text-xs text-muted-foreground">
              Record the separate unclocked keyboard navigation check on the Activity Panel below.
            </p>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Keyboard check verdict">
              {(["pass", "fail", "not_recorded"] as const).map((verdict) => (
                <button
                  key={verdict}
                  type="button"
                  data-testid={`r17-keyboard-${verdict}`}
                  aria-pressed={keyboardCheck === verdict}
                  onClick={() => setKeyboardCheck(verdict)}
                  className={
                    keyboardCheck === verdict
                      ? "rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground"
                      : "rounded-md border border-border bg-background px-3 py-1.5 text-xs text-foreground hover:bg-muted"
                  }
                >
                  {verdict === "pass" ? "Pass" : verdict === "fail" ? "Fail" : "Not recorded"}
                </button>
              ))}
            </div>
            <details className="pt-1 text-xs">
              <summary className="cursor-pointer text-muted-foreground">
                Open unclocked panel preview for keyboard check
              </summary>
              <div className="mt-2 space-y-2">
                <FactoryActivityPanelView
                  data={scoredSnapshots[0].clientState}
                  now={scoredSnapshots[0].fixedNowMs}
                  offline={false}
                />
                <FactoryActivityPanelView
                  data={scoredSnapshots[1].clientState}
                  now={scoredSnapshots[1].fixedNowMs}
                  offline={false}
                />
              </div>
            </details>
          </div>

          <div className="space-y-3 rounded-lg border border-border p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">Verbatim Record for Fable Grading</h2>
              <div className="flex gap-2">
                <button
                  type="button"
                  data-testid="r17-copy-markdown"
                  onClick={() => void handleCopy("markdown", markdownExport)}
                  className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
                >
                  {copiedKind === "markdown" ? "Copied Markdown" : "Copy Markdown"}
                </button>
                <button
                  type="button"
                  data-testid="r17-copy-json"
                  onClick={() => void handleCopy("json", jsonExport)}
                  className="rounded-md border border-border bg-secondary px-3 py-1.5 text-xs font-medium text-secondary-foreground hover:opacity-90"
                >
                  {copiedKind === "json" ? "Copied JSON" : "Copy JSON"}
                </button>
              </div>
            </div>

            <div className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">Markdown</p>
              <pre
                data-testid="r17-export-markdown"
                className="max-h-72 overflow-auto rounded-md border border-border bg-muted/30 p-3 font-mono text-2xs whitespace-pre-wrap"
              >
                {markdownExport}
              </pre>
            </div>

            <div className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">JSON</p>
              <pre
                data-testid="r17-export-json"
                className="max-h-72 overflow-auto rounded-md border border-border bg-muted/30 p-3 font-mono text-2xs whitespace-pre-wrap"
              >
                {jsonExport}
              </pre>
            </div>
          </div>

          <div>
            <button
              type="button"
              data-testid="r17-reset-button"
              onClick={handleReset}
              className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              Start New Session
            </button>
          </div>
        </section>
      ) : null}
    </main>
  );
}
