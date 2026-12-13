import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

// Independent migration ledger for § 3.7 plugin manifests and per-project enablement bindings.
const MIGRATIONS_TABLE = "factory_plugin_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_plugins (
      name TEXT PRIMARY KEY NOT NULL CHECK (length(trim(name)) > 0),
      version TEXT NOT NULL CHECK (length(trim(version)) > 0),
      kind TEXT NOT NULL CHECK (kind IN ('intake', 'verifier', 'preview', 'harness', 'action')),
      capabilities_json TEXT NOT NULL CHECK (
        json_valid(capabilities_json)
        AND json_type(capabilities_json) = 'array'
      ),
      secret_names_json TEXT NOT NULL CHECK (
        json_valid(secret_names_json)
        AND json_type(secret_names_json) = 'array'
      ),
      config_schema_json TEXT NOT NULL CHECK (
        json_valid(config_schema_json)
        AND json_type(config_schema_json) = 'object'
      ),
      registered_at_ms INTEGER NOT NULL CHECK (registered_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE factory_plugin_project_bindings (
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      plugin_name TEXT NOT NULL REFERENCES factory_plugins(name),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      config_json TEXT NOT NULL CHECK (
        json_valid(config_json)
        AND json_type(config_json) = 'object'
      ),
      secret_bindings_json TEXT NOT NULL CHECK (
        json_valid(secret_bindings_json)
        AND json_type(secret_bindings_json) = 'object'
      ),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (project_id, plugin_name)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_plugin_bindings_by_project
    ON factory_plugin_project_bindings (project_id)
  `;
});

const PLUGIN_MIGRATIONS = {
  "1_FactoryPlugins": migration0001,
  "2_PluginBindingReview": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_plugin_project_bindings
      ADD COLUMN requires_review INTEGER NOT NULL DEFAULT 0 CHECK (requires_review IN (0, 1))`;
  }),
  "3_CandidateVerifierPresets": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_candidate_verifier_presets (
      candidate_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      digest TEXT NOT NULL,
      PRIMARY KEY (candidate_id, platform)
    ) WITHOUT ROWID`;
  }),
};

const loader = Migrator.fromRecord(PLUGIN_MIGRATIONS);

const LATEST_PLUGIN_MIGRATION_ID = Math.max(
  ...Object.keys(PLUGIN_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingFactoryPluginMigrations = Effect.fn("hasPendingFactoryPluginMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}
  `;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_plugin_sql_migrations
  `;
    return (latest?.id ?? 0) < LATEST_PLUGIN_MIGRATION_ID;
  },
);

export const runFactoryPluginMigrations = Effect.fn("runFactoryPluginMigrations")(function* () {
  if (!(yield* hasPendingFactoryPluginMigrations())) return [];
  return yield* run({ loader, table: MIGRATIONS_TABLE });
});
