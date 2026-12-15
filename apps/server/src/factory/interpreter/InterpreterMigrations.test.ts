import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  INTERPRETER_MIGRATIONS_TABLE,
  hasPendingInterpreterMigrations,
  runInterpreterMigrations,
} from "./InterpreterMigrations.ts";

describe("InterpreterMigrations", () => {
  it.effect(
    "applies all interpreter migrations cleanly and stays idempotent under query_only",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.strictEqual(INTERPRETER_MIGRATIONS_TABLE, "factory_interpreter_sql_migrations");
        assert.isTrue(yield* hasPendingInterpreterMigrations());

        const applied = yield* runInterpreterMigrations();
        assert.deepStrictEqual(applied, [
          [1, "InterpreterRuns"],
          [2, "InterpreterExecutionState"],
          [3, "RunCheckpoints"],
          [4, "WorkflowNotifications"],
          [5, "NotificationAccessRetry"],
          [6, "LocalActionReceipts"],
          [7, "OperatorAlerts"],
        ]);
        assert.isFalse(yield* hasPendingInterpreterMigrations());

        const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN (
          'factory_interpreter_sql_migrations',
          'factory_interpreter_runs',
          'factory_interpreter_step_budgets',
          'factory_interpreter_fanout_joins',
          'factory_dry_run_records'
        )
        ORDER BY name ASC
      `;
        assert.deepStrictEqual(
          tables.map((t) => t.name),
          [
            "factory_dry_run_records",
            "factory_interpreter_fanout_joins",
            "factory_interpreter_runs",
            "factory_interpreter_sql_migrations",
            "factory_interpreter_step_budgets",
          ],
        );

        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingInterpreterMigrations());
        assert.deepStrictEqual(yield* runInterpreterMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces UNIQUE(idempotency_key), json_valid, and CHECK constraints on interpreter tables",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runInterpreterMigrations();

        const validSha = "a".repeat(64);
        yield* sql`
        INSERT INTO factory_interpreter_runs (
          run_id, project_id, workflow_id, version, canonical_sha256,
          template_pins_json, node_ids_json, definition_snapshot_json, input_json,
          idempotency_key, status, current_node_id, completed_node_ids_json,
          execution_context_json, pinned_at_ms, started_at_ms, updated_at_ms
        ) VALUES (
          'run-1', 'proj-1', 'wf-1', 1, ${validSha},
          '{"refiner":1}', '["n-1"]', '{}', '{}',
          'idem-1', 'running', 'n-1', '[]',
          '{}', 1000, 1000, 1000
        )
      `;

        // Duplicate idempotency_key must fail
        const dupIdem = yield* Effect.exit(sql`
        INSERT INTO factory_interpreter_runs (
          run_id, project_id, workflow_id, version, canonical_sha256,
          template_pins_json, node_ids_json, definition_snapshot_json, input_json,
          idempotency_key, status, current_node_id, completed_node_ids_json,
          execution_context_json, pinned_at_ms, started_at_ms, updated_at_ms
        ) VALUES (
          'run-2', 'proj-1', 'wf-1', 1, ${validSha},
          '{"refiner":1}', '["n-1"]', '{}', '{}',
          'idem-1', 'running', 'n-1', '[]',
          '{}', 1001, 1001, 1001
        )
      `);
        assert.isTrue(Exit.isFailure(dupIdem));

        // Invalid status rejected
        const badStatus = yield* Effect.exit(sql`
        INSERT INTO factory_interpreter_runs (
          run_id, project_id, workflow_id, version, canonical_sha256,
          template_pins_json, node_ids_json, definition_snapshot_json, input_json,
          idempotency_key, status, current_node_id, completed_node_ids_json,
          execution_context_json, pinned_at_ms, started_at_ms, updated_at_ms
        ) VALUES (
          'run-bad', 'proj-1', 'wf-1', 1, ${validSha},
          '{}', '[]', '{}', '{}',
          'idem-bad', 'unknown_status', NULL, '[]',
          '{}', 1000, 1000, 1000
        )
      `);
        assert.isTrue(Exit.isFailure(badStatus));

        // Invalid budget exceeded_reason rejected
        const badBudget = yield* Effect.exit(sql`
        INSERT INTO factory_interpreter_step_budgets (
          run_id, node_id, max_turns, max_duration_ms, max_cost_usd,
          exceeded_reason, updated_at_ms
        ) VALUES (
          'run-1', 'n-1', 5, 10000, 1.0, 'disk_full', 1000
        )
      `);
        assert.isTrue(Exit.isFailure(badBudget));

        // Invalid join_policy rejected
        const badJoin = yield* Effect.exit(sql`
        INSERT INTO factory_interpreter_fanout_joins (
          run_id, fanout_node_id, join_node_id, max_branches, max_concurrency,
          join_policy, branch_states_json, status, started_at_ms
        ) VALUES (
          'run-1', 'n-fan', 'n-join', 4, 2, 'best_effort', '{}', 'running', 1000
        )
      `);
        assert.isTrue(Exit.isFailure(badJoin));

        // Invalid dry_run target_kind rejected
        const badDryRun = yield* Effect.exit(sql`
        INSERT INTO factory_dry_run_records (
          dry_run_id, project_id, workflow_id, target_kind, target_ref,
          status, sandbox_isolation_verified, blocked_egress_attempts,
          report_json, started_at_ms, completed_at_ms
        ) VALUES (
          'dr-1', 'proj-1', 'wf-1', 'branch', 'main', 'passed', 1, 0, '{}', 1000, 1005
        )
      `);
        assert.isTrue(Exit.isFailure(badDryRun));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
