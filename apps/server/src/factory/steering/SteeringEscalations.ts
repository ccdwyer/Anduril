import {
  CommandId,
  FactoryAttemptId,
  FactoryRequestId,
  FactoryStepId,
  SteeringAuthorId,
  SteeringBlockedReason,
} from "@t3tools/contracts";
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
  readonly reason: SteeringBlockedReason;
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

const decodeReason = Schema.decodeUnknownSync(SteeringBlockedReason);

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
          if (command === undefined) return yield* refuse("unknown_command");
          const requestId = FactoryRequestId.make(command.request_id);
          const owner = yield* coordinator.projectOwner(requestId);
          if (command.author !== actor && owner !== actor) {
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
