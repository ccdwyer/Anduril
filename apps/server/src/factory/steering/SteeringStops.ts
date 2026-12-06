import { CommandId, FactoryAttemptId, SteeringStop } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import { recordTransition } from "./SteeringAttribution.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";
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
    readonly stop: (
      command: SteeringStop,
    ) => Effect.Effect<
      StopResult,
      | SteeringStopRefused
      | SteeringStopStoreError
      | SteeringCoordinatorPort.SteeringCoordinatorError
    >;
  }
>()("t3/factory/steering/SteeringStops") {}

const encodeStopJson = Schema.encodeSync(Schema.fromJsonString(SteeringStop));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const turns = yield* SteeringTurnControl.SteeringTurnControl;
  const appendEvent = yield* makeAppendSteeringEvent;

  const stop: SteeringStops["Service"]["stop"] = Effect.fn("SteeringStops.stop")(
    function* (command) {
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
            }>`
              SELECT payload_json, attempt_id, turn_epoch, state FROM factory_steering_stops
              WHERE command_id = ${command.commandId}
            `;
            if (existing !== undefined) {
              if (existing.payload_json !== payloadJson) return yield* refuse("command_id_reused");
              return {
                attemptId: FactoryAttemptId.make(existing.attempt_id),
                turnEpoch: existing.turn_epoch,
                delivered: existing.state === "delivered",
              };
            }
            const pm = yield* coordinator.requestPm(command.requestId);
            if (command.actor !== pm) {
              const owner = yield* coordinator.projectOwner(command.requestId);
              if (command.actor !== owner) return yield* refuse("not_permitted");
            }
            const step = yield* coordinator.stepTarget({
              requestId: command.requestId,
              stepId: command.stepId,
            });
            if (step._tag !== "Active") return yield* refuse("step_not_active");
            const turnEpoch = yield* coordinator.openTurnEpoch(step.currentAttemptId);
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* sql`
              INSERT INTO factory_steering_stops (
                command_id, payload_json, request_id, attempt_id, turn_epoch, state, received_at
              ) VALUES (
                ${command.commandId}, ${payloadJson}, ${command.requestId},
                ${step.currentAttemptId}, ${turnEpoch}, 'received', ${now}
              )
            `;
            yield* recordTransition(sql, command.commandId, "stop", command.actor);
            yield* appendEvent({
              ...event,
              attemptId: step.currentAttemptId,
              payload: {
                type: "stop.received",
                commandId: command.commandId,
                attemptId: step.currentAttemptId,
              },
            });
            return { attemptId: step.currentAttemptId, turnEpoch, delivered: false };
          }),
        )
        .pipe(Effect.catchTags({ SqlError: storeError }));
      if (receipt.delivered) return { state: "delivered", duplicate: true } satisfies StopResult;

      // No open turn at receipt: there is nothing to end, so the Stop is delivered as is.
      const turnEpoch = receipt.turnEpoch;
      const interrupted =
        turnEpoch === null
          ? Exit.void
          : yield* Effect.exit(
              turns.interrupt({ ...event, attemptId: receipt.attemptId, turnEpoch }),
            );
      const attempted = Exit.isSuccess(interrupted) ? "delivered" : "failed";
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const now = DateTime.formatIso(yield* DateTime.now);
            // Only a committed transition is reported: a concurrent resend that already
            // delivered wins, and this call reports that instead of its own outcome.
            const changed = yield* sql<{ readonly state: "delivered" | "failed" }>`
              UPDATE factory_steering_stops SET state = ${attempted}, finished_at = ${now}
              WHERE command_id = ${command.commandId} AND state <> 'delivered'
              RETURNING state
            `;
            if (changed.length === 0) {
              return { state: "delivered", duplicate: true } satisfies StopResult;
            }
            const state = attempted;
            // A retry from another session commits this outcome: it is attributed here too.
            yield* recordTransition(
              sql,
              command.commandId,
              state === "delivered" ? "stop_delivered" : "stop_failed",
              command.actor,
            );
            yield* appendEvent({
              ...event,
              attemptId: receipt.attemptId,
              payload: {
                type: state === "delivered" ? "stop.delivered" : "stop.failed",
                commandId: command.commandId,
              },
            });
            return { state, duplicate: false } satisfies StopResult;
          }),
        )
        .pipe(Effect.catchTags({ SqlError: storeError }));
    },
  );

  return SteeringStops.of({ stop });
});

export const layer = Layer.effect(SteeringStops, make);
