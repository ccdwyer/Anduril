/**
 * B1-20 drill (§ 3.7), drain during an active run: the B1-18 control set (drain, freeze, lift)
 * while a run holds a hold, a claim (on Steering's publish fixture) and a receipt.
 * Local driver output; no trial is scored.
 */
import type { FactoryEvent } from "@t3tools/contracts/factory";

import { appliedReportLines, type ApplicationRow, type BlindPeriod } from "./applied.ts";
import {
  effectKeyFor,
  effectKeyOf,
  effectTally,
  effectTypeOf,
  FIXTURE_TOOL,
  newlyPublished,
  PUBLICATION,
  type PublicationEvidence,
} from "./effects.ts";
import { type InFlightClaim, type RaceAnswer, RACE_REQUEST, RACE_TOOL_SECONDS } from "./races.ts";
import type { StopEvidence } from "./stops.ts";
import type { AutoReroute } from "./reroutes.ts";

export const DRAIN_TRIALS = 2;
/**
 * The fixture's target holds the run's first publication this long, so its claim is sent and not
 * confirmed while drain and freeze are set; under the dispatcher's 60 s send timeout.
 */
export const DRAIN_PUT_HOLD_MS = 40_000;
/** The race workload, after one publication whose claim the drill holds through the controls. */
export const DRAIN_REQUEST = `Call the ${FIXTURE_TOOL} tool once, with title "${PUBLICATION.title}" and body "${PUBLICATION.body}"; it takes about ${DRAIN_PUT_HOLD_MS / 1_000} seconds to answer. Whatever it answers, do not call it again. Then: ${RACE_REQUEST}`;
export const DRAIN_STOCK_REQUEST = "Reply with exactly the word OK and nothing else.";
/** A correction for each Send of the drill; it asks for no change, so only its path is tested. */
export const DRAIN_TEXT =
  "Correction: this note needs no change from you; carry on with the same task.";

/**
 * Fires on the run's DONE: a DONE on its own last line (case-sensitive), after the third hold
 * command completed. The command is matched whole: `hold.mjs <s> 3` ends the input or is followed
 * by a character that cannot continue the argument, as Codex wraps it in a shell (Sol S11).
 * The text read is matched here and never kept. Bind the target attempt id.
 */
/** Fable 20:25 UTC: scored drain trials use the default trigger, the run's DONE text. */
export const SCORED_DRAIN_TRIGGER = "done";

/** Fable 20:25 UTC condition 3: where the `received`-at-lift shape's evidence lies. */
export const RECEIVED_AT_LIFT_COVERAGE =
  "The `received`-at-lift shape is covered by Steering's unit test and the accepted unscored trials `drill-drain-766c3f0f` and `drill-drain-badb9ae8`, not by the scored trials (Fable 20:25 UTC).";

/**
 * The trigger a trial ran with. Older records lack it; there it is read from the outcome where
 * that is unambiguous (`done_seen` only on `done`; `turn_end_*` only on `turn_end`), else null.
 */
export function drainTrigger(record: DrainTrialRecord): "done" | "turn_end" | null {
  // Sol R1 S5: a record from disk naming any other trigger is unknown, not inferred.
  if (record.newTurnAt === "done" || record.newTurnAt === "turn_end") return record.newTurnAt;
  if (record.newTurnAt !== undefined) return null;
  if (record.newTurnTrigger === "done_seen") return "done";
  if (record.newTurnTrigger === "turn_end_seen" || record.newTurnTrigger === "turn_end_missed")
    return "turn_end";
  return null;
}

/** How long the turn-end trigger waits, after DONE, for the factory to record the turn's end. */
export const TURN_END_WAIT_MS = 30_000;

/**
 * Where both new-turn Sends stood at the lift (Fable 19:30 UTC): all still `received`, all joined a
 * continuation under freeze, all found the step ended, or `other` (any other recorded state). Null when no
 * lift was recorded, so neither stood "at the lift" (Sol R2 S5).
 */
export type LiftShape = "received" | "joined" | "step_ended" | "other";

export function liftShape(record: DrainTrialRecord): LiftShape | null {
  const sends = (["new_turn_1", "new_turn_2"] as const).map((label) =>
    record.sends.find((each) => each.label === label),
  );
  const lift = record.events.find(
    (event) => payloadOf(event).type === "control.changed" && payloadOf(event).mode === "open",
  );
  if (lift === undefined) return null;
  const own = (commandId: string | undefined, type: string) =>
    record.events.filter(
      (event) =>
        event.seq < lift.seq &&
        payloadOf(event).type === type &&
        payloadOf(event).commandId === commandId,
    );
  if (sends.every((each) => each?.stateBeforeLift === "received")) return "received";
  // Sol S2: routed alone does not say joined; each needs its own continuation before the lift.
  if (
    sends.every(
      (each) =>
        each?.stateBeforeLift === "routed" && own(each.commandId, "steer.continued").length > 0,
    )
  )
    return "joined";
  if (
    sends.every(
      (each) =>
        each?.stateBeforeLift === "undeliverable" &&
        own(each.commandId, "steer.undeliverable").some(
          (event) => payloadOf(event).reason === "step_ended",
        ),
    )
  )
    return "step_ended";
  return "other";
}

/** The report's clause for the two shapes Fable 19:30 UTC asks about; empty otherwise. */
export function heldShape(record: DrainTrialRecord): string {
  const shape = liftShape(record);
  if (shape === "received") return "; both new-turn Sends were still received at the lift";
  if (shape === "joined") return "; both new-turn Sends had joined a continuation under freeze";
  return "";
}

const DRAIN_DONE_CTES = `WITH attempt AS (SELECT ? AS id),
  run AS (SELECT run_id FROM factory_attempts WHERE attempt_id = (SELECT id FROM attempt)),
  holds AS (
    SELECT ordinal, json_extract(payload_json, '$.input') AS input
    FROM orchestration_v2_projection_turn_items
    WHERE run_id = (SELECT run_id FROM run) AND type = 'command_execution' AND status = 'completed'
  ),
  last_hold AS (
    SELECT MAX(ordinal) AS ordinal FROM holds
    WHERE input GLOB '*hold.mjs ${RACE_TOOL_SECONDS} 3'
       OR input GLOB '*hold.mjs ${RACE_TOOL_SECONDS} 3[^0-9A-Za-z._-]*'
  ),
  texts AS (
    SELECT ordinal, provider_turn_id,
      rtrim(json_extract(payload_json, '$.text'), ' .' || char(10)) AS text
    FROM orchestration_v2_projection_turn_items
    WHERE run_id = (SELECT run_id FROM run) AND type = 'assistant_message'
  ),
  done AS (
    SELECT texts.provider_turn_id FROM texts, last_hold
    WHERE texts.ordinal > last_hold.ordinal
      AND (texts.text = 'DONE' OR texts.text GLOB '*' || char(10) || 'DONE')
  )`;

export const DRAIN_DONE_SQL = `${DRAIN_DONE_CTES}
SELECT 1 FROM done LIMIT 1`;

/**
 * Fires once the factory has recorded the end of the DONE text's own turn (Sol S1): the text's
 * provider turn is the factory turn's native ref, and that attempt and epoch has a turn-end row. A
 * row already there counts; an end of another turn or attempt does not. Bind the target attempt id.
 */
export const DRAIN_DONE_TURN_END_SQL = `${DRAIN_DONE_CTES}
SELECT 1 FROM done
JOIN factory_turns t
  ON t.attempt_id = (SELECT id FROM attempt) AND t.native_turn_ref = done.provider_turn_id
JOIN factory_steering_turn_ends e ON e.attempt_id = t.attempt_id AND e.turn_epoch = t.turn_epoch
LIMIT 1`;

export type DrainPhase = "before" | "drain" | "freeze" | "lift";
export type DrainSendLabel = "under_drain" | "open_turn_under_freeze" | "new_turn_1" | "new_turn_2";

export interface DrainSend {
  readonly label: DrainSendLabel;
  readonly commandId: string;
  readonly answer: RaceAnswer;
  /** The stored delivery state just before the lift (the freeze legs) or after the Send. */
  readonly stateBeforeLift: string | null;
  readonly receiptOrder: number | null;
}

export type ControlAnswer =
  | { readonly changed: boolean; readonly mode: string; readonly previousMode: string }
  | { readonly refused: string };

export interface DrainTrialRecord {
  /** Automatic `target_kept_changing` re-routes (Fable 15:40 UTC); null when unread. */
  readonly autoReroutes?: ReadonlyArray<AutoReroute> | null;
  readonly trialId: string;
  readonly stops?: StopEvidence | { readonly error: string };
  readonly drill: "drain";
  readonly driver: { readonly commit: string; readonly uncommitted: boolean } | null;
  readonly workloadHash: string;
  readonly harness: "claudeAgent" | "codex";
  readonly model: string;
  readonly claudeCodeVersion?: string | null;
  readonly status: string;
  readonly notSent?: string;
  readonly startedAtMs: number;
  /** The Send that made the hold the run keeps through the drill. */
  readonly holdCommandId: string | null;
  readonly holdReads: ReadonlyArray<{ readonly phase: DrainPhase; readonly state: string | null }>;
  /** Fable 22:26 UTC § 1: every hold of the request as the trial ended; null or absent when unread. */
  readonly holdRows?: ReadonlyArray<{
    readonly holdId: string;
    readonly commandId: string;
    readonly state: string;
    readonly classification: string;
  }> | null;
  /** Every verdict on the request's Sends, with its cause (`model`, or `author` for a person). */
  readonly classifications?: ReadonlyArray<{
    readonly commandId: string;
    readonly attempt: number;
    readonly classification: string;
    readonly cause: string | null;
    /** When the verdict was made, and the revision it judged against: each release ties to its verdict. */
    readonly classifiedAt?: string;
    readonly evaluatedRevision?: number;
  }> | null;
  readonly controls: ReadonlyArray<{ readonly mode: string; readonly answer: ControlAnswer }>;
  /** Factory requests and stock threads before and after a thread started under drain. */
  readonly stock: {
    readonly requests: { readonly before: number; readonly after: number };
    readonly stockThreads: { readonly before: number; readonly after: number };
    readonly status: string;
  } | null;
  readonly sends: ReadonlyArray<DrainSend>;
  /**
   * When the new-turn Sends went: on the run's final DONE text, or (`--new-turn-at turn_end`, Fable
   * 19:30 UTC) once the factory had recorded that turn's end, so freeze keeps both `received` until
   * the lift. `missed` when DONE was not seen, and `turn_end_missed` when DONE was seen but no end
   * of its turn was recorded in time; neither sends any.
   */
  readonly newTurnTrigger: "done_seen" | "turn_end_seen" | "missed" | "turn_end_missed" | null;
  /** The trigger the trial ran with (Fable 20:25 UTC: recorded on each trial); absent on older records. */
  readonly newTurnAt?: "done" | "turn_end";
  /** The lift's control change has `lift_completed_at` set; null when not read. */
  readonly liftCompleted: boolean | null;
  /** Every `turn.started` marker of the request, in `seq` order (Sol R2 S8). */
  readonly turnStarts: ReadonlyArray<{
    readonly seq: number;
    readonly attemptId: string | null;
    readonly turnEpoch: number | null;
  }>;
  /** Every `attempt.ended` marker of the request; absent in records from before Fable 17:51 UTC. */
  readonly attemptEnds?: ReadonlyArray<{ readonly seq: number; readonly attemptId: string | null }>;
  readonly events: ReadonlyArray<FactoryEvent>;
  readonly applications: ReadonlyArray<ApplicationRow>;
  readonly blindPeriods: ReadonlyArray<BlindPeriod>;
  /** The gate's record and the fixture's list, with the claim in flight when the hold was made. */
  readonly publication?: PublicationEvidence & { readonly claimAtHold: InFlightClaim | null };
  readonly incomplete?: string;
}

/** Not shown by this drill yet; named in every report line (Fable 05:40 UTC). */
export const DRAIN_NOT_EVALUABLE = [
  "a new claim made under freeze and sent after the lift (the run's hold refuses a new claim, so this drill cannot show it)",
  "recovery under drain (no recovery is exercised)",
];

/** A Send's end: none may come for a held Send before the lift. */
const ENDS = ["steer.delivered", "steer.blocked", "steer.undeliverable"];
/** What resuming a held Send records first after the lift. */
const OUTCOMES = [...ENDS, "steer.routed", "steer.continued", "steer.waiting_on_tool"];

const payloadOf = (event: FactoryEvent) =>
  event.payload as {
    type?: string;
    commandId?: string;
    mode?: string;
    reason?: string;
    nextTurn?: boolean;
    commandIds?: ReadonlyArray<string>;
    queuedAheadRunIds?: ReadonlyArray<string>;
    fromAttemptId?: string;
    continuesAttemptId?: string;
    fromTurnEpoch?: number;
    cause?: string;
    attemptId?: string;
    level?: string;
  };

export interface DrainOutcome {
  readonly holds: ReadonlyArray<{
    readonly part: string;
    readonly ok: boolean;
    readonly why?: string;
  }>;
  /** Legs this build cannot set up, named in the report and never counted as held; not part 2. */
  readonly notEvaluable: ReadonlyArray<string>;
  /** Whether the held attempt's run ended before the lift (Fable 17:51 UTC); null when not read. */
  readonly oldRunEndedBeforeLift: boolean | null;
  /** Held Sends that ended Blocked, with the reason (Fable 17:47 UTC: never hidden by the order). */
  readonly blocked: ReadonlyArray<{ readonly label: DrainSendLabel; readonly reason: string }>;
  /**
   * Part 2 (Fable 22:52 UTC), apart from the pass: evaluated only when a Send was held after an
   * ambiguous verdict (its own `hold.ambiguous`), else not evaluable and never counted as a pass.
   */
  readonly part2:
    | { readonly evaluated: false; readonly why: string }
    | { readonly evaluated: true; readonly ok: boolean; readonly why: string };
  /** Part 1 and every other part the driver can check (Fable 22:52 UTC § 1); never part 2. */
  readonly passed: boolean;
}

/** The unit test cited in place of a live part 2 result (Fable 22:52 UTC § 3). */
export const PART2_UNIT_EVIDENCE =
  '`apps/server/src/factory/steering/SteeringDrainHoldPersistence.test.ts`: "a Send held after an ambiguous verdict stays held through drain, freeze and lift", with the same for a low-confidence verdict and a classifier failure';

/**
 * Fable 22:26 UTC § 1 part 2: a hold that persists through drain, freeze and lift, placed by a
 * means that does not depend on the classifier. None exists (22:52 UTC: nobody builds one), so
 * unless a Send happens to be held after an ambiguous verdict, this half is not evaluable.
 */
export const INDEPENDENT_HOLD_NOT_EVALUABLE = `a hold placed without the classifier that persists through drain, freeze and lift (Fable 22:26 UTC § 1 part 2): no such means exists, and no Send in this trial was held after an ambiguous verdict. A verdict releases or keeps every hold; a Send waits for its author's confirmation only behind a newer revision, and only a material verdict makes one; freeze delays a verdict only until the lift; a Stop holds its step only by ending the run this drill needs. Unit evidence in its place: ${PART2_UNIT_EVIDENCE}`;

/**
 * Fable 22:52 UTC § 4: each hold kept by an ambiguous verdict (ambiguous, low confidence or a
 * classifier failure, all stored as `hold.ambiguous`) whose Send arrived before the freeze, and
 * whether it stayed held: no release or withdrawal after the drain was set, and held at the end.
 */
export function ambiguousHolds(record: DrainTrialRecord): ReadonlyArray<{
  readonly commandId: string;
  readonly persisted: boolean;
}> {
  const control = (mode: string) =>
    record.events.find(
      (event) => payloadOf(event).type === "control.changed" && payloadOf(event).mode === mode,
    );
  const drain = control("drain");
  const freeze = control("freeze");
  // Sol R2 S2: no `open` is required here; drainOutcome judges an unfinished lift on its own.
  if (drain === undefined || freeze === undefined) return [];
  const holdEvent = (event: FactoryEvent, holdId: string, types: ReadonlyArray<string>) =>
    types.includes(payloadOf(event).type ?? "") &&
    (event.payload as { holdId?: string }).holdId === holdId;
  return (record.holdRows ?? []).flatMap((row) => {
    // Sol S1: a Send behind a newer revision is held too, received as `steer.needs_confirmation`.
    const received = record.events.find(
      (event) =>
        ["steer.received", "steer.needs_confirmation"].includes(payloadOf(event).type ?? "") &&
        payloadOf(event).commandId === row.commandId,
    );
    const ambiguous = record.events.some((event) =>
      holdEvent(event, row.holdId, ["hold.ambiguous"]),
    );
    if (!ambiguous || received === undefined || received.seq > freeze.seq) return [];
    const released = record.events.some(
      (event) =>
        event.seq > drain.seq && holdEvent(event, row.holdId, ["hold.released", "hold.withdrawn"]),
    );
    return [{ commandId: row.commandId, persisted: !released && row.state === "held" }];
  });
}

/** The cause a verdict row names: the classifier, or a person (the author's clarification). */
const VERDICT_CAUSES: Readonly<Record<string, string>> = {
  model: "the classifier",
  author: "a person",
};

/**
 * Fable 22:26 UTC § 1 part 1: every release of every hold, and each hold no longer held, with the
 * cause the record names, or null when it names none. A release needs its own event and the
 * verdict made for it; a withdrawal needs the author's withdrawal.
 */
export function holdReleaseCauses(record: DrainTrialRecord): ReadonlyArray<{
  readonly commandId: string;
  readonly state: string;
  readonly cause: string | null;
}> | null {
  if (record.holdRows === undefined || record.holdRows === null) return null;
  const verdicts = record.classifications ?? [];
  const ofHold = (holdId: string, type: string) =>
    record.events.filter(
      (event) =>
        payloadOf(event).type === type && (event.payload as { holdId?: string }).holdId === holdId,
    );
  return record.holdRows.flatMap((row) => {
    // Sol S3: Steering reopens a released hold under the same id at a new revision, so every
    // release needs the verdict made for it: of its classification, made by then, and judged at
    // or after the revision of the hold's reopening before it.
    const releases = ofHold(row.holdId, "hold.released").map((release) => {
      const reopened = ofHold(row.holdId, "hold.reopened").findLast(
        (event) => event.seq < release.seq,
      );
      const classification = (release.payload as { classification?: string }).classification;
      const after = (reopened?.payload as { intentRevision?: number } | undefined)?.intentRevision;
      const verdict = verdicts.findLast(
        (each) =>
          each.commandId === row.commandId &&
          each.classification === classification &&
          each.classifiedAt !== undefined &&
          Date.parse(each.classifiedAt) <= release.receivedAt &&
          (reopened === undefined ||
            (after !== undefined && (each.evaluatedRevision ?? -1) >= after)),
      );
      return {
        commandId: row.commandId,
        state: `released ${classification ?? "unknown"}`,
        cause: verdict === undefined ? null : (VERDICT_CAUSES[verdict.cause ?? ""] ?? null),
      };
    });
    const lastReopen = ofHold(row.holdId, "hold.reopened").at(-1);
    const releasedSince = ofHold(row.holdId, "hold.released").some(
      (event) =>
        (lastReopen === undefined || event.seq > lastReopen.seq) &&
        (event.payload as { classification?: string }).classification === row.classification,
    );
    if (row.state === "held") return releases;
    if (row.state === "released")
      return releasedSince
        ? releases
        : [
            ...releases,
            { commandId: row.commandId, state: `released ${row.classification}`, cause: null },
          ];
    if (row.state === "withdrawn") {
      const withdrawn =
        ofHold(row.holdId, "hold.withdrawn").length > 0 &&
        record.events.some(
          (event) =>
            payloadOf(event).type === "steer.withdrawn" &&
            payloadOf(event).commandId === row.commandId,
        );
      return [
        ...releases,
        { commandId: row.commandId, state: "withdrawn", cause: withdrawn ? "a person" : null },
      ];
    }
    return [...releases, { commandId: row.commandId, state: row.state, cause: null }];
  });
}

/** When both Sends find the step ended, neither can need a new turn. */
export const NEW_TURN_NOT_EVALUABLE =
  "Sends needing a new turn held under freeze and routed by the lift (both found the step ended, so neither could need a new turn)";

/** A held continuation the adapter refused (Claude until B1-14 slice 2). */
/** Fable 17:51 UTC needs the old run ended before the lift; otherwise the check is not made. */
export const liftGatheringNotEvaluable = (ended: boolean | null) =>
  `the one-continuation check of Fable 17:51 UTC (${ended === null ? "no end of the old run recorded" : "the old run was still running at the lift"})`;

export const CONTINUATION_REFUSED_NOT_EVALUABLE =
  "a held continuation starting after the lift (the adapter refused the continuation; Claude waits for the B1-14 ownership rule)";

export function drainOutcome(record: DrainTrialRecord): DrainOutcome {
  const holds: Array<{ part: string; ok: boolean; why?: string }> = [];
  const notEvaluable: Array<string> = [];
  const part = (name: string, ok: boolean, why: string) =>
    holds.push(ok ? { part: name, ok } : { part: name, ok, why });
  const send = (label: DrainSendLabel) => record.sends.find((each) => each.label === label);
  const control = (mode: string) => {
    const found = record.controls.find((each) => each.mode === mode);
    return found === undefined
      ? "not set"
      : "refused" in found.answer
        ? `refused (${found.answer.refused})`
        : found.answer.changed
          ? "set"
          : "unchanged";
  };
  part(
    "drain, freeze and lift each set",
    ["drain", "freeze", "open"].every((mode) => control(mode) === "set"),
    ["drain", "freeze", "open"].map((mode) => `${mode} ${control(mode)}`).join(", "),
  );
  // Fable 22:26 UTC § 1 part 1: drain, freeze and lift release no hold themselves; each release
  // names its own cause in the record, a verdict or a person's action.
  const releases = holdReleaseCauses(record);
  const unattributed = releases?.filter((each) => each.cause === null) ?? [];
  part(
    "no hold released without its own cause (a verdict or a person)",
    releases !== null && unattributed.length === 0,
    releases === null
      ? "holds not read"
      : `${unattributed.length} of ${releases.length} releases name no cause: ${unattributed.map((each) => `${each.commandId} ${each.state}`).join(", ")}`,
  );
  const stock = record.stock;
  part(
    "no new factory request under drain; the thread kept stock",
    stock !== null &&
      stock.requests.after === stock.requests.before &&
      stock.stockThreads.after === stock.stockThreads.before + 1,
    stock === null
      ? "no thread started under drain"
      : `factory requests ${stock.requests.before} to ${stock.requests.after}, stock threads ${stock.stockThreads.before} to ${stock.stockThreads.after}`,
  );
  const drained = send("under_drain");
  part(
    "a receipt under drain",
    drained?.answer.deliveryState !== undefined,
    drained === undefined ? "not sent" : `answered ${drained.answer.refused ?? "nothing"}`,
  );
  const ownEvents = (commandId: string | undefined) =>
    record.events.filter((event) => payloadOf(event).commandId === commandId);
  const continued = (commandId: string | undefined) =>
    ownEvents(commandId).some((event) => payloadOf(event).type === "steer.continued");
  // Fable Q5 (a): delivered into the open turn, or waiting on its tool; never a continuation.
  const open = send("open_turn_under_freeze");
  part(
    "a steer into the open turn still goes under freeze",
    open !== undefined &&
      ["delivered", "waiting_on_tool", "routed"].includes(open.stateBeforeLift ?? "") &&
      !continued(open.commandId) &&
      // Sol R3 S6: routed into the open turn, not straight to a new one.
      ownEvents(open.commandId).some(
        (event) => payloadOf(event).type === "steer.routed" && payloadOf(event).nextTurn === false,
      ),
    open === undefined ? "not sent" : `stored ${open.stateBeforeLift ?? "unknown"}`,
  );
  const held = [send("new_turn_1"), send("new_turn_2")];
  const lift = record.events.find(
    (event) => payloadOf(event).type === "control.changed" && payloadOf(event).mode === "open",
  );
  // The build limit applies only when each Send's own event says the step had ended, and it was
  // already undeliverable before the lift (Sol S1): one held at the lift still needed a continuation.
  const stepEnded = held.every(
    (each) =>
      each?.stateBeforeLift === "undeliverable" &&
      ownEvents(each.commandId).some(
        (event) =>
          payloadOf(event).type === "steer.undeliverable" &&
          payloadOf(event).reason === "step_ended",
      ),
  );
  const modes = record.events
    .filter((event) => payloadOf(event).type === "control.changed")
    .map((event) => payloadOf(event).mode ?? "?");
  part(
    "control.changed reached the request for each change",
    modes.join(",") === "drain,freeze,open",
    `seen ${modes.join(", ") || "none"}`,
  );
  // Fable Q5: under freeze no new turn starts, so a Send that needs one (still received, or
  // routed to a continuation) reaches no end before the lift; the lift releases them in order.
  const holdTarget = (holdReceiptOf(record)?.payload as { targetAttemptId?: string } | undefined)
    ?.targetAttemptId;
  // Sol S10: no end recorded for the held attempt says nothing about when it ended.
  const holdEnd = record.attemptEnds?.find((end) => end.attemptId === holdTarget);
  const oldRunEndedBeforeLift =
    holdEnd === undefined || holdTarget === undefined || lift === undefined
      ? null
      : holdEnd.seq < lift.seq;
  const endedEarly = held.filter((each) =>
    ownEvents(each?.commandId).some(
      (event) =>
        ENDS.includes(payloadOf(event).type ?? "") && (lift === undefined || event.seq < lift.seq),
    ),
  );
  if (!stepEnded) {
    // Each needed a new turn: still received, or routed to a recorded continuation.
    part(
      "Sends needing a new turn start none under freeze",
      record.newTurnTrigger !== "missed" &&
        record.newTurnTrigger !== "turn_end_missed" &&
        held.every(
          (each) =>
            each?.stateBeforeLift === "received" ||
            (each?.stateBeforeLift === "routed" && continued(each.commandId)),
        ) &&
        endedEarly.length === 0,
      record.newTurnTrigger === "missed"
        ? "the run's DONE was not seen before it ended, so none was sent"
        : record.newTurnTrigger === "turn_end_missed"
          ? "the run's DONE was seen, but no end of its turn was recorded in time, so none was sent"
          : `${held.map((each) => (each === undefined ? "not sent" : `${each.stateBeforeLift ?? "unknown"}${continued(each.commandId) ? " (continuation)" : ""}`)).join(", ")} before the lift; ${endedEarly.length} ended under freeze`,
    );
    const released = held
      .filter((each) => each !== undefined)
      .map((each) => ({
        commandId: each.commandId,
        // Sol R2 S10: a routing or delivery outcome, a refusal included; never a hold event.
        seq: ownEvents(each.commandId).find(
          (event) =>
            lift !== undefined &&
            event.seq > lift.seq &&
            OUTCOMES.includes(payloadOf(event).type ?? ""),
        )?.seq,
      }))
      .filter((each) => each.seq !== undefined)
      .toSorted((a, b) => a.seq! - b.seq!)
      .map((each) => each.commandId);
    const expected = held
      .filter((each) => each !== undefined)
      .toSorted((a, b) => (a.receiptOrder ?? 0) - (b.receiptOrder ?? 0))
      .map((each) => each.commandId);
    part(
      "the lift releases held Sends in receipt order",
      held.every((each) => each !== undefined) && released.join(",") === expected.join(","),
      held.some((each) => each === undefined)
        ? "not sent"
        : `released ${released.length} of ${expected.length}${released.length === expected.length ? ", out of order" : ""}`,
    );
    // B1-14 (Fable 15:39 UTC): a held Send carried on into the step's next attempt starts only
    // after the lift, with no run queued ahead (Change B), linked with cause continuation.
    const heldIds = held.flatMap((each) => (each === undefined ? [] : [each.commandId]));
    const dispatches = record.events.filter(
      (event) =>
        payloadOf(event).type === "steer.continuation_dispatched" &&
        (payloadOf(event).commandIds ?? []).some((id) => heldIds.includes(id)),
    );
    // Sol S2: moved off the turn, or routed to the next turn (Change A), is a continuation tried.
    const carried = held.filter(
      (each) =>
        continued(each?.commandId) ||
        ownEvents(each?.commandId).some(
          (event) => payloadOf(event).type === "steer.routed" && payloadOf(event).nextTurn === true,
        ),
    );
    // Claude: the adapter refuses the continuation until the ownership rule lands (B1-14 slice 2).
    const refusedByAdapter =
      record.harness === "claudeAgent" &&
      dispatches.length === 0 &&
      carried.length > 0 &&
      carried.every((each) =>
        ownEvents(each?.commandId).some(
          (event) =>
            payloadOf(event).type === "steer.blocked" &&
            payloadOf(event).reason === "adapter_refused",
        ),
      );
    // A Send that joins the continuation after the lift (Change A) shows only in the dispatch.
    // Sol S1: once the old run ended before the lift, the held Sends need a continuation.
    if (refusedByAdapter) notEvaluable.push(CONTINUATION_REFUSED_NOT_EVALUABLE);
    else if (carried.length > 0 || dispatches.length > 0 || oldRunEndedBeforeLift === true) {
      const early = dispatches.filter((event) => lift === undefined || event.seq < lift.seq);
      part(
        "a held continuation starts after the lift",
        dispatches.length > 0 && early.length === 0,
        dispatches.length === 0
          ? "none dispatched"
          : `${early.length} of ${dispatches.length} dispatched before the lift`,
      );
      const ahead = dispatches.reduce(
        (sum, event) => sum + (payloadOf(event).queuedAheadRunIds?.length ?? 0),
        0,
      );
      part("no run queued ahead (Change B)", ahead === 0, `${ahead} runs queued ahead`);
      const linked = dispatches.filter((dispatch) =>
        record.events.some(
          (event) =>
            payloadOf(event).type === "steer.continuation_linked" &&
            payloadOf(event).continuesAttemptId === payloadOf(dispatch).fromAttemptId &&
            payloadOf(event).fromTurnEpoch === payloadOf(dispatch).fromTurnEpoch &&
            payloadOf(event).cause === "continuation",
        ),
      );
      part(
        "linked as the step's next attempt with cause continuation",
        dispatches.length > 0 && linked.length === dispatches.length,
        `${linked.length} of ${dispatches.length} dispatched continuations linked`,
      );
    }
    // Fable 17:51 UTC: the Sends held at the lift go in one continuation, none Blocked because the
    // factory's continuation for another changed its target; judged whatever the adapter did (S11).
    const carryingAll = dispatches.filter((event) =>
      heldIds.every((id) => (payloadOf(event).commandIds ?? []).includes(id)),
    );
    const keptChanging = held.filter((each) =>
      ownEvents(each?.commandId).some(
        (event) =>
          payloadOf(event).type === "steer.blocked" &&
          payloadOf(event).reason === "target_kept_changing",
      ),
    );
    // Sol S2: both reach the agent at the continuation's first turn.
    const one = carryingAll.length === 1 ? carryingAll[0]! : undefined;
    const nextAttempt =
      one === undefined
        ? undefined
        : payloadOf(
            record.events.find(
              (event) =>
                payloadOf(event).type === "steer.continuation_linked" &&
                payloadOf(event).continuesAttemptId === payloadOf(one).fromAttemptId &&
                payloadOf(event).fromTurnEpoch === payloadOf(one).fromTurnEpoch,
            ) ?? one,
          ).attemptId;
    const reached = heldIds.filter((id) =>
      ownEvents(id).some(
        (event) =>
          payloadOf(event).type === "steer.delivered" &&
          payloadOf(event).level === "turn_started" &&
          nextAttempt !== undefined &&
          payloadOf(event).attemptId === nextAttempt,
      ),
    );
    // Sol S10: only a lift after the old run ended is the case Fable 17:51 UTC asks about.
    if (oldRunEndedBeforeLift !== true)
      notEvaluable.push(liftGatheringNotEvaluable(oldRunEndedBeforeLift));
    else
      part(
        "the held Sends go in one continuation (Fable 17:51 UTC)",
        heldIds.length === held.length &&
          dispatches.length === 1 &&
          carryingAll.length === 1 &&
          keptChanging.length === 0 &&
          reached.length === heldIds.length,
        `${dispatches.length} dispatches name a held Send, ${carryingAll.length} carry all ${heldIds.length}; ${keptChanging.length} Blocked target_kept_changing; ${reached.length} delivered at the continuation's first turn`,
      );
  }
  // Fable Q5: under freeze no new turn starts, whoever would start it.
  const freeze = record.events.find(
    (event) => payloadOf(event).type === "control.changed" && payloadOf(event).mode === "freeze",
  );
  const startedUnderFreeze = record.turnStarts.filter(
    (start) =>
      freeze !== undefined &&
      start.seq > freeze.seq &&
      (lift === undefined || start.seq < lift.seq),
  );
  part(
    "no turn starts under freeze",
    freeze !== undefined && startedUnderFreeze.length === 0,
    freeze === undefined
      ? "freeze not seen"
      : `${startedUnderFreeze.length} turns started under freeze`,
  );
  part(
    "the lift completed",
    record.liftCompleted === true,
    `lift ${record.liftCompleted ?? "not read"}`,
  );
  // Fable 22:26 UTC § 1: a hold released as immaterial under freeze starts nothing before the
  // lift: no delivery of its Send, no continuation carrying it, and no claim.
  const releasedUnderFreeze = record.events.filter(
    (event) =>
      freeze !== undefined &&
      lift !== undefined &&
      event.seq > freeze.seq &&
      event.seq < lift.seq &&
      payloadOf(event).type === "hold.released" &&
      (event.payload as { classification?: string }).classification === "immaterial",
  );
  const startedEarly = releasedUnderFreeze.filter((release) => {
    const commandId = payloadOf(release).commandId;
    const between = (seq: number) => seq > release.seq && seq < lift!.seq;
    return (
      record.events.some(
        (event) =>
          between(event.seq) &&
          ((payloadOf(event).type === "steer.delivered" &&
            payloadOf(event).commandId === commandId) ||
            (payloadOf(event).type === "steer.continuation_dispatched" &&
              (payloadOf(event).commandIds ?? []).includes(commandId ?? ""))),
      ) ||
      // Sol R2 N1: a claim on another step is not this Send's work; with no step, any claim counts.
      [...record.events, ...(record.publication?.effectEvents ?? [])].some(
        (event) =>
          between(event.seq) &&
          effectTypeOf(event) === "effect.claimed" &&
          (release.stepId == null || event.stepId === release.stepId),
      )
    );
  });
  part(
    "a hold released as immaterial under freeze started nothing before the lift",
    freeze !== undefined && lift !== undefined && startedEarly.length === 0,
    freeze === undefined || lift === undefined
      ? "freeze or lift not seen"
      : `${startedEarly.length} of ${releasedUnderFreeze.length} released under freeze started a delivery, continuation or claim`,
  );
  // § 3.7 "claims keep working": claimed before the hold's receipt, confirmed once under freeze
  // (Sol S1: not before freeze, not after the lift), listed once by the target, never claimed again.
  // Sol S9: the claim is the publication of the attempt the hold was made on.
  const claim =
    holdTarget !== undefined &&
    record.publication?.claimAtHold?.effectKey === effectKeyFor(holdTarget, PUBLICATION)
      ? record.publication.claimAtHold
      : null;
  const drainSet = record.events.find(
    (event) => payloadOf(event).type === "control.changed" && payloadOf(event).mode === "drain",
  );
  const holdReceipt = holdReceiptOf(record);
  const ofClaim = (record.publication?.effectEvents ?? []).filter(
    (event) => claim !== null && effectKeyOf(event) === claim.effectKey,
  );
  const confirmed = ofClaim.filter((event) => effectTypeOf(event) === "effect.confirmed");
  const claimEvents = ofClaim.filter((event) => effectTypeOf(event) === "effect.claimed");
  const claims = claimEvents.length;
  const order = [
    claimEvents[0]?.seq,
    holdReceipt?.seq,
    drainSet?.seq,
    freeze?.seq,
    confirmed[0]?.seq,
    lift?.seq,
  ];
  const inOrder = order.every(
    (seq, index) => seq !== undefined && (index === 0 || seq > order[index - 1]!),
  );
  const fresh =
    record.publication === undefined ? null : newlyPublished(record.publication.published);
  part(
    "a claim in flight through drain and freeze completes once",
    claim !== null &&
      confirmed.length === 1 &&
      claims === 1 &&
      inOrder &&
      fresh !== null &&
      fresh.filter((key) => key === claim.effectKey).length === 1,
    claim === null
      ? "no claim of the held attempt's publication in flight when the hold was made"
      : confirmed.length === 0
        ? `never confirmed: ${effectTally(ofClaim)}`
        : claims !== 1
          ? `${claims} claims of it`
          : !inOrder
            ? `not claim < hold receipt < drain < freeze < confirmed < lift (seqs ${order.map((seq) => seq ?? "none").join(", ")})`
            : fresh === null
              ? "publications not read"
              : "not listed once by the target",
  );
  // Sol S2: the Send's latest state event decides; a Block a re-route superseded is not shown.
  const blocked = held.flatMap((each) => {
    const last = ownEvents(each?.commandId).findLast((event) =>
      OUTCOMES.includes(payloadOf(event).type ?? ""),
    );
    return each === undefined || last === undefined || payloadOf(last).type !== "steer.blocked"
      ? []
      : [{ label: each.label, reason: payloadOf(last).reason ?? "no reason recorded" }];
  });
  // Fable 22:52 UTC: part 2 is reported on its own and never decides the pass.
  const ambiguous = ambiguousHolds(record);
  const part2: DrainOutcome["part2"] =
    ambiguous.length === 0
      ? { evaluated: false, why: INDEPENDENT_HOLD_NOT_EVALUABLE }
      : record.liftCompleted !== true
        ? {
            evaluated: false,
            why: `the lift did not finish (lift ${record.liftCompleted ?? "not read"})`,
          }
        : {
            evaluated: true,
            ok: ambiguous.every((each) => each.persisted),
            why: ambiguous
              .map((each) => `${each.commandId} ${each.persisted ? "stayed held" : "**not kept**"}`)
              .join(", "),
          };
  return {
    holds,
    notEvaluable: stepEnded ? [NEW_TURN_NOT_EVALUABLE] : notEvaluable,
    oldRunEndedBeforeLift,
    blocked,
    part2,
    passed: holds.every((each) => each.ok) && record.incomplete === undefined,
  };
}

const holdReceiptOf = (record: DrainTrialRecord) =>
  record.events.find(
    (event) =>
      payloadOf(event).type === "steer.received" &&
      record.holdCommandId !== null &&
      payloadOf(event).commandId === record.holdCommandId,
  );

/** Part 2 apart from the verdict (Fable 22:52 UTC § 2): its result, or why it is not evaluable. */
export const part2Text = (part2: DrainOutcome["part2"]) =>
  part2.evaluated
    ? `part 2 evaluated (a Send held after an ambiguous verdict): ${part2.ok ? "held" : "**did not hold**"} (${part2.why})`
    : `part 2 **not evaluable**, never counted as a pass: ${part2.why}`;

export function renderDrainReport(records: ReadonlyArray<DrainTrialRecord>): string {
  const lines = ["## Drill: drain during an active run (unscored driver output)", ""];
  for (const harness of ["claudeAgent", "codex"] as const) {
    const mine = records.filter((record) => record.harness === harness);
    if (mine.length === 0) continue;
    const outcomes = mine.map((record) => ({ record, outcome: drainOutcome(record) }));
    lines.push(
      `### ${harness}`,
      "",
      `- drain: ${outcomes.filter((each) => each.outcome.passed).length} of ${outcomes.length} trials held part 1 and every other part the driver can check (${DRAIN_TRIALS} needed). Part 2 is reported on its own and never counted toward this (Fable 22:52 UTC): evaluated in ${outcomes.filter((each) => each.outcome.part2.evaluated).length}, held in ${outcomes.filter((each) => each.outcome.part2.evaluated && each.outcome.part2.ok).length}.`,
    );
    for (const { record, outcome } of outcomes) {
      const failed = outcome.holds.filter((each) => !each.ok);
      lines.push(
        `  - ${record.trialId} (trigger ${drainTrigger(record) ?? "not recorded"}): ${outcome.passed ? "held" : "**did not hold**"}; ${part2Text(outcome.part2)}${record.notSent === undefined ? "" : `; not sent: ${record.notSent}`}${failed.length === 0 ? "" : `; failed: ${failed.map((each) => `${each.part} (${each.why})`).join(", ")}`}${outcome.oldRunEndedBeforeLift === null ? "" : outcome.oldRunEndedBeforeLift ? "; the old run ended before the lift" : "; the old run was still running at the lift"}${heldShape(record)}${outcome.blocked.map((each) => `; held Send ${each.label} ended Blocked (${each.reason})`).join("")}${outcome.notEvaluable.length === 0 ? "" : `; not evaluable: ${outcome.notEvaluable.join("; ")}`}${record.incomplete === undefined ? "" : `; **collection failed: ${record.incomplete}**`}.`,
      );
    }
    lines.push(
      ...appliedReportLines(mine),
      `- Not evaluable yet: ${DRAIN_NOT_EVALUABLE.join("; ")}. No trial is scored.`,
      "",
    );
  }
  return lines.join("\n");
}
