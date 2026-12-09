import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * B2-9 / B2-10: independent SQLite migration ledger for preview cards.
 * Keeps its own tracking table so parallel B2 domains migrate independently regardless of merge order.
 */
export const FACTORY_PREVIEW_MIGRATIONS_TABLE = "factory_preview_sql_migrations";

const Migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_preview_cards (
      card_id TEXT PRIMARY KEY NOT NULL,
      request_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      intent_revision INTEGER NOT NULL,
      artifact_kind TEXT NOT NULL CHECK (
        artifact_kind IN (
          'web_preview',
          'ios_simulator_build',
          'ios_device_build',
          'eas_compatible_update'
        )
      ),
      artifact_identity TEXT NOT NULL CHECK (length(trim(artifact_identity)) > 0),
      tested_head TEXT NOT NULL CHECK (length(trim(tested_head)) > 0),
      build_id TEXT NOT NULL CHECK (length(trim(build_id)) > 0),
      binary_provenance_json TEXT NOT NULL,
      effect_key TEXT NOT NULL CHECK (length(trim(effect_key)) > 0),
      state TEXT NOT NULL CHECK (
        state IN (
          'ready',
          'needs_fresh_binary',
          'link_expired',
          'submission_ambiguous',
          'blocked'
        )
      ),
      remote_ref TEXT,
      preview_url TEXT,
      expires_at_ms INTEGER,
      edge_detail TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_preview_cards_by_request
    ON factory_preview_cards (request_id, created_at_ms)
  `;
});

const Migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS factory_preview_cards_effect_key_unique
    ON factory_preview_cards (effect_key)
  `;
});

const migrations = {
  "1_FactoryPreviewCards": Migration0001,
  "2_PreviewEffectKeyUnique": Migration0002,
};

const LATEST_PREVIEW_MIGRATION_ID = 2;

const run = Migrator.make({});

/** Read-only check so startup avoids acquiring a write lock when already up to date. */
export const hasPendingFactoryPreviewMigrations = Effect.fn("hasPendingFactoryPreviewMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = ${FACTORY_PREVIEW_MIGRATIONS_TABLE}
    `;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
      SELECT MAX(migration_id) AS id FROM factory_preview_sql_migrations
    `;
    return (latest?.id ?? 0) < LATEST_PREVIEW_MIGRATION_ID;
  },
);

export const runFactoryPreviewMigrations = Effect.fn("runFactoryPreviewMigrations")(function* () {
  if (!(yield* hasPendingFactoryPreviewMigrations())) return [];
  return yield* run({
    loader: Migrator.fromRecord(migrations),
    table: FACTORY_PREVIEW_MIGRATIONS_TABLE,
  });
});
