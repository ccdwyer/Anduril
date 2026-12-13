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

const rollbackB2SteeringMigrations = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`ALTER TABLE factory_steering_commands DROP COLUMN route_failures`;
    yield* sql`DROP INDEX IF EXISTS factory_steering_decisions_by_request`;
    yield* sql`ALTER TABLE factory_steering_decisions DROP COLUMN request_id`;
    yield* sql`ALTER TABLE factory_steering_effects DROP COLUMN readback_confirmed_at`;
    yield* sql`ALTER TABLE factory_steering_effects DROP COLUMN readback_key`;
  });

// Sol R4-6 (Fable 00:21 UTC): a database from before migration 34, its first turn still open.
it.effect("migration 34 binds first turns recorded before it, only where the epoch is known", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Back to the state migration 33 left.
    yield* rollbackB2SteeringMigrations(sql);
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
      // Roll back steering migrations 36..40 so the DB is in the exact state migration 35 left behind.
      yield* rollbackB2SteeringMigrations(sql);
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
      assert.strictEqual(latest?.id, 40);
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
      yield* rollbackB2SteeringMigrations(sql);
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
      assert.strictEqual(latest?.id, 40);
      const [row] = yield* sql<{
        readonly command_id: string;
        readonly delivery_path: string | null;
        readonly route_failures: number;
      }>`
        SELECT command_id, delivery_path, route_failures FROM factory_steering_commands
        WHERE command_id = 'command:pre37'
      `;
      assert.deepStrictEqual(row, {
        command_id: "command:pre37",
        delivery_path: null,
        route_failures: 0,
      });
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect(
  "migrations 38 and 39 upgrade from 37: add readback columns, backfill decision request_id, and stay idempotent",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* rollbackB2SteeringMigrations(sql);
      yield* sql`DELETE FROM factory_steering_sql_migrations WHERE migration_id >= 38`;

      yield* sql`
        INSERT INTO factory_steering_effects (
          effect_key, effect_type, request_id, step_id, attempt_id, intent_revision,
          fence_json, payload_json, state, claim, claimed_at
        ) VALUES (
          'effect:pre38', 'preview.eas_internal', 'request:1', 'step:1', 'attempt:1', 0,
          '{}', '{}', 'ambiguous', 1, '2026-12-08T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO factory_steering_decisions (
          decision_id, card_json, state, opened_at
        ) VALUES (
          'decision:pre39',
          ${JSON.stringify({ decisionId: "decision:pre39", requestId: "request:42" })},
          'open',
          '2026-12-08T00:00:00.000Z'
        )
      `;

      assert.isTrue(yield* hasPendingFactorySteeringMigrations());
      assert.isTrue(yield* hasPendingMigrations());

      yield* runMigrations();

      assert.isFalse(yield* hasPendingFactorySteeringMigrations());
      assert.isFalse(yield* hasPendingMigrations());
      const [latest] = yield* sql<{ readonly id: number | null }>`
        SELECT MAX(migration_id) AS id FROM factory_steering_sql_migrations
      `;
      assert.strictEqual(latest?.id, 40);

      const effectCols = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(factory_steering_effects)
      `;
      assert.isTrue(effectCols.some((col) => col.name === "readback_key"));
      assert.isTrue(effectCols.some((col) => col.name === "readback_confirmed_at"));

      const [effectRow] = yield* sql<{
        readonly effect_key: string;
        readonly readback_key: string | null;
        readonly readback_confirmed_at: string | null;
      }>`
        SELECT effect_key, readback_key, readback_confirmed_at
        FROM factory_steering_effects WHERE effect_key = 'effect:pre38'
      `;
      assert.deepStrictEqual(effectRow, {
        effect_key: "effect:pre38",
        readback_key: null,
        readback_confirmed_at: null,
      });

      const [decisionRow] = yield* sql<{
        readonly decision_id: string;
        readonly request_id: string | null;
      }>`
        SELECT decision_id, request_id FROM factory_steering_decisions
        WHERE decision_id = 'decision:pre39'
      `;
      assert.deepStrictEqual(decisionRow, {
        decision_id: "decision:pre39",
        request_id: "request:42",
      });

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name = 'factory_steering_decisions_by_request'
      `;
      assert.strictEqual(indexes.length, 1);

      // Idempotent re-run & read-only check.
      assert.deepStrictEqual(yield* runFactorySteeringMigrations(), []);
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);
