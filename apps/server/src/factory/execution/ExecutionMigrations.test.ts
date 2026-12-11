import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  FACTORY_EXECUTION_MIGRATIONS_TABLE,
  hasPendingFactoryExecutionMigrations,
  runFactoryExecutionMigrations,
} from "./ExecutionMigrations.ts";

describe("ExecutionMigrations", () => {
  it.effect(
    "applies all 6 execution migrations cleanly and stays read-only safe under PRAGMA query_only = ON",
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
            "factory_candidate_manifests",
            "factory_dispatch_outbox",
            "factory_execution_correlations",
            "factory_execution_sql_migrations",
            "factory_revert_operations",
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
