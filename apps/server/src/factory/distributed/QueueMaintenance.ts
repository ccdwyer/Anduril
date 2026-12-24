import type { FactoryQueueProblem } from "@t3tools/contracts/factory";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as SqlClient from "effect/sql/SqlClient";
import { metricAttributes } from "../../observability/Metrics.ts";
import { runJetStream } from "./JetStream.ts";
import { sweepExpired } from "./JobStore.ts";
import { queueWriterProblem } from "./QueueOwnership.ts";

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
export const makeQueueMonitor = (db: SqlClient.SqlClient) => {
  let lastProblem: FactoryQueueProblem | undefined;
  const postgres = db.onDialectOrElse({ pg: () => true, orElse: () => false });
  return Effect.gen(function* () {
    if (
      yield* Effect.isSuccess(collectQueue.pipe(Effect.provideService(SqlClient.SqlClient, db)))
    ) {
      lastProblem = undefined;
      return;
    }
    yield* Metric.update(health, 0);
    if (!postgres) return;
    const problem = yield* queueWriterProblem(db);
    if (problem && problem !== lastProblem) {
      yield* Effect.logWarning(
        problem === "restart"
          ? "Factory queue writer lost ownership. Check for another coordinator before restarting this server."
          : "Factory queue is unreachable. Check the database connection.",
      );
    }
    lastProblem = problem;
  });
};

export const maintainQueue = Effect.fn("Factory.maintainQueue")(function* (
  db: SqlClient.SqlClient,
) {
  yield* Effect.forkScoped(runJetStream.pipe(Effect.provideService(SqlClient.SqlClient, db)));
  yield* Effect.forkScoped(
    Effect.forever(makeQueueMonitor(db).pipe(Effect.andThen(Effect.sleep("15 seconds")))),
  );
  return db;
});
