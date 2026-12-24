import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { BudgetBreachReason, BudgetCapSpec } from "@t3tools/contracts/factoryOrg";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import { evaluateBudgetBreach } from "../org/budgets/BudgetTracker.ts";

/**
 * Everything charged under a feature's PM request: its own turns and every child's, rebuilds
 * included. Children are charged to their own request ids, so the PM request's cap is held here.
 */
export interface FeatureSpend {
  readonly costUsd: number;
  readonly turns: number;
  readonly durationMs: number;
  readonly cap: BudgetCapSpec | null;
  /** What the cap does and does not stop, in the owner's words. */
  readonly limits: string;
}

// The per-turn gate checks featureTurnHold before each step, so a step already sent still finishes.
export const FEATURE_BUDGET_LIMITS =
  "This budget stops new tickets from starting, and stops running tickets and the tasks they sent at their next step, once the feature's total reaches it. Each one already running may finish the step it is on, so the total can go over by up to one step for each.";

type Budget = BudgetEnforcementPort["Service"];

export const capOf = (budget: Budget, projectId: string, parentRequestId: string) =>
  budget
    .getBudgetUsage({
      projectId: projectId as ProjectId,
      requestId: parentRequestId as FactoryRequestId,
    })
    .pipe(Effect.map((usage) => usage.requestBudget?.cap ?? null));

/**
 * Every turn the tracker records carries one project-scope event naming the request it was for.
 * A feature's requests are its PM request, its children, and every task those runs sent, however
 * deep: a sent task is charged under its own run id, linked through the sender's correlation.
 */
export const chargedUnder = (
  sql: SqlClient.SqlClient,
  projectId: string,
  parentRequestId: string,
) =>
  sql<{ readonly turns: number; readonly duration_ms: number; readonly cost_usd: number }>`
    WITH RECURSIVE feature_requests(request_id) AS (
      SELECT ${parentRequestId}
      UNION
      SELECT request_id FROM factory_feature_children
      WHERE parent_request_id = ${parentRequestId} AND project_id = ${projectId}
      UNION
      SELECT task.child_run_id
      FROM factory_workflow_detached_tasks task
      JOIN factory_execution_correlations sender
        ON sender.correlation_id = task.parent_correlation_id
      JOIN feature_requests ON feature_requests.request_id = sender.request_id
      WHERE task.project_id = ${projectId}
    )
    SELECT COALESCE(SUM(turns_delta), 0) AS turns,
           COALESCE(SUM(duration_ms_delta), 0) AS duration_ms,
           COALESCE(SUM(cost_usd_delta), 0) AS cost_usd
    FROM factory_org_budget_events
    WHERE scope_kind = 'project' AND event_kind = 'usage_recorded'
      AND project_id = ${projectId}
      AND request_id IN (SELECT request_id FROM feature_requests)
  `.pipe(
    Effect.map(([row]) => ({
      costUsd: Number((row?.cost_usd ?? 0).toFixed(6)),
      turns: row?.turns ?? 0,
      durationMs: row?.duration_ms ?? 0,
    })),
  );

const minutes = (ms: number) => Math.ceil(ms / 60_000);

const describeFeatureCap = (
  breach: BudgetBreachReason,
  spent: Omit<FeatureSpend, "cap" | "limits">,
  cap: BudgetCapSpec,
) => {
  const tail = "so nothing more was started.";
  switch (breach) {
    case "max_cost_usd":
      return `The feature has spent $${spent.costUsd.toFixed(2)} of its $${cap.maxCostUsd.toFixed(2)} budget, ${tail}`;
    case "max_turns":
      return `The feature has used ${spent.turns} of its ${cap.maxTurns} turns, ${tail}`;
    case "max_duration_ms":
      return `The feature has run for ${minutes(spent.durationMs)} of its ${minutes(cap.maxDurationMs ?? 0)} minutes, ${tail}`;
  }
};

/** The refusal for the PM request's cap over everything charged under it, if it is spent. */
export const featureCapHold = Effect.fn("FeatureBudget.featureCapHold")(function* (
  sql: SqlClient.SqlClient,
  budget: Budget,
  projectId: string,
  parentRequestId: string,
) {
  const cap = yield* capOf(budget, projectId, parentRequestId);
  if (cap === null) return undefined;
  const spent = yield* chargedUnder(sql, projectId, parentRequestId);
  const breach = evaluateBudgetBreach(cap, spent);
  return breach === null ? undefined : describeFeatureCap(breach, spent, cap);
});

/**
 * For a turn charged to `requestId`: the refusal when it belongs to a feature child, or to a task
 * one sent, whose PM request's cap is spent. Lets the per-turn gate bound work already running.
 */
export const featureTurnHold = Effect.fn("FeatureBudget.featureTurnHold")(function* (
  sql: SqlClient.SqlClient,
  budget: Budget,
  input: { readonly projectId: string; readonly requestId: string },
) {
  const [ledger] = yield* sql`
    SELECT 1 AS present FROM sqlite_master
    WHERE type = 'table' AND name = 'factory_feature_children'
  `;
  if (ledger === undefined) return undefined;
  const [child] = yield* sql<{ readonly parent_request_id: string | null }>`
    WITH RECURSIVE senders(request_id) AS (
      SELECT ${input.requestId}
      UNION
      SELECT sender.request_id
      FROM factory_workflow_detached_tasks task
      JOIN factory_execution_correlations sender
        ON sender.correlation_id = task.parent_correlation_id
      JOIN senders ON senders.request_id = task.child_run_id
      WHERE task.project_id = ${input.projectId}
    )
    SELECT parent_request_id FROM factory_feature_children
    WHERE request_id IN (SELECT request_id FROM senders) AND project_id = ${input.projectId}
    LIMIT 1
  `;
  if (child?.parent_request_id != null) {
    return yield* featureCapHold(sql, budget, input.projectId, child.parent_request_id);
  }
  // The PM request's own turns: its cap covers the features it planned, retired ones included.
  const [owner] = yield* sql`
    SELECT 1 AS present FROM factory_feature_children
    WHERE parent_request_id = ${input.requestId} AND project_id = ${input.projectId}
    LIMIT 1
  `;
  return owner === undefined
    ? undefined
    : yield* featureCapHold(sql, budget, input.projectId, input.requestId);
});
