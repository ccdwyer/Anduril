// oxlint-disable effecttsgo/node-builtin-import -- Reopen a disposable SQLite ledger on separate connections.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as Ledger from "./ExecutionLedgerStore.ts";
import {
  FACTORY_EXECUTION_MIGRATIONS_TABLE,
  hasPendingFactoryExecutionMigrations,
  runFactoryExecutionMigrations,
} from "./ExecutionMigrations.ts";

describe("ExecutionMigrations", () => {
  it.effect("upgrades 33 without converting existing checks, jobs or admitted requests", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runFactoryExecutionMigrations();
      yield* sql`DROP TABLE factory_project_admissions`;
      yield* sql`DROP TABLE factory_project_results`;
      yield* sql`DROP TABLE factory_project_judgments`;
      yield* sql`DROP TABLE factory_builder_choices`;
      yield* sql`DROP TABLE factory_builder_reports`;
      yield* sql`DROP TABLE factory_check_comparisons`;
      yield* sql`DROP TABLE factory_second_reviews`;
      yield* sql`DROP INDEX factory_execution_pending_comparisons`;
      yield* sql`DROP INDEX factory_execution_correlations_by_outer_run`;
      yield* sql`DELETE FROM factory_execution_sql_migrations WHERE migration_id>=34`;
      yield* sql`INSERT INTO factory_execution_correlations
        (correlation_id,project_id,request_id,status,created_at_ms,updated_at_ms)
        VALUES ('corr','project','request','admitted',1000,1000)`;
      yield* sql`INSERT INTO factory_candidate_jobs(candidate_id,intent_revision) VALUES ('candidate',1)`;
      yield* sql`INSERT INTO factory_project_checks(candidate_id,script,command,head,status)
        VALUES ('candidate','test','npm test','head','passed')`;
      const rows = Effect.gen(function* () {
        return [
          yield* sql`SELECT * FROM factory_execution_correlations`,
          yield* sql`SELECT * FROM factory_candidate_jobs`,
          yield* sql`SELECT * FROM factory_project_checks`,
        ];
      });
      const before = yield* rows;
      assert.deepEqual(yield* runFactoryExecutionMigrations(), [
        [34, "ProjectJudgment"],
        [35, "SecondReviews"],
        [36, "CheckComparisons"],
        [37, "BuilderChoices"],
        [38, "ExecutionByOuterRun"],
        [39, "PendingComparisons"],
      ]);
      assert.deepEqual(yield* rows, before);
      assert.isEmpty(yield* sql`SELECT * FROM factory_project_admissions`);
      assert.isEmpty(yield* sql`SELECT * FROM factory_project_results`);
      yield* sql`INSERT INTO factory_project_judgments VALUES ('decision','candidate','owner',1000,'[]')`;
      yield* sql`DROP TABLE factory_builder_choices`;
      yield* sql`DROP TABLE factory_builder_reports`;
      yield* sql`DROP TABLE factory_check_comparisons`;
      yield* sql`DROP TABLE factory_second_reviews`;
      yield* sql`DROP INDEX factory_execution_pending_comparisons`;
      yield* sql`DROP INDEX factory_execution_correlations_by_outer_run`;
      yield* sql`DELETE FROM factory_execution_sql_migrations WHERE migration_id>=35`;
      assert.deepEqual(yield* runFactoryExecutionMigrations(), [
        [35, "SecondReviews"],
        [36, "CheckComparisons"],
        [37, "BuilderChoices"],
        [38, "ExecutionByOuterRun"],
        [39, "PendingComparisons"],
      ]);
      assert.deepEqual(yield* sql`SELECT decision_id FROM factory_project_judgments`, [
        { decision_id: "decision" },
      ]);
      assert.isEmpty(yield* sql`SELECT * FROM factory_second_reviews`);
      yield* sql`INSERT INTO factory_second_reviews VALUES ('run','node','attempt','head','candidate','opinion','review')`;
      yield* sql`DROP TABLE factory_builder_choices`;
      yield* sql`DROP TABLE factory_builder_reports`;
      yield* sql`DROP TABLE factory_check_comparisons`;
      yield* sql`DROP INDEX factory_execution_pending_comparisons`;
      yield* sql`DROP INDEX factory_execution_correlations_by_outer_run`;
      yield* sql`DELETE FROM factory_execution_sql_migrations WHERE migration_id>=36`;
      assert.deepEqual(yield* runFactoryExecutionMigrations(), [
        [36, "CheckComparisons"],
        [37, "BuilderChoices"],
        [38, "ExecutionByOuterRun"],
        [39, "PendingComparisons"],
      ]);
      assert.isEmpty(yield* sql`SELECT * FROM factory_check_comparisons`);
      assert.deepEqual(yield* sql`SELECT text FROM factory_second_reviews`, [{ text: "review" }]);
      yield* sql`PRAGMA query_only=ON`;
      assert.deepEqual(yield* runFactoryExecutionMigrations(), []);
      assert.deepEqual(yield* rows, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect("opens a fresh home and upgrades the same schema from 32", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runFactoryExecutionMigrations();
      yield* sql`DROP TABLE factory_project_admissions`;
      yield* sql`DROP TABLE factory_project_results`;
      yield* sql`DROP TABLE factory_project_judgments`;
      yield* sql`DROP TABLE factory_builder_choices`;
      yield* sql`DROP TABLE factory_builder_reports`;
      yield* sql`DROP TABLE factory_check_comparisons`;
      yield* sql`DROP TABLE factory_second_reviews`;
      yield* sql`DROP TABLE factory_project_checks`;
      yield* sql`DROP INDEX factory_execution_pending_comparisons`;
      yield* sql`DROP INDEX factory_execution_correlations_by_outer_run`;
      yield* sql`DELETE FROM factory_execution_sql_migrations WHERE migration_id>=33`;
      assert.deepEqual(yield* runFactoryExecutionMigrations(), [
        [33, "ProjectChecks"],
        [34, "ProjectJudgment"],
        [35, "SecondReviews"],
        [36, "CheckComparisons"],
        [37, "BuilderChoices"],
        [38, "ExecutionByOuterRun"],
        [39, "PendingComparisons"],
      ]);
      assert.deepEqual(yield* sql`SELECT * FROM factory_project_checks`, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect(
    "reopens v8 without choosing between duplicate run owners or dropping a crashed claim",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-ledger-"))),
          (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
        );
        const connection = () =>
          NodeSqliteClient.layer({ filename: NodePath.join(dir, "ledger.sqlite") });
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runFactoryExecutionMigrations();
          yield* sql`ALTER TABLE factory_candidate_manifests DROP COLUMN baseline_findings_json`;
          yield* sql`DROP TABLE factory_repair_findings`;
          yield* sql`DROP TABLE factory_verify_head_runs`;
          yield* sql`ALTER TABLE factory_candidate_job_history DROP COLUMN presets_json`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN review_requirement`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN required_approvals`;
          yield* sql`ALTER TABLE factory_revert_operations DROP COLUMN check_skipped_by`;
          yield* sql`ALTER TABLE factory_revert_operations DROP COLUMN check_skipped_at_ms`;
          yield* sql`ALTER TABLE factory_revert_operations DROP COLUMN check_skipped_reason`;
          yield* sql`DROP TRIGGER factory_candidate_job_rerun_requires_history`;
          yield* sql`DROP TABLE factory_candidate_job_history`;
          yield* sql`DROP TABLE factory_dispatch_resolutions`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN pr_host`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN pr_decision_id`;
          yield* sql`ALTER TABLE factory_dispatch_outbox DROP COLUMN provider_instance_id`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN repair_head_sha`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN repair_reason`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN pending_merge_method`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN pending_merge_base_sha`;
          yield* sql`DROP INDEX factory_dispatch_by_receipt`;
          yield* sql`ALTER TABLE factory_revert_operations DROP COLUMN revert_merge_method`;
          yield* sql`ALTER TABLE factory_revert_operations DROP COLUMN revert_merge_sha`;
          yield* sql`ALTER TABLE factory_revert_operations DROP COLUMN revert_merge_base_sha`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN landed_tree_sha`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN landed_base_sha`;
          yield* sql`ALTER TABLE factory_dispatch_outbox DROP COLUMN tariff_json`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN pending_delivery`;
          yield* sql`DROP TRIGGER factory_run_owner_insert`;
          yield* sql`DROP TRIGGER factory_run_owner_update`;
          yield* sql`DROP TABLE factory_member_settings`;
          yield* sql`DROP TABLE factory_member_cap_history`;
          yield* sql`DROP INDEX factory_dispatch_by_member`;
          yield* sql`ALTER TABLE factory_dispatch_outbox DROP COLUMN billing_actor_id`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN local_delivery`;
          yield* sql`ALTER TABLE factory_execution_correlations DROP COLUMN local_delivery_issue`;
          yield* sql`DROP TABLE factory_project_admissions`;
          yield* sql`DROP TABLE factory_project_results`;
          yield* sql`DROP TABLE factory_project_judgments`;
          yield* sql`DROP TABLE factory_builder_choices`;
          yield* sql`DROP TABLE factory_builder_reports`;
          yield* sql`DROP TABLE factory_check_comparisons`;
          yield* sql`DROP TABLE factory_second_reviews`;
          yield* sql`DROP TABLE factory_project_checks`;
          yield* sql`DROP TABLE factory_model_prices`;
          yield* sql`DROP TABLE factory_builds_cancelled_jobs`;
          yield* sql`DROP TABLE factory_builds_switches`;
          yield* sql`DROP INDEX factory_execution_pending_comparisons`;
          yield* sql`DROP INDEX factory_execution_correlations_by_outer_run`;
          yield* sql`DELETE FROM factory_execution_sql_migrations WHERE migration_id>=9`;
          yield* sql`INSERT INTO factory_execution_correlations
          (correlation_id,project_id,request_id,interpreted_run_id,created_at_ms,updated_at_ms)
          VALUES ('a','p','r','run',1,1),('b','q','s','run',1,1),('c','p','t','active',1,1)`;
          yield* sql`INSERT INTO factory_approval_wakeups
          (wakeup_id,decision_id,correlation_id,interpreted_run_id,gate_id,intent_revision,status,claimed_by,claimed_at_ms,attempt_count,created_at_ms)
          VALUES ('wk','decision','c','active','gate',0,'claimed','old',1,1,1)`;
        }).pipe(Effect.provide(connection()));
        yield* Effect.gen(function* () {
          assert.deepStrictEqual(yield* runFactoryExecutionMigrations(), [
            [9, "RunOwnership"],
            [10, "MemberSettings"],
            [11, "PendingDelivery"],
            [12, "DispatchTariff"],
            [13, "LandedHistory"],
            [14, "RevertHistory"],
            [15, "DispatchReceipt"],
            [16, "PendingMerge"],
            [17, "PrRepair"],
            [18, "DispatchProvider"],
            [19, "PrDecision"],
            [20, "PrHost"],
            [21, "DispatchResolutions"],
            [22, "CandidateJobHistory"],
            [23, "RevertCheckSkip"],
            [24, "PrReviewRequirement"],
            [25, "CandidateJobHistoryPresets"],
            [26, "ApprovalWakeupCancelled"],
            [27, "VerifyHeadRuns"],
            [28, "RepairFindings"],
            [29, "BaselineFindings"],
            [30, "BuildsSwitches"],
            [31, "ModelPrices"],
            [32, "LocalDelivery"],
            [33, "ProjectChecks"],
            [34, "ProjectJudgment"],
            [35, "SecondReviews"],
            [36, "CheckComparisons"],
            [37, "BuilderChoices"],
            [38, "ExecutionByOuterRun"],
            [39, "PendingComparisons"],
          ]);
          // Migration 26 rebuilds the wakeups table to allow 'cancelled': every column survives.
          const sql = yield* SqlClient.SqlClient;
          assert.deepStrictEqual(yield* sql`SELECT * FROM factory_approval_wakeups`, [
            {
              wakeup_id: "wk",
              decision_id: "decision",
              correlation_id: "c",
              interpreted_run_id: "active",
              gate_id: "gate",
              intent_revision: 0,
              status: "claimed",
              claimed_by: "old",
              claimed_at_ms: 1,
              completed_at_ms: null,
              created_at_ms: 1,
              attempt_count: 1,
              last_error: null,
            },
          ]);
          assert.lengthOf(
            yield* sql`SELECT 1 FROM sqlite_master
              WHERE type='index' AND name='factory_approval_wakeups_by_status'`,
            1,
          );
          yield* sql`INSERT INTO factory_approval_wakeups
            (wakeup_id,decision_id,correlation_id,interpreted_run_id,gate_id,intent_revision,status,created_at_ms)
            VALUES ('wk-cancelled','decision-2','c','active','gate',0,'cancelled',1)`;
          yield* sql`DELETE FROM factory_approval_wakeups WHERE wakeup_id='wk-cancelled'`;
          const store = yield* Ledger.ExecutionLedgerStore;
          const ambiguous = yield* Effect.flip(store.getCorrelationByInterpretedRun("run"));
          assert.strictEqual(ambiguous.reason, "conflict");
          assert.strictEqual(
            Option.getOrThrow(yield* store.getCorrelationByRequest("s")).projectId,
            "q",
          );
          yield* store.updateCorrelation("b", { interpretedRunId: null });
          assert.strictEqual(
            Option.getOrThrow(yield* store.getCorrelationByInterpretedRun("run")).requestId,
            "r",
          );
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(store.updateCorrelation("b", { interpretedRunId: "run" })),
            ),
          );
          const [claim] = yield* store.claimPendingWakeups({
            projectId: "p",
            claimerId: "new",
            nowMs: 70000,
          });
          assert.strictEqual(claim?.attemptCount, 2);
          assert.strictEqual(
            (yield* Effect.flip(store.failWakeup({ wakeupId: "wk", claimerId: "old" }))).reason,
            "conflict",
          );
          const done = yield* store.completeWakeup({
            wakeupId: "wk",
            claimerId: "new",
            nowMs: 71000,
          });
          assert.strictEqual(done.status, "completed");
          assert.isNull(done.lastError);
        }).pipe(
          Effect.provide(
            Ledger.layerWith({ checkBuilds: false }).pipe(Layer.provideMerge(connection())),
          ),
        );
      }),
  );

  it.effect(
    "applies all execution migrations cleanly and stays read-only safe under PRAGMA query_only = ON",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.isTrue(yield* hasPendingFactoryExecutionMigrations());

        const applied = yield* runFactoryExecutionMigrations();
        assert.deepStrictEqual(applied, [
          [1, "ExecutionCorrelations"],
          [2, "CandidateManifests"],
          [3, "DispatchOutbox"],
          [4, "ApprovalWakeups"],
          [5, "RevertOperations"],
          [6, "CorrelationRepoBindingAndWakeupAttempts"],
          [7, "DispatchRecovery"],
          [8, "CandidateJobs"],
          [9, "RunOwnership"],
          [10, "MemberSettings"],
          [11, "PendingDelivery"],
          [12, "DispatchTariff"],
          [13, "LandedHistory"],
          [14, "RevertHistory"],
          [15, "DispatchReceipt"],
          [16, "PendingMerge"],
          [17, "PrRepair"],
          [18, "DispatchProvider"],
          [19, "PrDecision"],
          [20, "PrHost"],
          [21, "DispatchResolutions"],
          [22, "CandidateJobHistory"],
          [23, "RevertCheckSkip"],
          [24, "PrReviewRequirement"],
          [25, "CandidateJobHistoryPresets"],
          [26, "ApprovalWakeupCancelled"],
          [27, "VerifyHeadRuns"],
          [28, "RepairFindings"],
          [29, "BaselineFindings"],
          [30, "BuildsSwitches"],
          [31, "ModelPrices"],
          [32, "LocalDelivery"],
          [33, "ProjectChecks"],
          [34, "ProjectJudgment"],
          [35, "SecondReviews"],
          [36, "CheckComparisons"],
          [37, "BuilderChoices"],
          [38, "ExecutionByOuterRun"],
          [39, "PendingComparisons"],
        ]);
        assert.isFalse(yield* hasPendingFactoryExecutionMigrations());

        const ledger = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FACTORY_EXECUTION_MIGRATIONS_TABLE}
        `;
        assert.strictEqual(ledger.length, 1);

        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name LIKE 'factory_%'
          ORDER BY name
        `;
        assert.deepStrictEqual(
          tables.map((t) => t.name),
          [
            "factory_approval_wakeups",
            "factory_builder_choices",
            "factory_builder_reports",
            "factory_builds_cancelled_jobs",
            "factory_builds_switches",
            "factory_candidate_job_history",
            "factory_candidate_jobs",
            "factory_candidate_manifests",
            "factory_check_comparisons",
            "factory_dispatch_outbox",
            "factory_dispatch_resolutions",
            "factory_execution_correlations",
            "factory_execution_sql_migrations",
            "factory_member_cap_history",
            "factory_member_settings",
            "factory_model_prices",
            "factory_project_admissions",
            "factory_project_checks",
            "factory_project_judgments",
            "factory_project_results",
            "factory_repair_findings",
            "factory_revert_operations",
            "factory_second_reviews",
            "factory_verify_head_runs",
          ],
        );

        // Must stay strictly read-only under PRAGMA query_only = ON
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingFactoryExecutionMigrations());
        assert.deepStrictEqual(yield* runFactoryExecutionMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces UNIQUE constraints, enum CHECK constraints, and candidate manifest immutability triggers",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runFactoryExecutionMigrations();

        // Unique request_id on correlations
        yield* sql`
          INSERT INTO factory_execution_correlations (
            correlation_id, project_id, request_id, status, created_at_ms, updated_at_ms
          ) VALUES ('corr-1', 'proj-1', 'req-1', 'admitted', 1000, 1000)
        `;
        const dupReq = yield* Effect.exit(sql`
          INSERT INTO factory_execution_correlations (
            correlation_id, project_id, request_id, status, created_at_ms, updated_at_ms
          ) VALUES ('corr-2', 'proj-1', 'req-1', 'admitted', 1001, 1001)
        `);
        assert.isTrue(Exit.isFailure(dupReq));

        // Invalid merge_method rejected
        const badMethod = yield* Effect.exit(sql`
          UPDATE factory_execution_correlations SET merge_method = 'fast_forward' WHERE correlation_id = 'corr-1'
        `);
        assert.isTrue(Exit.isFailure(badMethod));

        // Candidate manifests are immutable
        yield* sql`
          INSERT INTO factory_candidate_manifests (
            candidate_id, correlation_id, project_id, request_id, run_id, step_id, attempt_id,
            worker_id, lease_id, lease_fence, base_sha, head_sha, branch_name, workspace_path,
            build_id, build_digest, changed_paths_json, status, created_at_ms
          ) VALUES (
            'cand-1', 'corr-1', 'proj-1', 'req-1', 'run-1', 'step-1', 'att-1',
            'worker-1', 'lease-1', 1, 'base123', 'head456', 'factory/req-1', '/tmp/wt',
            'build-1', 'digest-1', '["src/a.ts"]', 'committed', 1000
          )
        `;
        yield* sql`UPDATE factory_execution_correlations SET intent_revision = 2 WHERE correlation_id = 'corr-1'`;
        const jobs =
          yield* sql`SELECT candidate_id, status, intent_revision FROM factory_candidate_jobs`;
        assert.deepStrictEqual(
          jobs.map((row) => ({ ...row })),
          [{ candidate_id: "cand-1", status: "pending", intent_revision: 0 }],
        );
        const updateCand = yield* Effect.exit(sql`
          UPDATE factory_candidate_manifests SET head_sha = 'tampered' WHERE candidate_id = 'cand-1'
        `);
        assert.isTrue(Exit.isFailure(updateCand));

        const deleteCand = yield* Effect.exit(sql`
          DELETE FROM factory_candidate_manifests WHERE candidate_id = 'cand-1'
        `);
        assert.isTrue(Exit.isFailure(deleteCand));

        // Provider family CHECK on dispatch outbox
        const badProvider = yield* Effect.exit(sql`
          INSERT INTO factory_dispatch_outbox (
            dispatch_id, correlation_id, node_id, step_id, attempt_id, provider_family, model,
            status, pricing_source, created_at_ms, updated_at_ms
          ) VALUES (
            'disp-1', 'corr-1', 'n1', 's1', 'a1', 'unknown_provider', 'model-1',
            'reserved', 'unknown', 1000, 1000
          )
        `);
        assert.isTrue(Exit.isFailure(badProvider));

        // Unique decision_id on approval wakeups
        yield* sql`
          INSERT INTO factory_approval_wakeups (
            wakeup_id, decision_id, correlation_id, interpreted_run_id, gate_id, intent_revision,
            status, created_at_ms
          ) VALUES ('wk-1', 'dec-1', 'corr-1', 'irun-1', 'gate-1', 1, 'pending', 1000)
        `;
        const dupWakeup = yield* Effect.exit(sql`
          INSERT INTO factory_approval_wakeups (
            wakeup_id, decision_id, correlation_id, interpreted_run_id, gate_id, intent_revision,
            status, created_at_ms
          ) VALUES ('wk-2', 'dec-1', 'corr-1', 'irun-1', 'gate-1', 1, 'pending', 1001)
        `);
        assert.isTrue(Exit.isFailure(dupWakeup));

        // Invalid revert status rejected
        const badRevert = yield* Effect.exit(sql`
          INSERT INTO factory_revert_operations (
            revert_id, source_correlation_id, source_merge_sha, source_merge_method,
            revert_branch, status, actor_id, reason, created_at_ms
          ) VALUES (
            'rev-1', 'corr-1', 'abc123', 'squash', 'factory/revert-1', 'bogus', 'actor-1', 'oops', 1000
          )
        `);
        assert.isTrue(Exit.isFailure(badRevert));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
