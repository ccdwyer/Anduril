import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingCheckpointMigrations, runCheckpointMigrations } from "./CheckpointMigrations.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

describe("CheckpointMigrations", () => {
  it.effect("runs checkpoint migrations cleanly and stays idempotent under query_only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.isTrue(yield* hasPendingCheckpointMigrations());

      const applied = yield* runCheckpointMigrations();
      assert.deepStrictEqual(applied, [
        [1, "Checkpoints"],
        [2, "CheckpointLeaseFence"],
      ]);
      assert.isFalse(yield* hasPendingCheckpointMigrations());

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN (
          'factory_checkpoint_sql_migrations',
          'factory_checkpoints',
          'factory_checkpoint_restores'
        )
        ORDER BY name ASC
      `;
      assert.deepStrictEqual(
        tables.map((t) => t.name),
        ["factory_checkpoint_restores", "factory_checkpoint_sql_migrations", "factory_checkpoints"],
      );

      yield* sql`PRAGMA query_only = ON`;
      assert.isFalse(yield* hasPendingCheckpointMigrations());
      assert.deepStrictEqual(yield* runCheckpointMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces SQLite CHECK constraints for secret_scan_passed = 1, 64-hex hashes, and JSON open_waits",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runCheckpointMigrations();

        // Valid checkpoint succeeds.
        yield* sql`
          INSERT INTO factory_checkpoints (
            checkpoint_id, project_id, request_id, run_id, step_id, attempt_id,
            source_worker_id, source_commit, dependency_lock_hash, uncommitted_diff_sha256,
            uncommitted_diff_bytes, intent_revision, turn_summary, open_waits_json,
            secret_scan_passed, diff_rel_path, created_at_ms
          ) VALUES (
            'ckpt:1', 'proj:a', 'req:1', 'run:1', 'step:1', 'att:1',
            'worker-a', 'abc1234', ${SHA_A}, ${SHA_B},
            128, 1, 'Clean turn summary', '[]',
            1, ${`${SHA_B}.patch`}, 1000
          )
        `;

        // secret_scan_passed = 0 MUST be rejected at SQLite layer.
        const unscanned = yield* Effect.exit(sql`
          INSERT INTO factory_checkpoints (
            checkpoint_id, project_id, request_id, run_id, step_id, attempt_id,
            source_worker_id, source_commit, dependency_lock_hash, uncommitted_diff_sha256,
            uncommitted_diff_bytes, intent_revision, turn_summary, open_waits_json,
            secret_scan_passed, diff_rel_path, created_at_ms
          ) VALUES (
            'ckpt:bad-scan', 'proj:a', 'req:1', 'run:1', 'step:1', 'att:1',
            'worker-a', 'abc1234', ${SHA_A}, ${SHA_B},
            128, 1, 'Summary', '[]',
            0, ${`${SHA_B}.patch`}, 1000
          )
        `);
        assert.isTrue(Exit.isFailure(unscanned));

        // Short dependency_lock_hash rejected.
        const badHash = yield* Effect.exit(sql`
          INSERT INTO factory_checkpoints (
            checkpoint_id, project_id, request_id, run_id, step_id, attempt_id,
            source_worker_id, source_commit, dependency_lock_hash, uncommitted_diff_sha256,
            uncommitted_diff_bytes, intent_revision, turn_summary, open_waits_json,
            secret_scan_passed, diff_rel_path, created_at_ms
          ) VALUES (
            'ckpt:bad-hash', 'proj:a', 'req:1', 'run:1', 'step:1', 'att:1',
            'worker-a', 'abc1234', 'not-64-hex', ${SHA_B},
            128, 1, 'Summary', '[]',
            1, ${`${SHA_B}.patch`}, 1000
          )
        `);
        assert.isTrue(Exit.isFailure(badHash));

        // Invalid open_waits_json rejected.
        const badWaits = yield* Effect.exit(sql`
          INSERT INTO factory_checkpoints (
            checkpoint_id, project_id, request_id, run_id, step_id, attempt_id,
            source_worker_id, source_commit, dependency_lock_hash, uncommitted_diff_sha256,
            uncommitted_diff_bytes, intent_revision, turn_summary, open_waits_json,
            secret_scan_passed, diff_rel_path, created_at_ms
          ) VALUES (
            'ckpt:bad-waits', 'proj:a', 'req:1', 'run:1', 'step:1', 'att:1',
            'worker-a', 'abc1234', ${SHA_A}, ${SHA_B},
            128, 1, 'Summary', '{}',
            1, ${`${SHA_B}.patch`}, 1000
          )
        `);
        assert.isTrue(Exit.isFailure(badWaits));

        // Non-positive lease_fence in restore audit rejected.
        const badFence = yield* Effect.exit(sql`
          INSERT INTO factory_checkpoint_restores (
            checkpoint_id, target_worker_id, target_workspace_path, lease_fence,
            verified_commit, verified_dependency_lock_hash, applied_diff_bytes, restored_at_ms
          ) VALUES (
            'ckpt:1', 'worker-b', '/tmp/ws', 0, 'abc1234', ${SHA_A}, 128, 2000
          )
        `);
        assert.isTrue(Exit.isFailure(badFence));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
