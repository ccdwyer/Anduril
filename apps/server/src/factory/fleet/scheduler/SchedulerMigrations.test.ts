import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingSchedulerMigrations, runSchedulerMigrations } from "./SchedulerMigrations.ts";

describe("SchedulerMigrations", () => {
  it.effect("runs scheduler migrations cleanly and stays idempotent under query_only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.isTrue(yield* hasPendingSchedulerMigrations());

      const applied = yield* runSchedulerMigrations();
      assert.deepStrictEqual(applied, [
        [1, "SchedulerSlots"],
        [2, "QueueLiveness"],
        [3, "SlotLeaseIdentity"],
        [4, "QueueArrivalOrder"],
        [5, "QueuePlatforms"],
        [6, "QueueStep"],
        [7, "IndependentStepWaits"],
        [8, "QueueWorkerGrace"],
      ]);
      assert.isFalse(yield* hasPendingSchedulerMigrations());

      // Ledger is isolated to `factory_scheduler_sql_migrations`.
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN (
          'factory_scheduler_sql_migrations',
          'factory_scheduler_slots',
          'factory_scheduler_queue',
          'factory_request_affinity',
          'factory_placement_history'
        )
        ORDER BY name ASC
      `;
      assert.deepStrictEqual(
        tables.map((t) => t.name),
        [
          "factory_placement_history",
          "factory_request_affinity",
          "factory_scheduler_queue",
          "factory_scheduler_slots",
          "factory_scheduler_sql_migrations",
        ],
      );

      yield* sql`DROP INDEX factory_scheduler_queue_by_step`;
      yield* sql`DROP INDEX factory_scheduler_queue_by_pool`;
      yield* sql`DROP INDEX factory_scheduler_queue_by_arrival`;
      yield* sql`ALTER TABLE factory_scheduler_queue DROP COLUMN preferred_worker_id`;
      yield* sql`ALTER TABLE factory_scheduler_queue DROP COLUMN preferred_until_ms`;
      yield* sql`ALTER TABLE factory_scheduler_queue DROP COLUMN run_id`;
      yield* sql`ALTER TABLE factory_scheduler_queue DROP COLUMN step_id`;
      yield* sql`ALTER TABLE factory_scheduler_queue DROP COLUMN eligible_platforms_json`;
      yield* sql`ALTER TABLE factory_scheduler_queue DROP COLUMN queue_order`;
      yield* sql`DELETE FROM factory_scheduler_sql_migrations WHERE migration_id >= 4`;
      yield* sql`
        INSERT INTO factory_scheduler_queue (
          request_id, project_id, required_pool, required_capabilities_json,
          waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms
        ) VALUES
          ('b', 'proj:a', 'interactive', '[]', 'Waiting', 1, 1, 1000),
          ('a', 'proj:a', 'interactive', '[]', 'Waiting', 1, 1, 1000),
          ('c', 'proj:a', 'interactive', '[]', 'Waiting', 1, 1, 900)
      `;
      assert.deepStrictEqual(yield* runSchedulerMigrations(), [
        [4, "QueueArrivalOrder"],
        [5, "QueuePlatforms"],
        [6, "QueueStep"],
        [7, "IndependentStepWaits"],
        [8, "QueueWorkerGrace"],
      ]);
      const queue = yield* sql<{ readonly request_id: string }>`
        SELECT request_id FROM factory_scheduler_queue ORDER BY queue_order
      `;
      assert.deepStrictEqual(
        queue.map((row) => row.request_id),
        ["c", "a", "b"],
      );

      // Re-checking and re-running under read-only PRAGMA stays a pure no-op.
      yield* sql`PRAGMA query_only = ON`;
      assert.isFalse(yield* hasPendingSchedulerMigrations());
      assert.deepStrictEqual(yield* runSchedulerMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces SQLite CHECK constraints on pool_kind, occupancy, and reassignment_reason",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runSchedulerMigrations();

        // Valid interactive and headless slots succeed.
        yield* sql`
        INSERT INTO factory_scheduler_slots (slot_id, worker_id, pool_kind)
        VALUES ('mac-1:interactive:1', 'mac-1', 'interactive'),
               ('mac-1:headless:1', 'mac-1', 'headless')
      `;

        // Invalid pool_kind rejected by CHECK constraint.
        const badPool = yield* Effect.exit(sql`
        INSERT INTO factory_scheduler_slots (slot_id, worker_id, pool_kind)
        VALUES ('mac-1:gpu:1', 'mac-1', 'gpu')
      `);
        assert.isTrue(Exit.isFailure(badPool));

        // Partial occupancy (request set without run/step/project/assigned_at) rejected.
        const partialOcc = yield* Effect.exit(sql`
        UPDATE factory_scheduler_slots
        SET occupied_by_request_id = 'req:1'
        WHERE slot_id = 'mac-1:interactive:1'
      `);
        assert.isTrue(Exit.isFailure(partialOcc));

        // Invalid queue JSON rejected.
        const badQueueJson = yield* Effect.exit(sql`
        INSERT INTO factory_scheduler_queue (
          request_id, project_id, required_pool, required_capabilities_json,
          waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms
        ) VALUES (
          'req:1', 'proj:a', 'interactive', '"not-an-array"', 'Waiting', 1, 1, 1000
        )
      `);
        assert.isTrue(Exit.isFailure(badQueueJson));

        // Invalid reassignment_reason rejected.
        const badReason = yield* Effect.exit(sql`
        INSERT INTO factory_placement_history (
          request_id, project_id, worker_id, slot_id, pool_kind,
          from_worker_id, reassignment_reason, reason_text, recorded_at_ms
        ) VALUES (
          'req:1', 'proj:a', 'mac-2', 'mac-2:interactive:1', 'interactive',
          'mac-1', 'arbitrary_reason', 'Moved', 1000
        )
      `);
        assert.isTrue(Exit.isFailure(badReason));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
