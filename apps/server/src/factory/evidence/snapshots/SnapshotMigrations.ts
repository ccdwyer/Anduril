import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

// Independent migration ledger for B2-1 (R18, N9) ambient snapshots, usage bounds, and config.
const MIGRATIONS_TABLE = "factory_snapshot_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_snapshots (
      snapshot_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(snapshot_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      captured_at_ms INTEGER NOT NULL CHECK (captured_at_ms >= 0),
      trigger TEXT NOT NULL CHECK (trigger IN ('interaction', 'sampler_30s')),
      source_identity TEXT NOT NULL CHECK (length(trim(source_identity)) > 0),
      frame_sha256 TEXT NOT NULL CHECK (length(frame_sha256) = 64),
      bytes INTEGER NOT NULL CHECK (bytes >= 0),
      mime_type TEXT NOT NULL CHECK (length(trim(mime_type)) > 0),
      rel_path TEXT NOT NULL CHECK (length(trim(rel_path)) > 0),
      expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms >= 0)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_snapshots_by_run
    ON factory_snapshots (run_id, captured_at_ms)
  `;
  yield* sql`
    CREATE INDEX factory_snapshots_by_expiry
    ON factory_snapshots (expires_at_ms)
  `;

  yield* sql`
    CREATE TABLE factory_snapshot_run_usage (
      run_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(run_id)) > 0),
      project_id TEXT,
      frames INTEGER NOT NULL DEFAULT 0 CHECK (frames >= 0),
      bytes INTEGER NOT NULL DEFAULT 0 CHECK (bytes >= 0),
      last_frame_sha256 TEXT,
      paused_reason TEXT CHECK (
        paused_reason IS NULL
        OR paused_reason IN (
          'sensitive_surface',
          'unknown_source',
          'capture_disabled',
          'bounds_reached'
        )
      ),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE factory_snapshot_project_config (
      project_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(project_id)) > 0),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      max_frames INTEGER NOT NULL DEFAULT 200 CHECK (max_frames > 0),
      max_bytes INTEGER NOT NULL DEFAULT 52428800 CHECK (max_bytes > 0),
      retention_days INTEGER NOT NULL DEFAULT 7 CHECK (retention_days > 0),
      sampler_interval_ms INTEGER NOT NULL DEFAULT 30000 CHECK (sampler_interval_ms > 0),
      sensitive_patterns_json TEXT NOT NULL CHECK (
        json_valid(sensitive_patterns_json)
        AND json_type(sensitive_patterns_json) = 'array'
      ),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;
});

const SNAPSHOT_MIGRATIONS = {
  "1_FactorySnapshots": migration0001,
};

const loader = Migrator.fromRecord(SNAPSHOT_MIGRATIONS);

const LATEST_SNAPSHOT_MIGRATION_ID = Math.max(
  ...Object.keys(SNAPSHOT_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingFactorySnapshotMigrations = Effect.fn("hasPendingFactorySnapshotMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}
  `;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_snapshot_sql_migrations
  `;
    return (latest?.id ?? 0) < LATEST_SNAPSHOT_MIGRATION_ID;
  },
);

export const runFactorySnapshotMigrations = Effect.fn("runFactorySnapshotMigrations")(function* () {
  if (!(yield* hasPendingFactorySnapshotMigrations())) return [];
  return yield* run({ loader, table: MIGRATIONS_TABLE });
});
