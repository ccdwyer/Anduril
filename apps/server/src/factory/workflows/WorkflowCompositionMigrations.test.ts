import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  hasPendingWorkflowCompositionMigrations,
  runWorkflowCompositionMigrations,
} from "./WorkflowCompositionMigrations.ts";

describe("WorkflowCompositionMigrations", () => {
  it.effect(
    "runs workflow composition migrations cleanly and stays idempotent under query_only",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.isTrue(yield* hasPendingWorkflowCompositionMigrations());

        const applied = yield* runWorkflowCompositionMigrations();
        assert.deepStrictEqual(applied, [
          [1, "FactoryWorkflowComposition"],
          [2, "FactoryWorkflowDurability"],
          [3, "FactoryWorkflowAdmissionDigest"],
          [4, "StarterByKey"],
        ]);
        assert.isFalse(yield* hasPendingWorkflowCompositionMigrations());

        const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN (
          'factory_workflow_sql_migrations',
          'factory_workflow_calls',
          'factory_workflow_detached_tasks',
          'factory_workflow_slot_transfers',
          'factory_workflow_budgets'
        )
        ORDER BY name ASC
      `;
        assert.deepStrictEqual(
          tables.map((t) => t.name),
          [
            "factory_workflow_budgets",
            "factory_workflow_calls",
            "factory_workflow_detached_tasks",
            "factory_workflow_slot_transfers",
            "factory_workflow_sql_migrations",
          ],
        );

        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingWorkflowCompositionMigrations());
        assert.deepStrictEqual(yield* runWorkflowCompositionMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces UNIQUE(dedup_key) and CHECK constraints across workflow composition tables",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runWorkflowCompositionMigrations();

        // Valid detached task row inserts cleanly.
        yield* sql`
        INSERT INTO factory_workflow_detached_tasks (
          task_id, edge_id, parent_run_id, parent_step_id, project_id,
          parent_correlation_id, dedup_key, child_run_id, target_workflow_name,
          target_version, input_json, cancellation_policy, status, started_at_ms
        ) VALUES (
          'task:1', 'edge:1', 'run:parent', 'step:1', 'proj:alpha',
          'corr:1', 'inst/proj:alpha/manual/inc-1/v1/manual', 'run:child-1',
          'factory.release.publish-notes', 1, '{}', 'independent', 'running', 1000
        )
      `;

        // Duplicate dedup_key is strictly rejected by UNIQUE(dedup_key).
        const dupDedup = yield* Effect.exit(sql`
        INSERT INTO factory_workflow_detached_tasks (
          task_id, edge_id, parent_run_id, parent_step_id, project_id,
          parent_correlation_id, dedup_key, child_run_id, target_workflow_name,
          target_version, input_json, cancellation_policy, status, started_at_ms
        ) VALUES (
          'task:2', 'edge:2', 'run:parent', 'step:1', 'proj:alpha',
          'corr:1', 'inst/proj:alpha/manual/inc-1/v1/manual', 'run:child-2',
          'factory.release.publish-notes', 1, '{}', 'independent', 'running', 1001
        )
      `);
        assert.isTrue(Exit.isFailure(dupDedup));

        // Invalid cancellation_policy rejected.
        const badPolicy = yield* Effect.exit(sql`
        INSERT INTO factory_workflow_detached_tasks (
          task_id, edge_id, parent_run_id, parent_step_id, project_id,
          parent_correlation_id, dedup_key, child_run_id, target_workflow_name,
          target_version, input_json, cancellation_policy, status, started_at_ms
        ) VALUES (
          'task:3', 'edge:3', 'run:parent', 'step:1', 'proj:alpha',
          'corr:3', 'inst/proj:alpha/manual/inc-3/v1/manual', 'run:child-3',
          'factory.release.publish-notes', 1, '{}', 'orphan', 'running', 1002
        )
      `);
        assert.isTrue(Exit.isFailure(badPolicy));

        // Invalid slot_handoff rejected in factory_workflow_calls.
        const badHandoff = yield* Effect.exit(sql`
        INSERT INTO factory_workflow_calls (
          edge_id, parent_run_id, parent_step_id, project_id, child_run_id,
          child_workflow_name, child_version, idempotency_key, input_json,
          timeout_ms, slot_handoff, status, started_at_ms
        ) VALUES (
          'edge:bad', 'run:parent', 'step:1', 'proj:alpha', 'run:child-bad',
          'factory.validation.verify', 1, 'key:bad', '{}',
          5000, 'steal_slot', 'running', 1000
        )
      `);
        assert.isTrue(Exit.isFailure(badHandoff));

        // Invalid budget exceeded_reason rejected.
        const badBudget = yield* Effect.exit(sql`
        INSERT INTO factory_workflow_budgets (
          run_id, task_id, project_id, max_turns, exceeded_reason, updated_at_ms
        ) VALUES (
          'run:child-1', 'task:1', 'proj:alpha', 10, 'out_of_memory', 1000
        )
      `);
        assert.isTrue(Exit.isFailure(badBudget));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
