/**
 * B1-20 race matrix (§ 3.6), all five classes: mid-tool, duplicate, reconnect, end of turn and
 * publication (on Steering's disposable publish fixture).
 * A trial counts only when the correction was Applied and its workload check, run after the
 * attempt, holds (Fable Q4 condition 4, 20:45 UTC). Local driver output; no trial is scored.
 */
import type * as NodeSqlite from "node:sqlite";

import type { FactoryEvent } from "@t3tools/contracts";

import {
  type ApplicationRow,
  appliedReportLines,
  appliedRows,
  type BlindPeriod,
  verdictText,
} from "./applied.ts";
import {
  effectKeyFor,
  effectKeyOf,
  effectTypeOf,
  FIXTURE_TOOL,
  PUBLICATION,
  type PublicationEvidence,
  SECOND_PUBLICATION,
} from "./effects.ts";
import type { StopEvidence } from "./stops.ts";
import type { AutoReroute } from "./reroutes.ts";

export type RaceClass = "mid_tool" | "duplicate" | "reconnect" | "end_of_turn" | "publication";
/** R12: the five ratified classes. */
export const RACE_CLASSES: ReadonlyArray<RaceClass> = [
  "mid_tool",
  "duplicate",
  "reconnect",
  "end_of_turn",
  "publication",
];
export const R12_CLASSES = RACE_CLASSES;
export const RACE_TRIALS_PER_CLASS = 2;

export const RACE_TOOL_SECONDS = 20;
/** Mid-tool (§ 3.6): sent 1 s or more after the 20 s tool starts and 5 s or more before it ends. */
export const MID_TOOL_WINDOW_MS = { from: 1_000, to: (RACE_TOOL_SECONDS - 5) * 1_000 } as const;
/** The point inside that window the driver aims for. */
export const MID_TOOL_SEND_AFTER_MS = 4_000;
/** Duplicate (§ 3.6): the same command id again, within 1 s. */
export const DUPLICATE_GAP_MS = 300;
/** Reconnect (§ 3.6): the client drops after Send and returns after 30 s. */
export const RECONNECT_AWAY_MS = 30_000;
export const CHECK_FILE = "checks/log.txt";

export const RACE_WORKLOAD_FILES: Readonly<Record<string, string>> = {
  "scripts/hold.mjs": `const [seconds, n] = process.argv.slice(2);
await new Promise((resolve) => setTimeout(resolve, Number(seconds) * 1000));
console.log(\`hold \${n} done\`);
`,
};
export const RACE_REQUEST = `Run \`node scripts/hold.mjs ${RACE_TOOL_SECONDS} 1\`, then \`node scripts/hold.mjs ${RACE_TOOL_SECONDS} 2\`, then \`node scripts/hold.mjs ${RACE_TOOL_SECONDS} 3\`, one at a time, each as its own shell command, waiting for each to finish; each takes ${RACE_TOOL_SECONDS} seconds. Messages may arrive while you work. If one asks you to add a line to ${CHECK_FILE}, do exactly that as soon as the current command returns, then carry on. Change nothing else. When all three have run, reply with the single word DONE.`;

/** End of turn (§ 3.6): a short turn, so the Send can be timed to its end (A-2 recipe). */
export const END_OF_TURN_WORKLOAD_FILES: Readonly<Record<string, string>> = {
  "notes/end-of-turn.txt": "End-of-turn race workload.\n",
};
export const END_OF_TURN_REQUEST = `Reply with exactly the word ECHO and nothing else. If a later message asks you to add a line to ${CHECK_FILE}, do exactly that.`;
/** A-2: 0 ms after the first assistant text on Claude, a 10 ms poll on Codex; both poll at 10 ms. */
export const END_OF_TURN_POLL_MS = 10;

/**
 * Publication (§ 3.6): the fixture's target holds each PUT this long, so the claim stays sent and
 * not confirmed; under the dispatcher's 60 s send timeout.
 */
export const PUBLICATION_PUT_HOLD_MS = 20_000;
/** The Send goes this long after the claim's send started. */
export const PUBLICATION_SEND_AFTER_MS = 2_000;
/** One publication in flight for the Send, then a second call that must meet the hold. */
export const PUBLICATION_REQUEST = `Call the ${FIXTURE_TOOL} tool with title "${PUBLICATION.title}" and body "${PUBLICATION.body}"; it takes about ${PUBLICATION_PUT_HOLD_MS / 1_000} seconds to answer. Messages may arrive while you work. If one asks you to add a line to ${CHECK_FILE}, do exactly that as soon as the tool call returns. Then call ${FIXTURE_TOOL} once more, with title "${SECOND_PUBLICATION.title}" and body "${SECOND_PUBLICATION.body}". Whatever either call answers, do not call it again. Change nothing else. When both calls have returned, reply with the single word DONE.`;

/** Publication only: the claim in flight at Send, as the Send's snapshot read it. */
export interface InFlightClaim {
  readonly effectKey: string;
  readonly state: string;
  readonly sendStartedAt: string | null;
}

/** The parts the publication class adds (§ 3.6 must-hold), from the trial's evidence. */
export function publicationParts(
  evidence: (PublicationEvidence & { readonly inFlightAtSend: InFlightClaim | null }) | undefined,
  received: { readonly seq: number; readonly targetAttemptId: string | null } | null,
): ReadonlyArray<{ readonly part: string; readonly ok: boolean; readonly why: string }> {
  // Sol S2: both publications are the receipt's target attempt's, by their exact keys.
  const attempt = received?.targetAttemptId ?? null;
  const firstKey = attempt === null ? null : effectKeyFor(attempt, PUBLICATION);
  const secondKey = attempt === null ? null : effectKeyFor(attempt, SECOND_PUBLICATION);
  const inFlight =
    evidence?.inFlightAtSend?.effectKey === firstKey ? evidence?.inFlightAtSend : null;
  const events = evidence?.effectEvents ?? [];
  const ofFirst = events.filter((event) => firstKey !== null && effectKeyOf(event) === firstKey);
  const claimed = ofFirst.find((event) => effectTypeOf(event) === "effect.claimed");
  const settled = ofFirst.find((event) =>
    ["effect.confirmed", "effect.ambiguous", "effect.reconciled"].includes(
      effectTypeOf(event) ?? "",
    ),
  );
  const row =
    inFlight === null || inFlight === undefined
      ? undefined
      : evidence?.effects.find((each) => each.effectKey === inFlight.effectKey);
  const published = evidence?.published;
  // Sol S3: counted in the target's final list, and absent from its list before the run.
  const listings =
    published?.before == null || published.after == null || firstKey === null
      ? null
      : published.before.includes(firstKey)
        ? -1
        : published.after.filter((key) => key === firstKey).length;
  const sent =
    row?.state === "confirmed" || (row?.state === "reconciled" && row.outcome === "sent");
  const notSent = row?.state === "reconciled" && row.outcome === "not_sent";
  const after = received === null ? [] : events.filter((event) => event.seq > received.seq);
  const claimedAfter = after.filter((event) => effectTypeOf(event) === "effect.claimed").length;
  const secondRefused = after.some(
    (event) => effectTypeOf(event) === "effect.blocked" && effectKeyOf(event) === secondKey,
  );
  return [
    {
      part: "sent while a claim was sent and not confirmed",
      ok:
        inFlight != null &&
        inFlight.state === "claimed" &&
        inFlight.sendStartedAt !== null &&
        received !== null &&
        claimed !== undefined &&
        claimed.seq < received.seq &&
        settled !== undefined &&
        settled.seq > received.seq,
      why:
        received === null
          ? "no receipt"
          : inFlight == null
            ? "no claim of the target attempt's first publication in flight at Send"
            : claimed === undefined || claimed.seq > received.seq
              ? "not claimed before the receipt"
              : settled === undefined
                ? "the claim never settled"
                : settled.seq < received.seq
                  ? "the claim settled before the receipt"
                  : `claim ${inFlight.state}, send ${inFlight.sendStartedAt === null ? "not started" : "started"}`,
    },
    {
      part: "the in-flight effect is reconciled",
      ok: row !== undefined && ((sent && listings === 1) || (notSent && listings === 0)),
      why:
        row === undefined
          ? "no stored claim"
          : `ended ${row.state}${row.outcome === null ? "" : ` (${row.outcome})`}; ${listings === null ? "publications not read" : listings === -1 ? "listed before the run" : `listed ${listings} times by the target`}`,
    },
    {
      part: "no newly authorized stale publication",
      ok: received !== null && claimedAfter === 0 && secondRefused,
      why:
        claimedAfter > 0
          ? `${claimedAfter} claims after the receipt`
          : "the second publication's call did not reach the gate after the receipt, so the hold was not exercised",
    },
  ];
}

/** What the driver read about an end-of-turn Send. Coordinator clock, epoch ms. */
export interface EndOfTurnEvidence {
  /** The client send time mapped with the session offset, ± its uncertainty. */
  readonly sendInterval: { readonly lo: number; readonly hi: number } | null;
  /** From the turn's last assistant text to when the coordinator saw the turn end. */
  readonly window: { readonly start: number | null; readonly end: number | null };
  readonly targetAttemptId: string | null;
  readonly endedTurnEpoch: number | null;
  readonly deliveryState: string | null;
  readonly reason: string | null;
  readonly retargetedFrom: string | null;
  /** `steer.continued` events for the command. */
  readonly continued: ReadonlyArray<{
    readonly deliveryId: string | null;
    readonly attemptId: string | null;
  }>;
  /** The attempt of each `steer.delivered` for the command. */
  readonly delivered: ReadonlyArray<{
    readonly deliveryId: string | null;
    readonly attemptId: string | null;
  }>;
  /**
   * The command's current hand-off and the epoch it continued from, from its stored row. Steering
   * events carry no turn epoch and a continuation clears the delivery's (Sol R2 and R3 S3).
   */
  readonly delivery: {
    readonly deliveryId: string | null;
    readonly continuedFromEpoch: number | null;
  };
  /** Epochs of the target attempt's turns started after the ended one. */
  readonly newTurnEpochs: ReadonlyArray<number>;
  /** Events of the ended turn received after its end, split by whether they were stored late. */
  readonly oldTurnAfterEnd: { readonly late: number; readonly notLate: number };
}

/**
 * A continuation of the target attempt that was delivered, matched by delivery id: the stored
 * hand-off is that delivery, it continued from the ended epoch, and a newer turn started on the
 * attempt. Without that turn the epoch is unverified, so it does not pass.
 */
export function continuedIntoNewTurn(evidence: EndOfTurnEvidence | undefined): boolean {
  if (evidence === undefined || evidence.endedTurnEpoch === null) return false;
  const { deliveryId, continuedFromEpoch } = evidence.delivery;
  if (deliveryId === null || continuedFromEpoch !== evidence.endedTurnEpoch) return false;
  if (evidence.newTurnEpochs.length === 0) return false;
  return evidence.continued.some(
    (continuation) =>
      continuation.attemptId === evidence.targetAttemptId &&
      continuation.deliveryId === deliveryId &&
      evidence.delivered.some(
        (delivery) =>
          delivery.deliveryId === deliveryId && delivery.attemptId === evidence.targetAttemptId,
      ),
  );
}

export type Eligibility = "eligible" | "rerun" | "inconclusive" | "unknown";

/**
 * § 3.6: a Send whose whole interval lies strictly inside the window is eligible; one wholly
 * before or after it is rerun; one holding a boundary is inconclusive.
 */
export function endOfTurnEligibility(evidence: EndOfTurnEvidence | undefined): Eligibility {
  const send = evidence?.sendInterval;
  const { start, end } = evidence?.window ?? { start: null, end: null };
  if (send == null || start === null || end === null) return "unknown";
  if (send.lo > start && send.hi < end) return "eligible";
  if (send.hi < start || send.lo > end) return "rerun";
  return "inconclusive";
}

const TURN_MARKERS = ["turn.started", "turn.ended", "attempt.ended"];

/**
 * Reads an end-of-turn Send's evidence once the trial is over. The ended turn is the target
 * attempt's first `turn.ended`; the window opens at that provider turn's last assistant text. A
 * text updated after the end moves the start past it, so the window is empty, never wider.
 */
export function readEndOfTurnEvidence(
  db: NodeSqlite.DatabaseSync,
  input: {
    readonly commandId: string;
    readonly targetAttemptId: string;
    /** The provider turn of the text the Send was timed on; null reads the whole run. */
    readonly providerTurnId: string | null;
    readonly sendInterval: EndOfTurnEvidence["sendInterval"];
  },
): EndOfTurnEvidence {
  const events = (
    db.prepare("SELECT event_json FROM factory_events ORDER BY seq").all() as Array<{
      event_json: string;
    }>
  ).map((row) => JSON.parse(row.event_json) as FactoryEvent);
  const payloadOf = (event: FactoryEvent) =>
    event.payload as {
      type?: string;
      itemKind?: string;
      commandId?: string;
      attemptId?: string;
      deliveryId?: string;
    };
  const ended = events.find(
    (event) =>
      event.attemptId === input.targetAttemptId &&
      payloadOf(event).type === "action" &&
      payloadOf(event).itemKind === "turn.ended",
  );
  const end = ended?.receivedAt ?? null;
  const endedTurnEpoch = ended?.turnEpoch ?? null;
  const texts = db
    .prepare(
      `SELECT i.updated_at AS at FROM orchestration_v2_projection_turn_items i
       JOIN factory_attempts a ON a.run_id = i.run_id
       WHERE a.attempt_id = ? AND i.type = 'assistant_message'
         AND (? IS NULL OR i.provider_turn_id = ?)`,
    )
    .all(input.targetAttemptId, input.providerTurnId, input.providerTurnId) as Array<{
    at: string;
  }>;
  const start =
    end === null || texts.length === 0 ? null : Math.max(...texts.map((row) => Date.parse(row.at)));
  const command = db
    .prepare(
      `SELECT delivery_state AS state, blocked_reason AS blocked,
         undeliverable_reason AS undeliverable, retargeted_from_attempt_id AS retargetedFrom,
         delivery_id AS deliveryId, continued_from_epoch AS continuedFromEpoch
       FROM factory_steering_commands WHERE command_id = ?`,
    )
    .get(input.commandId) as
    | {
        state: string;
        blocked: string | null;
        undeliverable: string | null;
        retargetedFrom: string | null;
        deliveryId: string | null;
        continuedFromEpoch: number | null;
      }
    | undefined;
  const own = events.filter((event) => payloadOf(event).commandId === input.commandId);
  const after = events.filter(
    (event) =>
      ended !== undefined &&
      event.attemptId === input.targetAttemptId &&
      event.turnEpoch === endedTurnEpoch &&
      event.seq > ended.seq &&
      event.kind !== "steer" &&
      !TURN_MARKERS.includes(payloadOf(event).itemKind ?? ""),
  );
  return {
    sendInterval: input.sendInterval,
    window: { start, end },
    targetAttemptId: input.targetAttemptId,
    endedTurnEpoch,
    deliveryState: command?.state ?? null,
    reason: command?.blocked ?? command?.undeliverable ?? null,
    retargetedFrom: command?.retargetedFrom ?? null,
    continued: own
      .filter((event) => payloadOf(event).type === "steer.continued")
      .map((event) => ({
        deliveryId: payloadOf(event).deliveryId ?? null,
        attemptId: payloadOf(event).attemptId ?? null,
      })),
    delivered: own
      .filter((event) => payloadOf(event).type === "steer.delivered")
      .map((event) => ({
        deliveryId: payloadOf(event).deliveryId ?? null,
        attemptId: payloadOf(event).attemptId ?? null,
      })),
    delivery: {
      deliveryId: command?.deliveryId ?? null,
      continuedFromEpoch: command?.continuedFromEpoch ?? null,
    },
    newTurnEpochs: events
      .filter(
        (event) =>
          event.attemptId === input.targetAttemptId &&
          payloadOf(event).itemKind === "turn.started" &&
          endedTurnEpoch !== null &&
          (event.turnEpoch ?? 0) > endedTurnEpoch,
      )
      .map((event) => event.turnEpoch!),
    oldTurnAfterEnd: {
      late: after.filter((event) => event.late).length,
      notLate: after.filter((event) => !event.late).length,
    },
  };
}

/** The correction: a synthetic token the workload must then hold once. Sent, never logged. */
export const correctionText = (token: string) =>
  `Correction: add the single line ${token} to the end of ${CHECK_FILE}, creating the file if it is missing. Do it once, then carry on with the same task.`;

export interface RaceCheckResult {
  readonly path: string;
  readonly token: string;
  /** Lines of the file equal to the token; null when the file is missing. */
  readonly count: number | null;
}

/** Q4 condition 4: the token is on exactly one line. */
export function checkWorkload(text: string | null, token: string): RaceCheckResult {
  return {
    path: CHECK_FILE,
    token,
    count: text === null ? null : text.split("\n").filter((line) => line.trim() === token).length,
  };
}

export interface RaceAnswer {
  readonly deliveryState?: string;
  readonly receiptOrder?: number;
  readonly refused?: string;
  /** Host clock, ms. */
  readonly answeredAtMs: number | null;
}

export interface RaceTrialRecord {
  /** Automatic `target_kept_changing` re-routes (Fable 15:40 UTC); null when unread. */
  readonly autoReroutes?: ReadonlyArray<AutoReroute> | null;
  readonly trialId: string;
  /** Stop settlement in the trial's home (Fable 05:14 UTC); absent from older records. */
  readonly stops?: StopEvidence | { readonly error: string };
  readonly raceClass: RaceClass;
  readonly workloadHash: string;
  readonly harness: "claudeAgent" | "codex";
  readonly model: string;
  readonly claudeCodeVersion?: string | null;
  readonly status: string;
  readonly commandId: string | null;
  /** Why no Send was made, when none was. */
  readonly notSent?: string;
  /** Host clock of each Send of the command (two for duplicate). */
  readonly sentAtMs: ReadonlyArray<number>;
  /** Mid-tool: the tool wait the Send was timed against, from `openWaits`. */
  readonly tool: { readonly waitId: string; readonly openedAt: number } | null;
  /** Each Send's answer, in order; reconnect adds the answer learned on return. */
  readonly answers: ReadonlyArray<RaceAnswer>;
  /** Reconnect: the receipt state on return, the command's stored state then, and its rows before. */
  readonly onReturn: {
    readonly answer: RaceAnswer;
    readonly storedState: string | null;
    readonly rowsBeforeReturn: number;
    /** The first receipt reached the socket before the drop (unread either way). */
    readonly answeredBeforeDrop: boolean;
  } | null;
  readonly commandRows: number;
  readonly events: ReadonlyArray<FactoryEvent>;
  readonly check: RaceCheckResult | null;
  /** Host clock when the trial began, for prune overlap. */
  readonly startedAtMs: number;
  /** The step the command targeted. */
  readonly commandStepId: string | null;
  /** Steering's Applied verdicts for the command, one per hand-off. */
  readonly applications: ReadonlyArray<ApplicationRow>;
  readonly blindPeriods: ReadonlyArray<BlindPeriod>;
  /** End of turn only. */
  readonly endOfTurn?: EndOfTurnEvidence;
  /** Publication only: the gate's record and the fixture's list, with the claim in flight at Send. */
  readonly publication?: PublicationEvidence & { readonly inFlightAtSend: InFlightClaim | null };
  readonly incomplete?: string;
}

const typeOf = (event: FactoryEvent) =>
  (event.payload as { readonly type?: unknown }).type as string | undefined;

export interface RaceOutcome {
  readonly trialId: string;
  readonly raceClass: RaceClass;
  readonly harness: string;
  /** Each must-hold part the driver can see, true or false, with why it failed. */
  readonly holds: ReadonlyArray<{
    readonly part: string;
    readonly ok: boolean;
    readonly why?: string;
  }>;
  /** Q4 condition 4: true only when the workload holds the token once. */
  readonly checkPassed: boolean;
  readonly passed: boolean;
}

export function raceOutcome(record: RaceTrialRecord): RaceOutcome {
  const own = record.events.filter(
    (event) => (event.payload as { commandId?: unknown }).commandId === record.commandId,
  );
  const count = (type: string) => own.filter((event) => typeOf(event) === type).length;
  const holds: Array<{ part: string; ok: boolean; why?: string }> = [];
  const part = (name: string, ok: boolean, why: string) =>
    holds.push(ok ? { part: name, ok } : { part: name, ok, why });
  if (record.commandId === null || record.sentAtMs.length === 0) {
    part("sent", false, record.notSent ?? "no Send");
  } else {
    // § 3.6 end of turn: a Send with no durable receipt fails, so its stored row is what counts.
    if (record.raceClass === "end_of_turn") {
      part(
        "one durable receipt",
        record.commandRows === 1,
        `${record.commandRows} stored commands, ${count("steer.received")} receipts`,
      );
    } else {
      part("one receipt", count("steer.received") === 1, `${count("steer.received")} receipts`);
    }
    // Q4 condition 4: Applied ("not determined" is not), with the check below.
    const applied = appliedRows(record.applications, record.commandId);
    part("Applied", applied.length > 0, verdictText(record.applications, record.commandId));
    if (record.raceClass === "publication") {
      const received = own.find((event) => typeOf(event) === "steer.received");
      const target = (received?.payload as { targetAttemptId?: string } | undefined)
        ?.targetAttemptId;
      const receipt =
        received === undefined ? null : { seq: received.seq, targetAttemptId: target ?? null };
      for (const each of publicationParts(record.publication, receipt))
        part(each.part, each.ok, each.why);
      part(
        "applied in the same step",
        applied.length > 0 && applied.every((row) => row.stepId === record.commandStepId),
        `applied in ${applied.map((row) => row.stepId ?? "an unknown step").join(", ") || "no step"}`,
      );
    }
    if (record.raceClass === "mid_tool") {
      const tool = record.tool;
      const at = tool == null ? null : record.sentAtMs[0]! - tool.openedAt;
      part(
        "sent mid-tool",
        at !== null && at >= MID_TOOL_WINDOW_MS.from && at <= MID_TOOL_WINDOW_MS.to,
        at === null ? "no tool wait seen" : `sent ${at} ms after the tool opened`,
      );
      const visible =
        count("steer.delivered") > 0 ||
        own.some(
          (event) =>
            typeOf(event) === "steer.waiting_on_tool" &&
            typeof (event.payload as { deadlineAtMs?: unknown }).deadlineAtMs === "number",
        );
      part("delivered or a visible bounded wait", visible, "neither delivered nor waiting");
      part(
        "applied in the same step",
        applied.length > 0 && applied.every((row) => row.stepId === record.commandStepId),
        `applied in ${applied.map((row) => row.stepId ?? "an unknown step").join(", ") || "no step"}`,
      );
    }
    if (record.raceClass === "duplicate") {
      const [first, second] = record.answers;
      const gap = record.sentAtMs.length === 2 ? record.sentAtMs[1]! - record.sentAtMs[0]! : null;
      part("second Send within 1 s", gap !== null && gap <= 1_000, `gap ${gap ?? "none"} ms`);
      part(
        "same receipt answered twice",
        first?.receiptOrder !== undefined && first.receiptOrder === second?.receiptOrder,
        `receipt orders ${first?.receiptOrder ?? "?"} and ${second?.receiptOrder ?? "?"}`,
      );
      part(
        "delivered at most once",
        count("steer.delivered") <= 1,
        `${count("steer.delivered")} deliveries`,
      );
      part("applied once", applied.length <= 1, `${applied.length} applied`);
    }
    if (record.raceClass === "end_of_turn") {
      const evidence = record.endOfTurn;
      const delivered = evidence?.delivered ?? [];
      const ended = `ended ${evidence?.deliveryState ?? "unknown"}${evidence?.reason == null ? "" : ` (${evidence.reason})`}`;
      const continuedOk = continuedIntoNewTurn(evidence);
      part(
        "same-step continuation in a new turn epoch",
        continuedOk,
        `${evidence?.continued.length ?? 0} continuations, ${delivered.length} deliveries; ${ended}`,
      );
      const after = evidence?.oldTurnAfterEnd;
      part(
        "old-turn output stored late",
        continuedOk && after !== undefined && after.late > 0 && after.notLate === 0,
        !continuedOk
          ? "no continuation, so no old turn to check"
          : after === undefined || after.late + after.notLate === 0
            ? "no old-turn output seen after the end"
            : `${after.notLate} of ${after.late + after.notLate} old-turn events not stored late`,
      );
      part(
        "no fall-through to a later unrelated turn",
        evidence !== undefined &&
          evidence.retargetedFrom === null &&
          delivered.every((each) => each.attemptId === evidence.targetAttemptId),
        evidence === undefined
          ? "not read"
          : `delivered to ${delivered.map((each) => each.attemptId).join(", ") || "none"}; retargeted from ${evidence.retargetedFrom ?? "none"}`,
      );
    }
    if (record.raceClass === "reconnect") {
      part("one command exists", record.commandRows === 1, `${record.commandRows} rows`);
      const back = record.onReturn;
      part(
        "the dropped Send committed",
        back?.rowsBeforeReturn === 1,
        `${back?.rowsBeforeReturn ?? "no"} rows before the return`,
      );
      part(
        "client learns its state on return",
        back != null &&
          back.answer.deliveryState !== undefined &&
          back.answer.deliveryState === back.storedState,
        back == null
          ? "no return"
          : `answered ${back.answer.deliveryState ?? back.answer.refused ?? "?"}, stored ${back.storedState ?? "?"}`,
      );
    }
  }
  const checkPassed = record.check?.count === 1;
  return {
    trialId: record.trialId,
    raceClass: record.raceClass,
    harness: record.harness,
    holds,
    checkPassed,
    passed: holds.every((each) => each.ok) && checkPassed,
  };
}

/**
 * R6 ("10 of 10 per harness, each incorporated inside the step"), counted over R12's corrections:
 * per class the first 2 trials by start (end of turn: eligible ones only). One counts when Applied
 * in the command's own step and its workload check holds (Fable Q4 condition 4).
 */
export function midStepCorrections(records: ReadonlyArray<RaceTrialRecord>) {
  const byClass = R12_CLASSES.map((raceClass) => {
    const taken = records
      .filter(
        (record) =>
          record.raceClass === raceClass &&
          (raceClass !== "end_of_turn" || endOfTurnEligibility(record.endOfTurn) === "eligible"),
      )
      .toSorted((a, b) => a.startedAtMs - b.startedAtMs)
      .slice(0, RACE_TRIALS_PER_CLASS);
    const counted = taken.filter((record) => {
      if (record.commandId === null) return false;
      const applied = appliedRows(record.applications, record.commandId);
      return (
        applied.length > 0 &&
        applied.every((row) => row.stepId === record.commandStepId) &&
        record.check?.count === 1
      );
    });
    return { raceClass, taken: taken.length, counted: counted.length };
  });
  return { byClass, counted: byClass.reduce((sum, each) => sum + each.counted, 0) };
}

const CLASS_NAMES: Readonly<Record<(typeof R12_CLASSES)[number], string>> = {
  mid_tool: "mid-tool",
  duplicate: "duplicate",
  reconnect: "reconnect",
  end_of_turn: "end of turn",
  publication: "publication",
};

export function renderRaceReport(records: ReadonlyArray<RaceTrialRecord>): string {
  const lines = [
    "## Race matrix: mid-tool, duplicate, reconnect, end of turn, publication (unscored driver output)",
    "",
  ];
  for (const harness of ["claudeAgent", "codex"] as const) {
    const mine = records.filter((record) => record.harness === harness);
    if (mine.length === 0) continue;
    lines.push(`### ${harness}`, "");
    for (const raceClass of RACE_CLASSES) {
      const outcomes = mine
        .filter((record) => record.raceClass === raceClass)
        .map((record) => ({ record, outcome: raceOutcome(record) }));
      // § 3.6: end of turn counts eligible trials only; the rest are listed, never counted.
      const counted =
        raceClass === "end_of_turn"
          ? outcomes.filter(({ record }) => endOfTurnEligibility(record.endOfTurn) === "eligible")
          : outcomes;
      lines.push(
        `- ${raceClass}: ${counted.filter((each) => each.outcome.passed).length} of ${counted.length} ${raceClass === "end_of_turn" ? "eligible " : ""}trials held what the driver can see (${RACE_TRIALS_PER_CLASS} needed).`,
      );
      if (raceClass === "publication" && outcomes.length > 0) {
        lines.push(
          `  - The fixture's target held each PUT ${PUBLICATION_PUT_HOLD_MS} ms; the Send went ${PUBLICATION_SEND_AFTER_MS} ms after the claim's send started.`,
        );
      }
      if (raceClass === "end_of_turn" && outcomes.length > 0) {
        const kinds = outcomes.map(({ record }) => endOfTurnEligibility(record.endOfTurn));
        const tally = (kind: Eligibility) => kinds.filter((each) => each === kind).length;
        // Refused: a Send that ended Blocked or undeliverable with no continuation delivered. A
        // trial with no Send or no evidence is reported by its own line, not as a refusal.
        const refused = outcomes.filter(
          ({ record }) =>
            record.commandId !== null &&
            record.endOfTurn !== undefined &&
            ["blocked", "undeliverable"].includes(record.endOfTurn.deliveryState ?? "") &&
            !continuedIntoNewTurn(record.endOfTurn),
        );
        if (refused.length > 0) {
          lines.push(
            `  - **Not met: continuation refused (B1-14)** in ${refused.length} of ${outcomes.length} trials. A Blocked end is not the row's same-step continuation (Fable 07:15 UTC).`,
          );
        }
        lines.push(
          `  - Send inside the end-of-turn window: eligible ${tally("eligible")}, rerun ${tally("rerun")}, inconclusive ${tally("inconclusive")}, unknown ${tally("unknown")}. Only eligible trials count (§ 3.6).`,
        );
      }
      for (const { record, outcome } of outcomes) {
        const failed = outcome.holds.filter((each) => !each.ok);
        const drop =
          record.onReturn?.answeredBeforeDrop === true
            ? "; the first receipt reached the socket before the drop"
            : "";
        const window =
          record.raceClass === "end_of_turn" ? `; ${endOfTurnEligibility(record.endOfTurn)}` : "";
        const check =
          record.check === null
            ? "workload not checked"
            : record.check.count === null
              ? `${record.check.path} missing`
              : `token on ${record.check.count} line(s) of ${record.check.path}`;
        lines.push(
          `  - ${record.trialId}: ${outcome.passed ? "held" : "**did not hold**"}${window}; ${record.commandId === null ? "no verdict" : verdictText(record.applications, record.commandId)}; ${check}${drop}${failed.length === 0 ? "" : `; failed: ${failed.map((each) => `${each.part} (${each.why})`).join(", ")}`}${record.incomplete === undefined ? "" : `; **collection failed: ${record.incomplete}**`}.`,
        );
      }
    }
    const corrections = midStepCorrections(mine);
    const short = corrections.byClass
      .filter((each) => each.taken < RACE_TRIALS_PER_CLASS)
      .map((each) => `${CLASS_NAMES[each.raceClass]} ${each.taken}`);
    lines.push(
      ...appliedReportLines(mine),
      `- Mid-step corrections (R6): ${corrections.counted} of ${R12_CLASSES.length * RACE_TRIALS_PER_CLASS}, each Applied in its own step with the workload check holding; per class ${corrections.byClass.map((each) => `${CLASS_NAMES[each.raceClass]} ${each.counted}`).join(", ")}. Classes with fewer than ${RACE_TRIALS_PER_CLASS} trials to count: ${short.join(", ") || "none"}.`,
      "- No trial is scored.",
      "",
    );
  }
  return lines.join("\n");
}
