import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// A queue can outlive the single host which owns the execution ledger. One
// dedicated PG connection keeps the writer lock for that coordinator's scope.
// Every connection in the pool carries a fresh per-start application name.
export const acquireQueueWriter = Effect.fn("Factory.acquireQueueWriter")(function* (
  pg: SqlClient.SqlClient,
) {
  const session = yield* pg.reserve;
  const [row] = yield* session.execute(
    "SELECT pg_try_advisory_lock(174322192,13) AS acquired",
    [],
    undefined,
  );
  if (row?.acquired !== true) return yield* Effect.fail("Another coordinator owns this queue.");
  yield* Effect.addFinalizer(() =>
    session.execute("SELECT pg_advisory_unlock(174322192,13)", [], undefined).pipe(Effect.ignore),
  );
});

const ownsQueue = (pg: SqlClient.SqlClient) => pg`EXISTS (
        SELECT 1 FROM pg_catalog.pg_locks l
        JOIN pg_catalog.pg_stat_activity a ON a.pid=l.pid AND a.datid=l.database
        WHERE a.datname=current_database() AND a.application_name=current_setting('application_name')
          AND l.locktype='advisory' AND l.classid=174322192 AND l.objid=13
          AND l.objsubid=2 AND l.granted AND l.mode='ExclusiveLock'
      )`;

export const queueWriterProblem = (pg: SqlClient.SqlClient) =>
  pg<{ owned: boolean }>`SELECT ${ownsQueue(pg)} AS owned`.pipe(
    Effect.timeout("1 second"),
    Effect.map((rows) => (rows[0]?.owned ? undefined : ("restart" as const))),
    Effect.orElseSucceed(() => "unreachable" as const),
  );

// Refuse writes if the lock connection disappears, even if other connections
// from that process are still healthy. The advisory key is database scoped.
export const installQueueFence = Effect.fn("Factory.installQueueFence")(function* (
  pg: SqlClient.SqlClient,
) {
  yield* pg.withTransaction(
    Effect.gen(function* () {
      yield* pg`CREATE OR REPLACE FUNCTION factory_require_queue_writer() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NOT ${ownsQueue(pg)} THEN
        RAISE EXCEPTION 'Factory queue writer lost ownership';
      END IF;
      RETURN NULL;
    END;
  $$`;
      for (const table of [
        "factory_distributed_jobs",
        "factory_distributed_reviews",
        "factory_distributed_snapshots",
        "factory_distributed_subscriptions",
      ]) {
        yield* pg`CREATE OR REPLACE TRIGGER factory_fence_queue BEFORE INSERT OR UPDATE OR DELETE ON ${pg(table)}
      FOR EACH STATEMENT EXECUTE FUNCTION factory_require_queue_writer()`;
      }
    }),
  );
});
