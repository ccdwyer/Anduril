import * as PgClient from "@effect/sql-pg/PgClient";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { eventsSince } from "./Events.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import * as Jobs from "./JobStore.ts";
import { distributedMigration } from "./Migration.ts";
import type { JobSpec, WorkerOffer } from "./Protocol.ts";
import { reviewMigration } from "./ReviewMigration.ts";

const env = HostProcess.Environment.defaultValue();
const url = env.FACTORY_TEST_POSTGRES_URL;
const projectIds = Array.from({ length: 50 }, (_, i) => "project-" + i);
const model = "gpt-5";
const capability = "node.build";
const contentSha256 = "c".repeat(64);
const worker = (i: number) => "worker-" + i;
const agentAction = (i: number) => (i < 10 ? "review.codex" : "build.codex");
const jobs = projectIds.flatMap((projectId, i) =>
  Array.from({ length: 4 }, (_, step) => {
    const agent = i < 20 && step >= 2;
    const job: JobSpec = {
      projectId,
      jobId: projectId + "-" + step,
      requestId: "request",
      runId: "run",
      stepId: "step-" + step,
      actionId: agent ? agentAction(i) : "lint",
      version: 1,
      capability,
      contentSha256,
      revision: "a".repeat(40),
      timeoutMs: 300_000,
    };
    const input = agent
      ? { workerId: worker(i), model, prompt: "private " + job.jobId }
      : undefined;
    const outcome =
      step !== 0 || i < 20
        ? "passed"
        : i < 25
          ? "queued-expiry"
          : i < 30
            ? "queued-cancel"
            : i < 35
              ? "lost"
              : i < 40
                ? "running-cancel"
                : "failed";
    const terminal =
      outcome === "lost"
        ? "indeterminate"
        : outcome === "passed" || outcome === "failed"
          ? outcome
          : "cancelled";
    return { job, input, outcome, terminal };
  }),
);
const byId = new Map(jobs.map((item) => [item.job.jobId, item]));
const submit = ({ job, input }: (typeof jobs)[number]) =>
  input ? Jobs.enqueueReview(job, input) : Jobs.enqueue(job);

// The first twenty workers are dedicated to one project and role. Each check
// has two eligible workers, and each worker receives more polls than slots.
const offers: WorkerOffer[] = Array.from({ length: 30 }, (_, i) => ({
  workerId: worker(i),
  slots: 1 + (i % 2),
  actions: projectIds.flatMap((projectId, p) => {
    const allowed = i < 20 ? i === p : p % 10 === i % 10 || (p + 1) % 10 === i % 10;
    return allowed
      ? [
          {
            projectId,
            actionId: i < 20 ? agentAction(i) : "lint",
            contentSha256,
            version: 1,
            capabilities: [capability],
            ...(i < 20 ? { model } : {}),
          },
        ]
      : [];
  }),
}));
const polls = offers.flatMap((offer) => [offer, offer, offer]);
const parallel = { concurrency: 12 } as const;
const receipt = {
  ok: true,
  exitCode: 0,
  outputSha256: "8cff20f8c6f4842f63a4edf79814945df3f54cae9f01ecad4d60258c730d409d",
};
const result = {
  text: "private answer 🧪",
  usage: { inputTokens: 20, cachedInputTokens: 2, outputTokens: 4 },
};

it.skipIf(!url || env.FACTORY_TEST_QUEUE_LOAD !== "1")(
  "drains 200 mixed jobs across two PostgreSQL pools, 50 projects and 30 competing workers",
  async () => {
    if (!url) return;
    const schema = "factory_load_" + SecureRandom.uuidV4Unsafe().replaceAll("-", "");
    const pool = () =>
      PgClient.layer({
        url: Redacted.make(url),
        maxConnections: 6,
        startupParameters: { search_path: schema },
      });
    await Effect.gen(function* () {
      const first = Context.get(yield* Layer.build(pool()), SqlClient.SqlClient);
      const second = Context.get(yield* Layer.build(pool()), SqlClient.SqlClient);
      const on = (i: number) => Effect.provideService(SqlClient.SqlClient, i % 2 ? second : first);
      assert.notDeepEqual(
        yield* first`SELECT pg_backend_pid()`,
        yield* second`SELECT pg_backend_pid()`,
      );
      yield* Effect.acquireRelease(first`CREATE SCHEMA ${first(schema)}`, () =>
        first`DROP SCHEMA ${first(schema)} CASCADE`.pipe(Effect.orDie),
      );
      yield* first.withTransaction(
        Effect.gen(function* () {
          yield* distributedMigration;
          yield* reviewMigration;
          yield* distributedEventsMigration;
        }).pipe(on(0)),
      );
      const start = yield* Clock.currentTimeNanos;
      yield* Effect.forEach(jobs, (item, i) => submit(item).pipe(on(i)), parallel);
      const queued = yield* Clock.currentTimeNanos;
      // PostgreSQL owns time. Move fixture deadlines behind that clock instead
      // of depending on scheduler speed or waiting for leases to elapse.
      const expired = jobs.filter((x) => x.outcome === "queued-expiry").map((x) => x.job.jobId);
      yield* first`UPDATE factory_distributed_jobs SET deadline_ms=0 WHERE job_id IN ${first.in(expired)}`;
      yield* Jobs.sweepExpired.pipe(on(1));
      yield* Effect.forEach(
        jobs.filter((x) => x.outcome === "queued-cancel"),
        ({ job }, i) => Jobs.cancel(job.jobId).pipe(on(i)),
        parallel,
      );

      const seen = new Set<string>();
      const active = new Set<string>();
      let rounds = 0;
      let peak = 0;
      for (; rounds < 30 && seen.size < 190; rounds++) {
        const responses = yield* Effect.forEach(
          polls,
          (offer, i) =>
            Jobs.claim(offer).pipe(
              on(i),
              Effect.map((claim) => claim && { offer, claim }),
            ),
          parallel,
        );
        const claimed = responses.filter((x) => x !== null);
        assert.isNotEmpty(claimed);
        peak = Math.max(peak, claimed.length);
        const counts = new Map<string, number>();
        const lost: string[] = [];
        for (const { offer, claim } of claimed) {
          const { job } = claim;
          const source = byId.get(job.jobId);
          assert.isDefined(source);
          assert.deepStrictEqual(job, source.job);
          assert.isTrue(
            offer.actions.some(
              (pin) => pin.projectId === job.projectId && pin.actionId === job.actionId,
            ),
          );
          if (source.input) {
            assert.strictEqual(source.input.workerId, offer.workerId);
            assert.strictEqual(claim.review?.prompt, source.input.prompt);
          } else assert.isUndefined(claim.review);
          assert.isFalse(seen.has(job.jobId));
          seen.add(job.jobId);
          active.add(offer.workerId);
          const total = (counts.get(offer.workerId) ?? 0) + 1;
          assert.isAtMost(total, offer.slots);
          counts.set(offer.workerId, total);
          if (source.outcome === "lost") lost.push(job.jobId);
        }
        if (lost.length) {
          yield* first`UPDATE factory_distributed_jobs SET lease_until_ms=0 WHERE job_id IN ${first.in(lost)}`;
          yield* Jobs.sweepExpired.pipe(on(1));
        }
        yield* Effect.forEach(
          claimed,
          ({ offer, claim }, i) =>
            Effect.gen(function* () {
              const { job, leaseToken } = claim;
              const source = byId.get(job.jobId);
              assert.isDefined(source);
              if (source.outcome === "running-cancel") yield* Jobs.cancel(job.jobId);
              if (source.outcome === "lost" || source.outcome === "running-cancel") {
                const stale = yield* Effect.flip(
                  Jobs.finish(offer.workerId, job.jobId, leaseToken, receipt),
                );
                assert.strictEqual(stale.reason, "lease");
                return;
              }
              const review =
                job.actionId === "build.codex"
                  ? { ...result, patch: "diff --git a/test b/test\n" }
                  : result;
              const output = source.input
                ? { ...receipt, review }
                : source.outcome === "failed"
                  ? { ...receipt, ok: false, exitCode: 1 }
                  : receipt;
              const done = yield* Jobs.finish(offer.workerId, job.jobId, leaseToken, output);
              assert.strictEqual(done.state, source.terminal);
              assert.deepStrictEqual(
                yield* Jobs.finish(offer.workerId, job.jobId, leaseToken, output).pipe(on(i + 1)),
                done,
              );
            }).pipe(on(i)),
          parallel,
        );
      }
      const drained = yield* Clock.currentTimeNanos;
      assert.strictEqual(seen.size, 190);
      assert.strictEqual(active.size, 30);
      yield* Effect.forEach(
        jobs,
        (item, i) =>
          submit(item).pipe(
            on(i + 1),
            Effect.tap((view) => Effect.sync(() => assert.strictEqual(view.state, item.terminal))),
          ),
        parallel,
      );
      const finalPoll = yield* Effect.forEach(
        offers,
        (offer, i) => Jobs.claim(offer).pipe(on(i)),
        parallel,
      );
      assert.isTrue(finalPoll.every((item) => item === null));
      const totals = yield* Effect.forEach(
        projectIds,
        (projectId, i) =>
          Effect.gen(function* () {
            const project = yield* Jobs.list(projectId);
            assert.lengthOf(project, 4);
            const events = yield* eventsSince(projectId, 0, 100);
            assert.deepStrictEqual(
              events.map((e) => e.cursor),
              events.map((_, index) => index + 1),
            );
            for (const view of project) {
              assert.strictEqual(view.job.projectId, projectId);
              assert.notProperty(view.receipt ?? {}, "review");
              const states = events
                .filter((e) => e.jobId === view.job.jobId && e.projectId === projectId)
                .map((e) => e.state);
              assert.deepStrictEqual(
                states,
                seen.has(view.job.jobId)
                  ? ["queued", "running", view.state]
                  : ["queued", view.state],
              );
            }
            return events.length;
          }).pipe(on(i)),
        parallel,
      );
      const eventCount = totals.reduce((sum, n) => sum + n, 0);
      assert.strictEqual(eventCount, 590);
      const enqueueMs = Number(queued - start) / 1e6;
      const totalMs = Number(drained - start) / 1e6;
      yield* Effect.logInfo(
        `Queue load: 200 jobs, ${seen.size} unique claims, ${rounds} rounds, ${peak} peak simultaneous leases, ${eventCount} events. Enqueue ${enqueueMs.toFixed(1)} ms (${(200000 / enqueueMs).toFixed(1)} jobs/s), enqueue through drain ${totalMs.toFixed(1)} ms (${(200000 / totalMs).toFixed(1)} jobs/s).`,
      );
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);
