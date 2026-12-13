import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Redacted from "effect/Redacted";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";
import { ackSubscription, eventsSince, readSubscription } from "./Events.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import * as Jobs from "./JobStore.ts";
import { distributedMigration } from "./Migration.ts";
import { reviewMigration } from "./ReviewMigration.ts";

const job = {
  projectId: "alpha",
  jobId: "job",
  actionId: "lint",
  requestId: "request",
  runId: "run",
  stepId: "step",
  revision: "a".repeat(40),
  version: 1,
  timeoutMs: 60_000,
  capability: "node.build",
  contentSha256: "b".repeat(64),
};
const db = NodeSqliteClient.layer({ filename: ":memory:" });
const init = Effect.gen(function* () {
  yield* distributedMigration;
  yield* reviewMigration;
});

it.effect(
  "replays committed transitions across database connections without leaking another project or duplicating renewals",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "factory-events-" });
      const filename = dir + "/queue.sqlite";
      const reader = NodeSqliteClient.layer({ filename });
      const writer = NodeSqliteClient.layer({ filename });
      const read = (after: number) => eventsSince("alpha", after, 2).pipe(Effect.provide(reader));
      yield* Effect.gen(function* () {
        yield* init;
        yield* distributedEventsMigration;
        yield* Jobs.enqueue(job);
        yield* Jobs.enqueue({ ...job, projectId: "beta", jobId: "private" });
        const claim = yield* Jobs.claim({
          workerId: "worker",
          slots: 1,
          actions: [
            {
              projectId: job.projectId,
              actionId: job.actionId,
              contentSha256: job.contentSha256,
              version: 1,
              capabilities: [job.capability],
            },
          ],
        });
        assert.isNotNull(claim);
        yield* Jobs.renew("worker", job.jobId, claim.leaseToken);
        assert.deepStrictEqual(yield* read(0), [
          { projectId: "alpha", jobId: "job", cursor: 1, atMs: 0, state: "queued" },
          { projectId: "alpha", jobId: "job", cursor: 2, atMs: 0, state: "running" },
        ]);
        const receipt = { ok: true, exitCode: 0, outputSha256: "c".repeat(64) };
        yield* Jobs.finish("worker", job.jobId, claim.leaseToken, receipt);
        yield* Jobs.finish("worker", job.jobId, claim.leaseToken, receipt);
        yield* Jobs.cancel(job.jobId);
      }).pipe(Effect.provide(writer));
      assert.deepStrictEqual(yield* read(2), [
        { projectId: "alpha", jobId: "job", cursor: 3, atMs: 0, state: "passed" },
      ]);
      assert.deepStrictEqual(yield* read(3), []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "rolls back events and private payload cleanup together and removes the builder prompt on real cancellation",
  () =>
    Effect.gen(function* () {
      yield* init;
      yield* distributedEventsMigration;
      const sql = yield* SqlClient.SqlClient;
      const input = { model: "codex", workerId: "worker", prompt: "private instructions" };
      const build = { ...job, actionId: "build.codex" };
      const pack = Uint8Array.of(1, 2, 3);
      yield* Jobs.enqueueReview(build, input, pack);
      const rows = sql<{ pack_size: number | null; prompt: string | null; digest: string }>`
    SELECT length(s.pack) AS pack_size,r.input_json AS prompt,s.pack_sha256 AS digest
    FROM factory_distributed_snapshots s JOIN factory_distributed_reviews r ON r.job_id=s.job_id`;
      const [before] = yield* rows;
      assert.isDefined(before);
      assert.strictEqual(before.pack_size, 3);
      assert.include(before.prompt ?? "", input.prompt);
      const rollback = yield* Effect.flip(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* Jobs.cancel(job.jobId);
            assert.strictEqual((yield* eventsSince(job.projectId, 1, 1))[0]?.state, "cancelled");
            return yield* Effect.fail("rollback");
          }),
        ),
      );
      assert.strictEqual(rollback, "rollback");
      assert.deepStrictEqual(yield* rows, [before]);
      assert.isEmpty(yield* eventsSince(job.projectId, 1, 100));
      yield* Jobs.cancel(job.jobId);
      yield* Jobs.enqueueReview(build, input, pack);
      const [after] = yield* rows;
      assert.isNull(after?.pack_size);
      assert.isNull(after?.prompt);
      assert.strictEqual(after?.digest, before.digest);
      assert.deepStrictEqual(
        (yield* eventsSince(job.projectId, 0, 100)).map((e) => e.state),
        ["queued", "cancelled"],
      );
    }).pipe(Effect.provide(db)),
);

it.effect("seeds upgraded jobs once and bounds every polling page", () =>
  Effect.gen(function* () {
    yield* init;
    yield* Jobs.enqueue(job);
    yield* Jobs.cancel(job.jobId);
    yield* distributedEventsMigration;
    assert.deepStrictEqual(yield* eventsSince("alpha", 0, 10), [
      { projectId: "alpha", jobId: "job", cursor: 1, atMs: 0, state: "cancelled" },
    ]);
    for (let i = 0; i < 100; i++) {
      yield* Jobs.enqueue({ ...job, jobId: "id" + i, stepId: "step" + i });
    }
    assert.lengthOf(yield* eventsSince("alpha", 0, 101), 100);
    assert.isFalse(yield* ackSubscription("alpha", "worker", 0, 101));
    assert.isTrue(yield* ackSubscription("alpha", "worker", 0, 100));
    assert.deepStrictEqual(
      (yield* readSubscription("alpha", "worker", 100)).events.map((e) => e.cursor),
      [101],
    );
    assert.strictEqual((yield* eventsSince("alpha", 100, 100))[0]?.cursor, 101);
    assert.isEmpty(yield* eventsSince("alpha", 0, -1));
    assert.isEmpty(yield* eventsSince("alpha", Number.NaN, 1));
  }).pipe(Effect.provide(db)),
);

it.effect(
  "replays the unacknowledged suffix after restart and fences stale readers in each project",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "factory-subscriptions-" });
      const disk = NodeSqliteClient.layer({ filename: dir + "/queue.sqlite" });
      const read = readSubscription("alpha", "runner:7", 100);
      yield* Effect.gen(function* () {
        yield* init;
        yield* distributedEventsMigration;
        yield* Jobs.enqueue(job);
        yield* Jobs.enqueue({ ...job, jobId: "other", projectId: "beta" });
        yield* Jobs.cancel(job.jobId);
        const batch = yield* read;
        assert.strictEqual(batch.cursor, 0);
        assert.deepStrictEqual(
          batch.events.map((e) => e.state),
          ["queued", "cancelled"],
        );
        assert.deepStrictEqual(yield* read, batch);
        const sql = yield* SqlClient.SqlClient;
        assert.isEmpty(yield* sql`SELECT * FROM factory_distributed_subscriptions`);
        const advanced = yield* Effect.all(
          [ackSubscription("alpha", "runner:7", 0, 1), ackSubscription("alpha", "runner:7", 0, 1)],
          { concurrency: 2 },
        );
        assert.lengthOf(advanced.filter(Boolean), 1);
        assert.isFalse(yield* ackSubscription("alpha", "runner:7", 0, 2));
        assert.isFalse(yield* ackSubscription("beta", "runner:7", 0, 2));
        assert.isTrue(yield* ackSubscription("beta", "runner:7", 0, 1));
      }).pipe(Effect.provide(disk));
      yield* Effect.gen(function* () {
        const resumed = yield* read;
        assert.strictEqual(resumed.cursor, 1);
        assert.deepStrictEqual(
          resumed.events.map((e) => e.cursor),
          [2],
        );
        assert.isFalse(yield* ackSubscription("alpha", "runner:7", 1, 3));
        const acknowledgments = yield* Effect.all(
          [ackSubscription("alpha", "runner:7", 1, 2), ackSubscription("alpha", "runner:7", 1, 2)],
          { concurrency: 2 },
        );
        assert.lengthOf(acknowledgments.filter(Boolean), 1);
        assert.deepStrictEqual(yield* read, { cursor: 2, events: [] });
        assert.deepStrictEqual(yield* readSubscription("beta", "runner:7", 1), {
          cursor: 1,
          events: [],
        });
        const other = yield* readSubscription("alpha", "independent", 1);
        assert.strictEqual(other.cursor, 0);
        assert.deepStrictEqual(
          other.events.map((e) => e.cursor),
          [1],
        );
      }).pipe(Effect.provide(disk));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects malformed subscriptions, gaps and cursors outside a single page", () =>
  Effect.gen(function* () {
    yield* init;
    yield* distributedEventsMigration;
    const sql = yield* SqlClient.SqlClient;
    yield* Jobs.enqueue(job);
    for (const consumerId of ["", " ", "a/1", "a\n", "a".repeat(129)]) {
      assert.deepStrictEqual(yield* readSubscription("alpha", consumerId, 10), {
        cursor: 0,
        events: [],
      });
      assert.isFalse(yield* ackSubscription("alpha", consumerId, 0, 1));
    }
    for (const [from, to] of [
      [-1, 1],
      [1, 1],
      [1, 0],
      [0, 1.5],
      [0, Number.NaN],
      [0, Number.POSITIVE_INFINITY],
      [1, 2],
    ] as const)
      assert.isFalse(yield* ackSubscription("alpha", "runner", from, to));
    // A stale or partial import may contain the requested upper cursor with a gap.
    yield* sql`INSERT INTO factory_distributed_events(project_id,cursor,job_id,state,at_ms)
    VALUES('alpha',3,'gap','queued',0)`;
    assert.isFalse(yield* ackSubscription("alpha", "runner", 0, 3));
    assert.isEmpty(yield* sql`SELECT * FROM factory_distributed_subscriptions`);
  }).pipe(Effect.provide(db)),
);

const postgresURL = HostProcess.Environment.defaultValue().FACTORY_TEST_POSTGRES_URL;
it.skipIf(!postgresURL)(
  "commits only one acknowledgment per cursor across PostgreSQL consumers",
  async () => {
    if (!postgresURL) return;
    const schema = "factory_events_" + SecureRandom.uuidV4Unsafe().replaceAll("-", "");
    const pg = PgClient.layer({
      url: Redacted.make(postgresURL),
      maxConnections: 4,
      startupParameters: { search_path: schema },
    });
    await Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.acquireRelease(sql`CREATE SCHEMA ${sql(schema)}`, () =>
        sql`DROP SCHEMA ${sql(schema)} CASCADE`.pipe(Effect.orDie),
      );
      yield* sql.withTransaction(init.pipe(Effect.andThen(distributedEventsMigration)));
      yield* Jobs.enqueue(job);
      yield* Jobs.cancel(job.jobId);
      for (const cursor of [0, 1]) {
        const batch = yield* readSubscription("alpha", "runner", 1);
        assert.strictEqual(batch.cursor, cursor);
        assert.strictEqual(batch.events[0]?.cursor, cursor + 1);
        const acknowledgments = yield* Effect.all(
          Array.from({ length: 8 }, () => ackSubscription("alpha", "runner", cursor, cursor + 1)),
          { concurrency: 4 },
        );
        assert.lengthOf(acknowledgments.filter(Boolean), 1);
      }
      assert.deepStrictEqual(yield* readSubscription("alpha", "runner", 10), {
        cursor: 2,
        events: [],
      });
      assert.deepStrictEqual(yield* readSubscription("beta", "runner", 10), {
        cursor: 0,
        events: [],
      });
    }).pipe(Effect.scoped, Effect.provide(pg), Effect.runPromise);
  },
);
