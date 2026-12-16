import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent SQLite migration ledger (`factory_evaluation_sql_migrations`) for Milestone F Builder 3
 * (`F-7` matched-case offline evaluation, `F-8` owner review gate, `F-9` single-project canary &
 * automatic rollback, `F-10` post-promotion outcome reporting).
 *
 * `hasPendingEvaluationMigrations` stays strictly read-only so `PRAGMA query_only = ON` never locks.
 */
export const EVALUATION_MIGRATIONS_TABLE = "factory_evaluation_sql_migrations";

const migration0001OfflineEvaluations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_offline_eval_runs (
      eval_id TEXT PRIMARY KEY CHECK (length(trim(eval_id)) > 0),
      proposal_id TEXT NOT NULL CHECK (length(trim(proposal_id)) > 0),
      split_manifest_id TEXT NOT NULL CHECK (length(trim(split_manifest_id)) > 0),
      matched_case_count INTEGER NOT NULL CHECK (matched_case_count >= 0),
      min_required_cases INTEGER NOT NULL CHECK (min_required_cases >= 1),
      baseline_false_passes INTEGER NOT NULL CHECK (baseline_false_passes >= 0),
      candidate_false_passes INTEGER NOT NULL CHECK (candidate_false_passes >= 0),
      baseline_false_failures INTEGER NOT NULL CHECK (baseline_false_failures >= 0),
      candidate_false_failures INTEGER NOT NULL CHECK (candidate_false_failures >= 0),
      baseline_median_cost_usd REAL NOT NULL CHECK (baseline_median_cost_usd >= 0),
      candidate_median_cost_usd REAL NOT NULL CHECK (candidate_median_cost_usd >= 0),
      verdict TEXT NOT NULL CHECK (
        verdict IN ('pass', 'fail_false_pass_increase', 'fail_regression', 'inconclusive')
      ),
      completed_at_ms INTEGER NOT NULL CHECK (completed_at_ms >= 0)
    )
  `;

  yield* sql`
    CREATE INDEX factory_offline_eval_runs_by_proposal
    ON factory_offline_eval_runs (proposal_id, completed_at_ms, eval_id)
  `;

  yield* sql`
    CREATE TABLE factory_offline_eval_case_pairs (
      eval_id TEXT NOT NULL CHECK (length(trim(eval_id)) > 0),
      case_id TEXT NOT NULL CHECK (length(trim(case_id)) > 0),
      case_diff_json TEXT NOT NULL CHECK (length(case_diff_json) >= 2),
      PRIMARY KEY (eval_id, case_id),
      FOREIGN KEY (eval_id) REFERENCES factory_offline_eval_runs (eval_id) ON DELETE CASCADE
    ) WITHOUT ROWID
  `;
});

const migration0002PromotionsAndCanaries = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_proposal_owner_decisions (
      decision_id TEXT PRIMARY KEY CHECK (length(trim(decision_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      proposal_id TEXT NOT NULL CHECK (length(trim(proposal_id)) > 0),
      eval_id TEXT NOT NULL CHECK (length(trim(eval_id)) > 0),
      owner_id TEXT NOT NULL CHECK (length(trim(owner_id)) > 0),
      decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
      allowed_scope TEXT NOT NULL CHECK (
        allowed_scope IN ('single_project', 'cross_project_sanitized')
      ),
      rationale TEXT NOT NULL CHECK (length(trim(rationale)) > 0),
      decided_at_ms INTEGER NOT NULL CHECK (decided_at_ms >= 0)
    )
  `;

  yield* sql`
    CREATE INDEX factory_proposal_owner_decisions_by_proposal
    ON factory_proposal_owner_decisions (proposal_id, decided_at_ms, decision_id)
  `;

  yield* sql`
    CREATE TRIGGER factory_proposal_owner_decisions_no_update
    BEFORE UPDATE ON factory_proposal_owner_decisions
    BEGIN
      SELECT RAISE(ABORT, 'Owner proposal decisions are immutable');
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_proposal_owner_decisions_no_delete
    BEFORE DELETE ON factory_proposal_owner_decisions
    BEGIN
      SELECT RAISE(ABORT, 'Owner proposal decisions cannot be deleted');
    END
  `;

  yield* sql`
    CREATE TABLE factory_canary_rollouts (
      rollout_id TEXT PRIMARY KEY CHECK (length(trim(rollout_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      proposal_id TEXT NOT NULL CHECK (length(trim(proposal_id)) > 0),
      canary_project_id TEXT NOT NULL CHECK (length(trim(canary_project_id)) > 0),
      target_kind TEXT NOT NULL CHECK (
        target_kind IN ('prompt_template', 'workflow_default', 'verifier_fixture')
      ),
      target_ref TEXT NOT NULL CHECK (length(trim(target_ref)) > 0),
      candidate_version INTEGER NOT NULL CHECK (candidate_version >= 1),
      candidate_content_sha256 TEXT NOT NULL CHECK (length(candidate_content_sha256) = 64),
      status TEXT NOT NULL CHECK (
        status IN ('active', 'promoted', 'auto_rolled_back', 'manual_rolled_back')
      ),
      rollback_pointer_json TEXT NOT NULL CHECK (length(rollback_pointer_json) >= 2),
      false_pass_count INTEGER NOT NULL DEFAULT 0 CHECK (false_pass_count >= 0),
      run_count INTEGER NOT NULL DEFAULT 0 CHECK (run_count >= 0),
      rollback_reason TEXT,
      started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
      ended_at_ms INTEGER CHECK (ended_at_ms IS NULL OR ended_at_ms >= 0)
    )
  `;

  yield* sql`
    CREATE INDEX factory_canary_rollouts_by_override_target
    ON factory_canary_rollouts (canary_project_id, target_kind, target_ref, started_at_ms)
  `;

  yield* sql`
    CREATE INDEX factory_canary_rollouts_by_proposal
    ON factory_canary_rollouts (proposal_id, started_at_ms)
  `;

  yield* sql`
    CREATE TRIGGER factory_canary_rollouts_immutable_rollback_pointer
    BEFORE UPDATE ON factory_canary_rollouts
    WHEN NEW.rollback_pointer_json IS NOT OLD.rollback_pointer_json
    BEGIN
      SELECT RAISE(ABORT, 'rollback_pointer_json is immutable after insert');
    END
  `;

  yield* sql`
    CREATE TABLE factory_canary_verdicts (
      verdict_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      rollout_id TEXT NOT NULL CHECK (length(trim(rollout_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      is_false_pass INTEGER NOT NULL CHECK (is_false_pass IN (0, 1)),
      is_false_failure INTEGER NOT NULL DEFAULT 0 CHECK (is_false_failure IN (0, 1)),
      cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
      failure_signature_recurred INTEGER NOT NULL DEFAULT 0 CHECK (
        failure_signature_recurred IN (0, 1)
      ),
      recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0),
      FOREIGN KEY (rollout_id) REFERENCES factory_canary_rollouts (rollout_id)
    )
  `;

  yield* sql`
    CREATE INDEX factory_canary_verdicts_by_rollout
    ON factory_canary_verdicts (rollout_id, verdict_seq)
  `;

  yield* sql`
    CREATE TABLE factory_promotion_outcome_reports (
      report_id TEXT PRIMARY KEY CHECK (length(trim(report_id)) > 0),
      proposal_id TEXT NOT NULL CHECK (length(trim(proposal_id)) > 0),
      rollout_id TEXT NOT NULL CHECK (length(trim(rollout_id)) > 0),
      baseline_run_count INTEGER NOT NULL CHECK (baseline_run_count >= 0),
      promoted_run_count INTEGER NOT NULL CHECK (promoted_run_count >= 0),
      baseline_recurrence_rate REAL NOT NULL CHECK (baseline_recurrence_rate >= 0),
      promoted_recurrence_rate REAL NOT NULL CHECK (promoted_recurrence_rate >= 0),
      baseline_false_passes INTEGER NOT NULL CHECK (baseline_false_passes >= 0),
      promoted_false_passes INTEGER NOT NULL CHECK (promoted_false_passes >= 0),
      baseline_false_failures INTEGER NOT NULL CHECK (baseline_false_failures >= 0),
      promoted_false_failures INTEGER NOT NULL CHECK (promoted_false_failures >= 0),
      baseline_mean_cost_usd REAL NOT NULL CHECK (baseline_mean_cost_usd >= 0),
      promoted_mean_cost_usd REAL NOT NULL CHECK (promoted_mean_cost_usd >= 0),
      generated_at_ms INTEGER NOT NULL CHECK (generated_at_ms >= 0)
    )
  `;

  yield* sql`
    CREATE INDEX factory_promotion_outcome_reports_by_rollout
    ON factory_promotion_outcome_reports (proposal_id, rollout_id, generated_at_ms)
  `;
});

const migration0003ActiveCanaryUniqueness = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // S4-17: Prevent concurrent active canaries targeting the same (canary_project_id, target_kind, target_ref).
  yield* sql`
    CREATE UNIQUE INDEX factory_canary_rollouts_unique_active_target
    ON factory_canary_rollouts (canary_project_id, target_kind, target_ref)
    WHERE status = 'active'
  `;
});

const migration0004ReplayIntegrity = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The verdict CHECK must allow 'invalid', so the runs table is rebuilt. The case pairs are
  // rebuilt first against the new table: dropping the old parent would cascade-delete them.
  yield* sql`
    CREATE TABLE factory_offline_eval_runs_v4 (
      eval_id TEXT PRIMARY KEY CHECK (length(trim(eval_id)) > 0),
      proposal_id TEXT NOT NULL CHECK (length(trim(proposal_id)) > 0),
      split_manifest_id TEXT NOT NULL CHECK (length(trim(split_manifest_id)) > 0),
      matched_case_count INTEGER NOT NULL CHECK (matched_case_count >= 0),
      min_required_cases INTEGER NOT NULL CHECK (min_required_cases >= 1),
      baseline_false_passes INTEGER NOT NULL CHECK (baseline_false_passes >= 0),
      candidate_false_passes INTEGER NOT NULL CHECK (candidate_false_passes >= 0),
      baseline_false_failures INTEGER NOT NULL CHECK (baseline_false_failures >= 0),
      candidate_false_failures INTEGER NOT NULL CHECK (candidate_false_failures >= 0),
      baseline_median_cost_usd REAL NOT NULL CHECK (baseline_median_cost_usd >= 0),
      candidate_median_cost_usd REAL NOT NULL CHECK (candidate_median_cost_usd >= 0),
      verdict TEXT NOT NULL CHECK (
        verdict IN ('pass', 'fail_false_pass_increase', 'fail_regression', 'inconclusive', 'invalid')
      ),
      completed_at_ms INTEGER NOT NULL CHECK (completed_at_ms >= 0),
      case_set_sha256 TEXT CHECK (case_set_sha256 IS NULL OR length(case_set_sha256) = 64),
      invalid_reasons_json TEXT CHECK (
        invalid_reasons_json IS NULL
        OR (json_valid(invalid_reasons_json) AND json_type(invalid_reasons_json) = 'array')
      ),
      CHECK ((verdict = 'invalid') = (invalid_reasons_json IS NOT NULL))
    )
  `;
  yield* sql`
    INSERT INTO factory_offline_eval_runs_v4 (
      rowid, eval_id, proposal_id, split_manifest_id, matched_case_count, min_required_cases,
      baseline_false_passes, candidate_false_passes, baseline_false_failures,
      candidate_false_failures, baseline_median_cost_usd, candidate_median_cost_usd,
      verdict, completed_at_ms
    )
    SELECT
      rowid, eval_id, proposal_id, split_manifest_id, matched_case_count, min_required_cases,
      baseline_false_passes, candidate_false_passes, baseline_false_failures,
      candidate_false_failures, baseline_median_cost_usd, candidate_median_cost_usd,
      verdict, completed_at_ms
    FROM factory_offline_eval_runs
  `;
  yield* sql`
    CREATE TABLE factory_offline_eval_case_pairs_v4 (
      eval_id TEXT NOT NULL CHECK (length(trim(eval_id)) > 0),
      case_id TEXT NOT NULL CHECK (length(trim(case_id)) > 0),
      case_diff_json TEXT NOT NULL CHECK (length(case_diff_json) >= 2),
      PRIMARY KEY (eval_id, case_id),
      FOREIGN KEY (eval_id) REFERENCES factory_offline_eval_runs_v4 (eval_id) ON DELETE CASCADE
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO factory_offline_eval_case_pairs_v4 (eval_id, case_id, case_diff_json)
    SELECT eval_id, case_id, case_diff_json FROM factory_offline_eval_case_pairs
  `;
  yield* sql`DROP TABLE factory_offline_eval_case_pairs`;
  yield* sql`DROP TABLE factory_offline_eval_runs`;
  // Renaming the parent also rewrites the child's foreign key to the final name.
  yield* sql`ALTER TABLE factory_offline_eval_runs_v4 RENAME TO factory_offline_eval_runs`;
  yield* sql`
    ALTER TABLE factory_offline_eval_case_pairs_v4 RENAME TO factory_offline_eval_case_pairs
  `;
  yield* sql`
    CREATE INDEX factory_offline_eval_runs_by_proposal
    ON factory_offline_eval_runs (proposal_id, completed_at_ms, eval_id)
  `;
});

const EVALUATION_MIGRATIONS = {
  "1_OfflineEvaluations": migration0001OfflineEvaluations,
  "2_PromotionsAndCanaries": migration0002PromotionsAndCanaries,
  "3_ActiveCanaryUniqueness": migration0003ActiveCanaryUniqueness,
  "4_ReplayIntegrity": migration0004ReplayIntegrity,
};

const loader = Migrator.fromRecord(EVALUATION_MIGRATIONS);

const LATEST_EVALUATION_MIGRATION_ID = Math.max(
  ...Object.keys(EVALUATION_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingEvaluationMigrations = Effect.fn(
  "EvaluationMigrations.hasPendingEvaluationMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${EVALUATION_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_evaluation_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_EVALUATION_MIGRATION_ID;
});

export const runEvaluationMigrations = Effect.fn("EvaluationMigrations.runEvaluationMigrations")(
  function* () {
    if (!(yield* hasPendingEvaluationMigrations())) return [];
    return yield* run({ loader, table: EVALUATION_MIGRATIONS_TABLE });
  },
);
