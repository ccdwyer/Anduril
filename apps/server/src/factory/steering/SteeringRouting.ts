import {
  CommandId,
  FactoryAttemptId,
  FactoryRequestId,
  FactoryStepId,
  SteeringSend,
  SteeringStop,
  type SteeringBlockedReason,
  type SteeringDeliveryLevel,
  type SteeringDeliveryState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import * as SteeringDeliveryAdapter from "./SteeringDeliveryAdapter.ts";
import {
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
  // An offer that failed after its turn's result was never queued (Sol S2).
  adapter_refused: ["queued_after_turn"],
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
    readonly resumeContinuations: () => Effect.Effect<number, RoutingError>;
    /** After a freeze lifts: routes the Sends it held, in receipt order. Returns the count. */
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

const decodeStopJson = Schema.decodeUnknownSync(Schema.fromJsonString(SteeringStop));

const makeWith = Effect.fn("SteeringRouting.make")(function* (options: {
  readonly toolWaitBoundMs: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const adapter = yield* SteeringDeliveryAdapter.SteeringDeliveryAdapter;
  const control = yield* FactoryDrainControl.FactoryDrainControl;
  const appendEvent = yield* makeAppendSteeringEvent;
  const deliverStop = yield* makeDeliverStop;
  const headerBindingOf = yield* makeHeaderBindingOf;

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
  const deliveredContent = (row: CommandRow, deliveryId: string) =>
    store(
      Effect.gen(function* () {
        const binding = yield* headerBindingOf(row.command_id);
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
      AND EXISTS (
        SELECT 1 FROM factory_steering_commands resent WHERE resent.resend_of = ${commandId}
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
          const [updated] = yield* sql<{ readonly delivery_state: SteeringDeliveryState }>`
            UPDATE factory_steering_commands
            SET delivered_at = ${DateTime.formatIso(
              observedAtMs === undefined ? now : DateTime.makeUnsafe(observedAtMs),
            )}, delivery_level = ${level},
                delivery_state = CASE
                  WHEN delivery_state IN ('routed', 'waiting_on_tool', 'blocked') THEN 'delivered'
                  ELSE delivery_state
                END
            WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
              AND delivered_at IS NULL
              -- Seen after its Claude turn: shown, never counted delivered (Fable, 18:08 UTC).
              AND NOT (delivery_state = 'blocked' AND blocked_reason IN ${sql.in(AFTER_TURN)})
            RETURNING delivery_state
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
            },
          });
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
  ) {
    const row = yield* store(readCommand(commandId));
    if (row === undefined || row.delivery_state !== "received" || row.target_attempt_id === null) {
      return { _tag: "NotRoutable", deliveryState: row?.delivery_state ?? null } as const;
    }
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
      .pipe(
        Effect.map((step) => step._tag === "Active" && step.currentAttemptId === target.attemptId),
      );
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
      row.kind !== "queue" && capabilities?.sameTurn === true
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
                  wait_deadline_ms = NULL, blocked_reason = NULL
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
          return claimed;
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

    const ack = yield* adapter
      .deliver({
        ...target,
        turnEpoch,
        commandId,
        deliveryId,
        content: yield* deliveredContent(row, deliveryId),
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
      // Only a frozen deadline can already be past: the steer is Blocked at once.
      const breached = deadlineAtMs <= nowMs;
      const waiting = yield* store(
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
            return "waiting" as const;
          }),
        ),
      );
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

  // Q4 4b: a revision follow-up's receipt delivers its revision; a late finding fails it.
  const settleFollowUp = (
    commandId: string,
    deliveryId: string,
    outcome: { readonly deliveredAtMs: number } | { readonly failure: string },
  ) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const now = DateTime.formatIso(yield* DateTime.now);
          const delivered = "deliveredAtMs" in outcome;
          const [followUp] = yield* sql<{ readonly intent_revision: number }>`
            UPDATE factory_steering_revision_followups
            SET state = ${delivered ? "delivered" : "failed"},
                delivered_at = ${
                  delivered ? DateTime.formatIso(DateTime.makeUnsafe(outcome.deliveredAtMs)) : null
                },
                failed_at = ${delivered ? null : now},
                failure = ${delivered ? null : outcome.failure}
            WHERE command_id = ${commandId} AND delivery_id = ${deliveryId} AND state = 'sent'
            RETURNING intent_revision
          `;
          if (followUp === undefined) return false;
          if (delivered) {
            yield* markRevisionDelivered(
              sql,
              commandId,
              followUp.intent_revision,
              outcome.deliveredAtMs,
            );
          }
          return true;
        }),
      ),
    );

  const acknowledge: SteeringRouting["Service"]["acknowledge"] = Effect.fn(
    "SteeringRouting.acknowledge",
  )(function* ({ commandId, deliveryId, level, observedAtMs }) {
    if (followUpRevisionOf(commandId, deliveryId) !== null) {
      const deliveredAtMs = observedAtMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      return { recorded: yield* settleFollowUp(commandId, deliveryId, { deliveredAtMs }) };
    }
    return { recorded: yield* recordDelivered(commandId, deliveryId, level, observedAtMs) };
  });

  /**
   * Q4 slice 4b (Fable 20:45 UTC): a delivered hand-off whose command was classified material
   * since, and whose header did not carry that revision, gets one follow-up into the same open
   * turn. One that cannot be sent is recorded failed; the turn's close then reads the revision as
   * never delivered. It ignores drain and freeze, as a steer into an open turn does.
   */
  const followUpRevisions: SteeringRouting["Service"]["followUpRevisions"] = Effect.fn(
    "SteeringRouting.followUpRevisions",
  )(function* () {
    const due = yield* store(sql<{
      readonly command_id: string;
      readonly request_id: string;
      readonly step_id: string;
      readonly target_attempt_id: string;
      readonly delivery_turn_epoch: number | null;
      readonly intent_revision: number;
    }>`
      SELECT c.command_id, c.request_id, c.step_id, c.target_attempt_id, c.delivery_turn_epoch,
             r.intent_revision
      FROM factory_steering_commands c
      JOIN factory_steering_revisions r ON r.command_id = c.command_id
      WHERE c.delivered_at IS NOT NULL AND c.target_attempt_id IS NOT NULL
        AND (c.revision_delivered IS NULL OR c.revision_delivered <> r.intent_revision)
        -- Whatever its verdict, the agent is told while the turn it reached is open (Sol K2).
        AND NOT EXISTS (
          SELECT 1 FROM factory_steering_revision_followups f WHERE f.command_id = c.command_id
        )
      ORDER BY c.receipt_order
    `);
    let sent = 0;
    for (const row of due) {
      const attemptId = FactoryAttemptId.make(row.target_attempt_id);
      const deliveryId = revisionFollowUpId(row.command_id, row.intent_revision);
      // Only into the turn the hand-off reached: once it ends, its window closes.
      const open = yield* coordinator.openTurnEpoch(attemptId);
      const turnEpoch = open !== null && open === row.delivery_turn_epoch ? open : null;
      const claimed = yield* store(sql`
        INSERT INTO factory_steering_revision_followups (
          command_id, delivery_id, intent_revision, attempt_id, turn_epoch, state, sent_at
        ) VALUES (
          ${row.command_id}, ${deliveryId}, ${row.intent_revision}, ${attemptId},
          ${row.delivery_turn_epoch}, 'sent', ${DateTime.formatIso(yield* DateTime.now)}
        )
        ON CONFLICT DO NOTHING
        RETURNING command_id
      `);
      if (claimed.length === 0) continue;
      sent += 1;
      if (turnEpoch === null) {
        yield* settleFollowUp(row.command_id, deliveryId, { failure: "turn_ended" });
        continue;
      }
      const ack = yield* adapter
        .deliver({
          requestId: FactoryRequestId.make(row.request_id),
          stepId: FactoryStepId.make(row.step_id),
          attemptId,
          turnEpoch,
          commandId: CommandId.make(row.command_id),
          deliveryId,
          content: revisionFollowUpText(row.command_id, row.intent_revision),
        })
        .pipe(
          Effect.catchTags({
            SteeringDeliveryError: () => Effect.succeed({ _tag: "Error" } as const),
          }),
        );
      if (ack._tag === "Acknowledged") {
        const deliveredAtMs = DateTime.toEpochMillis(yield* DateTime.now);
        yield* settleFollowUp(row.command_id, deliveryId, { deliveredAtMs });
      } else if (ack._tag !== "Pending") {
        yield* settleFollowUp(row.command_id, deliveryId, {
          failure: ack._tag === "Error" ? "adapter_error" : "adapter_refused",
        });
      }
    }
    return sent;
  });

  const observeLate: SteeringRouting["Service"]["observeLate"] = Effect.fn(
    "SteeringRouting.observeLate",
  )(function* ({ commandId, deliveryId, reason }) {
    if (followUpRevisionOf(commandId, deliveryId) !== null) {
      return { recorded: yield* settleFollowUp(commandId, deliveryId, { failure: reason }) };
    }
    const from = LATE_FROM[reason];
    const recorded = yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* readCommand(commandId);
          if (row === undefined) return false;
          const now = yield* DateTime.now;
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

  // Starts the continuation recorded for a turn end, then marks it started. A crash before the
  // mark leaves it pending for resumeContinuations; the adapter starts at most one per key.
  const startContinuation = Effect.fn("SteeringRouting.startContinuation")(
    function* (attemptId: FactoryAttemptId, turnEpoch: number) {
      // Authorized in one statement with the mode, so a freeze committed first keeps it pending
      // for resumeContinuations; one authorized first goes ahead, as a claimed effect does.
      const authorized = yield* store(sql`
        UPDATE factory_steering_turn_ends SET continuation = 'starting'
        WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
          AND continuation IN ('pending', 'starting')
          AND COALESCE(
            (SELECT mode FROM factory_steering_control_changes ORDER BY seq DESC LIMIT 1), 'open'
          ) <> 'freeze'
        RETURNING attempt_id
      `);
      if (authorized.length === 0) return false;
      const moved = yield* store(sql<CommandRow>`
        SELECT command_id, request_id, step_id, kind, target_attempt_id, payload_json,
               delivery_state, delivered_at, delivery_level, delivery_id, wait_deadline_ms,
               wait_class, wait_started_ms
        FROM factory_steering_commands
        WHERE target_attempt_id = ${attemptId} AND continued_from_epoch = ${turnEpoch}
          AND delivery_state = 'routed' AND delivered_at IS NULL
          -- Caught in flight by a Stop: never carried on by the server (Fable 02:47 UTC).
          AND command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
        ORDER BY receipt_order
      `);
      const first = moved[0];
      let accepted = false;
      if (first !== undefined) {
        const ack = yield* adapter
          .continueTurn({
            requestId: FactoryRequestId.make(first.request_id),
            stepId: FactoryStepId.make(first.step_id),
            attemptId,
            fromTurnEpoch: turnEpoch,
            deliveries: yield* Effect.forEach(moved, (row) =>
              Effect.map(deliveredContent(row, row.delivery_id ?? ""), (content) => ({
                commandId: CommandId.make(row.command_id),
                deliveryId: row.delivery_id ?? "",
                content,
              })),
            ),
          })
          .pipe(
            Effect.catchTags({
              SteeringDeliveryError: () => Effect.succeed({ _tag: "Error" } as const),
            }),
          );
        accepted = ack._tag === "Acknowledged" || ack._tag === "Pending";
        for (const row of moved) {
          const deliveryId = row.delivery_id ?? "";
          switch (ack._tag) {
            case "Acknowledged":
              yield* recordDelivered(row.command_id, deliveryId, ack.level);
              break;
            case "Error":
            case "Refused":
              yield* block(
                row,
                "routed",
                deliveryId,
                ack._tag === "Error" ? "adapter_error" : "adapter_refused",
              );
              break;
            case "Pending":
              break;
          }
        }
      }
      yield* store(sql`
        UPDATE factory_steering_turn_ends SET continuation = 'started'
        WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
          AND continuation = 'starting'
      `);
      return accepted;
    },
    Effect.catchCause((cause) =>
      Effect.as(Effect.logError("Steering continuation could not be started", cause), false),
    ),
  );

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
            const missed = yield* sql<CommandRow>`
              SELECT command_id, request_id, step_id, kind, target_attempt_id, payload_json,
                     delivery_state, delivered_at, delivery_level, delivery_id, wait_deadline_ms,
                     wait_class, wait_started_ms
              FROM factory_steering_commands
              WHERE target_attempt_id = ${attemptId} AND delivery_turn_epoch = ${turnEpoch}
                AND delivered_at IS NULL AND delivery_state IN ('routed', 'waiting_on_tool')
                AND command_id NOT IN (SELECT command_id FROM factory_steering_stop_in_flight)
              ORDER BY receipt_order
            `;
            let continued = 0;
            for (const row of missed) {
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
            if (continued > 0) {
              // Recorded with the move, so a crash after commit leaves it to resume.
              yield* sql`
                UPDATE factory_steering_turn_ends SET continuation = 'pending'
                WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
              `;
              yield* sql.afterCommit(startContinuation(attemptId, turnEpoch));
            }
            return { continued };
          }),
        ),
      );
    },
  );

  const resumeContinuations: SteeringRouting["Service"]["resumeContinuations"] = Effect.fn(
    "SteeringRouting.resumeContinuations",
  )(function* () {
    const pending = yield* store(sql<{ readonly attempt_id: string; readonly turn_epoch: number }>`
      SELECT t.attempt_id, t.turn_epoch FROM factory_steering_turn_ends t
      WHERE t.continuation IN ('pending', 'starting')
      -- In receipt order of the earliest Send each continuation carries.
      ORDER BY (
        SELECT MIN(c.receipt_order) FROM factory_steering_commands c
        WHERE c.target_attempt_id = t.attempt_id AND c.continued_from_epoch = t.turn_epoch
          AND c.delivery_state = 'routed' AND c.delivered_at IS NULL
      )
    `);
    let started = 0;
    for (const row of pending) {
      if (yield* startContinuation(FactoryAttemptId.make(row.attempt_id), row.turn_epoch)) {
        started += 1;
      }
    }
    return started;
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
          if (step._tag !== "Active") {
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
          if (step.currentAttemptId !== row.target_attempt_id) {
            yield* sql`
              UPDATE factory_steering_commands
              SET target_attempt_id = ${step.currentAttemptId},
                  retargeted_from_attempt_id = ${row.target_attempt_id}
              WHERE command_id = ${commandId} AND delivery_state = 'received'
            `;
            yield* appendEvent({
              ...event,
              attemptId: step.currentAttemptId,
              payload: {
                type: "steer.retargeted",
                commandId: CommandId.make(commandId),
                fromAttemptId: FactoryAttemptId.make(row.target_attempt_id),
                toAttemptId: step.currentAttemptId,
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
    for (const row of held) {
      // Plan 3.4 again, as at receipt: the step may have ended or changed attempt meanwhile.
      if (!(yield* retargetHeld(row.command_id))) continue;
      const outcome = yield* route(CommandId.make(row.command_id));
      if (outcome._tag !== "NotRoutable" && outcome._tag !== "Frozen") released += 1;
    }
    return released;
  });

  const routeToCurrent: SteeringRouting["Service"]["routeToCurrent"] = Effect.fn(
    "SteeringRouting.routeToCurrent",
  )(function* (commandId) {
    // The step can change attempt again between the re-resolve and the claim: resolve again.
    for (let tries = 0; tries < CURRENT_ATTEMPT_TRIES; tries += 1) {
      // Not held for routing now (say, still awaiting confirmation): a later re-resolve routes it.
      if (!(yield* retargetHeld(commandId))) {
        const now = yield* store(readCommand(commandId));
        return { _tag: "NotRoutable", deliveryState: now?.delivery_state ?? null } as const;
      }
      const outcome = yield* routeOnce(commandId, true);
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

  // Fable 06:57 UTC: the sweep slice routes it again on its own, skipping a Send sent again so
  // the correction is not delivered twice. The reopen checks that in one statement: a Send again
  // committed first keeps it Blocked, and one committed after finds it no longer Blocked.
  const rerouteKeptChanging: SteeringRouting["Service"]["rerouteKeptChanging"] = Effect.fn(
    "SteeringRouting.rerouteKeptChanging",
  )(function* () {
    // Under freeze it would only be held again; the first sweep after the lift takes it.
    if (!(yield* control.admitsNewWork)) return 0;
    const due = yield* store(sql<{ readonly command_id: string; readonly delivery_state: string }>`
      SELECT command_id, delivery_state FROM factory_steering_commands
      WHERE (delivery_state = 'blocked' AND blocked_reason = 'target_kept_changing'
          AND auto_reroutes < ${MAX_AUTO_REROUTES})
        -- Reopened by an earlier sweep whose routing failed before its claim: routed again,
        -- with no further retry charged.
        OR (delivery_state = 'received' AND auto_reroutes > 0)
      ORDER BY receipt_order
    `);
    let count = 0;
    for (const row of due) {
      if (row.delivery_state === "received") {
        yield* routeToCurrent(CommandId.make(row.command_id));
        count += 1;
        continue;
      }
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
        RETURNING command_id
      `);
      if (reopened.length === 0) continue;
      yield* routeToCurrent(CommandId.make(row.command_id));
      count += 1;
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
    releaseFrozen,
    followUpRevisions,
  });
});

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

export const layerWith = (options: { readonly toolWaitBoundMs: number }) =>
  Layer.effect(SteeringRouting, makeWith(options));
