import * as Effect from "effect/Effect";

import { runWorkflowCompositionMigrations } from "../../workflows/WorkflowCompositionMigrations.ts";
import { runFactoryExecutionMigrations } from "../ExecutionMigrations.ts";

// Test-only. A debit also moves a sent task's budget (factory_workflow_budgets), so a fixture
// that debits a turn needs both sets. Production runs every set (persistence/Migrations.ts).
export const runExecutionLedgerMigrations = () =>
  Effect.andThen(runFactoryExecutionMigrations(), runWorkflowCompositionMigrations());
