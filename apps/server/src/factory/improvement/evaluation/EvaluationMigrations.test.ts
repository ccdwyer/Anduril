import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  EVALUATION_MIGRATIONS_TABLE,
  hasPendingEvaluationMigrations,
  runEvaluationMigrations,
} from "./EvaluationMigrations.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

const ORIGINAL_POINTER_JSON = JSON.stringify({
  targetKind: "prompt_template",
  targetRef: "verifier",
  previousVersion: 1,
  previousContentSha256: SHA_A,
});

const MUTATED_POINTER_JSON = JSON.stringify({
  targetKind: "prompt_template",
  targetRef: "verifier",
  previousVersion: 99,
  previousContentSha256: SHA_B,
});

describe("EvaluationMigrations", () => {
  it.effect(
    "applies both evaluation/canary migrations idempotently and stays strictly read-only under PRAGMA query_only = ON",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        assert.isTrue(yield* hasPendingEvaluationMigrations());

        const applied = yield* runEvaluationMigrations();
        assert.deepStrictEqual(applied, [
          [1, "OfflineEvaluations"],
          [2, "PromotionsAndCanaries"],
          [3, "ActiveCanaryUniqueness"],
        ]);
        assert.isFalse(yield* hasPendingEvaluationMigrations());

        // Second run is idempotent.
        assert.deepStrictEqual(yield* runEvaluationMigrations(), []);

        // Independent ledger table exists alongside all 6 domain tables.
        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC
        `;
        const tableNames = tables.map((row) => row.name);
        assert.isTrue(tableNames.includes(EVALUATION_MIGRATIONS_TABLE));
        assert.isTrue(tableNames.includes("factory_offline_eval_runs"));
        assert.isTrue(tableNames.includes("factory_offline_eval_case_pairs"));
        assert.isTrue(tableNames.includes("factory_proposal_owner_decisions"));
        assert.isTrue(tableNames.includes("factory_canary_rollouts"));
        assert.isTrue(tableNames.includes("factory_canary_verdicts"));
        assert.isTrue(tableNames.includes("factory_promotion_outcome_reports"));

        // Strictly read-only under PRAGMA query_only = ON.
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingEvaluationMigrations());
        assert.deepStrictEqual(yield* runEvaluationMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces verdict/decision/status CHECK constraints and rollback_pointer_json immutability trigger",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runEvaluationMigrations();

        // Reject invalid offline eval verdict.
        const badVerdict = yield* Effect.exit(sql`
          INSERT INTO factory_offline_eval_runs (
            eval_id, proposal_id, split_manifest_id, matched_case_count, min_required_cases,
            baseline_false_passes, candidate_false_passes, baseline_false_failures,
            candidate_false_failures, baseline_median_cost_usd, candidate_median_cost_usd,
            verdict, completed_at_ms
          ) VALUES (
            'eval-bad', 'prop-1', 'split-1', 5, 5, 0, 0, 0, 0, 0.5, 0.5, 'maybe', 1000
          )
        `);
        assert.isTrue(Exit.isFailure(badVerdict));

        // Reject invalid owner decision scope.
        const badScope = yield* Effect.exit(sql`
          INSERT INTO factory_proposal_owner_decisions (
            decision_id, project_id, proposal_id, eval_id, owner_id, decision,
            allowed_scope, rationale, decided_at_ms
          ) VALUES (
            'dec-bad', 'proj-a', 'prop-1', 'eval-1', 'owner-1', 'approve',
            'global_unsanitized', 'looks good', 1000
          )
        `);
        assert.isTrue(Exit.isFailure(badScope));

        // Insert a valid canary rollout and verify status updates succeed while rollback_pointer_json is immutable.
        const originalPointer = ORIGINAL_POINTER_JSON;
        const mutatedPointer = MUTATED_POINTER_JSON;

        yield* sql`
          INSERT INTO factory_canary_rollouts (
            rollout_id, project_id, proposal_id, canary_project_id, target_kind, target_ref,
            candidate_version, candidate_content_sha256, status, rollback_pointer_json,
            false_pass_count, run_count, rollback_reason, started_at_ms, ended_at_ms
          ) VALUES (
            'canary-1', 'proj-a', 'prop-1', 'proj-canary', 'prompt_template', 'verifier',
            2, ${SHA_B}, 'active', ${originalPointer}, 0, 0, NULL, 1000, NULL
          )
        `;

        // Updating status / counters without mutating rollback_pointer_json succeeds.
        yield* sql`
          UPDATE factory_canary_rollouts
          SET status = 'auto_rolled_back', false_pass_count = 1, run_count = 1,
              rollback_reason = 'First false pass', ended_at_ms = 2000
          WHERE rollout_id = 'canary-1'
        `;

        // Attempting to mutate rollback_pointer_json MUST fail via trigger.
        const mutateRollbackPointer = yield* Effect.exit(sql`
          UPDATE factory_canary_rollouts
          SET rollback_pointer_json = ${mutatedPointer}
          WHERE rollout_id = 'canary-1'
        `);
        assert.isTrue(Exit.isFailure(mutateRollbackPointer));

        // Verify original rollback_pointer_json is untouched.
        const [row] = yield* sql<{ readonly rollback_pointer_json: string }>`
          SELECT rollback_pointer_json FROM factory_canary_rollouts WHERE rollout_id = 'canary-1'
        `;
        assert.strictEqual(row?.rollback_pointer_json, originalPointer);

        // Verify owner decisions cannot be updated or deleted.
        yield* sql`
          INSERT INTO factory_proposal_owner_decisions (
            decision_id, project_id, proposal_id, eval_id, owner_id, decision,
            allowed_scope, rationale, decided_at_ms
          ) VALUES (
            'dec-1', 'proj-a', 'prop-1', 'eval-1', 'owner-1', 'approve',
            'single_project', 'verified passing held-out eval', 1000
          )
        `;
        const mutateDecision = yield* Effect.exit(sql`
          UPDATE factory_proposal_owner_decisions SET decision = 'reject' WHERE decision_id = 'dec-1'
        `);
        assert.isTrue(Exit.isFailure(mutateDecision));

        const deleteDecision = yield* Effect.exit(sql`
          DELETE FROM factory_proposal_owner_decisions WHERE decision_id = 'dec-1'
        `);
        assert.isTrue(Exit.isFailure(deleteDecision));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
