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
  "2_QueueLiveness": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_scheduler_queue ADD COLUMN last_polled_at_ms INTEGER`;
    yield* sql`ALTER TABLE factory_scheduler_queue ADD COLUMN required_isolation_mode TEXT`;
    yield* sql`CREATE INDEX factory_scheduler_queue_by_pool ON factory_scheduler_queue(required_pool, enqueued_at_ms, request_id)`;
  }),
  "3_SlotLeaseIdentity": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_scheduler_slots ADD COLUMN occupied_lease_id TEXT`;
    const leases =
      yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_fleet_leases'`;
    if (leases.length === 0) return;
    // A lease that ended exactly at assignment may belong to the previous attempt.
    // Preserve ambiguous placements for reconciliation instead of reaping a fresh retry.
    yield* sql`
      UPDATE factory_scheduler_slots AS s SET occupied_lease_id = (
        SELECT lease_id FROM factory_fleet_leases l
        WHERE l.request_id = s.occupied_by_request_id AND l.step_id = s.occupied_by_step_id
          AND l.slot_id = s.slot_id AND l.run_id = s.occupied_by_run_id
          AND l.worker_id = s.worker_id AND l.project_id = s.occupied_by_project_id
          AND (l.active = 1 OR l.acquired_at_ms > s.assigned_at_ms
            OR l.released_at_ms > s.assigned_at_ms OR l.revoked_at_ms > s.assigned_at_ms)
        ORDER BY l.fence_token DESC LIMIT 1
      ) WHERE occupied_by_request_id IS NOT NULL
    `;
  }),
  "4_QueueArrivalOrder": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_scheduler_queue ADD COLUMN queue_order INTEGER NOT NULL DEFAULT 0`;
    // Older queues only recorded millisecond timestamps. Preserve their previous tie order.
    yield* sql`
      WITH ranked AS (
        SELECT request_id, ROW_NUMBER() OVER (ORDER BY enqueued_at_ms, request_id) AS position
        FROM factory_scheduler_queue
      )
      UPDATE factory_scheduler_queue SET queue_order = ranked.position
      FROM ranked WHERE factory_scheduler_queue.request_id = ranked.request_id
    `;
    yield* sql`CREATE INDEX factory_scheduler_queue_by_arrival ON factory_scheduler_queue(queue_order)`;
  }),
  "5_QueuePlatforms": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_scheduler_queue ADD COLUMN eligible_platforms_json TEXT`;
  }),
  "6_QueueStep": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_scheduler_queue ADD COLUMN run_id TEXT`;
    yield* sql`ALTER TABLE factory_scheduler_queue ADD COLUMN step_id TEXT`;
  }),
  "7_IndependentStepWaits": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_scheduler_queue RENAME TO factory_scheduler_queue_v6`;
    yield* sql`
      CREATE TABLE factory_scheduler_queue (
        request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
        project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
        required_pool TEXT NOT NULL CHECK (required_pool IN ('interactive', 'headless')),
        required_capabilities_json TEXT NOT NULL CHECK (
          json_valid(required_capabilities_json) AND json_type(required_capabilities_json) = 'array'
        ),
        waiting_reason TEXT NOT NULL CHECK (length(trim(waiting_reason)) > 0),
        occupied_count INTEGER NOT NULL CHECK (occupied_count >= 0),
        total_matching_slots INTEGER NOT NULL CHECK (total_matching_slots >= 0),
        enqueued_at_ms INTEGER NOT NULL CHECK (enqueued_at_ms >= 0),
        wait_id TEXT CHECK (wait_id IS NULL OR length(trim(wait_id)) > 0),
        last_polled_at_ms INTEGER,
        required_isolation_mode TEXT,
        queue_order INTEGER NOT NULL DEFAULT 0,
        eligible_platforms_json TEXT,
        run_id TEXT,
        step_id TEXT
      )
    `;
    yield* sql`
      INSERT INTO factory_scheduler_queue
      SELECT request_id, project_id, required_pool, required_capabilities_json,
        waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms, wait_id,
        last_polled_at_ms, required_isolation_mode, queue_order, eligible_platforms_json,
        run_id, step_id
      FROM factory_scheduler_queue_v6
    `;
    yield* sql`DROP TABLE factory_scheduler_queue_v6`;
    yield* sql`CREATE UNIQUE INDEX factory_scheduler_queue_by_step ON factory_scheduler_queue(request_id, step_id)`;
    yield* sql`CREATE INDEX factory_scheduler_queue_by_project ON factory_scheduler_queue(project_id, enqueued_at_ms)`;
    yield* sql`CREATE INDEX factory_scheduler_queue_by_pool ON factory_scheduler_queue(required_pool, enqueued_at_ms, queue_order)`;
    yield* sql`CREATE INDEX factory_scheduler_queue_by_arrival ON factory_scheduler_queue(queue_order)`;
  }),
  "8_QueueWorkerGrace": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_scheduler_queue ADD COLUMN preferred_worker_id TEXT`;
    yield* sql`ALTER TABLE factory_scheduler_queue ADD COLUMN preferred_until_ms INTEGER`;
  }),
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
