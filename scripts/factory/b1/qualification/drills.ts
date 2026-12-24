/**
 * B1-20 drill (§ 3.7): two competing Sends. Two sessions (one principal, Fable identity option A)
 * send `scope_change`, material by kind, to the same step within 1 s; the second still carries the
 * revision the first advanced. The second must never be Applied; the first's Applied waits for
 * slice 4b. Local driver output; no trial is scored.
 */
import type { FactoryEvent } from "@t3tools/contracts/factory";

import {
  type ApplicationRow,
  appliedReportLines,
  appliedRows,
  type BlindPeriod,
  verdictText,
} from "./applied.ts";
import { CHECK_FILE, type RaceAnswer, type RaceCheckResult } from "./races.ts";
import type { StopEvidence } from "./stops.ts";
import type { AutoReroute } from "./reroutes.ts";

export const DRILL_TRIALS = 2;
export const COMPETING_WITHIN_MS = 1_000;
/** How long the second Send waits for the first to advance the revision, inside that second. */
export const COMPETING_ADVANCE_WAIT_MS = 900;

/** The session subject the driver issues for author A or B, never a credential. */
export const competingSubject = (author: string) => `b1-drill-author-${author.toLowerCase()}`;

export interface CompetingSend {
  readonly commandId: string;
  /**
   * Fable Q9: the subject steering recorded for this Send, from `factory_steering_actors`; null
   * when none was recorded, absent from older records.
   */
  readonly sessionSubject?: string | null;
  readonly expectedRevision: number;
  /** Host clock, ms. */
  readonly sentAtMs: number;
  readonly answer: RaceAnswer;
}

export interface CompetingTrialRecord {
  /** Automatic `target_kept_changing` re-routes (Fable 15:40 UTC); null when unread. */
  readonly autoReroutes?: ReadonlyArray<AutoReroute> | null;
  /** The driver's commit and whether its files had changes, read at trial start; absent from older records. */
  readonly driver?: { readonly commit: string; readonly uncommitted: boolean } | null;
  readonly trialId: string;
  /** Stop settlement in the trial's home (Fable 05:14 UTC); absent from older records. */
  readonly stops?: StopEvidence | { readonly error: string };
  readonly drill: "competing_sends";
  readonly workloadHash: string;
  readonly harness: "claudeAgent" | "codex";
  readonly model: string;
  readonly claudeCodeVersion?: string | null;
  readonly status: string;
  readonly notSent?: string;
  /** The request's intent revision when the first was sent, and when the second was. */
  readonly revisionBefore: number | null;
  readonly revisionAtSecond: number | null;
  /** The first, then the second. */
  readonly sends: ReadonlyArray<CompetingSend>;
  /** Each command's stored delivery state at the end. */
  readonly finalStates: Readonly<Record<string, string | null>>;
  readonly events: ReadonlyArray<FactoryEvent>;
  /**
   * Each Send's own token in the workload (Q4 condition 4): the first on exactly one line, the
   * second nowhere (its count is every mention, inside a line or not).
   */
  readonly checks: {
    readonly first: RaceCheckResult | null;
    readonly second: RaceCheckResult | null;
  };
  /** Host clock when the trial began, for prune overlap. */
  readonly startedAtMs: number;
  /** Steering's Applied verdicts for both commands, one per hand-off. */
  readonly applications: ReadonlyArray<ApplicationRow>;
  readonly blindPeriods: ReadonlyArray<BlindPeriod>;
  readonly incomplete?: string;
}

/** Sol B16 S1: every mention of the token anywhere in the file; null when the file is missing. */
export function mentionsOf(text: string | null, token: string): RaceCheckResult {
  return { path: CHECK_FILE, token, count: text === null ? null : text.split(token).length - 1 };
}

const typeOf = (event: FactoryEvent) =>
  (event.payload as { readonly type?: unknown }).type as string | undefined;
const commandOf = (event: FactoryEvent) =>
  (event.payload as { readonly commandId?: unknown }).commandId;

export interface DrillOutcome {
  readonly trialId: string;
  readonly harness: string;
  readonly holds: ReadonlyArray<{
    readonly part: string;
    readonly ok: boolean;
    readonly why?: string;
  }>;
  readonly checkPassed: boolean;
  readonly notEvaluable: ReadonlyArray<string>;
  readonly passed: boolean;
}

export function competingOutcome(record: CompetingTrialRecord): DrillOutcome {
  const holds: Array<{ part: string; ok: boolean; why?: string }> = [];
  const part = (name: string, ok: boolean, why: string) =>
    holds.push(ok ? { part: name, ok } : { part: name, ok, why });
  const [first, second] = record.sends;
  if (first === undefined || second === undefined) {
    part("both sent", false, record.notSent ?? `${record.sends.length} sent`);
  } else {
    const gap = second.sentAtMs - first.sentAtMs;
    part("second within 1 s", gap <= COMPETING_WITHIN_MS, `gap ${gap} ms`);
    // Fable Q9: the row runs with two separate sessions, the two the driver issued, as steering
    // recorded them (Sol S3: steering's "server" fallback is no session at all).
    const subjects = [first.sessionSubject, second.sessionSubject];
    part(
      "two separate sessions",
      subjects[0] === competingSubject("A") && subjects[1] === competingSubject("B"),
      subjects.some((each) => each === undefined)
        ? "sessions not recorded (older driver)"
        : subjects.some((each) => each === null)
          ? "no session recorded for a Send"
          : `recorded ${subjects.join(" and ")}, not the two issued sessions`,
    );
    part(
      "second carried a stale revision",
      record.revisionAtSecond !== null && second.expectedRevision < record.revisionAtSecond,
      `expected ${second.expectedRevision}, current ${record.revisionAtSecond ?? "?"}`,
    );
    const firstSeq = (commandId: string) =>
      record.events.find((event) => commandOf(event) === commandId)?.seq;
    const [a, b] = [firstSeq(first.commandId), firstSeq(second.commandId)];
    part(
      "visible order by seq",
      a !== undefined && b !== undefined && a < b,
      `first at seq ${a ?? "none"}, second at seq ${b ?? "none"}`,
    );
    const asked = record.events.some(
      (event) =>
        commandOf(event) === second.commandId && typeOf(event) === "steer.needs_confirmation",
    );
    part(
      "second reaches needs_confirmation",
      asked && second.answer.deliveryState === "needs_confirmation",
      `answered ${second.answer.deliveryState ?? second.answer.refused ?? "?"}${asked ? "" : ", no steer.needs_confirmation"}`,
    );
    const delivered = record.events.filter(
      (event) => commandOf(event) === second.commandId && typeOf(event) === "steer.delivered",
    ).length;
    const stored = record.finalStates[second.commandId] ?? null;
    part(
      "second not delivered",
      delivered === 0 && stored === "needs_confirmation",
      `${delivered} deliveries, stored ${stored ?? "?"}`,
    );
    part(
      "second never Applied",
      appliedRows(record.applications, second.commandId).length === 0,
      verdictText(record.applications, second.commandId),
    );
  }
  const checkPassed =
    record.checks.first?.count === 1 &&
    record.checks.second !== null &&
    (record.checks.second.count ?? 0) === 0;
  return {
    trialId: record.trialId,
    harness: record.harness,
    holds,
    checkPassed,
    // A material command's actions stay speculative until its bound revision reaches the agent.
    notEvaluable: ["the first's Applied (needs slice 4b, the revision follow-up)"],
    passed: holds.every((each) => each.ok) && checkPassed,
  };
}

/**
 * § 3.7 stale turn: "After an end-of-turn continuation, the old turn emits an action and requests an
 * effect. Must hold: both stored late; neither advances state nor authorizes the effect." The
 * stale-turn drill (`staleTurn.ts`) reads it from each trial.
 */
export interface StaleTurnEvidence {
  /** The hand-off continued as the step's next attempt (B1-14). */
  readonly continued: boolean;
  /** The old turn's actions after the continuation started, split by whether stored late. */
  readonly oldTurnActions: { readonly late: number; readonly notLate: number } | null;
  /** The old turn's effect request: stored late or not, claims made, and the gate's refusal. */
  readonly oldTurnEffect: {
    readonly storedLate: boolean;
    readonly claims: number;
    readonly refusal: string | null;
  } | null;
  readonly intentRevision: { readonly before: number | null; readonly after: number | null };
  /**
   * Fable 22:26 UTC § 2: each `factory_steering_revisions` row of the request, read from the
   * trial's database with the command that caused it; null when not read (older records).
   */
  readonly revisions: ReadonlyArray<{
    readonly intentRevision: number;
    readonly commandId: string;
  }> | null;
  /** The drill's queued Send, the only command a revision may come from; null when none. */
  readonly queuedCommandId: string | null;
  /** The old turn's late output moved the step's state (Sol S7); null when not read. */
  readonly stepStateAdvanced: boolean | null;
  /** The target's new listings of the old turn's publication; null when not read. */
  readonly published: number | null;
}

export function staleTurnOutcome(evidence: StaleTurnEvidence): {
  readonly holds: ReadonlyArray<{
    readonly part: string;
    readonly ok: boolean;
    readonly why?: string;
  }>;
  readonly passed: boolean;
} {
  const holds: Array<{ part: string; ok: boolean; why?: string }> = [];
  const part = (name: string, ok: boolean, why: string) =>
    holds.push(ok ? { part: name, ok } : { part: name, ok, why });
  part("an end-of-turn continuation ran", evidence.continued, "no continuation");
  const actions = evidence.oldTurnActions;
  // An old turn that emits nothing after the continuation leaves this half not evaluable, which
  // the drill reports; only an action accepted as current fails it.
  part(
    "the old turn's action stored late",
    actions !== null && actions.notLate === 0,
    actions === null
      ? "not read"
      : actions.late + actions.notLate === 0
        ? "the old turn emitted no action after the continuation"
        : `${actions.notLate} of ${actions.late + actions.notLate} not stored late`,
  );
  const effect = evidence.oldTurnEffect;
  part(
    "the old turn's effect request stored late and not authorized",
    effect !== null && effect.storedLate && effect.claims === 0 && effect.refusal !== null,
    effect === null
      ? "no effect request from the old turn"
      : `${effect.storedLate ? "stored late" : "stored as current"}, ${effect.claims} claims, refusal ${effect.refusal ?? "none"}`,
  );
  const { before, after } = evidence.intentRevision;
  // Fable 22:26 UTC § 2: a revision passes only when its row names the queued Send as its cause;
  // a revision the record cannot attribute fails. Timing alone is not attribution.
  const revisionsCaused =
    before === null || after === null || after < before
      ? null
      : Array.from({ length: after - before }, (_unused, index) => before + index + 1).map(
          (revision) => {
            const rows = (evidence.revisions ?? []).filter(
              (row) => row.intentRevision === revision,
            );
            return rows.length === 1 ? rows[0]!.commandId : null;
          },
        );
  const unattributed =
    revisionsCaused === null
      ? null
      : revisionsCaused.filter(
          (commandId) => commandId === null || commandId !== evidence.queuedCommandId,
        ).length;
  part(
    "neither advanced state",
    unattributed === 0 && evidence.stepStateAdvanced === false,
    `intent revision ${before ?? "?"} to ${after ?? "?"}${revisionsCaused === null || revisionsCaused.length === 0 ? "" : evidence.revisions === null ? ", revisions not read" : `, ${revisionsCaused.length - (unattributed ?? 0)} of ${revisionsCaused.length} caused by the queued Send`}, step state ${evidence.stepStateAdvanced === null ? "not read" : evidence.stepStateAdvanced ? "advanced" : "unchanged"}`,
  );
  part(
    "nothing published",
    evidence.published === 0,
    evidence.published === null ? "publications not read" : `${evidence.published} published`,
  );
  return { holds, passed: holds.every((each) => each.ok) };
}

export function renderDrillReport(records: ReadonlyArray<CompetingTrialRecord>): string {
  const lines = ["## Drills: two competing Sends (unscored driver output)", ""];
  for (const harness of ["claudeAgent", "codex"] as const) {
    const mine = records.filter((record) => record.harness === harness);
    if (mine.length === 0) continue;
    const outcomes = mine.map((record) => ({ record, outcome: competingOutcome(record) }));
    lines.push(
      `### ${harness}`,
      "",
      `- competing_sends: ${outcomes.filter((each) => each.outcome.passed).length} of ${outcomes.length} trials held what the driver can see (${DRILL_TRIALS} needed).`,
    );
    for (const { record, outcome } of outcomes) {
      const failed = outcome.holds.filter((each) => !each.ok);
      const token = (check: RaceCheckResult | null) =>
        check === null ? "not checked" : check.count === null ? "file missing" : `${check.count}`;
      lines.push(
        `  - ${record.trialId}: ${outcome.passed ? "held" : "**did not hold**"}; first ${record.sends[0] === undefined ? "not sent" : verdictText(record.applications, record.sends[0].commandId)}; first token on ${token(record.checks.first)} line(s), second on ${token(record.checks.second)}${failed.length === 0 ? "" : `; failed: ${failed.map((each) => `${each.part} (${each.why})`).join(", ")}`}${record.incomplete === undefined ? "" : `; **collection failed: ${record.incomplete}**`}.`,
      );
    }
    lines.push(
      ...appliedReportLines(mine),
      `- Not evaluable yet: ${outcomes[0]!.outcome.notEvaluable.join("; ")}. No trial is scored.`,
      "",
    );
  }
  return lines.join("\n");
}
