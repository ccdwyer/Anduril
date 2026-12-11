import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent SQLite migration ledger for the Factory Execution Plane.
 * `hasPendingFactoryExecutionMigrations` stays read-only so `PRAGMA query_only = ON` never locks.
 */
export const FACTORY_EXECUTION_MIGRATIONS_TABLE = "factory_execution_sql_migrations";

const migration0001ExecutionCorrelations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_execution_correlations (
      correlation_id TEXT PRIMARY KEY CHECK (length(trim(correlation_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      request_id TEXT NOT NULL UNIQUE CHECK (length(trim(request_id)) > 0),
      pm_thread_id TEXT,
      pm_actor_id TEXT,
      outer_run_id TEXT,
      interpreted_run_id TEXT,
      workflow_id TEXT,
      workflow_version INTEGER CHECK (workflow_version IS NULL OR workflow_version >= 1),
      workflow_digest TEXT,
      intent_revision INTEGER NOT NULL DEFAULT 0 CHECK (intent_revision >= 0),
      spec_id TEXT,
      criteria_hash TEXT,
      yolo_enabled INTEGER NOT NULL DEFAULT 0 CHECK (yolo_enabled IN (0, 1)),
      yeet_enabled INTEGER NOT NULL DEFAULT 0 CHECK (yeet_enabled IN (0, 1)),
      yolo_built INTEGER NOT NULL DEFAULT 0 CHECK (yolo_built IN (0, 1)),
      yeet_built INTEGER NOT NULL DEFAULT 0 CHECK (yeet_built IN (0, 1)),
      pr_number INTEGER CHECK (pr_number IS NULL OR pr_number >= 1),
      pr_url TEXT,
      pr_branch TEXT,
      pr_head_sha TEXT,
      merge_commit_sha TEXT,
      merge_method TEXT CHECK (merge_method IS NULL OR merge_method IN ('merge', 'squash', 'rebase')),
      pre_run_tree_sha TEXT,
      status TEXT NOT NULL DEFAULT 'admitted' CHECK (length(trim(status)) > 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_execution_correlations_by_project
    ON factory_execution_correlations (project_id, updated_at_ms)
  `;

  yield* sql`
    CREATE INDEX factory_execution_correlations_by_interpreted_run
    ON factory_execution_correlations (interpreted_run_id)
    WHERE interpreted_run_id IS NOT NULL
  `;
});

const migration0002CandidateManifests = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_candidate_manifests (
      candidate_id TEXT PRIMARY KEY CHECK (length(trim(candidate_id)) > 0),
      correlation_id TEXT NOT NULL CHECK (length(trim(correlation_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      step_id TEXT NOT NULL CHECK (length(trim(step_id)) > 0),
      attempt_id TEXT NOT NULL CHECK (length(trim(attempt_id)) > 0),
      worker_id TEXT NOT NULL CHECK (length(trim(worker_id)) > 0),
      lease_id TEXT NOT NULL CHECK (length(trim(lease_id)) > 0),
      lease_fence INTEGER NOT NULL CHECK (lease_fence >= 0),
      base_sha TEXT NOT NULL CHECK (length(trim(base_sha)) > 0),
      head_sha TEXT NOT NULL CHECK (length(trim(head_sha)) > 0),
      branch_name TEXT NOT NULL CHECK (length(trim(branch_name)) > 0),
      workspace_path TEXT NOT NULL CHECK (length(trim(workspace_path)) > 0),
      build_id TEXT NOT NULL CHECK (length(trim(build_id)) > 0),
      build_digest TEXT NOT NULL CHECK (length(trim(build_digest)) > 0),
      changed_paths_json TEXT NOT NULL CHECK (length(changed_paths_json) >= 2),
      test_report_json TEXT,
      sensitive_cleared_by TEXT CHECK (
        sensitive_cleared_by IS NULL OR sensitive_cleared_by IN ('engineer', 'yolo', 'none')
      ),
      sensitive_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (length(sensitive_paths_json) >= 2),
      status TEXT NOT NULL CHECK (length(trim(status)) > 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_candidate_manifests_by_correlation
    ON factory_candidate_manifests (correlation_id, created_at_ms)
  `;

  yield* sql`
    CREATE INDEX factory_candidate_manifests_by_request
    ON factory_candidate_manifests (request_id, created_at_ms)
  `;

  yield* sql`
    CREATE TRIGGER factory_candidate_manifests_no_update
    BEFORE UPDATE ON factory_candidate_manifests
    BEGIN
      SELECT RAISE(ABORT, 'Candidate manifests are immutable');
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_candidate_manifests_no_delete
    BEFORE DELETE ON factory_candidate_manifests
    BEGIN
      SELECT RAISE(ABORT, 'Candidate manifests cannot be deleted');
    END
  `;
});

const migration0003DispatchOutbox = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_dispatch_outbox (
      dispatch_id TEXT PRIMARY KEY CHECK (length(trim(dispatch_id)) > 0),
      correlation_id TEXT NOT NULL CHECK (length(trim(correlation_id)) > 0),
      node_id TEXT NOT NULL CHECK (length(trim(node_id)) > 0),
      step_id TEXT NOT NULL CHECK (length(trim(step_id)) > 0),
      attempt_id TEXT NOT NULL CHECK (length(trim(attempt_id)) > 0),
      provider_family TEXT NOT NULL CHECK (provider_family IN ('claude', 'codex', 'grok', 'gemini')),
      model TEXT NOT NULL CHECK (length(trim(model)) > 0),
      thread_id TEXT,
      turn_id TEXT,
      status TEXT NOT NULL CHECK (
        status IN (
          'reserved',
          'dispatched',
          'completed',
          'failed',
          'interrupted',
          'timed_out',
          'budget_halted'
        )
      ),
      structured_output_json TEXT,
      usage_json TEXT,
      cost_usd REAL CHECK (cost_usd IS NULL OR cost_usd >= 0),
      duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
      pricing_source TEXT NOT NULL DEFAULT 'unknown' CHECK (
        pricing_source IN ('provider_reported', 'tariff_estimate', 'unknown')
      ),
      settled_at_ms INTEGER CHECK (settled_at_ms IS NULL OR settled_at_ms >= 0),
      error_message TEXT,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_dispatch_outbox_by_correlation
    ON factory_dispatch_outbox (correlation_id, created_at_ms)
  `;

  yield* sql`
    CREATE INDEX factory_dispatch_outbox_by_status
    ON factory_dispatch_outbox (status, updated_at_ms)
  `;
});

const migration0004ApprovalWakeups = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_approval_wakeups (
      wakeup_id TEXT PRIMARY KEY CHECK (length(trim(wakeup_id)) > 0),
      decision_id TEXT NOT NULL UNIQUE CHECK (length(trim(decision_id)) > 0),
      correlation_id TEXT NOT NULL CHECK (length(trim(correlation_id)) > 0),
      interpreted_run_id TEXT NOT NULL CHECK (length(trim(interpreted_run_id)) > 0),
      gate_id TEXT NOT NULL CHECK (length(trim(gate_id)) > 0),
      intent_revision INTEGER NOT NULL CHECK (intent_revision >= 0),
      status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'completed', 'failed')),
      claimed_by TEXT,
      claimed_at_ms INTEGER CHECK (claimed_at_ms IS NULL OR claimed_at_ms >= 0),
      completed_at_ms INTEGER CHECK (completed_at_ms IS NULL OR completed_at_ms >= 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_approval_wakeups_by_status
    ON factory_approval_wakeups (status, created_at_ms)
  `;
});

const migration0005RevertOperations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_revert_operations (
      revert_id TEXT PRIMARY KEY CHECK (length(trim(revert_id)) > 0),
      source_correlation_id TEXT NOT NULL CHECK (length(trim(source_correlation_id)) > 0),
      source_pr_number INTEGER CHECK (source_pr_number IS NULL OR source_pr_number >= 1),
      source_merge_sha TEXT NOT NULL CHECK (length(trim(source_merge_sha)) > 0),
      source_merge_method TEXT NOT NULL CHECK (source_merge_method IN ('merge', 'squash', 'rebase')),
      pre_run_tree_sha TEXT,
      revert_branch TEXT NOT NULL CHECK (length(trim(revert_branch)) > 0),
      revert_commit_sha TEXT,
      revert_pr_number INTEGER CHECK (revert_pr_number IS NULL OR revert_pr_number >= 1),
      revert_pr_url TEXT,
      post_revert_tree_sha TEXT,
      exact_tree_match INTEGER CHECK (exact_tree_match IS NULL OR exact_tree_match IN (0, 1)),
      status TEXT NOT NULL CHECK (
        status IN (
          'planned',
          'checking',
          'pr_opened',
          'merged',
          'verified_restored',
          'conflict_parked',
          'failed'
        )
      ),
      actor_id TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
      reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
      error_message TEXT,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      completed_at_ms INTEGER CHECK (completed_at_ms IS NULL OR completed_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_revert_operations_by_source
    ON factory_revert_operations (source_correlation_id, created_at_ms)
  `;
});

const migration0006CorrelationRepoBindingAndWakeupAttempts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN repo TEXT`;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN repo_path TEXT`;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN worktree_root TEXT`;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN base_branch TEXT`;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN workspace_path TEXT`;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN base_sha TEXT`;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN source_landed_shas_json TEXT`;
  yield* sql`
    ALTER TABLE factory_approval_wakeups
    ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0)
  `;
  yield* sql`ALTER TABLE factory_approval_wakeups ADD COLUMN last_error TEXT`;
});

const FACTORY_EXECUTION_MIGRATIONS = {
  "1_ExecutionCorrelations": migration0001ExecutionCorrelations,
  "2_CandidateManifests": migration0002CandidateManifests,
  "3_DispatchOutbox": migration0003DispatchOutbox,
  "4_ApprovalWakeups": migration0004ApprovalWakeups,
  "5_RevertOperations": migration0005RevertOperations,
  "6_CorrelationRepoBindingAndWakeupAttempts": migration0006CorrelationRepoBindingAndWakeupAttempts,
};

const loader = Migrator.fromRecord(FACTORY_EXECUTION_MIGRATIONS);

const LATEST_EXECUTION_MIGRATION_ID = Math.max(
  ...Object.keys(FACTORY_EXECUTION_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingFactoryExecutionMigrations = Effect.fn(
  "ExecutionMigrations.hasPendingFactoryExecutionMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FACTORY_EXECUTION_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_execution_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_EXECUTION_MIGRATION_ID;
});

export const runFactoryExecutionMigrations = Effect.fn(
  "ExecutionMigrations.runFactoryExecutionMigrations",
)(function* () {
  if (!(yield* hasPendingFactoryExecutionMigrations())) return [];
  return yield* run({ loader, table: FACTORY_EXECUTION_MIGRATIONS_TABLE });
});
