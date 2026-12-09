import * as Effect from "effect/Effect";

import {
  hasPendingIntakeMigrations,
  runIntakeMigrations,
} from "../intake/core/IntakeMigrations.ts";
import {
  hasPendingWorkflowCompositionMigrations,
  runWorkflowCompositionMigrations,
} from "../workflows/WorkflowCompositionMigrations.ts";

/**
 * Runs both independent Milestone C2 SQLite migration ledgers:
 * `factory_intake_sql_migrations` (work items, cursors, outbox, webhook receipts) and
 * `factory_workflow_sql_migrations` (version-pinned child calls, detached tasks, slot transfers, budgets).
 * `hasPendingC2Migrations` stays strictly read-only so `PRAGMA query_only = ON` never takes a lock.
 */
export const hasPendingC2Migrations = Effect.fn("C2Migrations.hasPendingC2Migrations")(
  function* () {
    if (yield* hasPendingIntakeMigrations()) return true;
    if (yield* hasPendingWorkflowCompositionMigrations()) return true;
    return false;
  },
);

export const runC2Migrations = Effect.fn("C2Migrations.runC2Migrations")(function* () {
  const applied: Array<readonly [id: number, name: string]> = [];
  applied.push(...(yield* runIntakeMigrations()));
  applied.push(...(yield* runWorkflowCompositionMigrations()));
  return applied;
});
