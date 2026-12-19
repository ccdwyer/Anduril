import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/** Independent SQLite migration ledger for multi-ticket features (roadmap M5-3). */
const FACTORY_FEATURE_MIGRATIONS_TABLE = "factory_feature_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // One row per ticket revision. child_key is the durable dispatch key for that revision.
  yield* sql`
    CREATE TABLE factory_feature_children (
      child_key TEXT PRIMARY KEY NOT NULL CHECK (length(child_key) > 0),
      feature_id TEXT NOT NULL CHECK (length(trim(feature_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      ticket_id TEXT NOT NULL CHECK (length(trim(ticket_id)) > 0),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      request_id TEXT NOT NULL CHECK (length(request_id) > 0),
      workflow_name TEXT NOT NULL CHECK (length(trim(workflow_name)) > 0),
      ticket_digest TEXT NOT NULL CHECK (length(ticket_digest) = 64),
      depends_on_json TEXT NOT NULL CHECK (
        json_valid(depends_on_json) AND json_type(depends_on_json) = 'array'
      ),
      content_json TEXT NOT NULL CHECK (json_valid(content_json)),
      status TEXT NOT NULL CHECK (
        status IN ('planned', 'dispatched', 'failed', 'superseding', 'superseded')
      ),
      run_id TEXT,
      start_attempted INTEGER NOT NULL DEFAULT 0 CHECK (start_attempted IN (0, 1)),
      built_on_json TEXT NOT NULL DEFAULT '[]' CHECK (
        json_valid(built_on_json) AND json_type(built_on_json) = 'array'
      ),
      last_error TEXT,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      CHECK (status != 'dispatched' OR run_id IS NOT NULL),
      UNIQUE (feature_id, ticket_id, revision)
    )
  `;
  yield* sql`
    CREATE INDEX factory_feature_children_unfinished
    ON factory_feature_children (feature_id)
    WHERE status IN ('planned', 'superseding')
  `;
});

// The owning PM request carries the budget; rebuild_reason tells the owner why a revision exists.
const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_feature_children ADD COLUMN parent_request_id TEXT`;
  yield* sql`ALTER TABLE factory_feature_children ADD COLUMN rebuild_reason TEXT`;
});

// The feature's latest integration, and each intermediate head's verdict for reuse by commit id.
const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_feature_integrations (
      feature_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(feature_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      branch TEXT NOT NULL CHECK (length(branch) > 0),
      base_sha TEXT NOT NULL CHECK (length(base_sha) > 0),
      head_sha TEXT NOT NULL CHECK (length(head_sha) > 0),
      steps_json TEXT NOT NULL CHECK (json_valid(steps_json) AND json_type(steps_json) = 'array'),
      verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
      first_failure_json TEXT CHECK (first_failure_json IS NULL OR json_valid(first_failure_json)),
      recorded_at_ms INTEGER NOT NULL,
      CHECK (verified = 0 OR first_failure_json IS NULL)
    )
  `;
  yield* sql`
    CREATE TABLE factory_feature_integration_heads (
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      head_sha TEXT NOT NULL CHECK (length(head_sha) > 0),
      ticket_id TEXT NOT NULL CHECK (length(ticket_id) > 0),
      tree_sha TEXT NOT NULL CHECK (length(tree_sha) > 0),
      verdict TEXT NOT NULL CHECK (verdict IN ('passed', 'failed', 'blocked')),
      detail TEXT,
      checked_at_ms INTEGER NOT NULL,
      PRIMARY KEY (project_id, head_sha)
    )
  `;
});

// One advance at a time per feature, across servers; `asked` counts advances that found it held.
const migration0004 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_feature_advance_holds (
      feature_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(feature_id)) > 0),
      holder TEXT NOT NULL CHECK (length(holder) > 0),
      expires_at_ms INTEGER NOT NULL,
      asked INTEGER NOT NULL DEFAULT 0 CHECK (asked >= 0)
    )
  `;
});

const migration0005 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE factory_feature_runs (
    feature_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    plan_json TEXT NOT NULL CHECK(json_valid(plan_json)),
    active_run_id TEXT NOT NULL UNIQUE,
    restart_key TEXT UNIQUE,
    generation INTEGER NOT NULL DEFAULT 0,
    corrections TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(corrections)),
    intended_head TEXT,
    failure TEXT,
    overlap TEXT,
    base_sha TEXT NOT NULL,
    selected INTEGER NOT NULL,
    progress_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(progress_json)),
    notice TEXT,
    ready_head TEXT,
    failed_inputs TEXT,
    retired INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`CREATE UNIQUE INDEX factory_feature_owner ON factory_feature_runs(project_id, request_id) WHERE retired=0`;
});

const FEATURE_MIGRATIONS = {
  "5_FeatureRuns": migration0005,
  "1_FeatureChildren": migration0001,
  "2_FeatureChildOwnerAndRebuildReason": migration0002,
  "3_FeatureIntegrations": migration0003,
  "4_FeatureAdvanceHolds": migration0004,
};

const loader = Migrator.fromRecord(FEATURE_MIGRATIONS);

const LATEST_FEATURE_MIGRATION_ID = Math.max(
  ...Object.keys(FEATURE_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingFactoryFeatureMigrations = Effect.fn("hasPendingFactoryFeatureMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FACTORY_FEATURE_MIGRATIONS_TABLE}
    `;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
      SELECT MAX(migration_id) AS id FROM factory_feature_sql_migrations
    `;
    return (latest?.id ?? 0) < LATEST_FEATURE_MIGRATION_ID;
  },
);

export const runFactoryFeatureMigrations = Effect.fn("runFactoryFeatureMigrations")(function* () {
  if (!(yield* hasPendingFactoryFeatureMigrations())) return [];
  return yield* run({ loader, table: FACTORY_FEATURE_MIGRATIONS_TABLE });
});
