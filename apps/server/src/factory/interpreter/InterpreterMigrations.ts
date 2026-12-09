import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent Milestone D Builder 2 SQLite migration ledger (`factory_interpreter_sql_migrations`):
 * - `1_InterpreterRuns`: `factory_interpreter_runs` pinning `(workflow_id, version, canonical_sha256, template_pins_json)`
 * - `2_InterpreterExecutionState`: `factory_interpreter_step_budgets`, `factory_interpreter_fanout_joins`, `factory_dry_run_records`
 */
export const INTERPRETER_MIGRATIONS_TABLE = "factory_interpreter_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_interpreter_runs (
      run_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(run_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      workflow_id TEXT NOT NULL CHECK (length(trim(workflow_id)) > 0),
      version INTEGER NOT NULL CHECK (version >= 1),
      canonical_sha256 TEXT NOT NULL CHECK (length(canonical_sha256) = 64),
      template_pins_json TEXT NOT NULL CHECK (json_valid(template_pins_json)),
      node_ids_json TEXT NOT NULL CHECK (json_valid(node_ids_json)),
      definition_snapshot_json TEXT NOT NULL CHECK (json_valid(definition_snapshot_json)),
      input_json TEXT NOT NULL CHECK (json_valid(input_json)),
      idempotency_key TEXT NOT NULL UNIQUE CHECK (length(trim(idempotency_key)) > 0),
      status TEXT NOT NULL CHECK (
        status IN ('running', 'waiting_approval', 'completed', 'failed', 'budget_exceeded', 'cancelled')
      ),
      current_node_id TEXT CHECK (current_node_id IS NULL OR length(trim(current_node_id)) > 0),
      completed_node_ids_json TEXT NOT NULL CHECK (json_valid(completed_node_ids_json)),
      execution_context_json TEXT NOT NULL CHECK (json_valid(execution_context_json)),
      pending_decision_id TEXT CHECK (
        pending_decision_id IS NULL OR length(trim(pending_decision_id)) > 0
      ),
      failure_reason TEXT,
      pinned_at_ms INTEGER NOT NULL CHECK (pinned_at_ms >= 0),
      started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_interpreter_runs_by_workflow
    ON factory_interpreter_runs (project_id, workflow_id, version)
  `;

  yield* sql`
    CREATE INDEX factory_interpreter_runs_by_status
    ON factory_interpreter_runs (status, updated_at_ms)
  `;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_interpreter_step_budgets (
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      node_id TEXT NOT NULL CHECK (length(trim(node_id)) > 0),
      max_turns INTEGER NOT NULL CHECK (max_turns >= 1),
      max_duration_ms INTEGER NOT NULL CHECK (max_duration_ms >= 1),
      max_cost_usd REAL NOT NULL CHECK (max_cost_usd >= 0),
      turns_used INTEGER NOT NULL DEFAULT 0 CHECK (turns_used >= 0),
      duration_ms_used INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms_used >= 0),
      cost_usd_used REAL NOT NULL DEFAULT 0 CHECK (cost_usd_used >= 0),
      exceeded_reason TEXT CHECK (
        exceeded_reason IS NULL
        OR exceeded_reason IN ('max_turns', 'max_duration_ms', 'max_cost_usd')
      ),
      exceeded_event_json TEXT CHECK (
        exceeded_event_json IS NULL OR json_valid(exceeded_event_json)
      ),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (run_id, node_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_interpreter_step_budgets_by_run
    ON factory_interpreter_step_budgets (run_id)
  `;

  yield* sql`
    CREATE TABLE factory_interpreter_fanout_joins (
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      fanout_node_id TEXT NOT NULL CHECK (length(trim(fanout_node_id)) > 0),
      join_node_id TEXT NOT NULL CHECK (length(trim(join_node_id)) > 0),
      max_branches INTEGER NOT NULL CHECK (max_branches >= 1),
      max_concurrency INTEGER NOT NULL CHECK (max_concurrency >= 1),
      join_policy TEXT NOT NULL CHECK (join_policy IN ('all', 'fail_fast')),
      branch_states_json TEXT NOT NULL CHECK (json_valid(branch_states_json)),
      status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
      started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
      completed_at_ms INTEGER CHECK (completed_at_ms IS NULL OR completed_at_ms >= 0),
      PRIMARY KEY (run_id, fanout_node_id, join_node_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_interpreter_fanout_joins_by_run
    ON factory_interpreter_fanout_joins (run_id)
  `;

  yield* sql`
    CREATE TABLE factory_dry_run_records (
      dry_run_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(dry_run_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      workflow_id TEXT NOT NULL CHECK (length(trim(workflow_id)) > 0),
      target_kind TEXT NOT NULL CHECK (target_kind IN ('draft', 'version')),
      target_ref TEXT NOT NULL CHECK (length(trim(target_ref)) > 0),
      status TEXT NOT NULL CHECK (status IN ('passed', 'failed')),
      sandbox_isolation_verified INTEGER NOT NULL CHECK (sandbox_isolation_verified IN (0, 1)),
      blocked_egress_attempts INTEGER NOT NULL DEFAULT 0 CHECK (blocked_egress_attempts >= 0),
      report_json TEXT NOT NULL CHECK (json_valid(report_json)),
      started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
      completed_at_ms INTEGER NOT NULL CHECK (completed_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_dry_run_records_by_workflow
    ON factory_dry_run_records (project_id, workflow_id, started_at_ms)
  `;
});

const INTERPRETER_MIGRATIONS = {
  "1_InterpreterRuns": migration0001,
  "2_InterpreterExecutionState": migration0002,
};

const loader = Migrator.fromRecord(INTERPRETER_MIGRATIONS);

const LATEST_INTERPRETER_MIGRATION_ID = Math.max(
  ...Object.keys(INTERPRETER_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

/**
 * Read-only check for pending `factory_interpreter_sql_migrations`.
 * Safe to invoke under `PRAGMA query_only = ON` without taking a write lock.
 */
export const hasPendingInterpreterMigrations = Effect.fn(
  "InterpreterMigrations.hasPendingInterpreterMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${INTERPRETER_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_interpreter_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_INTERPRETER_MIGRATION_ID;
});

/** Runs pending Milestone D Builder 2 interpreter migrations into `factory_interpreter_sql_migrations`. */
export const runInterpreterMigrations = Effect.fn("InterpreterMigrations.runInterpreterMigrations")(
  function* () {
    if (!(yield* hasPendingInterpreterMigrations())) return [];
    return yield* run({ loader, table: INTERPRETER_MIGRATIONS_TABLE });
  },
);
