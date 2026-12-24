import { CommandId } from "@t3tools/contracts/baseSchemas";
import { FactoryAttemptId, FactoryRequestId } from "@t3tools/contracts/factory";
import { type SteeringAuthorId, SteeringStop } from "@t3tools/contracts/factorySteering";
import type { SteeringReleaseStopResult } from "@t3tools/contracts/factorySteeringRpc";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import { recordTransition } from "./SteeringAttribution.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";
import {
  closeIfSuperseded,
  heldByOf,
  makeDeliverStop,
  makeLiftStopHold,
} from "./SteeringStopHolds.ts";
import * as SteeringTurnControl from "./SteeringTurnControl.ts";

export class SteeringStopRefused extends Schema.TaggedError<SteeringStopRefused>()(
  "SteeringStopRefused",
  {
    commandId: CommandId,
    reason: Schema.Literals(["not_permitted", "step_not_active", "command_id_reused"]),
  },
) {
  override get message(): string {
    return `Stop ${this.commandId} was refused (${this.reason}).`;
  }
}

export class SteeringStopStoreError extends Schema.TaggedError<SteeringStopStoreError>()(
  "SteeringStopStoreError",
  { commandId: CommandId, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Steering stop store failed for ${this.commandId}.`;
  }
}

type StopError =
  | SteeringStopRefused
  | SteeringStopStoreError
  | SteeringCoordinatorPort.SteeringCoordinatorError;

export interface StopResult {
  readonly state: "delivered" | "failed";
  /** This command id was already delivered: the resend changed nothing. */
  readonly duplicate: boolean;
}

/**
 * Plan 3.4: Stop is a separate permissioned command. It is never classified or held, and it
 * leaves existing holds alone. The receipt commits before the interrupt; a resend retries a
 * receipt whose interrupt failed or never finished.
 */
export class SteeringStops extends Context.Service<
  SteeringStops,
  {
    readonly mayStop: (
      requestId: FactoryRequestId,
      actor: SteeringAuthorId,
    ) => Effect.Effect<boolean, SteeringCoordinatorPort.SteeringCoordinatorError>;
    readonly stop: (
      command: SteeringStop,
    ) => Effect.Effect<
      StopResult,
      | SteeringStopRefused
      | SteeringStopStoreError
      | SteeringCoordinatorPort.SteeringCoordinatorError
    >;
    /** Lifts a Stop's hold without a Send (Fable 02:47 UTC, Q1); the request's PM or owner. */
    readonly release: (input: {
      readonly stopCommandId: CommandId;
      readonly actor: SteeringAuthorId;
    }) => Effect.Effect<
      SteeringReleaseStopResult,
      | SteeringStopRefused
      | SteeringStopStoreError
      | SteeringCoordinatorPort.SteeringCoordinatorError
    >;
  }
>()("t3/factory/steering/SteeringStops") {}

const encodeStopJson = Schema.encodeSync(Schema.fromJsonString(SteeringStop));
const decodeStopJson = Schema.decodeUnknownSync(Schema.fromJsonString(SteeringStop));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const turns = yield* SteeringTurnControl.SteeringTurnControl;
  const appendEvent = yield* makeAppendSteeringEvent;
  const liftStopHold = yield* makeLiftStopHold;
  const deliverStop = yield* makeDeliverStop;
  // Sol D2: one try per Stop at a time in this process; a concurrent call shares its outcome.
  const tries = new Map<
    CommandId,
    { readonly payloadJson: string; readonly outcome: Deferred.Deferred<StopResult, StopError> }
  >();

  // The step's run has ended and its continuation's run has not registered yet: pending or
  // waiting to start, or dispatched and not linked to an attempt.
  const continuationOwed = (attemptId: FactoryAttemptId) =>
    sql<{ readonly owed: number }>`
      SELECT 1 AS owed FROM factory_steering_turn_ends
      WHERE attempt_id = ${attemptId} AND continuation IN ('pending', 'starting')
      UNION ALL
      SELECT 1 AS owed FROM factory_steering_continuations
      WHERE attempt_id = ${attemptId} AND outcome = 'dispatched' AND linked_attempt_id IS NULL
      LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

  const mayStop = Effect.fn("SteeringStops.mayStop")(function* (
    requestId: FactoryRequestId,
    actor: SteeringAuthorId,
  ) {
    if (actor === (yield* coordinator.requestPm(requestId))) return true;
    return yield* coordinator.isProjectOwner(requestId, actor);
  });

  const tryStop = Effect.fn("SteeringStops.tryStop")(function* (
    command: SteeringStop,
  ): Effect.fn.Return<StopResult, StopError> {
    yield* Effect.annotateCurrentSpan({ commandId: command.commandId });
    const storeError = (cause: SqlError.SqlError) =>
      new SteeringStopStoreError({ commandId: command.commandId, cause });
    const refuse = (reason: SteeringStopRefused["reason"]) =>
      new SteeringStopRefused({ commandId: command.commandId, reason });
    const payloadJson = encodeStopJson(command);
    const event = { requestId: command.requestId, stepId: command.stepId };

    const receipt = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [existing] = yield* sql<{
            readonly payload_json: string;
            readonly attempt_id: string;
            readonly turn_epoch: number | null;
            readonly state: string;
            readonly failure_cleared_cause: string | null;
          }>`
              SELECT payload_json, attempt_id, turn_epoch, state, failure_cleared_cause FROM factory_steering_stops
              WHERE command_id = ${command.commandId}
            `;
          if (existing !== undefined) {
            if (existing.payload_json !== payloadJson) return yield* refuse("command_id_reused");
            const base = {
              attemptId: FactoryAttemptId.make(existing.attempt_id),
              turnEpoch: existing.turn_epoch,
            };
            if (existing.state === "delivered") return { ...base, delivered: true, attempt: 0 };
            if (!(yield* mayStop(command.requestId, command.actor))) {
              return yield* refuse("not_permitted");
            }
            // A lost response may be retried after someone released a newer Stop.
            if (existing.state === "failed" && existing.failure_cleared_cause === "newer_stop")
              return { superseded: true };
            // This try now owns the outcome: an earlier one that fails no longer marks the
            // Stop failed, so a turn ending meanwhile still holds the step (Sol C3).
            const [claimed] = yield* sql<{ readonly attempt: number }>`
                UPDATE factory_steering_stops
                SET state = 'received', attempt = attempt + 1,
                    claimed_at = ${DateTime.formatIso(yield* DateTime.now)}
                WHERE command_id = ${command.commandId}
                RETURNING attempt
              `;
            return { ...base, delivered: false, attempt: claimed?.attempt ?? 0 };
          }
          if (!(yield* mayStop(command.requestId, command.actor))) {
            return yield* refuse("not_permitted");
          }
          const step = yield* coordinator.stepTarget({
            requestId: command.requestId,
            stepId: command.stepId,
          });
          // Fable 22:38 UTC (S1): an ended step whose continuation's run has not registered yet
          // takes a Stop too. No live run to interrupt: the hold is what stops the continuation.
          const attemptId =
            step._tag === "Active"
              ? step.currentAttemptId
              : step._tag === "Ended" &&
                  step.lastAttemptId !== undefined &&
                  (yield* continuationOwed(step.lastAttemptId))
                ? step.lastAttemptId
                : null;
          if (attemptId === null) return yield* refuse("step_not_active");
          const turnEpoch =
            step._tag === "Active" ? yield* coordinator.openTurnEpoch(attemptId) : null;
          // A turn after this one, on this attempt or a later one, is a restart (Stop-hold guard).
          const afterTurnEpoch = yield* coordinator.latestTurnEpoch(attemptId);
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
              INSERT INTO factory_steering_stops (
                command_id, payload_json, request_id, attempt_id, turn_epoch, state, received_at,
                after_turn_epoch, claimed_at
              ) VALUES (
                ${command.commandId}, ${payloadJson}, ${command.requestId},
                ${attemptId}, ${turnEpoch}, 'received', ${now}, ${afterTurnEpoch}, ${now}
              )
            `;
          yield* recordTransition(sql, command.commandId, "stop", command.actor);
          yield* appendEvent({
            ...event,
            attemptId,
            payload: {
              type: "stop.received",
              commandId: command.commandId,
              attemptId,
            },
          });
          // Fable 04:19 UTC: a newer Stop on the step closes an earlier failed Stop's notice,
          // older by the order `closeIfSuperseded` uses (Sol R2-1).
          const superseded = yield* sql<{ readonly command_id: string }>`
              UPDATE factory_steering_stops
              SET failure_cleared_at = ${now}, failure_cleared_cause = 'newer_stop'
              WHERE request_id = ${command.requestId}
                AND json_extract(payload_json, '$.stepId') = ${command.stepId}
                AND failed_at IS NOT NULL AND failure_cleared_at IS NULL
                AND (received_at < ${now}
                  OR (received_at = ${now} AND command_id < ${command.commandId}))
              RETURNING command_id
            `;
          for (const row of superseded) {
            yield* appendEvent({
              ...event,
              attemptId,
              payload: {
                type: "stop.failure_cleared",
                commandId: CommandId.make(row.command_id),
                cause: "newer_stop",
              },
            });
          }
          // Sol R2-1: with no live run, the hold commits with the receipt, so no continuation
          // can be authorized between them.
          if (step._tag !== "Active") {
            yield* deliverStop(command, attemptId, yield* DateTime.now, "no_live_run");
            return { attemptId, turnEpoch, delivered: true, attempt: 1, settled: true };
          }
          return { attemptId, turnEpoch, delivered: false, attempt: 1 };
        }),
      )
      .pipe(Effect.catchTags({ SqlError: storeError }));
    if ("superseded" in receipt) return { state: "failed", duplicate: false } satisfies StopResult;
    if ("settled" in receipt) return { state: "delivered", duplicate: false } satisfies StopResult;
    if (receipt.delivered) return { state: "delivered", duplicate: true } satisfies StopResult;

    // No open turn at receipt: there is nothing to end, so the Stop is delivered as is.
    const turnEpoch = receipt.turnEpoch;
    const interrupted =
      turnEpoch === null
        ? Exit.void
        : yield* Effect.exit(
            turns.interrupt({
              ...event,
              attemptId: receipt.attemptId,
              turnEpoch,
              stillWanted: sql`
                SELECT 1 FROM factory_steering_stops s
                WHERE s.command_id=${command.commandId} AND s.state='received'
                  AND s.attempt=${receipt.attempt}
                  AND NOT EXISTS (
                    SELECT 1 FROM factory_steering_stop_holds h
                    JOIN factory_steering_stops n ON n.command_id=h.command_id
                    WHERE h.request_id=s.request_id AND h.step_id=${command.stepId}
                      AND (n.received_at,n.command_id) > (s.received_at,s.command_id)
                  )
              `.pipe(
                Effect.flatMap((rows) =>
                  rows.length ? mayStop(command.requestId, command.actor) : Effect.succeed(false),
                ),
                sql.withTransaction,
                Effect.orElseSucceed(() => false),
              ),
            }),
          );
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // Fable 03:30 UTC: a failed interrupt whose turn ended anyway still holds the step.
          // While the interrupt is awaited, that turn's end holds it (SteeringRouting.turnEnded).
          const ended =
            Exit.isFailure(interrupted) &&
            turnEpoch !== null &&
            (yield* coordinator.openTurnEpoch(receipt.attemptId)) !== turnEpoch;
          const nowUtc = yield* DateTime.now;
          // Only a committed transition is reported: one a turn end or another session already
          // delivered wins, and this call reports that instead of its own outcome.
          if ((Exit.isSuccess(interrupted) && interrupted.value !== "not_wanted") || ended) {
            // Fable 03:51 and 04:05 UTC: how it settled; its timing sample ends at the turn's real end.
            const settledBy =
              turnEpoch === null
                ? "no_open_turn"
                : Exit.isSuccess(interrupted) && interrupted.value === undefined
                  ? "interrupt_requested"
                  : "turn_end";
            const delivered = yield* deliverStop(command, receipt.attemptId, nowUtc, settledBy);
            return { state: "delivered", duplicate: !delivered } satisfies StopResult;
          }
          // A failure is recorded only by the newest try, and only while still pending.
          const failed = yield* sql`
              UPDATE factory_steering_stops
              SET state = 'failed', finished_at = ${DateTime.formatIso(nowUtc)},
                  settled_by = 'interrupt_requested', failed_at = ${DateTime.formatIso(nowUtc)},
                  failure_settled_by = 'interrupt_requested', failure_cleared_at = NULL,
                  failure_cleared_cause = NULL
              WHERE command_id = ${command.commandId} AND state = 'received'
                AND attempt = ${receipt.attempt}
              RETURNING state
            `;
          if (failed.length === 0) {
            const [current] = yield* sql<{ readonly state: string }>`
                SELECT state FROM factory_steering_stops WHERE command_id = ${command.commandId}
              `;
            return current?.state === "delivered"
              ? ({ state: "delivered", duplicate: true } satisfies StopResult)
              : ({ state: "failed", duplicate: false } satisfies StopResult);
          }
          // A retry from another session commits this outcome: it is attributed here too.
          yield* recordTransition(sql, command.commandId, "stop_failed", command.actor);
          yield* appendEvent({
            ...event,
            attemptId: receipt.attemptId,
            payload: {
              type: "stop.failed",
              commandId: command.commandId,
              settledBy: "interrupt_requested",
            },
          });
          if (yield* closeIfSuperseded(sql, command.commandId, DateTime.formatIso(nowUtc))) {
            yield* appendEvent({
              ...event,
              attemptId: receipt.attemptId,
              payload: {
                type: "stop.failure_cleared",
                commandId: command.commandId,
                cause: "newer_stop",
              },
            });
          }
          return { state: "failed", duplicate: false } satisfies StopResult;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: storeError }));
  });

  // Every call for a Stop id waits for a running try (Sol E1): the same Stop shares its outcome;
  // another payload under that id goes through afterwards, where the stored one refuses it.
  const stop: SteeringStops["Service"]["stop"] = (command) =>
    Effect.suspend(() => {
      const payloadJson = encodeStopJson(command);
      const running = tries.get(command.commandId);
      if (running !== undefined && running.payloadJson === payloadJson) {
        return Deferred.await(running.outcome);
      }
      if (running !== undefined) {
        return Deferred.await(running.outcome).pipe(Effect.exit, Effect.andThen(stop(command)));
      }
      const outcome = Deferred.makeUnsafe<StopResult, StopError>();
      tries.set(command.commandId, { payloadJson, outcome });
      return tryStop(command).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => tries.delete(command.commandId)).pipe(
            Effect.andThen(Deferred.done(outcome, exit)),
          ),
        ),
      );
    });

  // It only lifts the hold, and only the Stop holding the step now: it starts nothing, and freeze
  // still governs the Send that runs the step next. Attributed to its caller with its time.
  const release: SteeringStops["Service"]["release"] = Effect.fn("SteeringStops.release")(
    function* ({ stopCommandId, actor }) {
      yield* Effect.annotateCurrentSpan({ commandId: stopCommandId });
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [stopRow] = yield* sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM factory_steering_stops WHERE command_id = ${stopCommandId}
            `;
            if (stopRow === undefined) {
              return { outcome: "not_a_stop", heldBy: null } satisfies SteeringReleaseStopResult;
            }
            const stopped = decodeStopJson(stopRow.payload_json);
            if (!(yield* mayStop(stopped.requestId, actor))) {
              return yield* new SteeringStopRefused({
                commandId: stopCommandId,
                reason: "not_permitted",
              });
            }
            const lifted = yield* liftStopHold({
              stopCommandId,
              requestId: stopped.requestId,
              stepId: stopped.stepId,
              byCommandId: null,
              actor,
              at: DateTime.formatIso(yield* DateTime.now),
            });
            if (lifted.outcome === "released") {
              yield* recordTransition(sql, stopCommandId, "release_stop", actor);
            }
            const heldBy = yield* heldByOf(sql, stopped.requestId, stopped.stepId);
            const outcome =
              lifted.outcome === "wrong_step"
                ? "not_a_stop"
                : heldBy !== null && lifted.outcome === "already_released"
                  ? "stale"
                  : lifted.outcome;
            return { outcome, heldBy } satisfies SteeringReleaseStopResult;
          }),
        )
        .pipe(
          Effect.catchTags({
            SqlError: (cause) =>
              Effect.fail(new SteeringStopStoreError({ commandId: stopCommandId, cause })),
          }),
        );
    },
  );

  return SteeringStops.of({ mayStop, stop, release });
});

export const layer = Layer.effect(SteeringStops, make);
