import * as Arr from "effect/Array";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { acquireQueueWriter, installQueueFence } from "./QueueOwnership.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import { distributedEventsMigration } from "./EventsMigration.ts";
import { distributedMigration } from "./Migration.ts";
import { checkNotRunMigration, distributedReasonMigration } from "./ReasonMigration.ts";
import { reviewMigration } from "./ReviewMigration.ts";
import { maintainQueue } from "./QueueMaintenance.ts";
import { QueueClient } from "./QueueClient.ts";

const readAuthority = Effect.fn("Factory.readQueueAuthority")(function* (db: SqlClient.SqlClient) {
  const [row] = yield* db<{
    owner: string;
    external: number;
  }>`SELECT owner,external FROM factory_queue_authority WHERE id=1`;
  if (!row) return yield* Effect.fail("Missing queue authority.");
  return row;
});

// This runs only on a new, transactionally created queue while the server holds
// its state-directory lock. Do not resurrect an older SQLite copy on a restart.
const copyQueue = Effect.fn("Factory.copyQueue")(function* (
  db: SqlClient.SqlClient,
  pg: SqlClient.SqlClient,
) {
  const copy = Effect.fn("Factory.copyQueueTable")(function* (name: string) {
    let after = 0;
    while (true) {
      const rows = yield* db<{
        transfer_id: number;
        [key: string]: unknown;
      }>`SELECT rowid AS transfer_id,* FROM ${db(name)} WHERE rowid>${after} ORDER BY rowid LIMIT ${name === "factory_distributed_snapshots" ? 1 : 100}`;
      if (!Arr.isReadonlyArrayNonEmpty(rows)) return;
      const data = Arr.map(rows, ({ transfer_id, ...row }) => {
        after = transfer_id;
        return row;
      });
      yield* pg`INSERT INTO ${pg(name)} ${pg.insert(data)}`;
    }
  });
  yield* copy("factory_distributed_jobs");
  yield* copy("factory_distributed_reviews");
  yield* copy("factory_distributed_snapshots");
  // Replace synthetic insert events with the original history, including cursors.
  yield* pg`DELETE FROM factory_distributed_events`;
  yield* pg`DELETE FROM factory_distributed_event_cursors`;
  yield* copy("factory_distributed_events");
  yield* copy("factory_distributed_subscriptions");
  yield* pg`INSERT INTO factory_distributed_event_cursors(project_id,last_cursor)
 SELECT project_id,MAX(cursor) FROM factory_distributed_events GROUP BY project_id`;
});

export const activateQueue = Effect.fn("Factory.activateQueue")(function* (
  db: SqlClient.SqlClient,
  pg?: SqlClient.SqlClient,
) {
  const authority = yield* readAuthority(db);
  if (!pg) {
    if (authority.external !== 0)
      return yield* Effect.fail("PostgreSQL queue is required. Refusing a stale SQLite queue.");
    return db;
  }
  const owner = authority.owner;
  // 0 local, 1 cutover pending, 2 remote. Persist pending before the remote
  // transaction so a crash between commits cannot silently fork the queue.
  if (authority.external === 0) {
    const busy = yield* db`SELECT 1 FROM factory_distributed_jobs WHERE state='running' LIMIT 1`;
    if (busy.length) return yield* Effect.fail("Drain running workers before moving the queue.");
    // Reject an occupied destination before marking the local queue pending.
    const [existing] = yield* pg<{ occupied: boolean }>`SELECT
      to_regclass('factory_queue_owner') IS NOT NULL OR
      to_regclass('factory_distributed_jobs') IS NOT NULL AS occupied`;
    if (existing?.occupied)
      return yield* Effect.fail("First cutover requires an empty PostgreSQL queue.");
    yield* db`UPDATE factory_queue_authority SET external=1 WHERE id=1 AND external=0`;
  }
  yield* pg.withTransaction(
    Effect.gen(function* () {
      yield* pg`SELECT pg_advisory_xact_lock(174322192,12)`;
      yield* pg`CREATE TABLE IF NOT EXISTS factory_queue_owner(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,version INTEGER NOT NULL)`;
      const [bound] = yield* pg<{
        owner: string;
        version: number;
      }>`SELECT owner,version FROM factory_queue_owner WHERE id=1`;
      if (bound) {
        // An older coordinator refuses a newer queue at this check instead of using it.
        if (bound.owner !== owner || ![1, 2, 3].includes(bound.version))
          return yield* Effect.fail("Queue owner or schema mismatch.");
        if (bound.version === 1) yield* distributedReasonMigration;
        if (bound.version < 3) {
          yield* checkNotRunMigration;
          yield* pg`UPDATE factory_queue_owner SET version=3 WHERE id=1`;
        }
        yield* pg`SELECT job_id FROM factory_distributed_jobs LIMIT 0`;
        return;
      }
      if (authority.external === 2)
        return yield* Effect.fail(
          "The configured queue was previously initialized. Restore its data before restart.",
        );
      yield* distributedMigration;
      yield* reviewMigration;
      yield* distributedEventsMigration;
      yield* distributedReasonMigration;
      yield* checkNotRunMigration;
      yield* copyQueue(db, pg);
      yield* pg`INSERT INTO factory_queue_owner VALUES(1,${owner},3)`;
    }).pipe(Effect.provideService(SqlClient.SqlClient, pg)),
  );
  if (authority.external !== 2) {
    // Clear private copies only after the remote commit. A crash here retries
    // this transaction against the same bound queue without copying again.
    yield* db.withTransaction(
      Effect.gen(function* () {
        yield* db`UPDATE factory_distributed_reviews SET input_json=NULL,result_json=NULL`;
        yield* db`UPDATE factory_distributed_snapshots SET pack=NULL`;
        yield* db`UPDATE factory_queue_authority SET external=2 WHERE id=1`;
      }),
    );
  }
  return pg;
});

export const layer = Layer.effect(
  QueueClient,
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const url = yield* Config.option(Config.Redacted("T3CODE_FACTORY_QUEUE_POSTGRES_URL"));
    if (Option.isNone(url)) return yield* activateQueue(db);
    const parsed = URL.parse(Redacted.value(url.value));
    if (
      !parsed ||
      !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      !parsed.hostname ||
      parsed.search ||
      parsed.hash
    )
      return yield* Effect.fail(
        "Invalid queue URL. Use a dedicated PostgreSQL database without query parameters.",
      );
    const pg = yield* PgClient.make({
      url: url.value,
      ssl: !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname),
      applicationName: "factory-queue-" + SecureRandom.uuidV4Unsafe(),
      maxConnections: 8,
      connectTimeout: "5 seconds",
    });
    yield* acquireQueueWriter(pg);
    yield* activateQueue(db, pg);
    yield* installQueueFence(pg);
    return pg;
  }).pipe(
    Effect.flatMap(maintainQueue),
    Effect.catch((error) =>
      Effect.die(
        new Error(
          typeof error === "string"
            ? error
            : "Factory queue unavailable. Check database connectivity, ownership and migration status.",
        ),
      ),
    ),
  ),
).pipe(Layer.provide(Reactivity.layer));
