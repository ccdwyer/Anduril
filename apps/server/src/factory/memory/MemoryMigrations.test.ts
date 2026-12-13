import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  MEMORY_MIGRATIONS_TABLE,
  hasPendingMemoryMigrations,
  runMemoryMigrations,
} from "./MemoryMigrations.ts";

describe("MemoryMigrations", () => {
  it.effect(
    "applies memory migrations idempotently and stays strictly read-only under PRAGMA query_only = ON",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.isTrue(yield* hasPendingMemoryMigrations());

        const applied = yield* runMemoryMigrations();
        assert.deepStrictEqual(applied, [
          [1, "DecisionMemoryIndex"],
          [2, "MemoryRevisions"],
        ]);
        assert.isFalse(yield* hasPendingMemoryMigrations());

        // Idempotent second run applies nothing.
        assert.deepStrictEqual(yield* runMemoryMigrations(), []);

        // Independent ledger table exists.
        const ledgerRows = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MEMORY_MIGRATIONS_TABLE}
        `;
        assert.strictEqual(ledgerRows.length, 1);

        // Required tables and indexes exist.
        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table'
            AND name IN (
              'factory_memory_decisions',
              'factory_memory_fts',
              'factory_memory_project_settings',
              'factory_memory_purge_log'
            )
          ORDER BY name ASC
        `;
        assert.deepStrictEqual(
          tables.map((row) => row.name),
          [
            "factory_memory_decisions",
            "factory_memory_fts",
            "factory_memory_project_settings",
            "factory_memory_purge_log",
          ],
        );

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index'
            AND name IN (
              'factory_memory_decisions_by_project_state',
              'factory_memory_decisions_by_project_conflict'
            )
          ORDER BY name ASC
        `;
        assert.strictEqual(indexes.length, 2);

        // Read-only safety under PRAGMA query_only = ON.
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingMemoryMigrations());
        assert.deepStrictEqual(yield* runMemoryMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps factory_memory_fts synchronized across insert, update, and delete", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMemoryMigrations();

      yield* sql`
        INSERT INTO factory_memory_decisions (
          decision_id, project_id, owner_id, rationale, alternatives_json, scope_keys_json,
          source_thread_id, intent_revision, protection_level, state, superseded_by,
          conflict_group_key, artifact_ids_json, decided_at_ms, indexed_at_ms
        ) VALUES (
          'dec-1', 'proj-alpha', 'owner-1', 'Adopt deterministic retry backoff',
          '["fixed interval","exponential jitter"]', '["retry","scheduler"]',
          'thread-1', 1, 'project_standard', 'current', NULL,
          'retry-policy', '[]', 1000, 1001
        )
      `;

      const ftsAfterInsert = yield* sql<{ readonly decision_id: string }>`
        SELECT decision_id FROM factory_memory_fts
        WHERE factory_memory_fts MATCH '"deterministic"'
      `;
      assert.deepStrictEqual(ftsAfterInsert, [{ decision_id: "dec-1" }]);

      yield* sql`
        UPDATE factory_memory_decisions
        SET rationale = 'Switch to token bucket rate limiting'
        WHERE decision_id = 'dec-1'
      `;

      const ftsOldTerm = yield* sql<{ readonly decision_id: string }>`
        SELECT decision_id FROM factory_memory_fts
        WHERE factory_memory_fts MATCH '"deterministic"'
      `;
      assert.strictEqual(ftsOldTerm.length, 0);

      const ftsNewTerm = yield* sql<{ readonly decision_id: string }>`
        SELECT decision_id FROM factory_memory_fts
        WHERE factory_memory_fts MATCH '"bucket"'
      `;
      assert.deepStrictEqual(ftsNewTerm, [{ decision_id: "dec-1" }]);

      yield* sql`DELETE FROM factory_memory_decisions WHERE decision_id = 'dec-1'`;

      const ftsAfterDelete = yield* sql<{ readonly decision_id: string }>`
        SELECT decision_id FROM factory_memory_fts
        WHERE factory_memory_fts MATCH '"bucket"'
      `;
      assert.strictEqual(ftsAfterDelete.length, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("enforces CHECK constraints on protection_level, state, and purge entity_kind", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMemoryMigrations();

      const badProtection = yield* Effect.exit(sql`
        INSERT INTO factory_memory_decisions (
          decision_id, project_id, owner_id, rationale, alternatives_json, scope_keys_json,
          source_thread_id, intent_revision, protection_level, state, superseded_by,
          conflict_group_key, artifact_ids_json, decided_at_ms, indexed_at_ms
        ) VALUES (
          'dec-bad-1', 'proj-alpha', 'owner-1', 'Rationale', '[]', '[]',
          'thread-1', 1, 'org_global', 'current', NULL, NULL, '[]', 1000, 1001
        )
      `);
      assert.isTrue(Exit.isFailure(badProtection));

      const badState = yield* Effect.exit(sql`
        INSERT INTO factory_memory_decisions (
          decision_id, project_id, owner_id, rationale, alternatives_json, scope_keys_json,
          source_thread_id, intent_revision, protection_level, state, superseded_by,
          conflict_group_key, artifact_ids_json, decided_at_ms, indexed_at_ms
        ) VALUES (
          'dec-bad-2', 'proj-alpha', 'owner-1', 'Rationale', '[]', '[]',
          'thread-1', 1, 'project_standard', 'archived', NULL, NULL, '[]', 1000, 1001
        )
      `);
      assert.isTrue(Exit.isFailure(badState));

      const badPurgeKind = yield* Effect.exit(sql`
        INSERT INTO factory_memory_purge_log (
          purge_id, entity_kind, entity_id, project_id, actor_id, reason,
          purged_row_count, purged_at_ms
        ) VALUES (
          'purge-1', 'thread', 'thread-1', 'proj-alpha', 'owner-1', 'cleanup', 1, 1000
        )
      `);
      assert.isTrue(Exit.isFailure(badPurgeKind));

      const badEnabledFlag = yield* Effect.exit(sql`
        INSERT INTO factory_memory_project_settings (
          project_id, retrieval_enabled, updated_by, updated_at_ms
        ) VALUES ('proj-alpha', 2, 'owner-1', 1000)
      `);
      assert.isTrue(Exit.isFailure(badEnabledFlag));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
