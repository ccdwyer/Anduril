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

// Settle cancels a run's pending approval wakeup; SQLite cannot widen a CHECK in place.
const migration0026ApprovalWakeupCancelled = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_approval_wakeups_next (
      wakeup_id TEXT PRIMARY KEY CHECK (length(trim(wakeup_id)) > 0),
      decision_id TEXT NOT NULL UNIQUE CHECK (length(trim(decision_id)) > 0),
      correlation_id TEXT NOT NULL CHECK (length(trim(correlation_id)) > 0),
      interpreted_run_id TEXT NOT NULL CHECK (length(trim(interpreted_run_id)) > 0),
      gate_id TEXT NOT NULL CHECK (length(trim(gate_id)) > 0),
      intent_revision INTEGER NOT NULL CHECK (intent_revision >= 0),
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'claimed', 'completed', 'failed', 'cancelled')
      ),
      claimed_by TEXT,
      claimed_at_ms INTEGER CHECK (claimed_at_ms IS NULL OR claimed_at_ms >= 0),
      completed_at_ms INTEGER CHECK (completed_at_ms IS NULL OR completed_at_ms >= 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      last_error TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO factory_approval_wakeups_next (
      wakeup_id, decision_id, correlation_id, interpreted_run_id, gate_id, intent_revision,
      status, claimed_by, claimed_at_ms, completed_at_ms, created_at_ms, attempt_count, last_error
    )
    SELECT wakeup_id, decision_id, correlation_id, interpreted_run_id, gate_id, intent_revision,
      status, claimed_by, claimed_at_ms, completed_at_ms, created_at_ms, attempt_count, last_error
    FROM factory_approval_wakeups
  `;
  yield* sql`DROP TABLE factory_approval_wakeups`;
  yield* sql`ALTER TABLE factory_approval_wakeups_next RENAME TO factory_approval_wakeups`;
  yield* sql`
    CREATE INDEX factory_approval_wakeups_by_status
    ON factory_approval_wakeups (status, created_at_ms)
  `;
});

const migration0007DispatchRecovery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_dispatch_outbox ADD COLUMN project_id TEXT`;
  yield* sql`ALTER TABLE factory_dispatch_outbox ADD COLUMN request_id TEXT`;
  yield* sql`ALTER TABLE factory_dispatch_outbox ADD COLUMN input_digest TEXT`;
  // Existing settled dispatches may already have charged usage. Never debit those again.
  yield* sql`ALTER TABLE factory_dispatch_outbox ADD COLUMN debit_pending INTEGER NOT NULL DEFAULT 0 CHECK (debit_pending IN (0,1))`;
  yield* sql`
    CREATE INDEX factory_dispatch_pending_by_project
    ON factory_dispatch_outbox (project_id, request_id)
    WHERE settled_at_ms IS NULL OR debit_pending = 1
  `;
});

const migration0008CandidateJobs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_candidate_jobs (
      candidate_id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'pending',
      claimed_at_ms INTEGER,
      detail TEXT,
      intent_revision INTEGER
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_candidate_jobs_by_status ON factory_candidate_jobs (status, claimed_at_ms)
  `;
  yield* sql`
    CREATE TRIGGER factory_candidate_manifest_enqueue
    AFTER INSERT ON factory_candidate_manifests
    WHEN NEW.status = 'committed'
    BEGIN
      INSERT INTO factory_candidate_jobs (candidate_id, intent_revision)
      VALUES (NEW.candidate_id, (
        SELECT intent_revision FROM factory_execution_correlations
        WHERE correlation_id = NEW.correlation_id AND project_id = NEW.project_id AND request_id = NEW.request_id
      ));
    END
  `;
});

// Older ledgers can contain duplicate run IDs. Preserve both receipts for review
// while preventing new collisions and still allowing an operator to unbind one.
const migration0009RunOwnership = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TRIGGER factory_run_owner_insert BEFORE INSERT ON factory_execution_correlations
    WHEN NEW.interpreted_run_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM factory_execution_correlations WHERE interpreted_run_id = NEW.interpreted_run_id
    )
    BEGIN SELECT RAISE(ABORT, 'Execution run already bound'); END
  `;
  yield* sql`
    CREATE TRIGGER factory_run_owner_update BEFORE UPDATE OF interpreted_run_id ON factory_execution_correlations
    WHEN NEW.interpreted_run_id IS NOT NULL AND NEW.interpreted_run_id IS NOT OLD.interpreted_run_id
      AND EXISTS (
        SELECT 1 FROM factory_execution_correlations WHERE interpreted_run_id = NEW.interpreted_run_id
      )
    BEGIN SELECT RAISE(ABORT, 'Execution run already bound'); END
  `;
});

const migration0010MemberSettings = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Empty actor_id denotes the shared project default. Principals always have a non-empty ID.
  yield* sql`
    CREATE TABLE factory_member_settings (
      project_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      provider_instance TEXT,
      model TEXT,
      max_cost_usd REAL CHECK (max_cost_usd IS NULL OR (actor_id <> '' AND max_cost_usd >= 0)),
      CHECK ((provider_instance IS NULL) = (model IS NULL)),
      PRIMARY KEY(project_id, actor_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE factory_member_cap_history (
      id INTEGER PRIMARY KEY,
      project_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      changed_by TEXT NOT NULL,
      max_cost_usd REAL,
      changed_at_ms INTEGER NOT NULL
    )
  `;
  // Freeze attribution at reservation, even if a request is later handed to another PM.
  yield* sql`ALTER TABLE factory_dispatch_outbox ADD COLUMN billing_actor_id TEXT`;
  yield* sql`UPDATE factory_dispatch_outbox AS d SET billing_actor_id=(
    SELECT pm_actor_id FROM factory_execution_correlations AS c
    WHERE c.correlation_id=d.correlation_id AND c.project_id=d.project_id AND c.request_id=d.request_id
  ) WHERE d.input_digest IS NOT NULL`;
  yield* sql`CREATE INDEX factory_dispatch_by_member ON factory_dispatch_outbox(project_id,billing_actor_id) WHERE input_digest IS NOT NULL`;
});

const migration0011PendingDelivery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN pending_delivery TEXT
    CHECK (pending_delivery IN ('create', 'merge'))`;
});

const migration0012DispatchTariff = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_dispatch_outbox ADD COLUMN tariff_json TEXT
    CHECK (tariff_json IS NULL OR json_valid(tariff_json))`;
});

const migration0013LandedHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN landed_base_sha TEXT`;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN landed_tree_sha TEXT`;
});

const migration0014RevertHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_revert_operations ADD COLUMN revert_merge_method TEXT
    CHECK (revert_merge_method IN ('squash', 'merge'))`;
  yield* sql`ALTER TABLE factory_revert_operations ADD COLUMN revert_merge_sha TEXT`;
  yield* sql`ALTER TABLE factory_revert_operations ADD COLUMN revert_merge_base_sha TEXT`;
});

const migration0015DispatchReceipt = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Existing ledgers can contain conflicting receipts. Keep them readable during upgrade.
  yield* sql`CREATE INDEX factory_dispatch_by_receipt
    ON factory_dispatch_outbox(thread_id, turn_id) WHERE turn_id IS NOT NULL`;
});

const migration0016PendingMerge = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN pending_merge_method TEXT
    CHECK (pending_merge_method IN ('squash', 'merge'))`;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN pending_merge_base_sha TEXT`;
});

const migration0017PrRepair = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN repair_head_sha TEXT`;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN repair_reason TEXT
    CHECK (repair_reason IN ('changes_requested', 'ci_failed'))`;
});

const migration0018DispatchProvider = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_dispatch_outbox ADD COLUMN provider_instance_id TEXT`;
});

const migration0019PrDecision = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN pr_decision_id TEXT`;
});

const migration0020PrHost = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN pr_host TEXT`;
});

// One row per owner-settled turn: the audit line and the idempotency record.
const migration0021DispatchResolutions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_dispatch_resolutions (
      dispatch_id TEXT PRIMARY KEY CHECK (length(trim(dispatch_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      actor_id TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
      reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
      outcome TEXT NOT NULL CHECK (outcome IN ('settled_estimate', 'released')),
      cost_usd REAL NOT NULL CHECK (cost_usd >= 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    ) WITHOUT ROWID
  `;
});

// A rerun archives the blocked job before the live row becomes the next pending job.
// The trigger refuses to leave the blocked state without that exact archived copy.
const migration0022CandidateJobHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_candidate_job_history (
      history_id INTEGER PRIMARY KEY AUTOINCREMENT,
      candidate_id TEXT NOT NULL CHECK (length(trim(candidate_id)) > 0),
      intent_revision INTEGER,
      status TEXT NOT NULL,
      claimed_at_ms INTEGER,
      detail TEXT,
      rerun_command_id TEXT NOT NULL UNIQUE CHECK (length(trim(rerun_command_id)) > 0),
      rerun_by TEXT NOT NULL CHECK (length(trim(rerun_by)) > 0),
      rerun_at_ms INTEGER NOT NULL CHECK (rerun_at_ms >= 0)
    )
  `;
  yield* sql`
    CREATE INDEX factory_candidate_job_history_by_candidate
    ON factory_candidate_job_history (candidate_id, history_id)
  `;
  yield* sql`
    CREATE TRIGGER factory_candidate_job_history_append_only_update
    BEFORE UPDATE ON factory_candidate_job_history
    BEGIN SELECT RAISE(ABORT, 'candidate job history is append-only'); END
  `;
  yield* sql`
    CREATE TRIGGER factory_candidate_job_history_append_only_delete
    BEFORE DELETE ON factory_candidate_job_history
    BEGIN SELECT RAISE(ABORT, 'candidate job history is append-only'); END
  `;
  yield* sql`
    CREATE TRIGGER factory_candidate_job_rerun_requires_history
    BEFORE UPDATE OF status ON factory_candidate_jobs
    WHEN OLD.status = 'blocked' AND NEW.status <> 'blocked' AND NOT EXISTS (
      SELECT 1 FROM factory_candidate_job_history h
      WHERE h.history_id = (
        SELECT MAX(history_id) FROM factory_candidate_job_history
        WHERE candidate_id = OLD.candidate_id
      )
      AND h.status = 'blocked'
      AND h.intent_revision IS OLD.intent_revision
      AND h.claimed_at_ms IS OLD.claimed_at_ms
      AND h.detail IS OLD.detail
    )
    BEGIN SELECT RAISE(ABORT, 'archive the blocked candidate job before rerunning it'); END
  `;
});

const migration0023RevertCheckSkip = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_revert_operations ADD COLUMN check_skipped_by TEXT`;
  yield* sql`ALTER TABLE factory_revert_operations ADD COLUMN check_skipped_at_ms INTEGER`;
  yield* sql`ALTER TABLE factory_revert_operations ADD COLUMN check_skipped_reason TEXT`;
});

const migration0024PrReviewRequirement = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN required_approvals INTEGER
    CHECK (required_approvals IS NULL OR required_approvals >= 0)`;
  yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN review_requirement TEXT
    CHECK (review_requirement IS NULL OR review_requirement IN ('known', 'unprotected', 'unreadable'))`;
});

const migration0025CandidateJobHistoryPresets = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The verifier preset digests pinned before and after a rerun; earlier rows recorded none.
  yield* sql`ALTER TABLE factory_candidate_job_history ADD COLUMN presets_json TEXT
    CHECK (presets_json IS NULL OR json_valid(presets_json))`;
});

const migration0027VerifyHeadRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The origin of a candidate whose head someone chose instead of a builder turn.
  yield* sql`
    CREATE TABLE factory_verify_head_runs (
      candidate_id TEXT PRIMARY KEY CHECK (length(trim(candidate_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      request_id TEXT NOT NULL UNIQUE CHECK (length(trim(request_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      ref TEXT NOT NULL CHECK (length(trim(ref)) > 0),
      ref_kind TEXT NOT NULL CHECK (ref_kind IN ('commit', 'branch', 'pull_request')),
      head_sha TEXT NOT NULL CHECK (length(trim(head_sha)) > 0),
      base_sha TEXT NOT NULL CHECK (length(trim(base_sha)) > 0),
      pull_request_url TEXT,
      platforms_json TEXT NOT NULL CHECK (json_valid(platforms_json)),
      requested_by TEXT NOT NULL CHECK (length(trim(requested_by)) > 0),
      requested_via TEXT NOT NULL CHECK (requested_via IN ('rpc', 'mcp')),
      command_id TEXT NOT NULL UNIQUE CHECK (length(trim(command_id)) > 0),
      workspace_path TEXT NOT NULL,
      repo_path TEXT NOT NULL,
      workspace_removed_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_verify_head_runs_by_project
    ON factory_verify_head_runs (project_id, created_at_ms)
  `;
});

const migration0028RepairFindings = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Each PR head that drew review or CI findings, per request revision, for the repair limit.
  yield* sql`
    CREATE TABLE factory_repair_findings (
      correlation_id TEXT NOT NULL CHECK (length(trim(correlation_id)) > 0),
      intent_revision INTEGER NOT NULL,
      head_sha TEXT NOT NULL CHECK (length(trim(head_sha)) > 0),
      source TEXT NOT NULL CHECK (source IN ('changes_requested', 'ci_failed')),
      recorded_at_ms INTEGER NOT NULL,
      PRIMARY KEY (correlation_id, intent_revision, head_sha)
    ) WITHOUT ROWID
  `;
});

const migration0029BaselineFindings = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // NULL marks a candidate recorded before baselines were checked.
  yield* sql`
    ALTER TABLE factory_candidate_manifests ADD COLUMN baseline_findings_json TEXT
      CHECK (baseline_findings_json IS NULL OR json_valid(baseline_findings_json))
  `;
});

// Builds are allowed per server and switched per project. Only the owner and administrator RPC writes here.
const migration0030BuildsSwitches = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_builds_switches (
      scope TEXT PRIMARY KEY NOT NULL CHECK (scope = 'server' OR scope LIKE 'project:_%'),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      updated_by TEXT NOT NULL CHECK (length(trim(updated_by)) > 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;
  // Remote jobs cancelled because builds went off, and why. The queue may live in another database.
  yield* sql`
    CREATE TABLE factory_builds_cancelled_jobs (
      job_id TEXT PRIMARY KEY NOT NULL,
      reason TEXT NOT NULL CHECK (reason IN ('pinned_off', 'server_not_allowed', 'project_off')),
      cancelled_at_ms INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
});

const checkComparisons = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE factory_check_comparisons (
    candidate_id TEXT NOT NULL REFERENCES factory_candidate_manifests(candidate_id) ON DELETE CASCADE,
    criterion_id TEXT NOT NULL, verdict_id TEXT NOT NULL, preset TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('comparing','already_true','not_already_true','not_compared')),
    reason TEXT CHECK(reason IN ('build','page','timeout','phone','unavailable')),
    PRIMARY KEY(candidate_id,criterion_id)
  ) WITHOUT ROWID`;
});

const FACTORY_EXECUTION_MIGRATIONS = {
  "1_ExecutionCorrelations": migration0001ExecutionCorrelations,
  "2_CandidateManifests": migration0002CandidateManifests,
  "3_DispatchOutbox": migration0003DispatchOutbox,
  "4_ApprovalWakeups": migration0004ApprovalWakeups,
  "5_RevertOperations": migration0005RevertOperations,
  "6_CorrelationRepoBindingAndWakeupAttempts": migration0006CorrelationRepoBindingAndWakeupAttempts,
  "7_DispatchRecovery": migration0007DispatchRecovery,
  "8_CandidateJobs": migration0008CandidateJobs,
  "9_RunOwnership": migration0009RunOwnership,
  "10_MemberSettings": migration0010MemberSettings,
  "11_PendingDelivery": migration0011PendingDelivery,
  "12_DispatchTariff": migration0012DispatchTariff,
  "13_LandedHistory": migration0013LandedHistory,
  "14_RevertHistory": migration0014RevertHistory,
  "15_DispatchReceipt": migration0015DispatchReceipt,
  "16_PendingMerge": migration0016PendingMerge,
  "17_PrRepair": migration0017PrRepair,
  "18_DispatchProvider": migration0018DispatchProvider,
  "19_PrDecision": migration0019PrDecision,
  "20_PrHost": migration0020PrHost,
  "21_DispatchResolutions": migration0021DispatchResolutions,
  "22_CandidateJobHistory": migration0022CandidateJobHistory,
  "23_RevertCheckSkip": migration0023RevertCheckSkip,
  "24_PrReviewRequirement": migration0024PrReviewRequirement,
  "25_CandidateJobHistoryPresets": migration0025CandidateJobHistoryPresets,
  "26_ApprovalWakeupCancelled": migration0026ApprovalWakeupCancelled,
  "27_VerifyHeadRuns": migration0027VerifyHeadRuns,
  "28_RepairFindings": migration0028RepairFindings,
  "29_BaselineFindings": migration0029BaselineFindings,
  "30_BuildsSwitches": migration0030BuildsSwitches,
  "31_ModelPrices": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_model_prices (
      provider TEXT NOT NULL, model TEXT NOT NULL, input REAL NOT NULL, cached REAL NOT NULL,
      output REAL NOT NULL, override_builtin INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY(provider,model)
    ) WITHOUT ROWID`;
  }),
  "32_LocalDelivery": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN local_delivery TEXT`;
    yield* sql`ALTER TABLE factory_execution_correlations ADD COLUMN local_delivery_issue TEXT`;
  }),
  "33_ProjectChecks": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_project_checks (
 candidate_id TEXT NOT NULL, script TEXT NOT NULL CHECK(script IN ('test','lint','typecheck')),
 command TEXT NOT NULL, head TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
 changed_json TEXT NOT NULL DEFAULT '[]', log TEXT NOT NULL DEFAULT '',
 PRIMARY KEY(candidate_id,script))`;
    yield* sql`CREATE INDEX factory_project_checks_pending ON factory_project_checks(status)`;
  }),
  "34_ProjectJudgment": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_project_admissions (
      request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, revision INTEGER NOT NULL,
      criteria_hash TEXT NOT NULL, base_sha TEXT NOT NULL, plan TEXT NOT NULL
    )`;
    yield* sql`CREATE TABLE factory_project_results (
      candidate_id TEXT PRIMARY KEY, head TEXT NOT NULL, build_id TEXT NOT NULL,
      revision INTEGER NOT NULL, commands TEXT NOT NULL
    )`;
    yield* sql`CREATE TABLE factory_project_judgments (
      decision_id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL UNIQUE, actor TEXT NOT NULL,
      at_ms INTEGER NOT NULL, criteria TEXT NOT NULL
    )`;
  }),
  "35_SecondReviews": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_second_reviews (
 run_id TEXT NOT NULL,node_id TEXT NOT NULL,attempt_id TEXT NOT NULL,head_sha TEXT NOT NULL,
 candidate_id TEXT NOT NULL UNIQUE,status TEXT NOT NULL CHECK(status IN ('opinion','skipped','failed','unknown')),
 text TEXT NOT NULL CHECK(length(text)<=8000), PRIMARY KEY(run_id,node_id,attempt_id,head_sha))`;
  }),
  "36_CheckComparisons": checkComparisons,
  "37_BuilderChoices": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_builder_reports (
      worker_id TEXT PRIMARY KEY, route TEXT NOT NULL, signed_in INTEGER NOT NULL, reported_at_ms INTEGER NOT NULL, renewed_at_ms INTEGER)`;
    yield* sql`CREATE TABLE factory_builder_choices (
      project_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, route TEXT NOT NULL)`;
  }),
  "38_ExecutionByOuterRun": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE INDEX factory_execution_correlations_by_outer_run
      ON factory_execution_correlations(outer_run_id, project_id)`;
  }),
  "39_PendingComparisons": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE INDEX factory_execution_pending_comparisons
      ON factory_execution_correlations(correlation_id)
      WHERE status NOT IN ('cancelled','failed','timed_out','budget_exceeded','superseded','merged')`;
  }),
};

const loader = Migrator.fromRecord(FACTORY_EXECUTION_MIGRATIONS);

export const LATEST_EXECUTION_MIGRATION_ID = Math.max(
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
