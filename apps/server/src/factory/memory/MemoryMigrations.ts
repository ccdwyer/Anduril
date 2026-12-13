import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent SQLite migration ledger (`factory_memory_sql_migrations`) for Milestone F Builder 1.
 * `hasPendingMemoryMigrations` stays strictly read-only so `PRAGMA query_only = ON` never locks.
 */
export const MEMORY_MIGRATIONS_TABLE = "factory_memory_sql_migrations";

const migration0001DecisionMemoryIndex = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_memory_decisions (
      decision_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(decision_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      owner_id TEXT NOT NULL CHECK (length(trim(owner_id)) > 0),
      rationale TEXT NOT NULL CHECK (length(trim(rationale)) > 0),
      alternatives_json TEXT NOT NULL CHECK (length(alternatives_json) >= 2),
      scope_keys_json TEXT NOT NULL CHECK (length(scope_keys_json) >= 2),
      source_thread_id TEXT NOT NULL CHECK (length(trim(source_thread_id)) > 0),
      intent_revision INTEGER NOT NULL CHECK (intent_revision >= 0),
      protection_level TEXT NOT NULL CHECK (
        protection_level IN ('project_standard', 'project_restricted')
      ),
      state TEXT NOT NULL CHECK (state IN ('current', 'superseded')),
      superseded_by TEXT CHECK (superseded_by IS NULL OR length(trim(superseded_by)) > 0),
      conflict_group_key TEXT CHECK (
        conflict_group_key IS NULL OR length(trim(conflict_group_key)) > 0
      ),
      artifact_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (length(artifact_ids_json) >= 2),
      decided_at_ms INTEGER NOT NULL CHECK (decided_at_ms >= 0),
      indexed_at_ms INTEGER NOT NULL CHECK (indexed_at_ms >= 0)
    )
  `;

  yield* sql`
    CREATE INDEX factory_memory_decisions_by_project_state
    ON factory_memory_decisions (project_id, state)
  `;

  yield* sql`
    CREATE INDEX factory_memory_decisions_by_project_conflict
    ON factory_memory_decisions (project_id, conflict_group_key)
  `;

  yield* sql`
    CREATE VIRTUAL TABLE factory_memory_fts USING fts5(
      decision_id UNINDEXED,
      project_id UNINDEXED,
      rationale,
      alternatives_text,
      scope_keys_text,
      conflict_group_key
    )
  `;

  yield* sql`
    CREATE TRIGGER factory_memory_decisions_fts_ai
    AFTER INSERT ON factory_memory_decisions
    BEGIN
      INSERT INTO factory_memory_fts (
        decision_id,
        project_id,
        rationale,
        alternatives_text,
        scope_keys_text,
        conflict_group_key
      ) VALUES (
        new.decision_id,
        new.project_id,
        new.rationale,
        new.alternatives_json,
        new.scope_keys_json,
        COALESCE(new.conflict_group_key, '')
      );
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_memory_decisions_fts_au
    AFTER UPDATE ON factory_memory_decisions
    BEGIN
      DELETE FROM factory_memory_fts WHERE decision_id = old.decision_id;
      INSERT INTO factory_memory_fts (
        decision_id,
        project_id,
        rationale,
        alternatives_text,
        scope_keys_text,
        conflict_group_key
      ) VALUES (
        new.decision_id,
        new.project_id,
        new.rationale,
        new.alternatives_json,
        new.scope_keys_json,
        COALESCE(new.conflict_group_key, '')
      );
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_memory_decisions_fts_ad
    AFTER DELETE ON factory_memory_decisions
    BEGIN
      DELETE FROM factory_memory_fts WHERE decision_id = old.decision_id;
    END
  `;

  yield* sql`
    CREATE TABLE factory_memory_project_settings (
      project_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(project_id)) > 0),
      retrieval_enabled INTEGER NOT NULL DEFAULT 1 CHECK (retrieval_enabled IN (0, 1)),
      updated_by TEXT CHECK (updated_by IS NULL OR length(trim(updated_by)) > 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE factory_memory_purge_log (
      purge_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(purge_id)) > 0),
      entity_kind TEXT NOT NULL CHECK (entity_kind IN ('decision', 'artifact')),
      entity_id TEXT NOT NULL CHECK (length(trim(entity_id)) > 0),
      project_id TEXT CHECK (project_id IS NULL OR length(trim(project_id)) > 0),
      actor_id TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
      reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
      purged_row_count INTEGER NOT NULL CHECK (purged_row_count >= 0),
      purged_at_ms INTEGER NOT NULL CHECK (purged_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_memory_purge_log_by_entity
    ON factory_memory_purge_log (entity_kind, entity_id, purged_at_ms)
  `;
});

// A purge or protection change can commit in another store instance or process.
const migration0002MemoryRevisions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX factory_memory_predecessors ON factory_memory_decisions (superseded_by)
    WHERE superseded_by IS NOT NULL`;
  yield* sql`CREATE TABLE factory_memory_revisions (
    project_id TEXT PRIMARY KEY, revision INTEGER NOT NULL
  ) WITHOUT ROWID`;
  yield* sql`CREATE TRIGGER factory_memory_revision_insert AFTER INSERT ON factory_memory_decisions
    BEGIN
      INSERT INTO factory_memory_revisions VALUES (new.project_id, 1)
      ON CONFLICT(project_id) DO UPDATE SET revision = revision + 1;
    END`;
  yield* sql`CREATE TRIGGER factory_memory_revision_update AFTER UPDATE ON factory_memory_decisions
    BEGIN
      INSERT INTO factory_memory_revisions VALUES (new.project_id, 1)
      ON CONFLICT(project_id) DO UPDATE SET revision = revision + 1;
    END`;
  yield* sql`CREATE TRIGGER factory_memory_revision_delete AFTER DELETE ON factory_memory_decisions
    BEGIN
      INSERT INTO factory_memory_revisions VALUES (old.project_id, 1)
      ON CONFLICT(project_id) DO UPDATE SET revision = revision + 1;
    END`;
});

const MEMORY_MIGRATIONS = {
  "1_DecisionMemoryIndex": migration0001DecisionMemoryIndex,
  "2_MemoryRevisions": migration0002MemoryRevisions,
};

const loader = Migrator.fromRecord(MEMORY_MIGRATIONS);

const LATEST_MEMORY_MIGRATION_ID = Math.max(
  ...Object.keys(MEMORY_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingMemoryMigrations = Effect.fn("MemoryMigrations.hasPendingMemoryMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MEMORY_MIGRATIONS_TABLE}
  `;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_memory_sql_migrations
  `;
    return (latest?.id ?? 0) < LATEST_MEMORY_MIGRATION_ID;
  },
);

export const runMemoryMigrations = Effect.fn("MemoryMigrations.runMemoryMigrations")(function* () {
  if (!(yield* hasPendingMemoryMigrations())) return [];
  return yield* run({ loader, table: MEMORY_MIGRATIONS_TABLE });
});
