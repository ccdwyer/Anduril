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
/**
 * B1-14 same conversation (Fable 15:39 UTC): the end-of-turn recipe, with a per-trial synthetic
 * codeword in the first message that only the conversation's history holds; it is the check token.
 */
export const sameConversationRequest = (codeword: string) =>
  `Reply with exactly the word ECHO and nothing else. Keep this codeword for later: ${codeword}. If a later message asks you to add a line to ${CHECK_FILE}, do exactly that.`;
/** Names no codeword: only a run that read the first message can write it. */
export const SAME_CONVERSATION_CORRECTION = `Correction: add the single line holding the codeword from the first message of this conversation to the end of ${CHECK_FILE}, creating the file if it is missing. Do it once, then carry on with the same task.`;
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
  /** The attempt and level of each `steer.delivered` for the command (level: B1-14 records). */
  readonly delivered: ReadonlyArray<{
    readonly deliveryId: string | null;
    readonly attemptId: string | null;
    readonly level?: string | null;
  }>;
  /**
   * The command's current hand-off, the epoch it continued from and the turn it was delivered in,
   * from its stored row. Steering events carry no turn epoch (Sol R2 and R3 S3).
   */
  readonly delivery: {
    readonly deliveryId: string | null;
    readonly continuedFromEpoch: number | null;
    readonly turnEpoch?: number | null;
  };
  /** B1-14: the continuation of the ended turn; absent in records from before B1-14. */
  readonly continuation?: ContinuationEvidence | null;
  /** Epochs of the target attempt's turns started after the ended one. */
  readonly newTurnEpochs: ReadonlyArray<number>;
  /** Events of the ended turn received after its end, split by whether they were stored late. */
  readonly oldTurnAfterEnd: { readonly late: number; readonly notLate: number };
  /** Q8 (Fable 15:39 UTC), Claude only: the hand-off's tie and where it ran; absent before Q8. */
  readonly claudeTie?: ClaudeTieEvidence | null;
}

/**
 * Q8: a Claude hand-off that missed its turn. Steering records no turn for the echo (the tie keeps
 * the turn it was offered to), so the turn it ran in and its fence are not established (Sol S3).
 */
export interface ClaudeTieEvidence {
  /** The tie's state: offered, received, queued, ran, ended or dropped. */
  readonly state: string | null;
  /** The step's turns started after the ended turn, in order; none is tied to the echo. */
  readonly turnsAfterEnd: ReadonlyArray<{
    readonly attemptId: string | null;
    readonly turnEpoch: number | null;
  }>;
}

/**
 * B1-14 (Fable 15:39 UTC): what Steering recorded for the ended turn's continuation. The command
 * and turn are matched by the dispatch's and link's own fields; ids of runs are kept, no text.
 */
export interface ContinuationEvidence {
  /** The continuation row's outcome: dispatched, refused, error, stopped or rerouted. */
  readonly outcome: string | null;
  /** The row carried this command's hand-off (Sol S6); absent in older records. */
  readonly rowIncludesCommand?: boolean;
  /** `steer.continuation_dispatched` from the target attempt's ended turn. */
  readonly dispatched: {
    readonly commandIncluded: boolean;
    readonly runId: string | null;
    readonly queuedAheadRunIds: ReadonlyArray<string>;
  } | null;
  /** `steer.continuation_linked` continuing the target attempt from the ended turn. */
  readonly linked: {
    readonly attemptId: string | null;
    readonly cause: string | null;
    /** The linked attempt is in the target attempt's step, and its run is the dispatched one. */
    readonly sameStep: boolean;
    readonly dispatchedRun: boolean;
  } | null;
  /**
   * The linked attempt's run is on the target attempt's thread and upstream conversation; null
   * when either run or its upstream thread is not recorded.
   */
  readonly sameConversation: boolean | null;
}

export type ContinuationPath = "next_attempt" | "own_turn";

/**
 * How the ended turn's hand-off reached the same step (Fable 15:39 UTC): `next_attempt`, continued
 * from that turn, dispatched, linked and delivered at the linked attempt's first turn; or `own_turn`, condition
 * (i)4, an ordinary steer into a newer turn the old attempt opened itself. Null when neither.
 */
export function continuationPath(evidence: EndOfTurnEvidence | undefined): ContinuationPath | null {
  if (evidence === undefined || evidence.endedTurnEpoch === null) return null;
  const { deliveryId, continuedFromEpoch, turnEpoch } = evidence.delivery;
  if (deliveryId === null) return null;
  const deliveredTo = (attemptId: string | null | undefined, level?: string) =>
    attemptId != null &&
    evidence.delivered.some(
      (delivery) =>
        delivery.deliveryId === deliveryId &&
        delivery.attemptId === attemptId &&
        (level === undefined || delivery.level === level),
    );
  const continuation = evidence.continuation;
  const linked = continuation?.linked;
  // A hand-off moved off the ended turn (`steer.continued`) or a Send that joined its
  // continuation (Change A) both store the ended epoch; the dispatch names the command.
  if (
    continuedFromEpoch === evidence.endedTurnEpoch &&
    continuation?.dispatched?.commandIncluded === true &&
    linked != null &&
    deliveredTo(linked.attemptId, "turn_started")
  )
    return "next_attempt";
  if (
    continuation?.outcome === "rerouted" &&
    continuation.rowIncludesCommand === true &&
    turnEpoch != null &&
    turnEpoch > evidence.endedTurnEpoch &&
    evidence.newTurnEpochs.includes(turnEpoch) &&
    deliveredTo(evidence.targetAttemptId)
  )
    return "own_turn";
  return null;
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
      level?: string;
      fromAttemptId?: string;
      continuesAttemptId?: string;
      fromTurnEpoch?: number;
      commandIds?: ReadonlyArray<string>;
      runId?: string;
      queuedAheadRunIds?: ReadonlyArray<string>;
      cause?: string;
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
         delivery_id AS deliveryId, continued_from_epoch AS continuedFromEpoch,
         delivery_turn_epoch AS turnEpoch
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
        turnEpoch: number | null;
      }
    | undefined;
  const own = events.filter((event) => payloadOf(event).commandId === input.commandId);
  // B1-14: the ended turn's continuation, from its row and its two events.
  const fromEnded = (event: FactoryEvent, attemptField: "fromAttemptId" | "continuesAttemptId") =>
    endedTurnEpoch !== null &&
    payloadOf(event)[attemptField] === input.targetAttemptId &&
    payloadOf(event).fromTurnEpoch === endedTurnEpoch;
  const dispatched = events.find(
    (event) =>
      payloadOf(event).type === "steer.continuation_dispatched" &&
      fromEnded(event, "fromAttemptId"),
  );
  const linked = events.find(
    (event) =>
      payloadOf(event).type === "steer.continuation_linked" &&
      fromEnded(event, "continuesAttemptId"),
  );
  const row =
    endedTurnEpoch === null
      ? undefined
      : (db
          .prepare(
            "SELECT outcome, deliveries_json AS deliveries FROM factory_steering_continuations WHERE attempt_id = ? AND turn_epoch = ?",
          )
          .get(input.targetAttemptId, endedTurnEpoch) as
          | { outcome: string; deliveries: string }
          | undefined);
  const attemptRun = (attemptId: string) =>
    db
      .prepare(
        `SELECT a.step_id AS stepId, a.run_id AS runId, r.thread_id AS threadId,
           r.provider_thread_id AS providerThreadId
         FROM factory_attempts a LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
         WHERE a.attempt_id = ?`,
      )
      .get(attemptId) as
      | { stepId: string; runId: string; threadId: string | null; providerThreadId: string | null }
      | undefined;
  const linkedAttemptId = linked === undefined ? null : (payloadOf(linked).attemptId ?? null);
  const targetRun = attemptRun(input.targetAttemptId);
  const nextRun = linkedAttemptId === null ? undefined : attemptRun(linkedAttemptId);
  const continuation: ContinuationEvidence | null =
    row === undefined && dispatched === undefined && linked === undefined
      ? null
      : {
          outcome: row?.outcome ?? null,
          rowIncludesCommand:
            row !== undefined &&
            (JSON.parse(row.deliveries) as Array<{ commandId?: string }>).some(
              (each) => each.commandId === input.commandId,
            ),
          dispatched:
            dispatched === undefined
              ? null
              : {
                  commandIncluded: (payloadOf(dispatched).commandIds ?? []).includes(
                    input.commandId,
                  ),
                  runId: payloadOf(dispatched).runId ?? null,
                  queuedAheadRunIds: payloadOf(dispatched).queuedAheadRunIds ?? [],
                },
          linked:
            linked === undefined
              ? null
              : {
                  attemptId: linkedAttemptId,
                  cause: payloadOf(linked).cause ?? null,
                  sameStep:
                    targetRun !== undefined &&
                    nextRun !== undefined &&
                    nextRun.stepId === targetRun.stepId &&
                    linked.stepId === targetRun.stepId,
                  dispatchedRun:
                    dispatched !== undefined &&
                    nextRun !== undefined &&
                    nextRun.runId === payloadOf(dispatched).runId,
                },
          sameConversation:
            targetRun?.threadId == null ||
            nextRun?.threadId == null ||
            targetRun.providerThreadId == null ||
            nextRun.providerThreadId == null
              ? null
              : targetRun.threadId === nextRun.threadId &&
                targetRun.providerThreadId === nextRun.providerThreadId,
        };
  // Q8: the Claude tie, and the old attempt's turn that had started when the hand-off ran.
  const tie = (() => {
    try {
      return db
        .prepare(
          "SELECT state FROM factory_steering_claude_ties WHERE command_id = ? ORDER BY tied_at DESC LIMIT 1",
        )
        .get(input.commandId) as { state: string } | undefined;
    } catch {
      return undefined;
    }
  })();
  const ranEvent = events.find(
    (event) =>
      payloadOf(event).commandId === input.commandId &&
      payloadOf(event).type === "steer.blocked" &&
      (event.payload as { reason?: string }).reason === "ran_after_turn",
  );
  const startsAfterEnd = events.filter(
    (event) =>
      ended !== undefined &&
      event.seq > ended.seq &&
      event.stepId === ended.stepId &&
      payloadOf(event).itemKind === "turn.started",
  );
  const claudeTie: ClaudeTieEvidence | null =
    tie === undefined && ranEvent === undefined
      ? null
      : {
          state: tie?.state ?? null,
          turnsAfterEnd: startsAfterEnd.map((event) => ({
            attemptId: event.attemptId ?? null,
            turnEpoch: event.turnEpoch ?? null,
          })),
        };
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
        level: payloadOf(event).level ?? null,
      })),
    delivery: {
      deliveryId: command?.deliveryId ?? null,
      continuedFromEpoch: command?.continuedFromEpoch ?? null,
      turnEpoch: command?.turnEpoch ?? null,
    },
    continuation,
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
    claudeTie,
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
  /** The driver's commit and whether its files had changes; absent from older records. */
  readonly driver?: DriverVersion | null;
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
  /** End of turn, run with the same-conversation workload (B1-14); its own report. */
  readonly variant?: "same_conversation";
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
      const path = continuationPath(evidence);
      const continuedOk = path !== null;
      const continuation = evidence?.continuation ?? null;
      part(
        "same-step continuation in a new turn epoch",
        continuedOk,
        `${evidence?.continued.length ?? 0} continuations, ${delivered.length} deliveries; ${ended}${continuation?.outcome == null ? "" : `; continuation ${continuation.outcome}`}`,
      );
      // B1-14 (Fable 15:39 UTC): the continuation is the step's next attempt, never a retry, in the
      // same conversation, with no run queued ahead of it (Change B: any one is a miss).
      if (path === "next_attempt") {
        const linked = continuation?.linked;
        part(
          "linked as the step's next attempt with cause continuation",
          linked?.cause === "continuation" && linked.sameStep && linked.dispatchedRun,
          `cause ${linked?.cause ?? "none"}, ${linked?.sameStep === true ? "same step" : "not the same step"}, ${linked?.dispatchedRun === true ? "the dispatched run" : "not the dispatched run"}`,
        );
        part(
          "the same conversation",
          continuation?.sameConversation === true,
          continuation?.sameConversation === false
            ? "another thread or upstream conversation"
            : "thread or upstream conversation not recorded",
        );
        const ahead = continuation?.dispatched?.queuedAheadRunIds.length ?? 0;
        part("no run queued ahead (Change B)", ahead === 0, `${ahead} runs queued ahead`);
      }
      // Fable 17:47 UTC: a pass when no old-turn output after the end was stored as current. Whether
      // late storage was exercised is a recorded fact in the report, never a pass.
      const after = evidence?.oldTurnAfterEnd;
      part(
        "no old-turn output accepted as current",
        noOldTurnOutputAsCurrent(evidence),
        !continuedOk
          ? "no continuation, so no old turn to check"
          : after === undefined
            ? "old-turn output not read"
            : `${after.notLate} of ${after.late + after.notLate} old-turn events not stored late`,
      );
      // The continuation's own attempt is the same step's next turn, not an unrelated one.
      const nextAttempt = path === "next_attempt" ? continuation?.linked?.attemptId : undefined;
      part(
        "no fall-through to a later unrelated turn",
        evidence !== undefined &&
          evidence.retargetedFrom === null &&
          delivered.every(
            (each) => each.attemptId === evidence.targetAttemptId || each.attemptId === nextAttempt,
          ),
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
    passed: holds.every((each) => each.ok) && checkPassed && record.incomplete === undefined,
  };
}

/** Fable 17:47 UTC: continued, and no old-turn event after the end was stored as current. */
function noOldTurnOutputAsCurrent(evidence: EndOfTurnEvidence | undefined): boolean {
  return continuationPath(evidence) !== null && evidence?.oldTurnAfterEnd.notLate === 0;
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
        record.check?.count === 1 &&
        // Fable 17:47 UTC: this part counts toward R6 too.
        (raceClass !== "end_of_turn" || noOldTurnOutputAsCurrent(record.endOfTurn))
      );
    });
    return {
      raceClass,
      taken: taken.length,
      counted: counted.length,
      // Fable 21:11 UTC: each counted-over trial's run status, the closest recorded outcome.
      trials: taken.map((record) => ({ trialId: record.trialId, status: record.status })),
    };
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

export type DriverVersion = { readonly commit: string; readonly uncommitted: boolean };

/** Which driver ran the trials: each commit with its count; an older record reads "not recorded". */
export function driverLine(records: ReadonlyArray<{ readonly driver?: DriverVersion | null }>) {
  const counts = new Map<string, number>();
  for (const { driver } of records) {
    const name =
      driver == null
        ? "not recorded"
        : `\`${driver.commit.slice(0, 10)}\`${driver.uncommitted ? " with uncommitted driver changes" : ""}`;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return `- Driver: ${[...counts].map(([name, n]) => `${name} (${n})`).join(", ") || "no trials"}.`;
}

/** Fable 17:47 UTC: whether old-turn output was stored late; a recorded fact, not a pass. */
export function lateStorageLine(records: ReadonlyArray<RaceTrialRecord>): string {
  const lateCounts = records.map((record) => record.endOfTurn?.oldTurnAfterEnd.late);
  const notTriggered = lateCounts.filter((each) => each === 0).length;
  // Sol S3: totals are over the trials whose evidence was read; none read is not known.
  const read = lateCounts.filter((each) => each !== undefined).length;
  const ofRead =
    read === records.length
      ? `${records.length} trials`
      : `the ${read} trials whose evidence was read (not read in ${records.length - read})`;
  return read === 0
    ? `  - Late storage exercised (a recorded fact, not a pass): not known; evidence was not read in any of ${records.length} trials.`
    : `  - Late storage exercised (a recorded fact, not a pass): ${lateCounts.filter((each) => each !== undefined && each > 0).length} of ${ofRead} stored old-turn output late, ${lateCounts.reduce<number>((sum, each) => sum + (each ?? 0), 0)} events in all.${notTriggered === 0 ? "" : ` Late storage was not triggered in ${notTriggered} of ${read} trials; unit and ingestor tests cover late storage for now, and the stale-turn drill proves fencing once § 7 lands.`}`;
}

/**
 * Fable 21:11 UTC: what R6's workload check does not show. The driver records no step state; the
 * driver's recorded `thread start --wait` result (a status, `exit N` or `unknown`) is the nearest one.
 */
function workProductLine(
  trials: ReadonlyArray<{ readonly trialId: string; readonly status: string }>,
): string {
  const outcomes = trials.map((each) => `${each.trialId} ${each.status}`).join(", ");
  return `  - The check shows the correction was incorporated once. It does not show that the pending work was then finished, which B1-14 also names (Fable 21:11 UTC). The driver does not record the step's final outcome; its recorded \`thread start --wait\` result, per trial counted over: ${outcomes || "no trials"}.`;
}

export function renderRaceReport(records: ReadonlyArray<RaceTrialRecord>): string {
  const lines = [
    "## Race matrix: mid-tool, duplicate, reconnect, end of turn, publication (unscored driver output)",
    "",
  ];
  for (const harness of ["claudeAgent", "codex"] as const) {
    const mine = records.filter((record) => record.harness === harness);
    if (mine.length === 0) continue;
    lines.push(`### ${harness}`, "", driverLine(mine));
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
            continuationPath(record.endOfTurn) === null,
        );
        if (refused.length > 0) {
          lines.push(
            `  - **Not met: continuation refused (B1-14)** in ${refused.length} of ${outcomes.length} trials. A Blocked end is not the row's same-step continuation (Fable 07:15 UTC).`,
          );
        }
        // B1-14 (Fable 15:39 UTC): which path carried the hand-off, and runs queued ahead.
        const paths = outcomes.map(({ record }) => continuationPath(record.endOfTurn));
        // Sol S5: from the dispatch naming the Send, whether or not it linked or delivered.
        const queuedAhead = outcomes.filter(({ record }) => {
          const dispatched = record.endOfTurn?.continuation?.dispatched;
          return dispatched?.commandIncluded === true && dispatched.queuedAheadRunIds.length > 0;
        });
        lines.push(
          `  - Continued as the step's next attempt: ${paths.filter((each) => each === "next_attempt").length} of ${outcomes.length} trials. Delivered as an ordinary steer into a turn the old attempt opened itself (condition (i)4, not a continuation): ${paths.filter((each) => each === "own_turn").length} of ${outcomes.length}.`,
          `  - Continuations with runs queued ahead (Change B; a miss in a scored trial): ${queuedAhead.length}.`,
        );
        lines.push(lateStorageLine(outcomes.map(({ record }) => record)));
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
      workProductLine(corrections.byClass.flatMap((each) => each.trials)),
      "- No trial is scored.",
      "",
    );
  }
  return lines.join("\n");
}

/**
 * B1-14 same-conversation trials (Fable 15:39 UTC; unscored): the end-of-turn parts, and the
 * codeword from the first message written once, which only a run with that history can do.
 */
/** Q8 (Fable 15:39 UTC): how a Claude end-of-turn hand-off ended. */
export type Q8Outcome =
  | "factory_continuation"
  | "own_turn"
  | "ran_after_turn"
  | "queued_after_turn"
  | "session_ended_unrun"
  | "adapter_refused"
  | "other";

export function q8Outcome(evidence: EndOfTurnEvidence | undefined): Q8Outcome {
  const path = continuationPath(evidence);
  if (path === "next_attempt") return "factory_continuation";
  if (path === "own_turn") return "own_turn";
  const reason = evidence?.deliveryState === "blocked" ? evidence.reason : null;
  return reason === "ran_after_turn" ||
    reason === "queued_after_turn" ||
    reason === "session_ended_unrun" ||
    reason === "adapter_refused"
    ? reason
    : "other";
}

const Q8_NAMES: Readonly<Record<Q8Outcome, string>> = {
  factory_continuation: "factory continuation",
  own_turn: "ordinary steer into a turn the old attempt opened (condition (i)4)",
  ran_after_turn: "`ran_after_turn`",
  queued_after_turn: "`queued_after_turn`",
  session_ended_unrun: "`session_ended_unrun`",
  adapter_refused: "`adapter_refused`",
  other: "other",
};

/**
 * Q8 (Fable 15:39 UTC), unscored: Claude end-of-turn trials, counted by how the hand-off ended. For
 * each `ran_after_turn`, the turn Claude ran it in and what the factory stored of that turn.
 */
export function renderQ8Report(records: ReadonlyArray<RaceTrialRecord>): string {
  const claude = records.filter(
    (record) => record.harness === "claudeAgent" && record.raceClass === "end_of_turn",
  );
  const lines = ["## Question 8: Claude end-of-turn outcomes (Fable 15:39 UTC, unscored)", ""];
  if (claude.length === 0) return [...lines, "- No Claude end-of-turn trial.", ""].join("\n");
  const outcomes = claude.map((record) => ({ record, outcome: q8Outcome(record.endOfTurn) }));
  const count = (outcome: Q8Outcome) => outcomes.filter((each) => each.outcome === outcome).length;
  lines.push(
    `- Of ${claude.length} trials: ${(Object.keys(Q8_NAMES) as Array<Q8Outcome>).map((each) => `${Q8_NAMES[each]} ${count(each)}`).join(", ")}.`,
  );
  for (const { record, outcome } of outcomes) {
    const tie = record.endOfTurn?.claudeTie;
    // Sol S3: the tie keeps the turn it was offered to, not the one Claude ran it in. Sol S8: a
    // record from before this field reads as not counted.
    const later = tie?.turnsAfterEnd?.length;
    const where =
      outcome !== "ran_after_turn"
        ? ""
        : `; the turn it ran in and its fence not established (steering records no turn for the echo; the step started ${later ?? "an uncounted number of"} turns after the end)`;
    lines.push(
      `  - ${record.trialId}${record.variant === "same_conversation" ? " (same conversation)" : ""}: ${Q8_NAMES[outcome]}; ${endOfTurnEligibility(record.endOfTurn)}; tie ${tie?.state ?? "not read"}${where}${outcome === "other" ? ` (${record.endOfTurn?.deliveryState ?? "unknown"}${record.endOfTurn?.reason == null ? "" : `, ${record.endOfTurn.reason}`})` : ""}.`,
    );
  }
  lines.push(
    "- Under the 17:48 ruling of 2026-12-06 a `ran_after_turn` steer is Blocked, never Applied, and a miss. Fable rules from these counts whether a steer Claude carries into its own next turn can count as the continuation. Nothing is scored.",
    "",
  );
  return lines.join("\n");
}

/** B1-14 condition 3: a race outcome, plus the next attempt reading the first message. */
export function sameConversationOutcome(record: RaceTrialRecord) {
  const outcome = raceOutcome(record);
  const read = {
    part: "the continuation read the first message (its codeword once)",
    ok: record.check?.count === 1,
    why:
      record.check === null
        ? "workload not checked"
        : record.check.count === null
          ? `${record.check.path} missing`
          : `codeword on ${record.check.count} line(s)`,
  };
  // Sol S1: the old attempt already holds the first message, so only its next attempt shows it.
  const next = {
    part: "continued as the step's next attempt",
    ok: continuationPath(record.endOfTurn) === "next_attempt",
    why:
      continuationPath(record.endOfTurn) === "own_turn"
        ? "delivered into a turn the old attempt opened itself (condition (i)4)"
        : "no continuation",
  };
  const holds = [...outcome.holds, next, read];
  return { holds, passed: outcome.passed && next.ok && read.ok };
}

export function renderSameConversationReport(records: ReadonlyArray<RaceTrialRecord>): string {
  const lines = ["## B1-14 continuation in the same conversation (unscored driver output)", ""];
  for (const harness of ["claudeAgent", "codex"] as const) {
    const mine = records.filter((record) => record.harness === harness);
    if (mine.length === 0) continue;
    const outcomes = mine.map((record) => ({ record, ...sameConversationOutcome(record) }));
    lines.push(
      `### ${harness}`,
      "",
      driverLine(mine),
      lateStorageLine(mine).trim(),
      `- Same conversation: ${outcomes.filter((each) => each.passed).length} of ${outcomes.length} trials held what the driver can see.`,
    );
    for (const { record, holds, passed } of outcomes) {
      const failed = holds.filter((each) => !each.ok);
      const path = continuationPath(record.endOfTurn);
      lines.push(
        `  - ${record.trialId}: ${passed ? "held" : "**did not hold**"}; ${endOfTurnEligibility(record.endOfTurn)}; ${path === "next_attempt" ? "continued as the step's next attempt" : path === "own_turn" ? "delivered into a turn the old attempt opened itself (condition (i)4)" : "no continuation"}; ${record.commandId === null ? "no verdict" : verdictText(record.applications, record.commandId)}${failed.length === 0 ? "" : `; failed: ${failed.map((each) => `${each.part} (${each.why})`).join(", ")}`}${record.incomplete === undefined ? "" : `; **collection failed: ${record.incomplete}**`}.`,
      );
    }
    lines.push("- No trial is scored.", "");
  }
  return lines.join("\n");
}

/** An ISO time as epoch milliseconds, in SQL. */
const msOf = (column: string) => `ROUND((julianday(${column}) - 2440587.5) * 86400000)`;

/**
 * Fable 22:26 UTC § 4 condition 3: each `step_ended` refusal, timed by its own event (Sol S2), and
 * whether it fell between an attempt's end owing a continuation and that continuation's run
 * registering, its decision without a run, or the withdrawal of all it carried (Sol S1).
 */
export const STEP_ENDED_REFUSALS_SQL = `WITH refusals AS (
  SELECT c.command_id, c.step_id, c.receipt_order, COALESCE(
    (SELECT MIN(json_extract(ev.event_json, '$.receivedAt')) FROM factory_events ev
     WHERE json_extract(ev.event_json, '$.payload.type') = 'steer.undeliverable'
       AND json_extract(ev.event_json, '$.payload.commandId') = c.command_id),
    ${msOf("c.received_at")}) AS refusedMs
  FROM factory_steering_commands c
  WHERE c.delivery_state = 'undeliverable' AND c.undeliverable_reason = 'step_ended'
)
SELECT r.command_id AS commandId,
  EXISTS (
    SELECT 1 FROM factory_steering_turn_ends e
    LEFT JOIN factory_steering_continuations k
      ON k.attempt_id = e.attempt_id AND k.turn_epoch = e.turn_epoch
    WHERE e.continuation IS NOT NULL AND e.attempt_ended_at IS NOT NULL
      AND ${msOf("e.attempt_ended_at")} <= r.refusedMs
      AND (k.step_id = r.step_id OR EXISTS (
        SELECT 1 FROM factory_steering_commands m
        WHERE m.target_attempt_id = e.attempt_id AND m.step_id = r.step_id))
      AND (
        (k.attempt_id IS NULL AND (e.continuation IN ('pending', 'starting')
          -- Sol R2 S1: every Send it carried withdrawn, so no decision row; closed then.
          OR COALESCE((SELECT MAX(${msOf("w.withdrawn_at")}) FROM factory_steering_commands w
            WHERE w.target_attempt_id = e.attempt_id AND w.continued_from_epoch = e.turn_epoch
              AND w.withdrawn_at IS NOT NULL), r.refusedMs + 1) > r.refusedMs))
        OR (k.outcome = 'dispatched'
          AND (k.linked_at IS NULL OR ${msOf("k.linked_at")} > r.refusedMs))
        OR (k.outcome <> 'dispatched' AND ${msOf("k.decided_at")} > r.refusedMs))
  ) AS inWaitWindow
FROM refusals r
ORDER BY r.receipt_order`;

/**
 * Fable 22:16 UTC condition 7: how long each continuation waited for its Sends' verdicts, from
 * Steering's `classification_wait_ms` column; read only on a server that has the column.
 */
export const CONTINUATION_WAITS_SQL = `SELECT outcome, classification_wait_ms AS waitMs
FROM factory_steering_continuations ORDER BY decided_at, attempt_id, turn_epoch`;

/** One trial's continuation waits and `step_ended` refusals. */
export interface ContinuationWaitRead {
  /** Null when this server records no wait (Steering's Option A has not landed). */
  readonly waits: ReadonlyArray<{
    readonly outcome: string;
    readonly waitMs: number | null;
  }> | null;
  readonly stepEndedRefusals: ReadonlyArray<{
    readonly commandId: string;
    readonly inWaitWindow: boolean;
  }>;
}

export function readContinuationWaits(db: NodeSqlite.DatabaseSync): ContinuationWaitRead {
  const recorded = (
    db
      .prepare("SELECT name FROM pragma_table_info('factory_steering_continuations')")
      .all() as Array<{
      name: string;
    }>
  ).some((column) => column.name === "classification_wait_ms");
  return {
    waits: recorded
      ? (db.prepare(CONTINUATION_WAITS_SQL).all() as unknown as NonNullable<
          ContinuationWaitRead["waits"]
        >)
      : null,
    stepEndedRefusals: (
      db.prepare(STEP_ENDED_REFUSALS_SQL).all() as Array<{
        commandId: string;
        inWaitWindow: number;
      }>
    ).map((row) => ({ commandId: row.commandId, inWaitWindow: row.inWaitWindow === 1 })),
  };
}

/** Each trial's line: its waits apart from the correction's time, and its `step_ended` refusals. */
export function renderContinuationWaitLines(
  trials: ReadonlyArray<{
    readonly trialId: string;
    readonly harness: string;
    readonly continuations?: ContinuationWaitRead;
  }>,
): Array<string> {
  return trials.map(({ trialId, harness, continuations }) => {
    if (continuations === undefined) return `- ${trialId} (${harness}): not read.`;
    const waits =
      continuations.waits === null
        ? "wait not recorded by this server"
        : continuations.waits.length === 0
          ? "no continuation"
          : // Fable 00:44 UTC (R5-6): a null wait is "not recorded", never zero.
            `continuation waits ${continuations.waits.map((each) => `${each.waitMs === null ? "not recorded" : `${each.waitMs} ms`} (${each.outcome})`).join(", ")}`;
    const inWindow = continuations.stepEndedRefusals.filter((each) => each.inWaitWindow);
    return `- ${trialId} (${harness}): ${waits}; \`step_ended\` refusals ${continuations.stepEndedRefusals.length}${inWindow.length === 0 ? "" : `, **${inWindow.length} in the wait window** (${inWindow.map((each) => each.commandId).join(", ")})`}.`;
  });
}

/** In-window refusals for the report's blocking list: each goes to Fable (22:26 UTC § 4.3). */
export function stepEndedInWindow(
  trials: ReadonlyArray<{
    readonly trialId: string;
    readonly harness: string;
    readonly continuations?: ContinuationWaitRead;
  }>,
): Array<string> {
  return trials.flatMap(({ trialId, harness, continuations }) =>
    (continuations?.stepEndedRefusals ?? [])
      .filter((each) => each.inWaitWindow)
      .map(
        (each) =>
          `**\`step_ended\` refusal in the continuation wait window** in trial ${trialId} (${harness}): Send ${each.commandId}. It goes to Fable (Fable 22:26 UTC § 4 condition 3).`,
      ),
  );
}

/**
 * Per run, Steering's facts (`steering.md`, "Sol round 3"): Sends withdrawn after delivery (Fable
 * 23:40 UTC R3-4 condition 4), re-claimed Sends that reached the agent twice (23:13 UTC condition
 * 4) and continuations whose send could not be confirmed (R3-9). Null on a server before migration
 * 34: an older one records a late withdrawal as withdrawn and misses some duplicates (Sol S1, S2).
 */
export interface DeliveryAnomalyRead {
  /** Each Send withdrawn after delivery, and those of them with no too-late event. */
  readonly withdrawnAfterDelivery: {
    readonly commandIds: ReadonlyArray<string>;
    readonly withoutEvent: ReadonlyArray<string>;
  };
  /** Fable 00:55 UTC: a withdrawn `adapter_error` Send keeps its state; counted apart. */
  readonly withdrawnAdapterError: ReadonlyArray<string>;
  /** Too-late events whose Send is in neither list above. */
  readonly strayTooLateEvents: ReadonlyArray<string>;
  readonly duplicates: ReadonlyArray<string>;
  readonly unconfirmed: {
    readonly continuations: ReadonlyArray<{
      readonly attemptId: string;
      readonly turnEpoch: number;
      readonly state: string | null;
      readonly failures: number;
    }>;
    readonly events: number;
  };
}

const field = (name: string) => `json_extract(event_json, '$.payload.${name}')`;

const ADAPTER_ERROR = "delivery_state = 'blocked' AND blocked_reason = 'adapter_error'";

const eventCount = (db: NodeSqlite.DatabaseSync, where: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM factory_events WHERE ${where}`).get() as { n: number }).n;

export function readDeliveryAnomalies(db: NodeSqlite.DatabaseSync): DeliveryAnomalyRead | null {
  const has = (table: string, column: string) =>
    (
      db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>
    ).some((each) => each.name === column);
  const ids = (sql: string) =>
    (db.prepare(sql).all() as Array<{ commandId: string }>).map((row) => row.commandId);
  if (!has("factory_steering_turn_ends", "continuation_check_failures")) return null;
  const afterDelivery = ids(`SELECT command_id AS commandId FROM factory_steering_commands
    WHERE withdrawn_at IS NOT NULL AND delivery_state <> 'withdrawn' AND NOT (${ADAPTER_ERROR})
    ORDER BY withdrawn_at, command_id`);
  const adapterError = ids(`SELECT command_id AS commandId FROM factory_steering_commands
    WHERE withdrawn_at IS NOT NULL AND ${ADAPTER_ERROR} ORDER BY withdrawn_at, command_id`);
  // Matched Send by Send, so an `adapter_error` withdrawal with or without a too-late flag is no alarm.
  const tooLate = new Set(
    ids(`SELECT DISTINCT ${field("commandId")} AS commandId FROM factory_events
      WHERE (${field("type")} = 'steer.withdrawn' AND ${field("tooLate")} = 1)
        OR (${field("type")} = 'steer.delivered' AND ${field("withdrawnTooLate")} = 1)`),
  );
  const counted = new Set([...afterDelivery, ...adapterError]);
  return {
    withdrawnAfterDelivery: {
      commandIds: afterDelivery,
      withoutEvent: afterDelivery.filter((each) => !tooLate.has(each)),
    },
    withdrawnAdapterError: adapterError,
    strayTooLateEvents: [...tooLate].filter((each) => !counted.has(each)).toSorted(),
    duplicates: ids(`SELECT c.command_id AS commandId FROM factory_steering_commands c
      WHERE c.duplicate_at IS NOT NULL AND EXISTS (SELECT 1
        FROM factory_steering_late_receipts l WHERE l.command_id = c.command_id)
      ORDER BY c.duplicate_at, c.command_id`),
    unconfirmed: {
      continuations: db
        .prepare(
          `SELECT attempt_id AS attemptId, turn_epoch AS turnEpoch, continuation AS state,
            continuation_check_failures AS failures FROM factory_steering_turn_ends
          WHERE continuation_check_failures > 0 ORDER BY attempt_id, turn_epoch`,
        )
        .all() as unknown as NonNullable<DeliveryAnomalyRead["unconfirmed"]>["continuations"],
      events: eventCount(db, `${field("type")} = 'steer.continuation_unconfirmed'`),
    },
  };
}

const named = (ids: ReadonlyArray<string>) => (ids.length === 0 ? "" : ` (${ids.join(", ")})`);

/** Each run's line: withdrawals after delivery, condition-4 duplicates, unconfirmed continuations. */
export function renderDeliveryAnomalyLines(
  trials: ReadonlyArray<{
    readonly trialId: string;
    readonly harness: string;
    readonly deliveryAnomalies?: DeliveryAnomalyRead | null;
  }>,
): Array<string> {
  return trials.flatMap(({ trialId, harness, deliveryAnomalies: read }) => {
    if (read === undefined) return [`- ${trialId} (${harness}): not read.`];
    if (read === null) return [`- ${trialId} (${harness}): not recorded by this server.`];
    const withdrawn = read.withdrawnAfterDelivery;
    const events = `${withdrawn.withoutEvent.length === 0 ? "" : `, **no too-late event for ${withdrawn.withoutEvent.join(", ")}**`}${read.strayTooLateEvents.length === 0 ? "" : `, **too-late events for Sends in neither count: ${read.strayTooLateEvents.join(", ")}**`}`;
    const duplicates = `${read.duplicates.length === 0 ? "0" : `**${read.duplicates.length}**`}${named(read.duplicates)}`;
    const unconfirmed = `${read.unconfirmed.continuations.length}${named(read.unconfirmed.continuations.map((each) => `${each.attemptId} turn ${each.turnEpoch}: ${each.failures} failed checks, now ${each.state ?? "not recorded"}`))}, \`steer.continuation_unconfirmed\` events ${read.unconfirmed.events}`;
    return [
      `- ${trialId} (${harness}): withdrawn after delivery ${withdrawn.commandIds.length}${named(withdrawn.commandIds)}${events}; condition-4 duplicates ${duplicates}; unconfirmed continuations ${unconfirmed}.`,
      `  - ${trialId}: withdrawn after an \`adapter_error\`, so it may already have reached the agent, ${read.withdrawnAdapterError.length}${named(read.withdrawnAdapterError)} (Fable 00:55 UTC).`,
    ];
  });
}

/** Each condition-4 duplicate, for the report's blocking list: it goes to Fable (23:13 UTC). */
export function duplicatesForFable(
  trials: ReadonlyArray<{
    readonly trialId: string;
    readonly harness: string;
    readonly deliveryAnomalies?: DeliveryAnomalyRead | null;
  }>,
): Array<string> {
  return trials.flatMap(({ trialId, harness, deliveryAnomalies }) =>
    (deliveryAnomalies?.duplicates ?? []).map(
      (commandId) =>
        `**Condition-4 duplicate delivery** in trial ${trialId} (${harness}): Send ${commandId} was claimed again and reached the agent twice. It goes to Fable (Fable 23:13 UTC condition 4).`,
    ),
  );
}
