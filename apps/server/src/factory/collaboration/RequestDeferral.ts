import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Whether a request has work in flight: a build whose start was claimed or whose run is pending or
 * running, or a correlation still running or at a gate. Defer holds work that has not started;
 * a run in flight is settled instead, or deferred once it ends.
 */
export const requestRunIsLive = Effect.fn("RequestDeferral.requestRunIsLive")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  requestId: string,
) {
  const [tables] = yield* sql<{ intake: number; starter: number; execution: number }>`SELECT
    COUNT(*) FILTER (WHERE name='factory_intake_outbox') AS intake,
    COUNT(*) FILTER (WHERE name='factory_workflow_starter_runs') AS starter,
    COUNT(*) FILTER (WHERE name='factory_execution_correlations') AS execution
    FROM sqlite_schema WHERE type='table'`;
  const starter = tables?.starter
    ? sql`OR EXISTS (SELECT 1 FROM factory_workflow_starter_runs s
        WHERE s.workflow_name=o.workflow_name AND s.idempotency_key=o.idempotency_key
          AND s.status IN ('pending','running'))`
    : sql``;
  const build = tables?.intake
    ? sql`EXISTS (SELECT 1 FROM factory_work_items w
        JOIN factory_intake_outbox o ON o.work_item_id=w.work_item_id AND o.project_id=w.project_id
          AND o.idempotency_key=w.idempotency_key
        WHERE w.project_id=${projectId} AND w.request_id=${requestId}
          AND (o.status='claimed' ${starter}))`
    : sql`0`;
  const correlation = tables?.execution
    ? sql`EXISTS (SELECT 1 FROM factory_execution_correlations
        WHERE project_id=${projectId} AND request_id=${requestId}
          AND status IN ('running','waiting_approval'))`
    : sql`0`;
  const [row] = yield* sql<{ live: number }>`SELECT (${build} OR ${correlation}) AS live`;
  return row?.live === 1;
});
