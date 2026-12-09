import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent SQLite migration ledger (`factory_failure_mining_sql_migrations`) for F-4..F-6.
 * `hasPendingFailureMiningMigrations` stays strictly read-only under `PRAGMA query_only = ON`.
 */
export const FAILURE_MINING_MIGRATIONS_TABLE = "factory_failure_mining_sql_migrations";

const migration0001FailureClusters = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_failure_clusters (
      cluster_id TEXT PRIMARY KEY CHECK (length(trim(cluster_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      signature_key TEXT NOT NULL CHECK (length(trim(signature_key)) > 0),
      category TEXT NOT NULL CHECK (length(trim(category)) > 0),
      summary TEXT NOT NULL,
      recurrence_count INTEGER NOT NULL CHECK (recurrence_count >= 0),
      first_seen_at_ms INTEGER NOT NULL CHECK (first_seen_at_ms >= 0),
      last_seen_at_ms INTEGER NOT NULL CHECK (last_seen_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      UNIQUE (project_id, signature_key)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_failure_clusters_by_project_recurrence
    ON factory_failure_clusters (project_id, recurrence_count DESC, signature_key ASC)
  `;

  yield* sql`
    CREATE INDEX factory_failure_clusters_by_project_last_seen
    ON factory_failure_clusters (project_id, last_seen_at_ms DESC)
  `;

  yield* sql`
    CREATE TABLE factory_failure_cluster_runs (
      cluster_id TEXT NOT NULL CHECK (length(trim(cluster_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      outcome_json TEXT NOT NULL CHECK (
        length(outcome_json) >= 2 AND json_valid(outcome_json)
      ),
      recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0),
      PRIMARY KEY (cluster_id, run_id),
      FOREIGN KEY (cluster_id) REFERENCES factory_failure_clusters (cluster_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_failure_cluster_runs_by_project_cluster
    ON factory_failure_cluster_runs (project_id, cluster_id, recorded_at_ms ASC)
  `;
});

const migration0002DataSplits = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_eval_split_manifests (
      manifest_id TEXT PRIMARY KEY CHECK (length(trim(manifest_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_eval_split_manifests_by_project
    ON factory_eval_split_manifests (project_id, created_at_ms DESC)
  `;

  yield* sql`
    CREATE TRIGGER factory_eval_split_manifests_no_update
    BEFORE UPDATE ON factory_eval_split_manifests
    BEGIN
      SELECT RAISE(ABORT, 'Data split manifests are immutable');
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_eval_split_manifests_no_delete
    BEFORE DELETE ON factory_eval_split_manifests
    BEGIN
      SELECT RAISE(ABORT, 'Data split manifests cannot be deleted');
    END
  `;

  yield* sql`
    CREATE TABLE factory_eval_split_members (
      member_id INTEGER PRIMARY KEY AUTOINCREMENT,
      manifest_id TEXT NOT NULL CHECK (length(trim(manifest_id)) > 0),
      entity_kind TEXT NOT NULL CHECK (entity_kind IN ('run', 'fixture', 'project')),
      entity_id TEXT NOT NULL CHECK (length(trim(entity_id)) > 0),
      role TEXT NOT NULL CHECK (
        role IN ('proposal_formation', 'held_out_eval', 'canary_project')
      ),
      UNIQUE (manifest_id, entity_kind, entity_id),
      FOREIGN KEY (manifest_id) REFERENCES factory_eval_split_manifests (manifest_id)
    )
  `;

  yield* sql`
    CREATE INDEX factory_eval_split_members_by_manifest_role
    ON factory_eval_split_members (manifest_id, role, entity_kind)
  `;

  yield* sql`
    CREATE TRIGGER factory_eval_split_members_no_update
    BEFORE UPDATE ON factory_eval_split_members
    BEGIN
      SELECT RAISE(ABORT, 'Data split members are immutable');
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_eval_split_members_no_delete
    BEFORE DELETE ON factory_eval_split_members
    BEGIN
      SELECT RAISE(ABORT, 'Data split members cannot be deleted');
    END
  `;
});

const migration0003ImprovementProposals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_improvement_proposals (
      proposal_id TEXT PRIMARY KEY CHECK (length(trim(proposal_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      cluster_id TEXT NOT NULL CHECK (length(trim(cluster_id)) > 0),
      split_manifest_id TEXT NOT NULL CHECK (length(trim(split_manifest_id)) > 0),
      target_kind TEXT NOT NULL CHECK (
        target_kind IN ('prompt_template', 'workflow_default', 'verifier_fixture')
      ),
      target_ref TEXT NOT NULL CHECK (length(trim(target_ref)) > 0),
      title TEXT,
      rationale TEXT,
      candidate_patch_json TEXT NOT NULL CHECK (
        length(candidate_patch_json) >= 1 AND json_valid(candidate_patch_json)
      ),
      source_run_ids_json TEXT NOT NULL CHECK (
        length(source_run_ids_json) >= 2
        AND json_valid(source_run_ids_json)
        AND json_type(source_run_ids_json) = 'array'
      ),
      requested_scope TEXT NOT NULL CHECK (
        requested_scope IN ('single_project', 'cross_project_sanitized')
      ),
      sanitization_verified INTEGER NOT NULL CHECK (sanitization_verified = 1),
      sanitization_digest_sha256 TEXT NOT NULL CHECK (length(sanitization_digest_sha256) = 64),
      created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_improvement_proposals_by_project
    ON factory_improvement_proposals (project_id, created_at_ms ASC)
  `;

  yield* sql`
    CREATE INDEX factory_improvement_proposals_by_project_cluster
    ON factory_improvement_proposals (project_id, cluster_id, created_at_ms ASC)
  `;

  yield* sql`
    CREATE TRIGGER factory_improvement_proposals_no_update
    BEFORE UPDATE ON factory_improvement_proposals
    BEGIN
      SELECT RAISE(ABORT, 'Improvement proposals are immutable');
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_improvement_proposals_no_delete
    BEFORE DELETE ON factory_improvement_proposals
    BEGIN
      SELECT RAISE(ABORT, 'Improvement proposals cannot be deleted');
    END
  `;
});

const FAILURE_MINING_MIGRATIONS = {
  "1_FailureClusters": migration0001FailureClusters,
  "2_DataSplits": migration0002DataSplits,
  "3_ImprovementProposals": migration0003ImprovementProposals,
};

const loader = Migrator.fromRecord(FAILURE_MINING_MIGRATIONS);

const LATEST_FAILURE_MINING_MIGRATION_ID = Math.max(
  ...Object.keys(FAILURE_MINING_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingFailureMiningMigrations = Effect.fn(
  "FailureMiningMigrations.hasPendingFailureMiningMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FAILURE_MINING_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_failure_mining_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_FAILURE_MINING_MIGRATION_ID;
});

export const runFailureMiningMigrations = Effect.fn(
  "FailureMiningMigrations.runFailureMiningMigrations",
)(function* () {
  if (!(yield* hasPendingFailureMiningMigrations())) return [];
  return yield* run({ loader, table: FAILURE_MINING_MIGRATIONS_TABLE });
});
