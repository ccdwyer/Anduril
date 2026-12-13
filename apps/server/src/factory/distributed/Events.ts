import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { JobView } from "./Protocol.ts";

const maxPage = 100;
export const ConsumerId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
);
const isConsumerId = Schema.is(ConsumerId);

export interface JobEvent {
  readonly cursor: number;
  readonly projectId: string;
  readonly jobId: string;
  readonly state: JobView["state"];
  readonly atMs: number;
}

// Each poll reads committed rows from the authoritative queue, including writes
// made by other server instances. Continue from the last returned cursor.
export const eventsSince = Effect.fn("Factory.eventsSince")(function* (
  projectId: string,
  after: number,
  limit: number,
) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1)
    return [] as readonly JobEvent[];
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    cursor: number | string;
    project_id: string;
    job_id: string;
    state: JobEvent["state"];
    at_ms: number | string;
  }>`SELECT cursor,project_id,job_id,state,at_ms FROM factory_distributed_events
    WHERE project_id=${projectId} AND cursor>${after} ORDER BY cursor LIMIT ${Math.min(limit, maxPage)}`;
  return rows.map((row): JobEvent => ({
    cursor: Number(row.cursor),
    projectId: row.project_id,
    jobId: row.job_id,
    state: row.state,
    atMs: Number(row.at_ms),
  }));
});

// Reading neither advances the checkpoint nor creates empty subscriptions.
// A retry may see the same events until the consumer acknowledges a prefix.
export const readSubscription = Effect.fn("Factory.readSubscription")(function* (
  projectId: string,
  consumerId: string,
  limit: number,
) {
  if (!isConsumerId(consumerId)) return { cursor: 0, events: [] as readonly JobEvent[] };
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    cursor: number | string;
  }>`SELECT cursor FROM factory_distributed_subscriptions
    WHERE project_id=${projectId} AND consumer_id=${consumerId}`;
  const cursor = Number(row?.cursor ?? 0);
  return { cursor, events: yield* eventsSince(projectId, cursor, limit) };
});

export const ackSubscription = Effect.fn("Factory.ackSubscription")(function* (
  projectId: string,
  consumerId: string,
  expectedCursor: number,
  newCursor: number,
) {
  const count = newCursor - expectedCursor;
  if (
    !isConsumerId(consumerId) ||
    !Number.isSafeInteger(expectedCursor) ||
    !Number.isSafeInteger(newCursor) ||
    expectedCursor < 0 ||
    count < 1 ||
    count > maxPage
  )
    return false;
  const sql = yield* SqlClient.SqlClient;
  // The project cursor is unique, so this bounded index range has exactly
  // count rows only if every event through newCursor has committed.
  const contiguous = sql`(SELECT COUNT(*) FROM factory_distributed_events
    WHERE project_id=${projectId} AND cursor>${expectedCursor} AND cursor<=${newCursor})=${count}`;
  const rows =
    expectedCursor === 0
      ? yield* sql`INSERT INTO factory_distributed_subscriptions(project_id,consumer_id,cursor)
        SELECT ${projectId},${consumerId},${newCursor} WHERE ${contiguous}
        ON CONFLICT(project_id,consumer_id) DO NOTHING RETURNING cursor`
      : yield* sql`UPDATE factory_distributed_subscriptions SET cursor=${newCursor}
        WHERE project_id=${projectId} AND consumer_id=${consumerId} AND cursor=${expectedCursor}
        AND ${contiguous} RETURNING cursor`;
  return rows.length === 1;
});
