import {
  CommandId,
  FactoryAttemptId,
  FactoryRequestId,
  FactoryStepId,
  SteeringSend,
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

import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import * as SteeringDeliveryAdapter from "./SteeringDeliveryAdapter.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";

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

type RoutingError = SteeringRoutingStoreError | SteeringCoordinatorPort.SteeringCoordinatorError;

export type SteeringRouteOutcome =
  /** Not in `received`: already routed, waiting on confirmation, or finished. */
  | { readonly _tag: "NotRoutable"; readonly deliveryState: string | null }
  | { readonly _tag: "Delivered"; readonly level: SteeringDeliveryLevel }
  /** Handed off; the adapter's acknowledgment has not arrived yet. */
  | { readonly _tag: "Offered"; readonly nextTurn: boolean }
  | { readonly _tag: "WaitingOnTool"; readonly waitId: string; readonly deadlineAtMs: number }
  | { readonly _tag: "Blocked"; readonly reason: SteeringBlockedReason }
  /** A verdict or withdrawal moved the command while it was being handed off. */
  | { readonly _tag: "Moved"; readonly deliveryState: string };

/**
 * B1-13 delivery track: `received → routed → (delivered | waiting_on_tool | blocked)`. Routing
 * runs beside classification; every write is guarded on the state it expects, so a verdict that
 * moves the command to `needs_confirmation` is never overwritten. Nothing is retried blindly.
 */
export class SteeringRouting extends Context.Service<
  SteeringRouting,
  {
    readonly route: (commandId: CommandId) => Effect.Effect<SteeringRouteOutcome, RoutingError>;
    /** An adapter's later proof of receipt, for the hand-off it names. */
    readonly acknowledge: (input: {
      readonly commandId: CommandId;
      readonly deliveryId: string;
      readonly level: SteeringDeliveryLevel;
    }) => Effect.Effect<{ readonly recorded: boolean }, RoutingError>;
    /** Blocks tool waits past their deadline, offering Stop and escalation. Returns the count. */
    readonly expireToolWaits: () => Effect.Effect<number, RoutingError>;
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

const makeWith = Effect.fn("SteeringRouting.make")(function* (options: {
  readonly toolWaitBoundMs: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const adapter = yield* SteeringDeliveryAdapter.SteeringDeliveryAdapter;
  const appendEvent = yield* makeAppendSteeringEvent;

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
  const block = (
    row: CommandRow,
    from: string,
    deliveryId: string | null,
    reason: SteeringBlockedReason,
  ) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const atMs = DateTime.toEpochMillis(yield* DateTime.now);
          const changed = yield* sql`
            UPDATE factory_steering_commands
            SET delivery_state = 'blocked', blocked_reason = ${reason}
            WHERE command_id = ${row.command_id} AND delivery_state = ${from}
              AND (${deliveryId} IS NULL OR delivery_id = ${deliveryId})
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
  const recordDelivered = (commandId: string, deliveryId: string, level: SteeringDeliveryLevel) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* readCommand(commandId);
          if (row === undefined || row.delivery_id !== deliveryId || row.delivered_at !== null) {
            return false;
          }
          const now = yield* DateTime.now;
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
            SET delivered_at = ${DateTime.formatIso(now)}, delivery_level = ${level},
                delivery_state = CASE
                  WHEN delivery_state IN ('routed', 'waiting_on_tool', 'blocked') THEN 'delivered'
                  ELSE delivery_state
                END
            WHERE command_id = ${commandId} AND delivery_id = ${deliveryId}
              AND delivered_at IS NULL
            RETURNING delivery_state
          `;
          if (updated === undefined || row.target_attempt_id === null) return false;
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

  const route: SteeringRouting["Service"]["route"] = Effect.fn("SteeringRouting.route")(
    function* (commandId) {
      const row = yield* store(readCommand(commandId));
      if (
        row === undefined ||
        row.delivery_state !== "received" ||
        row.target_attempt_id === null
      ) {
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

      const capabilities = yield* adapter
        .capabilities(target)
        .pipe(Effect.catchTags({ SteeringDeliveryError: () => Effect.succeed("error" as const) }));
      if (capabilities === "error") {
        return (yield* block(row, "received", null, "adapter_error"))
          ? blocked("adapter_error")
          : yield* notRoutable;
      }
      // A queued Send always waits for the next turn; a steer uses the open turn when it can.
      const turnEpoch =
        row.kind !== "queue" && capabilities?.sameTurn === true
          ? yield* coordinator.openTurnEpoch(target.attemptId)
          : null;
      const sameTurn = turnEpoch !== null;
      if (!sameTurn && capabilities?.nextTurn !== true) {
        return (yield* block(row, "received", null, "adapter_cannot_deliver"))
          ? blocked("adapter_cannot_deliver")
          : yield* notRoutable;
      }

      // Each claim is a new numbered hand-off: a Send confirmed after a speculative delivery goes
      // again, as executable. The earlier delivery stays in the event log.
      const deliveryId = yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            const now = DateTime.formatIso(yield* DateTime.now);
            const [claimed] = yield* sql<{ readonly delivery_id: string }>`
              UPDATE factory_steering_commands
              SET delivery_state = 'routed', routed_at = ${now},
                  delivery_seq = delivery_seq + 1,
                  delivery_id = command_id || '#' || (delivery_seq + 1),
                  delivered_at = NULL, delivery_level = NULL, wait_id = NULL,
                  wait_deadline_ms = NULL, blocked_reason = NULL
              WHERE command_id = ${commandId} AND delivery_state = 'received'
              RETURNING delivery_id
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
                nextTurn: !sameTurn,
              },
            });
            return claimed.delivery_id;
          }),
        ),
      );
      if (deliveryId === null) return yield* notRoutable;

      const ack = yield* adapter
        .deliver({
          ...target,
          turnEpoch,
          commandId,
          deliveryId,
          content: decodeSendJson(row.payload_json).content,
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
    },
  );

  const acknowledge: SteeringRouting["Service"]["acknowledge"] = Effect.fn(
    "SteeringRouting.acknowledge",
  )(function* ({ commandId, deliveryId, level }) {
    return { recorded: yield* recordDelivered(commandId, deliveryId, level) };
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

  return SteeringRouting.of({ route, acknowledge, expireToolWaits });
});

export const layerWith = (options: { readonly toolWaitBoundMs: number }) =>
  Layer.effect(SteeringRouting, makeWith(options));
