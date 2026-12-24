import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkItemId } from "@t3tools/contracts/factoryIntake";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const RECENT_MS = 14 * 24 * 60 * 60_000;
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Work items whose latest run failed in the last two weeks and that an owner can start again.
 * `projects` are the ones the viewer may restart builds in; undefined means every project.
 */
export const readFailedBuilds = Effect.fn("Inbox.readFailedBuilds")(function* (
  sql: SqlClient.SqlClient,
  projects: readonly ProjectId[] | undefined,
) {
  if (projects?.length === 0) return [];
  const since = (yield* Clock.currentTimeMillis) - RECENT_MS;
  // CROSS JOIN keeps the few recent failures first; otherwise SQLite starts from every sent request.
  const rows = yield* sql<{ id: WorkItemId }>`
    SELECT w.work_item_id AS id FROM factory_workflow_starter_runs s
    CROSS JOIN factory_work_items w ON w.idempotency_key=s.idempotency_key AND w.project_id=s.project_id
    CROSS JOIN factory_intake_outbox o ON o.idempotency_key=w.idempotency_key
      AND o.work_item_id=w.work_item_id AND o.project_id=w.project_id AND o.workflow_name=s.workflow_name
    LEFT JOIN factory_execution_correlations c ON c.project_id=s.project_id AND c.outer_run_id=s.run_id
    WHERE s.status='failed' AND COALESCE(s.ended_at_ms,s.started_at_ms)>=${since}
      AND ${projects ? sql`s.project_id IN (SELECT value FROM json_each(${encodeIds(projects)}))` : sql`TRUE`}
      AND o.status IN ('dispatched','failed') AND COALESCE(c.status,'') NOT IN ('superseded','merged')
      AND (SELECT q.action FROM factory_intake_settlements q WHERE q.outbox_id=o.outbox_id
        ORDER BY q.revision DESC LIMIT 1) IS NOT 'settle'
      AND NOT EXISTS (SELECT 1 FROM factory_execution_correlations run
        WHERE run.project_id=w.project_id AND run.request_id=w.request_id
          AND (run.pr_number IS NOT NULL OR (c.correlation_id IS NULL AND run.outer_run_id<>s.run_id)))
      AND NOT EXISTS (SELECT 1 FROM factory_work_items later WHERE later.request_id=w.request_id
        AND later.project_id=w.project_id AND later.created_at_ms>w.created_at_ms)
      AND NOT EXISTS (SELECT 1 FROM factory_feature_runs f
        WHERE f.project_id=w.project_id AND f.request_id=w.request_id AND f.retired=0)
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads t WHERE t.thread_id=w.request_id
        AND (t.deleted_at IS NOT NULL OR t.archived_at IS NOT NULL))`;
  return rows.map((row) => row.id);
});
