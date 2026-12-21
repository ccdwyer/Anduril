import type { FactoryRequestId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  DEFAULT_TURN_TIMEOUT_MS,
  decodeTurnSpans,
  turnClock,
  turnSpanColumns,
} from "../execution/TurnTimeLimit.ts";

export interface OpenQuestion {
  readonly projectId: ProjectId;
  /** The request whose builder asked: for a feature, the ticket's own request. */
  readonly requestId: FactoryRequestId;
  readonly threadId: ThreadId;
  readonly askedAtMs: number;
  /** Null when nothing stops the turn at a known time. */
  readonly answerByMs: number | null;
}

/**
 * Questions of running metered turns, oldest first. A turn that started before `serverStartedAtMs`
 * was continued by a restart, so only an unanswered question still ends it.
 */
export const readOpenQuestions = Effect.fn("Inbox.readOpenQuestions")(function* (
  sql: SqlClient.SqlClient,
  serverStartedAtMs = 0,
) {
  const installed = yield* sql`SELECT 1 FROM sqlite_schema WHERE type IN ('table','index')
    AND name IN ('factory_dispatch_outbox','factory_dispatch_pending_by_project','factory_interpreter_runs',
      'factory_execution_correlations','orchestration_v2_projection_runtime_requests',
      'orchestration_v2_projection_turn_items')`;
  if (installed.length < 6) return [];
  // A finished turn stays 'dispatched', so the status index would walk every turn ever run.
  const rows = yield* sql<
    Omit<OpenQuestion, "answerByMs"> & {
      readonly turnStartedAtMs: number;
      readonly limitMs: number;
      readonly questionSpans: string;
      readonly workSpans: string;
    }
  >`
    SELECT d.project_id AS projectId,d.request_id AS requestId,q.thread_id AS threadId,
      CAST(ROUND(unixepoch(q.created_at,'subsec')*1000) AS INTEGER) AS askedAtMs,
      d.created_at_ms AS turnStartedAtMs,
      COALESCE((SELECT n.value->>'$.budget.maxDurationMs'
        FROM json_each(r.definition_snapshot_json,'$.nodes') n
        WHERE n.value->>'$.nodeId'=d.node_id LIMIT 1),${DEFAULT_TURN_TIMEOUT_MS}) AS limitMs,
      ${turnSpanColumns(sql)}
    FROM factory_dispatch_outbox d INDEXED BY factory_dispatch_pending_by_project
    JOIN orchestration_v2_projection_runtime_requests q ON q.thread_id=d.thread_id
      AND q.status='pending' AND q.kind='user_input'
    JOIN factory_execution_correlations c ON c.correlation_id=d.correlation_id
      AND c.project_id=d.project_id AND c.request_id=d.request_id
    LEFT JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id
    WHERE d.status='dispatched' AND d.settled_at_ms IS NULL
      AND q.payload_json->>'$.responseCapability.type' IS NOT 'not_resumable'
    ORDER BY askedAtMs,q.runtime_request_id`;
  const nowMs = yield* Clock.currentTimeMillis;
  return rows.map(({ projectId, requestId, threadId, askedAtMs, ...turn }): OpenQuestion => {
    const { deadlineMs } = turnClock(
      {
        startMs: turn.turnStartedAtMs,
        limitMs: turn.turnStartedAtMs >= serverStartedAtMs ? turn.limitMs : Infinity,
        spans: decodeTurnSpans(turn),
      },
      nowMs,
    );
    return {
      projectId,
      requestId,
      threadId,
      askedAtMs,
      answerByMs: Number.isFinite(deadlineMs) ? deadlineMs : null,
    };
  });
});
