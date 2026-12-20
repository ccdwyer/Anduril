import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent SQLite migration ledger for C2-9 / C2-10 / C2-11 / C2-12 workflow composition:
 * version-pinned child `Call`, detached `Send Task` with `UNIQUE(dedup_key)`, cross-child
 * interactive slot handoffs/transfers, and independent per-task budgets.
 */
const MIGRATIONS_TABLE = "factory_workflow_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_workflow_calls (
      edge_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(edge_id)) > 0),
      parent_run_id TEXT NOT NULL CHECK (length(trim(parent_run_id)) > 0),
      parent_step_id TEXT NOT NULL CHECK (length(trim(parent_step_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      child_run_id TEXT NOT NULL CHECK (length(trim(child_run_id)) > 0),
      child_workflow_name TEXT NOT NULL CHECK (length(trim(child_workflow_name)) > 0),
      child_version INTEGER NOT NULL CHECK (child_version >= 1),
      idempotency_key TEXT NOT NULL UNIQUE CHECK (length(trim(idempotency_key)) > 0),
      input_json TEXT NOT NULL CHECK (json_valid(input_json)),
      output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
      timeout_ms INTEGER NOT NULL CHECK (timeout_ms >= 1),
      slot_handoff TEXT NOT NULL CHECK (
        slot_handoff IN ('none', 'release_before_call', 'transfer_to_child')
      ),
      slot_id TEXT CHECK (slot_id IS NULL OR length(trim(slot_id)) > 0),
      slot_transferred INTEGER NOT NULL DEFAULT 0 CHECK (slot_transferred IN (0, 1)),
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'running', 'completed', 'failed', 'cancelled', 'timed_out')
      ),
      error_message TEXT,
      started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
      ended_at_ms INTEGER CHECK (ended_at_ms IS NULL OR ended_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_workflow_calls_by_parent
    ON factory_workflow_calls (parent_run_id, started_at_ms)
  `;

  yield* sql`
    CREATE INDEX factory_workflow_calls_by_child
    ON factory_workflow_calls (child_run_id)
  `;

  yield* sql`
    CREATE INDEX factory_workflow_calls_by_project
    ON factory_workflow_calls (project_id)
  `;

  yield* sql`
    CREATE TABLE factory_workflow_detached_tasks (
      task_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(task_id)) > 0),
      edge_id TEXT NOT NULL UNIQUE CHECK (length(trim(edge_id)) > 0),
      parent_run_id TEXT NOT NULL CHECK (length(trim(parent_run_id)) > 0),
      parent_step_id TEXT NOT NULL CHECK (length(trim(parent_step_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      parent_correlation_id TEXT NOT NULL CHECK (length(trim(parent_correlation_id)) > 0),
      dedup_key TEXT NOT NULL UNIQUE CHECK (length(trim(dedup_key)) > 0),
      child_run_id TEXT NOT NULL UNIQUE CHECK (length(trim(child_run_id)) > 0),
      target_workflow_name TEXT NOT NULL CHECK (length(trim(target_workflow_name)) > 0),
      target_version INTEGER NOT NULL CHECK (target_version >= 1),
      input_json TEXT NOT NULL CHECK (json_valid(input_json)),
      cancellation_policy TEXT NOT NULL CHECK (
        cancellation_policy IN ('independent', 'cancel_with_parent')
      ),
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'running', 'completed', 'failed', 'cancelled', 'timed_out')
      ),
      error_message TEXT,
      started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
      ended_at_ms INTEGER CHECK (ended_at_ms IS NULL OR ended_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_workflow_detached_tasks_by_parent
    ON factory_workflow_detached_tasks (parent_run_id, started_at_ms)
  `;

  yield* sql`
    CREATE INDEX factory_workflow_detached_tasks_by_project
    ON factory_workflow_detached_tasks (project_id)
  `;

  yield* sql`
    CREATE INDEX factory_workflow_detached_tasks_by_correlation
    ON factory_workflow_detached_tasks (parent_correlation_id)
  `;

  yield* sql`
    CREATE TABLE factory_workflow_slot_transfers (
      transfer_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(transfer_id)) > 0),
      edge_id TEXT NOT NULL CHECK (length(trim(edge_id)) > 0),
      slot_id TEXT NOT NULL CHECK (length(trim(slot_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      from_run_id TEXT NOT NULL CHECK (length(trim(from_run_id)) > 0),
      to_run_id TEXT CHECK (to_run_id IS NULL OR length(trim(to_run_id)) > 0),
      handoff_mode TEXT NOT NULL CHECK (
        handoff_mode IN ('release_before_call', 'transfer_to_child')
      ),
      state TEXT NOT NULL CHECK (state IN ('active', 'transferred', 'released')),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      released_at_ms INTEGER CHECK (released_at_ms IS NULL OR released_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_workflow_slot_transfers_by_slot
    ON factory_workflow_slot_transfers (slot_id, state)
  `;

  yield* sql`
    CREATE INDEX factory_workflow_slot_transfers_by_edge
    ON factory_workflow_slot_transfers (edge_id)
  `;

  yield* sql`
    CREATE INDEX factory_workflow_slot_transfers_by_runs
    ON factory_workflow_slot_transfers (from_run_id, to_run_id)
  `;

  yield* sql`
    CREATE TABLE factory_workflow_budgets (
      run_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(run_id)) > 0),
      task_id TEXT NOT NULL UNIQUE CHECK (length(trim(task_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      max_turns INTEGER CHECK (max_turns IS NULL OR max_turns >= 1),
      max_duration_ms INTEGER CHECK (max_duration_ms IS NULL OR max_duration_ms >= 1),
      max_cost_usd REAL CHECK (max_cost_usd IS NULL OR max_cost_usd >= 0),
      turns_used INTEGER NOT NULL DEFAULT 0 CHECK (turns_used >= 0),
      duration_ms_used INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms_used >= 0),
      cost_usd_used REAL NOT NULL DEFAULT 0 CHECK (cost_usd_used >= 0),
      exceeded_reason TEXT CHECK (
        exceeded_reason IS NULL
        OR exceeded_reason IN ('max_turns', 'max_duration_ms', 'max_cost_usd')
      ),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_workflow_budgets_by_project
    ON factory_workflow_budgets (project_id)
  `;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Rebuild factory_workflow_detached_tasks so dedup_key is scoped to (project_id, parent_run_id, dedup_key)
  // instead of globally unique across projects and parents (S2-21).
  yield* sql`
    CREATE TABLE factory_workflow_detached_tasks_v2 (
      task_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(task_id)) > 0),
      edge_id TEXT NOT NULL UNIQUE CHECK (length(trim(edge_id)) > 0),
      parent_run_id TEXT NOT NULL CHECK (length(trim(parent_run_id)) > 0),
      parent_step_id TEXT NOT NULL CHECK (length(trim(parent_step_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      parent_correlation_id TEXT NOT NULL CHECK (length(trim(parent_correlation_id)) > 0),
      dedup_key TEXT NOT NULL CHECK (length(trim(dedup_key)) > 0),
      child_run_id TEXT NOT NULL UNIQUE CHECK (length(trim(child_run_id)) > 0),
      target_workflow_name TEXT NOT NULL CHECK (length(trim(target_workflow_name)) > 0),
      target_version INTEGER NOT NULL CHECK (target_version >= 1),
      input_json TEXT NOT NULL CHECK (json_valid(input_json)),
      cancellation_policy TEXT NOT NULL CHECK (
        cancellation_policy IN ('independent', 'cancel_with_parent')
      ),
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'running', 'completed', 'failed', 'cancelled', 'timed_out')
      ),
      error_message TEXT,
      started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
      ended_at_ms INTEGER CHECK (ended_at_ms IS NULL OR ended_at_ms >= 0),
      UNIQUE (project_id, parent_run_id, dedup_key)
    ) WITHOUT ROWID
  `;

  yield* sql`
    INSERT INTO factory_workflow_detached_tasks_v2 (
      task_id, edge_id, parent_run_id, parent_step_id, project_id,
      parent_correlation_id, dedup_key, child_run_id, target_workflow_name,
      target_version, input_json, cancellation_policy, status, error_message,
      started_at_ms, ended_at_ms
    )
    SELECT
      task_id, edge_id, parent_run_id, parent_step_id, project_id,
      parent_correlation_id, dedup_key, child_run_id, target_workflow_name,
      target_version, input_json, cancellation_policy, status, error_message,
      started_at_ms, ended_at_ms
    FROM factory_workflow_detached_tasks
  `;

  yield* sql`DROP TABLE factory_workflow_detached_tasks`;
  yield* sql`ALTER TABLE factory_workflow_detached_tasks_v2 RENAME TO factory_workflow_detached_tasks`;

  yield* sql`
    CREATE INDEX factory_workflow_detached_tasks_by_parent
    ON factory_workflow_detached_tasks (parent_run_id, started_at_ms)
  `;

  yield* sql`
    CREATE INDEX factory_workflow_detached_tasks_by_project
    ON factory_workflow_detached_tasks (project_id)
  `;

  yield* sql`
    CREATE INDEX factory_workflow_detached_tasks_by_correlation
    ON factory_workflow_detached_tasks (parent_correlation_id)
  `;

  // Durable workflow starter deduplication and run ledger surviving process restarts (S2-12).
  yield* sql`
    CREATE TABLE factory_workflow_starter_runs (
      run_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(run_id)) > 0),
      workflow_name TEXT NOT NULL CHECK (length(trim(workflow_name)) > 0),
      version INTEGER NOT NULL CHECK (version >= 1),
      idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) > 0),
      project_id TEXT,
      parent_run_id TEXT,
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'running', 'completed', 'failed', 'cancelled', 'timed_out')
      ),
      output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
      error_message TEXT,
      started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
      ended_at_ms INTEGER CHECK (ended_at_ms IS NULL OR ended_at_ms >= 0),
      UNIQUE (workflow_name, idempotency_key)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_workflow_starter_runs_by_project
    ON factory_workflow_starter_runs (project_id)
  `;

  yield* sql`
    CREATE INDEX factory_workflow_starter_runs_by_parent
    ON factory_workflow_starter_runs (parent_run_id)
  `;
});

const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_workflow_starter_runs ADD COLUMN admission_digest TEXT`;
});

const WORKFLOW_COMPOSITION_MIGRATIONS = {
  "1_FactoryWorkflowComposition": migration0001,
  "2_FactoryWorkflowDurability": migration0002,
  "3_FactoryWorkflowAdmissionDigest": migration0003,
  "4_StarterByKey": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE INDEX factory_workflow_starter_by_key
      ON factory_workflow_starter_runs(idempotency_key, project_id)`;
  }),
};

const loader = Migrator.fromRecord(WORKFLOW_COMPOSITION_MIGRATIONS);

const LATEST_WORKFLOW_MIGRATION_ID = Math.max(
  ...Object.keys(WORKFLOW_COMPOSITION_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingWorkflowCompositionMigrations = Effect.fn(
  "WorkflowCompositionMigrations.hasPendingWorkflowCompositionMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_workflow_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_WORKFLOW_MIGRATION_ID;
});

export const runWorkflowCompositionMigrations = Effect.fn(
  "WorkflowCompositionMigrations.runWorkflowCompositionMigrations",
)(function* () {
  if (!(yield* hasPendingWorkflowCompositionMigrations())) return [];
  return yield* run({ loader, table: MIGRATIONS_TABLE });
});
