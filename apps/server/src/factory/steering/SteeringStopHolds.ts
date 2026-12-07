import {
  CommandId,
  FactoryAttemptId,
  FactoryRequestId,
  FactoryStepId,
  type SteeringAuthorId,
  SteeringStop,
  type SteeringStopSettledBy,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { recordTransition } from "./SteeringAttribution.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import { ACTIVE_RUN_STATES } from "./requestMembership.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";
import * as SteeringTurnControl from "./SteeringTurnControl.ts";

export class SteeringStopHoldStoreError extends Schema.TaggedError<SteeringStopHoldStoreError>()(
  "SteeringStopHoldStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Steering stop-hold store failed.";
  }
}

/**
 * How long the factory waits for its own stop of a restarted run to end that turn (Sol R1 S1).
 * Past it with the turn still open, the factory's stop did not take.
 */
const FACTORY_STOP_SETTLE_MS = 30_000;

/** Fable 02:47 UTC (Q2): how long after a Stop a restart may be inferred to be an in-flight Send's. */
const IN_FLIGHT_WINDOW_MS = 30_000;

/**
 * Holds a delivered Stop's step, inside the caller's transaction, with the hand-offs already
 * beyond reach (Fable 20:42, 02:44 and 02:47 UTC). A Stop holds once: a second call does nothing,
 * so it never releases a newer Stop's hold.
 */
const makeHoldStep = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const appendEvent = yield* makeAppendSteeringEvent;
  return Effect.fn("SteeringStopHolds.holdStep")(function* (
    command: SteeringStop,
    attemptId: FactoryAttemptId,
    now: DateTime.Utc,
  ): Effect.fn.Return<void, SqlError.SqlError | SteeringCoordinatorPort.SteeringCoordinatorError> {
    const held = yield* sql`
      SELECT 1 FROM factory_steering_stop_holds WHERE command_id = ${command.commandId}
    `;
    if (held.length > 0) return;
    const at = DateTime.formatIso(now);
    const replaced = yield* sql<{ readonly command_id: string }>`
      UPDATE factory_steering_stop_holds
      SET state = 'released', released_by_command = ${command.commandId}, released_at = ${at}
      WHERE request_id = ${command.requestId} AND step_id = ${command.stepId}
        AND state <> 'released' AND command_id <> ${command.commandId}
      RETURNING command_id
    `;
    // Handed to the agent, or queued in it, and not yet seen running.
    const inFlight = yield* sql<{ readonly command_id: string }>`
      INSERT INTO factory_steering_stop_in_flight (stop_command_id, command_id)
      SELECT ${command.commandId}, command_id FROM factory_steering_commands
      WHERE request_id = ${command.requestId} AND step_id = ${command.stepId}
        AND target_attempt_id = ${attemptId}
        AND (delivery_state IN ('routed', 'waiting_on_tool')
          -- Delivered into the stopped turn or for a later one, and not seen starting.
          OR (delivery_state = 'delivered' AND delivery_level <> 'turn_started'
            AND (delivery_turn_epoch IS NULL OR delivery_turn_epoch >= COALESCE(
              (SELECT turn_epoch FROM factory_steering_stops WHERE command_id = ${command.commandId}),
              0
            )))
          OR (delivery_state = 'blocked' AND blocked_reason = 'queued_after_turn'))
      ON CONFLICT DO NOTHING
      RETURNING command_id
    `;
    const inFlightUntil =
      inFlight.length === 0
        ? null
        : DateTime.formatIso(DateTime.add(now, { milliseconds: IN_FLIGHT_WINDOW_MS }));
    yield* sql`
      INSERT INTO factory_steering_stop_holds (
        command_id, request_id, step_id, stopped_at, cursor_attempt_id, cursor_epoch, state,
        in_flight_until
      )
      SELECT command_id, request_id, ${command.stepId}, ${at}, attempt_id,
             COALESCE(after_turn_epoch, 0), 'holding', ${inFlightUntil}
      FROM factory_steering_stops WHERE command_id = ${command.commandId}
    `;
    yield* Effect.forEach(replaced, (row) =>
      appendEvent({
        requestId: command.requestId,
        stepId: command.stepId,
        attemptId: null,
        payload: {
          type: "stop.released",
          commandId: CommandId.make(row.command_id),
          byCommandId: command.commandId,
        },
      }),
    );
  });
});

/**
 * Settles a Stop as delivered, inside the caller's transaction: state, hold, attribution and
 * event commit together, whoever settles it (Sol D1). False when it was already delivered.
 */
export const makeDeliverStop = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const appendEvent = yield* makeAppendSteeringEvent;
  const holdStep = yield* makeHoldStep;
  return Effect.fn("SteeringStopHolds.deliverStop")(function* (
    command: SteeringStop,
    attemptId: FactoryAttemptId,
    now: DateTime.Utc,
    settledBy: SteeringStopSettledBy,
  ): Effect.fn.Return<
    boolean,
    SqlError.SqlError | SteeringCoordinatorPort.SteeringCoordinatorError
  > {
    const changed = yield* sql`
      UPDATE factory_steering_stops
      SET state = 'delivered', finished_at = ${DateTime.formatIso(now)}, settled_by = ${settledBy}
      WHERE command_id = ${command.commandId} AND state <> 'delivered'
      RETURNING command_id
    `;
    if (changed.length === 0) return false;
    yield* holdStep(command, attemptId, now);
    yield* recordTransition(sql, command.commandId, "stop_delivered", command.actor);
    yield* appendEvent({
      requestId: command.requestId,
      stepId: command.stepId,
      attemptId,
      payload: { type: "stop.delivered", commandId: command.commandId, settledBy },
    });
    return true;
  });
});

const decodeStopJson = Schema.decodeUnknownSync(Schema.fromJsonString(SteeringStop));

/** What lifting a named Stop did (Fable, 02:44 and 02:47 UTC). */
export type LiftOutcome = "released" | "already_released" | "stale" | "wrong_step" | "not_a_stop";

/**
 * Lifts the hold of `stopCommandId`, inside the caller's transaction, when it holds the step the
 * caller names (any step for releaseStop). Strict: only the Stop holding the step now lifts it; a
 * Stop a newer Stop replaced is stale. It starts nothing; the next Send runs the step.
 */
export const makeLiftStopHold = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const appendEvent = yield* makeAppendSteeringEvent;
  return Effect.fn("SteeringStopHolds.lift")(function* (input: {
    readonly stopCommandId: CommandId;
    readonly requestId: FactoryRequestId | null;
    readonly stepId: FactoryStepId | null;
    /** The Send that lifts it; null for releaseStop. */
    readonly byCommandId: CommandId | null;
    readonly actor: SteeringAuthorId;
    readonly at: string;
  }): Effect.fn.Return<
    {
      readonly outcome: LiftOutcome;
      readonly requestId: string | null;
      readonly stepId: string | null;
    },
    SqlError.SqlError | SteeringCoordinatorPort.SteeringCoordinatorError
  > {
    const [hold] = yield* sql<{
      readonly request_id: string;
      readonly step_id: string;
      readonly state: string;
      readonly released_by_actor: string | null;
    }>`
      SELECT request_id, step_id, state, released_by_actor FROM factory_steering_stop_holds
      WHERE command_id = ${input.stopCommandId}
    `;
    if (hold === undefined) return { outcome: "not_a_stop", requestId: null, stepId: null };
    const where = { requestId: hold.request_id, stepId: hold.step_id };
    if (
      (input.requestId !== null && hold.request_id !== input.requestId) ||
      (input.stepId !== null && hold.step_id !== input.stepId)
    ) {
      return { outcome: "wrong_step", ...where };
    }
    if (hold.state === "released") {
      // A person lifted it already; a newer Stop replacing it leaves the name stale.
      return { outcome: hold.released_by_actor === null ? "stale" : "already_released", ...where };
    }
    yield* sql`
      UPDATE factory_steering_stop_holds
      SET state = 'released', released_by_command = ${input.byCommandId},
          released_by_actor = ${input.actor}, released_at = ${input.at}
      WHERE command_id = ${input.stopCommandId}
    `;
    yield* appendEvent({
      requestId: FactoryRequestId.make(hold.request_id),
      stepId: FactoryStepId.make(hold.step_id),
      attemptId: null,
      payload: {
        type: "stop.released",
        commandId: input.stopCommandId,
        byCommandId: input.byCommandId,
      },
    });
    return { outcome: "released", ...where };
  });
});

/** The Stop holding a step now, if any. */
export const heldByOf = (sql: SqlClient.SqlClient, requestId: string, stepId: string) =>
  sql<{ readonly command_id: string }>`
    SELECT command_id FROM factory_steering_stop_holds
    WHERE request_id = ${requestId} AND step_id = ${stepId} AND state <> 'released'
    ORDER BY stopped_at DESC, command_id DESC LIMIT 1
  `.pipe(Effect.map(([row]) => (row === undefined ? null : CommandId.make(row.command_id))));

/** The Stop holding the step a thread belongs to, if any (Fable 02:47 UTC, Q1). */
export const makeHeldThreadOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.fn("SteeringStopHolds.heldThreadOf")(function* (threadId: string) {
    const [row] = yield* sql<{ readonly command_id: string }>`
      SELECT h.command_id FROM factory_threads t
      JOIN factory_steering_stop_holds h
        ON h.request_id = t.request_id AND h.step_id = t.step_id AND h.state <> 'released'
      WHERE t.thread_id = ${threadId}
      LIMIT 1
    `;
    return row === undefined ? null : CommandId.make(row.command_id);
  });
});

/**
 * The Stop-hold guard (Fable 20:42, 02:44 and 02:47 UTC): a live turn on a held step is stopped
 * once, and recorded; a turn after that, or one that stop did not end, leaves the hold not holding.
 * A first restart in the Stop's in-flight window is inferred and does not use the one stop.
 */
export class SteeringStopHolds extends Context.Service<
  SteeringStopHolds,
  {
    /** Acts on restarts and factory stops that did not take; returns how many holds changed. */
    readonly sweep: Effect.Effect<
      number,
      SteeringStopHoldStoreError | SteeringCoordinatorPort.SteeringCoordinatorError
    >;
    /**
     * At startup (Fable 03:49 UTC): a Stop whose newest try was claimed before `claimedBefore` and is still pending
     * lost its try with the process. Its turn ended: delivered, holding the step. Still open:
     * failed, shown to the person. Returns how many it settled.
     */
    readonly settleUnfinished: (
      claimedBefore: DateTime.Utc,
    ) => Effect.Effect<
      number,
      SteeringStopHoldStoreError | SteeringCoordinatorPort.SteeringCoordinatorError
    >;
  }
>()("t3/factory/steering/SteeringStopHolds") {}

interface HoldRow {
  readonly command_id: string;
  readonly request_id: string;
  readonly step_id: string;
  readonly cursor_attempt_id: string;
  readonly cursor_epoch: number;
  readonly in_flight_until: string | null;
  readonly inferred_at: string | null;
  readonly reapplied_at: string | null;
}

interface RestartRow extends HoldRow {
  readonly attempt_id: string;
  readonly turn_epoch: number;
  /** When upstream says the turn started; null when it has not said. */
  readonly turn_started_at: string | null;
  readonly stop_received_at: string;
}

const epochMs = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const turns = yield* SteeringTurnControl.SteeringTurnControl;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const appendEvent = yield* makeAppendSteeringEvent;
  const deliverStop = yield* makeDeliverStop;

  const storeError = (cause: SqlError.SqlError) => new SteeringStopHoldStoreError({ cause });

  const eventBase = (row: HoldRow, attemptId: string | null) => ({
    requestId: FactoryRequestId.make(row.request_id),
    stepId: FactoryStepId.make(row.step_id),
    attemptId: attemptId === null ? null : FactoryAttemptId.make(attemptId),
  });

  const isOpen = (attemptId: string, turnEpoch: number) =>
    coordinator
      .openTurnEpoch(FactoryAttemptId.make(attemptId))
      .pipe(Effect.map((open) => open === turnEpoch));

  // The step's newest attempt with a turn after the last one the guard accounted for: a later
  // attempt (higher fence), or a later turn of the same attempt.
  const restarts = sql<RestartRow>`
    SELECT h.command_id, h.request_id, h.step_id, h.cursor_attempt_id, h.cursor_epoch,
           h.in_flight_until, h.inferred_at, h.reapplied_at, a.attempt_id, a.turn_epoch,
           (SELECT pt.started_at FROM factory_turns ft
            JOIN orchestration_v2_projection_provider_turns pt
              ON pt.provider_turn_id = ft.native_turn_ref
            WHERE ft.attempt_id = a.attempt_id AND ft.turn_epoch = a.turn_epoch
            LIMIT 1) AS turn_started_at,
           (SELECT s.received_at FROM factory_steering_stops s
            WHERE s.command_id = h.command_id) AS stop_received_at
    FROM factory_steering_stop_holds h
    JOIN factory_attempts seen ON seen.attempt_id = h.cursor_attempt_id
    JOIN factory_attempts a ON a.request_id = h.request_id AND a.step_id = h.step_id
    WHERE h.state = 'holding' AND a.turn_epoch IS NOT NULL
      AND (a.lease_fence > seen.lease_fence
        OR (a.attempt_id = h.cursor_attempt_id AND a.turn_epoch > h.cursor_epoch))
      AND a.lease_fence = (
        SELECT MAX(b.lease_fence) FROM factory_attempts b
        WHERE b.request_id = h.request_id AND b.step_id = h.step_id
          AND b.turn_epoch IS NOT NULL
      )
    ORDER BY h.stopped_at, h.command_id
  `;

  /**
   * Moves the cursor past a turn, only if nothing moved the hold meanwhile. A hold lifted while
   * the factory's stop was already being sent still records it, so the step shows it; a lifted
   * hold is never swept, so it never counts toward "not holding" (Fable 03:30 UTC).
   */
  const advance = (row: RestartRow, set: { readonly column: string | null; readonly at: string }) =>
    sql<{ readonly command_id: string }>`
      UPDATE factory_steering_stop_holds
      SET cursor_attempt_id = ${row.attempt_id}, cursor_epoch = ${row.turn_epoch},
          inferred_attempt_id = CASE WHEN ${set.column} = 'inferred'
            THEN ${row.attempt_id} ELSE inferred_attempt_id END,
          inferred_at = CASE WHEN ${set.column} = 'inferred' THEN ${set.at} ELSE inferred_at END,
          reapplied_attempt_id = CASE WHEN ${set.column} = 'reapplied'
            THEN ${row.attempt_id} ELSE reapplied_attempt_id END,
          reapplied_at = CASE WHEN ${set.column} = 'reapplied' THEN ${set.at} ELSE reapplied_at END
      WHERE command_id = ${row.command_id} AND state IN ('holding', 'released')
        AND cursor_attempt_id = ${row.cursor_attempt_id} AND cursor_epoch = ${row.cursor_epoch}
      RETURNING command_id
    `.pipe(Effect.map((changed) => changed.length > 0));

  const markNotHolding = (row: HoldRow, attemptId: string, at: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const changed = yield* sql`
          UPDATE factory_steering_stop_holds
          SET state = 'not_holding', not_holding_attempt_id = ${attemptId}, not_holding_at = ${at}
          WHERE command_id = ${row.command_id} AND state = 'holding'
            AND cursor_attempt_id = ${row.cursor_attempt_id} AND cursor_epoch = ${row.cursor_epoch}
          RETURNING command_id
        `;
        if (changed.length === 0) return 0;
        yield* appendEvent({
          ...eventBase(row, attemptId),
          payload: {
            type: "stop.not_holding",
            commandId: CommandId.make(row.command_id),
            attemptId: FactoryAttemptId.make(attemptId),
          },
        });
        return 1;
      }),
    );

  /**
   * The factory's own stop happens outside the transaction; a failed one is retried next sweep.
   * A turn that had already ended uses nothing: the cursor moves past it (Sol R1 S3).
   */
  const factoryStop = Effect.fn("SteeringStopHolds.factoryStop")(function* (
    row: RestartRow,
    kind: "inferred" | "reapplied",
  ) {
    // Sol R2-5: a person may have lifted the hold since the scan; then nothing is stopped. Asked
    // again last thing before the interrupt is sent; unreadable, the hold is taken as holding.
    const stillHeld = sql`
      SELECT 1 FROM factory_steering_stop_holds
      WHERE command_id = ${row.command_id} AND state = 'holding'
        AND cursor_attempt_id = ${row.cursor_attempt_id} AND cursor_epoch = ${row.cursor_epoch}
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.catchTags({ SqlError: () => Effect.succeed(true) }),
    );
    if (!(yield* stillHeld)) return 0;
    const interrupted = yield* Effect.exit(
      turns.interrupt({
        ...eventBase(row, null),
        attemptId: FactoryAttemptId.make(row.attempt_id),
        turnEpoch: row.turn_epoch,
        stillWanted: stillHeld,
      }),
    );
    if (Exit.isFailure(interrupted)) {
      yield* Effect.logWarning("factory.steering.stop-hold-interrupt-failed", {
        commandId: row.command_id,
        cause: interrupted.cause,
      });
      return 0;
    }
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const at = DateTime.formatIso(yield* DateTime.now);
        if (interrupted.value === "not_wanted") return 0;
        if (interrupted.value === "already_ended") {
          yield* advance(row, { column: null, at });
          return 0;
        }
        if (!(yield* advance(row, { column: kind, at }))) return 0;
        yield* appendEvent({
          ...eventBase(row, row.attempt_id),
          payload: {
            type: "stop.reapplied",
            commandId: CommandId.make(row.command_id),
            attemptId: FactoryAttemptId.make(row.attempt_id),
            // Fable 02:47 UTC: the cause is inferred from timing, never proven.
            inferredInFlight: kind === "inferred",
          },
        });
        return 1;
      }),
    );
  });

  const onRestart = Effect.fn("SteeringStopHolds.onRestart")(function* (
    row: RestartRow,
    nowMs: number,
  ) {
    const at = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    // A turn that already ended is no live run: it uses nothing (Sol R1 S3).
    if (!(yield* isOpen(row.attempt_id, row.turn_epoch))) {
      yield* advance(row, { column: null, at });
      return 0;
    }
    if (row.reapplied_at !== null) return yield* markNotHolding(row, row.attempt_id, at);
    // Sol R2-4 and R3-1: judged by when upstream says the turn started, after the Stop arrived
    // and inside the window; with no start time it is never inferred (Fable 03:30 UTC).
    const startedMs = row.turn_started_at === null ? null : epochMs(row.turn_started_at);
    const inferred =
      row.in_flight_until !== null &&
      row.inferred_at === null &&
      startedMs !== null &&
      startedMs >= epochMs(row.stop_received_at) &&
      startedMs <= epochMs(row.in_flight_until);
    return yield* factoryStop(row, inferred ? "inferred" : "reapplied");
  });

  // Sol R1 S1: the one stop is spent only once its turn ends; still open past the bound, the hold
  // is not holding. An inferred stop that does not take is never charged (Sol R2-1, Fable 02:47).
  const unsettled = Effect.fn("SteeringStopHolds.unsettled")(function* (nowMs: number) {
    const rows = yield* sql<HoldRow & { readonly reapplied_at: string }>`
      SELECT command_id, request_id, step_id, cursor_attempt_id, cursor_epoch, in_flight_until,
             inferred_at, reapplied_at
      FROM factory_steering_stop_holds
      WHERE state = 'holding' AND reapplied_at IS NOT NULL
    `;
    // Fable 04:05 UTC: the person's own Stop was only a request too; its turn still open past the
    // bound means it did not take.
    const requested = yield* sql<HoldRow & { readonly stopped_at: string }>`
      SELECT h.command_id, h.request_id, h.step_id, h.cursor_attempt_id, h.cursor_epoch,
             h.in_flight_until, h.inferred_at, h.reapplied_at, h.stopped_at
      FROM factory_steering_stop_holds h
      JOIN factory_steering_stops s ON s.command_id = h.command_id
      WHERE h.state = 'holding' AND h.reapplied_at IS NULL AND h.inferred_at IS NULL
        AND s.settled_by = 'interrupt_requested' AND s.run_ended_at IS NULL
        AND h.cursor_attempt_id = s.attempt_id AND h.cursor_epoch = s.turn_epoch
    `;
    let changed = 0;
    const due = [
      ...rows.map((row) => ({ row, fromMs: epochMs(row.reapplied_at) })),
      ...requested.map((row) => ({ row, fromMs: epochMs(row.stopped_at) })),
    ];
    for (const { row, fromMs } of due) {
      if (nowMs < fromMs + FACTORY_STOP_SETTLE_MS) continue;
      if (!(yield* isOpen(row.cursor_attempt_id, row.cursor_epoch))) continue;
      const at = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
      changed += yield* markNotHolding(row, row.cursor_attempt_id, at);
    }
    return changed;
  });

  const sweep: SteeringStopHolds["Service"]["sweep"] = Effect.gen(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const stuck = yield* unsettled(nowMs);
    const found = yield* restarts;
    let changed = stuck;
    for (const row of found) changed += yield* onRestart(row, nowMs);
    return changed;
  }).pipe(Effect.catchTags({ SqlError: storeError }), Effect.withSpan("SteeringStopHolds.sweep"));

  const settleUnfinished: SteeringStopHolds["Service"]["settleUnfinished"] = Effect.fn(
    "SteeringStopHolds.settleUnfinished",
  )(
    function* (claimedBefore) {
      const pending = yield* sql<{
        readonly payload_json: string;
        readonly attempt_id: string;
        readonly turn_epoch: number | null;
        readonly attempt: number;
      }>`
        SELECT payload_json, attempt_id, turn_epoch, attempt FROM factory_steering_stops
        WHERE state = 'received'
          AND COALESCE(claimed_at, received_at) < ${DateTime.formatIso(claimedBefore)}
        ORDER BY received_at, command_id
      `;
      let settled = 0;
      for (const row of pending) {
        const command = decodeStopJson(row.payload_json);
        const attemptId = FactoryAttemptId.make(row.attempt_id);
        const changed = yield* sql.withTransaction(
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            // A try claimed since startup owns the outcome, either way (Sol E3).
            const unclaimed = yield* sql`
              SELECT 1 FROM factory_steering_stops
              WHERE command_id = ${command.commandId} AND state = 'received'
                AND attempt = ${row.attempt}
            `;
            if (unclaimed.length === 0) return false;
            // Fable 03:51 UTC: the factory's own record may lag upstream at boot, so the turn is
            // open only while upstream also has the Stop's own run live (Sol E2).
            const open =
              row.turn_epoch !== null &&
              (yield* coordinator.openTurnEpoch(attemptId)) === row.turn_epoch &&
              (yield* sql`
                SELECT 1 FROM factory_attempts a
                JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
                WHERE a.attempt_id = ${attemptId} AND r.status IN ${sql.in(ACTIVE_RUN_STATES)}
              `).length > 0;
            if (!open) return yield* deliverStop(command, attemptId, now, "startup");
            // A newer try since startup owns the outcome.
            const failed = yield* sql`
              UPDATE factory_steering_stops
              SET state = 'failed', finished_at = ${DateTime.formatIso(now)},
                  settled_by = 'startup'
              WHERE command_id = ${command.commandId} AND state = 'received'
                AND attempt = ${row.attempt}
              RETURNING command_id
            `;
            if (failed.length === 0) return false;
            yield* recordTransition(sql, command.commandId, "stop_failed", command.actor);
            yield* appendEvent({
              requestId: command.requestId,
              stepId: command.stepId,
              attemptId,
              payload: { type: "stop.failed", commandId: command.commandId, settledBy: "startup" },
            });
            return true;
          }),
        );
        if (changed) settled += 1;
      }
      return settled;
    },
    Effect.catchTags({ SqlError: (cause) => Effect.fail(storeError(cause)) }),
  );

  return SteeringStopHolds.of({ sweep, settleUnfinished });
});

export const layer = Layer.effect(SteeringStopHolds, make);
