import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent Milestone E Builder 2 SQLite migration ledger (`factory_compliance_sql_migrations`):
 * `1_AuditLog`, `2_RetentionAndLegalHold`, `3_BackupRestoreRecovery`, `4_UpgradeJournal`.
 */
export const COMPLIANCE_MIGRATIONS_TABLE = "factory_compliance_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_audit_log (
      seq INTEGER PRIMARY KEY NOT NULL CHECK (seq >= 1),
      audit_id TEXT NOT NULL UNIQUE CHECK (length(trim(audit_id)) > 0),
      actor_id TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
      project_id TEXT CHECK (project_id IS NULL OR length(trim(project_id)) > 0),
      category TEXT NOT NULL CHECK (
        category IN (
          'command',
          'approval',
          'effect',
          'role',
          'credential',
          'authoring',
          'retention',
          'restore'
        )
      ),
      entity_id TEXT NOT NULL CHECK (length(trim(entity_id)) > 0),
      summary TEXT NOT NULL CHECK (length(trim(summary)) > 0),
      payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
      prev_hash TEXT CHECK (prev_hash IS NULL OR length(prev_hash) = 64),
      record_hash TEXT NOT NULL CHECK (length(record_hash) = 64),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_audit_log_by_project
    ON factory_audit_log (project_id, seq)
  `;

  yield* sql`
    CREATE INDEX factory_audit_log_by_actor
    ON factory_audit_log (actor_id, seq)
  `;

  yield* sql`
    CREATE INDEX factory_audit_log_by_category
    ON factory_audit_log (category, created_at_ms)
  `;

  yield* sql`
    CREATE TRIGGER factory_audit_log_no_update
    BEFORE UPDATE ON factory_audit_log
    BEGIN
      SELECT RAISE(ABORT, 'factory_audit_log is append-only');
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_audit_log_no_delete
    BEFORE DELETE ON factory_audit_log
    BEGIN
      SELECT RAISE(ABORT, 'factory_audit_log is append-only');
    END
  `;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_retention_policies (
      project_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(project_id)) > 0),
      ambient_snapshot_retention_days INTEGER NOT NULL CHECK (ambient_snapshot_retention_days >= 1),
      artifact_retention_days INTEGER NOT NULL CHECK (artifact_retention_days >= 1),
      audit_retention_days INTEGER NOT NULL CHECK (audit_retention_days >= 1),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE factory_legal_holds (
      hold_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(hold_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      target_kind TEXT NOT NULL CHECK (target_kind IN ('request', 'artifact', 'decision')),
      target_id TEXT NOT NULL CHECK (length(trim(target_id)) > 0),
      owner_id TEXT NOT NULL CHECK (length(trim(owner_id)) > 0),
      reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      released_at_ms INTEGER CHECK (released_at_ms IS NULL OR released_at_ms >= 0),
      released_by TEXT CHECK (released_by IS NULL OR length(trim(released_by)) > 0),
      release_reason TEXT CHECK (release_reason IS NULL OR length(trim(release_reason)) > 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_legal_holds_by_target
    ON factory_legal_holds (project_id, target_kind, target_id, released_at_ms)
  `;

  yield* sql`
    CREATE TABLE factory_deletion_tombstones (
      tombstone_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(tombstone_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      target_kind TEXT NOT NULL CHECK (target_kind IN ('artifact', 'snapshot', 'decision')),
      target_id TEXT NOT NULL CHECK (length(trim(target_id)) > 0),
      content_sha256 TEXT CHECK (content_sha256 IS NULL OR length(content_sha256) = 64),
      actor_id TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
      reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
      purged_derived_count INTEGER NOT NULL DEFAULT 0 CHECK (purged_derived_count >= 0),
      deleted_at_ms INTEGER NOT NULL CHECK (deleted_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_deletion_tombstones_by_target
    ON factory_deletion_tombstones (project_id, target_kind, target_id)
  `;
});

const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_backup_manifests (
      backup_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(backup_id)) > 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      db_sha256 TEXT NOT NULL CHECK (length(db_sha256) = 64),
      manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64),
      blob_count INTEGER NOT NULL CHECK (blob_count >= 0),
      bundle_path TEXT CHECK (bundle_path IS NULL OR length(trim(bundle_path)) > 0),
      manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json))
    ) WITHOUT ROWID
  `;

  // Restore stamps the read-only lock before installation, even for pre-compliance backups.
  yield* sql`
    CREATE TABLE IF NOT EXISTS factory_restore_recovery_state (
      singleton_id INTEGER PRIMARY KEY NOT NULL CHECK (singleton_id = 1),
      mode TEXT NOT NULL CHECK (mode IN ('normal', 'read_only_recovery')),
      restored_from_backup_id TEXT CHECK (
        restored_from_backup_id IS NULL OR length(trim(restored_from_backup_id)) > 0
      ),
      missing_blob_count INTEGER NOT NULL DEFAULT 0 CHECK (missing_blob_count >= 0),
      entered_at_ms INTEGER CHECK (entered_at_ms IS NULL OR entered_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS factory_restore_reconciliation_queue (
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      effect_key TEXT NOT NULL CHECK (length(trim(effect_key)) > 0),
      backup_id TEXT NOT NULL CHECK (length(trim(backup_id)) > 0),
      readback_capable INTEGER NOT NULL DEFAULT 0 CHECK (readback_capable IN (0, 1)),
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'reconciled_readback', 'reconciled_manual')
      ),
      reconciled_by TEXT CHECK (reconciled_by IS NULL OR length(trim(reconciled_by)) > 0),
      reconciliation_note TEXT CHECK (
        reconciliation_note IS NULL OR length(trim(reconciliation_note)) > 0
      ),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      reconciled_at_ms INTEGER CHECK (reconciled_at_ms IS NULL OR reconciled_at_ms >= 0),
      PRIMARY KEY (request_id, effect_key)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS factory_restore_reconciliation_queue_by_status
    ON factory_restore_reconciliation_queue (status, request_id)
  `;
});

const migration0004 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_upgrade_journal (
      upgrade_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(upgrade_id)) > 0),
      from_version TEXT NOT NULL CHECK (length(trim(from_version)) > 0),
      to_version TEXT NOT NULL CHECK (length(trim(to_version)) > 0),
      state TEXT NOT NULL CHECK (state IN ('started', 'migrating', 'committed', 'rolled_back')),
      checkpoint_path TEXT NOT NULL CHECK (length(trim(checkpoint_path)) > 0),
      checkpoint_sha256 TEXT NOT NULL CHECK (length(checkpoint_sha256) = 64),
      migration_step TEXT CHECK (migration_step IS NULL OR length(trim(migration_step)) > 0),
      error_message TEXT,
      started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      completed_at_ms INTEGER CHECK (completed_at_ms IS NULL OR completed_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_upgrade_journal_by_state
    ON factory_upgrade_journal (state, started_at_ms)
  `;
});

const COMPLIANCE_MIGRATIONS = {
  "1_AuditLog": migration0001,
  "2_RetentionAndLegalHold": migration0002,
  "3_BackupRestoreRecovery": migration0003,
  "4_UpgradeJournal": migration0004,
};

const loader = Migrator.fromRecord(COMPLIANCE_MIGRATIONS);

const LATEST_COMPLIANCE_MIGRATION_ID = Math.max(
  ...Object.keys(COMPLIANCE_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

/**
 * Read-only check for pending `factory_compliance_sql_migrations`.
 * Safe to invoke under `PRAGMA query_only = ON` without taking a write lock.
 */
export const hasPendingComplianceMigrations = Effect.fn(
  "ComplianceMigrations.hasPendingComplianceMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${COMPLIANCE_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_compliance_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_COMPLIANCE_MIGRATION_ID;
});

/** Runs pending Milestone E Builder 2 compliance migrations into `factory_compliance_sql_migrations`. */
export const runComplianceMigrations = Effect.fn("ComplianceMigrations.runComplianceMigrations")(
  function* () {
    if (!(yield* hasPendingComplianceMigrations())) return [];
    return yield* run({ loader, table: COMPLIANCE_MIGRATIONS_TABLE });
  },
);
