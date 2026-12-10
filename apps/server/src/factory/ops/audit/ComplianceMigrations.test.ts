import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  COMPLIANCE_MIGRATIONS_TABLE,
  hasPendingComplianceMigrations,
  runComplianceMigrations,
} from "./ComplianceMigrations.ts";

describe("ComplianceMigrations", () => {
  it.effect(
    "applies all 4 compliance migrations cleanly and remains idempotent under PRAGMA query_only",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.strictEqual(COMPLIANCE_MIGRATIONS_TABLE, "factory_compliance_sql_migrations");
        assert.isTrue(yield* hasPendingComplianceMigrations());

        const applied = yield* runComplianceMigrations();
        assert.deepStrictEqual(applied, [
          [1, "AuditLog"],
          [2, "RetentionAndLegalHold"],
          [3, "BackupRestoreRecovery"],
          [4, "UpgradeJournal"],
        ]);
        assert.isFalse(yield* hasPendingComplianceMigrations());

        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name IN (
            'factory_compliance_sql_migrations',
            'factory_audit_log',
            'factory_retention_policies',
            'factory_legal_holds',
            'factory_deletion_tombstones',
            'factory_backup_manifests',
            'factory_restore_recovery_state',
            'factory_restore_reconciliation_queue',
            'factory_upgrade_journal'
          )
          ORDER BY name ASC
        `;
        assert.deepStrictEqual(
          tables.map((t) => t.name),
          [
            "factory_audit_log",
            "factory_backup_manifests",
            "factory_compliance_sql_migrations",
            "factory_deletion_tombstones",
            "factory_legal_holds",
            "factory_restore_reconciliation_queue",
            "factory_restore_recovery_state",
            "factory_retention_policies",
            "factory_upgrade_journal",
          ],
        );

        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingComplianceMigrations());
        assert.deepStrictEqual(yield* runComplianceMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("enforces append-only triggers and CHECK constraints on compliance tables", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runComplianceMigrations();

      const sha = "a".repeat(64);
      yield* sql`
        INSERT INTO factory_audit_log (
          seq, audit_id, actor_id, project_id, category, entity_id, summary,
          payload_sha256, prev_hash, record_hash, created_at_ms
        ) VALUES (
          1, 'audit:1', 'actor-1', 'proj-1', 'command', 'req-1', 'Started request',
          ${sha}, NULL, ${sha}, 1000
        )
      `;

      // Append-only triggers refuse UPDATE and DELETE
      const updateExit = yield* Effect.exit(sql`
        UPDATE factory_audit_log SET summary = 'Tampered' WHERE seq = 1
      `);
      assert.isTrue(Exit.isFailure(updateExit));

      const deleteExit = yield* Effect.exit(sql`
        DELETE FROM factory_audit_log WHERE seq = 1
      `);
      assert.isTrue(Exit.isFailure(deleteExit));

      // Invalid audit category rejected
      const badCategory = yield* Effect.exit(sql`
        INSERT INTO factory_audit_log (
          seq, audit_id, actor_id, project_id, category, entity_id, summary,
          payload_sha256, prev_hash, record_hash, created_at_ms
        ) VALUES (
          2, 'audit:2', 'actor-1', 'proj-1', 'unknown', 'req-1', 'Bad category',
          ${sha}, ${sha}, ${sha}, 1001
        )
      `);
      assert.isTrue(Exit.isFailure(badCategory));

      // Invalid upgrade journal state rejected
      const badUpgradeState = yield* Effect.exit(sql`
        INSERT INTO factory_upgrade_journal (
          upgrade_id, from_version, to_version, state, checkpoint_path,
          checkpoint_sha256, started_at_ms, updated_at_ms
        ) VALUES (
          'upg-1', '1.0.0', '1.1.0', 'abandoned', '/var/lib/factory/ckpt.sqlite',
          ${sha}, 1000, 1000
        )
      `);
      assert.isTrue(Exit.isFailure(badUpgradeState));

      // Invalid legal hold target_kind rejected
      const badHoldKind = yield* Effect.exit(sql`
        INSERT INTO factory_legal_holds (
          hold_id, project_id, target_kind, target_id, owner_id, reason, created_at_ms
        ) VALUES (
          'hold-1', 'proj-1', 'workspace', 'ws-1', 'owner-1', 'Litigation', 1000
        )
      `);
      assert.isTrue(Exit.isFailure(badHoldKind));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
