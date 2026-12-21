import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { distributedEventsMigration } from "./EventsMigration.ts";
import * as Store from "./JobStore.ts";
import { distributedMigration } from "./Migration.ts";
import { checkNotRunMigration, distributedReasonMigration } from "./ReasonMigration.ts";
import { reviewMigration } from "./ReviewMigration.ts";
import type { JobSpec } from "./Protocol.ts";

const job: JobSpec = {
  jobId: "job",
  projectId: "alpha",
  requestId: "request",
  runId: "run",
  stepId: "step",
  actionId: "check",
  contentSha256: "a".repeat(64),
  revision: "b".repeat(40),
  capability: "mac",
  version: 1,
  timeoutMs: 60000,
};
const pin = {
  projectId: job.projectId,
  actionId: job.actionId,
  contentSha256: job.contentSha256,
  version: 1,
  capabilities: ["mac"],
};
const offer = { workerId: "worker", slots: 1, actions: [pin] };
const receipt = { ok: true, exitCode: 0, outputSha256: "c".repeat(64) };
const db = NodeSqliteClient.layer({ filename: ":memory:" });

it.effect("never assigns a lease to a different worker after a lossy SQL conversion", () =>
  Effect.gen(function* () {
    yield* distributedMigration;
    yield* reviewMigration;
    yield* Store.enqueue(job);
    const workerId = "worker-\ud800";
    assert.isTrue(yield* Effect.isFailure(Store.claim({ ...offer, workerId })));
    assert.strictEqual((yield* Store.status(job.jobId))?.state, "queued");
    assert.isNotNull(yield* Store.claim({ ...offer, workerId: "worker-\ufffd" }));
  }).pipe(Effect.provide(db)),
);

it.effect(
  "pins the entire action and capability, caps simultaneous claims and fences completion",
  () =>
    Effect.gen(function* () {
      yield* distributedMigration;
      yield* reviewMigration;
      yield* Store.enqueue(job);
      yield* Store.enqueue({ ...job, jobId: "other", stepId: "other" });
      for (const mismatch of [
        { projectId: "other" },
        { actionId: "other" },
        { version: 2 },
        { contentSha256: "f".repeat(64) },
        { capabilities: ["linux"] },
      ])
        assert.isNull(yield* Store.claim({ ...offer, actions: [{ ...pin, ...mismatch }] }));
      const claims = yield* Effect.all([Store.claim(offer), Store.claim(offer)], {
        concurrency: 2,
      });
      const acquired = claims.filter((c) => c !== null);
      assert.lengthOf(acquired, 1);
      const first = acquired[0];
      assert.isDefined(first);
      assert.deepStrictEqual(first.job, job);
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql<{
        lease_digest: string;
      }>`SELECT lease_digest FROM factory_distributed_jobs WHERE job_id='job'`;
      assert.notStrictEqual(row?.lease_digest, first.leaseToken);
      for (const [id, token] of [
        ["other", first.leaseToken],
        ["worker", "wrong"],
      ] as const) {
        assert.strictEqual((yield* Effect.flip(Store.renew(id, "job", token))).reason, "lease");
        assert.strictEqual(
          (yield* Effect.flip(Store.finish(id, "job", token, receipt))).reason,
          "lease",
        );
      }
      assert.strictEqual(
        (yield* Effect.flip(
          Store.finish("worker", "job", first.leaseToken, { ...receipt, ok: false }),
        )).reason,
        "conflict",
      );
      assert.strictEqual((yield* Store.cancel("job")).state, "cancelled");
      yield* Effect.flip(Store.finish("worker", "job", first.leaseToken, receipt));
      yield* Effect.flip(Store.renew("worker", "job", first.leaseToken));
      const next = yield* Store.claim(offer);
      assert.isNotNull(next);
      assert.strictEqual(next.job.jobId, "other");
      const failed = yield* Store.finish("worker", "other", next.leaseToken, {
        ...receipt,
        ok: false,
        exitCode: null,
      });
      assert.strictEqual(failed.state, "failed");
      assert.deepStrictEqual(yield* Store.cancel("other"), failed);
    }).pipe(Effect.provide(db)),
);

it.effect(
  "expires unclaimed and lost jobs without replay and bounds renewals to the original deadline",
  () =>
    Effect.gen(function* () {
      yield* distributedMigration;
      yield* reviewMigration;
      yield* distributedEventsMigration;
      yield* Store.enqueue(job);
      yield* Store.enqueue({ ...job, jobId: "short", stepId: "short", timeoutMs: 1000 });
      yield* Store.enqueue({ ...job, jobId: "waiting", stepId: "waiting", timeoutMs: 1000 });
      const lost = yield* Store.claim(offer);
      const short = yield* Store.claim({ ...offer, workerId: "second" });
      assert.isNotNull(lost);
      assert.isNotNull(short);
      assert.strictEqual(short.leaseDurationMs, 1000);
      yield* TestClock.adjust(Duration.millis(750));
      assert.deepStrictEqual(yield* Store.renew("second", "short", short.leaseToken), {
        leaseUntilMs: short.leaseUntilMs,
        leaseDurationMs: 250,
      });
      yield* TestClock.adjust(Duration.millis(250));
      assert.isNull(yield* Store.claim({ ...offer, workerId: "late" }));
      assert.strictEqual((yield* Store.status("waiting"))?.state, "cancelled");
      yield* Effect.flip(Store.finish("second", "short", short.leaseToken, receipt));
      yield* Effect.flip(Store.renew("second", "short", short.leaseToken));
      assert.strictEqual((yield* Store.status("short"))?.state, "indeterminate");
      yield* TestClock.adjust(Duration.seconds(29));
      yield* Effect.flip(Store.renew("worker", "job", lost.leaseToken));
      yield* Effect.flip(Store.finish("worker", "job", lost.leaseToken, receipt));
      assert.strictEqual((yield* Store.status("job"))?.state, "indeterminate");
      yield* TestClock.adjust(Duration.seconds(1));
      assert.isNull(yield* Store.claim(offer));
      assert.deepStrictEqual(
        (yield* Store.list("alpha")).map((r) => r.state),
        ["cancelled", "indeterminate", "indeterminate"],
      );
      assert.strictEqual((yield* Store.enqueue(job)).state, "indeterminate");
    }).pipe(Effect.provide(db)),
);

it.effect.each(["check", "review.codex"] as const)(
  "pins %s inputs before waiting on a busy queue",
  (actionId) =>
    Effect.gen(function* () {
      yield* distributedMigration;
      yield* reviewMigration;
      yield* distributedEventsMigration;
      const sql = yield* SqlClient.SqlClient;
      const locked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(locked);
      const spec = { ...job, actionId };
      const review = { model: "fixture", prompt: "first", workerId: offer.workerId };
      const bytes = new Uint8Array([1, 2, 3]);
      const enqueue = yield* Effect.forkChild(
        actionId === "check"
          ? Store.enqueue(spec, bytes)
          : Store.enqueueReview(spec, review, bytes),
        { startImmediately: true },
      );
      spec.revision = "f".repeat(40);
      review.prompt = "second";
      bytes.fill(0);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const queued = yield* Fiber.join(enqueue);
      const claim = yield* Store.claim(
        actionId === "check"
          ? offer
          : {
              ...offer,
              actions: [{ ...pin, actionId, model: review.model }],
            },
      );
      assert.isNotNull(claim);
      const snapshot = yield* Store.readSnapshot(offer.workerId, job.jobId, claim.leaseToken);
      assert.deepStrictEqual(
        [queued.job.revision, Array.from(snapshot), claim.review?.prompt],
        [job.revision, [1, 2, 3], actionId === "check" ? undefined : "first"],
      );
    }).pipe(Effect.provide(db)),
);

it.effect("rechecks snapshot access and renewal after waiting across lease expiry", () =>
  Effect.gen(function* () {
    yield* distributedMigration;
    yield* reviewMigration;
    yield* distributedEventsMigration;
    yield* Store.enqueue(job, new Uint8Array([1, 2, 3]));
    const claim = yield* Store.claim(offer);
    assert.isNotNull(claim);
    const owner = [offer.workerId, job.jobId, claim.leaseToken] as const;
    const sql = yield* SqlClient.SqlClient;
    const locked = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const holder = yield* sql
      .withTransaction(
        Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release))),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(locked);
    yield* TestClock.setTime(claim.leaseUntilMs - 1);
    const pending = yield* Effect.forEach(
      [
        Store.assertSnapshotLease(...owner),
        Effect.asVoid(Store.readSnapshot(...owner)),
        Effect.asVoid(Store.renew(...owner)),
      ],
      (action) => Effect.forkChild(Effect.flip(action), { startImmediately: true }),
    );
    yield* TestClock.adjust(1);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    for (const result of pending) assert.strictEqual((yield* Fiber.join(result)).reason, "lease");
    assert.strictEqual((yield* Store.status(job.jobId))?.state, "indeterminate");
  }).pipe(Effect.provide(db)),
);

it.effect("abandons a leased job once, only with a known reason and never after it finished", () =>
  Effect.gen(function* () {
    yield* distributedMigration;
    yield* reviewMigration;
    yield* distributedEventsMigration;
    yield* distributedReasonMigration;
    for (const id of ["a", "b", "c"]) yield* Store.enqueue({ ...job, jobId: id, stepId: id });
    const take = Effect.fn(function* () {
      const claim = yield* Store.claim(offer);
      assert.isNotNull(claim);
      return [claim.job.jobId, claim.leaseToken, claim.leaseUntilMs] as const;
    });
    const refusal = (...args: Parameters<typeof Store.abandon>) =>
      Effect.flip(Store.abandon(...args)).pipe(Effect.map((error) => error.reason));

    const [a, tokenA] = yield* take();
    assert.strictEqual(yield* refusal("worker", a, "wrong", "snapshot_integrity"), "lease");
    assert.strictEqual(yield* refusal("intruder", a, tokenA, "snapshot_integrity"), "lease");
    assert.strictEqual(yield* refusal("worker", a, tokenA, "flaky" as never), "conflict");
    const abandoned = yield* Store.abandon("worker", a, tokenA, "snapshot_integrity");
    assert.strictEqual(abandoned.state, "indeterminate");
    assert.strictEqual(abandoned.indeterminateReason, "snapshot_integrity");
    assert.isNull(abandoned.receipt);
    assert.strictEqual(yield* refusal("worker", a, tokenA, "snapshot_missing"), "lease");
    assert.strictEqual(
      (yield* Effect.flip(Store.finish("worker", a, tokenA, receipt))).reason,
      "lease",
    );
    assert.strictEqual((yield* Store.status(a))?.indeterminateReason, "snapshot_integrity");

    const [b, tokenB] = yield* take();
    yield* Store.finish("worker", b, tokenB, receipt);
    assert.strictEqual(yield* refusal("worker", b, tokenB, "snapshot_too_large"), "lease");
    assert.strictEqual((yield* Store.status(b))?.state, "passed");

    const [c, tokenC, leaseUntilMs] = yield* take();
    yield* TestClock.setTime(leaseUntilMs);
    assert.strictEqual(yield* refusal("worker", c, tokenC, "snapshot_missing"), "lease");
    const lapsed = yield* Store.status(c);
    assert.strictEqual(lapsed?.state, "indeterminate");
    assert.isUndefined(lapsed?.indeterminateReason);
  }).pipe(Effect.provide(db)),
);

it.effect("adds the did-not-run reason to a queue in use without losing or restarting a job", () =>
  Effect.gen(function* () {
    yield* distributedMigration;
    yield* reviewMigration;
    yield* distributedEventsMigration;
    yield* distributedReasonMigration;
    const sql = yield* SqlClient.SqlClient;
    const pack = new Uint8Array([1, 2, 3]);
    const add = (id: string) => Store.enqueue({ ...job, jobId: id, stepId: id }, pack);
    const take = Effect.fn(function* (id: string) {
      yield* add(id);
      const claim = yield* Store.claim({ ...offer, slots: 9 });
      assert.strictEqual(claim?.job.jobId, id);
      return claim!.leaseToken;
    });
    yield* Store.finish("worker", "passed", yield* take("passed"), receipt);
    const failure = { ...receipt, ok: false, exitCode: 1 };
    yield* Store.finish("worker", "failed", yield* take("failed"), failure);
    yield* Store.abandon("worker", "refused", yield* take("refused"), "snapshot_missing");
    yield* take("lost");
    yield* sql`UPDATE factory_distributed_jobs SET lease_until_ms=0 WHERE job_id='lost'`;
    yield* Store.status("lost");
    yield* add("cancelled");
    yield* Store.cancel("cancelled");
    const running = yield* take("running");
    yield* add("queued");

    const contents = Effect.gen(function* () {
      const jobs = yield* sql<Record<string, unknown>>`
        SELECT rowid,* FROM factory_distributed_jobs ORDER BY rowid`;
      return {
        jobs: jobs.map(({ check_not_run_reason: _, check_not_run_program: __, ...row }) => row),
        snapshots: yield* sql`SELECT * FROM factory_distributed_snapshots ORDER BY job_id`,
        events: yield* sql`SELECT * FROM factory_distributed_events ORDER BY project_id,cursor`,
        schema: yield* sql`SELECT name,sql FROM sqlite_schema
          WHERE type IN ('index','trigger') ORDER BY name`,
      };
    });
    const before = yield* contents;
    assert.deepStrictEqual(
      new Set(before.jobs.map((row) => row.state)),
      new Set(["queued", "running", "passed", "failed", "cancelled", "indeterminate"]),
    );
    yield* checkNotRunMigration;
    assert.deepStrictEqual(yield* contents, before);
    assert.isEmpty(yield* sql`PRAGMA foreign_key_check`);
    assert.deepStrictEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);

    // The check that was running keeps its lease and its one result; only the queued one starts.
    yield* Store.renew("worker", "running", running);
    assert.deepStrictEqual(yield* Store.readSnapshot("worker", "running", running), pack);
    assert.strictEqual((yield* Store.claim({ ...offer, slots: 9 }))?.job.jobId, "queued");
    assert.isNull(yield* Store.claim({ ...offer, slots: 9 }));
    yield* Store.finish("worker", "running", running, receipt);
    assert.strictEqual((yield* Store.status("running"))?.state, "passed");
    assert.strictEqual((yield* Store.status("refused"))?.indeterminateReason, "snapshot_missing");
  }).pipe(Effect.provide(db)),
);

it.effect(
  "lets a worker say a check did not run once, and never for an agent or a finished job",
  () =>
    Effect.gen(function* () {
      yield* distributedMigration;
      yield* reviewMigration;
      yield* distributedEventsMigration;
      yield* distributedReasonMigration;
      yield* checkNotRunMigration;
      const refusal = (...args: Parameters<typeof Store.reportNotRun>) =>
        Effect.flip(Store.reportNotRun(...args)).pipe(Effect.map((error) => error.reason));
      yield* Store.enqueue(job);
      const token = (yield* Store.claim(offer))!.leaseToken;
      const report = ["check_tool_missing", "bwrap"] as const;
      assert.strictEqual(yield* refusal("worker", job.jobId, "wrong", ...report), "lease");
      assert.strictEqual(yield* refusal("intruder", job.jobId, token, ...report), "lease");
      assert.strictEqual(yield* refusal("worker", job.jobId, token, "passed" as never), "conflict");
      assert.strictEqual(
        yield* refusal("worker", job.jobId, token, "check_tool_missing", "a b\n<c>"),
        "conflict",
      );
      const view = yield* Store.reportNotRun("worker", job.jobId, token, ...report);
      assert.deepInclude(view, {
        state: "indeterminate",
        receipt: null,
        checkNotRun: { reason: "check_tool_missing", program: "bwrap" },
      });
      // It can be neither turned into a pass nor taken again.
      assert.strictEqual(
        (yield* Effect.flip(Store.finish("worker", job.jobId, token, receipt))).reason,
        "lease",
      );
      assert.isNull(yield* Store.claim(offer));
      assert.strictEqual((yield* Store.enqueue(job)).state, "indeterminate");

      yield* Store.enqueue({ ...job, jobId: "done", stepId: "done" });
      const done = (yield* Store.claim(offer))!.leaseToken;
      yield* Store.finish("worker", "done", done, { ...receipt, ok: false, exitCode: 1 });
      assert.strictEqual(yield* refusal("worker", "done", done, ...report), "lease");
      assert.strictEqual((yield* Store.status("done"))?.state, "failed");

      for (const actionId of ["build.codex", "review.codex"]) {
        const agentJob = { ...job, jobId: actionId, stepId: actionId, actionId };
        yield* Store.enqueueReview(agentJob, { model: "m", prompt: "p", workerId: "worker" });
        const agent = yield* Store.claim({ ...offer, actions: [{ ...pin, actionId, model: "m" }] });
        assert.strictEqual(
          yield* refusal("worker", actionId, agent!.leaseToken, "check_not_started"),
          "conflict",
        );
        assert.strictEqual((yield* Store.status(actionId))?.state, "running");
        yield* Store.cancel(actionId);
      }
    }).pipe(Effect.provide(db)),
);

it.effect("keeps lost work indeterminate when observation or cancellation waits past expiry", () =>
  Effect.gen(function* () {
    yield* distributedMigration;
    yield* reviewMigration;
    const sql = yield* SqlClient.SqlClient;
    const states = [];
    for (const jobId of ["status", "list", "sweep", "cancel"]) {
      yield* Store.enqueue({ ...job, jobId, stepId: jobId });
      const claim = yield* Store.claim(offer);
      assert.isNotNull(claim);
      assert.strictEqual(claim.job.jobId, jobId);
      const locked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(locked);
      yield* TestClock.setTime(claim.leaseUntilMs - 1);
      const observation = yield* Effect.forkChild(
        Effect.gen(function* () {
          if (jobId === "cancel") return (yield* Store.cancel(jobId)).state;
          if (jobId === "status") return (yield* Store.status(jobId))?.state;
          if (jobId === "list")
            return (yield* Store.list(job.projectId)).find((r) => r.job.jobId === jobId)?.state;
          yield* Store.sweepExpired;
          const [row] = yield* sql<{
            state: string;
          }>`SELECT state FROM factory_distributed_jobs WHERE job_id=${jobId}`;
          return row?.state;
        }),
        { startImmediately: true },
      );
      yield* TestClock.adjust(1);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      states.push(yield* Fiber.join(observation));
    }
    assert.deepStrictEqual(states, [
      "indeterminate",
      "indeterminate",
      "indeterminate",
      "indeterminate",
    ]);
  }).pipe(Effect.provide(db)),
);

it.effect("keeps immutable step identity and exact receipt retries across SQLite reopen", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "factory-jobs-" });
    const disk = NodeSqliteClient.layer({ filename: `${dir}/jobs.sqlite` });
    const claim = yield* Effect.gen(function* () {
      yield* distributedMigration;
      yield* reviewMigration;
      yield* distributedEventsMigration;
      yield* Store.enqueue(job);
      return yield* Store.claim(offer);
    }).pipe(Effect.provide(disk));
    assert.isNotNull(claim);
    const done = yield* Effect.gen(function* () {
      assert.strictEqual((yield* Store.enqueue(job)).state, "running");
      assert.isNull(yield* Store.claim({ ...offer, workerId: "other" }));
      return yield* Store.finish("worker", "job", claim.leaseToken, receipt);
    }).pipe(Effect.provide(disk));
    yield* Effect.gen(function* () {
      assert.strictEqual(done.state, "passed");
      assert.deepStrictEqual(yield* Store.enqueue(job), done);
      assert.deepStrictEqual(yield* Store.finish("worker", "job", claim.leaseToken, receipt), done);
      yield* Effect.flip(
        Store.finish("worker", "job", claim.leaseToken, {
          ...receipt,
          outputSha256: "f".repeat(64),
        }),
      );
      for (const update of [
        { jobId: "alias" },
        { projectId: "beta" },
        { revision: "d".repeat(40) },
        { timeoutMs: 0 },
      ]) {
        assert.strictEqual(
          (yield* Effect.flip(Store.enqueue({ ...job, ...update }))).reason,
          "conflict",
        );
      }
      assert.deepStrictEqual(yield* Store.list("beta"), []);
      assert.isNull(yield* Store.status("missing"));
      assert.strictEqual((yield* Effect.flip(Store.cancel("missing"))).reason, "not-found");
    }).pipe(Effect.provide(disk));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "fences private snapshots with a live lease, preserves input identity and clears terminal bytes",
  () =>
    Effect.gen(function* () {
      yield* distributedMigration;
      yield* reviewMigration;
      yield* distributedEventsMigration;
      const snapshot = new Uint8Array([0, 255, 1]);
      const first = yield* Store.enqueue(job, snapshot);
      assert.deepStrictEqual(yield* Store.enqueue(job, snapshot), first);
      assert.strictEqual((yield* Effect.flip(Store.enqueue(job))).reason, "conflict");
      assert.strictEqual(
        (yield* Effect.flip(Store.enqueue(job, new Uint8Array([1])))).reason,
        "conflict",
      );
      const lease = yield* Store.claim(offer);
      assert.isNotNull(lease);
      const read = Store.readSnapshot("worker", "job", lease.leaseToken);
      assert.deepStrictEqual(Array.from(yield* read), Array.from(snapshot));
      yield* Effect.flip(Store.readSnapshot("other", "job", lease.leaseToken));
      yield* Effect.flip(Store.readSnapshot("worker", "job", "wrong"));
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_distributed_snapshots SET pack=${new Uint8Array([9])}`;
      assert.strictEqual((yield* Effect.flip(read)).reason, "storage");
      const cancelled = yield* Store.cancel("job");
      yield* Effect.flip(read);
      assert.deepStrictEqual(yield* Store.enqueue(job, snapshot), cancelled);
      assert.strictEqual((yield* Effect.flip(Store.enqueue(job))).reason, "conflict");
      const [row] = yield* sql`SELECT pack FROM factory_distributed_snapshots`;
      assert.isNull(row?.pack);
      const second = { ...job, jobId: "packless", stepId: "other" };
      yield* Store.enqueue(second);
      assert.strictEqual((yield* Effect.flip(Store.enqueue(second, snapshot))).reason, "conflict");
    }).pipe(Effect.provide(db)),
);

it.effect(
  "a delayed switch-off only cancels the jobs waiting before re-enable, even in the same millisecond",
  () =>
    Effect.gen(function* () {
      yield* distributedMigration;
      yield* reviewMigration;
      yield* Store.enqueue(job);
      const ids = yield* Store.queuedBuildIds(job.projectId);
      yield* Store.enqueue({ ...job, jobId: "fresh", stepId: "fresh" });
      yield* Store.cancelQueuedBuilds(ids);
      assert.strictEqual((yield* Store.status(job.jobId))?.state, "cancelled");
      assert.strictEqual((yield* Store.status("fresh"))?.state, "queued");
    }).pipe(Effect.provide(db)),
);
