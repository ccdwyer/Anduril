import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

/** How long a metered provider turn may run when its workflow step sets no limit. */
export const DEFAULT_TURN_TIMEOUT_MS = 300_000;
/** How long a person has to answer each question before its turn is stopped. */
export const ANSWER_LIMIT_MS = 30 * 60_000;
/** Saved with the stop, so the receipt can name the limit. */
export const TURN_TIME_LIMIT = "The step's time limit was reached.";

type Span = readonly [startMs: number, endMs: number | null];
/** A null end is still open. */
export interface TurnSpans {
  /** Questions the turn waited on. */
  readonly questions: ReadonlyArray<Span>;
  /** Subagents: while one works, a question does not stop the clock. */
  readonly work: ReadonlyArray<Span>;
  /** From when a server stop or crash cut the turn until a server continued it. */
  readonly downtime: ReadonlyArray<Span>;
}
export const NO_SPANS: TurnSpans = { questions: [], work: [], downtime: [] };

const decodeSpans = Schema.decodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.Number, Schema.NullOr(Schema.Number)]))),
);
export const decodeTurnSpans = (row: {
  readonly questionSpans: string;
  readonly workSpans: string;
  readonly downtimeSpans: string;
}): TurnSpans => ({
  questions: decodeSpans(row.questionSpans),
  work: decodeSpans(row.workSpans),
  downtime: decodeSpans(row.downtimeSpans),
});

/**
 * Columns with the spans of the turn in `d`, a factory_dispatch_outbox row. Codex's `async:`
 * questions never block the turn. A question that ended without a recorded time counts as no wait.
 * A clean stop records when it cut the turn. After a crash the next start does, so the downtime
 * begins at the thread's last event before that start.
 */
export const turnSpanColumns = (sql: SqlClient.SqlClient) => {
  const ms = (time: string) =>
    sql.literal(`CAST(ROUND(unixepoch(${time},'subsec')*1000) AS INTEGER)`);
  return sql`(SELECT json_group_array(json_array(${ms("w.created_at")},CASE
        WHEN w.status='pending' AND w.payload_json->>'$.responseCapability.type'='live' THEN NULL
        ELSE COALESCE(${ms("w.resolved_at")},${ms("w.created_at")}) END))
      FROM orchestration_v2_projection_runtime_requests w
      WHERE w.thread_id=d.thread_id AND w.kind='user_input' AND ${ms("w.created_at")}>=d.created_at_ms
        AND COALESCE(w.payload_json->>'$.nativeRequestRef.nativeId','') NOT LIKE 'async:%') AS questionSpans,
    (SELECT json_group_array(json_array(COALESCE(${ms("i.payload_json->>'$.startedAt'")},d.created_at_ms),
        CASE WHEN i.status IN ('pending','running','waiting') THEN NULL
        ELSE ${ms("COALESCE(i.payload_json->>'$.completedAt',i.updated_at)")} END))
      FROM orchestration_v2_projection_turn_items i
      WHERE i.thread_id=d.thread_id AND i.type='subagent') AS workSpans,
    (SELECT json_group_array(json_array(${ms(`COALESCE((SELECT e.occurred_at FROM orchestration_events e
          WHERE e.application_event_version=2 AND e.aggregate_kind='thread'
            AND e.stream_id=cut.thread_id AND e.sequence<(
            SELECT MIN(s.sequence) FROM orchestration_events s WHERE s.command_id=
              'command:runtime-reconcile:startup:'||cut.thread_id||':'||cut.completed_at)
          ORDER BY e.sequence DESC LIMIT 1),cut.completed_at,next.requested_at)`)},${ms("next.requested_at")}))
      FROM orchestration_v2_projection_runs next JOIN orchestration_v2_projection_runs cut
        ON cut.run_id=json_extract(next.payload_json,'$.restartContinuationOfRunId')
      WHERE next.thread_id=d.thread_id AND json_valid(next.payload_json)
        AND json_extract(next.payload_json,'$.restartContinuationOfRunId') IS NOT NULL
        AND ${ms("next.requested_at")}>=d.created_at_ms) AS downtimeSpans`;
};

/** The limit of the step in `d` when its workflow sets one; `r` is the step's interpreter run. */
export const stepLimitColumn = (sql: SqlClient.SqlClient) =>
  sql.literal(`(SELECT n.value->>'$.budget.maxDurationMs'
    FROM json_each(r.definition_snapshot_json,'$.nodes') n
    WHERE n.value->>'$.nodeId'=d.node_id LIMIT 1) AS limitMs`);

export const readStepLimit = Effect.fn("TurnTimeLimit.readStepLimit")(function* (
  sql: SqlClient.SqlClient,
  dispatchId: string,
) {
  const [row] = yield* sql<{ readonly limitMs: number | null }>`
    SELECT ${stepLimitColumn(sql)} FROM factory_dispatch_outbox d
    JOIN factory_execution_correlations c ON c.correlation_id=d.correlation_id
    JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id
    WHERE d.dispatch_id=${dispatchId}`;
  return row?.limitMs ?? null;
});

export const readTurnSpans = Effect.fn("TurnTimeLimit.readTurnSpans")(function* (
  sql: SqlClient.SqlClient,
  dispatchId: string,
) {
  const [row] = yield* sql<Parameters<typeof decodeTurnSpans>[0]>`
    SELECT ${turnSpanColumns(sql)} FROM factory_dispatch_outbox d WHERE d.dispatch_id=${dispatchId}`;
  return row ? decodeTurnSpans(row) : NO_SPANS;
});

const covered = (spans: ReadonlyArray<Span>, startMs: number, nowMs: number) => {
  const clamp = (ms: number) => Math.min(Math.max(ms, startMs), nowMs);
  let total = 0;
  let reached = startMs;
  for (const [from, to] of spans.toSorted((a, b) => a[0] - b[0])) {
    const end = clamp(to ?? nowMs);
    total += Math.max(0, end - Math.max(reached, clamp(from)));
    reached = Math.max(reached, end);
  }
  return total;
};

/** Time until `nowMs` in which the turn only waited for a person, or its server was down. */
export const pausedMs = (
  { questions, work, downtime }: TurnSpans,
  startMs: number,
  nowMs: number,
) => {
  const total = (...spans: ReadonlyArray<Span>) => covered(spans, startMs, nowMs);
  // A subagent does not work through downtime, and a question open then counts once.
  const worked = total(...work, ...downtime) - total(...downtime);
  return total(...questions, ...work, ...downtime) - worked;
};

/**
 * Whether the server that started at `serverStartedAtMs` continued the turn. Before that the end of
 * the downtime is unknown, and it would count as work.
 */
export const continuedSince = ({ downtime }: TurnSpans, serverStartedAtMs: number) =>
  downtime.some(([, endMs]) => endMs !== null && endMs >= serverStartedAtMs);

/**
 * When a turn must stop. The turn's timer, the Board and restart recovery all use this. Answering
 * never adds working time, so many short questions gain nothing. With an infinite limit only an
 * open question sets a deadline.
 */
export const turnClock = (
  turn: { readonly startMs: number; readonly limitMs: number; readonly spans: TurnSpans },
  atMs: number,
) => {
  const nowMs = Math.max(atMs, turn.startMs);
  const remainingMs =
    turn.limitMs - (nowMs - turn.startMs - pausedMs(turn.spans, turn.startMs, nowMs));
  const open = turn.spans.questions.filter(([, endMs]) => endMs === null);
  const answerByMs = Math.min(...open.map(([askedAtMs]) => askedAtMs + ANSWER_LIMIT_MS));
  const paused = open.length > 0 && turn.spans.work.every(([, endMs]) => endMs !== null);
  return {
    remainingMs,
    deadlineMs: paused && remainingMs > 0 ? answerByMs : Math.min(answerByMs, nowMs + remainingMs),
  };
};
