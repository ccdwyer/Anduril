import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../../persistence/Sqlite.ts";
import { hasPendingMigrations, runMigrations } from "../../persistence/Migrations.ts";
import {
  hasPendingFactorySteeringMigrations,
  runFactorySteeringMigrations,
} from "./SteeringMigrations.ts";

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
    yield* sql`ALTER TABLE factory_steering_commands DROP COLUMN delivery_path`;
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

// Sol R2 B1: an existing DB already at steering migration 35 must detect migration 36 as pending
// during normal startup (`runMigrations`) and add `source_delivery_id`.
it.effect(
  "Sol R2 B1: startup migration check detects and runs migration 36 on an existing migration-35 DB",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Roll back steering migrations 36 and 37 so the DB is in the exact state migration 35 left behind.
      yield* sql`ALTER TABLE factory_steering_commands DROP COLUMN delivery_path`;
      yield* sql`ALTER TABLE factory_steering_revision_followups DROP COLUMN source_delivery_id`;
      yield* sql`DELETE FROM factory_steering_sql_migrations WHERE migration_id >= 36`;

      const beforeCols = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(factory_steering_revision_followups)
      `;
      assert.isFalse(beforeCols.some((col) => col.name === "source_delivery_id"));
      assert.isTrue(yield* hasPendingFactorySteeringMigrations());
      assert.isTrue(yield* hasPendingMigrations());

      // Normal startup path (Migrations.ts:447) runs pending steering migrations.
      yield* runMigrations();

      assert.isFalse(yield* hasPendingFactorySteeringMigrations());
      assert.isFalse(yield* hasPendingMigrations());
      const [latest] = yield* sql<{ readonly id: number | null }>`
        SELECT MAX(migration_id) AS id FROM factory_steering_sql_migrations
      `;
      assert.strictEqual(latest?.id, 37);
      const afterCols = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(factory_steering_revision_followups)
      `;
      assert.isTrue(afterCols.some((col) => col.name === "source_delivery_id"));
      const afterCmdCols = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(factory_steering_commands)
      `;
      assert.isTrue(afterCmdCols.some((col) => col.name === "delivery_path"));

      // Once upgraded, a read-only startup recheck takes no write lock.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

// Fable 2026-12-08 22:32 UTC § 2: an existing DB at steering migration 36 detects and runs
// migration 37 on startup, adding `delivery_path` (default NULL) to `factory_steering_commands`.
it.effect(
  "migration 36 to 37 upgrade adds delivery_path to factory_steering_commands preserving existing rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE factory_steering_commands DROP COLUMN delivery_path`;
      yield* sql`DELETE FROM factory_steering_sql_migrations WHERE migration_id >= 37`;

      yield* insertCommand(sql, "command:pre37", "attempt:1");
      const beforeCols = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(factory_steering_commands)
      `;
      assert.isFalse(beforeCols.some((col) => col.name === "delivery_path"));
      assert.isTrue(yield* hasPendingFactorySteeringMigrations());
      assert.isTrue(yield* hasPendingMigrations());

      yield* runMigrations();

      assert.isFalse(yield* hasPendingFactorySteeringMigrations());
      assert.isFalse(yield* hasPendingMigrations());
      const [latest] = yield* sql<{ readonly id: number | null }>`
        SELECT MAX(migration_id) AS id FROM factory_steering_sql_migrations
      `;
      assert.strictEqual(latest?.id, 37);
      const [row] = yield* sql<{
        readonly command_id: string;
        readonly delivery_path: string | null;
      }>`
        SELECT command_id, delivery_path FROM factory_steering_commands
        WHERE command_id = 'command:pre37'
      `;
      assert.deepStrictEqual(row, { command_id: "command:pre37", delivery_path: null });
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);
