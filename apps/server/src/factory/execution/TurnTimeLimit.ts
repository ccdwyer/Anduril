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
}
export const NO_SPANS: TurnSpans = { questions: [], work: [] };

const decodeSpans = Schema.decodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.Number, Schema.NullOr(Schema.Number)]))),
);
export const decodeTurnSpans = (row: {
  readonly questionSpans: string;
  readonly workSpans: string;
}): TurnSpans => ({
  questions: decodeSpans(row.questionSpans),
  work: decodeSpans(row.workSpans),
});

/**
 * Columns with the spans of the turn in `d`, a factory_dispatch_outbox row. Codex's `async:`
 * questions never block the turn. A question that ended without a recorded time counts as no wait.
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
      WHERE i.thread_id=d.thread_id AND i.type='subagent') AS workSpans`;
};

export const readTurnSpans = Effect.fn("TurnTimeLimit.readTurnSpans")(function* (
  sql: SqlClient.SqlClient,
  dispatchId: string,
) {
  const [row] = yield* sql<{ questionSpans: string; workSpans: string }>`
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

/** Time until `nowMs` in which the turn only waited for a person. */
export const waitedMs = ({ questions, work }: TurnSpans, startMs: number, nowMs: number) =>
  covered([...questions, ...work], startMs, nowMs) - covered(work, startMs, nowMs);

/**
 * When a turn must stop. The turn's timer, the Board and restart recovery all use this. Answering
 * never adds working time, so many short questions gain nothing. After a restart nothing times the
 * turn's work: pass an infinite limit, and only an open question sets a deadline.
 */
export const turnClock = (
  turn: { readonly startMs: number; readonly limitMs: number; readonly spans: TurnSpans },
  atMs: number,
) => {
  const nowMs = Math.max(atMs, turn.startMs);
  const remainingMs =
    turn.limitMs - (nowMs - turn.startMs - waitedMs(turn.spans, turn.startMs, nowMs));
  const open = turn.spans.questions.filter(([, endMs]) => endMs === null);
  const answerByMs = Math.min(...open.map(([askedAtMs]) => askedAtMs + ANSWER_LIMIT_MS));
  const paused = open.length > 0 && turn.spans.work.every(([, endMs]) => endMs !== null);
  return {
    remainingMs,
    deadlineMs: paused && remainingMs > 0 ? answerByMs : Math.min(answerByMs, nowMs + remainingMs),
  };
};
