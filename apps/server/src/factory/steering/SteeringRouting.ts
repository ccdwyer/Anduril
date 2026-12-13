import {
  CommandId,
  FactoryAttemptId,
  FactoryRequestId,
  FactoryStepId,
  RunId,
  SteeringSend,
  SteeringStop,
  type SteeringBlockedReason,
  type SteeringDeliveryLevel,
  type SteeringDeliveryState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import type { StepTargetView } from "./conflictRules.ts";
import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import * as SteeringDeliveryAdapter from "./SteeringDeliveryAdapter.ts";
import {
  continuationText,
  deliveredSteerText,
  followUpRevisionOf,
  makeHeaderBindingOf,
  revisionFollowUpId,
  revisionFollowUpText,
} from "./SteeringDeliveredText.ts";
import { markRevisionDelivered } from "./SteeringApplication.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";
import { heldByOf, makeDeliverStop } from "./SteeringStopHolds.ts";

/**
 * Bound for a tool wait with no frozen deadline, counted from when the steer starts waiting.
 * Signed by Fable as a configurable cold-start default (Q3, 2026-12-05 23:48 UTC).
 */
export const DEFAULT_TOOL_WAIT_BOUND_MS = 600_000;

/**
 * Fable 22:16 UTC condition 1: the longest a continuation waits for the Sends it carries to be
 * classified. It covers the classifier's version check (5 s) and its call (8 s), with 1 s to
 * record and apply the verdict. Past it, or once each is classified, the continuation starts.
 */
export const CONTINUATION_CLASSIFICATION_WAIT_MS = 14_000;
/** How often a waiting continuation checks whether its Sends are classified. */
const CONTINUATION_CLASSIFICATION_POLL = "100 millis";
/**
 * Fable 2026-12-08 22:32 UTC § 2 (conditions 1–2): bounded offer hold during Claude's open
 * tool-wait window so the single `#1` message carries the committed intent revision when
 * classification settles before the tool returns. Matches the 8 s classifier timeout.
 */
export const OFFER_HOLD_BOUND_MS = 8_000;
/** How often a held Claude offer checks verdict settlement, tool close, or cancellation. */
const OFFER_HOLD_POLL_MS = 50;
/** Fable 23:13 UTC (condition 5): how soon upstream is asked again when it could not answer. */
export const CONTINUATION_CHECK_RETRY = "10 seconds";

/** Fable 2026-12-08 22:32 UTC § 2 & condition 7: which offer path delivered a steer. */
export type SteeringDeliveryPath =
  | "direct"
  | "single_message_with_revision"
  | "single_message_no_revision"
  | "fallback_tool_returned"
  | "fallback_bound_expired";

export class SteeringRoutingStoreError extends Schema.TaggedError<SteeringRoutingStoreError>()(
  "SteeringRoutingStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Steering routing store failed.";
  }
}

export type RoutingError =
  | SteeringRoutingStoreError
  | SteeringCoordinatorPort.SteeringCoordinatorError
  | FactoryDrainControl.FactoryDrainControlError;

export type SteeringRouteOutcome =
  /** Not in `received`: already routed, waiting on confirmation, or finished. */
  | { readonly _tag: "NotRoutable"; readonly deliveryState: string | null }
  | { readonly _tag: "Delivered"; readonly level: SteeringDeliveryLevel }
  /** Handed off; the adapter's acknowledgment has not arrived yet. */
  | { readonly _tag: "Offered"; readonly nextTurn: boolean }
  | { readonly _tag: "WaitingOnTool"; readonly waitId: string; readonly deadlineAtMs: number }
  | { readonly _tag: "Blocked"; readonly reason: SteeringBlockedReason }
  /** B1-18 freeze: it would start a new turn, so it stays received until the control lifts. */
  | { readonly _tag: "Frozen" }
  /** A verdict or withdrawal moved the command while it was being handed off. */
  | { readonly _tag: "Moved"; readonly deliveryState: string };

/**
 * B1-13 delivery track: `received → routed → (delivered | waiting_on_tool | blocked)`. Routing
 * runs beside classification; every write is guarded on the state it expects, so a verdict that
 * moves the command to `needs_confirmation` is never overwritten. Nothing is retried blindly.
 */
/** The Blocked reasons the Claude observer reports; it refuses an offer with no turn open. */
export type SteeringLateReason = Extract<
  SteeringBlockedReason,
  "queued_after_turn" | "ran_after_turn" | "session_ended_unrun" | "adapter_refused"
>;

const AFTER_TURN: ReadonlyArray<SteeringLateReason> = [
  "queued_after_turn",
  "ran_after_turn",
  "session_ended_unrun",
];

/**
 * Which Blocked reason each may replace; a hand-off still in flight may take any of them. A tool
 * wait's deadline gives way to what Claude did with the steer it was already offered (Sol S4).
 */
const LATE_FROM: Record<SteeringLateReason, ReadonlyArray<SteeringBlockedReason>> = {
  // An offer that failed after its turn's result was never queued (Sol S2). A drop is what
  // happened to a steer whose tool wait ran out, too.
  adapter_refused: ["tool_wait_deadline", "queued_after_turn"],
  queued_after_turn: ["tool_wait_deadline"],
  // A resumed session might still run it (Fable, 18:08 UTC, condition 1).
  ran_after_turn: ["tool_wait_deadline", "queued_after_turn", "session_ended_unrun"],
  session_ended_unrun: ["tool_wait_deadline", "queued_after_turn"],
};

export class SteeringRouting extends Context.Service<
  SteeringRouting,
  {
    readonly route: (commandId: CommandId) => Effect.Effect<SteeringRouteOutcome, RoutingError>;
    /** An adapter's later proof of receipt, for the hand-off it names. */
    readonly acknowledge: (input: {
      readonly commandId: CommandId;
      readonly deliveryId: string;
      readonly level: SteeringDeliveryLevel;
      /** When the receipt was seen; the delivery time. Defaults to now. */
      readonly observedAtMs?: number | undefined;
      /**
       * Sol R3: set only by the turn-end hook draining receipts observed before `coordinator.endTurn`
       * closed this exact turn, ahead of `routing.turnEnded`.
       */
      readonly closingTurn?:
        | { readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }
        | undefined;
    }) => Effect.Effect<{ readonly recorded: boolean }, RoutingError>;
    /**
     * Claude (Fable Q8, 18:08 UTC): what the observer saw of a hand-off after its native turn
     * ended. Blocked, never delivered; the reason only moves forward. Same turn-end path as a
     * receipt, so it lands before the turn's end can continue the hand-off.
     */
    readonly observeLate: (input: {
      readonly commandId: CommandId;
      readonly deliveryId: string;
      readonly reason: SteeringLateReason;
    }) => Effect.Effect<{ readonly recorded: boolean }, RoutingError>;
    /** Blocks tool waits past their deadline, offering Stop and escalation. Returns the count. */
    readonly expireToolWaits: () => Effect.Effect<number, RoutingError>;
    /** Q4 4b: sends each due revision follow-up once. Returns how many it settled or sent. */
    readonly followUpRevisions: () => Effect.Effect<number, RoutingError>;
    /**
     * B1-14: call in the same transaction as the coordinator's endTurn for this turn. Hand-offs
     * bound to it that the agent never read move to one checkpointed continuation in the same step
     * and attempt, started once that transaction commits; an acknowledgment for a replaced hand-off
     * is stored late. Repeating the call for the same turn does nothing.
     */
    readonly turnEnded: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly turnEpoch: number;
    }) => Effect.Effect<{ readonly continued: number }, RoutingError>;
    /**
     * At startup, and when a freeze lifts: starts each recorded continuation not yet started.
     * Returns the count.
     */
    /**
     * `liftThrough`: the lift's own step, for the control changes through that seq; it may start
     * one while that lift is owed, never while a newer one is.
     */
    readonly resumeContinuations: (liftThrough?: number) => Effect.Effect<number, RoutingError>;
    /**
     * B1-14 condition (i)4, in the ingest transaction after the turn begins. A turn the attempt
     * opened itself takes the hand-offs still waiting for its continuation, as ordinary steers;
     * a continuation's first turn delivers the hand-offs it carried.
     */
    readonly turnStarted: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly turnEpoch: number;
      /** When upstream saw the turn begin: a continuation's hand-offs are delivered then. */
      readonly observedAtMs: number;
    }) => Effect.Effect<void, RoutingError>;
    /** B1-14, in the ingest transaction: the attempt's run ended, so its continuation may start. */
    readonly attemptEnded: (input: {
      readonly attemptId: FactoryAttemptId;
    }) => Effect.Effect<void, RoutingError>;
    /**
     * B1-14 sweep: a continuation whose run ended upstream before any turn read its hand-offs
     * (cancelled while queued, say) Blocks them `no_open_turn`. Returns the count.
     */
    readonly settleEndedContinuations: () => Effect.Effect<number, RoutingError>;
    /**
     * B1-14 section 3 sweep: a hand-off whose Claude tie was dropped or ended unrun, but whose
     * report never reached routing (a restart), is handled as that report. Returns the count.
     */
    readonly carryReleased: () => Effect.Effect<number, RoutingError>;
    /**
     * At startup: a tie still offered or queued from before this process belongs to a session
     * that died with it (a hard crash skips the session's end). Ends them, so the sweep above
     * carries their Sends on. Returns the count.
     */
    readonly endDeadSessionTies: (startedAt: DateTime.Utc) => Effect.Effect<number, RoutingError>;
    /** B1-14, in the ingest transaction: links the attempt to the continuation that started it. */
    readonly attemptRegistered: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly runId: string;
    }) => Effect.Effect<void, RoutingError>;
    /**
     * After a freeze lifts: routes the Sends it held, in receipt order. Returns the count. It starts
     * no continuation; the lift's `resumeContinuations` does.
     */
    readonly releaseFrozen: () => Effect.Effect<number, RoutingError>;
    /**
     * Plan 3.4 again before routing: the step may have changed attempt since the receipt. Checks
     * the attempt is still current where it claims or blocks; Blocked if it never settles.
     */
    readonly routeToCurrent: (
      commandId: CommandId,
    ) => Effect.Effect<SteeringRouteOutcome, RoutingError>;
    /**
     * Sends each `target_kept_changing` Send back to routing, at most `MAX_AUTO_REROUTES` times,
     * unless it was sent again. It waits while frozen. Returns how many it sent back.
     */
    readonly rerouteKeptChanging: () => Effect.Effect<number, RoutingError>;
  }
>()("t3/factory/steering/SteeringRouting") {}

interface CommandRow {
  readonly command_id: string;
  readonly request_id: string;
  readonly step_id: string;
  readonly kind: string;
  readonly target_attempt_id: string | null;
  readonly payload_json: string;
  readonly delivery_state: string;
  readonly delivered_at: string | null;
  readonly delivery_level: SteeringDeliveryLevel | null;
  readonly delivery_id: string | null;
  readonly wait_deadline_ms: number | null;
  readonly wait_class: string | null;
  readonly wait_started_ms: number | null;
}

const decodeSendJson = Schema.decodeSync(Schema.fromJsonString(SteeringSend));

/** routeToCurrent: how many times to re-resolve when the attempt moves before the claim. */
const CURRENT_ATTEMPT_TRIES = 3;

/** rerouteKeptChanging: a step that keeps changing attempt is left to its author after this. */
export const MAX_AUTO_REROUTES = 3;
/** A Send whose routing fails this many times in a row (about a minute) shows Blocked routing_failed. */
export const MAX_ROUTE_FAILURES = 6;

const decodeStopJson = Schema.decodeUnknownSync(Schema.fromJsonString(SteeringStop));

const ContinuationDeliveries = Schema.Array(
  Schema.Struct({ commandId: Schema.String, deliveryId: Schema.String }),
);
const encodeDeliveriesJson = Schema.encodeSync(Schema.fromJsonString(ContinuationDeliveries));
const decodeDeliveriesJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ContinuationDeliveries),
);
const StartingContinuation = Schema.Struct({
  deliveries: ContinuationDeliveries,
  textSha256: Schema.String,
});
const encodeStarting = Schema.encodeSync(Schema.fromJsonString(StartingContinuation));
const decodeStarting = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Union([StartingContinuation, ContinuationDeliveries])),
);
const startingSet = (json: string) => {
  const saved = decodeStarting(json);
  return "deliveries" in saved ? saved : { deliveries: saved };
};
const encodeRunIdsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** What starting a continuation found; the hand-offs are read once it is authorized. */
type ContinuationGate =
  | { readonly _tag: "None" }
  | { readonly _tag: "Waiting" }
  | { readonly _tag: "Moved" | "Refuse"; readonly moved: ReadonlyArray<CommandRow> }
  | {
      readonly _tag: "Start";
      readonly moved: ReadonlyArray<CommandRow>;
      readonly deliveries: ReadonlyArray<{
        commandId: CommandId;
        deliveryId: string;
        content: string;
      }>;
      readonly textSha256: string;
    }
  // A `starting` continuation upstream holds: recorded from its run, never sent again (R3-1).
  | {
      readonly _tag: "Held";
      readonly moved: ReadonlyArray<CommandRow>;
      readonly run: { readonly runId: RunId; readonly queuedAheadRunIds: ReadonlyArray<RunId> };
    }
  // Became `starting` after upstream was asked: ask again.
  | { readonly _tag: "Recheck" };

// The fiber starting one continuation; `again` and `liftThrough` are what later triggers asked.
interface ContinuationOwner {
  readonly done: Deferred.Deferred<boolean>;
  again: boolean;
  liftThrough: number | undefined;
  // Its own wait and any lift's that joined it (Sol R3-6).
  readonly waits: Array<WaitInterval>;
  // When its verdict wait ends, from the first wait's start; a lift's finished wait brings it
  // forward (Sol R4-4). Null until it first waits.
  deadlineMs: number | null;
}

interface WaitInterval {
  readonly fromMs: number;
  readonly toMs: number;
}

/** Milliseconds covered by the intervals, each moment counted once. */
const waitedMsOf = (intervals: ReadonlyArray<WaitInterval>): number | null => {
  if (intervals.length === 0) return null;
  let total = 0;
  let until = -Infinity;
  for (const { fromMs, toMs } of [...intervals].sort((a, b) => a.fromMs - b.fromMs)) {
    total += Math.max(0, toMs - Math.max(fromMs, until));
    until = Math.max(until, toMs);
  }
  return total;
};

const makeWith = Effect.fn("SteeringRouting.make")(function* (options: {
  readonly toolWaitBoundMs: number;
  /** 0, the default: no classifier is configured, so a continuation starts at once. */
  readonly classificationWaitMs?: number;
  /** 0, the default: no classifier is configured, so Claude offers immediately during tool waits. */
  readonly offerHoldBoundMs?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const adapter = yield* SteeringDeliveryAdapter.SteeringDeliveryAdapter;
  const control = yield* FactoryDrainControl.FactoryDrainControl;
  const appendEvent = yield* makeAppendSteeringEvent;
  const deliverStop = yield* makeDeliverStop;
  const headerBindingOf = yield* makeHeaderBindingOf;
  const classificationWaitMs = options.classificationWaitMs ?? 0;
  const offerHoldBoundMs = options.offerHoldBoundMs ?? 0;
  const waits = yield* FiberSet.make<boolean>();
  const followUpFibers = yield* FiberSet.make<void>();
  const offerHoldFibers = yield* FiberSet.make<void>();
  interface HeldOffer {
    readonly commandId: string;
    readonly attemptId: FactoryAttemptId;
    readonly turnEpoch: number;
    wake: Deferred.Deferred<void>;
  }
  const heldOffers = new Map<string, HeldOffer>();
  const wakeHeldOffers = (predicate?: (entry: HeldOffer) => boolean) =>
    Effect.forEach(
      [...heldOffers.values()].filter((entry) => predicate === undefined || predicate(entry)),
      (entry) => Deferred.succeed(entry.wake, undefined).pipe(Effect.asVoid),
      { discard: true },
    );
  const owners = new Map<string, ContinuationOwner>();
  // Sol R2-5: a wait spent on a continuation still pending (frozen, say), kept for its outcome.
  // Overlapping waits (its own and a lift's) count once.
  const waitedBefore = new Map<string, ReadonlyArray<WaitInterval>>();
  // Starts a continuation again once upstream could not answer; set to startContinuation below.
  let askAgain: (attemptId: FactoryAttemptId, turnEpoch: number) => Effect.Effect<boolean> = () =>
    Effect.succeed(false);

  const store = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, Exclude<E, SqlError.SqlError> | SteeringRoutingStoreError, R> =>
    effect.pipe(
      Effect.mapError((error) =>
        SqlError.isSqlError(error)
          ? new SteeringRoutingStoreError({ cause: error })
          : (error as Exclude<E, SqlError.SqlError>),
      ),
    );

  /**
   * What the agent reads: the factory header (Fable, 17:50 UTC), then the person's text. A header
   * naming a revision is recorded by hand-off, so its receipt also delivers that revision (Q4 4b).
   */
  const deliveredContent = (
    row: CommandRow,
    deliveryId: string,
    recordPath?: SteeringDeliveryPath,
  ) =>
    store(
      Effect.gen(function* () {
        const binding = yield* headerBindingOf(row.command_id);
        if (recordPath !== undefined) {
          const finalPath: SteeringDeliveryPath =
            recordPath === "direct"
              ? "direct"
              : binding.kind === "material"
                ? "single_message_with_revision"
                : "single_message_no_revision";
          yield* sql`
            UPDATE factory_steering_commands
            SET delivery_path = ${finalPath}
            WHERE command_id = ${row.command_id} AND delivery_id = ${deliveryId}
          `;
        }
        if (binding.kind === "material") {
          yield* sql`
            INSERT INTO factory_steering_delivery_revisions (
              delivery_id, command_id, intent_revision
            ) VALUES (${deliveryId}, ${row.command_id}, ${binding.revision})
            ON CONFLICT DO NOTHING
          `;
        }
        return deliveredSteerText(
          row.command_id,
          binding,
          decodeSendJson(row.payload_json).content,
        );
      }),
    );

  // Whether classification has settled for `commandId` (either a revision committed, or no
  // unfrozen pending hold remains). Used only during Claude's open tool-wait offer hold.
  const classificationStatus = (commandId: string) =>
    sql<{
      readonly intent_revision: number | null;
      readonly pending_holds: number;
    }>`
      SELECT
        (SELECT intent_revision FROM factory_steering_revisions
         WHERE command_id = ${commandId} LIMIT 1) AS intent_revision,
        (SELECT COUNT(*) FROM factory_steering_holds
         WHERE command_id = ${commandId} AND state = 'held'
           AND classification = 'pending' AND frozen_at IS NULL) AS pending_holds
    `.pipe(
      Effect.map(([status]) => {
        const revision = status?.intent_revision ?? null;
        return {
          settled: revision !== null || (status?.pending_holds ?? 0) === 0,
          revision,
        };
      }),
    );

  const readCommand = (commandId: string) =>
    sql<CommandRow>`
      SELECT command_id, request_id, step_id, kind, target_attempt_id, payload_json,
             delivery_state, delivered_at, delivery_level, delivery_id, wait_deadline_ms,
             wait_class, wait_started_ms
      FROM factory_steering_commands WHERE command_id = ${commandId}
    `.pipe(Effect.map(([row]) => row));

  const eventFor = (row: CommandRow) => ({
    requestId: FactoryRequestId.make(row.request_id),
    stepId: FactoryStepId.make(row.step_id),
    attemptId: row.target_attempt_id === null ? null : FactoryAttemptId.make(row.target_attempt_id),
  });

  // `atMs` is when the block happened, so the wait age ends there.
  const blockEvent = Effect.fn("SteeringRouting.blockEvent")(function* (
    row: CommandRow,
    reason: SteeringBlockedReason,
    atMs: number,
  ) {
    const toolWait =
      reason === "tool_wait_deadline" && row.wait_class !== null && row.wait_started_ms !== null
        ? {
            waitClass: row.wait_class,
            waitAgeMs: Math.max(0, atMs - row.wait_started_ms),
          }
        : undefined;
    yield* appendEvent({
      ...eventFor(row),
      payload: {
        type: "steer.blocked",
        commandId: CommandId.make(row.command_id),
        deliveryState: "blocked",
        reason,
        ...(toolWait === undefined ? {} : { toolWait }),
      },
    });
  });

  // `deliveryId` null blocks a Send before any hand-off; otherwise only the hand-off it names,
  // so a stale result changes nothing once a newer claim has replaced it.
  // `unlessFrozen`: a Send that would need a new turn stays received under freeze instead.
  const block = (
    row: CommandRow,
    from: string,
    deliveryId: string | null,
    reason: SteeringBlockedReason,
    unlessFrozen = false,
    stillCurrent?: Effect.Effect<boolean, SteeringCoordinatorPort.SteeringCoordinatorError>,
  ) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          // routeToCurrent: never block a Send on an attempt its step has since replaced.
          if (stillCurrent !== undefined && !(yield* stillCurrent)) return false;
          const atMs = DateTime.toEpochMillis(yield* DateTime.now);
          const changed = yield* sql`
            UPDATE factory_steering_commands
            SET delivery_state = 'blocked', blocked_reason = ${reason}
            WHERE command_id = ${row.command_id} AND delivery_state = ${from}
              AND (${deliveryId} IS NULL OR delivery_id = ${deliveryId})
              AND NOT (${unlessFrozen ? 1 : 0} = 1 AND COALESCE(
                (SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1),
                'open'
              ) = 'freeze')
            RETURNING command_id
          `;
          if (changed.length === 0) return false;
          // Sol R1 B1: if an unread hand-off is blocked (e.g. tool_wait_deadline), fail any
          // pending revision follow-up bound to it so it cannot be accepted after invalidation.
          if (deliveryId !== null) {
            yield* sql`
              UPDATE factory_steering_revision_followups
              SET state = 'failed', failed_at = ${DateTime.formatIso(DateTime.makeUnsafe(atMs))},
                  failure = ${reason}
              WHERE command_id = ${row.command_id}
                AND (source_delivery_id IS NULL OR source_delivery_id = ${deliveryId})
                AND state = 'sent'
                AND EXISTS (
                  SELECT 1 FROM factory_steering_commands c
                  WHERE c.command_id = ${row.command_id} AND c.delivered_at IS NULL
                )
            `;
          }
          yield* blockEvent(row, reason, atMs);
          return true;
        }),
      ),
    );

  // Delivery is recorded once per hand-off, whatever state a verdict has set. A tool wait that
  // overran its deadline still shows Blocked before the late delivery.
  // Fable Q8 (18:08 UTC): a command that still reaches the agent after it was sent again is a
  // duplicate application, recorded once on the old command.
  const markDuplicate = (commandId: string, at: DateTime.Utc) => sql`
    UPDATE factory_steering_commands SET duplicate_at = ${DateTime.formatIso(at)}
    WHERE command_id = ${commandId} AND duplicate_at IS NULL
      AND (
        EXISTS (
          SELECT 1 FROM factory_steering_commands resent WHERE resent.resend_of = ${commandId}
        )
        -- B1-14 (Sol S5): an older Claude hand-off ran after the factory carried the command on,
        -- and the carried one reached the agent too, in either order.
        OR (delivered_at IS NOT NULL AND EXISTS (
          SELECT 1 FROM factory_steering_claude_ties k
          WHERE k.command_id = ${commandId} AND k.state = 'ran'
            AND k.delivery_id <> factory_steering_commands.delivery_id
        ))
        -- Fable 23:13 UTC (condition 4): a replaced hand-off reached the agent, a replayed
        -- continuation's say, and so did the current one, in either order.
        OR (delivered_at IS NOT NULL AND EXISTS (
          SELECT 1 FROM factory_steering_late_receipts l WHERE l.command_id = ${commandId}
        ))
      )
  `;

  const recordDelivered = (
    commandId: string,
    deliveryId: string,
    level: SteeringDeliveryLevel,
    // When an asynchronous receipt was seen; a synchronous one is now.
    observedAtMs?: number,
  ) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* readCommand(commandId);
          if (row === undefined) return false;
          const now = yield* DateTime.now;
          if (row.delivery_id !== deliveryId) {
            // A receipt for a hand-off that was replaced: kept as late, and it changes nothing.
            const seq = deliveryId.startsWith(`${commandId}#`)
              ? deliveryId.slice(commandId.length + 1)
              : "";
            if (/^[1-9][0-9]*$/.test(seq)) {
              yield* sql`
                INSERT INTO factory_steering_late_receipts (
                  command_id, delivery_id, level, received_at
                )
                SELECT command_id, ${deliveryId}, ${level}, ${DateTime.formatIso(now)}
                FROM factory_steering_commands
                WHERE command_id = ${commandId} AND delivery_seq > ${Number(seq)}
                ON CONFLICT DO NOTHING
              `;
              yield* markDuplicate(commandId, now);
            }
            return false;
          }
          if (row.delivered_at !== null) return false;
          if (
            row.delivery_state === "waiting_on_tool" &&
            row.wait_deadline_ms !== null &&
            row.wait_deadline_ms <= DateTime.toEpochMillis(now)
          ) {
            yield* sql`
              UPDATE factory_steering_commands
              SET delivery_state = 'blocked', blocked_reason = 'tool_wait_deadline'
              WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
            `;
            yield* blockEvent(row, "tool_wait_deadline", DateTime.toEpochMillis(now));
          }
          const [updated] = yield* sql<{
            readonly delivery_state: SteeringDeliveryState;
            readonly withdrawn_at: string | null;
          }>`
            UPDATE factory_steering_commands
            SET delivered_at = ${DateTime.formatIso(
              observedAtMs === undefined ? now : DateTime.makeUnsafe(observedAtMs),
            )}, delivery_level = ${level},
                delivery_state = CASE
                  WHEN delivery_state IN ('routed', 'waiting_on_tool', 'blocked') THEN 'delivered'
                  -- Fable 23:13 UTC (condition 3): withdrawn too late, it reached the agent.
                  WHEN delivery_state = 'withdrawn' THEN 'delivered'
                  ELSE delivery_state
                END
            WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
              AND delivered_at IS NULL
              -- Seen after its Claude turn: shown, never counted delivered (Fable, 18:08 UTC).
              AND NOT (delivery_state = 'blocked' AND blocked_reason IN ${sql.in(AFTER_TURN)})
            RETURNING delivery_state, withdrawn_at
          `;
          if (updated === undefined || row.target_attempt_id === null) return false;
          yield* markDuplicate(commandId, now);
          const [header] = yield* sql<{ readonly intent_revision: number }>`
            SELECT intent_revision FROM factory_steering_delivery_revisions
            WHERE delivery_id = ${deliveryId}
          `;
          if (header !== undefined) {
            yield* markRevisionDelivered(
              sql,
              commandId,
              header.intent_revision,
              observedAtMs ?? DateTime.toEpochMillis(now),
            );
          }
          yield* appendEvent({
            ...eventFor(row),
            payload: {
              type: "steer.delivered",
              commandId: CommandId.make(commandId),
              deliveryState: updated.delivery_state,
              attemptId: FactoryAttemptId.make(row.target_attempt_id),
              deliveryId,
              level,
              // Also a failed hand-off withdrawn while Blocked (Fable 01:00 UTC, item 4).
              ...(updated.withdrawn_at !== null ? { withdrawnTooLate: true } : {}),
            },
          });
          // Fable 14:27 UTC § 2: if a material revision already committed before delivery,
          // dispatch its follow-up immediately rather than waiting for the 1 s sweep.
          const [followUpDue] = yield* sql<{ readonly command_id: string }>`
            SELECT r.command_id FROM factory_steering_revisions r
            JOIN factory_steering_commands c ON c.command_id = r.command_id
            WHERE r.command_id = ${commandId}
              AND (c.revision_delivered IS NULL OR c.revision_delivered <> r.intent_revision)
              AND NOT EXISTS (
                SELECT 1 FROM factory_steering_revision_followups f
                WHERE f.command_id = r.command_id
              )
            LIMIT 1
          `;
          if (followUpDue !== undefined) {
            yield* sql.afterCommit(
              triggerFollowUp("Steering could not follow up a delivered revision"),
            );
          }
          return true;
        }),
      ),
    );

  const settled = Effect.fn("SteeringRouting.settled")(function* (
    commandId: string,
    deliveryId: string,
  ) {
    const row = yield* store(readCommand(commandId));
    if (
      row?.delivery_id === deliveryId &&
      row.delivered_at !== null &&
      row.delivery_level !== null
    ) {
      return { _tag: "Delivered", level: row.delivery_level } as const;
    }
    return { _tag: "Moved", deliveryState: row?.delivery_state ?? "unknown" } as const;
  });

  const blocked = (reason: SteeringBlockedReason) => ({ _tag: "Blocked", reason }) as const;

  const routeOnce = Effect.fn("SteeringRouting.route")(function* (
    commandId: CommandId,
    guardCurrent: boolean,
    // Fable 17:51 UTC: at a lift, the continuations the held Sends join start only after all of
    // them have joined; each joined turn is collected here instead of started.
    gather?: Map<string, { readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }>,
  ) {
    const row = yield* store(readCommand(commandId));
    if (row === undefined || row.delivery_state !== "received" || row.target_attempt_id === null) {
      return { _tag: "NotRoutable", deliveryState: row?.delivery_state ?? null } as const;
    }
    // Sent back by a turn the attempt opened itself: every path that routes it keeps that.
    const [owed] = yield* store(sql<{ readonly reroute_owed: string | null }>`
      SELECT reroute_owed FROM factory_steering_commands WHERE command_id = ${commandId}
    `);
    const intoTurn = owed?.reroute_owed === "open_turn";
    const target = {
      requestId: FactoryRequestId.make(row.request_id),
      stepId: FactoryStepId.make(row.step_id),
      attemptId: FactoryAttemptId.make(row.target_attempt_id),
    };
    const notRoutable = Effect.gen(function* () {
      const now = yield* store(readCommand(commandId));
      return { _tag: "NotRoutable", deliveryState: now?.delivery_state ?? null } as const;
    });
    // Checked inside each transaction that claims or blocks the Send (routeToCurrent only).
    const isCurrent = coordinator
      .stepTarget({ requestId: target.requestId, stepId: target.stepId })
      .pipe(Effect.map((step) => stillTargets(step, target.attemptId)));
    const guard = guardCurrent ? isCurrent : undefined;
    const stale = Effect.gen(function* () {
      return guardCurrent && !(yield* isCurrent);
    });
    // Fable 02:44 UTC (preferred variant): a Send to a step a person stopped never reaches the
    // agent unless it lifted the Stop; the claim below checks the same, so a Stop that lands
    // between here and the claim still blocks it.
    const blockIfStopped = Effect.gen(function* () {
      if ((yield* store(heldByOf(sql, row.request_id, row.step_id))) === null) return null;
      return (yield* block(row, "received", null, "step_stopped"))
        ? blocked("step_stopped")
        : yield* notRoutable;
    });
    const stopped = yield* blockIfStopped;
    if (stopped !== null) return stopped;

    const capabilities = yield* adapter
      .capabilities(target)
      .pipe(Effect.catchTags({ SteeringDeliveryError: () => Effect.succeed("error" as const) }));
    if (capabilities === "error") {
      if (yield* block(row, "received", null, "adapter_error", false, guard)) {
        return blocked("adapter_error");
      }
      return (yield* stale) ? ({ _tag: "Stale" } as const) : yield* notRoutable;
    }
    // A queued Send always waits for the next turn; a steer uses the open turn when it can.
    const openTurnEpoch =
      (row.kind !== "queue" || intoTurn) && capabilities?.sameTurn === true
        ? yield* coordinator.openTurnEpoch(target.attemptId)
        : null;
    if (openTurnEpoch === null && capabilities?.nextTurn !== true) {
      const reason = cannotDeliverReason(row.kind, capabilities);
      if (yield* block(row, "received", null, reason, true, guard)) {
        return blocked(reason);
      }
      if (yield* stale) return { _tag: "Stale" } as const;
      const now = yield* store(readCommand(commandId));
      if (now?.delivery_state === "received" && !(yield* control.admitsNewWork)) {
        return { _tag: "Frozen" } as const;
      }
      return yield* notRoutable;
    }

    // Each claim is a new numbered hand-off: a Send confirmed after a speculative delivery goes
    // again, as executable. The earlier delivery stays in the event log.
    // B1-14: a turn already recorded as ended is never bound, checked in the claim itself, so
    // a Send racing the turn end goes to the next turn instead of a turn nobody will read.
    const claim = yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          if (guard !== undefined && !(yield* guard)) return "stale" as const;
          const now = DateTime.formatIso(yield* DateTime.now);
          const [claimed] = yield* sql<{
            readonly delivery_id: string;
            readonly delivery_turn_epoch: number | null;
          }>`
              UPDATE factory_steering_commands
              SET delivery_state = 'routed', routed_at = ${now},
                  delivery_seq = delivery_seq + 1,
                  delivery_id = command_id || '#' || (delivery_seq + 1),
                  continued_from_epoch = NULL,
                  delivery_turn_epoch = CASE
                    WHEN EXISTS (
                      SELECT 1 FROM factory_steering_turn_ends
                      WHERE attempt_id = ${target.attemptId} AND turn_epoch = ${openTurnEpoch}
                    ) THEN NULL
                    ELSE ${openTurnEpoch}
                  END,
                  delivered_at = NULL, delivery_level = NULL, wait_id = NULL,
                  wait_deadline_ms = NULL, blocked_reason = NULL, reroute_owed = NULL,
                  route_failures = 0,
                  delivery_path = CASE
                    WHEN ${capabilities?.waitsForTools === true ? 0 : 1} = 1
                      AND ${openTurnEpoch} IS NOT NULL
                      AND NOT EXISTS (
                        SELECT 1 FROM factory_steering_turn_ends
                        WHERE attempt_id = ${target.attemptId} AND turn_epoch = ${openTurnEpoch}
                      )
                    THEN 'direct'
                    ELSE NULL
                  END
              WHERE command_id = ${commandId} AND delivery_state = 'received'
                AND NOT EXISTS (
                  SELECT 1 FROM factory_steering_stop_holds h
                  WHERE h.request_id = ${row.request_id} AND h.step_id = ${row.step_id}
                    AND h.state <> 'released'
                )
                -- Fable Q5: under freeze a steer still goes into the open turn; a new turn does not.
                AND NOT (COALESCE(
                  (SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1),
                  'open'
                ) = 'freeze' AND (
                  ${openTurnEpoch} IS NULL OR EXISTS (
                    SELECT 1 FROM factory_steering_turn_ends
                    WHERE attempt_id = ${target.attemptId} AND turn_epoch = ${openTurnEpoch}
                  )
                ))
              RETURNING delivery_id, delivery_turn_epoch
            `;
          if (claimed === undefined) return null;
          yield* appendEvent({
            ...eventFor(row),
            payload: {
              type: "steer.routed",
              commandId,
              deliveryState: "routed",
              attemptId: target.attemptId,
              deliveryId: claimed.delivery_id,
              nextTurn: claimed.delivery_turn_epoch === null,
            },
          });
          // Joined in the claim's transaction, so a crash never leaves it routed to no turn.
          const joined =
            claimed.delivery_turn_epoch === null && capabilities?.nextTurn === true
              ? yield* joinContinuation(row, target.attemptId, claimed.delivery_id)
              : null;
          return { ...claimed, joined };
        }),
      ),
    );
    if (claim === "stale") return { _tag: "Stale" } as const;
    if (claim === null) {
      const stoppedNow = yield* blockIfStopped;
      if (stoppedNow !== null) return stoppedNow;
      const now = yield* store(readCommand(commandId));
      if (now?.delivery_state === "received" && !(yield* control.admitsNewWork)) {
        return { _tag: "Frozen" } as const;
      }
      return yield* notRoutable;
    }
    const deliveryId = claim.delivery_id;
    const turnEpoch = claim.delivery_turn_epoch;
    const sameTurn = turnEpoch !== null;
    if (!sameTurn && capabilities?.nextTurn !== true) {
      const reason = cannotDeliverReason(row.kind, capabilities);
      return (yield* block(row, "routed", deliveryId, reason))
        ? blocked(reason)
        : yield* settled(commandId, deliveryId);
    }
    if (claim.joined !== null) {
      const joined = claim.joined;
      if (typeof joined === "number") {
        if (gather === undefined) yield* startContinuation(target.attemptId, joined);
        else
          gather.set(`${target.attemptId}\u0000${joined}`, {
            attemptId: target.attemptId,
            turnEpoch: joined,
          });
      } else if (joined !== "open" && joined !== "moved") return blocked(joined.blocked);
      const now = yield* store(readCommand(commandId));
      return now?.delivery_state === "routed" && now.delivery_id === deliveryId
        ? ({ _tag: "Offered", nextTurn: true } as const)
        : yield* settled(commandId, deliveryId);
    }

    const enterToolWait = (
      wait: {
        readonly waitId: string;
        readonly waitClass: string;
        readonly label: string;
        readonly deadlineAtMs: number | null;
      },
      nowMs: number,
      deadlineAtMs: number,
      checkFollowUp: boolean,
    ) => {
      // Only a frozen deadline can already be past: the steer is Blocked at once.
      const breached = deadlineAtMs <= nowMs;
      return store(
        sql.withTransaction(
          Effect.gen(function* () {
            const changed = yield* sql`
                UPDATE factory_steering_commands
                SET delivery_state = ${breached ? "blocked" : "waiting_on_tool"},
                    blocked_reason = ${breached ? "tool_wait_deadline" : null},
                    wait_id = ${wait.waitId}, wait_class = ${wait.waitClass},
                    wait_label = ${wait.label},
                    wait_started_ms = ${nowMs}, wait_deadline_ms = ${deadlineAtMs}
                WHERE command_id = ${commandId} AND delivery_state = 'routed'
                  AND delivery_id = ${deliveryId}
                RETURNING command_id
              `;
            if (changed.length === 0) return "moved" as const;
            if (breached) {
              yield* blockEvent(
                { ...row, wait_class: wait.waitClass, wait_started_ms: nowMs },
                "tool_wait_deadline",
                nowMs,
              );
              return "blocked" as const;
            }
            yield* appendEvent({
              ...eventFor(row),
              payload: {
                type: "steer.waiting_on_tool",
                commandId,
                deliveryState: "waiting_on_tool",
                attemptId: target.attemptId,
                deliveryId,
                waitId: wait.waitId,
                waitClass: wait.waitClass,
                label: wait.label,
                deadlineAtMs,
              },
            });
            if (checkFollowUp) {
              // If classification committed a material revision between deliveredContent() and
              // entering waiting_on_tool, follow up immediately rather than waiting for the sweep.
              const [followUpDue] = yield* sql<{ readonly command_id: string }>`
                SELECT r.command_id FROM factory_steering_revisions r
                JOIN factory_steering_commands c ON c.command_id = r.command_id
                WHERE r.command_id = ${commandId}
                  AND (c.revision_delivered IS NULL OR c.revision_delivered <> r.intent_revision)
                  AND NOT EXISTS (
                    SELECT 1 FROM factory_steering_delivery_revisions d
                    WHERE d.delivery_id = c.delivery_id
                      AND d.command_id = c.command_id
                      AND d.intent_revision = r.intent_revision
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM factory_steering_revision_followups f
                    WHERE f.command_id = r.command_id
                  )
                LIMIT 1
              `;
              if (followUpDue !== undefined) {
                yield* sql.afterCommit(
                  triggerFollowUp("Steering could not follow up a waiting revision"),
                );
              }
            }
            return "waiting" as const;
          }),
        ),
      );
    };

    // Fable 2026-12-08 22:32 UTC § 2: Claude-only single-message offer hold during an open tool
    // wait (conditions 1–3, 6). Codex (`waitsForTools === false`) never enters this branch.
    let claudeDeliveryPath: SteeringDeliveryPath | undefined =
      sameTurn && capabilities?.waitsForTools === true ? "direct" : undefined;
    if (sameTurn && capabilities?.waitsForTools === true && offerHoldBoundMs > 0) {
      const openWait = yield* coordinator.openToolWait(target.attemptId);
      if (openWait !== null) {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const deadlineAtMs = openWait.deadlineAtMs ?? nowMs + options.toolWaitBoundMs;
        if (deadlineAtMs > nowMs) {
          const status = yield* store(classificationStatus(commandId));
          if (status.settled) {
            // Case 1: classification already settled before #1 was offered.
            claudeDeliveryPath =
              status.revision !== null
                ? "single_message_with_revision"
                : "single_message_no_revision";
          } else {
            // Case 2: enter waiting_on_tool now (preserving R9 <= 0.01 s) and hold the provider
            // offer asynchronously until classification settles, the tool returns, or the hold
            // bound expires. Register in heldOffers before committing waiting_on_tool so
            // followUpRevisions() can never race #r1 ahead of the held #1.
            const entry: HeldOffer = {
              commandId,
              attemptId: target.attemptId,
              turnEpoch,
              wake: Deferred.makeUnsafe<void>(),
            };
            heldOffers.set(deliveryId, entry);
            const entered = yield* enterToolWait(openWait, nowMs, deadlineAtMs, false).pipe(
              Effect.onExit((exit) =>
                Exit.isSuccess(exit) && exit.value === "waiting"
                  ? Effect.void
                  : Effect.sync(() => {
                      if (heldOffers.get(deliveryId) === entry) heldOffers.delete(deliveryId);
                    }),
              ),
            );
            if (entered === "waiting") {
              yield* startOfferHold({
                entry,
                row,
                target,
                turnEpoch,
                deliveryId,
                capabilities,
                waitId: openWait.waitId,
                holdDeadlineMs: Math.min(nowMs + offerHoldBoundMs, deadlineAtMs),
              });
              return { _tag: "WaitingOnTool", waitId: openWait.waitId, deadlineAtMs } as const;
            }
            if (entered === "blocked") return blocked("tool_wait_deadline");
            return yield* settled(commandId, deliveryId);
          }
        }
      }
    }

    const ack = yield* adapter
      .deliver({
        ...target,
        turnEpoch,
        commandId,
        deliveryId,
        content: yield* deliveredContent(row, deliveryId, claudeDeliveryPath),
      })
      .pipe(
        Effect.catchTags({
          SteeringDeliveryError: () => Effect.succeed({ _tag: "Error" } as const),
        }),
      );

    switch (ack._tag) {
      case "Acknowledged":
        yield* recordDelivered(commandId, deliveryId, ack.level);
        return yield* settled(commandId, deliveryId);
      case "Error":
      case "Refused": {
        // Upstream may have closed the turn before the factory saw it end: left routed, the
        // turn's end carries it to the continuation like any hand-off the turn never read.
        if (
          ack._tag === "Refused" &&
          ack.allowNextTurn !== false &&
          capabilities?.nextTurn === true
        ) {
          const now = yield* store(readCommand(commandId));
          return now?.delivery_state === "routed" && now.delivery_id === deliveryId
            ? ({ _tag: "Offered", nextTurn: true } as const)
            : yield* settled(commandId, deliveryId);
        }
        const reason = ack._tag === "Error" ? "adapter_error" : "adapter_refused";
        return (yield* block(row, "routed", deliveryId, reason))
          ? blocked(reason)
          : yield* settled(commandId, deliveryId);
      }
      case "Pending":
        break;
    }

    const wait =
      sameTurn && capabilities?.waitsForTools === true
        ? yield* coordinator.openToolWait(target.attemptId)
        : null;
    if (wait !== null) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const deadlineAtMs = wait.deadlineAtMs ?? nowMs + options.toolWaitBoundMs;
      const waiting = yield* enterToolWait(wait, nowMs, deadlineAtMs, true);
      if (waiting === "blocked") return blocked("tool_wait_deadline");
      if (waiting === "waiting") {
        return { _tag: "WaitingOnTool", waitId: wait.waitId, deadlineAtMs } as const;
      }
      return yield* settled(commandId, deliveryId);
    }
    const now = yield* store(readCommand(commandId));
    if (now?.delivery_state === "routed" && now.delivery_id === deliveryId) {
      return { _tag: "Offered", nextTurn: !sameTurn } as const;
    }
    return yield* settled(commandId, deliveryId);
  });

  // Unguarded, routing never reports Stale.
  const route: SteeringRouting["Service"]["route"] = (commandId) =>
    routeOnce(commandId, false).pipe(
      Effect.map((outcome) =>
        outcome._tag === "Stale"
          ? ({ _tag: "NotRoutable", deliveryState: "received" } as const)
          : outcome,
      ),
    );

  // Q4 4b & Sol R2 B2: a revision follow-up's receipt delivers its revision only while its bound
  // source delivery, active attempt, and open turn remain live at settlement; otherwise the
  // follow-up fails and the revision is never marked delivered.
  const settleFollowUp = (
    commandId: string,
    deliveryId: string,
    outcome: { readonly deliveredAtMs: number } | { readonly failure: string },
    closingTurn?: { readonly attemptId: FactoryAttemptId; readonly turnEpoch: number },
  ) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const nowUtc = yield* DateTime.now;
          const now = DateTime.formatIso(nowUtc);
          const nowMs = DateTime.toEpochMillis(nowUtc);
          const delivered = "deliveredAtMs" in outcome;
          if (!delivered) {
            const [failed] = yield* sql<{ readonly intent_revision: number }>`
              UPDATE factory_steering_revision_followups
              SET state = 'failed',
                  delivered_at = NULL,
                  failed_at = ${now},
                  failure = ${outcome.failure}
              WHERE command_id = ${commandId} AND delivery_id = ${deliveryId} AND state = 'sent'
              RETURNING intent_revision
            `;
            return failed !== undefined;
          }
          const [followUp] = yield* sql<{
            readonly intent_revision: number;
            readonly attempt_id: string;
            readonly turn_epoch: number | null;
            readonly source_delivery_id: string | null;
          }>`
            SELECT intent_revision, attempt_id, turn_epoch, source_delivery_id
            FROM factory_steering_revision_followups
            WHERE command_id = ${commandId} AND delivery_id = ${deliveryId} AND state = 'sent'
          `;
          if (followUp === undefined) return false;
          const [live] = yield* sql<{
            readonly request_id: string;
            readonly step_id: string;
            readonly target_attempt_id: string | null;
            readonly delivery_id: string | null;
            readonly delivery_state: string;
            readonly delivered_at: string | null;
            readonly delivery_turn_epoch: number | null;
            readonly continued_from_epoch: number | null;
            readonly withdrawn_at: string | null;
            readonly wait_deadline_ms: number | null;
          }>`
            SELECT request_id, step_id, target_attempt_id, delivery_id, delivery_state,
                   delivered_at, delivery_turn_epoch, continued_from_epoch, withdrawn_at,
                   wait_deadline_ms
            FROM factory_steering_commands
            WHERE command_id = ${commandId}
          `;
          const failStale = (reason: string) =>
            sql`
              UPDATE factory_steering_revision_followups
              SET state = 'failed',
                  delivered_at = NULL,
                  failed_at = ${now},
                  failure = ${reason}
              WHERE command_id = ${commandId} AND delivery_id = ${deliveryId} AND state = 'sent'
            `.pipe(Effect.as(false));
          if (live === undefined || followUp.turn_epoch === null) {
            return yield* failStale("source_invalidated");
          }
          const attemptId = FactoryAttemptId.make(followUp.attempt_id);
          const step = yield* coordinator.stepTarget({
            requestId: FactoryRequestId.make(live.request_id),
            stepId: FactoryStepId.make(live.step_id),
          });
          if (step._tag !== "Active" || step.currentAttemptId !== attemptId) {
            return yield* failStale("attempt_superseded");
          }
          const openEpoch = yield* coordinator.openTurnEpoch(attemptId);
          const [turnEndedRow] = yield* sql<{ readonly turn_epoch: number }>`
            SELECT turn_epoch FROM factory_steering_turn_ends
            WHERE attempt_id = ${attemptId} AND turn_epoch = ${followUp.turn_epoch}
          `;
          const latestEpoch =
            openEpoch === null &&
            closingTurn !== undefined &&
            closingTurn.attemptId === attemptId &&
            closingTurn.turnEpoch === followUp.turn_epoch
              ? yield* coordinator.latestTurnEpoch(attemptId)
              : null;
          const drainingClosingTurn = latestEpoch === followUp.turn_epoch;
          if (
            turnEndedRow !== undefined ||
            (!drainingClosingTurn && (openEpoch === null || openEpoch !== followUp.turn_epoch))
          ) {
            return yield* failStale("turn_ended");
          }
          if (
            live.target_attempt_id !== followUp.attempt_id ||
            live.delivery_turn_epoch !== followUp.turn_epoch ||
            (followUp.source_delivery_id !== null &&
              live.delivery_id !== followUp.source_delivery_id)
          ) {
            return yield* failStale("source_invalidated");
          }
          if (live.delivered_at === null) {
            if (live.withdrawn_at !== null) {
              return yield* failStale("withdrawn");
            }
            if (
              live.delivery_state !== "waiting_on_tool" ||
              live.delivery_id === null ||
              live.continued_from_epoch !== null ||
              (live.wait_deadline_ms !== null && live.wait_deadline_ms <= nowMs)
            ) {
              return yield* failStale("source_invalidated");
            }
            const sourceDeliveryId = followUp.source_delivery_id ?? live.delivery_id;
            const [invalidated] = yield* sql<{ readonly invalid: number }>`
              SELECT 1 AS invalid
              WHERE ${commandId} IN (SELECT command_id FROM factory_steering_stop_in_flight)
                 OR EXISTS (
                   SELECT 1 FROM factory_steering_stop_holds h
                   WHERE h.request_id = ${live.request_id} AND h.step_id = ${live.step_id}
                     AND h.state <> 'released'
                 )
                 OR EXISTS (
                   SELECT 1 FROM factory_steering_commands rs WHERE rs.resend_of = ${commandId}
                 )
                 OR EXISTS (
                   SELECT 1 FROM factory_steering_claude_ties k
                   WHERE k.command_id = ${commandId} AND k.delivery_id = ${sourceDeliveryId}
                     AND k.state IN ('queued', 'dropped', 'ended', 'ran')
                 )
            `;
            if (invalidated !== undefined) {
              return yield* failStale("source_invalidated");
            }
          }
          const [updated] = yield* sql<{ readonly intent_revision: number }>`
            UPDATE factory_steering_revision_followups
            SET state = 'delivered',
                delivered_at = ${DateTime.formatIso(DateTime.makeUnsafe(outcome.deliveredAtMs))},
                failed_at = NULL,
                failure = NULL
            WHERE command_id = ${commandId} AND delivery_id = ${deliveryId} AND state = 'sent'
            RETURNING intent_revision
          `;
          if (updated === undefined) return false;
          yield* markRevisionDelivered(
            sql,
            commandId,
            updated.intent_revision,
            outcome.deliveredAtMs,
          );
          return true;
        }),
      ),
    );

  const acknowledge: SteeringRouting["Service"]["acknowledge"] = Effect.fn(
    "SteeringRouting.acknowledge",
  )(function* ({ commandId, deliveryId, level, observedAtMs, closingTurn }) {
    if (followUpRevisionOf(commandId, deliveryId) !== null) {
      const deliveredAtMs = observedAtMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      return {
        recorded: yield* settleFollowUp(commandId, deliveryId, { deliveredAtMs }, closingTurn),
      };
    }
    return { recorded: yield* recordDelivered(commandId, deliveryId, level, observedAtMs) };
  });

  const triggerFollowUp = (message: string) =>
    FiberSet.run(
      followUpFibers,
      Effect.suspend(() => followUpRevisions()).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => Effect.logError(message, cause)),
      ),
    ).pipe(Effect.asVoid);

  /**
   * Q4 4b & Fable 14:27 UTC § 2: sends one revision follow-up into the exact active attempt and
   * open turn of a delivered or waiting_on_tool hand-off whose header omitted the revision.
   * Never sent into a turn the steer never reached; ignores drain and freeze.
   */
  const followUpRevisions: SteeringRouting["Service"]["followUpRevisions"] = Effect.fn(
    "SteeringRouting.followUpRevisions",
  )(function* () {
    // Fable 2026-12-08 22:32 UTC § 2: wake any held Claude tool-wait offers immediately when a
    // revision commits so #1 releases with the revision rather than dispatching a separate #r1.
    if (heldOffers.size > 0) {
      yield* wakeHeldOffers();
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const due = yield* store(sql<{
      readonly command_id: string;
      readonly request_id: string;
      readonly step_id: string;
      readonly target_attempt_id: string;
      readonly delivery_id: string | null;
      readonly delivery_state: string;
      readonly delivered_at: string | null;
      readonly delivery_turn_epoch: number | null;
      readonly intent_revision: number;
    }>`
      SELECT c.command_id, c.request_id, c.step_id, c.target_attempt_id, c.delivery_id,
             c.delivery_state, c.delivered_at, c.delivery_turn_epoch, r.intent_revision
      FROM factory_steering_commands c
      JOIN factory_steering_revisions r ON r.command_id = c.command_id
      WHERE c.target_attempt_id IS NOT NULL
        AND (c.revision_delivered IS NULL OR c.revision_delivered <> r.intent_revision)
        AND (
          c.delivered_at IS NOT NULL
          OR (
            c.delivery_state = 'waiting_on_tool'
            AND c.delivery_id IS NOT NULL
            AND c.delivery_turn_epoch IS NOT NULL
            AND c.continued_from_epoch IS NULL
            AND c.withdrawn_at IS NULL
            AND (c.wait_deadline_ms IS NULL OR c.wait_deadline_ms > ${nowMs})
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_delivery_revisions d
              WHERE d.delivery_id = c.delivery_id
                AND d.command_id = c.command_id
                AND d.intent_revision = r.intent_revision
            )
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_turn_ends te
              WHERE te.attempt_id = c.target_attempt_id
                AND te.turn_epoch = c.delivery_turn_epoch
            )
            AND c.command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_stop_holds h
              WHERE h.request_id = c.request_id AND h.step_id = c.step_id
                AND h.state <> 'released'
            )
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_commands rs WHERE rs.resend_of = c.command_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_claude_ties k
              WHERE k.command_id = c.command_id AND k.delivery_id = c.delivery_id
                AND k.state IN ('queued', 'dropped', 'ended', 'ran')
            )
          )
        )
        -- Whatever its verdict, the agent is told while the turn it reached is open (Sol K2).
        AND NOT EXISTS (
          SELECT 1 FROM factory_steering_revision_followups f WHERE f.command_id = c.command_id
        )
      ORDER BY c.receipt_order
    `);
    let sent = 0;
    for (const row of due) {
      if (row.delivery_id !== null && heldOffers.has(row.delivery_id)) continue;
      const attemptId = FactoryAttemptId.make(row.target_attempt_id);
      const deliveryId = revisionFollowUpId(row.command_id, row.intent_revision);
      // Sol R1 B1, B2, N1: verify the live attempt, open turn, and open tool wait atomically
      // inside the claim transaction (BEGIN IMMEDIATE), bind the follow-up to the original
      // delivery_id, and clean up `sent` if dispatch is interrupted before the adapter responds.
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const claim = yield* store(
            sql.withTransaction(
              Effect.gen(function* () {
                const [live] = yield* sql<{
                  readonly command_id: string;
                  readonly request_id: string;
                  readonly step_id: string;
                  readonly target_attempt_id: string | null;
                  readonly delivery_id: string | null;
                  readonly delivery_state: string;
                  readonly delivered_at: string | null;
                  readonly delivery_turn_epoch: number | null;
                  readonly continued_from_epoch: number | null;
                  readonly withdrawn_at: string | null;
                  readonly wait_id: string | null;
                  readonly wait_deadline_ms: number | null;
                  readonly revision_delivered: number | null;
                }>`
                  SELECT command_id, request_id, step_id, target_attempt_id, delivery_id,
                         delivery_state, delivered_at, delivery_turn_epoch, continued_from_epoch,
                         withdrawn_at, wait_id, wait_deadline_ms, revision_delivered
                  FROM factory_steering_commands
                  WHERE command_id = ${row.command_id}
                `;
                if (live === undefined || live.target_attempt_id !== row.target_attempt_id) {
                  return null;
                }
                if (live.revision_delivered === row.intent_revision) return null;
                const step = yield* coordinator.stepTarget({
                  requestId: FactoryRequestId.make(live.request_id),
                  stepId: FactoryStepId.make(live.step_id),
                });
                const attemptActive = step._tag === "Active" && step.currentAttemptId === attemptId;
                const open = attemptActive ? yield* coordinator.openTurnEpoch(attemptId) : null;
                const [turnEndedRow] =
                  live.delivery_turn_epoch === null
                    ? []
                    : yield* sql<{ readonly turn_epoch: number }>`
                        SELECT turn_epoch FROM factory_steering_turn_ends
                        WHERE attempt_id = ${attemptId} AND turn_epoch = ${live.delivery_turn_epoch}
                      `;
                const turnEpoch =
                  open !== null && open === live.delivery_turn_epoch && turnEndedRow === undefined
                    ? open
                    : null;
                const liveDelivered = live.delivered_at !== null;
                const claimAt = yield* DateTime.now;
                const claimAtMs = DateTime.toEpochMillis(claimAt);
                const claimIso = DateTime.formatIso(claimAt);
                if (!liveDelivered) {
                  // While waiting_on_tool (not yet delivered), never dispatch or consume the
                  // follow-up slot once the attempt, turn, or recorded tool wait is no longer open;
                  // a continuation carries the revision cleanly.
                  if (
                    turnEpoch === null ||
                    live.delivery_state !== "waiting_on_tool" ||
                    live.delivery_id === null ||
                    live.delivery_id !== row.delivery_id ||
                    live.continued_from_epoch !== null ||
                    live.withdrawn_at !== null ||
                    (live.wait_deadline_ms !== null && live.wait_deadline_ms <= claimAtMs)
                  ) {
                    return null;
                  }
                  const openWait = yield* coordinator.openToolWait(
                    attemptId,
                    live.wait_id ?? undefined,
                  );
                  if (openWait === null) return null;
                  const claimed = yield* sql`
                    INSERT INTO factory_steering_revision_followups (
                      command_id, delivery_id, source_delivery_id, intent_revision, attempt_id,
                      turn_epoch, state, sent_at
                    )
                    SELECT c.command_id, ${deliveryId}, c.delivery_id, ${row.intent_revision},
                           ${attemptId}, ${turnEpoch}, 'sent', ${claimIso}
                    FROM factory_steering_commands c
                    WHERE c.command_id = ${row.command_id}
                      AND c.delivery_id = ${live.delivery_id}
                      AND c.target_attempt_id = ${attemptId}
                      AND c.delivery_turn_epoch = ${turnEpoch}
                      AND c.delivered_at IS NULL
                      AND c.delivery_state = 'waiting_on_tool'
                      AND c.continued_from_epoch IS NULL
                      AND c.withdrawn_at IS NULL
                      AND (c.wait_deadline_ms IS NULL OR c.wait_deadline_ms > ${claimAtMs})
                      AND (c.revision_delivered IS NULL OR c.revision_delivered <> ${row.intent_revision})
                      AND NOT EXISTS (
                        SELECT 1 FROM factory_steering_delivery_revisions d
                        WHERE d.delivery_id = c.delivery_id
                          AND d.command_id = c.command_id
                          AND d.intent_revision = ${row.intent_revision}
                      )
                      AND c.command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
                      AND NOT EXISTS (
                        SELECT 1 FROM factory_steering_stop_holds h
                        WHERE h.request_id = c.request_id AND h.step_id = c.step_id
                          AND h.state <> 'released'
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM factory_steering_commands rs WHERE rs.resend_of = c.command_id
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM factory_steering_claude_ties k
                        WHERE k.command_id = c.command_id AND k.delivery_id = c.delivery_id
                          AND k.state IN ('queued', 'dropped', 'ended', 'ran')
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM factory_steering_turn_ends te
                        WHERE te.attempt_id = ${attemptId} AND te.turn_epoch = ${turnEpoch}
                      )
                    ON CONFLICT DO NOTHING
                    RETURNING command_id
                  `;
                  return claimed.length === 0 ? null : { turnEpoch };
                }
                if (turnEpoch === null) {
                  const claimed = yield* sql`
                    INSERT INTO factory_steering_revision_followups (
                      command_id, delivery_id, source_delivery_id, intent_revision, attempt_id,
                      turn_epoch, state, sent_at, failed_at, failure
                    )
                    VALUES (
                      ${row.command_id}, ${deliveryId}, ${live.delivery_id}, ${row.intent_revision},
                      ${attemptId}, ${live.delivery_turn_epoch}, 'failed', ${claimIso}, ${claimIso},
                      'turn_ended'
                    )
                    ON CONFLICT DO NOTHING
                    RETURNING command_id
                  `;
                  return claimed.length === 0 ? null : { turnEpoch: null };
                }
                const claimed = yield* sql`
                  INSERT INTO factory_steering_revision_followups (
                    command_id, delivery_id, source_delivery_id, intent_revision, attempt_id,
                    turn_epoch, state, sent_at
                  )
                  SELECT c.command_id, ${deliveryId}, c.delivery_id, ${row.intent_revision},
                         ${attemptId}, ${turnEpoch}, 'sent', ${claimIso}
                  FROM factory_steering_commands c
                  WHERE c.command_id = ${row.command_id}
                    AND c.delivered_at IS NOT NULL
                    AND c.target_attempt_id = ${attemptId}
                    AND c.delivery_turn_epoch = ${turnEpoch}
                    AND (c.revision_delivered IS NULL OR c.revision_delivered <> ${row.intent_revision})
                    AND NOT EXISTS (
                      SELECT 1 FROM factory_steering_turn_ends te
                      WHERE te.attempt_id = ${attemptId} AND te.turn_epoch = ${turnEpoch}
                    )
                  ON CONFLICT DO NOTHING
                  RETURNING command_id
                `;
                return claimed.length === 0 ? null : { turnEpoch };
              }),
            ),
          );
          if (claim === null) return;
          sent += 1;
          if (claim.turnEpoch === null) return;
          let settled = false;
          yield* restore(
            adapter
              .deliver({
                requestId: FactoryRequestId.make(row.request_id),
                stepId: FactoryStepId.make(row.step_id),
                attemptId,
                turnEpoch: claim.turnEpoch,
                commandId: CommandId.make(row.command_id),
                deliveryId,
                content: revisionFollowUpText(row.command_id, row.intent_revision),
              })
              .pipe(
                Effect.catchTags({
                  SteeringDeliveryError: () => Effect.succeed({ _tag: "Error" } as const),
                }),
              ),
          ).pipe(
            Effect.flatMap((ack) => {
              settled = true;
              if (ack._tag === "Acknowledged") {
                return Effect.flatMap(DateTime.now, (now) =>
                  settleFollowUp(row.command_id, deliveryId, {
                    deliveredAtMs: DateTime.toEpochMillis(now),
                  }),
                );
              }
              if (ack._tag !== "Pending") {
                return settleFollowUp(row.command_id, deliveryId, {
                  failure: ack._tag === "Error" ? "adapter_error" : "adapter_refused",
                });
              }
              return Effect.void;
            }),
            Effect.onExit((exit) =>
              !settled && !Exit.isSuccess(exit)
                ? settleFollowUp(row.command_id, deliveryId, {
                    failure: Exit.hasInterrupts(exit) ? "interrupted" : "adapter_error",
                  }).pipe(
                    Effect.orElseSucceed(() => false),
                    Effect.asVoid,
                  )
                : Effect.void,
            ),
          );
        }),
      );
    }
    return sent;
  });

  type HeldOfferInput = {
    readonly entry: HeldOffer;
    readonly row: CommandRow;
    readonly target: {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
      readonly attemptId: FactoryAttemptId;
    };
    readonly turnEpoch: number;
    readonly deliveryId: string;
    readonly capabilities: SteeringDeliveryAdapter.SteeringDeliveryCapabilities;
    readonly waitId: string;
    readonly holdDeadlineMs: number;
  };

  type HeldOfferDecision =
    | { readonly _tag: "Cancel" }
    | { readonly _tag: "Stopped" }
    | {
        readonly _tag: "Release";
        readonly path: Exclude<SteeringDeliveryPath, "direct">;
      }
    | { readonly _tag: "Wait"; readonly remainingMs: number };

  const isHeldOfferStopped = Effect.fn("SteeringRouting.isHeldOfferStopped")(function* (
    row: CommandRow,
  ) {
    if ((yield* heldByOf(sql, row.request_id, row.step_id)) !== null) return true;
    const inFlight = yield* sql`
      SELECT 1 FROM factory_steering_stop_in_flight WHERE command_id = ${row.command_id} LIMIT 1
    `;
    return inFlight.length > 0;
  });

  // Inside the caller's transaction: an offer held on the server never went upstream, so a Stop
  // cancels it cleanly instead of letting a stray steer reach Claude after Stop.
  const blockStoppedHeldOfferTx = Effect.fn("SteeringRouting.blockStoppedHeldOfferTx")(function* (
    row: CommandRow,
    deliveryId: string,
    atMs: number,
  ) {
    yield* unmarkUnsent([{ commandId: row.command_id, deliveryId }]);
    const changed = yield* sql`
      UPDATE factory_steering_commands
      SET delivery_state = 'blocked', blocked_reason = 'step_stopped'
      WHERE command_id = ${row.command_id} AND delivery_id = ${deliveryId}
        AND delivery_state = 'waiting_on_tool' AND delivery_path IS NULL
        AND delivered_at IS NULL AND withdrawn_at IS NULL
      RETURNING command_id
    `;
    if (changed.length === 0) return false;
    yield* blockEvent(row, "step_stopped", atMs);
    return true;
  });

  const cancelStoppedHeldOffer = Effect.fn("SteeringRouting.cancelStoppedHeldOffer")(function* (
    row: CommandRow,
    deliveryId: string,
  ) {
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          yield* blockStoppedHeldOfferTx(row, deliveryId, nowMs);
        }),
      ),
    );
  });

  const evaluateHeldOffer = Effect.fn("SteeringRouting.evaluateHeldOffer")(function* (
    input: HeldOfferInput,
  ): Effect.fn.Return<HeldOfferDecision, RoutingError> {
    const { row, target, turnEpoch, deliveryId } = input;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const [live] = yield* store(sql<{
      readonly delivery_state: string;
      readonly delivery_id: string | null;
      readonly delivery_path: string | null;
      readonly delivered_at: string | null;
      readonly withdrawn_at: string | null;
      readonly wait_deadline_ms: number | null;
    }>`
      SELECT delivery_state, delivery_id, delivery_path, delivered_at, withdrawn_at,
             wait_deadline_ms
      FROM factory_steering_commands WHERE command_id = ${row.command_id}
    `);
    if (
      live === undefined ||
      live.delivery_id !== deliveryId ||
      live.delivery_state !== "waiting_on_tool" ||
      live.delivery_path !== null ||
      live.delivered_at !== null ||
      live.withdrawn_at !== null ||
      (live.wait_deadline_ms !== null && live.wait_deadline_ms <= nowMs)
    ) {
      return { _tag: "Cancel" } as const;
    }
    if (yield* store(isHeldOfferStopped(row))) {
      return { _tag: "Stopped" } as const;
    }
    const step = yield* coordinator.stepTarget({
      requestId: target.requestId,
      stepId: target.stepId,
    });
    if (step._tag !== "Active" || step.currentAttemptId !== target.attemptId) {
      return { _tag: "Cancel" } as const;
    }
    const openEpoch = yield* coordinator.openTurnEpoch(target.attemptId);
    const [turnEndedRow] = yield* store(sql<{ readonly turn_epoch: number }>`
      SELECT turn_epoch FROM factory_steering_turn_ends
      WHERE attempt_id = ${target.attemptId} AND turn_epoch = ${turnEpoch}
    `);
    if (openEpoch !== turnEpoch || turnEndedRow !== undefined) {
      return { _tag: "Cancel" } as const;
    }
    const status = yield* store(classificationStatus(row.command_id));
    if (status.settled) {
      return {
        _tag: "Release",
        path:
          status.revision !== null ? "single_message_with_revision" : "single_message_no_revision",
      } as const;
    }
    const openWait = yield* coordinator.openToolWait(target.attemptId, input.waitId);
    if (openWait === null) {
      return { _tag: "Release", path: "fallback_tool_returned" } as const;
    }
    if (nowMs >= input.holdDeadlineMs) {
      return { _tag: "Release", path: "fallback_bound_expired" } as const;
    }
    return {
      _tag: "Wait",
      remainingMs: Math.max(1, Math.min(OFFER_HOLD_POLL_MS, input.holdDeadlineMs - nowMs)),
    } as const;
  });

  /**
   * Atomically claims and dispatches a held Claude tool-wait offer once. Returns true when a
   * fallback offer returned Pending and followUpRevisions should be checked after heldOffers
   * cleanup in case a material revision committed while deliver() was in flight.
   */
  const releaseHeldOffer = Effect.fn("SteeringRouting.releaseHeldOffer")(function* (
    input: HeldOfferInput,
    requestedPath: Exclude<SteeringDeliveryPath, "direct">,
  ) {
    const { row, target, turnEpoch, deliveryId } = input;
    const claimed = yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const [live] = yield* sql<{
            readonly delivery_state: string;
            readonly delivery_id: string | null;
            readonly delivery_path: string | null;
            readonly delivered_at: string | null;
            readonly withdrawn_at: string | null;
            readonly wait_deadline_ms: number | null;
          }>`
            SELECT delivery_state, delivery_id, delivery_path, delivered_at, withdrawn_at,
                   wait_deadline_ms
            FROM factory_steering_commands WHERE command_id = ${row.command_id}
          `;
          if (
            live === undefined ||
            live.delivery_id !== deliveryId ||
            live.delivery_state !== "waiting_on_tool" ||
            live.delivery_path !== null ||
            live.delivered_at !== null ||
            live.withdrawn_at !== null ||
            (live.wait_deadline_ms !== null && live.wait_deadline_ms <= nowMs)
          ) {
            return null;
          }
          if (yield* isHeldOfferStopped(row)) {
            yield* blockStoppedHeldOfferTx(row, deliveryId, nowMs);
            return null;
          }
          const step = yield* coordinator.stepTarget({
            requestId: target.requestId,
            stepId: target.stepId,
          });
          if (step._tag !== "Active" || step.currentAttemptId !== target.attemptId) {
            return null;
          }
          const openEpoch = yield* coordinator.openTurnEpoch(target.attemptId);
          const [turnEndedRow] = yield* sql<{ readonly turn_epoch: number }>`
            SELECT turn_epoch FROM factory_steering_turn_ends
            WHERE attempt_id = ${target.attemptId} AND turn_epoch = ${turnEpoch}
          `;
          if (openEpoch !== turnEpoch || turnEndedRow !== undefined) {
            return null;
          }
          const binding = yield* headerBindingOf(row.command_id);
          const finalPath: Exclude<SteeringDeliveryPath, "direct"> =
            binding.kind === "material"
              ? "single_message_with_revision"
              : requestedPath === "single_message_with_revision"
                ? "single_message_no_revision"
                : requestedPath;
          const updated = yield* sql`
            UPDATE factory_steering_commands
            SET delivery_path = ${finalPath}
            WHERE command_id = ${row.command_id} AND delivery_id = ${deliveryId}
              AND delivery_state = 'waiting_on_tool' AND delivery_path IS NULL
              AND delivered_at IS NULL AND withdrawn_at IS NULL
            RETURNING command_id
          `;
          if (updated.length === 0) return null;
          if (binding.kind === "material") {
            yield* sql`
              INSERT INTO factory_steering_delivery_revisions (
                delivery_id, command_id, intent_revision
              ) VALUES (${deliveryId}, ${row.command_id}, ${binding.revision})
              ON CONFLICT DO NOTHING
            `;
          }
          return {
            content: deliveredSteerText(
              row.command_id,
              binding,
              decodeSendJson(row.payload_json).content,
            ),
            finalPath,
          };
        }),
      ),
    );
    if (claimed === null) return false;
    const ack = yield* adapter
      .deliver({
        ...target,
        turnEpoch,
        commandId: CommandId.make(row.command_id),
        deliveryId,
        content: claimed.content,
      })
      .pipe(
        Effect.catchTags({
          SteeringDeliveryError: () => Effect.succeed({ _tag: "Error" } as const),
        }),
      );
    switch (ack._tag) {
      case "Acknowledged":
        yield* recordDelivered(row.command_id, deliveryId, ack.level);
        return false;
      case "Error":
        yield* block(row, "waiting_on_tool", deliveryId, "adapter_error");
        return false;
      case "Refused":
        if (ack.allowNextTurn === false || input.capabilities.nextTurn !== true) {
          yield* block(row, "waiting_on_tool", deliveryId, "adapter_refused");
        }
        return false;
      case "Pending":
        return claimed.finalPath !== "single_message_with_revision";
    }
  });

  const startOfferHold = Effect.fn("SteeringRouting.startOfferHold")(function* (
    input: HeldOfferInput,
  ) {
    const runHold = Effect.gen(function* () {
      let checkFollowUpAfterRelease = false;
      yield* Effect.gen(function* () {
        for (;;) {
          const wake = Deferred.makeUnsafe<void>();
          input.entry.wake = wake;
          const decision = yield* evaluateHeldOffer(input);
          if (decision._tag === "Cancel") return;
          if (decision._tag === "Stopped") {
            yield* cancelStoppedHeldOffer(input.row, input.deliveryId);
            return;
          }
          if (decision._tag === "Release") {
            checkFollowUpAfterRelease = yield* releaseHeldOffer(input, decision.path);
            return;
          }
          yield* Effect.raceFirst(
            Effect.sleep(Duration.millis(decision.remainingMs)),
            Deferred.await(wake),
          );
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (heldOffers.get(input.deliveryId) === input.entry) {
              heldOffers.delete(input.deliveryId);
            }
          }),
        ),
      );
      if (checkFollowUpAfterRelease) {
        const [followUpDue] = yield* store(sql<{ readonly command_id: string }>`
          SELECT r.command_id FROM factory_steering_revisions r
          JOIN factory_steering_commands c ON c.command_id = r.command_id
          WHERE r.command_id = ${input.row.command_id}
            AND (c.revision_delivered IS NULL OR c.revision_delivered <> r.intent_revision)
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_delivery_revisions d
              WHERE d.delivery_id = c.delivery_id
                AND d.command_id = c.command_id
                AND d.intent_revision = r.intent_revision
            )
            AND NOT EXISTS (
              SELECT 1 FROM factory_steering_revision_followups f
              WHERE f.command_id = r.command_id
            )
          LIMIT 1
        `);
        if (followUpDue !== undefined) {
          yield* triggerFollowUp("Steering could not follow up a released fallback offer");
        }
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("factory.steering.offer-hold-failed", {
          commandId: input.row.command_id,
          deliveryId: input.deliveryId,
          cause,
        }),
      ),
    );
    yield* FiberSet.run(offerHoldFibers, runHold);
  });

  const nextTurnFor = Effect.fn("SteeringRouting.nextTurnFor")(function* (commandId: CommandId) {
    const row = yield* store(readCommand(commandId));
    if (row?.target_attempt_id == null) return false;
    const capabilities = yield* adapter
      .capabilities({
        requestId: FactoryRequestId.make(row.request_id),
        stepId: FactoryStepId.make(row.step_id),
        attemptId: FactoryAttemptId.make(row.target_attempt_id),
      })
      .pipe(Effect.orElseSucceed(() => "error" as const));
    return capabilities === "error" ? capabilities : capabilities?.nextTurn === true;
  });

  // A new hand-off that joins the continuation of the attempt's latest turn (Change A), or null.
  // Never one a Stop caught in flight (Fable 02:47 UTC) or one its author has sent again.
  const carryOne = Effect.fn("SteeringRouting.carryOne")(function* (
    commandId: string,
    deliveryId: string,
    from: ReadonlyArray<SteeringBlockedReason>,
    now: DateTime.Utc,
  ) {
    const row = yield* readCommand(commandId);
    const [bound] = yield* sql<{ readonly delivery_turn_epoch: number | null }>`
      SELECT delivery_turn_epoch FROM factory_steering_commands
      WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
    `;
    if (row?.target_attempt_id == null || bound?.delivery_turn_epoch == null) return null;
    const [claimed] = yield* sql<{ readonly delivery_id: string }>`
      UPDATE factory_steering_commands
      SET delivery_state = 'routed', routed_at = ${DateTime.formatIso(now)},
          delivery_seq = delivery_seq + 1,
          delivery_id = command_id || '#' || (delivery_seq + 1),
          delivery_turn_epoch = NULL, continued_from_epoch = NULL,
          delivered_at = NULL, delivery_level = NULL, wait_id = NULL,
          wait_deadline_ms = NULL, wait_class = NULL, wait_label = NULL, wait_started_ms = NULL,
          blocked_reason = NULL, reroute_owed = NULL
      WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
        AND delivered_at IS NULL
        AND (delivery_state IN ('routed', 'waiting_on_tool') OR (
          delivery_state = 'blocked' AND blocked_reason IN ${sql.in(from)}
        ))
        AND command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
        AND NOT EXISTS (
          SELECT 1 FROM factory_steering_commands r WHERE r.resend_of = ${commandId}
        )
        -- Its tie as it stands now: a report read late never carries on one Claude has since
        -- run or still holds (Sol R2-1). A hand-off with no tie never reached Claude's queue.
        AND NOT EXISTS (
          SELECT 1 FROM factory_steering_claude_ties k
          WHERE k.command_id = ${commandId} AND k.delivery_id = ${deliveryId}
            AND k.state NOT IN ('dropped', 'ended')
        )
      RETURNING delivery_id
    `;
    if (claimed === undefined) return null;
    // Sol R1 B1: original unread hand-off was carried into a continuation, so any pending
    // revision follow-up bound to that replaced delivery must fail.
    yield* sql`
      UPDATE factory_steering_revision_followups
      SET state = 'failed', failed_at = ${DateTime.formatIso(now)}, failure = 'original_carried'
      WHERE command_id = ${commandId}
        AND (source_delivery_id IS NULL OR source_delivery_id = ${deliveryId})
        AND state = 'sent'
    `;
    const attemptId = FactoryAttemptId.make(row.target_attempt_id);
    yield* appendEvent({
      ...eventFor(row),
      payload: {
        type: "steer.continued",
        commandId: CommandId.make(commandId),
        deliveryState: "routed",
        attemptId,
        fromDeliveryId: deliveryId,
        deliveryId: claimed.delivery_id,
        fromTurnEpoch: bound.delivery_turn_epoch,
      },
    });
    return yield* joinContinuation(row, attemptId, claimed.delivery_id);
  });

  // In observeLate's transaction. With it go the attempt's other hand-offs Claude has given up
  // (a session's end reports each in turn), so one continuation carries them all (Sol S4).
  // Null leaves the reported hand-off to be blocked as before.
  const carryOn = Effect.fn("SteeringRouting.carryOn")(function* (
    row: CommandRow,
    deliveryId: string,
    from: ReadonlyArray<SteeringBlockedReason>,
    now: DateTime.Utc,
  ) {
    const attemptId = FactoryAttemptId.make(row.target_attempt_id ?? "");
    const reported = yield* carryOne(row.command_id, deliveryId, from, now);
    if (reported === null) return null;
    const givenUp = yield* sql<{ readonly command_id: string; readonly delivery_id: string }>`
      SELECT c.command_id, c.delivery_id FROM factory_steering_commands c
      JOIN factory_steering_claude_ties k
        ON k.command_id = c.command_id AND k.delivery_id = c.delivery_id
      WHERE c.target_attempt_id = ${attemptId} AND k.state IN ('dropped', 'ended')
      ORDER BY c.receipt_order
    `;
    const joined: Array<unknown> = [reported];
    for (const other of givenUp) {
      joined.push(yield* carryOne(other.command_id, other.delivery_id, from, now));
    }
    for (const epoch of new Set(joined)) {
      if (typeof epoch === "number") yield* sql.afterCommit(startContinuation(attemptId, epoch));
    }
    return true;
  });

  const observeLate: SteeringRouting["Service"]["observeLate"] = Effect.fn(
    "SteeringRouting.observeLate",
  )(function* ({ commandId, deliveryId, reason }) {
    if (followUpRevisionOf(commandId, deliveryId) !== null) {
      return { recorded: yield* settleFollowUp(commandId, deliveryId, { failure: reason }) };
    }
    const from = LATE_FROM[reason];
    // B1-14 section 3: a hand-off Claude dropped, or never ran before its session ended, is back
    // with the factory, which carries it on as a turn end would.
    const carries =
      reason === "adapter_refused" || reason === "session_ended_unrun"
        ? yield* nextTurnFor(commandId)
        : false;
    // Unknown for now: a tied hand-off is left as it is, so the carryReleased sweep asks again
    // (Sol R3-1). One with no tie has nothing to recover it by: Blocked, for its author (R4-1).
    if (carries === "error") {
      const tied = yield* store(sql`
        SELECT 1 FROM factory_steering_claude_ties
        WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
      `);
      if (tied.length > 0) return { recorded: false };
    }
    const recorded = yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* readCommand(commandId);
          if (row === undefined) return false;
          const now = yield* DateTime.now;
          if (carries === true && row.target_attempt_id !== null) {
            const carried = yield* carryOn(row, deliveryId, from, now);
            if (carried !== null) return carried;
          }
          // The old steer ran, whatever state a later verdict has put it in since (Sol S1).
          if (reason === "ran_after_turn") yield* markDuplicate(commandId, now);
          const changed = yield* sql`
            UPDATE factory_steering_commands
            SET delivery_state = 'blocked', blocked_reason = ${reason}
            WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
              AND delivered_at IS NULL
              AND (delivery_state IN ('routed', 'waiting_on_tool') OR (
                delivery_state = 'blocked' AND blocked_reason IN ${sql.in(from)}
              ))
            RETURNING command_id
          `;
          if (changed.length === 0) return false;
          // Sol R1 B1: original unread hand-off was reported late/dropped, so fail any pending
          // revision follow-up bound to it.
          yield* sql`
            UPDATE factory_steering_revision_followups
            SET state = 'failed', failed_at = ${DateTime.formatIso(now)}, failure = ${reason}
            WHERE command_id = ${commandId}
              AND (source_delivery_id IS NULL OR source_delivery_id = ${deliveryId})
              AND state = 'sent'
          `;
          yield* blockEvent(row, reason, DateTime.toEpochMillis(now));
          return true;
        }),
      ),
    );
    return { recorded };
  });

  const expireToolWaits: SteeringRouting["Service"]["expireToolWaits"] = Effect.fn(
    "SteeringRouting.expireToolWaits",
  )(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const due = yield* store(sql<CommandRow>`
      SELECT command_id, request_id, step_id, kind, target_attempt_id, payload_json,
             delivery_state, delivered_at, delivery_level, delivery_id, wait_deadline_ms,
             wait_class, wait_started_ms
      FROM factory_steering_commands
      WHERE delivery_state = 'waiting_on_tool' AND wait_deadline_ms <= ${nowMs}
      ORDER BY receipt_order
    `);
    let count = 0;
    for (const row of due) {
      if (yield* block(row, "waiting_on_tool", row.delivery_id, "tool_wait_deadline")) count += 1;
    }
    return count;
  });

  const selectMoved = (attemptId: FactoryAttemptId, turnEpoch: number) => sql<CommandRow>`
    SELECT command_id, request_id, step_id, kind, target_attempt_id, payload_json,
           delivery_state, delivered_at, delivery_level, delivery_id, wait_deadline_ms,
           wait_class, wait_started_ms
    FROM factory_steering_commands
    WHERE target_attempt_id = ${attemptId} AND continued_from_epoch = ${turnEpoch}
      AND delivery_state = 'routed' AND delivered_at IS NULL
      -- Caught in flight by a Stop: never carried on by the server (Fable 02:47 UTC).
      AND command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
    ORDER BY receipt_order
  `;

  // The hand-offs a `starting` continuation was authorized with, under the ids it sent them as.
  const authorizedSet = Effect.fn("SteeringRouting.authorizedSet")(function* (json: string) {
    const rows: Array<CommandRow> = [];
    for (const delivery of startingSet(json).deliveries) {
      const row = yield* readCommand(delivery.commandId);
      if (row !== undefined) rows.push({ ...row, delivery_id: delivery.deliveryId });
    }
    return rows;
  });

  // Records what starting the turn's continuation did, once, and marks it started. Returns
  // whether this call recorded it, so starting it again never repeats its event.
  const decideContinuation = Effect.fn("SteeringRouting.decideContinuation")(function* (
    attemptId: FactoryAttemptId,
    turnEpoch: number,
    moved: ReadonlyArray<CommandRow>,
    outcome: "dispatched" | "refused" | "stopped" | "rerouted",
    dispatched?: { readonly runId: string; readonly queuedAheadRunIds: ReadonlyArray<string> },
    waitedMs: number | null = null,
  ) {
    yield* sql`
      UPDATE factory_steering_turn_ends SET continuation = 'started'
      WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
        AND continuation IN ('pending', 'starting')
    `;
    const first = moved[0];
    if (first === undefined) return false;
    const recorded = yield* sql`
      INSERT INTO factory_steering_continuations (
        attempt_id, turn_epoch, request_id, step_id, outcome, decided_at, deliveries_json,
        run_id, queued_ahead_json, classification_wait_ms
      ) VALUES (
        ${attemptId}, ${turnEpoch}, ${first.request_id}, ${first.step_id}, ${outcome},
        ${DateTime.formatIso(yield* DateTime.now)},
        ${encodeDeliveriesJson(
          moved.map((row) => ({ commandId: row.command_id, deliveryId: row.delivery_id ?? "" })),
        )},
        ${dispatched?.runId ?? null}, ${encodeRunIdsJson(dispatched?.queuedAheadRunIds ?? [])},
        ${waitedMs}
      )
      ON CONFLICT DO NOTHING
      RETURNING attempt_id
    `;
    return recorded.length > 0;
  });

  // Back to `received`, so routing takes it like any new Send: condition (i)4, or a step that
  // moved to another attempt before its continuation could start.
  const unclaimMoved = (row: CommandRow, owed: "route" | "open_turn") => sql`
    UPDATE factory_steering_commands
    SET delivery_state = 'received', continued_from_epoch = NULL, delivery_turn_epoch = NULL,
        reroute_owed = ${owed}
    WHERE command_id = ${row.command_id} AND delivery_id = ${row.delivery_id}
      AND delivery_state = 'routed' AND delivered_at IS NULL
  `;

  // A continuation's first turn took its hand-offs as its own input: each is delivered.
  const settleLinked = Effect.fn("SteeringRouting.settleLinked")(function* (
    attemptId: FactoryAttemptId,
  ) {
    const [firstTurn] = yield* sql<{
      readonly started_at_ms: number;
      readonly turn_epoch: number | null;
    }>`
      SELECT started_at_ms, turn_epoch FROM factory_steering_attempt_first_turns
      WHERE attempt_id = ${attemptId}
    `;
    // Not begun yet: its first turn's start settles them.
    if (firstTurn === undefined) return;
    const linked = yield* sql<{ readonly attempt_id: string; readonly deliveries_json: string }>`
      SELECT attempt_id, deliveries_json FROM factory_steering_continuations
      WHERE linked_attempt_id = ${attemptId}
    `;
    for (const row of linked) {
      for (const delivery of decodeDeliveriesJson(row.deliveries_json)) {
        // The first turn owns attribution and any revision follow-up. Its receipt
        // satisfies a waiting re-claim only if it carried the same bound revision.
        yield* sql`
          UPDATE factory_steering_commands
          SET target_attempt_id = ${attemptId}, delivery_id = ${delivery.deliveryId},
              delivery_state = CASE WHEN delivery_id = ${delivery.deliveryId} THEN delivery_state ELSE 'routed' END,
              blocked_reason = CASE WHEN delivery_id = ${delivery.deliveryId} THEN blocked_reason END,
              delivery_turn_epoch = COALESCE(${firstTurn.turn_epoch}, delivery_turn_epoch)
          WHERE command_id = ${delivery.commandId} AND delivered_at IS NULL
            AND (delivery_id = ${delivery.deliveryId} OR (
              target_attempt_id = ${row.attempt_id} AND delivery_state = 'blocked'
              AND blocked_reason = 'target_kept_changing'
              AND EXISTS (
                SELECT 1 FROM factory_steering_delivery_revisions d
                JOIN factory_steering_revisions r ON r.command_id = d.command_id
                  AND r.intent_revision = d.intent_revision
                WHERE d.delivery_id = ${delivery.deliveryId} AND d.command_id = ${delivery.commandId}
              )
            ))
        `;
        yield* recordDelivered(
          delivery.commandId,
          delivery.deliveryId,
          "turn_started",
          firstTurn.started_at_ms,
        );
      }
    }
  });

  // B1-14 (Fable 15:39 UTC): the step's next attempt is the continuation's run. Linked once,
  // from whichever side sees both first: the run's registration or the dispatch's record.
  const linkContinuation = Effect.fn("SteeringRouting.linkContinuation")(function* (
    attemptId: FactoryAttemptId,
    runId: string,
  ) {
    const [linked] = yield* sql<{
      readonly attempt_id: string;
      readonly turn_epoch: number;
      readonly request_id: string;
      readonly step_id: string;
    }>`
      UPDATE factory_steering_continuations
      SET linked_attempt_id = ${attemptId}, linked_at = ${DateTime.formatIso(yield* DateTime.now)}
      WHERE run_id = ${runId} AND outcome = 'dispatched' AND linked_attempt_id IS NULL
      RETURNING attempt_id, turn_epoch, request_id, step_id
    `;
    if (linked === undefined) return;
    yield* appendEvent({
      requestId: FactoryRequestId.make(linked.request_id),
      stepId: FactoryStepId.make(linked.step_id),
      attemptId,
      payload: {
        type: "steer.continuation_linked",
        attemptId,
        continuesAttemptId: FactoryAttemptId.make(linked.attempt_id),
        fromTurnEpoch: linked.turn_epoch,
        cause: "continuation",
      },
    });
    yield* settleLinked(attemptId);
    yield* routeLinkedWaiting(attemptId);
  });

  // Fable 17:51 UTC: a Send that found a continuation started goes to its run's attempt, with no
  // retry spent, once that attempt is linked and has begun its first turn (Sol L1: before it there
  // is no turn to join). Called from the link and the first turn's start; marked owed, so a crash
  // before routing leaves it to the sweep, still uncharged.
  const routeLinkedWaiting = Effect.fn("SteeringRouting.routeLinkedWaiting")(function* (
    attemptId: FactoryAttemptId,
  ) {
    const waiting = yield* sql<{ readonly command_id: string }>`
      WITH RECURSIVE continued(attempt_id) AS (
        SELECT attempt_id FROM factory_steering_continuations WHERE linked_attempt_id = ${attemptId}
        UNION
        SELECT k.attempt_id FROM factory_steering_continuations k
        JOIN continued ON k.linked_attempt_id = continued.attempt_id
      )
      UPDATE factory_steering_commands
      SET delivery_state = 'received', blocked_reason = NULL, reroute_owed = 'route'
      WHERE delivery_state = 'blocked' AND blocked_reason = 'target_kept_changing'
        AND target_attempt_id IN (SELECT attempt_id FROM continued)
        AND EXISTS (
          SELECT 1 FROM factory_steering_attempt_first_turns WHERE attempt_id = ${attemptId}
        )
        AND NOT EXISTS (
          SELECT 1 FROM factory_steering_commands r
          WHERE r.resend_of = factory_steering_commands.command_id
        )
        AND command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
      RETURNING command_id
    `;
    if (waiting.length > 0) {
      yield* sql.afterCommit(
        Effect.forEach(waiting, (row) => routeToCurrent(CommandId.make(row.command_id)), {
          discard: true,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Steering could not route a Send to a linked continuation", cause),
          ),
        ),
      );
    }
  });

  /**
   * Fable 23:40 UTC (R3-1, R3-8): upstream could not say whether it holds a `starting`
   * continuation, or a send failed while it holds none. It stays `starting`, counted and shown
   * from the first failure, and is asked again later: never delivered, refused or idle.
   */
  const unconfirmed = Effect.fn("SteeringRouting.unconfirmed")(function* (
    attemptId: FactoryAttemptId,
    turnEpoch: number,
  ) {
    // Sol R4-3: scheduled first, so a failure to record the failure still leaves it asked again.
    yield* FiberSet.run(
      waits,
      Effect.andThen(
        Effect.sleep(CONTINUATION_CHECK_RETRY),
        Effect.suspend(() => askAgain(attemptId, turnEpoch)),
      ),
    );
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const [counted] = yield* sql<{
            readonly continuation_check_failures: number;
            readonly starting_deliveries_json: string | null;
          }>`
            UPDATE factory_steering_turn_ends
            SET continuation_check_failures = continuation_check_failures + 1
            WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
              AND continuation = 'starting'
            RETURNING continuation_check_failures, starting_deliveries_json
          `;
          if (counted?.continuation_check_failures !== 1) return;
          const carried =
            counted.starting_deliveries_json === null
              ? yield* selectMoved(attemptId, turnEpoch)
              : yield* authorizedSet(counted.starting_deliveries_json);
          const first = carried[0];
          if (first === undefined) return;
          yield* appendEvent({
            requestId: FactoryRequestId.make(first.request_id),
            stepId: FactoryStepId.make(first.step_id),
            attemptId,
            payload: {
              type: "steer.continuation_unconfirmed",
              fromAttemptId: attemptId,
              fromTurnEpoch: turnEpoch,
              commandIds: carried.map((row) => CommandId.make(row.command_id)),
            },
          });
        }),
      ),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Steering could not record an unconfirmed continuation", cause),
      ),
    );
    return false;
  });

  // A Stop marked these hand-offs in flight, but they never reached the agent: unmarked, whatever
  // their Send's state now (Sol R3-3), and a Stop with none left in flight no longer waits on them.
  // Only these hand-offs' marks: a newer one of a re-claimed Send keeps its own (Sol R5-3). A mark
  // from before migration 35 names no hand-off; it goes only while the Send still has this one.
  const unmarkUnsent = Effect.fn("SteeringRouting.unmarkUnsent")(function* (
    deliveries: ReadonlyArray<{ readonly commandId: string; readonly deliveryId: string }>,
  ) {
    const unmarked: Array<{ readonly stop_command_id: string }> = [];
    for (const { commandId, deliveryId } of deliveries) {
      unmarked.push(
        ...(yield* sql<{ readonly stop_command_id: string }>`
          DELETE FROM factory_steering_stop_in_flight
          WHERE command_id = ${commandId}
            AND (delivery_id = ${deliveryId} OR (delivery_id IS NULL AND EXISTS (
              SELECT 1 FROM factory_steering_commands
              WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
                AND delivered_at IS NULL
            )))
          RETURNING stop_command_id
        `),
      );
    }
    for (const stop of new Set(unmarked.map((row) => row.stop_command_id))) {
      yield* sql`
        UPDATE factory_steering_stop_holds SET in_flight_until = NULL
        WHERE command_id = ${stop} AND NOT EXISTS (
          SELECT 1 FROM factory_steering_stop_in_flight WHERE stop_command_id = ${stop}
        )
      `;
    }
  });

  // Upstream refused it and holds none of it: its hand-offs block, no Stop counts them in flight
  // (Sol R4-7), and the turn end is settled, all at once.
  const refuseContinuation = Effect.fn("SteeringRouting.refuseContinuation")(function* (
    attemptId: FactoryAttemptId,
    turnEpoch: number,
    moved: ReadonlyArray<CommandRow>,
    waitedMs: number | null,
  ) {
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* unmarkUnsent(
            moved.map((row) => ({ commandId: row.command_id, deliveryId: row.delivery_id ?? "" })),
          );
          for (const row of moved) {
            yield* block(row, "routed", row.delivery_id ?? "", "adapter_refused");
          }
          yield* decideContinuation(attemptId, turnEpoch, moved, "refused", undefined, waitedMs);
        }),
      ),
    );
    return false;
  });

  // Records the continuation upstream took, from its run, once.
  const settleContinuation = Effect.fn("SteeringRouting.settleContinuation")(function* (
    attemptId: FactoryAttemptId,
    turnEpoch: number,
    moved: ReadonlyArray<CommandRow>,
    run: { readonly runId: RunId; readonly queuedAheadRunIds: ReadonlyArray<RunId> },
    waitedMs: number | null,
  ) {
    const first = moved[0];
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const recorded = yield* decideContinuation(
            attemptId,
            turnEpoch,
            moved,
            "dispatched",
            run,
            waitedMs,
          );
          if (!recorded || first === undefined) return;
          yield* appendEvent({
            requestId: FactoryRequestId.make(first.request_id),
            stepId: FactoryStepId.make(first.step_id),
            attemptId,
            payload: {
              type: "steer.continuation_dispatched",
              fromAttemptId: attemptId,
              fromTurnEpoch: turnEpoch,
              commandIds: moved.map((row) => CommandId.make(row.command_id)),
              runId: run.runId,
              queuedAheadRunIds: run.queuedAheadRunIds,
            },
          });
          // The ingestor may have registered the run already.
          const next = yield* coordinator.attemptOfRun(run.runId);
          if (next !== null) yield* linkContinuation(next, run.runId);
        }),
      ),
    );
    return true;
  });

  // Starts the continuation recorded for a turn end, once the attempt's run has ended. A crash
  // between authorizing and recording leaves it `starting`; upstream's receipt then says whether
  // it was sent (R2-3 option B), and one it holds is never sent again (R3-1).
  const dispatchContinuation = Effect.fn("SteeringRouting.dispatchContinuation")(
    function* (
      attemptId: FactoryAttemptId,
      turnEpoch: number,
      liftThrough: number | undefined,
      waitedMs: number | null,
    ) {
      // Fable 23:13 UTC (R2-3, option B): before a `starting` one goes on, upstream says
      // whether it holds it. Only this continuation's owner sends it, and it awaits each send, so
      // no send for its key is in flight while it asks: the answer is final.
      let gate: ContinuationGate = { _tag: "Recheck" };
      // Rechecked only if it became `starting` after upstream was asked.
      while (gate._tag === "Recheck") {
        const [peek] = yield* store(sql<{
          readonly continuation: string | null;
          readonly starting_deliveries_json: string | null;
        }>`
          SELECT continuation, starting_deliveries_json FROM factory_steering_turn_ends
          WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
        `);
        let upstream: SteeringDeliveryAdapter.SteeringContinuationHeld | undefined;
        if (peek?.continuation === "starting") {
          const saved = peek.starting_deliveries_json && startingSet(peek.starting_deliveries_json);
          const answer = yield* adapter
            .continuationSent({
              attemptId,
              fromTurnEpoch: turnEpoch,
              ...(saved && "textSha256" in saved ? { textSha256: saved.textSha256 } : {}),
            })
            .pipe(Effect.option);
          // Condition 5: it stays `starting`, counted and shown, and is asked again later.
          if (Option.isNone(answer)) return yield* unconfirmed(attemptId, turnEpoch);
          upstream = answer.value;
        }
        gate = yield* store(
          sql.withTransaction(
            Effect.gen(function* () {
              const [turnEnd] = yield* sql<{
                readonly continuation: string | null;
                readonly starting_deliveries_json: string | null;
              }>`
                SELECT continuation, starting_deliveries_json FROM factory_steering_turn_ends
                WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
              `;
              if (turnEnd?.continuation === "starting") {
                if (
                  upstream === undefined ||
                  peek?.starting_deliveries_json !== turnEnd.starting_deliveries_json
                )
                  return { _tag: "Recheck" } as const;
                if (upstream._tag !== "Absent") {
                  // What upstream holds or refused is exactly the hand-offs it was authorized with
                  // (R2-3, 3c), whatever a Stop, withdrawal or verdict did to them since. One
                  // authorized before migration 34 kept no list: as before.
                  const moved =
                    turnEnd.starting_deliveries_json === null
                      ? yield* selectMoved(attemptId, turnEpoch)
                      : yield* authorizedSet(turnEnd.starting_deliveries_json);
                  // R3-1: upstream's own receipt says rejected, so nothing reached the agent.
                  return upstream._tag === "Held"
                    ? ({ _tag: "Held", moved, run: upstream } as const)
                    : ({ _tag: "Refuse", moved } as const);
                }
                // Upstream never got it: nothing was sent, so it goes through the gate again with
                // what it carries now. The revisions its unsent message named are forgotten.
                if (turnEnd.starting_deliveries_json !== null) {
                  const unsent = startingSet(turnEnd.starting_deliveries_json).deliveries;
                  if (unsent.length > 0) {
                    const ids = unsent.map((delivery) => delivery.deliveryId);
                    yield* sql`
                      DELETE FROM factory_steering_delivery_revisions
                      WHERE delivery_id IN ${sql.in(ids)}
                    `;
                    // A Stop took them as in flight; they never left, so the gate Blocks them
                    // step_stopped, as for a continuation not yet started (holdStep).
                    yield* unmarkUnsent(unsent);
                  }
                }
                yield* sql`
                  UPDATE factory_steering_turn_ends
                  SET continuation = 'pending', starting_deliveries_json = NULL
                  WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
                `;
              } else if (turnEnd?.continuation !== "pending") return { _tag: "None" } as const;
              // Any hand-off it carries names the step; with none, there is nothing to start.
              const [first] = yield* selectMoved(attemptId, turnEpoch);
              if (first === undefined) {
                yield* decideContinuation(
                  attemptId,
                  turnEpoch,
                  [],
                  "rerouted",
                  undefined,
                  waitedMs,
                );
                return { _tag: "None" } as const;
              }
              const step = yield* coordinator.stepTarget({
                requestId: FactoryRequestId.make(first.request_id),
                stepId: FactoryStepId.make(first.step_id),
              });
              // Condition (i)4: never while the attempt's run is still going; its end starts it.
              if (step._tag === "Active" && step.currentAttemptId === attemptId) {
                return { _tag: "Waiting" } as const;
              }
              // Section 5: a stopped step starts nothing. Settled here, so `starting` always means
              // an authorized dispatch.
              if ((yield* heldByOf(sql, first.request_id, first.step_id)) !== null) {
                const moved = yield* selectMoved(attemptId, turnEpoch);
                for (const row of moved) {
                  yield* block(row, "routed", row.delivery_id ?? "", "step_stopped");
                }
                yield* decideContinuation(
                  attemptId,
                  turnEpoch,
                  moved,
                  "stopped",
                  undefined,
                  waitedMs,
                );
                return { _tag: "None" } as const;
              }
              // F1: a restart continuation will run on with its hand-offs as ordinary Sends, so the
              // step result reads them. Its first turn, or its end, asks again.
              if (
                stillTargets(step, attemptId) &&
                adapter.restartContinues !== undefined &&
                (yield* adapter
                  .restartContinues({ attemptId })
                  .pipe(Effect.orElseSucceed(() => false)))
              ) {
                return { _tag: "Waiting" } as const;
              }
              // The step went on in another attempt: its hand-offs go there as ordinary Sends.
              if (!stillTargets(step, attemptId)) {
                const moved = yield* selectMoved(attemptId, turnEpoch);
                for (const row of moved) yield* unclaimMoved(row, "route");
                yield* decideContinuation(
                  attemptId,
                  turnEpoch,
                  moved,
                  "rerouted",
                  undefined,
                  waitedMs,
                );
                return { _tag: "Moved", moved } as const;
              }
              // Known defect (Fable 00:44 UTC, R5-2): a Send joining after the wait's last look rides
              // with its verdict pending, not waited for here.
              // In one statement with the mode, so a freeze committed first keeps it pending for
              // the lift; one authorized first goes ahead, as a claimed effect does. Drain allows.
              const authorized = yield* sql`
                UPDATE factory_steering_turn_ends SET continuation = 'starting'
                WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
                  AND continuation = 'pending'
                  AND COALESCE(
                    (SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1),
                    'open'
                  ) <> 'freeze'
                  -- Sol L2: while a lift from freeze is owed, only the lift starts one, after its
                  -- held Sends have joined; a run's or turn's end leaves it pending until then.
                  -- Sol L4: a lift starts one only while no newer lift is owed.
                  AND NOT EXISTS (
                    SELECT 1 FROM factory_steering_control_changes
                    WHERE previous_mode = 'freeze' AND mode <> 'freeze' AND lift_completed_at IS NULL
                      AND seq > ${liftThrough ?? -1}
                  )
                RETURNING attempt_id
              `;
              if (authorized.length === 0) return { _tag: "Waiting" } as const;
              // Read with the authorization, so every Send that joined before it goes along, and
              // kept with it: once `starting`, its set never changes (R2-3).
              const moved = yield* selectMoved(attemptId, turnEpoch);
              // A later verdict can change a header. Pin precisely what this attempt will send.
              const deliveries = yield* Effect.forEach(moved, (row) =>
                Effect.map(deliveredContent(row, row.delivery_id ?? ""), (content) => ({
                  commandId: CommandId.make(row.command_id),
                  deliveryId: row.delivery_id ?? "",
                  content,
                })),
              );
              const textSha256 = sha256Hex(continuationText(deliveries.map((d) => d.content)));
              yield* sql`
                UPDATE factory_steering_turn_ends
                SET starting_deliveries_json = ${encodeStarting({
                  deliveries: deliveries.map(({ commandId, deliveryId }) => ({
                    commandId,
                    deliveryId,
                  })),
                  textSha256,
                })}
                WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
              `;
              return { _tag: "Start", moved, deliveries, textSha256 } as const;
            }),
          ),
        );
      }
      switch (gate._tag) {
        case "None":
        case "Waiting":
          return false;
        case "Moved":
          for (const row of gate.moved) yield* routeToCurrent(CommandId.make(row.command_id));
          return true;
        case "Held":
          return yield* settleContinuation(attemptId, turnEpoch, gate.moved, gate.run, waitedMs);
        case "Refuse":
          return yield* refuseContinuation(attemptId, turnEpoch, gate.moved, waitedMs);
        case "Start":
          break;
      }
      const first = gate.moved[0];
      if (first === undefined) {
        yield* store(decideContinuation(attemptId, turnEpoch, [], "rerouted", undefined, waitedMs));
        return false;
      }
      const ack = yield* adapter
        .continueTurn({
          requestId: FactoryRequestId.make(first.request_id),
          stepId: FactoryStepId.make(first.step_id),
          attemptId,
          fromTurnEpoch: turnEpoch,
          deliveries: gate.deliveries,
        })
        .pipe(
          Effect.catchTags({
            SteeringDeliveryError: () => Effect.succeed({ _tag: "Error" } as const),
          }),
        );
      if (ack._tag === "Dispatched") {
        return yield* settleContinuation(attemptId, turnEpoch, gate.moved, ack, waitedMs);
      }
      // Fable 23:40 UTC (R3-1): nothing is terminal until upstream says what it holds. Refused is
      // terminal only once it holds none of it, or its receipt says rejected.
      const after = yield* adapter
        .continuationSent({ attemptId, fromTurnEpoch: turnEpoch, textSha256: gate.textSha256 })
        .pipe(Effect.option);
      if (Option.isSome(after) && after.value._tag === "Held") {
        return yield* settleContinuation(attemptId, turnEpoch, gate.moved, after.value, waitedMs);
      }
      if (Option.isSome(after) && (after.value._tag === "Rejected" || ack._tag === "Refused")) {
        return yield* refuseContinuation(attemptId, turnEpoch, gate.moved, waitedMs);
      }
      return yield* unconfirmed(attemptId, turnEpoch);
    },
    (effect, attemptId, turnEpoch) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Steering continuation could not be started", cause).pipe(
            // Sol R4-3: a failure, say a record rolled back after upstream accepted it, is asked
            // again from upstream's receipt, counted and shown; a `starting` one never strands.
            Effect.andThen(Cause.hasFails(cause) ? unconfirmed(attemptId, turnEpoch) : Effect.void),
            Effect.as(false),
          ),
        ),
      ),
  );

  // A Send the continuation carries whose verdict is not in yet: its hold still waits for one.
  const classifying = (attemptId: FactoryAttemptId, turnEpoch: number) =>
    sql<{ readonly command_id: string }>`
      SELECT c.command_id FROM factory_steering_commands c
      JOIN factory_steering_holds h ON h.command_id = c.command_id
      WHERE c.target_attempt_id = ${attemptId} AND c.continued_from_epoch = ${turnEpoch}
        AND c.delivery_state = 'routed' AND c.delivered_at IS NULL
        AND c.command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
        AND h.state = 'held' AND h.classification = 'pending' AND h.frozen_at IS NULL
      LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

  // Whether any of these continuations carries a Send still waiting for its verdict.
  const anyClassifying = (
    keys: ReadonlyArray<{ readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }>,
  ) =>
    Effect.forEach(keys, (key) => classifying(key.attemptId, key.turnEpoch)).pipe(
      Effect.map((pending) => pending.some(Boolean)),
      Effect.orElseSucceed(() => false),
    );

  /**
   * Fable 22:16 UTC (Option A): waits, at most `classificationWaitMs`, for the verdicts of the Sends
   * these continuations carry, all at once. Returns when it waited; null when nothing was due.
   */
  const awaitVerdicts = Effect.fn("SteeringRouting.awaitVerdicts")(function* (
    keys: ReadonlyArray<{ readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }>,
  ) {
    if (classificationWaitMs <= 0 || !(yield* anyClassifying(keys))) return null;
    const fromMs = DateTime.toEpochMillis(yield* DateTime.now);
    yield* anyClassifying(keys).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(CONTINUATION_CLASSIFICATION_POLL),
        until: (still) => !still,
      }),
      Effect.timeoutOption(Duration.millis(classificationWaitMs)),
    );
    return { fromMs, toMs: DateTime.toEpochMillis(yield* DateTime.now) };
  });

  /**
   * The owner's wait for the verdicts of the Sends its continuation carries, until none is pending
   * or its deadline passes. The deadline starts with its first wait and never moves later; a lift's
   * finished wait may bring it forward (Sol R4-4), seen at the next look.
   */
  const awaitOwnVerdicts = Effect.fn("SteeringRouting.awaitOwnVerdicts")(function* (
    owner: ContinuationOwner,
    attemptId: FactoryAttemptId,
    turnEpoch: number,
  ) {
    if (classificationWaitMs <= 0) return null;
    const pending = classifying(attemptId, turnEpoch).pipe(Effect.orElseSucceed(() => false));
    if (!(yield* pending)) return null;
    const fromMs = DateTime.toEpochMillis(yield* DateTime.now);
    owner.deadlineMs ??= fromMs + classificationWaitMs;
    const over = Effect.map(
      DateTime.now,
      (now) => DateTime.toEpochMillis(now) >= (owner.deadlineMs ?? 0),
    );
    yield* Effect.gen(function* () {
      return !(yield* pending) || (yield* over);
    }).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(CONTINUATION_CLASSIFICATION_POLL),
        until: (done) => done,
      }),
      Effect.timeoutOption(Duration.millis(Math.max(0, owner.deadlineMs - fromMs))),
    );
    return { fromMs, toMs: DateTime.toEpochMillis(yield* DateTime.now) };
  });

  /**
   * Fable 22:38 UTC (S3, S5): one owner per continuation in this process. A trigger while it runs
   * asks it to try again once done, so none starts it beside the owner; a lift waits for it (S4).
   * Stop, freeze and drain are read at authorization, after the wait. No wait due: it starts inline.
   */
  const startContinuation = Effect.fn("SteeringRouting.startContinuation")(function* (
    attemptId: FactoryAttemptId,
    turnEpoch: number,
    liftThrough?: number,
    // A lift's own wait, shared by every continuation it starts.
    waited?: { readonly fromMs: number; readonly toMs: number } | null,
  ) {
    // The epoch is last and numeric, so the key is unambiguous.
    const key = `${attemptId}:${turnEpoch}`;
    // Asked before any owner is registered, so nothing can interrupt between the two (Sol R3-7).
    const waitFirst =
      liftThrough === undefined &&
      waited === undefined &&
      classificationWaitMs > 0 &&
      (yield* anyClassifying([{ attemptId, turnEpoch }]));
    const body = Effect.fn("SteeringRouting.continuationOwner")(function* (
      owner: ContinuationOwner,
    ) {
      // Only the owner started to wait does: an inline start never waits (Sol R5 fix F3).
      if (waitFirst) {
        const own = yield* awaitOwnVerdicts(owner, attemptId, turnEpoch);
        if (own !== null) owner.waits.push(own);
      }
      let started = false;
      for (;;) {
        owner.again = false;
        const spent = [...(waitedBefore.get(key) ?? []), ...owner.waits];
        if (
          yield* dispatchContinuation(attemptId, turnEpoch, owner.liftThrough, waitedMsOf(spent))
        ) {
          started = true;
        }
        const [left] = yield* sql<{ readonly continuation: string | null }>`
            SELECT continuation FROM factory_steering_turn_ends
            WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
          `.pipe(Effect.orElseSucceed(() => []));
        // Sol R4-5: kept until its outcome is recorded, also while it stays `starting`.
        const open = left?.continuation === "pending" || left?.continuation === "starting";
        if (open && spent.length > 0) waitedBefore.set(key, spent);
        else waitedBefore.delete(key);
        if (!owner.again) {
          owners.delete(key);
          return started;
        }
      }
    });
    // Claims the continuation and runs it, or hands the trigger to its owner. The claim and its
    // cleanup are installed with nothing interruptible between them (Sol R3-7).
    const claim = Effect.uninterruptibleMask((restore) =>
      Effect.suspend((): Effect.Effect<boolean> => {
        const running = owners.get(key);
        if (running !== undefined) {
          running.again = true;
          if (liftThrough === undefined) return Effect.succeed(false);
          running.liftThrough = Math.max(running.liftThrough ?? -1, liftThrough);
          if (waited != null) {
            running.waits.push(waited);
            // Sol R4-4: the lift's wait is over, so the owner waits no longer than it did.
            running.deadlineMs = Math.min(
              running.deadlineMs ?? Number.POSITIVE_INFINITY,
              waited.fromMs + classificationWaitMs,
            );
          }
          return restore(Deferred.await(running.done));
        }
        const owner: ContinuationOwner = {
          done: Deferred.makeUnsafe<boolean>(),
          again: false,
          liftThrough,
          waits: waited == null ? [] : [waited],
          deadlineMs: waited == null ? null : waited.fromMs + classificationWaitMs,
        };
        owners.set(key, owner);
        return Effect.onExit(restore(body(owner)), (exit) =>
          Effect.suspend(() => {
            if (owners.get(key) === owner) owners.delete(key);
            return Deferred.succeed(owner.done, Exit.isSuccess(exit) && exit.value);
          }),
        );
      }),
    );
    if (waitFirst) {
      yield* FiberSet.run(waits, claim);
      // Started, or not, once the wait ends.
      return false;
    }
    return yield* claim;
  });

  askAgain = (attemptId, turnEpoch) =>
    startContinuation(attemptId, turnEpoch).pipe(Effect.orElseSucceed(() => false));

  // A lift starts its continuations in receipt order, after one shared wait for their verdicts.
  const startForLift = Effect.fn("SteeringRouting.startForLift")(function* (
    keys: ReadonlyArray<{
      readonly attemptId: FactoryAttemptId;
      readonly turnEpoch: number;
      // Its attempt's run has ended, so it may start now; the rest are not waited for.
      readonly due: boolean;
    }>,
    liftThrough: number | undefined,
  ) {
    const waitedMs = yield* awaitVerdicts(keys.filter((key) => key.due));
    let started = 0;
    for (const { attemptId, turnEpoch } of keys) {
      if (yield* startContinuation(attemptId, turnEpoch, liftThrough ?? -1, waitedMs)) started += 1;
    }
    return started;
  });

  // Change A (Fable 15:39 UTC): a Send with no open turn to join goes with the continuation of
  // the attempt's latest turn, so a correction received before its step ended is not lost. One
  // whose continuation has already started goes to the step's next attempt once it registers.
  // Runs in the claim's transaction; returns the turn whose continuation it should start.
  const joinContinuation = Effect.fn("SteeringRouting.joinContinuation")(function* (
    row: CommandRow,
    attemptId: FactoryAttemptId,
    deliveryId: string,
  ) {
    const blockAs = (reason: SteeringBlockedReason) =>
      Effect.map(block(row, "routed", deliveryId, reason), (changed) =>
        changed ? { blocked: reason } : ("moved" as const),
      );
    const epoch = yield* coordinator.latestTurnEpoch(attemptId);
    // Before the attempt's first turn there is nothing to carry on: the old block.
    if (epoch === null)
      return yield* blockAs(row.kind === "queue" ? "no_next_turn" : "no_open_turn");
    const [turnEnd] = yield* store(sql<{ readonly continuation: string | null }>`
      SELECT continuation FROM factory_steering_turn_ends
      WHERE attempt_id = ${attemptId} AND turn_epoch = ${epoch}
    `);
    if (turnEnd?.continuation === "starting" || turnEnd?.continuation === "started") {
      // The sweep sends it to the step's current attempt, the continuation's, once it registers.
      return yield* blockAs("target_kept_changing");
    }
    const moved = yield* store(sql`
      UPDATE factory_steering_commands SET continued_from_epoch = ${epoch}
      WHERE command_id = ${row.command_id} AND delivery_id = ${deliveryId}
        AND delivery_state = 'routed' AND delivered_at IS NULL
      RETURNING command_id
    `);
    if (moved.length === 0) return "moved" as const;
    // A turn still open records it when it ends (turnEnded).
    if (turnEnd === undefined) return "open" as const;
    yield* store(sql`
      UPDATE factory_steering_turn_ends SET continuation = 'pending'
      WHERE attempt_id = ${attemptId} AND turn_epoch = ${epoch} AND continuation IS NULL
    `);
    return epoch;
  });

  // Runs in the caller's transaction when there is one: the coordinator's endTurn and this
  // record commit together, so no Send can be claimed for a turn that has closed unrecorded.
  const turnEnded: SteeringRouting["Service"]["turnEnded"] = Effect.fn("SteeringRouting.turnEnded")(
    function* ({ attemptId, turnEpoch }) {
      return yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            const nowUtc = yield* DateTime.now;
            const now = DateTime.formatIso(nowUtc);
            yield* sql`
              INSERT INTO factory_steering_turn_ends (attempt_id, turn_epoch, ended_at)
              VALUES (${attemptId}, ${turnEpoch}, ${now})
              ON CONFLICT DO NOTHING
            `;
            if (heldOffers.size > 0) {
              yield* sql.afterCommit(
                wakeHeldOffers(
                  (entry) => entry.attemptId === attemptId && entry.turnEpoch === turnEpoch,
                ),
              );
            }
            // Q4 4b (Sol K4): this turn's receipts are already in, so a follow-up still unanswered
            // never reached the agent in it.
            yield* sql`
              UPDATE factory_steering_revision_followups
              SET state = 'failed', failed_at = ${now}, failure = 'unanswered'
              WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch} AND state = 'sent'
            `;
            // A Stop still awaiting its interrupt of this turn got what it asked for: it is
            // delivered now, holding the step with its hand-offs, so none is carried on below
            // (Sol R2-3 and D1, Fable 03:30 UTC).
            const stopping = yield* sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM factory_steering_stops
              WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch} AND state = 'received'
              ORDER BY received_at, command_id
            `;
            for (const row of stopping) {
              yield* deliverStop(decodeStopJson(row.payload_json), attemptId, nowUtc, "turn_end");
            }
            // Fable 04:05 UTC: a Stop that only asked the run to stop has it stopped only now.
            // Its timing sample ends when upstream says the turn completed, not when the factory
            // saw it; with no time from upstream the end is unknown (Sol F1, Fable 04:19 UTC).
            // Only these are timing samples, so only they look upstream (Sol H7).
            const unended = yield* sql`
              SELECT 1 FROM factory_steering_stops
              WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
                AND state = 'delivered' AND run_end_recorded_at IS NULL
                AND settled_by = 'interrupt_requested'
            `;
            const [completed] =
              unended.length === 0
                ? []
                : yield* sql<{ readonly completed_at: string | null }>`
                    SELECT MAX(pt.completed_at) AS completed_at FROM factory_turns ft
                    JOIN orchestration_v2_projection_provider_turns pt
                      ON pt.provider_turn_id = ft.native_turn_ref
                    WHERE ft.attempt_id = ${attemptId} AND ft.turn_epoch = ${turnEpoch}
                  `;
            const ended = yield* sql<{
              readonly payload_json: string;
              readonly settled_by: string;
            }>`
              UPDATE factory_steering_stops
              SET run_end_recorded_at = ${now},
                  run_ended_at = ${completed?.completed_at ?? null}
              WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
                AND state = 'delivered' AND run_end_recorded_at IS NULL
              RETURNING payload_json, settled_by
            `;
            for (const row of ended) {
              if (row.settled_by !== "interrupt_requested") continue;
              const stopped = decodeStopJson(row.payload_json);
              yield* appendEvent({
                requestId: stopped.requestId,
                stepId: stopped.stepId,
                attemptId,
                payload: { type: "stop.run_ended", commandId: stopped.commandId, attemptId },
              });
            }
            // Unread: no proof of receipt arrived while the turn was open. A Blocked or
            // needs_confirmation hand-off is already in front of the author and stays there.
            const missed = yield* sql<CommandRow & { readonly tied: number }>`
              SELECT command_id, request_id, step_id, kind, target_attempt_id, payload_json,
                     delivery_state, delivered_at, delivery_level, delivery_id, wait_deadline_ms,
                     wait_class, wait_started_ms,
                     EXISTS (
                       SELECT 1 FROM factory_steering_claude_ties k
                       WHERE k.command_id = factory_steering_commands.command_id
                         AND k.delivery_id = factory_steering_commands.delivery_id
                     ) AS tied
              FROM factory_steering_commands
              WHERE target_attempt_id = ${attemptId} AND delivery_turn_epoch = ${turnEpoch}
                AND delivered_at IS NULL AND delivery_state IN ('routed', 'waiting_on_tool')
                AND command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
                -- B1-14 section 3: one owner. A hand-off in Claude's own queue is Claude's; the
                -- factory carries it on only once Claude reports it dropped or never run.
                AND NOT EXISTS (
                  SELECT 1 FROM factory_steering_claude_ties k
                  WHERE k.command_id = factory_steering_commands.command_id
                    AND k.delivery_id = factory_steering_commands.delivery_id
                    AND k.state IN ('offered', 'queued', 'received', 'ran')
                )
              ORDER BY receipt_order
            `;
            let continued = 0;
            for (const row of missed) {
              // RUN-04: a native receipt waits in memory until the acknowledger hands it over.
              // Upstream saved it with the message, so a receipt a crash lost is read there; a
              // steer the provider recorded is never sent again. Claude's ties own its hand-offs.
              const recorded =
                row.delivery_id !== null &&
                row.tied === 0 &&
                adapter.steerRecorded !== undefined &&
                (yield* adapter
                  .steerRecorded({ attemptId, turnEpoch, deliveryId: row.delivery_id })
                  .pipe(Effect.mapError((cause) => new SteeringRoutingStoreError({ cause }))));
              if (recorded && row.delivery_id !== null) {
                yield* acknowledge({
                  commandId: CommandId.make(row.command_id),
                  deliveryId: row.delivery_id,
                  level: "recorded",
                  closingTurn: { attemptId, turnEpoch },
                });
                continue;
              }
              const [claimed] = yield* sql<{ readonly delivery_id: string }>`
                UPDATE factory_steering_commands
                SET delivery_state = 'routed', routed_at = ${now},
                    delivery_seq = delivery_seq + 1,
                    delivery_id = command_id || '#' || (delivery_seq + 1),
                    delivery_turn_epoch = NULL, continued_from_epoch = ${turnEpoch},
                    delivered_at = NULL, delivery_level = NULL, wait_id = NULL,
                    wait_deadline_ms = NULL, wait_class = NULL, wait_label = NULL, wait_started_ms = NULL,
                    blocked_reason = NULL
                WHERE command_id = ${row.command_id} AND delivery_id = ${row.delivery_id}
                  AND delivered_at IS NULL
                RETURNING delivery_id
              `;
              if (claimed === undefined || row.delivery_id === null) continue;
              yield* appendEvent({
                ...eventFor(row),
                payload: {
                  type: "steer.continued",
                  commandId: CommandId.make(row.command_id),
                  deliveryState: "routed",
                  attemptId,
                  fromDeliveryId: row.delivery_id,
                  deliveryId: claimed.delivery_id,
                  fromTurnEpoch: turnEpoch,
                },
              });
              continued += 1;
            }
            // Change A: Sends that joined this turn's continuation while it was still open.
            const joined = yield* sql`
              SELECT 1 FROM factory_steering_commands
              WHERE target_attempt_id = ${attemptId} AND continued_from_epoch = ${turnEpoch}
                AND delivery_state = 'routed' AND delivered_at IS NULL
              LIMIT 1
            `;
            if (continued > 0 || joined.length > 0) {
              // Recorded with the move, so a crash after commit leaves it to resume. A replayed
              // turn end never reopens a continuation that is already starting.
              const pending = yield* sql`
                UPDATE factory_steering_turn_ends SET continuation = 'pending'
                WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
                  AND (continuation IS NULL OR continuation = 'pending')
                RETURNING attempt_id
              `;
              if (pending.length > 0) {
                yield* sql.afterCommit(startContinuation(attemptId, turnEpoch));
              }
            }
            return { continued };
          }),
        ),
      );
    },
  );

  const resumeContinuations: SteeringRouting["Service"]["resumeContinuations"] = Effect.fn(
    "SteeringRouting.resumeContinuations",
  )(function* (liftThrough?: number) {
    const pending = yield* store(sql<{
      readonly attempt_id: string;
      readonly turn_epoch: number;
      readonly due: number;
    }>`
      SELECT t.attempt_id, t.turn_epoch,
             (t.continuation = 'starting' OR t.attempt_ended_at IS NOT NULL) AS due
      FROM factory_steering_turn_ends t
      WHERE t.continuation IN ('pending', 'starting')
      -- In receipt order of the earliest Send each continuation carries.
      ORDER BY (
        SELECT MIN(c.receipt_order) FROM factory_steering_commands c
        WHERE c.target_attempt_id = t.attempt_id AND c.continued_from_epoch = t.turn_epoch
          AND c.delivery_state = 'routed' AND c.delivered_at IS NULL
      )
    `);
    const keys = pending.map((row) => ({
      attemptId: FactoryAttemptId.make(row.attempt_id),
      turnEpoch: row.turn_epoch,
      due: row.due === 1,
    }));
    if (liftThrough !== undefined) return yield* startForLift(keys, liftThrough);
    let started = 0;
    for (const { attemptId, turnEpoch } of keys) {
      if (yield* startContinuation(attemptId, turnEpoch)) started += 1;
    }
    return started;
  });

  const resumeWaiting = Effect.suspend(() => resumeContinuations()).pipe(
    Effect.catchCause((cause) =>
      Effect.logError("Steering could not resume a waiting continuation", cause),
    ),
  );

  const turnStarted: SteeringRouting["Service"]["turnStarted"] = Effect.fn(
    "SteeringRouting.turnStarted",
  )(function* ({ attemptId, turnEpoch, observedAtMs }) {
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const first = yield* sql`
            INSERT INTO factory_steering_attempt_first_turns (attempt_id, started_at_ms, turn_epoch)
            VALUES (${attemptId}, ${observedAtMs}, ${turnEpoch})
            ON CONFLICT DO NOTHING
            RETURNING attempt_id
          `;
          const pending = yield* sql<{ readonly turn_epoch: number }>`
            SELECT turn_epoch FROM factory_steering_turn_ends
            WHERE attempt_id = ${attemptId} AND continuation = 'pending'
            ORDER BY turn_epoch
          `;
          const rerouted: Array<string> = [];
          for (const end of pending) {
            const moved = yield* selectMoved(attemptId, end.turn_epoch);
            for (const row of moved) {
              yield* unclaimMoved(row, "open_turn");
              rerouted.push(row.command_id);
            }
            yield* decideContinuation(attemptId, end.turn_epoch, moved, "rerouted");
          }
          if (rerouted.length > 0) {
            yield* sql.afterCommit(
              Effect.forEach(rerouted, (commandId) => routeToCurrent(CommandId.make(commandId)), {
                discard: true,
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logError("Steering could not route a waiting continuation", cause),
                ),
              ),
            );
          }
          yield* settleLinked(attemptId);
          if (first.length > 0) {
            yield* routeLinkedWaiting(attemptId);
            // F1: a restart continuation's first turn takes the hand-offs that waited for it.
            yield* sql.afterCommit(resumeWaiting);
          }
        }),
      ),
    );
  });

  const attemptEnded: SteeringRouting["Service"]["attemptEnded"] = Effect.fn(
    "SteeringRouting.attemptEnded",
  )(function* ({ attemptId }) {
    yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const pending = yield* sql<{
            readonly turn_epoch: number;
            readonly continuation: string | null;
          }>`
            UPDATE factory_steering_turn_ends
            SET attempt_ended_at = ${DateTime.formatIso(yield* DateTime.now)}
            WHERE attempt_id = ${attemptId} AND attempt_ended_at IS NULL
            RETURNING turn_epoch, continuation
          `;
          for (const end of pending) {
            if (end.continuation !== "pending") continue;
            yield* sql.afterCommit(startContinuation(attemptId, end.turn_epoch));
          }
          // A continuation's run that ended before any turn read its hand-offs.
          const linked = yield* sql<{ readonly deliveries_json: string }>`
            SELECT deliveries_json FROM factory_steering_continuations
            WHERE linked_attempt_id = ${attemptId}
          `;
          for (const row of linked) {
            for (const delivery of decodeDeliveriesJson(row.deliveries_json)) {
              const command = yield* readCommand(delivery.commandId);
              if (command === undefined) continue;
              yield* block(command, "routed", delivery.deliveryId, "no_open_turn");
            }
          }
        }),
      ),
    );
  });

  // The observer's reports go through memory: what a restart lost is read back from the ties.
  const endDeadSessionTies: SteeringRouting["Service"]["endDeadSessionTies"] = Effect.fn(
    "SteeringRouting.endDeadSessionTies",
  )(function* (startedAt) {
    const ended = yield* store(sql`
      UPDATE factory_steering_claude_ties SET state = 'ended'
      WHERE state IN ('offered', 'queued') AND tied_at < ${DateTime.formatIso(startedAt)}
      RETURNING prompt_uuid
    `);
    return ended.length;
  });

  const carryReleased: SteeringRouting["Service"]["carryReleased"] = Effect.fn(
    "SteeringRouting.carryReleased",
  )(function* () {
    const reasons = {
      dropped: "adapter_refused",
      ended: "session_ended_unrun",
      queued: "queued_after_turn",
      ran: "ran_after_turn",
    } as const;
    const observations = yield* store(sql<{
      readonly command_id: string;
      readonly delivery_id: string;
      readonly state: keyof typeof reasons | "received";
    }>`
      SELECT c.command_id, c.delivery_id, k.state FROM factory_steering_commands c
      JOIN factory_steering_claude_ties k
        ON k.command_id = c.command_id AND k.delivery_id = c.delivery_id
      WHERE k.state IN ('dropped', 'ended', 'queued', 'ran', 'received')
        AND c.step_id = 'step:' || k.thread_id AND c.delivered_at IS NULL
        AND (c.delivery_state IN ('routed', 'waiting_on_tool')
          OR (c.delivery_state = 'withdrawn' AND k.state = 'received') OR (
          c.delivery_state = 'blocked' AND (
            c.blocked_reason = 'tool_wait_deadline'
            OR (c.blocked_reason = 'queued_after_turn' AND k.state IN ('dropped', 'ended', 'ran'))
            OR (c.blocked_reason = 'session_ended_unrun' AND k.state = 'ran')
          )
        ))
      ORDER BY c.receipt_order
    `);
    let count = 0;
    for (const row of observations) {
      const delivery = { commandId: CommandId.make(row.command_id), deliveryId: row.delivery_id };
      const { recorded } =
        row.state === "received"
          ? yield* acknowledge({ ...delivery, level: "accepted" })
          : yield* observeLate({ ...delivery, reason: reasons[row.state] });
      if (recorded) count += 1;
    }
    return count;
  });

  const settleEndedContinuations: SteeringRouting["Service"]["settleEndedContinuations"] =
    Effect.fn("SteeringRouting.settleEndedContinuations")(function* () {
      const open = yield* store(sql<{
        readonly attempt_id: string;
        readonly run_id: string;
        readonly deliveries_json: string;
      }>`
        SELECT attempt_id, run_id, deliveries_json FROM factory_steering_continuations
        WHERE outcome = 'dispatched' AND run_id IS NOT NULL
          AND (linked_attempt_id IS NULL OR linked_attempt_id NOT IN (
            SELECT attempt_id FROM factory_steering_attempt_first_turns
          ))
      `);
      let count = 0;
      for (const row of open) {
        const waiting: Array<{ readonly command: CommandRow; readonly deliveryId: string }> = [];
        for (const delivery of decodeDeliveriesJson(row.deliveries_json)) {
          const command = yield* store(readCommand(delivery.commandId));
          if (
            command?.delivery_state === "routed" &&
            command.delivery_id === delivery.deliveryId &&
            command.delivered_at === null
          ) {
            waiting.push({ command, deliveryId: delivery.deliveryId });
          }
        }
        if (waiting.length === 0) continue;
        const ended = yield* adapter
          .continuationEnded({
            attemptId: FactoryAttemptId.make(row.attempt_id),
            runId: RunId.make(row.run_id),
          })
          .pipe(Effect.catchTags({ SteeringDeliveryError: () => Effect.succeed(false) }));
        if (!ended) continue;
        // A first turn the ingestor has not reached yet still delivers them after this.
        for (const { command, deliveryId } of waiting) {
          if (yield* block(command, "routed", deliveryId, "no_open_turn")) count += 1;
        }
      }
      return count;
    });

  const attemptRegistered: SteeringRouting["Service"]["attemptRegistered"] = Effect.fn(
    "SteeringRouting.attemptRegistered",
  )(function* ({ attemptId, runId }) {
    // One transaction, so the Sends it reopens are routed only once the link has committed.
    yield* store(sql.withTransaction(linkContinuation(attemptId, runId)));
  });

  const retargetHeld = Effect.fn("SteeringRouting.retargetHeld")(function* (commandId: string) {
    return yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* readCommand(commandId);
          if (row?.delivery_state !== "received" || row.target_attempt_id === null) return false;
          const event = eventFor(row);
          const step = yield* coordinator.stepTarget({
            requestId: event.requestId,
            stepId: event.stepId,
          });
          // Change A: received while the step ran, so its latest attempt may still carry it on.
          if (step._tag === "Ended" && step.lastAttemptId === row.target_attempt_id) return true;
          // Fable 17:51 UTC: so may an attempt that continued it, through linked continuations.
          // The Send goes to that attempt, whose latest turn's continuation carries it.
          const continuedBy =
            step._tag === "Ended" && step.lastAttemptId !== undefined
              ? yield* sql`
                  WITH RECURSIVE chain(attempt_id) AS (
                    SELECT ${row.target_attempt_id}
                    UNION
                    SELECT k.linked_attempt_id FROM factory_steering_continuations k
                    JOIN chain ON k.attempt_id = chain.attempt_id
                    WHERE k.linked_attempt_id IS NOT NULL
                  )
                  SELECT 1 FROM chain WHERE attempt_id = ${step.lastAttemptId} LIMIT 1
                `
              : [];
          const current =
            step._tag === "Active"
              ? step.currentAttemptId
              : continuedBy.length > 0 && step._tag === "Ended"
                ? step.lastAttemptId
                : undefined;
          // Sol L1: a running continuation's attempt has no turn to join before its first turn,
          // whose start routes the Send (routeLinkedWaiting). It waits Blocked, uncharged.
          if (step._tag === "Active" && current !== row.target_attempt_id) {
            const awaitingFirstTurn = yield* sql`
              WITH RECURSIVE chain(attempt_id) AS (
                SELECT ${row.target_attempt_id}
                UNION
                SELECT k.linked_attempt_id FROM factory_steering_continuations k
                JOIN chain ON k.attempt_id = chain.attempt_id
                WHERE k.linked_attempt_id IS NOT NULL
              )
              SELECT 1 FROM chain WHERE attempt_id = ${current}
                AND attempt_id NOT IN (SELECT attempt_id FROM factory_steering_attempt_first_turns)
              LIMIT 1
            `;
            if (awaitingFirstTurn.length > 0) {
              yield* block(row, "received", null, "target_kept_changing");
              return false;
            }
          }
          if (current === undefined) {
            const reason = step._tag === "Ended" ? "step_ended" : "unknown_step";
            yield* sql`
              UPDATE factory_steering_commands
              SET delivery_state = 'undeliverable', undeliverable_reason = ${reason}
              WHERE command_id = ${commandId} AND delivery_state = 'received'
            `;
            yield* appendEvent({
              ...event,
              attemptId: null,
              payload: {
                type: "steer.undeliverable",
                commandId: CommandId.make(commandId),
                deliveryState: "undeliverable",
                reason,
              },
            });
            return false;
          }
          if (current !== row.target_attempt_id) {
            yield* sql`
              UPDATE factory_steering_commands
              SET target_attempt_id = ${current},
                  retargeted_from_attempt_id = ${row.target_attempt_id}
              WHERE command_id = ${commandId} AND delivery_state = 'received'
            `;
            yield* appendEvent({
              ...event,
              attemptId: current,
              payload: {
                type: "steer.retargeted",
                commandId: CommandId.make(commandId),
                fromAttemptId: FactoryAttemptId.make(row.target_attempt_id),
                toAttemptId: current,
              },
            });
          }
          return true;
        }),
      ),
    );
  });

  const releaseFrozen: SteeringRouting["Service"]["releaseFrozen"] = Effect.fn(
    "SteeringRouting.releaseFrozen",
  )(function* () {
    if (!(yield* control.admitsNewWork)) return 0;
    const held = yield* store(sql<{ readonly command_id: string }>`
      SELECT command_id FROM factory_steering_commands
      WHERE delivery_state = 'received' AND target_attempt_id IS NOT NULL
      ORDER BY receipt_order
    `);
    let released = 0;
    const gathered = new Map<
      string,
      { readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }
    >();
    for (const row of held) {
      const outcome = yield* routeIsolated(CommandId.make(row.command_id), gathered);
      if (outcome !== null && outcome._tag !== "NotRoutable" && outcome._tag !== "Frozen") {
        released += 1;
      }
    }
    // Sol R2-4, R3-5: the continuations these joined are left pending. The lift starts every one
    // owed in its single pass, after one shared wait, once each held Send has joined.
    return released;
  });

  // One Send that cannot be routed must not hold back the rest. Its failure is counted and the
  // sweep retries it alone (reroute_owed); the claim resets the count. The last allowed failure
  // shows it Blocked routing_failed in the same transaction: it never reached the agent.
  const recordRouteFailure = (commandId: CommandId) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const [counted] = yield* sql<{ readonly route_failures: number }>`
            UPDATE factory_steering_commands
            SET route_failures = route_failures + 1, reroute_owed = COALESCE(reroute_owed, 'route')
            WHERE command_id = ${commandId} AND delivery_state = 'received'
            RETURNING route_failures
          `;
          if (counted === undefined || counted.route_failures < MAX_ROUTE_FAILURES) return;
          const row = yield* readCommand(commandId);
          if (row === undefined || !(yield* block(row, "received", null, "routing_failed"))) return;
          yield* sql`
            UPDATE factory_steering_commands SET reroute_owed = NULL WHERE command_id = ${commandId}
          `;
        }),
      ),
    );

  const routeIsolated = (
    commandId: CommandId,
    gather?: Map<string, { readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }>,
  ) =>
    routeToCurrent(commandId, gather).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("factory.steering.routing-failed", { commandId, cause }).pipe(
            Effect.andThen(recordRouteFailure(commandId)),
            Effect.as(null),
          ),
      ),
    );

  const routeToCurrent = Effect.fn("SteeringRouting.routeToCurrent")(function* (
    commandId: CommandId,
    gather?: Map<string, { readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }>,
  ): Effect.fn.Return<SteeringRouteOutcome, RoutingError> {
    // The step can change attempt again between the re-resolve and the claim: resolve again.
    for (let tries = 0; tries < CURRENT_ATTEMPT_TRIES; tries += 1) {
      // Not held for routing now (say, still awaiting confirmation): a later re-resolve routes it.
      if (!(yield* retargetHeld(commandId))) {
        const now = yield* store(readCommand(commandId));
        return { _tag: "NotRoutable", deliveryState: now?.delivery_state ?? null } as const;
      }
      const outcome = yield* routeOnce(commandId, true, gather);
      if (outcome._tag !== "Stale") return outcome;
    }
    // The step changed attempt before every claim (Fable, 2026-12-06): hand it to no attempt,
    // show Blocked on the step so the author can re-send.
    const row = yield* store(readCommand(commandId));
    if (
      row !== undefined &&
      (yield* block(
        { ...row, target_attempt_id: null },
        "received",
        null,
        "target_kept_changing",
        // In every control mode: it starts no work, and a frozen Send has no lift path yet.
        false,
      ))
    ) {
      return blocked("target_kept_changing");
    }
    return { _tag: "NotRoutable", deliveryState: row?.delivery_state ?? null } as const;
  });

  // The continuation a Send Blocked target_kept_changing waits on, while its run is not yet an
  // attempt with a first turn.
  const linkingOf = (targetAttemptId: string) =>
    store(sql<{ readonly run_id: string; readonly linked_attempt_id: string | null }>`
      SELECT k.run_id, k.linked_attempt_id FROM factory_steering_continuations k
      WHERE k.attempt_id = ${targetAttemptId}
        AND k.outcome = 'dispatched' AND k.run_id IS NOT NULL
        AND (k.linked_attempt_id IS NULL OR k.linked_attempt_id NOT IN (
          SELECT attempt_id FROM factory_steering_attempt_first_turns
        ))
      ORDER BY k.turn_epoch DESC LIMIT 1
    `).pipe(Effect.map(([row]) => row));

  // Whether that run ended with no first turn, so nothing will route the Send but a retry. Once it
  // is an attempt, only the factory's own record says so (Sol L1): it takes in a first turn before
  // the attempt's end. Upstream's word holds only while the run stays unregistered, which the retry's
  // own statement checks ("unregistered").
  const linkingEnded = Effect.fn("SteeringRouting.linkingEnded")(
    function* (commandId: string, targetAttemptId: string) {
      const linking = yield* linkingOf(targetAttemptId);
      if (linking === undefined) return "settled" as const;
      if (linking.linked_attempt_id !== null) {
        return (yield* linkedAttemptEnded(commandId, linking.linked_attempt_id))
          ? ("settled" as const)
          : false;
      }
      const ended = yield* adapter
        .continuationEnded({
          attemptId: FactoryAttemptId.make(targetAttemptId),
          runId: RunId.make(linking.run_id),
        })
        .pipe(Effect.catchTags({ SteeringDeliveryError: () => Effect.succeed(false) }));
      return ended ? ("unregistered" as const) : false;
    },
    Effect.orElseSucceed(() => false as const),
  );

  // Whether the factory has seen this linked attempt's run end (no longer the step's active one).
  const linkedAttemptEnded = Effect.fn("SteeringRouting.linkedAttemptEnded")(
    function* (commandId: string, attemptId: string) {
      const row = yield* store(readCommand(commandId));
      if (row === undefined) return false;
      const step = yield* coordinator.stepTarget({
        requestId: FactoryRequestId.make(row.request_id),
        stepId: FactoryStepId.make(row.step_id),
      });
      return !(step._tag === "Active" && step.currentAttemptId === attemptId);
    },
    Effect.orElseSucceed(() => false),
  );

  // Fable 06:57 UTC: the sweep slice routes it again on its own, skipping a Send sent again so
  // the correction is not delivered twice. The reopen checks that in one statement: a Send again
  // committed first keeps it Blocked, and one committed after finds it no longer Blocked.
  const rerouteKeptChanging: SteeringRouting["Service"]["rerouteKeptChanging"] = Effect.fn(
    "SteeringRouting.rerouteKeptChanging",
  )(function* () {
    // Under freeze it would only be held again; the first sweep after the lift takes it.
    if (!(yield* control.admitsNewWork)) return 0;
    const due = yield* store(sql<{
      readonly command_id: string;
      readonly delivery_state: string;
      readonly target_attempt_id: string | null;
      readonly starting: number;
    }>`
      SELECT command_id, delivery_state, target_attempt_id,
        -- Fable 17:51 UTC: the continuation it found started, while still being dispatched, or
        -- its run not yet an attempt with a first turn. That routes the Send, so no retry is spent.
        EXISTS (
          SELECT 1 FROM factory_steering_turn_ends t
          WHERE t.attempt_id = factory_steering_commands.target_attempt_id
            AND t.continuation = 'starting'
        ) AS starting
      FROM factory_steering_commands
      WHERE (delivery_state = 'blocked' AND blocked_reason = 'target_kept_changing'
          AND auto_reroutes < ${MAX_AUTO_REROUTES})
        -- Reopened by an earlier sweep whose routing failed before its claim: routed again,
        -- with no further retry charged.
        OR (delivery_state = 'received' AND auto_reroutes > 0)
        -- A continuation sent it back to routing and the process stopped before routing it.
        OR (delivery_state = 'received' AND reroute_owed IS NOT NULL)
      ORDER BY receipt_order
    `);
    let count = 0;
    for (const row of due) {
      if (row.delivery_state === "received") {
        if ((yield* routeIsolated(CommandId.make(row.command_id))) !== null) count += 1;
        continue;
      }
      if (row.starting !== 0) continue;
      const ended =
        row.target_attempt_id === null
          ? "settled"
          : yield* linkingEnded(row.command_id, row.target_attempt_id);
      if (ended === false) continue;
      const reopened = yield* store(sql`
        UPDATE factory_steering_commands
        SET delivery_state = 'received', blocked_reason = NULL, auto_reroutes = auto_reroutes + 1
        WHERE command_id = ${row.command_id} AND delivery_state = 'blocked'
          AND blocked_reason = 'target_kept_changing' AND auto_reroutes < ${MAX_AUTO_REROUTES}
          AND NOT EXISTS (
            SELECT 1 FROM factory_steering_commands r WHERE r.resend_of = ${row.command_id}
          )
          -- Caught in flight by a Stop, it may be sent again in any state.
          AND command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
          -- A freeze committed since the check above: it waits for the lift, no retry spent.
          AND COALESCE(
            (SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1), 'open'
          ) <> 'freeze'
          -- Sol L1: judged on upstream's word, so the run must still be unregistered; one that
          -- registered since waits for its first turn, which routes it.
          AND NOT (${ended === "unregistered" ? 1 : 0} = 1 AND EXISTS (
            SELECT 1 FROM factory_steering_continuations k
            WHERE k.attempt_id = factory_steering_commands.target_attempt_id
              AND k.outcome = 'dispatched' AND k.linked_attempt_id IS NOT NULL
              AND k.linked_attempt_id NOT IN (
                SELECT attempt_id FROM factory_steering_attempt_first_turns
              )
          ))
        RETURNING command_id
      `);
      if (reopened.length === 0) continue;
      if ((yield* routeIsolated(CommandId.make(row.command_id))) !== null) count += 1;
    }
    return count;
  });

  return SteeringRouting.of({
    route,
    routeToCurrent,
    rerouteKeptChanging,
    acknowledge,
    expireToolWaits,
    turnEnded,
    observeLate,
    resumeContinuations,
    turnStarted,
    attemptEnded,
    attemptRegistered,
    settleEndedContinuations,
    carryReleased,
    endDeadSessionTies,
    releaseFrozen,
    followUpRevisions,
  });
});

/**
 * Whether a Send for `attemptId` still has it as its target: the step's current attempt, or the
 * latest attempt of an ended step, whose continuation may still carry it on (B1-14 Change A).
 */
const stillTargets = (step: StepTargetView, attemptId: FactoryAttemptId): boolean =>
  step._tag === "Active"
    ? step.currentAttemptId === attemptId
    : step._tag === "Ended" && step.lastAttemptId === attemptId;

/** Why a Send with no turn to go into is not sent; each reads differently to the PM. */
const cannotDeliverReason = (
  kind: string,
  capabilities: SteeringDeliveryAdapter.SteeringDeliveryCapabilities | null,
): SteeringBlockedReason =>
  kind === "queue"
    ? "no_next_turn"
    : capabilities?.sameTurn === true
      ? "no_open_turn"
      : "adapter_cannot_deliver";

export const layerWith = (options: {
  readonly toolWaitBoundMs: number;
  readonly classificationWaitMs?: number;
  readonly offerHoldBoundMs?: number;
}) => Layer.effect(SteeringRouting, makeWith(options));
