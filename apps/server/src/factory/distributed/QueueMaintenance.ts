import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as SqlClient from "effect/sql/SqlClient";
import { metricAttributes } from "../../observability/Metrics.ts";
import { runJetStream } from "./JetStream.ts";
import { sweepExpired } from "./JobStore.ts";

const jobs = Metric.gauge("factory_queue_jobs", {
  description: "Remote jobs currently awaiting or holding a lease.",
});
const oldest = Metric.gauge("factory_queue_oldest_wait_seconds", {
  description: "Age of the oldest unclaimed remote job.",
});
const health = Metric.gauge("factory_queue_available", {
  description: "Last lease sweep and metrics query succeeded.",
});
export const collectQueue = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sweepExpired;
  const now = yield* Clock.currentTimeMillis;
  const rows = yield* sql<{
    state: string;
    total: number | string;
    first_ms: number | string;
  }>`SELECT state,COUNT(*) AS total,MIN(created_at_ms) AS first_ms
   FROM factory_distributed_jobs WHERE state IN ('queued','running') GROUP BY state`;
  let wait = 0;
  for (const state of ["queued", "running"]) {
    const group = rows.find((row) => row.state === state);
    yield* Metric.update(
      Metric.withAttributes(jobs, metricAttributes({ state })),
      Number(group?.total ?? 0),
    );
    if (state === "queued" && group) wait = Math.max(0, (now - Number(group.first_ms)) / 1000);
  }
  yield* Metric.update(oldest, wait);
  yield* Metric.update(health, 1);
  return wait;
});
export const maintainQueue = Effect.fn("Factory.maintainQueue")(function* (
  db: SqlClient.SqlClient,
) {
  const provide = Effect.provideService(SqlClient.SqlClient, db);
  yield* Effect.forkScoped(runJetStream.pipe(provide));
  yield* Effect.forkScoped(
    Effect.forever(
      collectQueue.pipe(
        Effect.catch(() => Metric.update(health, 0)),
        Effect.andThen(Effect.sleep("15 seconds")),
        provide,
      ),
    ),
  );
  return db;
});
