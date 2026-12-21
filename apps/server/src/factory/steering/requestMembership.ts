import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** Upstream run states that mean the request is running, or about to: a queued run starts next. */
export const ACTIVE_RUN_STATES = ["queued", "preparing", "starting", "running", "waiting"];

const decodeThreadIds = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

export interface ThreadRequest {
  readonly requestId: string;
  readonly running: boolean;
  /** `running` for more than a paused queue, which starts nothing until a person resumes it. */
  readonly working: boolean;
  /** The thread is a Factory step's own, or a subagent under one, not a person's chat. */
  readonly factoryStep: boolean;
  readonly threadIds: ReadonlyArray<string>;
}

/**
 * The one test for a Factory step's own thread, over its role row and projection payload. A
 * workflow step's chat is created the same way, but Factory does not run it.
 */
const stepThread = (sql: SqlClient.SqlClient, payload: string) =>
  sql.literal(`(role.creation_path = 'server/root' AND role.thread_id <> role.request_key
    AND json_extract(${payload}, '$.lineage.workflowStep') IS NOT 1)`);

/** Real chains are a few threads long; a longer one, or a loop, has no top we can trust. */
const MAX_LINEAGE = 64;

/** Runs on the send path, so it reads by key only; a test pins its plan. */
export const lineageQuery = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<{ readonly role: string | null; readonly own: number | null }>`
  WITH RECURSIVE up (thread_id, payload_json, next_id, depth) AS (
    SELECT t.thread_id, t.payload_json,
      COALESCE(json_extract(t.payload_json, '$.lineage.parentThreadId'), s.spawner_thread_id), 1
    FROM orchestration_v2_projection_threads t
    LEFT JOIN factory_thread_spawners s ON s.thread_id = t.thread_id
    WHERE t.thread_id = ${threadId}
    UNION ALL
    SELECT t.thread_id, t.payload_json,
      COALESCE(json_extract(t.payload_json, '$.lineage.parentThreadId'), s.spawner_thread_id),
      up.depth + 1
    FROM up JOIN orchestration_v2_projection_threads t ON t.thread_id = up.next_id
    LEFT JOIN factory_thread_spawners s ON s.thread_id = t.thread_id
    WHERE up.depth < ${MAX_LINEAGE}
  )
  SELECT (SELECT role FROM factory_thread_roles WHERE thread_id = ${threadId}) AS role,
    MAX(up.next_id IS NULL AND json_extract(up.payload_json, '$.createdBy') = 'user'
        AND COALESCE(role.request_key = up.thread_id, 1))
      AND NOT MAX(COALESCE(${stepThread(sql, "up.payload_json")}, 0)
        -- A build could have started the workflow; nothing records it.
        OR json_extract(up.payload_json, '$.lineage.workflowStep') IS 1
        -- An agent's fork records only its source, not who made it.
        OR (json_extract(up.payload_json, '$.lineage.relationshipToParent') IS 'fork'
          AND json_extract(up.payload_json, '$.createdBy') IS NOT 'user')
        -- Two origins contradict each other.
        OR (json_extract(up.payload_json, '$.lineage.parentThreadId') IS NOT NULL
          AND s.thread_id IS NOT NULL)) AS own
  FROM up LEFT JOIN factory_thread_roles role ON role.thread_id = up.thread_id
  LEFT JOIN factory_thread_spawners s ON s.thread_id = up.thread_id
`;

/**
 * Whether a thread's unpriced turns could be a build's work; unlike `factoryStep`, through forks
 * and agent-started threads too. It is a person's own only when the walk ends at a top-level
 * thread a person made for its own request: a gap, a loop or any other top hides its origin.
 */
export const partOfBuild = Effect.fn("FactoryRequestMembership.partOfBuild")(function* (
  threadId: string,
) {
  const [row] = yield* lineageQuery(yield* SqlClient.SqlClient, threadId);
  return row?.role === "builder" && row.own !== 1;
});

/** Whether a thread is a person's own chat, or an agent's below one; a gap or a loop is neither. */
export const isPersonsOwn = Effect.fn("FactoryRequestMembership.isPersonsOwn")(function* (
  threadId: string,
) {
  const [row] = yield* lineageQuery(yield* SqlClient.SqlClient, threadId);
  return row?.own === 1;
});

/** The message that began a run, through the restart continuations in between. By key only too. */
export const runStarterQuery = (sql: SqlClient.SqlClient, threadId: string, runId: string) =>
  sql<{
    readonly created_by: string | null;
    readonly sender: string | null;
    readonly scheduled: string | null;
  }>`
  WITH RECURSIVE chain (message_id, continued_id) AS (
    SELECT json_extract(payload_json, '$.userMessageId'),
      json_extract(payload_json, '$.restartContinuationOfRunId')
    FROM orchestration_v2_projection_runs WHERE run_id = ${runId} AND thread_id = ${threadId}
    UNION
    SELECT json_extract(r.payload_json, '$.userMessageId'),
      json_extract(r.payload_json, '$.restartContinuationOfRunId')
    FROM chain JOIN orchestration_v2_projection_runs r
      ON r.run_id = chain.continued_id AND r.thread_id = ${threadId}
  )
  SELECT json_extract(m.payload_json, '$.createdBy') AS created_by,
    json_extract(m.payload_json, '$.senderThreadId') AS sender,
    json_extract(m.payload_json, '$.scheduledTaskId') AS scheduled
  FROM chain JOIN orchestration_v2_projection_messages m
    ON m.message_id = chain.message_id AND m.thread_id = ${threadId}
  WHERE chain.continued_id IS NULL
`;

/** Whether a person typed the message that began this run. */
export const begunByPerson = Effect.fn("FactoryRequestMembership.begunByPerson")(function* (
  threadId: string,
  runId: string,
) {
  const [starter] = yield* runStarterQuery(yield* SqlClient.SqlClient, threadId, runId);
  // A schedule's message carries its owner's stamp, though nobody was there.
  return starter?.created_by === "user" && starter.scheduled === null;
});

/** Whether a person, or an agent of a person's own chat, began this run. Unknown counts as no. */
export const begunOutsideBuild = Effect.fn("FactoryRequestMembership.begunOutsideBuild")(function* (
  threadId: string,
  runId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [starter] = yield* runStarterQuery(sql, threadId, runId);
  // A schedule's message carries its owner's stamp, though nobody was there.
  if (starter === undefined || starter.scheduled !== null) return false;
  if (starter.created_by === "user") return true;
  if (starter.created_by !== "agent" || starter.sender === null) return false;
  return yield* isPersonsOwn(starter.sender);
});

/**
 * What began the turn whose helper finished: the messages before it, back through the results and
 * restarts in between. A background command names no turn, so there it is every turn of the chat.
 */
export const workStartersQuery = (
  sql: SqlClient.SqlClient,
  threadId: string,
  runId: string | null,
) => sql<{
  readonly created_by: string | null;
  readonly source: string | null;
  readonly sender: string | null;
  readonly scheduled: string | null;
  readonly notified_by: string | null;
}>`
  WITH RECURSIVE chain (message_id, before_id) AS (
    SELECT m.message_id, COALESCE(json_extract(r.payload_json, '$.restartContinuationOfRunId'),
      json_extract(m.payload_json, '$.delegatedCompletion.parentRunId'))
    FROM orchestration_v2_projection_runs r JOIN orchestration_v2_projection_messages m
      ON m.message_id = json_extract(r.payload_json, '$.userMessageId') AND m.thread_id = ${threadId}
    WHERE r.thread_id = ${threadId} AND ${runId === null ? sql`1` : sql`r.run_id = ${runId}`}
    UNION
    SELECT m.message_id, COALESCE(json_extract(r.payload_json, '$.restartContinuationOfRunId'),
      json_extract(m.payload_json, '$.delegatedCompletion.parentRunId'))
    FROM chain JOIN orchestration_v2_projection_runs r
      ON r.run_id = chain.before_id AND r.thread_id = ${threadId}
    JOIN orchestration_v2_projection_messages m
      ON m.message_id = json_extract(r.payload_json, '$.userMessageId') AND m.thread_id = ${threadId}
  )
  SELECT DISTINCT json_extract(m.payload_json, '$.createdBy') AS created_by,
    json_extract(m.payload_json, '$.creationSource') AS source,
    json_extract(m.payload_json, '$.senderThreadId') AS sender,
    json_extract(m.payload_json, '$.scheduledTaskId') AS scheduled,
    json_extract(m.payload_json, '$.notification.source.kind') AS notified_by
  FROM chain JOIN orchestration_v2_projection_messages m ON m.message_id = chain.message_id
  WHERE chain.before_id IS NULL
`;

/**
 * Whether no build began the work a chat's own turn left running. A turn began outside one when a
 * person or an agent of a person's own chat sent its message. A schedule's does not count, since
 * nothing records which agent last wrote its prompt. An earlier background result passed this test.
 */
export const workBegunOutsideBuild = Effect.fn("FactoryRequestMembership.workBegunOutsideBuild")(
  function* (threadId: string, runId: string | null) {
    const starters = yield* workStartersQuery(yield* SqlClient.SqlClient, threadId, runId);
    for (const { created_by, source, sender, scheduled, notified_by } of starters) {
      if (scheduled !== null) return false;
      if (created_by === "user") continue;
      if (created_by !== "agent") return false;
      if (sender !== null ? yield* isPersonsOwn(sender) : isBackgroundResult(source, notified_by))
        continue;
      return false;
    }
    return starters.length > 0;
  },
);

/** By kind, since a stored message does not keep its command. */
const isBackgroundResult = (source: string | null, kind: string | null) =>
  (source === "server" || source === "provider") &&
  kind !== null &&
  ["background_command", "background_task", "command", "subagent", "monitor"].includes(kind);

/**
 * From upstream's projection and immutable roles, which commit with each command.
 * The request: the thread's subagent chain up to its first non-subagent thread (or a workflow
 * step's whole run), and every subagent below. A fork or side chat starts its own request.
 */
export const makeRequestOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.fn("FactoryRequestMembership.requestOf")(function* (threadId: string) {
    const [row] = yield* sql<{
      readonly request_id: string;
      readonly running: number;
      readonly working: number;
      readonly factory_step: number | null;
      readonly thread_ids: string;
    }>`
      WITH RECURSIVE up (thread_id, payload_json) AS (
        SELECT thread_id, payload_json
        FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
        UNION
        SELECT t.thread_id, t.payload_json
        FROM orchestration_v2_projection_threads t JOIN up
          ON t.thread_id = json_extract(up.payload_json, '$.lineage.parentThreadId')
        WHERE json_extract(up.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      ),
      root AS (
        SELECT up.thread_id, role.request_key,
          ${stepThread(sql, "up.payload_json")} AS factory_step,
          CASE WHEN json_extract(payload_json, '$.lineage.workflowStep') = 1
            THEN json_extract(payload_json, '$.workflowRun.runId') END AS workflow_run_id
        FROM up LEFT JOIN factory_thread_roles role ON role.thread_id = up.thread_id
        WHERE json_extract(payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      ),
      request_roots AS (
        SELECT thread_id FROM root
        UNION
        -- Metered work and its PM chat have separate upstream roots.
        SELECT r.thread_id FROM factory_thread_roles r JOIN root ON r.request_key = root.request_key
        WHERE r.creation_path = 'server/root' OR r.thread_id = r.request_key
        UNION
        SELECT t.thread_id FROM orchestration_v2_projection_threads t JOIN root
          ON root.workflow_run_id IS NOT NULL
            AND json_extract(t.payload_json, '$.lineage.workflowStep') = 1
            AND json_extract(t.payload_json, '$.workflowRun.runId') = root.workflow_run_id
      ),
      -- UNION keeps each thread once, so the walks end without a depth limit.
      request_threads (thread_id) AS (
        SELECT thread_id FROM request_roots
        UNION
        SELECT t.thread_id
        FROM orchestration_v2_projection_threads t JOIN request_threads down
          ON json_extract(t.payload_json, '$.lineage.parentThreadId') = down.thread_id
        WHERE json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      )
      SELECT
        COALESCE('workflow:' || root.workflow_run_id, root.request_key, root.thread_id) AS request_id,
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.thread_id IN (SELECT thread_id FROM request_threads)
            AND r.status IN ${sql.in(ACTIVE_RUN_STATES)}
        ) AS running,
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.thread_id IN (SELECT thread_id FROM request_threads)
            AND r.status IN ${sql.in(ACTIVE_RUN_STATES)}
            AND NOT (r.status = 'queued' AND json_extract(r.payload_json, '$.queueHeld') IS 1)
        ) AS working,
        root.factory_step,
        (SELECT json_group_array(thread_id) FROM request_threads) AS thread_ids
      FROM root
      -- A root the drain kept stock is no factory request.
      WHERE NOT EXISTS (
        SELECT 1 FROM factory_stock_threads s WHERE s.thread_id = root.thread_id
      )
    `;
    if (row === undefined) return null;
    // SQLite's own json_group_array: a failure here is a bug, not a state to handle.
    const threadIds = yield* Effect.orDie(decodeThreadIds(row.thread_ids));
    return {
      requestId: row.request_id,
      running: row.running === 1,
      working: row.working === 1,
      factoryStep: row.factory_step === 1,
      threadIds,
    } satisfies ThreadRequest;
  });
});

/** Whether `ancestor` is a subagent parent of `threadId`, at any depth, in upstream lineage. */
export const makeIsDescendant = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.fn("FactoryRequestMembership.isDescendant")(function* (
    threadId: string,
    ancestor: string,
  ) {
    const rows = yield* sql`
      WITH RECURSIVE up (thread_id) AS (
        SELECT json_extract(payload_json, '$.lineage.parentThreadId')
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
          AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
        UNION
        SELECT json_extract(t.payload_json, '$.lineage.parentThreadId')
        FROM orchestration_v2_projection_threads t JOIN up ON t.thread_id = up.thread_id
        WHERE json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      )
      SELECT 1 FROM up WHERE thread_id = ${ancestor} LIMIT 1
    `;
    return rows.length > 0;
  });
});
