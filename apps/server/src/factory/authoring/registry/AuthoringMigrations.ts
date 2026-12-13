import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent SQLite migration ledger for Milestone D Builder 1 (Authoring Registry,
 * Optimistic-Concurrency Drafts, Versioned Prompt Templates, and Trusted Action Registry).
 * `hasPendingAuthoringMigrations` stays strictly read-only so `PRAGMA query_only = ON` never locks.
 */
export const AUTHORING_MIGRATIONS_TABLE = "factory_authoring_sql_migrations";

const migration0001WorkflowDefinitions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_workflow_definitions (
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      workflow_id TEXT NOT NULL CHECK (length(trim(workflow_id)) > 0),
      version INTEGER NOT NULL CHECK (version >= 1),
      name TEXT,
      canonical_json TEXT NOT NULL CHECK (length(canonical_json) > 0),
      canonical_sha256 TEXT NOT NULL CHECK (length(canonical_sha256) = 64),
      node_ids_json TEXT NOT NULL CHECK (length(node_ids_json) >= 2),
      published_by TEXT NOT NULL CHECK (length(trim(published_by)) > 0),
      published_at_ms INTEGER NOT NULL CHECK (published_at_ms >= 0),
      PRIMARY KEY (project_id, workflow_id, version)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_workflow_definitions_by_project_updated
    ON factory_workflow_definitions (project_id, published_at_ms)
  `;

  yield* sql`
    CREATE TRIGGER factory_workflow_definitions_no_update
    BEFORE UPDATE ON factory_workflow_definitions
    BEGIN
      SELECT RAISE(ABORT, 'Published workflow definitions are immutable');
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_workflow_definitions_no_delete
    BEFORE DELETE ON factory_workflow_definitions
    BEGIN
      SELECT RAISE(ABORT, 'Published workflow definitions cannot be deleted');
    END
  `;

  yield* sql`
    CREATE TABLE factory_workflow_published_pointers (
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      workflow_id TEXT NOT NULL CHECK (length(trim(workflow_id)) > 0),
      active_version INTEGER NOT NULL CHECK (active_version >= 1),
      updated_by TEXT NOT NULL CHECK (length(trim(updated_by)) > 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (project_id, workflow_id),
      FOREIGN KEY (project_id, workflow_id, active_version)
        REFERENCES factory_workflow_definitions (project_id, workflow_id, version)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE factory_workflow_pointer_audit (
      audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      workflow_id TEXT NOT NULL CHECK (length(trim(workflow_id)) > 0),
      event_kind TEXT NOT NULL CHECK (event_kind IN ('publish', 'rollback')),
      from_version INTEGER CHECK (from_version IS NULL OR from_version >= 1),
      to_version INTEGER NOT NULL CHECK (to_version >= 1),
      reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
      actor_id TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
      recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0)
    )
  `;

  yield* sql`
    CREATE INDEX factory_workflow_pointer_audit_by_workflow
    ON factory_workflow_pointer_audit (project_id, workflow_id, audit_id)
  `;
});

const migration0002WorkflowDrafts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_workflow_drafts (
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      draft_id TEXT NOT NULL CHECK (length(trim(draft_id)) > 0),
      workflow_id TEXT NOT NULL CHECK (length(trim(workflow_id)) > 0),
      base_version INTEGER NOT NULL CHECK (base_version >= 0),
      draft_revision INTEGER NOT NULL CHECK (draft_revision >= 1),
      definition_json TEXT NOT NULL CHECK (length(definition_json) > 0),
      updated_by TEXT NOT NULL CHECK (length(trim(updated_by)) > 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (project_id, draft_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_workflow_drafts_by_workflow
    ON factory_workflow_drafts (project_id, workflow_id, updated_at_ms)
  `;
});

const migration0003PromptTemplateVersions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_prompt_template_versions (
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      template_id TEXT NOT NULL CHECK (
        template_id IN ('refiner', 'builder', 'steering-classifier', 'reviewer', 'verifier', 'planner')
      ),
      version INTEGER NOT NULL CHECK (version >= 1),
      body TEXT NOT NULL CHECK (length(trim(body)) > 0),
      content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
      author_id TEXT NOT NULL CHECK (length(trim(author_id)) > 0),
      note TEXT,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      PRIMARY KEY (project_id, template_id, version)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TRIGGER factory_prompt_template_versions_no_update
    BEFORE UPDATE ON factory_prompt_template_versions
    BEGIN
      SELECT RAISE(ABORT, 'Prompt template versions are immutable');
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_prompt_template_versions_no_delete
    BEFORE DELETE ON factory_prompt_template_versions
    BEGIN
      SELECT RAISE(ABORT, 'Prompt template versions cannot be deleted');
    END
  `;

  yield* sql`
    CREATE TABLE factory_prompt_run_pins (
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      template_id TEXT NOT NULL CHECK (
        template_id IN ('refiner', 'builder', 'steering-classifier', 'reviewer', 'verifier', 'planner')
      ),
      version INTEGER NOT NULL CHECK (version >= 1),
      content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
      pinned_at_ms INTEGER NOT NULL CHECK (pinned_at_ms >= 0),
      PRIMARY KEY (run_id, template_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_prompt_run_pins_by_project
    ON factory_prompt_run_pins (project_id, run_id)
  `;

  yield* sql`
    CREATE TRIGGER factory_prompt_run_pins_no_update
    BEFORE UPDATE ON factory_prompt_run_pins
    BEGIN
      SELECT RAISE(ABORT, 'Prompt run pins are immutable');
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_prompt_run_pins_no_delete
    BEFORE DELETE ON factory_prompt_run_pins
    BEGIN
      SELECT RAISE(ABORT, 'Prompt run pins cannot be deleted');
    END
  `;
});

const migration0004TrustedActionRegistry = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_trusted_actions (
      action_id TEXT NOT NULL CHECK (length(trim(action_id)) > 0),
      content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
      version INTEGER NOT NULL CHECK (version >= 1),
      script_rel_path TEXT NOT NULL CHECK (length(trim(script_rel_path)) > 0),
      display_label TEXT NOT NULL CHECK (length(trim(display_label)) > 0),
      description TEXT NOT NULL DEFAULT '',
      registered_at_ms INTEGER NOT NULL CHECK (registered_at_ms >= 0),
      PRIMARY KEY (action_id, content_sha256),
      UNIQUE (action_id, version)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_trusted_actions_by_action
    ON factory_trusted_actions (action_id, version)
  `;
});

const migration0005PublicationReview = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE factory_workflow_definitions ADD COLUMN reviewed_dry_run_id TEXT
      CHECK (reviewed_dry_run_id IS NULL OR length(trim(reviewed_dry_run_id)) > 0)
  `;
});

// The checkout a check was registered from, so execution re-verifies that file, not the server's cwd.
const migration0006TrustedActionRoot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE factory_trusted_actions ADD COLUMN workspace_dir TEXT
      CHECK (workspace_dir IS NULL OR length(trim(workspace_dir)) > 0)
  `;
});

const AUTHORING_MIGRATIONS = {
  "1_WorkflowDefinitions": migration0001WorkflowDefinitions,
  "2_WorkflowDrafts": migration0002WorkflowDrafts,
  "3_PromptTemplateVersions": migration0003PromptTemplateVersions,
  "4_TrustedActionRegistry": migration0004TrustedActionRegistry,
  "5_PublicationReview": migration0005PublicationReview,
  "6_TrustedActionRoot": migration0006TrustedActionRoot,
};

const loader = Migrator.fromRecord(AUTHORING_MIGRATIONS);

const LATEST_AUTHORING_MIGRATION_ID = Math.max(
  ...Object.keys(AUTHORING_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingAuthoringMigrations = Effect.fn(
  "AuthoringMigrations.hasPendingAuthoringMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${AUTHORING_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_authoring_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_AUTHORING_MIGRATION_ID;
});

export const runAuthoringMigrations = Effect.fn("AuthoringMigrations.runAuthoringMigrations")(
  function* () {
    if (!(yield* hasPendingAuthoringMigrations())) return [];
    return yield* run({ loader, table: AUTHORING_MIGRATIONS_TABLE });
  },
);
