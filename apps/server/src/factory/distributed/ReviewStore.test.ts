import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { distributedEventsMigration } from "./EventsMigration.ts";
import * as Store from "./JobStore.ts";
import { distributedMigration } from "./Migration.ts";
import { reviewMigration } from "./ReviewMigration.ts";

const job = {
  jobId: "review",
  requestId: "req",
  runId: "run",
  stepId: "step",
  projectId: "project",
  revision: "f".repeat(40),
  capability: "node.build",
  actionId: "review.codex",
  contentSha256: "a".repeat(64),
  version: 1,
  timeoutMs: 60_000,
};
const input = { workerId: "w1", model: "gpt-5", prompt: "private prompt" };
const pin = {
  actionId: job.actionId,
  projectId: job.projectId,
  version: 1,
  contentSha256: job.contentSha256,
  capabilities: [job.capability],
};
const offer = { workerId: input.workerId, slots: 1, actions: [{ ...pin, model: input.model }] };
const review = {
  text: "private answer 🧪",
  usage: { inputTokens: 20, cachedInputTokens: 2, outputTokens: 4 },
};
const receipt = {
  ok: true,
  exitCode: 0,
  outputSha256: "8cff20f8c6f4842f63a4edf79814945df3f54cae9f01ecad4d60258c730d409d",
};
const db = NodeSqliteClient.layer({ filename: ":memory:" });
const setup = Effect.gen(function* () {
  yield* distributedMigration;
  yield* reviewMigration;
  yield* distributedEventsMigration;
  return yield* Store.enqueueReview(job, input);
});
const assertCleared = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [record] = yield* sql<{
    input_json: string | null;
  }>`SELECT input_json FROM factory_distributed_reviews WHERE job_id='review'`;
  assert.isNull(record?.input_json);
});

it.effect.each(["  \n", "incomplete \ud800"])(
  "refuses a prompt the worker cannot execute before reserving the step (%j)",
  (prompt) =>
    Effect.gen(function* () {
      yield* distributedMigration;
      yield* reviewMigration;
      const rejected = yield* Store.enqueueReview(job, { ...input, prompt }).pipe(Effect.flip);
      assert.strictEqual(rejected.reason, "conflict");
      assert.isNull(yield* Store.status(job.jobId));
      assert.strictEqual((yield* Store.enqueueReview(job, input)).state, "queued");
    }).pipe(Effect.provide(db)),
);

it.effect(
  "requires the designated worker and model on the same exact pin before releasing private input",
  () =>
    Effect.gen(function* () {
      const queued = yield* setup;
      yield* Effect.flip(Store.enqueue(job));
      yield* Effect.flip(Store.enqueueReview({ ...job, actionId: "check" }, input));
      for (const changed of [
        { model: "gpt-4" },
        { workerId: "other" },
        { prompt: "new private prompt" },
      ]) {
        const error = yield* Effect.flip(Store.enqueueReview(job, { ...input, ...changed }));
        assert.strictEqual(error.reason, "conflict");
        assert.notInclude(error.message, "private");
      }
      assert.deepStrictEqual(yield* Store.enqueueReview(job, input), queued);
      assert.isNull(yield* Store.claim({ ...offer, workerId: "other" }));
      assert.isNull(yield* Store.claim({ ...offer, actions: [pin] }));
      assert.isNull(
        yield* Store.claim({
          ...offer,
          actions: [
            { ...pin, model: "other" },
            { ...pin, model: input.model, version: 2 },
          ],
        }),
      );
      const claim = yield* Store.claim(offer);
      assert.isNotNull(claim);
      assert.deepStrictEqual(claim.review, { model: input.model, prompt: input.prompt });
      assert.isNull(yield* Store.reviewResult(job.jobId));
      yield* Store.cancel(job.jobId);
      yield* assertCleared;
      yield* Effect.flip(
        Store.finish(input.workerId, job.jobId, claim.leaseToken, { ...receipt, review }),
      );
      assert.isNull(yield* Store.reviewResult(job.jobId));
    }).pipe(Effect.provide(db)),
);

it.effect(
  "commits usage and digest atomically, permits exact retries and keeps public receipts free of review text",
  () =>
    Effect.gen(function* () {
      yield* setup;
      const claim = yield* Store.claim(offer);
      assert.isNotNull(claim);
      const finish = (result: Parameters<typeof Store.finish>[3]) =>
        Store.finish(input.workerId, job.jobId, claim.leaseToken, result);
      for (const invalid of [
        receipt,
        { ...receipt, review, outputSha256: "c".repeat(64) },
        {
          ...receipt,
          review: { ...review, text: "text \ud800" },
          outputSha256: "f8a0e89b95f0fc7235a9188d5e86f42445e490a7347b663e6e2015f8e364f1bf",
        },
        { ...receipt, review: { ...review, usage: { ...review.usage, cachedInputTokens: 21 } } },
        { ...receipt, ok: false, exitCode: null, review },
      ]) {
        yield* Effect.flip(finish(invalid));
        assert.strictEqual((yield* Store.status(job.jobId))?.state, "running");
        assert.isNull(yield* Store.reviewResult(job.jobId));
      }
      const passed = yield* finish({ ...receipt, review });
      assert.strictEqual(passed.state, "passed");
      assert.deepStrictEqual(passed.receipt, receipt);
      assert.deepStrictEqual(passed.job, job);
      assert.deepStrictEqual(yield* Store.list(job.projectId), [passed]);
      assert.deepStrictEqual(yield* Store.status(job.jobId), passed);
      assert.deepStrictEqual(yield* Store.reviewResult(job.jobId), review);
      yield* assertCleared;
      assert.deepStrictEqual(yield* Store.enqueueReview(job, input), passed);
      assert.deepStrictEqual(yield* finish({ ...receipt, review }), passed);
      yield* Effect.flip(
        finish({ ...receipt, review: { ...review, usage: { ...review.usage, inputTokens: 21 } } }),
      );
      assert.deepStrictEqual(yield* Store.reviewResult(job.jobId), review);
    }).pipe(Effect.provide(db)),
);

it.effect("isolates ordinary checks and clears abandoned inputs without replay", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* TestClock.adjust("60 seconds");
    assert.isNull(yield* Store.claim(offer));
    yield* assertCleared;
    assert.strictEqual((yield* Store.enqueueReview(job, input)).state, "cancelled");
    const check = { ...job, jobId: "check", stepId: "check", actionId: "check" };
    yield* Store.enqueue(check);
    const normal = yield* Store.claim({ ...offer, actions: [{ ...pin, actionId: "check" }] });
    assert.isNotNull(normal);
    assert.isUndefined(normal.review);
    yield* Effect.flip(
      Store.finish(input.workerId, check.jobId, normal.leaseToken, { ...receipt, review }),
    );
    assert.strictEqual(
      (yield* Store.finish(input.workerId, check.jobId, normal.leaseToken, receipt)).state,
      "passed",
    );
    assert.isNull(yield* Store.reviewResult(check.jobId));
  }).pipe(Effect.provide(db)),
);

it.effect("requires a builder patch, keeps it private and verifies its digest on replay", () =>
  Effect.gen(function* () {
    yield* distributedMigration;
    yield* reviewMigration;
    yield* distributedEventsMigration;
    const builder = { ...job, actionId: "build.codex" };
    yield* Effect.flip(Store.enqueue(builder));
    yield* Store.enqueueReview(builder, input);
    const lease = yield* Store.claim({
      ...offer,
      actions: [{ ...pin, actionId: builder.actionId, model: input.model }],
    });
    assert.isNotNull(lease);
    const finish = (value: typeof review & { patch?: string }) =>
      Store.finish(input.workerId, job.jobId, lease.leaseToken, { ...receipt, review: value });
    assert.strictEqual((yield* Effect.flip(finish(review))).reason, "conflict");
    assert.strictEqual(
      (yield* Effect.flip(finish({ ...review, patch: "diff \ud800" }))).reason,
      "conflict",
    );
    const result = { ...review, patch: "diff --git a/a b/a\n" };
    const completed = yield* finish(result);
    assert.deepStrictEqual(completed.receipt, receipt);
    assert.deepStrictEqual(yield* Store.reviewResult(job.jobId), result);
    yield* assertCleared;
    assert.deepStrictEqual(yield* finish(result), completed);
    yield* Effect.flip(finish({ ...result, patch: "different" }));
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE factory_distributed_reviews SET result_json=json_set(result_json,'$.patch','tampered')`;
    assert.strictEqual((yield* Effect.flip(Store.reviewResult(job.jobId))).reason, "storage");
  }).pipe(Effect.provide(db)),
);
