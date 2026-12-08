import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../../persistence/Sqlite.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";

const insertCommand = (sql: SqlClient.SqlClient, commandId: string, attemptId: string) => sql`
  INSERT INTO factory_steering_commands (
    command_id, payload_json, request_id, author, kind, step_id, seen_attempt_id,
    expected_intent_revision, received_at, delivery_state, target_attempt_id, delivery_id,
    delivered_at, delivery_turn_epoch
  ) VALUES (
    ${commandId}, '{}', 'request:1', 'pm:alice', 'send', 'step:1', 'attempt:old', 1,
    '2026-12-07T00:00:00.000Z', 'delivered', ${attemptId}, ${`${commandId}#2`},
    '2026-12-07T00:00:01.000Z', 7
  )
`;

const insertAttempt = (sql: SqlClient.SqlClient, attemptId: string, turnEpoch: number | null) =>
  sql`
    INSERT INTO factory_attempts (
      attempt_id, request_id, run_id, step_id, lease_fence, turn_epoch, turn_open, label,
      updated_at
    ) VALUES (${attemptId}, 'request:1', ${`run:${attemptId}`}, 'step:1', 1, ${turnEpoch}, 1, 'A', 0)
  `;

// Sol R4-6 (Fable 00:21 UTC): a database from before migration 34, its first turn still open.
it.effect("migration 34 binds first turns recorded before it, only where the epoch is known", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Back to the state migration 33 left.
    yield* sql`ALTER TABLE factory_steering_revision_followups DROP COLUMN source_delivery_id`;
    yield* sql`ALTER TABLE factory_steering_stop_in_flight DROP COLUMN delivery_id`;
    yield* sql`ALTER TABLE factory_steering_turn_ends DROP COLUMN starting_deliveries_json`;
    yield* sql`ALTER TABLE factory_steering_turn_ends DROP COLUMN continuation_check_failures`;
    yield* sql`ALTER TABLE factory_steering_attempt_first_turns DROP COLUMN turn_epoch`;
    yield* sql`DELETE FROM factory_steering_sql_migrations WHERE migration_id >= 34`;
    // attempt:open began its first turn and it is still open; attempt:unknown has no attempt row.
    yield* insertAttempt(sql, "attempt:open", 1);
    for (const attemptId of ["attempt:open", "attempt:unknown"]) {
      yield* sql`
        INSERT INTO factory_steering_attempt_first_turns (attempt_id, started_at_ms)
        VALUES (${attemptId}, 1000)
      `;
      const commandId = `command:${attemptId}`;
      yield* insertCommand(sql, commandId, attemptId);
      yield* sql`
        INSERT INTO factory_steering_continuations (
          attempt_id, turn_epoch, request_id, step_id, outcome, decided_at, deliveries_json,
          run_id, linked_attempt_id
        ) VALUES (
          ${`${attemptId}:from`}, 7, 'request:1', 'step:1', 'dispatched', '2026-12-07T00:00:00.000Z',
          ${JSON.stringify([{ commandId, deliveryId: `${commandId}#2` }])},
          ${`run:${attemptId}`}, ${attemptId}
        )
      `;
    }

    yield* runFactorySteeringMigrations();

    assert.deepStrictEqual(
      yield* sql`
        SELECT attempt_id, turn_epoch FROM factory_steering_attempt_first_turns
        ORDER BY attempt_id
      `,
      [
        { attempt_id: "attempt:open", turn_epoch: 1 },
        { attempt_id: "attempt:unknown", turn_epoch: null },
      ],
    );
    assert.deepStrictEqual(
      yield* sql`
        SELECT command_id, delivery_turn_epoch FROM factory_steering_commands
        ORDER BY command_id
      `,
      [
        { command_id: "command:attempt:open", delivery_turn_epoch: 1 },
        { command_id: "command:attempt:unknown", delivery_turn_epoch: 7 },
      ],
    );
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
