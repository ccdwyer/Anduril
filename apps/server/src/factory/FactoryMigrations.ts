import { distributedEventsMigration } from "./distributed/EventsMigration.ts";
import { pausedChecksMigration } from "./distributed/PausedChecks.ts";
import { reviewMigration } from "./distributed/ReviewMigration.ts";
import { distributedMigration } from "./distributed/Migration.ts";
import { checkNotRunMigration, distributedReasonMigration } from "./distributed/ReasonMigration.ts";
import { collaborationMigration } from "./collaboration/Migration.ts";
import { errorWatchMigration } from "./errorwatch/ErrorWatchMigration.ts";
import { setupGrantsMigration } from "./setup/SetupGrants.ts";
import { teamMigration } from "./features/TeamStore.ts";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Factory tables keep their own migration ledger. Upstream's migrator runs only ids above the
 * highest one recorded, so a factory row in its list would block every later upstream migration
 * (A-4 implementation map, storage row). Schema changes stay additive (plan B1 rollback).
 */
const FACTORY_MIGRATIONS_TABLE = "factory_sql_migrations";

const Migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The request owns the intent revision and the gapless per-request `seq` counter.
  yield* sql`
    CREATE TABLE factory_requests (
      request_id TEXT PRIMARY KEY NOT NULL,
      intent_revision INTEGER NOT NULL DEFAULT 0,
      last_seq INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE factory_emitters (
      emitter_id TEXT PRIMARY KEY NOT NULL,
      epoch INTEGER NOT NULL,
      next_source_seq INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE factory_attempts (
      attempt_id TEXT PRIMARY KEY NOT NULL,
      request_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      parent_step_id TEXT,
      lease_fence INTEGER NOT NULL,
      emitter_id TEXT,
      turn_epoch INTEGER,
      turn_open INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      label TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX factory_attempts_by_request ON factory_attempts (request_id, active)`;
  // The turn epoch each upstream provider turn was given.
  yield* sql`
    CREATE TABLE factory_turns (
      attempt_id TEXT NOT NULL,
      native_turn_ref TEXT NOT NULL,
      turn_epoch INTEGER NOT NULL,
      PRIMARY KEY (attempt_id, native_turn_ref)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE factory_events (
      request_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_id TEXT NOT NULL UNIQUE,
      emitter_id TEXT NOT NULL,
      emitter_epoch INTEGER NOT NULL,
      source_seq INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      PRIMARY KEY (request_id, seq),
      UNIQUE (emitter_id, emitter_epoch, source_seq)
    ) WITHOUT ROWID
  `;
  // The durable client projection and its high-water mark, for cursors past the replay window.
  yield* sql`
    CREATE TABLE factory_projections (
      request_id TEXT PRIMARY KEY NOT NULL,
      projection_json TEXT NOT NULL
    ) WITHOUT ROWID
  `;
});

const Migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-2: the request and logical step an upstream thread belongs to, and its runner emitter.
  yield* sql`
    CREATE TABLE factory_threads (
      thread_id TEXT PRIMARY KEY NOT NULL,
      request_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      parent_step_id TEXT,
      label TEXT NOT NULL,
      emitter_id TEXT
    ) WITHOUT ROWID
  `;
  // The last status mapped for each upstream item, so only status transitions become events.
  yield* sql`
    CREATE TABLE factory_item_state (
      item_key TEXT PRIMARY KEY NOT NULL,
      status TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  // How far the ingestor has followed upstream's global event sequence.
  yield* sql`
    CREATE TABLE factory_ingest_cursor (
      name TEXT PRIMARY KEY NOT NULL,
      upstream_sequence INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
});

const Migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-3: the provider session behind a thread's runner emitter, for liveness check-ins.
  yield* sql`ALTER TABLE factory_threads ADD COLUMN provider_session_id TEXT`;
});

const Migration0004 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-15: the intent revision each attempt started under. Earlier attempts stay NULL (unknown).
  yield* sql`ALTER TABLE factory_attempts ADD COLUMN intent_revision INTEGER`;
});

const Migration0005 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // B1-18: threads refused a new request while draining; they stay outside the factory.
  yield* sql`
    CREATE TABLE factory_stock_threads (
      thread_id TEXT PRIMARY KEY NOT NULL,
      refused_at INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
});

const Migration0006 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fable 15:55: each request's random secret for command keys. It never leaves this table.
  yield* sql`
    CREATE TABLE factory_request_secrets (
      request_id TEXT PRIMARY KEY NOT NULL,
      secret TEXT NOT NULL
    ) WITHOUT ROWID
  `;
});

const Migration0007 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Q7 (Fable, 2026-12-06 02:39 UTC): one immutable role per factory thread, written by the
  // server in the transaction that creates the thread. The triggers refuse any change.
  yield* sql`
    CREATE TABLE factory_thread_roles (
      thread_id TEXT PRIMARY KEY NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('builder', 'pm')),
      request_key TEXT NOT NULL,
      root_thread_id TEXT NOT NULL,
      creation_path TEXT NOT NULL,
      written_by TEXT NOT NULL,
      written_at INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX factory_thread_roles_request ON factory_thread_roles (request_key)`;
  yield* sql`
    CREATE TRIGGER factory_thread_roles_no_update BEFORE UPDATE ON factory_thread_roles
    BEGIN SELECT RAISE(ABORT, 'factory thread roles are immutable'); END
  `;
  yield* sql`
    CREATE TRIGGER factory_thread_roles_no_delete BEFORE DELETE ON factory_thread_roles
    BEGIN SELECT RAISE(ABORT, 'factory thread roles are immutable'); END
  `;
  // A repeated insert keeps the first row, also under INSERT OR REPLACE.
  yield* sql`
    CREATE TRIGGER factory_thread_roles_keep_first BEFORE INSERT ON factory_thread_roles
    WHEN EXISTS (SELECT 1 FROM factory_thread_roles WHERE thread_id = NEW.thread_id)
    BEGIN SELECT RAISE(IGNORE); END
  `;
});

// B1-16 and Q7: who spawned a top-level thread through MCP, and how each factory session started.
const Migration0008 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Written before the MCP launch commits the thread, so the role write sees the spawner.
  yield* sql`
    CREATE TABLE factory_thread_spawners (
      thread_id TEXT PRIMARY KEY NOT NULL,
      spawner_thread_id TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TRIGGER factory_thread_spawners_keep_first BEFORE INSERT ON factory_thread_spawners
    WHEN EXISTS (SELECT 1 FROM factory_thread_spawners WHERE thread_id = NEW.thread_id)
    BEGIN SELECT RAISE(IGNORE); END
  `;
  yield* sql`
    CREATE TRIGGER factory_thread_spawners_no_update BEFORE UPDATE ON factory_thread_spawners
    BEGIN SELECT RAISE(ABORT, 'factory thread spawners are immutable'); END
  `;
  yield* sql`
    CREATE TRIGGER factory_thread_spawners_no_delete BEFORE DELETE ON factory_thread_spawners
    BEGIN SELECT RAISE(ABORT, 'factory thread spawners are immutable'); END
  `;
  // Q7 rule 8: one row per factory session start, with the role and the isolation it used.
  yield* sql`
    CREATE TABLE factory_session_launches (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_session_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('builder', 'pm')),
      isolation TEXT NOT NULL,
      run_as_user TEXT,
      driver TEXT NOT NULL,
      launched_at INTEGER NOT NULL
    )
  `;
});

const migrations = {
  "1_FactoryCoordinator": Migration0001,
  "2_FactoryIngestor": Migration0002,
  "3_FactoryMonitor": Migration0003,
  "4_FactoryAttemptRevision": Migration0004,
  "5_FactoryStockThreads": Migration0005,
  "6_FactoryRequestSecrets": Migration0006,
  "7_FactoryThreadRoles": Migration0007,
  "8_FactoryBuilderLaunches": Migration0008,
  "9_RequestCollaboration": collaborationMigration,
  "10_DistributedChecks": distributedMigration,
  "11_DistributedReviews": reviewMigration,
  "12_DistributedEvents": distributedEventsMigration,
  "13_QueueAuthority": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_queue_authority(
      id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL, external INTEGER NOT NULL CHECK(external IN (0,1,2))
    )`;
    yield* sql`INSERT INTO factory_queue_authority VALUES(1,lower(hex(randomblob(24))),0)`;
  }),
  "14_PersonalInboxDeferral": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_collab_private ADD COLUMN deferred_until_ms INTEGER`;
    yield* sql`ALTER TABLE factory_collab_private ADD COLUMN defer_revision INTEGER NOT NULL DEFAULT 0`;
  }),
  "15_RequestIngestQuarantine": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_ingest_quarantine (
      failed_sequence INTEGER PRIMARY KEY, project_id TEXT NOT NULL, request_id TEXT NOT NULL,
      since_ms INTEGER NOT NULL, released_at_ms INTEGER, released_by TEXT
    )`;
    yield* sql`CREATE UNIQUE INDEX factory_ingest_held ON factory_ingest_quarantine(request_id)
      WHERE released_at_ms IS NULL`;
    yield* sql`CREATE TABLE factory_ingest_backlog (
      upstream_sequence INTEGER PRIMARY KEY, request_id TEXT NOT NULL, thread_id TEXT NOT NULL,
      ops TEXT NOT NULL
    )`;
    yield* sql`CREATE INDEX factory_ingest_pending ON factory_ingest_backlog(request_id,upstream_sequence)`;
    yield* sql`CREATE INDEX factory_ingest_threads ON factory_ingest_backlog(thread_id)`;
  }),
  "16_QuarantineReceiptCount": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_ingest_quarantine ADD COLUMN queued_count INTEGER NOT NULL DEFAULT 0`;
    yield* sql`UPDATE factory_ingest_quarantine SET queued_count=(
      SELECT COUNT(*) FROM factory_ingest_backlog b WHERE b.request_id=factory_ingest_quarantine.request_id
    ) WHERE released_at_ms IS NULL`;
    yield* sql`CREATE TRIGGER factory_ingest_count AFTER INSERT ON factory_ingest_backlog
      BEGIN
        UPDATE factory_ingest_quarantine SET queued_count=queued_count+1
        WHERE request_id=NEW.request_id AND released_at_ms IS NULL;
      END`;
  }),
  "17_SettledReminders": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_collab_shared ADD COLUMN settled_through INTEGER`;
  }),
  "18_DistributedIndeterminateReason": distributedReasonMigration,
  "19_ErrorWatch": errorWatchMigration,
  // Every hold before this one came from a history that would not decode.
  "20_QuarantineReason": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_ingest_quarantine
      ADD COLUMN reason TEXT NOT NULL DEFAULT 'unreadable_history'`;
  }),
  // Shared and audited. A member's own snooze stays in factory_collab_private.
  "21_RequestDeferral": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_collab_shared ADD COLUMN deferred_reason TEXT`;
    yield* sql`ALTER TABLE factory_collab_shared ADD COLUMN deferred_until_ms INTEGER`;
    yield* sql`ALTER TABLE factory_collab_shared ADD COLUMN deferred_by TEXT`;
    yield* sql`ALTER TABLE factory_collab_shared ADD COLUMN deferred_at_ms INTEGER`;
  }),
  "22_SetupGrants": setupGrantsMigration,
  "23_TeamRequests": teamMigration,
  "24_ComputerSetup": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_computer_setup (
      project_id TEXT PRIMARY KEY NOT NULL,
      workspace_root TEXT NOT NULL,
      fingerprint TEXT NOT NULL
    ) WITHOUT ROWID`;
  }),
  "25_DistributedCheckNotRun": checkNotRunMigration,
  "26_PausedChecks": pausedChecksMigration,
};
const LATEST_FACTORY_MIGRATION_ID = 26;

const run = Migrator.make({});

/** Read-only, so the caller can decide whether it must take the server-ownership lock. */
export const hasPendingFactoryMigrations = Effect.fn("hasPendingFactoryMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FACTORY_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_FACTORY_MIGRATION_ID;
});

export const runFactoryMigrations = Effect.fn("runFactoryMigrations")(function* () {
  // A current database must not take a write lock (CLI startup runs this too).
  if (!(yield* hasPendingFactoryMigrations())) return [];
  return yield* run({ loader: Migrator.fromRecord(migrations), table: FACTORY_MIGRATIONS_TABLE });
});
