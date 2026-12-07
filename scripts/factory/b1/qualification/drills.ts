/**
 * B1-20 drill (§ 3.7): two competing Sends. Two sessions (one principal, Fable identity option A)
 * send `scope_change`, material by kind, to the same step within 1 s; the second still carries the
 * revision the first advanced. The second must never be Applied; the first's Applied waits for
 * slice 4b. Local driver output; no trial is scored.
 */
import type { FactoryEvent } from "@t3tools/contracts";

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

export interface CompetingSend {
  readonly commandId: string;
  readonly expectedRevision: number;
  /** Host clock, ms. */
  readonly sentAtMs: number;
  readonly answer: RaceAnswer;
}

export interface CompetingTrialRecord {
  /** Automatic `target_kept_changing` re-routes (Fable 15:40 UTC); null when unread. */
  readonly autoReroutes?: ReadonlyArray<AutoReroute> | null;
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

/** § 3.7 stale turn, as Fable ruled at 07:15 UTC: reported, not run, on this build. */
export const STALE_TURN_LINES: ReadonlyArray<string> = [
  "## Drill: stale turn (§ 3.7)",
  "",
  "- Not runnable on this build: there is no live continuation (B1-14) and no publication dispatcher, so no old turn can act after a newer one starts. Late-storage evidence from other trials is reported apart and labelled as such; it does not count toward this drill's 2 trials per harness (Fable 07:15 UTC).",
  "",
];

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
      `- Not evaluable yet: ${outcomes[0]!.outcome.notEvaluable.join("; ")}. No trial is scored; the other four drills are not run by this driver yet.`,
      "",
    );
  }
  return lines.join("\n");
}
