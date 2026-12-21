import { type ProjectId, QUESTION_REMINDER_MIN_LEFT_MS } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { MAX_CHECK_RERUNS, openCheck } from "../distributed/PausedChecks.ts";
import { readOpenQuestions } from "../inbox/OpenQuestions.ts";

export type PersonWaitKind = "question_asked" | "question_reminder" | "check_paused";

/** A build that goes on only after a person acts. */
export interface PersonWait {
  readonly projectId: ProjectId;
  readonly kind: PersonWaitKind;
  /** The same question or the same step of a run keeps its key, however often it is read. */
  readonly key: string;
  readonly requestId: string;
  readonly runId: string | null;
  readonly dueAtMs: number | null;
  /** On a reminder: only destinations that were told of the question by then get it. */
  readonly toldByMs?: number;
}

export const isPersonWait = (kind: string): kind is PersonWaitKind =>
  kind === "question_asked" || kind === "question_reminder" || kind === "check_paused";

const serverStartedAtMs = Math.floor(performance.timeOrigin);

/** Everything the project waits on a person for, while there is time to act. Without approvals. */
export const readPersonWaits = Effect.fn("PersonWaits.read")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
) {
  const waits: PersonWait[] = [];
  const now = yield* Clock.currentTimeMillis;
  for (const question of yield* readOpenQuestions(sql, serverStartedAtMs, [projectId])) {
    if (question.answerByMs !== null && question.answerByMs <= now) continue;
    const wait = {
      projectId: question.projectId,
      key: question.questionId,
      requestId: question.requestId,
      runId: null,
      dueAtMs: question.answerByMs,
    };
    waits.push({ ...wait, kind: "question_asked" });
    if (
      question.remindAtMs !== null &&
      question.answerByMs !== null &&
      question.remindAtMs <= now &&
      now <= question.answerByMs - QUESTION_REMINDER_MIN_LEFT_MS
    )
      waits.push({ ...wait, kind: "question_reminder", toldByMs: question.remindAtMs });
  }
  const installed = yield* sql`SELECT 1 FROM sqlite_schema
    WHERE type='table' AND name='factory_paused_checks'`;
  if (!installed.length) return waits;
  // Paused rows stay after their run goes on, so start from the few runs that are running.
  const checks = yield* sql<{
    readonly projectId: ProjectId;
    readonly requestId: string;
    readonly runId: string;
    readonly nodeId: string;
    readonly dueAtMs: number;
  }>`SELECT p.project_id AS projectId,p.request_id AS requestId,p.run_id AS runId,
      p.node_id AS nodeId,p.ends_at_ms AS dueAtMs
    FROM factory_interpreter_runs r INDEXED BY factory_interpreter_runs_by_status
    CROSS JOIN factory_paused_checks p ON ${openCheck(sql)}
    WHERE r.project_id=${projectId} AND p.paused_at_ms IS NOT NULL
      AND p.ends_at_ms>${now} AND p.presses<${MAX_CHECK_RERUNS}`;
  for (const { nodeId, ...check } of checks)
    waits.push({ ...check, kind: "check_paused", key: `${check.runId}:${nodeId}` });
  return waits;
});

/** The redacted title on the request's card. A ticket without its own card shows its feature's. */
export const readRequestTitle = Effect.fn("PersonWaits.readTitle")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  requestId: string,
) {
  const titleOf = (request: string) =>
    sql<{ title: string }>`SELECT redacted_summary AS title FROM factory_work_items
      WHERE request_id=${request} AND project_id=${projectId} ORDER BY updated_at_ms DESC LIMIT 1`;
  const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type='table'
    AND name IN ('factory_work_items','factory_feature_children','factory_feature_runs')`;
  if (!tables.some((table) => table.name === "factory_work_items")) return null;
  const [own] = yield* titleOf(requestId);
  if (own || tables.length < 3) return own?.title ?? null;
  const [feature] = yield* sql<{ request: string }>`SELECT f.request_id AS request
    FROM factory_feature_children c JOIN factory_feature_runs f ON f.feature_id=c.feature_id
    WHERE c.project_id=${projectId} AND c.request_id=${requestId} LIMIT 1`;
  return feature ? ((yield* titleOf(feature.request))[0]?.title ?? null) : null;
});
