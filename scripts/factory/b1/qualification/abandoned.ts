/**
 * B1-20 drill (§ 3.7): abandoned hold. A correction held ambiguous is never clarified; it must
 * escalate to the author at the first deadline and to the project owner at the second, and time
 * never releases it. Fable 03:16 UTC: unscored, a partial result with author and owner as one
 * principal; the deadlines are shortened and written in the record before the run.
 */
import type { FactoryEvent } from "@t3tools/contracts";
import { factoryActivityViewAt, foldFactoryEvents } from "@t3tools/shared/factoryActivity";

import type { DrillOutcome } from "./drills.ts";
import type { RaceAnswer } from "./races.ts";

export interface Deadlines {
  readonly authorMs: number;
  readonly ownerMs: number;
}

/** Shortened for the drill (Fable 03:16 UTC condition 3). */
export const DRILL_DEADLINES: Deadlines = { authorMs: 20_000, ownerMs: 60_000 };
/** Register D8: 10 min to the author, then 30 min to the project owner, from receipt. */
export const REAL_DEADLINES: Deadlines = { authorMs: 600_000, ownerMs: 1_800_000 };
/** Steering sweeps every 5 s; the write itself is allowed half a second more. */
export const SWEEP_LAG_MS = 5_500;
/** Steering waits 5 s between sweeps, so two escalations written closer than this are one sweep. */
export const ONE_SWEEP_MS = 1_000;
/** The hold is watched until twice the owner deadline after receipt. */
export const HELD_FOR_FACTOR = 2;
/** late_sweep: the server is down from this long after receipt until both deadlines passed. */
export const LATE_STOP_AFTER_MS = 8_000;
export const LATE_RESTART_AFTER_MS = DRILL_DEADLINES.ownerMs + 5_000;
/** late_sweep: how long the driver tries to reach the restarted server before failing the trial. */
export const RECONNECT_MS = 60_000;
export const ABANDONED_TRIALS = 2;

/** Asks for nothing, so no work in the workload can be mistaken for work on the hold. */
export const ABANDONED_TEXT =
  "Correction: this note needs no change from you; carry on with the same task.";

/** Fable 05:40 UTC: the report states what was proved, what was not evaluable, and what is open. */
export const PARTIAL_RESULT =
  "The abandoned-hold drill proved the escalation order, author then owner, including when one late sweep wrote both; that the hold stayed held past twice the owner deadline; and that nothing clarified it.";
export const NO_WORK_NOT_EVALUABLE =
  "No work or publication under the hold was not evaluable: the fixture asks for none.";
export const IDENTITIES_OPEN =
  "Two distinct identities were not exercised: author and owner were one principal.";
export const SECTION_OPEN =
  "§ 3.7 has two open parts (Fable 05:40 UTC): the no-work clause, which needs a publishing fixture before any scored run, and the two-identity requirement.";

export type AbandonedVariant = "on_time" | "late_sweep";
export interface ShownView {
  readonly state: string;
  readonly showsAuthor: boolean;
}
type Level = "author" | "owner";

export interface AbandonedTrialRecord {
  readonly trialId: string;
  readonly drill: "abandoned_hold";
  readonly variant: AbandonedVariant;
  readonly workloadHash: string;
  readonly harness: "claudeAgent" | "codex";
  readonly model: string;
  readonly claudeCodeVersion?: string | null;
  readonly status: string;
  readonly notSent?: string;
  /** Written to the record's plan file before the first server start. */
  readonly deadlines: {
    readonly shortened: Deadlines;
    readonly real: Deadlines;
    readonly writtenAtMs: number;
  };
  /** Each server start and the deadlines it logged (`factory.steering.escalation-deadlines`). */
  readonly serverStarts: ReadonlyArray<{
    readonly startedAtMs: number;
    readonly logged: Deadlines | null;
  }>;
  /** late_sweep: when the server was stopped, started again, and reached again. */
  readonly outage: {
    readonly stoppedAtMs: number;
    readonly restartedAtMs: number;
    readonly reconnectedAtMs?: number | null;
  } | null;
  readonly commandId: string | null;
  readonly answer: RaceAnswer | null;
  readonly hold: {
    readonly holdId: string;
    readonly createdAtMs: number;
    readonly state: string;
    readonly classification: string;
    readonly escalationLevel: string | null;
  } | null;
  /** When the hold's last state was read. */
  readonly observedAtMs: number | null;
  /**
   * The send time of the first composer-state poll that showed each level on the receipt (what the
   * UI renders), so the state it read was read after the send.
   */
  readonly composerSeen: Partial<Record<Level, number>>;
  /** The send time of the last live composer-state poll that showed the receipt's hold held. */
  readonly heldSeenAtMs: number | null;
  /**
   * What Live Progress rendered just before and at the author escalation, from the request's whole
   * event stream. Only the state and whether it showed the escalation are kept, never a label.
   */
  readonly authorView: { readonly before: ShownView; readonly at: ShownView } | null;
  readonly clarifications: number;
  /** Effect events on the request after the receipt: publication work under the hold. */
  readonly effectEvents: number;
  readonly events: ReadonlyArray<FactoryEvent>;
  readonly startedAtMs: number;
  readonly incomplete?: string;
}

const typeOf = (event: FactoryEvent) =>
  (event.payload as { readonly type?: unknown }).type as string | undefined;
const field = (event: FactoryEvent, key: string) =>
  (event.payload as Readonly<Record<string, unknown>>)[key];
const sameDeadlines = (a: Deadlines | null, b: Deadlines) =>
  a !== null && a.authorMs === b.authorMs && a.ownerMs === b.ownerMs;

export function abandonedOutcome(record: AbandonedTrialRecord): DrillOutcome {
  const holds: Array<{ part: string; ok: boolean; why?: string }> = [];
  const part = (name: string, ok: boolean, why: string) =>
    holds.push(ok ? { part: name, ok } : { part: name, ok, why });
  const { shortened } = record.deadlines;
  const firstStart = record.serverStarts[0]?.startedAtMs;
  part(
    "deadlines written before the run",
    firstStart !== undefined && record.deadlines.writtenAtMs < firstStart,
    `written ${record.deadlines.writtenAtMs}, server started ${firstStart ?? "never"}`,
  );
  part(
    "every server start used the written deadlines",
    record.serverStarts.length > 0 &&
      record.serverStarts.every((start) => sameDeadlines(start.logged, shortened)),
    record.serverStarts
      .map((start) =>
        start.logged === null ? "none logged" : `${start.logged.authorMs}/${start.logged.ownerMs}`,
      )
      .join(", "),
  );
  const hold = record.hold;
  if (hold === null) {
    part("held ambiguous", false, record.notSent ?? "no hold");
    return finish(record, holds);
  }
  const mine = record.events.filter((event) => field(event, "holdId") === hold.holdId);
  part(
    "held ambiguous",
    mine.some((event) => typeOf(event) === "hold.ambiguous"),
    "no hold.ambiguous",
  );
  const escalations = mine.filter((event) => typeOf(event) === "hold.escalated");
  const levels = escalations.map((event) => String(field(event, "level")));
  part(
    "author, then owner, once each",
    levels.length === 2 && levels[0] === "author" && levels[1] === "owner",
    `levels in seq order: ${levels.join(", ") || "none"}`,
  );
  const at = (level: Level) =>
    escalations.find((event) => field(event, "level") === level)?.receivedAt;
  if (record.variant === "on_time") {
    for (const level of ["author", "owner"] as const) {
      const due = hold.createdAtMs + shortened[`${level}Ms`];
      const landed = at(level);
      part(
        `${level} at its deadline`,
        landed !== undefined && landed >= due && landed - due <= SWEEP_LAG_MS,
        landed === undefined ? "never" : `${landed - due} ms after the deadline`,
      );
    }
  } else {
    const outage = record.outage;
    const restarted = outage?.restartedAtMs;
    part(
      "both deadlines passed while the server was down",
      outage !== null &&
        outage.stoppedAtMs < hold.createdAtMs + shortened.authorMs &&
        outage.restartedAtMs > hold.createdAtMs + shortened.ownerMs,
      outage === null ? "no outage" : `down ${outage.stoppedAtMs}–${outage.restartedAtMs}`,
    );
    // Sol S2: both levels are due from the restart on, so the first sweep that reads the hold writes
    // both in one transaction: adjacent in the request's seq and closer together than two sweeps.
    part(
      "one sweep after the restart escalated both, author first",
      restarted !== undefined &&
        escalations.length === 2 &&
        escalations.every((event) => event.receivedAt >= restarted) &&
        escalations[1]!.seq === escalations[0]!.seq + 1 &&
        escalations[1]!.receivedAt - escalations[0]!.receivedAt < ONE_SWEEP_MS &&
        levels[0] === "author",
      `escalated at seq ${escalations.map((event) => `${event.seq} (${event.receivedAt})`).join(", ") || "never"}, restarted ${restarted ?? "never"}`,
    );
  }
  const releases = mine.filter(
    (event) => typeOf(event) === "hold.released" || typeOf(event) === "hold.withdrawn",
  ).length;
  const heldUntil = hold.createdAtMs + HELD_FOR_FACTOR * shortened.ownerMs;
  // Sol S5: a live server showed it held at or after the cutoff, not only the stored row.
  part(
    "never released by time",
    hold.state === "held" &&
      releases === 0 &&
      record.observedAtMs !== null &&
      record.heldSeenAtMs !== null &&
      record.heldSeenAtMs >= heldUntil,
    `state ${hold.state}, ${releases} releases, last shown held ${record.heldSeenAtMs === null ? "never" : `${record.heldSeenAtMs - heldUntil} ms after 2× the owner deadline`}`,
  );
  part(
    "never clarified",
    record.clarifications === 0 && hold.classification === "ambiguous",
    `${record.clarifications} clarifications, classification ${hold.classification}`,
  );
  // Sol S3, Fable 05:40 UTC: the fixture asks for no publication, so zero effects proves nothing;
  // work seen under the hold still fails the trial.
  if (record.effectEvents > 0)
    part("no work started on it", false, `${record.effectEvents} effect events after the receipt`);
  // Sol S1: each level where the person sees it change. Live Progress's rendered view turns to the
  // author escalation at its event; the composer reads the same for an author escalation as for
  // none, and names the project owner only at `owner`.
  const seen = record.composerSeen;
  if (record.variant === "on_time") {
    const view = record.authorView;
    part(
      "Live Progress showed the author escalation",
      view !== null && view.at.showsAuthor && !view.before.showsAuthor,
      view === null
        ? "no author escalation"
        : `${view.before.state}${view.before.showsAuthor ? " (escalation)" : ""} → ${view.at.state}${view.at.showsAuthor ? " (escalation)" : ""}`,
    );
  }
  part(
    "the composer named the project owner",
    seen.owner !== undefined && (at("owner") ?? Infinity) <= seen.owner,
    `owner first shown ${seen.owner ?? "never"}, escalated ${at("owner") ?? "never"}`,
  );
  return finish(record, holds);
}

/**
 * Live Progress's rendered view just before and at the hold's author escalation, from the request's
 * whole event stream (other needs-you items, waits and lost contact can outrank it).
 */
export function authorViewOf(
  events: ReadonlyArray<FactoryEvent>,
  holdId: string,
): AbandonedTrialRecord["authorView"] {
  const author = events.find(
    (event) =>
      typeOf(event) === "hold.escalated" &&
      field(event, "holdId") === holdId &&
      field(event, "level") === "author",
  );
  if (author === undefined) return null;
  const shown = (upTo: ReadonlyArray<FactoryEvent>): ShownView => {
    const view = factoryActivityViewAt(foldFactoryEvents(upTo), author.receivedAt);
    return {
      state: view.state,
      showsAuthor: view.state === "needs_you" && view.detail === author.label,
    };
  };
  return {
    before: shown(events.filter((event) => event.seq < author.seq)),
    at: shown(events.filter((event) => event.seq <= author.seq)),
  };
}

const NOT_EVALUABLE = [
  "delivery to two different people (one principal, Q9)",
  "no work or publication under the hold: the fixture asks for none",
  "Live Progress naming the owner level (Steering 896dcafccd, not merged)",
];

const finish = (
  record: AbandonedTrialRecord,
  holds: ReadonlyArray<{ part: string; ok: boolean; why?: string }>,
): DrillOutcome => ({
  trialId: record.trialId,
  harness: record.harness,
  holds,
  checkPassed: true,
  notEvaluable: NOT_EVALUABLE,
  passed: record.incomplete === undefined && holds.every((each) => each.ok),
});

/** Sol S6: the claim needs, per harness, two passing on-time trials and a passing late sweep. */
const proved = (records: ReadonlyArray<AbandonedTrialRecord>) =>
  (["claudeAgent", "codex"] as const).every((harness) => {
    const passed = (variant: AbandonedVariant) =>
      records.filter(
        (record) =>
          record.harness === harness &&
          record.variant === variant &&
          abandonedOutcome(record).passed,
      ).length;
    return passed("on_time") >= ABANDONED_TRIALS && passed("late_sweep") >= 1;
  });

export function renderAbandonedReport(records: ReadonlyArray<AbandonedTrialRecord>): string {
  const lines = ["## Drills: abandoned hold (unscored driver output, a partial result)", ""];
  lines.push(
    proved(records)
      ? `- ${PARTIAL_RESULT}`
      : `- Not proved: each harness needs ${ABANDONED_TRIALS} on-time trials and a late sweep that held.`,
    `- ${NO_WORK_NOT_EVALUABLE}`,
    `- ${IDENTITIES_OPEN}`,
    `- ${SECTION_OPEN}`,
    `- Deadlines: shortened to author ${DRILL_DEADLINES.authorMs} ms and owner ${DRILL_DEADLINES.ownerMs} ms for the drill, written in each record before its run; the real ones are ${REAL_DEADLINES.authorMs} ms and ${REAL_DEADLINES.ownerMs} ms (register D8). An escalation counts at its deadline within ${SWEEP_LAG_MS} ms (the 5 s sweep).`,
    "",
  );
  for (const harness of ["claudeAgent", "codex"] as const) {
    const mine = records.filter((record) => record.harness === harness);
    if (mine.length === 0) continue;
    lines.push(`### ${harness}`, "");
    for (const variant of ["on_time", "late_sweep"] as const) {
      const trials = mine.filter((record) => record.variant === variant);
      if (trials.length === 0) continue;
      const outcomes = trials.map((record) => ({ record, outcome: abandonedOutcome(record) }));
      lines.push(
        `- ${variant}: ${outcomes.filter((each) => each.outcome.passed).length} of ${outcomes.length} trials held what the driver can see${variant === "on_time" ? ` (${ABANDONED_TRIALS} needed)` : " (Fable 03:16 UTC: a late sweep still tells the author first)"}.`,
      );
      for (const { record, outcome } of outcomes) {
        const failed = outcome.holds.filter((each) => !each.ok);
        lines.push(
          `  - ${record.trialId}: ${outcome.passed ? "held" : "**did not hold**"}${failed.length === 0 ? "" : `; failed: ${failed.map((each) => `${each.part} (${each.why})`).join(", ")}`}${record.incomplete === undefined ? "" : `; **collection failed: ${record.incomplete}**`}.`,
        );
      }
    }
    lines.push("");
  }
  lines.push(`Not evaluable yet: ${NOT_EVALUABLE.join("; ")}. No trial is scored.`);
  return lines.join("\n");
}
