import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent SQLite migration ledger for error watch (roadmap M7-1). Its first tables live in the
 * shared factory ledger as `19_ErrorWatch`; everything after them is added here.
 */
export const FACTORY_ERROR_WATCH_MIGRATIONS_TABLE = "factory_error_watch_sql_migrations";

const migration0001Drafts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A draft is an accepted fix or revert that waits for a project owner. `starting` is claimed by
  // an approval whose action has not been recorded yet; approving again resumes it.
  yield* sql`
    CREATE TABLE factory_error_watch_drafts (
      draft_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(draft_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      idempotency_key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('fix', 'revert')),
      title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
      body TEXT NOT NULL CHECK (length(body) <= 2048),
      requested_by TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      merge_commit_sha TEXT NOT NULL,
      source TEXT NOT NULL,
      incident_key TEXT NOT NULL,
      release TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('draft', 'starting', 'approved', 'discarded')),
      decided_by TEXT,
      decided_at_ms INTEGER,
      decision_note TEXT,
      work_item_id TEXT,
      revert_id TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      CHECK (state = 'draft' OR (decided_by IS NOT NULL AND decided_at_ms IS NOT NULL)),
      CHECK (state <> 'approved' OR work_item_id IS NOT NULL OR revert_id IS NOT NULL)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_error_watch_drafts_by_project
    ON factory_error_watch_drafts (project_id, state, created_at_ms)
  `;
});

const ERROR_WATCH_MIGRATIONS = {
  "1_ErrorWatchDrafts": migration0001Drafts,
};

const loader = Migrator.fromRecord(ERROR_WATCH_MIGRATIONS);
const LATEST_ERROR_WATCH_MIGRATION_ID = Math.max(
  ...Object.keys(ERROR_WATCH_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);
const run = Migrator.make({});

export const hasPendingFactoryErrorWatchMigrations = Effect.fn(
  "ErrorWatchMigrations.hasPendingFactoryErrorWatchMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FACTORY_ERROR_WATCH_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_error_watch_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_ERROR_WATCH_MIGRATION_ID;
});

export const runFactoryErrorWatchMigrations = Effect.fn(
  "ErrorWatchMigrations.runFactoryErrorWatchMigrations",
)(function* () {
  if (!(yield* hasPendingFactoryErrorWatchMigrations())) return [];
  return yield* run({ loader, table: FACTORY_ERROR_WATCH_MIGRATIONS_TABLE });
});
