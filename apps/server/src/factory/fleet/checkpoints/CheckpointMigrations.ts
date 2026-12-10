import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

// Independent migration ledger for C1-4 secret-free cross-host checkpoints and restore audit log.
const MIGRATIONS_TABLE = "factory_checkpoint_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Every checkpoint row MUST pass the mandatory secret scan (`secret_scan_passed = 1`) and carry
  // exact 64-hex SHA-256 hashes for both dependency lockfile and content-addressed diff bundle.
  yield* sql`
    CREATE TABLE factory_checkpoints (
      checkpoint_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(checkpoint_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      step_id TEXT NOT NULL CHECK (length(trim(step_id)) > 0),
      attempt_id TEXT NOT NULL CHECK (length(trim(attempt_id)) > 0),
      source_worker_id TEXT NOT NULL CHECK (length(trim(source_worker_id)) > 0),
      source_commit TEXT NOT NULL CHECK (length(trim(source_commit)) > 0),
      dependency_lock_hash TEXT NOT NULL CHECK (length(dependency_lock_hash) = 64),
      uncommitted_diff_sha256 TEXT NOT NULL CHECK (length(uncommitted_diff_sha256) = 64),
      uncommitted_diff_bytes INTEGER NOT NULL CHECK (uncommitted_diff_bytes >= 0),
      intent_revision INTEGER NOT NULL CHECK (intent_revision >= 0),
      turn_summary TEXT NOT NULL CHECK (length(turn_summary) <= 4096),
      open_waits_json TEXT NOT NULL CHECK (
        json_valid(open_waits_json)
        AND json_type(open_waits_json) = 'array'
      ),
      secret_scan_passed INTEGER NOT NULL CHECK (secret_scan_passed = 1),
      diff_rel_path TEXT NOT NULL CHECK (length(trim(diff_rel_path)) > 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_checkpoints_by_request
    ON factory_checkpoints (request_id, created_at_ms, checkpoint_id)
  `;

  yield* sql`
    CREATE INDEX factory_checkpoints_by_request_run
    ON factory_checkpoints (request_id, run_id, created_at_ms)
  `;

  yield* sql`
    CREATE INDEX factory_checkpoints_by_project
    ON factory_checkpoints (project_id, created_at_ms)
  `;

  yield* sql`
    CREATE TABLE factory_checkpoint_restores (
      restore_id INTEGER PRIMARY KEY AUTOINCREMENT,
      checkpoint_id TEXT NOT NULL CHECK (length(trim(checkpoint_id)) > 0),
      target_worker_id TEXT NOT NULL CHECK (length(trim(target_worker_id)) > 0),
      target_workspace_path TEXT NOT NULL CHECK (length(trim(target_workspace_path)) > 0),
      lease_fence INTEGER NOT NULL CHECK (lease_fence > 0),
      verified_commit TEXT NOT NULL CHECK (length(trim(verified_commit)) > 0),
      verified_dependency_lock_hash TEXT NOT NULL CHECK (length(verified_dependency_lock_hash) = 64),
      applied_diff_bytes INTEGER NOT NULL CHECK (applied_diff_bytes >= 0),
      restored_at_ms INTEGER NOT NULL CHECK (restored_at_ms >= 0)
    )
  `;

  yield* sql`
    CREATE INDEX factory_checkpoint_restores_by_checkpoint
    ON factory_checkpoint_restores (checkpoint_id, restored_at_ms)
  `;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE factory_checkpoints
    ADD COLUMN lease_fence INTEGER CHECK (lease_fence IS NULL OR lease_fence > 0)
  `;
});

const CHECKPOINT_MIGRATIONS = {
  "1_Checkpoints": migration0001,
  "2_CheckpointLeaseFence": migration0002,
};

const loader = Migrator.fromRecord(CHECKPOINT_MIGRATIONS);

const LATEST_CHECKPOINT_MIGRATION_ID = Math.max(
  ...Object.keys(CHECKPOINT_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingCheckpointMigrations = Effect.fn(
  "CheckpointMigrations.hasPendingCheckpointMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_checkpoint_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_CHECKPOINT_MIGRATION_ID;
});

export const runCheckpointMigrations = Effect.fn("CheckpointMigrations.runCheckpointMigrations")(
  function* () {
    if (!(yield* hasPendingCheckpointMigrations())) return [];
    return yield* run({ loader, table: MIGRATIONS_TABLE });
  },
);
