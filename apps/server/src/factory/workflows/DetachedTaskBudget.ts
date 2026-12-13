import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export type BudgetExceededReason = "max_turns" | "max_duration_ms" | "max_cost_usd";

export interface DetachedBudgetRow {
  readonly run_id: string;
  readonly task_id: string;
  readonly project_id: string;
  readonly max_turns: number | null;
  readonly max_duration_ms: number | null;
  readonly max_cost_usd: number | null;
  readonly turns_used: number;
  readonly duration_ms_used: number;
  readonly cost_usd_used: number;
  readonly exceeded_reason: BudgetExceededReason | null;
  readonly updated_at_ms: number;
}

export interface DetachedTurnUsage {
  readonly turns?: number;
  readonly durationMs?: number;
  readonly costUsd?: number;
}

export const detachedBudgetExceededMessage = (reason: BudgetExceededReason) =>
  `Detached task budget exceeded (${reason}).`;

const REFUSALS: Record<BudgetExceededReason, string> = {
  max_turns:
    "This task has used every turn its workflow allows, so Factory did not start another turn.",
  max_duration_ms:
    "This task has run past the time limit its workflow sets, so Factory did not start another turn.",
  max_cost_usd:
    "This task has reached the spending limit its workflow sets, so Factory did not start another turn.",
};

/** Why a step of a detached task may not start another turn. */
export const detachedBudgetRefusal = (reason: BudgetExceededReason) => REFUSALS[reason];

/**
 * The reason a detached task's run may not start another turn, or null. Runs without a
 * budget row (every run not started by Send Task) pass. Turns are checked before the turn;
 * cost and duration are only known after it, so `recordDetachedTurn` marks those breaches.
 */
export const checkDetachedBudget = Effect.fn("DetachedTaskBudget.check")(function* (
  sql: SqlClient.SqlClient,
  runId: string,
) {
  const [row] = yield* sql<Pick<DetachedBudgetRow, "max_turns" | "turns_used" | "exceeded_reason">>`
    SELECT max_turns, turns_used, exceeded_reason
    FROM factory_workflow_budgets
    WHERE run_id = ${runId}
  `;
  if (row === undefined) return null;
  if (row.exceeded_reason !== null) return row.exceeded_reason;
  return row.max_turns !== null && row.turns_used >= row.max_turns ? "max_turns" : null;
});

/**
 * Adds one settled turn's usage to a detached task's budget and records the first breach.
 * Runs inside the caller's transaction so the debit and the budget move together. It does
 * not stop the child run; the next `checkDetachedBudget` refuses its next turn.
 */
export const recordDetachedTurn = Effect.fn("DetachedTaskBudget.record")(function* (
  sql: SqlClient.SqlClient,
  runId: string,
  usage: DetachedTurnUsage,
  nowMs: number,
) {
  const [row] = yield* sql<DetachedBudgetRow>`
    UPDATE factory_workflow_budgets
    SET turns_used = turns_used + ${usage.turns ?? 0},
        duration_ms_used = duration_ms_used + ${usage.durationMs ?? 0},
        cost_usd_used = ROUND(cost_usd_used + ${usage.costUsd ?? 0}, 6),
        updated_at_ms = ${nowMs}
    WHERE run_id = ${runId}
    RETURNING run_id, task_id, project_id, max_turns, max_duration_ms, max_cost_usd,
              turns_used, duration_ms_used, cost_usd_used, exceeded_reason, updated_at_ms
  `;
  if (row === undefined) return undefined;
  if (row.exceeded_reason !== null) return row;
  const exceeded: BudgetExceededReason | null =
    row.max_turns !== null && row.turns_used > row.max_turns
      ? "max_turns"
      : row.max_duration_ms !== null && row.duration_ms_used > row.max_duration_ms
        ? "max_duration_ms"
        : row.max_cost_usd !== null && row.cost_usd_used > row.max_cost_usd
          ? "max_cost_usd"
          : null;
  if (exceeded === null) return row;
  yield* sql`
    UPDATE factory_workflow_budgets
    SET exceeded_reason = ${exceeded}, updated_at_ms = ${nowMs}
    WHERE run_id = ${runId} AND exceeded_reason IS NULL
  `;
  yield* sql`
    UPDATE factory_workflow_detached_tasks
    SET status = ${exceeded === "max_duration_ms" ? "timed_out" : "failed"},
        error_message = COALESCE(error_message, ${detachedBudgetExceededMessage(exceeded)}),
        ended_at_ms = COALESCE(ended_at_ms, ${nowMs})
    WHERE child_run_id = ${runId} AND status IN ('pending', 'running')
  `;
  return { ...row, exceeded_reason: exceeded } satisfies DetachedBudgetRow;
});
