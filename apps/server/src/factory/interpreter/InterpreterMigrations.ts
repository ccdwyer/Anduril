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

// The interpreter appends completed node IDs in execution order. A count per
// checkpoint references that immutable prefix without copying an entire graph
// on every step. Existing runs have only their last known state at upgrade.
const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE factory_interpreter_checkpoints (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES factory_interpreter_runs(run_id) ON DELETE CASCADE,
    at_ms INTEGER NOT NULL,
    status TEXT NOT NULL,
    node_id TEXT,
    completed_count INTEGER NOT NULL
  )`;
  yield* sql`CREATE INDEX factory_interpreter_checkpoints_by_run ON factory_interpreter_checkpoints(run_id,seq)`;
  yield* sql`INSERT INTO factory_interpreter_checkpoints (run_id,at_ms,status,node_id,completed_count)
    SELECT run_id,updated_at_ms,status,current_node_id,json_array_length(completed_node_ids_json)
    FROM factory_interpreter_runs`;
  yield* sql`CREATE TRIGGER factory_interpreter_initial_checkpoint AFTER INSERT ON factory_interpreter_runs
    BEGIN
      INSERT INTO factory_interpreter_checkpoints (run_id,at_ms,status,node_id,completed_count)
      VALUES (NEW.run_id,NEW.updated_at_ms,NEW.status,NEW.current_node_id,json_array_length(NEW.completed_node_ids_json));
    END`;
  yield* sql`CREATE TRIGGER factory_interpreter_next_checkpoint AFTER UPDATE ON factory_interpreter_runs
    WHEN NEW.status IS NOT OLD.status OR NEW.current_node_id IS NOT OLD.current_node_id
      OR NEW.completed_node_ids_json IS NOT OLD.completed_node_ids_json
    BEGIN
      INSERT INTO factory_interpreter_checkpoints (run_id,at_ms,status,node_id,completed_count)
      VALUES (NEW.run_id,NEW.updated_at_ms,NEW.status,NEW.current_node_id,json_array_length(NEW.completed_node_ids_json));
    END`;
});

// Each checkpoint and its notification intents commit together. Configuration
// changes create a new generation so an old intent cannot change destination.
const migration0004 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE factory_notification_policies (
    seq INTEGER PRIMARY KEY, project_id TEXT NOT NULL, actor TEXT NOT NULL, at_ms INTEGER NOT NULL,
    enabled INTEGER NOT NULL, rules_json TEXT NOT NULL CHECK(json_valid(rules_json))
  )`;
  yield* sql`CREATE INDEX factory_notification_policy_project ON factory_notification_policies(project_id,seq)`;
  yield* sql`CREATE TABLE factory_notification_events (
    seq INTEGER PRIMARY KEY, policy_seq INTEGER NOT NULL REFERENCES factory_notification_policies(seq),
    project_id TEXT NOT NULL, run_id TEXT NOT NULL, workflow_id TEXT NOT NULL, node_id TEXT,
    target TEXT NOT NULL, fingerprint TEXT NOT NULL, event TEXT NOT NULL, checkpoint INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', at_ms INTEGER NOT NULL, attempted_ms INTEGER,
    UNIQUE(checkpoint,target,event)
  )`;
  yield* sql`CREATE INDEX factory_notification_queue ON factory_notification_events(state,seq)`;
  yield* sql`CREATE INDEX factory_notification_project ON factory_notification_events(project_id, seq)`;
  yield* sql`CREATE TRIGGER factory_notifications_for_checkpoint AFTER INSERT ON factory_interpreter_checkpoints
    BEGIN
      INSERT OR IGNORE INTO factory_notification_events
        (policy_seq,project_id,run_id,workflow_id,node_id,target,fingerprint,event,checkpoint,at_ms)
      SELECT p.seq,r.project_id,r.run_id,r.workflow_id,NEW.node_id,
        rule.value->>'target',rule.value->>'fingerprint',rule.value->>'trigger',NEW.seq,NEW.at_ms
      FROM factory_interpreter_runs r
      JOIN factory_notification_policies p ON p.seq=(
        SELECT MAX(seq) FROM factory_notification_policies WHERE project_id=r.project_id
      )
      JOIN json_each(p.rules_json) rule
      WHERE r.run_id=NEW.run_id AND p.enabled=1 AND rule.value->>'enabled'=1
        AND (rule.value->>'workflowId' IS NULL OR rule.value->>'workflowId'=r.workflow_id)
        AND (rule.value->>'nodeId' IS NULL OR rule.value->>'nodeId'=NEW.node_id)
        AND rule.value->>'trigger'=CASE NEW.status
          WHEN 'waiting_approval' THEN 'needs_attention'
          WHEN 'failed' THEN 'blocked' WHEN 'budget_exceeded' THEN 'blocked'
          WHEN 'completed' THEN 'done'
          WHEN 'running' THEN CASE WHEN NEW.node_id IS NOT NULL AND NEW.node_id IS NOT (
            SELECT node_id FROM factory_interpreter_checkpoints
            WHERE run_id=NEW.run_id AND seq<NEW.seq ORDER BY seq DESC LIMIT 1
          ) THEN 'lane_entered' END
        END;
    END`;
});

const migration0005 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_notification_policies ADD COLUMN access_retry_at_ms INTEGER`;
});

const migration0006 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE factory_interpreter_local_actions (
    run_id TEXT NOT NULL REFERENCES factory_interpreter_runs(run_id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
    PRIMARY KEY (run_id, node_id)
  ) WITHOUT ROWID`;
});

// Budget breaches and blocked verifications have no interpreter checkpoint. Each alert row queues
// its deliveries with checkpoint = -seq, which no real (positive) checkpoint can collide with.
const migration0007 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE factory_operator_alerts (
    seq INTEGER PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
    reason TEXT NOT NULL, request_id TEXT, run_id TEXT, repeated INTEGER NOT NULL DEFAULT 0,
    delivery TEXT NOT NULL, at_ms INTEGER NOT NULL
  )`;
  yield* sql`CREATE INDEX factory_operator_alert_subject
    ON factory_operator_alerts(project_id, kind, subject, reason)`;
  yield* sql`CREATE INDEX factory_operator_alert_project ON factory_operator_alerts(project_id, seq)`;
});

const INTERPRETER_MIGRATIONS = {
  "1_InterpreterRuns": migration0001,
  "2_InterpreterExecutionState": migration0002,
  "3_RunCheckpoints": migration0003,
  "4_WorkflowNotifications": migration0004,
  "5_NotificationAccessRetry": migration0005,
  "6_LocalActionReceipts": migration0006,
  "7_OperatorAlerts": migration0007,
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
