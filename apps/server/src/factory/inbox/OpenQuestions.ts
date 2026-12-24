import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  continuedSince,
  DEFAULT_TURN_TIMEOUT_MS,
  decodeTurnSpans,
  stepLimitColumn,
  turnClock,
  turnSpanColumns,
} from "../execution/TurnTimeLimit.ts";

/** Long enough to notice the reminder, open the app and answer. */
const REMIND_BEFORE_MS = 10 * 60_000;

export interface OpenQuestion {
  readonly projectId: ProjectId;
  /** The request whose builder asked: for a feature, the ticket's own request. */
  readonly requestId: FactoryRequestId;
  readonly threadId: ThreadId;
  readonly questionId: string;
  readonly askedAtMs: number;
  /** Null when nothing stops the turn at a known time. */
  readonly answerByMs: number | null;
  /** Null when the first alert is recent enough, or when the server restarted since. */
  readonly remindAtMs: number | null;
}

/**
 * Questions of running metered turns, oldest first. A turn that started before `serverStartedAtMs`
 * keeps its step's limit once this server continued it. Until then only an unanswered question ends it.
 */
export const readOpenQuestions = Effect.fn("Inbox.readOpenQuestions")(function* (
  sql: SqlClient.SqlClient,
  serverStartedAtMs = 0,
  /** Reads every project without it. */
  projectIds?: readonly string[],
) {
  const installed = yield* sql`SELECT 1 FROM sqlite_schema WHERE type IN ('table','index')
    AND name IN ('factory_dispatch_outbox','factory_dispatch_pending_by_project','factory_interpreter_runs',
      'factory_execution_correlations','orchestration_v2_projection_runtime_requests',
      'orchestration_v2_projection_turn_items','orchestration_v2_projection_runs','orchestration_events')`;
  if (installed.length < 8) return [];
  // A finished turn stays 'dispatched', so the status index would walk every turn ever run.
  const rows = yield* sql<
    Omit<OpenQuestion, "answerByMs" | "remindAtMs"> & {
      readonly turnStartedAtMs: number;
      readonly limitMs: number | null;
    } & Parameters<typeof decodeTurnSpans>[0]
  >`
    SELECT d.project_id AS projectId,d.request_id AS requestId,q.thread_id AS threadId,
      q.runtime_request_id AS questionId,
      CAST(ROUND(unixepoch(q.created_at,'subsec')*1000) AS INTEGER) AS askedAtMs,
      d.created_at_ms AS turnStartedAtMs,
      ${stepLimitColumn(sql)},
      ${turnSpanColumns(sql)}
    FROM factory_dispatch_outbox d INDEXED BY factory_dispatch_pending_by_project
    JOIN orchestration_v2_projection_runtime_requests q ON q.thread_id=d.thread_id
      AND q.status='pending' AND q.kind='user_input'
    JOIN factory_execution_correlations c ON c.correlation_id=d.correlation_id
      AND c.project_id=d.project_id AND c.request_id=d.request_id
    LEFT JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id
    WHERE d.status='dispatched' AND d.settled_at_ms IS NULL
      AND ${projectIds ? sql`d.project_id IN ${sql.in(projectIds)}` : sql`TRUE`}
      AND q.payload_json->>'$.responseCapability.type' IS NOT 'not_resumable'
    ORDER BY askedAtMs,q.runtime_request_id`;
  const nowMs = yield* Clock.currentTimeMillis;
  return rows.map(
    ({ projectId, requestId, threadId, questionId, askedAtMs, ...turn }): OpenQuestion => {
      const spans = decodeTurnSpans(turn);
      const timed =
        turn.turnStartedAtMs >= serverStartedAtMs || continuedSince(spans, serverStartedAtMs);
      const { deadlineMs } = turnClock(
        {
          startMs: turn.turnStartedAtMs,
          limitMs: timed ? (turn.limitMs ?? DEFAULT_TURN_TIMEOUT_MS) : Infinity,
          spans,
        },
        nowMs,
      );
      return {
        projectId,
        requestId,
        threadId,
        questionId,
        askedAtMs,
        answerByMs: Number.isFinite(deadlineMs) ? deadlineMs : null,
        remindAtMs:
          Number.isFinite(deadlineMs) &&
          askedAtMs >= serverStartedAtMs &&
          deadlineMs - askedAtMs >= 2 * REMIND_BEFORE_MS
            ? deadlineMs - REMIND_BEFORE_MS
            : null,
      };
    },
  );
});
