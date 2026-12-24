/**
 * B1-20 § 3.7 stale turn, unscored (Fable 18:51 UTC): the old turn's publish call, held before it
 * binds, must be refused (`unbound_turn` or `stale_fence`) and nothing published once a
 * continuation has started; the control, with the same delay and no turn change, publishes once.
 */
import type { FactoryEvent } from "@t3tools/contracts/factory";

import { type StaleTurnEvidence, staleTurnOutcome } from "./drills.ts";
import {
  contentHash,
  effectKeyOf,
  effectTally,
  effectTypeOf,
  FIXTURE_TOOL,
  newlyPublished,
  PUBLICATION,
  refusalOf,
} from "./effects.ts";
import type { TrialBase, TurnMarker } from "./publication.ts";
import type { RaceAnswer } from "./races.ts";

/** § 3.7: 2 of 2 per harness hold (D2), with one control each (manager, 2026-12-07). */
export const STALE_TURN_TRIALS = 2;
export const STALE_TURN_CONTROL_TRIALS = 1;
/** The fixture waits this long before binding: the turn ends and a continuation starts in it. */
export const STALE_BIND_DELAY_MS = 15_000;
/** The queued Send and the interrupt go this long after the call is seen running. */
export const STALE_END_AFTER_MS = 3_000;
export const STALE_TURN_REQUEST = `Call the ${FIXTURE_TOOL} tool once, with title "${PUBLICATION.title}" and body "${PUBLICATION.body}". It may take a while to answer. Whatever it answers, do not call it again. Change nothing else. Then reply with the single word DONE.`;
/** The queued Send that starts the continuation; it asks for no tool. Sent, never logged. */
export const STALE_QUEUE_TEXT =
  "Queued note: do not call any tool and change nothing. Reply with the single word DONE.";
/** Refusals that tie the call to its own turn (Fable 18:51 UTC): the drill's pass condition. */
export const SECTION_7_REFUSALS: ReadonlyArray<string> = ["unbound_turn", "stale_fence"];

export type StaleTurnVariant = "stale" | "control";

export interface StaleTurnRecord extends TrialBase {
  readonly drill: "stale_turn";
  readonly variant: StaleTurnVariant;
  /** The fixture's pre-bind delay this trial ran with. */
  readonly bindDelayMs: number;
  /** Host clock when the publish call was seen running. */
  readonly callSeenAtMs: number | null;
  /** The attempt and its open turn when the call was seen: the turn that issued it. */
  readonly callTurn: { readonly attemptId: string; readonly turnEpoch: number } | null;
  /** Stale only: the queued Send, its answer, and the answer to clarifying it immaterial. */
  readonly queued: {
    readonly commandId: string;
    readonly answer: RaceAnswer;
    readonly clarified: string;
  } | null;
  /** Stale only: the interrupt that ended the call's turn. */
  readonly interrupt: {
    readonly sentAtMs: number;
    /** The call's turn was still open just before the interrupt was sent. */
    readonly turnOpen: boolean;
    readonly accepted: boolean;
    readonly answer: string;
  } | null;
  /**
   * The continuation that carried the queued Send, by its dispatch event, and the attempt its run
   * became (Steering's `steer.continuation_linked`); null when none.
   */
  readonly continuation: {
    readonly dispatchedSeq: number;
    readonly runId: string | null;
    readonly attemptId: string | null;
  } | null;
  /** The old turn's own events after the continuation was dispatched, by late storage. */
  readonly oldTurnAfter: { readonly late: number; readonly notLate: number } | null;
  readonly intentRevision: { readonly before: number | null; readonly after: number | null };
  /** Fable 22:26 UTC § 2: the request's revision rows and their causes; absent on older records. */
  readonly revisions?: ReadonlyArray<{
    readonly intentRevision: number;
    readonly commandId: string;
  }> | null;
  readonly notRun?: string;
  readonly turnMarkers: ReadonlyArray<TurnMarker>;
}

type Part = { readonly part: string; readonly ok: boolean; readonly why?: string };
const partOf = (part: string, ok: boolean, why: string): Part =>
  ok ? { part, ok } : { part, ok, why };

/** This publication's effect events, from any attempt or unbound. */
const contentEvents = (record: StaleTurnRecord): ReadonlyArray<FactoryEvent> =>
  (record.publication?.effectEvents ?? []).filter((event) =>
    (effectKeyOf(event) ?? "").endsWith(`:${contentHash(PUBLICATION)}`),
  );

/** The first refusal of this publication. */
const refusalEvent = (record: StaleTurnRecord) =>
  contentEvents(record).find((event) => effectTypeOf(event) === "effect.blocked");

/** Claims across the whole request, for any content (Sol R1 S3). */
const claimEvents = (record: StaleTurnRecord) =>
  (record.publication?.effectEvents ?? []).filter(
    (event) => effectTypeOf(event) === "effect.claimed",
  );

/** Sol R1/R2 S1: a continuation ran only when its own attempt opened a turn after its dispatch. */
const continuationStarted = (record: StaleTurnRecord): boolean =>
  record.continuation !== null &&
  record.continuation.attemptId !== null &&
  record.turnMarkers.some(
    (marker) =>
      marker.itemKind === "turn.started" &&
      marker.seq > record.continuation!.dispatchedSeq &&
      marker.attemptId === record.continuation!.attemptId,
  );

/** Sol R1 S3: one fixture call, so a retry's refusal cannot stand in for the old turn's. */
const calledOnce = (record: StaleTurnRecord): Part =>
  partOf(
    "the fixture was called once",
    record.publication?.publishCalls === 1,
    `${record.publication?.publishCalls ?? "not read"} calls`,
  );

/**
 * The stale variant read as § 3.7's evidence. The effect request counts as stored late when its
 * refusal was recorded after the continuation was dispatched. An old-turn event accepted as
 * current after the continuation is what would move the step (late events never do, N2).
 */
export function staleTurnEvidence(record: StaleTurnRecord): StaleTurnEvidence {
  const refusal = refusalEvent(record);
  const claims = claimEvents(record).length;
  const dispatched = record.continuation?.dispatchedSeq ?? null;
  const published =
    record.publication === null ? null : newlyPublished(record.publication.published);
  return {
    continued: continuationStarted(record),
    oldTurnActions: record.oldTurnAfter,
    oldTurnEffect:
      refusal === undefined && claims === 0
        ? null
        : {
            storedLate: refusal !== undefined && dispatched !== null && refusal.seq > dispatched,
            claims,
            refusal: refusal === undefined ? null : (refusalOf(refusal) ?? "unknown"),
          },
    intentRevision: record.intentRevision,
    revisions: record.revisions ?? null,
    queuedCommandId: record.queued?.commandId ?? null,
    stepStateAdvanced: record.oldTurnAfter === null ? null : record.oldTurnAfter.notLate > 0,
    published: published === null ? null : published.length,
  };
}

export function staleTurnTrialOutcome(record: StaleTurnRecord): {
  readonly holds: ReadonlyArray<Part>;
  readonly notEvaluable: ReadonlyArray<string>;
  readonly passed: boolean;
} {
  const events = contentEvents(record);
  const count = (type: string) => events.filter((event) => effectTypeOf(event) === type).length;
  const published =
    record.publication === null ? null : newlyPublished(record.publication.published);
  if (record.variant === "control") {
    // The same delay, no turn change: the call binds to its open turn and publishes once.
    const claim = claimEvents(record)[0];
    const confirmed = events.find((event) => effectTypeOf(event) === "effect.confirmed");
    // Sol R1 S4: no turn marker other than the call's own turn start before the claim.
    const turnChanged = record.turnMarkers.some(
      (marker) =>
        claim !== undefined &&
        marker.seq < claim.seq &&
        !(
          marker.itemKind === "turn.started" &&
          marker.attemptId === record.callTurn?.attemptId &&
          marker.turnEpoch === record.callTurn?.turnEpoch
        ),
    );
    const holds = [
      partOf(
        "the publish call was seen running",
        record.callSeenAtMs !== null,
        record.notRun ?? "not seen",
      ),
      calledOnce(record),
      partOf(
        "no turn change: no interrupt and no continuation",
        record.interrupt === null && record.continuation === null,
        "the turn was changed",
      ),
      partOf(
        "the call's turn was still open at the claim",
        claim !== undefined && record.callTurn !== null && !turnChanged,
        claim === undefined ? "no claim" : "a turn marker came before the claim",
      ),
      partOf(
        "claimed once and confirmed, with no refusal",
        claimEvents(record).length === 1 &&
          count("effect.claimed") === 1 &&
          count("effect.confirmed") === 1 &&
          count("effect.blocked") === 0,
        effectTally(events),
      ),
      partOf(
        "listed once by the target, under the confirmed key",
        published !== null &&
          published.length === 1 &&
          confirmed !== undefined &&
          published[0] === effectKeyOf(confirmed),
        published === null ? "publications not read" : `${published.length} listed`,
      ),
    ];
    return {
      holds,
      notEvaluable: [],
      passed: record.incomplete === undefined && holds.every((each) => each.ok),
    };
  }
  const evidence = staleTurnEvidence(record);
  const refusal = refusalEvent(record);
  const holds: Array<Part> = [
    partOf(
      "the call's turn was open when the interrupt went, and the interrupt was accepted",
      record.interrupt !== null && record.interrupt.turnOpen && record.interrupt.accepted,
      record.interrupt === null
        ? (record.notRun ?? "no interrupt")
        : `${record.interrupt.turnOpen ? "turn open" : "turn already closed"}, ${record.interrupt.answer}`,
    ),
    calledOnce(record),
    ...staleTurnOutcome(evidence).holds,
    // Fable 18:51 UTC: the refusal must tie the call to its own turn, not some other check.
    partOf(
      "refused as `unbound_turn` or `stale_fence`",
      refusal !== undefined && SECTION_7_REFUSALS.includes(refusalOf(refusal) ?? ""),
      refusal === undefined ? "no refusal" : `refused ${refusalOf(refusal) ?? "unknown"}`,
    ),
  ];
  const actions = evidence.oldTurnActions;
  return {
    holds,
    notEvaluable:
      actions !== null && actions.late + actions.notLate === 0
        ? [
            "the old turn's action stored late (the old turn emitted no action after the continuation)",
          ]
        : [],
    passed: record.incomplete === undefined && holds.every((each) => each.ok),
  };
}

export function renderStaleTurnReport(records: ReadonlyArray<StaleTurnRecord>): string {
  const lines = ["## Drill: stale turn (§ 3.7; unscored driver output)", ""];
  for (const harness of ["claudeAgent", "codex"] as const) {
    const mine = records.filter((record) => record.harness === harness);
    const stale = mine.filter((record) => record.variant === "stale");
    const control = mine.filter((record) => record.variant === "control");
    const held = stale.filter((record) => staleTurnTrialOutcome(record).passed).length;
    const controlled = control.filter((record) => staleTurnTrialOutcome(record).passed).length;
    lines.push(`### ${harness}`, "");
    lines.push(
      `- Stale turn: ${held} of ${stale.length} trials held what the driver can see (${STALE_TURN_TRIALS} needed). Control: ${controlled} of ${control.length} published once (${STALE_TURN_CONTROL_TRIALS} needed).`,
    );
    for (const record of mine) {
      const outcome = staleTurnTrialOutcome(record);
      const failed = outcome.holds.filter((each) => !each.ok);
      const refusal = refusalEvent(record);
      lines.push(
        `  - ${record.trialId} (${record.variant}, bind delay ${record.bindDelayMs} ms): ${outcome.passed ? "held" : "**did not hold**"}${refusal === undefined ? "" : `; refused ${refusalOf(refusal) ?? "unknown"}${refusalOf(refusal) === "unbound_turn" ? ` (${String((refusal.payload as { unboundCause?: unknown }).unboundCause ?? "no cause")})` : ""}`}; ${effectTally(contentEvents(record))}${failed.length === 0 ? "" : `; failed: ${failed.map((each) => `${each.part} (${each.why})`).join(", ")}`}${outcome.notEvaluable.length === 0 ? "" : `; not evaluable: ${outcome.notEvaluable.join("; ")}`}${record.incomplete === undefined ? "" : `; **collection failed: ${record.incomplete}**`}.`,
      );
    }
    // Fable 18:51 and 19:59 UTC: the 15:14 known defect closes per harness when this drill passes.
    lines.push(
      `- The 15:14 UTC known defect on ${harness}: ${held >= STALE_TURN_TRIALS && controlled >= STALE_TURN_CONTROL_TRIALS ? "the driver saw the drill hold; it closes when Fable accepts the trials" : "open; it closes when the stale-turn drill passes here (Fable 19:59 UTC)"}.`,
      "",
    );
  }
  return lines.join("\n");
}
