import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/** Independent SQLite migration ledger for overlap-aware admission and fair slots (roadmap M5-4). */
export const FACTORY_CONCURRENCY_MIGRATIONS_TABLE = "factory_concurrency_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // One row per request from its first gated step. queue_order fixes its place for good, so a
  // retried step never loses it; a released row stays as the record of what it waited for.
  yield* sql`
    CREATE TABLE factory_concurrency_requests (
      request_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(request_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      requester_id TEXT NOT NULL CHECK (length(trim(requester_id)) > 0),
      title TEXT NOT NULL CHECK (length(trim(title)) > 0),
      declared_paths_json TEXT CHECK (
        declared_paths_json IS NULL
        OR (json_valid(declared_paths_json) AND json_type(declared_paths_json) = 'array')
      ),
      queue_order INTEGER NOT NULL UNIQUE CHECK (queue_order >= 1),
      state TEXT NOT NULL CHECK (state IN ('waiting', 'admitted', 'released')),
      wait_id TEXT,
      waiting_reason TEXT,
      waiting_for_json TEXT CHECK (waiting_for_json IS NULL OR json_valid(waiting_for_json)),
      enqueued_at_ms INTEGER NOT NULL CHECK (enqueued_at_ms >= 0),
      admitted_at_ms INTEGER CHECK (admitted_at_ms IS NULL OR admitted_at_ms >= 0),
      released_at_ms INTEGER CHECK (released_at_ms IS NULL OR released_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      CHECK (state != 'waiting' OR waiting_reason IS NOT NULL),
      CHECK (state = 'waiting' OR (waiting_reason IS NULL AND wait_id IS NULL)),
      CHECK (state != 'admitted' OR admitted_at_ms IS NOT NULL),
      CHECK (state != 'released' OR released_at_ms IS NOT NULL)
    )
  `;
  yield* sql`
    CREATE INDEX factory_concurrency_requests_open
    ON factory_concurrency_requests (project_id, queue_order)
    WHERE state != 'released'
  `;
  // A step that asked for a local slot and has not yet started. Admitted-but-unleased claimants
  // stay here, which reserves their slot until their lease appears or they stop asking.
  yield* sql`
    CREATE TABLE factory_concurrency_slot_waiters (
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      step_id TEXT NOT NULL CHECK (length(trim(step_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      requester_id TEXT NOT NULL CHECK (length(trim(requester_id)) > 0),
      pool_kind TEXT NOT NULL CHECK (pool_kind IN ('interactive', 'headless')),
      queue_order INTEGER NOT NULL UNIQUE CHECK (queue_order >= 1),
      wait_id TEXT,
      waiting_reason TEXT,
      enqueued_at_ms INTEGER NOT NULL CHECK (enqueued_at_ms >= 0),
      last_polled_at_ms INTEGER NOT NULL CHECK (last_polled_at_ms >= 0),
      PRIMARY KEY (request_id, step_id)
    )
  `;
  yield* sql`
    CREATE INDEX factory_concurrency_slot_waiters_by_pool
    ON factory_concurrency_slot_waiters (pool_kind, queue_order)
  `;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Every archive thread cleanup made, so it can be listed and undone. Rows are never deleted.
  yield* sql`
    CREATE TABLE factory_thread_cleanup_log (
      log_id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL CHECK (length(trim(thread_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      archived_at_ms INTEGER NOT NULL CHECK (archived_at_ms >= 0),
      undone_at_ms INTEGER CHECK (undone_at_ms IS NULL OR undone_at_ms >= archived_at_ms)
    )
  `;
  yield* sql`
    CREATE INDEX factory_thread_cleanup_log_by_thread
    ON factory_thread_cleanup_log (thread_id, log_id)
  `;
  yield* sql`
    CREATE TRIGGER factory_thread_cleanup_log_no_delete BEFORE DELETE ON factory_thread_cleanup_log
    BEGIN SELECT RAISE(ABORT, 'thread cleanup log rows are kept'); END
  `;
});

const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Which run and step opened a wait, so it can be closed when its request ends, and what the
  // owner was told, so a reworded reason does not restart the wait's clock.
  yield* sql`ALTER TABLE factory_concurrency_requests ADD COLUMN wait_run_id TEXT`;
  yield* sql`ALTER TABLE factory_concurrency_requests ADD COLUMN wait_step_id TEXT`;
  yield* sql`ALTER TABLE factory_concurrency_requests ADD COLUMN wait_unblocker TEXT`;
  yield* sql`ALTER TABLE factory_concurrency_slot_waiters ADD COLUMN wait_run_id TEXT`;
  yield* sql`ALTER TABLE factory_concurrency_slot_waiters ADD COLUMN wait_unblocker TEXT`;
  // Set when a claimant is given a slot; it holds that slot until it leases or the bound passes.
  yield* sql`
    ALTER TABLE factory_concurrency_slot_waiters ADD COLUMN admitted_at_ms INTEGER
    CHECK (admitted_at_ms IS NULL OR admitted_at_ms >= 0)
  `;
});

const migration0004 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The run a request's place belongs to: a restart gets a new run and arrives again.
  yield* sql`ALTER TABLE factory_concurrency_requests ADD COLUMN run_id TEXT`;
});

const migration0005 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // When the current overlap wait opened, so its holder can show who has waited on it and how long.
  yield* sql`
    ALTER TABLE factory_concurrency_requests ADD COLUMN wait_opened_at_ms INTEGER
    CHECK (wait_opened_at_ms IS NULL OR wait_opened_at_ms >= 0)
  `;
});

const CONCURRENCY_MIGRATIONS = {
  "1_ConcurrencyAdmission": migration0001,
  "2_ThreadCleanupLog": migration0002,
  "3_AdmissionBookkeeping": migration0003,
  "4_AdmissionRun": migration0004,
  "5_AdmissionWaitOpenedAt": migration0005,
};

const loader = Migrator.fromRecord(CONCURRENCY_MIGRATIONS);

const LATEST_CONCURRENCY_MIGRATION_ID = Math.max(
  ...Object.keys(CONCURRENCY_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingFactoryConcurrencyMigrations = Effect.fn(
  "hasPendingFactoryConcurrencyMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FACTORY_CONCURRENCY_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_concurrency_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_CONCURRENCY_MIGRATION_ID;
});

export const runFactoryConcurrencyMigrations = Effect.fn("runFactoryConcurrencyMigrations")(
  function* () {
    if (!(yield* hasPendingFactoryConcurrencyMigrations())) return [];
    return yield* run({ loader, table: FACTORY_CONCURRENCY_MIGRATIONS_TABLE });
  },
);
