import { CommandId } from "@t3tools/contracts/baseSchemas";
import { FactoryAttemptId, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import {
  SteeringAuthorId,
  SteeringEscalationReason,
  SteeringStop,
} from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { recordTransition } from "./SteeringAttribution.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";

export class SteeringEscalateRefused extends Schema.TaggedError<SteeringEscalateRefused>()(
  "SteeringEscalateRefused",
  {
    commandId: CommandId,
    reason: Schema.Literals(["not_blocked", "not_permitted", "unknown_command"]),
  },
) {
  override get message(): string {
    return `Escalating ${this.commandId} was refused (${this.reason}).`;
  }
}

export class SteeringEscalateStoreError extends Schema.TaggedError<SteeringEscalateStoreError>()(
  "SteeringEscalateStoreError",
  { commandId: CommandId, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Steering escalation store failed for ${this.commandId}.`;
  }
}

export interface EscalateResult {
  readonly by: SteeringAuthorId;
  readonly recipient: SteeringAuthorId;
  readonly reason: SteeringEscalationReason;
  readonly atMs: number;
  /** It was already escalated: the first record, unchanged. */
  readonly existing: boolean;
}

/**
 * B1-13 (Fable, 06:16 UTC, restated 18:08 UTC): the author or the project owner escalates a
 * Blocked command to the project owner. It only records and shows: nothing is resent, released
 * or retried. Any Blocked reason qualifies; one per command, a repeat returning the first record.
 * It ignores drain and freeze, and the record is a table row, so it survives a restart.
 */
export class SteeringEscalations extends Context.Service<
  SteeringEscalations,
  {
    readonly escalate: (input: {
      readonly commandId: CommandId;
      readonly actor: SteeringAuthorId;
    }) => Effect.Effect<
      EscalateResult,
      | SteeringEscalateRefused
      | SteeringEscalateStoreError
      | SteeringCoordinatorPort.SteeringCoordinatorError
    >;
  }
>()("t3/factory/steering/SteeringEscalations") {}

interface EscalationRow {
  readonly blocked_reason: string;
  readonly escalated_by: string;
  readonly recipient: string;
  readonly escalated_at: string;
}

const decodeReason = Schema.decodeUnknownSync(SteeringEscalationReason);
const decodeStop = Schema.decodeUnknownSync(Schema.fromJsonString(SteeringStop));

const resultOf = (row: EscalationRow, existing: boolean): EscalateResult => ({
  by: SteeringAuthorId.make(row.escalated_by),
  recipient: SteeringAuthorId.make(row.recipient),
  reason: decodeReason(row.blocked_reason),
  atMs: DateTime.toEpochMillis(DateTime.makeUnsafe(row.escalated_at)),
  existing,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const appendEvent = yield* makeAppendSteeringEvent;

  const escalate: SteeringEscalations["Service"]["escalate"] = Effect.fn(
    "SteeringEscalations.escalate",
  )(function* ({ commandId, actor }) {
    yield* Effect.annotateCurrentSpan({ commandId });
    const refuse = (reason: SteeringEscalateRefused["reason"]) =>
      new SteeringEscalateRefused({ commandId, reason });
    // Stop-hold guard point 3 (Fable 20:42 UTC): a Stop that does not hold is escalated the same
    // way, by its author or the project owner, once, with the reason `stop_not_holding`.
    const escalateStop = Effect.fn("SteeringEscalations.escalateStop")(function* () {
      const [hold] = yield* sql<{
        readonly payload_json: string;
        readonly state: string;
        readonly not_holding_attempt_id: string | null;
        readonly escalated_by: string | null;
        readonly escalation_recipient: string | null;
        readonly escalated_at: string | null;
      }>`
        SELECT s.payload_json, h.state, h.not_holding_attempt_id, h.escalated_by,
               h.escalation_recipient, h.escalated_at
        FROM factory_steering_stops s
        LEFT JOIN factory_steering_stop_holds h ON h.command_id = s.command_id
        WHERE s.command_id = ${commandId}
      `;
      if (hold === undefined) return yield* refuse("unknown_command");
      const stop = decodeStop(hold.payload_json);
      const owner = yield* coordinator.projectOwner(stop.requestId);
      // Fable 20:42 UTC: the PM may escalate it, whoever stopped the step (Sol R2-7).
      const pm = yield* coordinator.requestPm(stop.requestId);
      if (
        stop.actor !== actor &&
        pm !== actor &&
        !(yield* coordinator.isProjectOwner(stop.requestId, actor))
      ) {
        return yield* refuse("not_permitted");
      }
      if (
        hold.escalated_by !== null &&
        hold.escalation_recipient !== null &&
        hold.escalated_at !== null
      ) {
        return resultOf(
          {
            blocked_reason: "stop_not_holding",
            escalated_by: hold.escalated_by,
            recipient: hold.escalation_recipient,
            escalated_at: hold.escalated_at,
          },
          true,
        );
      }
      if (hold.state !== "not_holding") return yield* refuse("not_blocked");
      if (owner === null) return yield* refuse("not_permitted");
      const row: EscalationRow = {
        blocked_reason: "stop_not_holding",
        escalated_by: actor,
        recipient: owner,
        escalated_at: DateTime.formatIso(yield* DateTime.now),
      };
      yield* sql`
        UPDATE factory_steering_stop_holds
        SET escalated_by = ${row.escalated_by}, escalation_recipient = ${row.recipient},
            escalated_at = ${row.escalated_at}
        WHERE command_id = ${commandId}
      `;
      yield* recordTransition(sql, commandId, "escalate", actor);
      const result = resultOf(row, false);
      yield* appendEvent({
        requestId: stop.requestId,
        stepId: stop.stepId,
        attemptId:
          hold.not_holding_attempt_id === null
            ? null
            : FactoryAttemptId.make(hold.not_holding_attempt_id),
        payload: {
          type: "steer.escalated",
          commandId,
          reason: result.reason,
          by: result.by,
          recipient: result.recipient,
        },
      });
      return result;
    });
    const storeError = (cause: SqlError.SqlError) =>
      new SteeringEscalateStoreError({ commandId, cause });
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [command] = yield* sql<{
            readonly request_id: string;
            readonly author: string;
            readonly step_id: string;
            readonly target_attempt_id: string | null;
            readonly delivery_state: string;
            readonly blocked_reason: string | null;
          }>`
            SELECT request_id, author, step_id, target_attempt_id, delivery_state, blocked_reason
            FROM factory_steering_commands WHERE command_id = ${commandId}
          `;
          if (command === undefined) return yield* escalateStop();
          const requestId = FactoryRequestId.make(command.request_id);
          const owner = yield* coordinator.projectOwner(requestId);
          if (command.author !== actor && !(yield* coordinator.isProjectOwner(requestId, actor))) {
            return yield* refuse("not_permitted");
          }
          const [existing] = yield* sql<EscalationRow>`
            SELECT blocked_reason, escalated_by, recipient, escalated_at
            FROM factory_steering_blocked_escalations WHERE command_id = ${commandId}
          `;
          // A repeat returns the first record, even once the command has moved on.
          if (existing !== undefined) return resultOf(existing, true);
          if (command.delivery_state !== "blocked" || command.blocked_reason === null) {
            return yield* refuse("not_blocked");
          }
          // The owner is who it goes to; with none on record nobody could receive it.
          if (owner === null) return yield* refuse("not_permitted");
          const row: EscalationRow = {
            blocked_reason: command.blocked_reason,
            escalated_by: actor,
            recipient: owner,
            escalated_at: DateTime.formatIso(yield* DateTime.now),
          };
          yield* sql`
            INSERT INTO factory_steering_blocked_escalations (
              command_id, blocked_reason, escalated_by, recipient, escalated_at
            ) VALUES (
              ${commandId}, ${row.blocked_reason}, ${row.escalated_by}, ${row.recipient},
              ${row.escalated_at}
            )
          `;
          yield* recordTransition(sql, commandId, "escalate", actor);
          const result = resultOf(row, false);
          yield* appendEvent({
            requestId,
            stepId: FactoryStepId.make(command.step_id),
            attemptId:
              command.target_attempt_id === null
                ? null
                : FactoryAttemptId.make(command.target_attempt_id),
            payload: {
              type: "steer.escalated",
              commandId,
              reason: result.reason,
              by: result.by,
              recipient: result.recipient,
            },
          });
          return result;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: storeError }));
  });

  return SteeringEscalations.of({ escalate });
});

export const layer = Layer.effect(SteeringEscalations, make);
