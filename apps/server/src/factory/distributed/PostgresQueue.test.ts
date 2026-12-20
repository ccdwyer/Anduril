import * as PgClient from "@effect/sql-pg/PgClient";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Deferred from "effect/Deferred";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { eventsSince } from "./Events.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import * as Store from "./JobStore.ts";
import { distributedMigration } from "./Migration.ts";
import { reviewMigration } from "./ReviewMigration.ts";

const url = HostProcess.Environment.defaultValue().FACTORY_TEST_POSTGRES_URL;

it.skipIf(!url)(
  "serializes per-worker admission across PostgreSQL connections and rolls back state events",
  async () => {
    if (!url) return;
    const schema = "factory_test_" + SecureRandom.uuidV4Unsafe().replaceAll("-", "");
    const layer = PgClient.layer({
      url: Redacted.make(url),
      maxConnections: 8,
      startupParameters: { search_path: schema },
    });
    const action = {
      projectId: "alpha",
      actionId: "test",
      version: 1,
      contentSha256: "d".repeat(64),
    };
    const job = {
      ...action,
      jobId: "job",
      stepId: "step",
      runId: "run",
      requestId: "req",
      revision: "1".repeat(40),
      timeoutMs: 60_000,
      capability: "node.build",
    };
    const offer = {
      workerId: "one",
      slots: 1,
      actions: [{ ...action, capabilities: [job.capability] }],
    };
    const receipt = {
      ok: true,
      exitCode: 0,
      outputSha256: "8cff20f8c6f4842f63a4edf79814945df3f54cae9f01ecad4d60258c730d409d",
    };
    const snapshot = new Uint8Array([0, 1, 128, 255]);
    await Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.acquireRelease(sql`CREATE SCHEMA ${sql(schema)}`, () =>
        sql`DROP SCHEMA ${sql(schema)} CASCADE`.pipe(Effect.orDie),
      );
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* distributedMigration;
          yield* reviewMigration;
          yield* distributedEventsMigration;
        }),
      );
      yield* Effect.flip(
        sql.withTransaction(Store.enqueue(job).pipe(Effect.andThen(Effect.fail("rollback")))),
      );
      assert.deepStrictEqual(yield* eventsSince("alpha", 0, 10), []);
      assert.isNull(yield* Store.status(job.jobId));
      const created = yield* Store.enqueue(job, snapshot);
      assert.deepStrictEqual(created.job, job);
      assert.isNumber(created.createdAtMs);
      yield* Store.enqueue({ ...job, jobId: "job2", stepId: "step2" });
      const same = yield* Effect.all(
        Array.from({ length: 8 }, () => Store.claim(offer)),
        { concurrency: 8 },
      );
      const claims = same.filter((c) => c !== null);
      assert.lengthOf(claims, 1);
      const first = claims[0];
      assert.isDefined(first);
      assert.deepStrictEqual(first.job, job);
      assert.deepStrictEqual(
        Array.from(yield* Store.readSnapshot("one", "job", first.leaseToken)),
        Array.from(snapshot),
      );
      const renewal = yield* Store.renew("one", "job", first.leaseToken);
      assert.isNumber(renewal.leaseUntilMs);
      assert.isAbove(renewal.leaseDurationMs, 0);
      const other = yield* Effect.all(
        Array.from({ length: 8 }, (_, i) => Store.claim({ ...offer, workerId: "other" + i })),
        { concurrency: 8 },
      );
      assert.lengthOf(
        other.filter((c) => c !== null),
        1,
      );
      assert.strictEqual((yield* Store.cancel("job2")).state, "cancelled");
      const finished = yield* Store.finish("one", "job", first.leaseToken, receipt);
      assert.deepStrictEqual(
        yield* Store.finish("one", "job", first.leaseToken, receipt),
        finished,
      );
      assert.lengthOf(yield* Store.list("alpha"), 2);
      assert.deepStrictEqual(
        (yield* eventsSince("alpha", 0, 10)).map((row) => [row.cursor, row.state]),
        [
          [1, "queued"],
          [2, "queued"],
          [3, "running"],
          [4, "running"],
          [5, "cancelled"],
          [6, "passed"],
        ],
      );
      const build = { ...job, jobId: "builder", stepId: "builder", actionId: "build.codex" };
      const input = { model: "gpt-5", workerId: "builder", prompt: "private" };
      yield* Store.enqueueReview(build, input, snapshot);
      const builder = {
        ...offer,
        workerId: "builder",
        actions: [
          {
            ...action,
            actionId: build.actionId,
            model: input.model,
            capabilities: [job.capability],
          },
        ],
      };
      assert.isNull(yield* Store.claim({ ...builder, workerId: "wrong" }));
      const claimed = yield* Store.claim(builder);
      assert.isNotNull(claimed);
      assert.strictEqual(claimed.review?.prompt, input.prompt);
      const review = {
        text: "private answer 🧪",
        usage: { inputTokens: 20, cachedInputTokens: 2, outputTokens: 4 },
        patch: "diff --git a/a b/a\n",
      };
      const applied = yield* Store.finish("builder", "builder", claimed.leaseToken, {
        ...receipt,
        review,
      });
      assert.deepStrictEqual(applied.receipt, receipt);
      assert.deepStrictEqual(yield* Store.reviewResult("builder"), review);
      const [privateData] =
        yield* sql`SELECT r.input_json, s.pack FROM factory_distributed_reviews r
      JOIN factory_distributed_snapshots s USING (job_id) WHERE r.job_id='builder'`;
      assert.deepStrictEqual(privateData, { input_json: null, pack: null });

      // Two connections share one project cursor. Hold the earlier event uncommitted
      // while a second connection tries to publish a later event.
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const waiting = yield* Deferred.make<number>();
      const add = (id: string) =>
        Store.enqueue({ ...job, jobId: id, stepId: id, projectId: "ordered" });
      yield* Effect.all(
        [
          sql.withTransaction(
            Effect.gen(function* () {
              yield* add("first");
              yield* Deferred.succeed(held, undefined);
              yield* Deferred.await(release);
            }),
          ),
          sql.withTransaction(
            Effect.gen(function* () {
              yield* Deferred.await(held);
              const [pid] = yield* sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`;
              assert.isDefined(pid);
              yield* Deferred.succeed(waiting, pid.pid);
              yield* add("second");
            }),
          ),
          Effect.gen(function* () {
            const pid = yield* Deferred.await(waiting);
            yield* sql<{
              blocked: boolean;
            }>`SELECT cardinality(pg_blocking_pids(${pid})) > 0 AS blocked`.pipe(
              Effect.repeat({ until: (rows) => rows[0]?.blocked === true, times: 100 }),
              Effect.tap((rows) => Effect.sync(() => assert.isTrue(rows[0]?.blocked))),
            );
            assert.deepStrictEqual(yield* eventsSince("ordered", 0, 10), []);
            yield* Deferred.succeed(release, undefined);
          }),
        ],
        { concurrency: 3 },
      );
      assert.deepStrictEqual(
        (yield* eventsSince("ordered", 0, 10)).map((row) => [row.cursor, row.jobId]),
        [
          [1, "first"],
          [2, "second"],
        ],
      );

      // Builds switched off: one project's waiting jobs, then every project's.
      yield* Store.enqueue({ ...job, jobId: "beta", stepId: "beta", projectId: "beta" });
      const ordered = yield* Store.queuedBuildIds("ordered");
      assert.deepStrictEqual(ordered.toSorted(), ["first", "second"]);
      yield* Store.cancelQueuedBuilds(ordered);
      const remaining = yield* Store.queuedBuildIds(null);
      assert.deepStrictEqual(remaining, ["beta"]);
      yield* Store.cancelQueuedBuilds(remaining);
      assert.strictEqual((yield* Store.status("beta"))?.state, "cancelled");

      const peer = Context.get(
        yield* Layer.build(
          PgClient.layer({
            url: Redacted.make(url),
            maxConnections: 1,
            startupParameters: { search_path: schema },
          }),
        ),
        SqlClient.SqlClient,
      );
      const onPeer = Effect.provideService(SqlClient.SqlClient, peer);
      assert.notDeepEqual(
        yield* peer`SELECT pg_backend_pid()`,
        yield* sql`SELECT pg_backend_pid()`,
      );
      const expiring = { ...job, jobId: "expiring", stepId: "expiring" };
      yield* Store.enqueue(expiring);
      const lease = yield* Store.claim(offer);
      assert.isNotNull(lease);
      yield* sql`UPDATE factory_distributed_jobs SET lease_until_ms=updated_at_ms+15000 WHERE job_id='expiring'`;
      const renewed = yield* Store.renew("one", "expiring", lease.leaseToken).pipe(onPeer);
      assert.isAbove(renewed.leaseDurationMs, 15000);
      assert.strictEqual(
        (yield* Store.activeClaimsByWorker(["one"], "alpha")).get("one")?.project?.nextExpiryAtMs,
        renewed.leaseUntilMs,
      );
      yield* peer`UPDATE factory_distributed_jobs SET lease_until_ms=0 WHERE job_id='expiring'`;
      assert.strictEqual(
        (yield* Effect.flip(Store.renew("one", "expiring", lease.leaseToken))).reason,
        "lease",
      );
      yield* Store.sweepExpired.pipe(onPeer);
      assert.strictEqual((yield* Store.status("expiring"))?.state, "indeterminate");
      assert.strictEqual(
        (yield* Effect.flip(Store.finish("one", "expiring", lease.leaseToken, receipt))).reason,
        "lease",
      );
      assert.isNull(yield* Store.claim(offer).pipe(onPeer));

      // Disconnect the writing session after its row update but before the transaction commits.
      yield* sql`CREATE FUNCTION disconnect_writer() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM pg_terminate_backend(pg_backend_pid());
          RETURN NEW;
        END;
      $$`;
      const interrupt = sql`CREATE TRIGGER lose_connection AFTER UPDATE OF state ON factory_distributed_jobs
        FOR EACH ROW WHEN (NEW.job_id='lost' AND OLD.state<>NEW.state) EXECUTE FUNCTION disconnect_writer()`;
      const restore = sql`DROP TRIGGER lose_connection ON factory_distributed_jobs`;
      yield* Store.enqueue({ ...job, jobId: "lost", stepId: "lost" });
      yield* interrupt;
      assert.strictEqual((yield* Effect.flip(Store.claim(offer).pipe(onPeer))).reason, "storage");
      yield* restore;
      assert.strictEqual((yield* Store.status("lost"))?.state, "queued");
      const retry = yield* Store.claim(offer);
      assert.isNotNull(retry);
      const complete = Store.finish("one", "lost", retry.leaseToken, receipt);
      yield* interrupt;
      assert.strictEqual((yield* Effect.flip(complete.pipe(onPeer))).reason, "storage");
      yield* restore;
      assert.strictEqual((yield* Store.status("lost"))?.state, "running");
      assert.isNull(yield* Store.claim({ ...offer, workerId: "other" }));
      const recorded = yield* complete;
      assert.deepStrictEqual(yield* complete.pipe(onPeer), recorded);
      assert.deepStrictEqual(
        (yield* eventsSince("alpha", 0, 100)).filter((e) => e.jobId === "lost").map((e) => e.state),
        ["queued", "running", "passed"],
      );
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise);
  },
);
