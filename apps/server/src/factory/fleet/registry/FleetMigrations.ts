import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent SQLite migration ledger for C1-1 (worker registry, credentials, revocations)
 * and C1-3 (atomic fenced leases & monotonic fence counters).
 * `hasPendingFleetMigrations` stays strictly read-only so `PRAGMA query_only = ON` never locks.
 */
const MIGRATIONS_TABLE = "factory_fleet_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_fleet_workers (
      worker_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(worker_id)) > 0),
      host_name TEXT NOT NULL CHECK (length(trim(host_name)) > 0),
      os TEXT NOT NULL CHECK (os IN ('macos', 'linux')),
      labels_json TEXT NOT NULL CHECK (
        json_valid(labels_json)
        AND json_type(labels_json) = 'object'
      ),
      allowed_project_ids_json TEXT CHECK (
        allowed_project_ids_json IS NULL
        OR (
          json_valid(allowed_project_ids_json)
          AND json_type(allowed_project_ids_json) = 'array'
        )
      ),
      capabilities_json TEXT NOT NULL CHECK (
        json_valid(capabilities_json)
        AND json_type(capabilities_json) = 'array'
      ),
      interactive_slots_total INTEGER NOT NULL CHECK (interactive_slots_total >= 0),
      headless_slots_total INTEGER NOT NULL CHECK (headless_slots_total >= 0),
      status TEXT NOT NULL CHECK (status IN ('active', 'draining', 'revoked', 'offline')),
      isolation_mode TEXT NOT NULL CHECK (
        isolation_mode IN ('os_user_and_exclusive_slot', 'one_worker_per_project')
      ),
      enrolled_at_ms INTEGER NOT NULL CHECK (enrolled_at_ms >= 0),
      last_check_in_at_ms INTEGER,
      clock_offset_ms REAL,
      clock_uncertainty_ms REAL,
      drain_reason TEXT,
      health_note TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_fleet_workers_by_status_os
    ON factory_fleet_workers (status, os)
  `;

  yield* sql`
    CREATE TABLE factory_fleet_worker_credentials (
      credential_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(credential_id)) > 0),
      worker_id TEXT NOT NULL CHECK (length(trim(worker_id)) > 0),
      kind TEXT NOT NULL CHECK (kind IN ('enrollment', 'short_lived')),
      project_id TEXT,
      token_sha256 TEXT NOT NULL CHECK (length(token_sha256) = 64),
      issued_at_ms INTEGER NOT NULL CHECK (issued_at_ms >= 0),
      expires_at_ms INTEGER,
      revoked_at_ms INTEGER
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_fleet_worker_credentials_by_worker
    ON factory_fleet_worker_credentials (worker_id, kind)
  `;
  yield* sql`
    CREATE UNIQUE INDEX factory_fleet_worker_credentials_by_hash
    ON factory_fleet_worker_credentials (token_sha256)
  `;

  // Explicit revocation audit ledger storing the honest revocation guarantee plus wipe timestamps.
  yield* sql`
    CREATE TABLE factory_fleet_revocations (
      worker_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(worker_id)) > 0),
      reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
      audit_note TEXT NOT NULL CHECK (length(trim(audit_note)) > 0),
      revoked_at_ms INTEGER NOT NULL CHECK (revoked_at_ms >= 0),
      wipe_requested_at_ms INTEGER NOT NULL CHECK (wipe_requested_at_ms >= 0),
      wipe_confirmed_at_ms INTEGER,
      wipe_verified_clean INTEGER CHECK (
        wipe_verified_clean IS NULL OR wipe_verified_clean IN (0, 1)
      ),
      wipe_note TEXT
    ) WITHOUT ROWID
  `;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_fleet_leases (
      lease_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(lease_id)) > 0),
      worker_id TEXT NOT NULL CHECK (length(trim(worker_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      step_id TEXT NOT NULL CHECK (length(trim(step_id)) > 0),
      attempt_id TEXT NOT NULL CHECK (length(trim(attempt_id)) > 0),
      slot_id TEXT NOT NULL CHECK (length(trim(slot_id)) > 0),
      pool_kind TEXT NOT NULL CHECK (pool_kind IN ('interactive', 'headless')),
      fence_token INTEGER NOT NULL CHECK (fence_token >= 1),
      emitter_id TEXT NOT NULL CHECK (length(trim(emitter_id)) > 0),
      emitter_epoch INTEGER NOT NULL CHECK (emitter_epoch >= 0),
      acquired_at_ms INTEGER NOT NULL CHECK (acquired_at_ms >= 0),
      expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > acquired_at_ms),
      revoked_at_ms INTEGER,
      released_at_ms INTEGER,
      active INTEGER NOT NULL CHECK (active IN (0, 1))
    )
  `;
  // Partial unique index guarantees at most 1 active lease per step even under concurrent racers.
  yield* sql`
    CREATE UNIQUE INDEX factory_fleet_leases_active_step_unique
    ON factory_fleet_leases (step_id)
    WHERE active = 1
  `;
  yield* sql`
    CREATE INDEX factory_fleet_leases_by_worker_active
    ON factory_fleet_leases (worker_id, active)
  `;
  yield* sql`
    CREATE INDEX factory_fleet_leases_by_project_active
    ON factory_fleet_leases (project_id, active)
  `;
  yield* sql`
    CREATE INDEX factory_fleet_leases_by_request_active
    ON factory_fleet_leases (request_id, active)
  `;
  yield* sql`
    CREATE UNIQUE INDEX factory_fleet_leases_step_fence_unique
    ON factory_fleet_leases (step_id, fence_token)
  `;

  // Monotonic fence counter per step_id so fences never regress across expiry/release/revocation.
  yield* sql`
    CREATE TABLE factory_fleet_lease_fences (
      step_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(step_id)) > 0),
      last_fence_token INTEGER NOT NULL CHECK (last_fence_token >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;
});

const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_fleet_workers_v3 (
      worker_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(worker_id)) > 0),
      host_name TEXT NOT NULL CHECK (length(trim(host_name)) > 0),
      os TEXT NOT NULL CHECK (os IN ('macos', 'linux', 'windows')),
      labels_json TEXT NOT NULL CHECK (
        json_valid(labels_json)
        AND json_type(labels_json) = 'object'
      ),
      allowed_project_ids_json TEXT CHECK (
        allowed_project_ids_json IS NULL
        OR (
          json_valid(allowed_project_ids_json)
          AND json_type(allowed_project_ids_json) = 'array'
        )
      ),
      capabilities_json TEXT NOT NULL CHECK (
        json_valid(capabilities_json)
        AND json_type(capabilities_json) = 'array'
      ),
      interactive_slots_total INTEGER NOT NULL CHECK (interactive_slots_total >= 0),
      headless_slots_total INTEGER NOT NULL CHECK (headless_slots_total >= 0),
      status TEXT NOT NULL CHECK (status IN ('active', 'draining', 'revoked', 'offline')),
      isolation_mode TEXT NOT NULL CHECK (
        isolation_mode IN ('os_user_and_exclusive_slot', 'one_worker_per_project')
      ),
      enrolled_at_ms INTEGER NOT NULL CHECK (enrolled_at_ms >= 0),
      last_check_in_at_ms INTEGER,
      clock_offset_ms REAL,
      clock_uncertainty_ms REAL,
      drain_reason TEXT,
      health_note TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO factory_fleet_workers_v3 (
      worker_id, host_name, os, labels_json, allowed_project_ids_json,
      capabilities_json, interactive_slots_total, headless_slots_total,
      status, isolation_mode, enrolled_at_ms, last_check_in_at_ms,
      clock_offset_ms, clock_uncertainty_ms, drain_reason, health_note
    )
    SELECT
      worker_id, host_name, os, labels_json, allowed_project_ids_json,
      capabilities_json, interactive_slots_total, headless_slots_total,
      status, isolation_mode, enrolled_at_ms, last_check_in_at_ms,
      clock_offset_ms, clock_uncertainty_ms, drain_reason, health_note
    FROM factory_fleet_workers
  `;
  yield* sql`DROP TABLE factory_fleet_workers`;
  yield* sql`ALTER TABLE factory_fleet_workers_v3 RENAME TO factory_fleet_workers`;
  yield* sql`
    CREATE INDEX factory_fleet_workers_by_status_os
    ON factory_fleet_workers (status, os)
  `;
});

const migration0004 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX IF EXISTS factory_fleet_leases_active_step_unique`;
  yield* sql`DROP INDEX IF EXISTS factory_fleet_leases_step_fence_unique`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS factory_fleet_request_step_fences (
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      step_id TEXT NOT NULL CHECK (length(trim(step_id)) > 0),
      current_fence INTEGER NOT NULL CHECK (current_fence >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (request_id, step_id)
    ) WITHOUT ROWID
  `;
  const leasesTable = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_fleet_leases'
  `;
  if (leasesTable.length > 0) {
    yield* sql`
      CREATE UNIQUE INDEX IF NOT EXISTS factory_fleet_leases_active_request_step_unique
      ON factory_fleet_leases (request_id, step_id)
      WHERE active = 1
    `;
    yield* sql`
      CREATE UNIQUE INDEX IF NOT EXISTS factory_fleet_leases_request_step_fence_unique
      ON factory_fleet_leases (request_id, step_id, fence_token)
    `;
    yield* sql`
      INSERT OR IGNORE INTO factory_fleet_request_step_fences (
        request_id, step_id, current_fence, updated_at_ms
      )
      SELECT
        request_id,
        step_id,
        MAX(fence_token),
        MAX(acquired_at_ms)
      FROM factory_fleet_leases
      GROUP BY request_id, step_id
    `;
  }
});

const migration0005 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE factory_fleet_wipe_credentials (
    worker_id TEXT PRIMARY KEY NOT NULL,
    credential_id TEXT NOT NULL
  ) WITHOUT ROWID`;
  const tables = yield* sql`SELECT name FROM sqlite_master WHERE type = 'table'
    AND name IN ('factory_fleet_revocations', 'factory_fleet_worker_credentials')`;
  if (tables.length !== 2) return;
  // Rotation and retirement can share a millisecond. Never guess between legacy credentials.
  yield* sql`INSERT INTO factory_fleet_wipe_credentials (worker_id, credential_id)
    SELECT c.worker_id, MIN(c.credential_id)
    FROM factory_fleet_worker_credentials c JOIN factory_fleet_revocations r
      ON r.worker_id = c.worker_id AND r.revoked_at_ms = c.revoked_at_ms
    WHERE c.kind = 'enrollment' GROUP BY c.worker_id HAVING COUNT(*) = 1`;
});

// Routes created in the app. Env routes still apply and win for the same project and check.
const migration0006 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE factory_remote_check_routes (
    project_id TEXT NOT NULL,
    action_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    content_sha256 TEXT NOT NULL,
    capability TEXT NOT NULL,
    sync_from_coordinator INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (project_id, action_id)
  ) WITHOUT ROWID`;
});

const FLEET_MIGRATIONS = {
  "1_FleetWorkers": migration0001,
  "2_FleetLeases": migration0002,
  "3_WindowsWorkerOs": migration0003,
  "4_RequestScopedLeases": migration0004,
  "5_WipeCredentials": migration0005,
  "6_RemoteCheckRoutes": migration0006,
};

const loader = Migrator.fromRecord(FLEET_MIGRATIONS);

const LATEST_FLEET_MIGRATION_ID = Math.max(
  ...Object.keys(FLEET_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingFleetMigrations = Effect.fn("FleetMigrations.hasPendingFleetMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}
    `;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
      SELECT MAX(migration_id) AS id FROM factory_fleet_sql_migrations
    `;
    return (latest?.id ?? 0) < LATEST_FLEET_MIGRATION_ID;
  },
);

export const runFleetMigrations = Effect.fn("FleetMigrations.runFleetMigrations")(function* () {
  if (!(yield* hasPendingFleetMigrations())) return [];
  return yield* run({ loader, table: MIGRATIONS_TABLE });
});
