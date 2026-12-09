import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

// Independent migration ledger for C1-2 & C1-8 scheduler slot pools, queue, affinity, and placement history.
const MIGRATIONS_TABLE = "factory_scheduler_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Strict interactive vs headless slot partition enforced directly at the SQLite layer.
  yield* sql`
    CREATE TABLE factory_scheduler_slots (
      slot_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(slot_id)) > 0),
      worker_id TEXT NOT NULL CHECK (length(trim(worker_id)) > 0),
      pool_kind TEXT NOT NULL CHECK (pool_kind IN ('interactive', 'headless')),
      occupied_by_request_id TEXT,
      occupied_by_run_id TEXT,
      occupied_by_step_id TEXT,
      occupied_by_project_id TEXT,
      assigned_at_ms INTEGER CHECK (assigned_at_ms IS NULL OR assigned_at_ms >= 0),
      CHECK (
        (
          occupied_by_request_id IS NULL
          AND occupied_by_run_id IS NULL
          AND occupied_by_step_id IS NULL
          AND occupied_by_project_id IS NULL
          AND assigned_at_ms IS NULL
        )
        OR (
          occupied_by_request_id IS NOT NULL AND length(trim(occupied_by_request_id)) > 0
          AND occupied_by_run_id IS NOT NULL AND length(trim(occupied_by_run_id)) > 0
          AND occupied_by_step_id IS NOT NULL AND length(trim(occupied_by_step_id)) > 0
          AND occupied_by_project_id IS NOT NULL AND length(trim(occupied_by_project_id)) > 0
          AND assigned_at_ms IS NOT NULL
        )
      )
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_scheduler_slots_by_worker_pool
    ON factory_scheduler_slots (worker_id, pool_kind)
  `;

  yield* sql`
    CREATE INDEX factory_scheduler_slots_by_request
    ON factory_scheduler_slots (occupied_by_request_id)
  `;

  yield* sql`
    CREATE TABLE factory_scheduler_queue (
      request_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(request_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      required_pool TEXT NOT NULL CHECK (required_pool IN ('interactive', 'headless')),
      required_capabilities_json TEXT NOT NULL CHECK (
        json_valid(required_capabilities_json)
        AND json_type(required_capabilities_json) = 'array'
      ),
      waiting_reason TEXT NOT NULL CHECK (length(trim(waiting_reason)) > 0),
      occupied_count INTEGER NOT NULL CHECK (occupied_count >= 0),
      total_matching_slots INTEGER NOT NULL CHECK (total_matching_slots >= 0),
      enqueued_at_ms INTEGER NOT NULL CHECK (enqueued_at_ms >= 0),
      wait_id TEXT CHECK (wait_id IS NULL OR length(trim(wait_id)) > 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_scheduler_queue_by_project
    ON factory_scheduler_queue (project_id, enqueued_at_ms)
  `;

  yield* sql`
    CREATE TABLE factory_request_affinity (
      request_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(request_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      preferred_worker_id TEXT NOT NULL CHECK (length(trim(preferred_worker_id)) > 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_request_affinity_by_worker
    ON factory_request_affinity (preferred_worker_id)
  `;

  yield* sql`
    CREATE TABLE factory_placement_history (
      placement_id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      worker_id TEXT NOT NULL CHECK (length(trim(worker_id)) > 0),
      slot_id TEXT CHECK (slot_id IS NULL OR length(trim(slot_id)) > 0),
      pool_kind TEXT NOT NULL CHECK (pool_kind IN ('interactive', 'headless')),
      from_worker_id TEXT CHECK (from_worker_id IS NULL OR length(trim(from_worker_id)) > 0),
      reassignment_reason TEXT CHECK (
        reassignment_reason IS NULL
        OR reassignment_reason IN (
          'preferred_worker_draining',
          'preferred_worker_revoked',
          'preferred_worker_offline',
          'slot_occupied_timeout',
          'capability_mismatch',
          'lease_expired',
          'operator_override'
        )
      ),
      reason_text TEXT,
      recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0)
    )
  `;

  yield* sql`
    CREATE INDEX factory_placement_history_by_request
    ON factory_placement_history (request_id, recorded_at_ms, placement_id)
  `;
});

const SCHEDULER_MIGRATIONS = {
  "1_SchedulerSlots": migration0001,
};

const loader = Migrator.fromRecord(SCHEDULER_MIGRATIONS);

const LATEST_SCHEDULER_MIGRATION_ID = Math.max(
  ...Object.keys(SCHEDULER_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingSchedulerMigrations = Effect.fn(
  "SchedulerMigrations.hasPendingSchedulerMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_scheduler_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_SCHEDULER_MIGRATION_ID;
});

export const runSchedulerMigrations = Effect.fn("SchedulerMigrations.runSchedulerMigrations")(
  function* () {
    if (!(yield* hasPendingSchedulerMigrations())) return [];
    return yield* run({ loader, table: MIGRATIONS_TABLE });
  },
);
