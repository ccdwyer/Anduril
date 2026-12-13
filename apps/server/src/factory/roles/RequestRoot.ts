import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// Both the board and the transactional reopen join work item w to outbox o.
export const queuedBriefChanged = (sql: SqlClient.SqlClient) => sql`
  COALESCE(json_extract(o.payload_json,'$.intentRevision'),0) IS NOT
  COALESCE((SELECT intent_revision FROM factory_requests WHERE request_id=w.request_id),0)`;

/** Only the server's live root thread can originate a guided PM request. */
export const isProjectRoot = Effect.fn("Factory.isProjectRoot")(function* (
  sql: SqlClient.SqlClient,
  requestId: string,
  projectId: string,
) {
  // Metered threads are upstream roots, but their immutable role belongs to the originating chat.
  const [roles] = yield* sql`SELECT 1 FROM sqlite_schema WHERE type='table'
    AND name IN ('factory_thread_roles','factory_sql_migrations') LIMIT 1`;
  const ownsRequest = roles
    ? sql`NOT EXISTS (SELECT 1 FROM factory_thread_roles
        WHERE thread_id=${requestId} AND request_key<>${requestId})`
    : sql`1`;
  const [row] = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_threads
    WHERE thread_id=${requestId} AND project_id=${projectId} AND deleted_at IS NULL
      AND json_extract(payload_json, '$.lineage.rootThreadId')=thread_id
      AND ${ownsRequest}
  `;
  return row !== undefined;
});
