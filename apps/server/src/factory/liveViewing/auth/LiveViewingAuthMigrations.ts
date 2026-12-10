import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent SQLite migration ledger (`factory_live_viewing_sql_migrations`) for
 * Optional Release · Live Viewing Wave 1 Builder 1 (`LV-1` & `LV-5`).
 * `hasPendingLiveViewingAuthMigrations` stays strictly read-only so `PRAGMA query_only = ON`
 * never attempts a write or acquires a write lock.
 */
export const LIVE_VIEWING_MIGRATIONS_TABLE = "factory_live_viewing_sql_migrations";

const migration0001LiveViewingAuthAndSettings = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // LV-5: Off-by-default per-project opt-in setting (absence of row means enabled = false).
  yield* sql`
    CREATE TABLE factory_live_viewing_project_settings (
      project_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(project_id)) > 0),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      updated_by TEXT CHECK (updated_by IS NULL OR length(trim(updated_by)) > 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  // LV-1: Per-run viewer authorization records (project- and run-scoped).
  yield* sql`
    CREATE TABLE factory_live_viewing_run_viewers (
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      viewer_id TEXT NOT NULL CHECK (length(trim(viewer_id)) > 0),
      granted_by TEXT NOT NULL CHECK (length(trim(granted_by)) > 0),
      granted_at_ms INTEGER NOT NULL CHECK (granted_at_ms >= 0),
      revoked_at_ms INTEGER CHECK (revoked_at_ms IS NULL OR revoked_at_ms >= 0),
      revoked_by TEXT CHECK (revoked_by IS NULL OR length(trim(revoked_by)) > 0),
      revoke_reason TEXT CHECK (revoke_reason IS NULL OR length(trim(revoke_reason)) > 0),
      PRIMARY KEY (project_id, run_id, viewer_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_live_viewing_run_viewers_by_project_viewer
    ON factory_live_viewing_run_viewers (project_id, viewer_id)
  `;

  // LV-1: Short-lived single-use media grants. Stores ONLY 64-hex HMAC/SHA-256 hash of
  // accessToken in `token_hash_sha256` — plaintext tokens are NEVER persisted at rest.
  yield* sql`
    CREATE TABLE factory_live_viewing_media_grants (
      grant_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(grant_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      viewer_id TEXT NOT NULL CHECK (length(trim(viewer_id)) > 0),
      network_path TEXT NOT NULL CHECK (network_path IN ('local', 'relayed')),
      token_hash_sha256 TEXT NOT NULL CHECK (
        length(token_hash_sha256) = 64
        AND token_hash_sha256 NOT GLOB '*[^0-9a-f]*'
      ),
      issued_at_ms INTEGER NOT NULL CHECK (issued_at_ms >= 0),
      expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > issued_at_ms),
      used_at_ms INTEGER CHECK (used_at_ms IS NULL OR used_at_ms >= 0),
      revoked_at_ms INTEGER CHECK (revoked_at_ms IS NULL OR revoked_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_live_viewing_media_grants_by_project_viewer
    ON factory_live_viewing_media_grants (project_id, viewer_id)
  `;

  yield* sql`
    CREATE INDEX factory_live_viewing_media_grants_by_project_run_viewer
    ON factory_live_viewing_media_grants (project_id, run_id, viewer_id)
  `;

  // LV-1 / LV-5: Immutable audit ledger of viewer revocations and project disablements.
  yield* sql`
    CREATE TABLE factory_live_viewing_revocation_log (
      event_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(event_id)) > 0),
      kind TEXT NOT NULL CHECK (kind IN ('viewer_revoked', 'project_disabled')),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      viewer_id TEXT CHECK (viewer_id IS NULL OR length(trim(viewer_id)) > 0),
      run_id TEXT CHECK (run_id IS NULL OR length(trim(run_id)) > 0),
      actor_id TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
      reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
      revoked_grant_count INTEGER NOT NULL CHECK (revoked_grant_count >= 0),
      terminated_session_count INTEGER NOT NULL CHECK (terminated_session_count >= 0),
      occurred_at_ms INTEGER NOT NULL CHECK (occurred_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_live_viewing_revocation_log_by_project_time
    ON factory_live_viewing_revocation_log (project_id, occurred_at_ms)
  `;
});

const LIVE_VIEWING_AUTH_MIGRATIONS = {
  "1_LiveViewingAuthAndSettings": migration0001LiveViewingAuthAndSettings,
};

const loader = Migrator.fromRecord(LIVE_VIEWING_AUTH_MIGRATIONS);

const LATEST_LIVE_VIEWING_AUTH_MIGRATION_ID = Math.max(
  ...Object.keys(LIVE_VIEWING_AUTH_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingLiveViewingAuthMigrations = Effect.fn(
  "LiveViewingAuthMigrations.hasPendingLiveViewingAuthMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${LIVE_VIEWING_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_live_viewing_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_LIVE_VIEWING_AUTH_MIGRATION_ID;
});

export const runLiveViewingAuthMigrations = Effect.fn(
  "LiveViewingAuthMigrations.runLiveViewingAuthMigrations",
)(function* () {
  if (!(yield* hasPendingLiveViewingAuthMigrations())) return [];
  return yield* run({ loader, table: LIVE_VIEWING_MIGRATIONS_TABLE });
});
