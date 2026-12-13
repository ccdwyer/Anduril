import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/** Independent SQLite migration ledger for source intake (roadmap M6-3). */
export const FACTORY_SOURCE_MIGRATIONS_TABLE = "factory_source_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Insert-only snapshots. Only outcome and source_request_id change, when a thread opens and
  // takes in the held and no_thread rows that arrived before it.
  yield* sql`CREATE TABLE factory_source_events (
    project_id TEXT NOT NULL, event_key TEXT NOT NULL, source TEXT NOT NULL,
    thread_key TEXT NOT NULL, kind TEXT NOT NULL,
    sender_provider TEXT NOT NULL, sender_external_id TEXT NOT NULL, sender_handle TEXT,
    sender_actor_id TEXT, refusal_code TEXT, refusal_message TEXT,
    source_url TEXT, source_order_ms INTEGER NOT NULL,
    snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)), snapshot_sha256 TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN
      ('opened_thread','applied','stale','held','attached','no_thread','refused')),
    source_request_id TEXT, received_at_ms INTEGER NOT NULL,
    CHECK ((outcome = 'refused') = (refusal_code IS NOT NULL)),
    PRIMARY KEY (project_id, event_key)) WITHOUT ROWID`;
  yield* sql`CREATE INDEX factory_source_events_by_thread
    ON factory_source_events (project_id, thread_key, source_order_ms, event_key)`;
  yield* sql`CREATE TABLE factory_source_threads (
    project_id TEXT NOT NULL, thread_key TEXT NOT NULL, source TEXT NOT NULL,
    source_request_id TEXT NOT NULL UNIQUE,
    current_event_key TEXT NOT NULL, current_order_ms INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (project_id, thread_key)) WITHOUT ROWID`;
  // One link per outside account per project. Unlinking keeps the row so history stays readable.
  yield* sql`CREATE TABLE factory_source_identity_links (
    project_id TEXT NOT NULL, provider TEXT NOT NULL CHECK (provider IN ('github','slack')),
    external_id TEXT NOT NULL CHECK (length(trim(external_id)) > 0),
    actor_id TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
    linked_by TEXT NOT NULL, linked_at_ms INTEGER NOT NULL,
    revoked_by TEXT, revoked_at_ms INTEGER,
    PRIMARY KEY (project_id, provider, external_id)) WITHOUT ROWID`;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The factory request a thread opened, and which source event its current intent came from.
  yield* sql`CREATE TABLE factory_source_request_links (
    project_id TEXT NOT NULL, thread_key TEXT NOT NULL,
    request_id TEXT NOT NULL UNIQUE,
    intent_revision INTEGER NOT NULL CHECK (intent_revision >= 0),
    intent_event_key TEXT NOT NULL, intent_scope_sha256 TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (project_id, thread_key)) WITHOUT ROWID`;
  // Insert-only: each changed scope is a new intent revision, never an edit of the old one.
  yield* sql`CREATE TABLE factory_source_revisions (
    project_id TEXT NOT NULL, event_key TEXT NOT NULL, thread_key TEXT NOT NULL,
    request_id TEXT NOT NULL, actor_id TEXT NOT NULL,
    from_revision INTEGER NOT NULL, to_revision INTEGER NOT NULL CHECK (to_revision > from_revision),
    scope_sha256 TEXT NOT NULL, recorded_at_ms INTEGER NOT NULL,
    PRIMARY KEY (project_id, event_key)) WITHOUT ROWID`;
});

const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // One row per closing of a linked source. A closing asks the owner; it never settles the
  // request. `ended_at_ms` is set when the source reopens, so the next closing asks again.
  yield* sql`CREATE TABLE factory_source_closures (
    project_id TEXT NOT NULL, closed_event_key TEXT NOT NULL, thread_key TEXT NOT NULL,
    request_id TEXT NOT NULL, closed_at_ms INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('asking', 'continued', 'withdrawn')),
    decided_by TEXT, decided_at_ms INTEGER, ended_at_ms INTEGER,
    PRIMARY KEY (project_id, closed_event_key)) WITHOUT ROWID`;
  yield* sql`CREATE UNIQUE INDEX factory_source_closures_open_closing
    ON factory_source_closures (project_id, thread_key) WHERE ended_at_ms IS NULL`;
  yield* sql`CREATE INDEX factory_source_closures_asking
    ON factory_source_closures (request_id) WHERE state = 'asking'`;
  // Written before request intake is asked to open, so a lost reply is not mistaken for no request.
  yield* sql`CREATE TABLE factory_source_open_attempts (
    project_id TEXT NOT NULL, thread_key TEXT NOT NULL, request_id TEXT NOT NULL,
    attempted_at_ms INTEGER NOT NULL,
    PRIMARY KEY (project_id, thread_key)) WITHOUT ROWID`;
});

const SOURCE_MIGRATIONS = {
  "1_SourceEventsThreadsAndIdentityLinks": migration0001,
  "2_SourceRequestLinksAndRevisions": migration0002,
  "3_SourceClosuresAndOpenAttempts": migration0003,
};

const loader = Migrator.fromRecord(SOURCE_MIGRATIONS);

const LATEST_SOURCE_MIGRATION_ID = Math.max(
  ...Object.keys(SOURCE_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingFactorySourceMigrations = Effect.fn("hasPendingFactorySourceMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FACTORY_SOURCE_MIGRATIONS_TABLE}
    `;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
      SELECT MAX(migration_id) AS id FROM factory_source_sql_migrations
    `;
    return (latest?.id ?? 0) < LATEST_SOURCE_MIGRATION_ID;
  },
);

export const runFactorySourceMigrations = Effect.fn("runFactorySourceMigrations")(function* () {
  if (!(yield* hasPendingFactorySourceMigrations())) return [];
  return yield* run({ loader, table: FACTORY_SOURCE_MIGRATIONS_TABLE });
});
