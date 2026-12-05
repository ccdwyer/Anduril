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

/** Bound for a tool wait with no frozen deadline: the A-11 build_link deadline (unsigned). */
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
    /** An adapter's later proof of receipt, for the attempt the command was routed to. */
    readonly acknowledge: (input: {
      readonly commandId: CommandId;
      readonly attemptId: FactoryAttemptId;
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
             delivery_state, delivered_at, delivery_level
      FROM factory_steering_commands WHERE command_id = ${commandId}
    `.pipe(Effect.map(([row]) => row));

  const eventFor = (row: CommandRow) => ({
    requestId: FactoryRequestId.make(row.request_id),
    stepId: FactoryStepId.make(row.step_id),
    attemptId: row.target_attempt_id === null ? null : FactoryAttemptId.make(row.target_attempt_id),
  });

  const block = (row: CommandRow, from: string, reason: SteeringBlockedReason) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const changed = yield* sql`
            UPDATE factory_steering_commands
            SET delivery_state = 'blocked', blocked_reason = ${reason}
            WHERE command_id = ${row.command_id} AND delivery_state = ${from}
            RETURNING command_id
          `;
          if (changed.length === 0) return false;
          yield* appendEvent({
            ...eventFor(row),
            payload: {
              type: "steer.blocked",
              commandId: CommandId.make(row.command_id),
              deliveryState: "blocked",
              reason,
            },
          });
          return true;
        }),
      ),
    );

  // Delivery is recorded once, for the routed attempt only, whatever state a verdict has set.
  const recordDelivered = (commandId: string, attemptId: string, level: SteeringDeliveryLevel) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* readCommand(commandId);
          if (row === undefined || row.target_attempt_id !== attemptId) return false;
          if (row.delivered_at !== null) return false;
          const now = DateTime.formatIso(yield* DateTime.now);
          const [updated] = yield* sql<{ readonly delivery_state: string }>`
            UPDATE factory_steering_commands
            SET delivered_at = ${now}, delivery_level = ${level},
                delivery_state = CASE
                  WHEN delivery_state IN ('routed', 'waiting_on_tool', 'blocked') THEN 'delivered'
                  ELSE delivery_state
                END
            WHERE command_id = ${commandId} AND delivered_at IS NULL
            RETURNING delivery_state
          `;
          if (updated === undefined) return false;
          yield* appendEvent({
            ...eventFor(row),
            payload: {
              type: "steer.delivered",
              commandId: CommandId.make(commandId),
              deliveryState: updated.delivery_state as SteeringDeliveryState,
              attemptId: FactoryAttemptId.make(attemptId),
              level,
            },
          });
          return true;
        }),
      ),
    );

  const settled = Effect.fn("SteeringRouting.settled")(function* (commandId: string) {
    const row = yield* store(readCommand(commandId));
    if (row?.delivered_at != null && row.delivery_level !== null) {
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
        return (yield* block(row, "received", "adapter_error"))
          ? blocked("adapter_error")
          : yield* notRoutable;
      }
      // A queued Send always waits for the next turn; a steer uses the open turn when it can.
      const turnEpoch =
        row.kind === "queue" ? null : yield* coordinator.openTurnEpoch(target.attemptId);
      const sameTurn = capabilities !== null && capabilities.sameTurn && turnEpoch !== null;
      if (!sameTurn && capabilities?.nextTurn !== true) {
        return (yield* block(row, "received", "adapter_cannot_deliver"))
          ? blocked("adapter_cannot_deliver")
          : yield* notRoutable;
      }

      // Each claim is a new hand-off: a Send confirmed after a speculative delivery goes again,
      // as executable. The earlier delivery stays in the event log.
      const claimed = yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            const now = DateTime.formatIso(yield* DateTime.now);
            const changed = yield* sql`
              UPDATE factory_steering_commands
              SET delivery_state = 'routed', routed_at = ${now}, delivered_at = NULL,
                  delivery_level = NULL, wait_id = NULL, wait_deadline_ms = NULL,
                  blocked_reason = NULL
              WHERE command_id = ${commandId} AND delivery_state = 'received'
              RETURNING command_id
            `;
            if (changed.length === 0) return false;
            yield* appendEvent({
              ...eventFor(row),
              payload: {
                type: "steer.routed",
                commandId,
                deliveryState: "routed",
                attemptId: target.attemptId,
                nextTurn: !sameTurn,
              },
            });
            return true;
          }),
        ),
      );
      if (!claimed) return yield* notRoutable;

      const ack = yield* adapter
        .deliver({
          ...target,
          turnEpoch: sameTurn ? turnEpoch : null,
          commandId,
          content: decodeSendJson(row.payload_json).content,
        })
        .pipe(
          Effect.catchTags({
            SteeringDeliveryError: () => Effect.succeed({ _tag: "Error" } as const),
          }),
        );

      switch (ack._tag) {
        case "Acknowledged":
          yield* recordDelivered(commandId, target.attemptId, ack.level);
          return yield* settled(commandId);
        case "Error":
        case "Refused": {
          const reason = ack._tag === "Error" ? "adapter_error" : "adapter_refused";
          return (yield* block(row, "routed", reason))
            ? blocked(reason)
            : yield* settled(commandId);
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
        const waiting = yield* store(
          sql.withTransaction(
            Effect.gen(function* () {
              const changed = yield* sql`
                UPDATE factory_steering_commands
                SET delivery_state = 'waiting_on_tool', wait_id = ${wait.waitId},
                    wait_deadline_ms = ${deadlineAtMs}
                WHERE command_id = ${commandId} AND delivery_state = 'routed'
                RETURNING command_id
              `;
              if (changed.length === 0) return false;
              yield* appendEvent({
                ...eventFor(row),
                payload: {
                  type: "steer.waiting_on_tool",
                  commandId,
                  deliveryState: "waiting_on_tool",
                  attemptId: target.attemptId,
                  waitId: wait.waitId,
                  label: wait.label,
                  deadlineAtMs,
                },
              });
              return true;
            }),
          ),
        );
        if (waiting) return { _tag: "WaitingOnTool", waitId: wait.waitId, deadlineAtMs } as const;
        return yield* settled(commandId);
      }
      const now = yield* store(readCommand(commandId));
      if (now?.delivery_state === "routed") {
        return { _tag: "Offered", nextTurn: !sameTurn } as const;
      }
      return yield* settled(commandId);
    },
  );

  const acknowledge: SteeringRouting["Service"]["acknowledge"] = Effect.fn(
    "SteeringRouting.acknowledge",
  )(function* ({ commandId, attemptId, level }) {
    return { recorded: yield* recordDelivered(commandId, attemptId, level) };
  });

  const expireToolWaits: SteeringRouting["Service"]["expireToolWaits"] = Effect.fn(
    "SteeringRouting.expireToolWaits",
  )(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const due = yield* store(sql<CommandRow>`
      SELECT command_id, request_id, step_id, kind, target_attempt_id, payload_json,
             delivery_state, delivered_at, delivery_level
      FROM factory_steering_commands
      WHERE delivery_state = 'waiting_on_tool' AND wait_deadline_ms <= ${nowMs}
      ORDER BY receipt_order
    `);
    let count = 0;
    for (const row of due) {
      if (yield* block(row, "waiting_on_tool", "tool_wait_deadline")) count += 1;
    }
    return count;
  });

  return SteeringRouting.of({ route, acknowledge, expireToolWaits });
});

export const layerWith = (options: { readonly toolWaitBoundMs: number }) =>
  Layer.effect(SteeringRouting, makeWith(options));
