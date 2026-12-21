// oxlint-disable effecttsgo/node-builtin-import -- Temporary Git checkout, local executable and deterministic receipt hash.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Clock from "effect/Clock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import type { DispatchOutboxRecord } from "../execution/ExecutionLedgerStore.ts";
import {
  AgentTurnTransportError,
  type AgentTurnDispatchRequest,
  type AgentTurnTransportPort,
} from "../execution/ProviderMeteredDispatcher.ts";
import * as Jobs from "./JobStore.ts";
import * as Snapshot from "./Snapshot.ts";
import * as SnapshotObjects from "./SnapshotObjects.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import { distributedMigration } from "./Migration.ts";
import { checkNotRunMigration, distributedReasonMigration } from "./ReasonMigration.ts";
import { reviewMigration } from "./ReviewMigration.ts";
import { routeReviews } from "./ReviewRouting.ts";
import { chooseBuilder } from "./BuilderChoice.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { makeReviewTransport } from "./ReviewTransport.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";

const route = {
  projectId: "demo",
  workerId: "worker",
  model: "gpt-5.3-codex",
  capability: "node.build",
  contentSha256: "a".repeat(64),
};
const offer = {
  workerId: route.workerId,
  slots: 1,
  actions: [
    {
      projectId: route.projectId,
      model: route.model,
      actionId: "review.codex",
      version: 1,
      contentSha256: route.contentSha256,
      capabilities: [route.capability],
    },
  ],
};
const changed = "The build computer changed before this build started. Nothing was charged.";
const local: AgentTurnTransportPort["Service"] = {
  dispatchTurn: () => Effect.die("Unexpected local provider launch"),
  readAcceptedTurn: () => Effect.die("Unexpected local readback"),
  findReservation: () => Effect.die("Unexpected local lookup"),
};
const db = NodeSqliteClient.layer({ filename: ":memory:" });
const config = Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({}));
const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const fixture = Effect.gen(function* () {
  yield* distributedMigration;
  yield* reviewMigration;
  yield* distributedEventsMigration;
  yield* distributedReasonMigration;
  yield* checkNotRunMigration;
  const sql = yield* SqlClient.SqlClient;
  const workspacePath = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "factory-review-"))),
    (cwd) => Effect.promise(() => NodeFSP.rm(cwd, { recursive: true, force: true })),
  );
  const git = (...args: string[]) =>
    exec("git", args, {
      cwd: workspacePath,
      env: { PATH: process.env.PATH, HOME: workspacePath, GIT_CONFIG_NOSYSTEM: "1" },
    });
  const revision = yield* Effect.promise(async () => {
    await git("init", "--template=", "-q");
    await git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "test",
    );
    return (await git("rev-parse", "HEAD")).stdout.trim();
  });
  const request: AgentTurnDispatchRequest = {
    dispatchId: "disp:test",
    correlationId: "corr",
    projectId: route.projectId,
    requestId: "request",
    nodeId: "node",
    stepId: "node",
    attemptId: "attempt",
    providerFamily: "codex",
    model: route.model,
    prompt: "Review this",
    workspacePath,
    timeoutMs: 30000,
    role: "reviewer",
  };
  const transport = makeReviewTransport(local, sql, [route]);
  return { transport, request, revision, sql, workspacePath, git };
});

it.effect("refuses a turn when the builder changed after it was prepared, in both directions", () =>
  Effect.gen(function* () {
    const { request, sql } = yield* fixture;
    let selected: typeof route | null = route;
    const transport = makeReviewTransport(local, sql, [], [], sql, () => Effect.succeed(selected));
    const refuses = Effect.fn(function* (dispatchId: string, next: typeof route | null) {
      const build = { ...request, dispatchId, role: "builder", preparationKey: {} };
      yield* transport.preflight!(build);
      selected = next;
      const refused = yield* Effect.flip(transport.dispatchTurn(build));
      assert.strictEqual(refused.rejectedBeforeLaunch, "provider_failed");
      assert.strictEqual(refused.message, changed);
    });
    yield* refuses("to-this-server", null);
    yield* refuses("to-a-computer", route);
    yield* refuses("to-a-new-version", { ...route, contentSha256: "b".repeat(64) });
    assert.lengthOf(yield* Jobs.list(route.projectId), 0);
  }).pipe(config, Effect.scoped, Effect.provide(db)),
);

it.effect("waits before polling a review when the coordinator clock is ahead of the queue", () =>
  Effect.gen(function* () {
    const { transport, request } = yield* fixture;
    const clock = yield* Clock.Clock;
    const enqueue = Jobs.enqueueReview;
    const spy = vi
      .spyOn(Jobs, "enqueueReview")
      .mockImplementationOnce((job, input) =>
        enqueue(job, input).pipe(
          Effect.map((view) => ({ ...view, createdAtMs: view.createdAtMs - 60_000 })),
        ),
      );
    const status = vi.spyOn(Jobs, "status").mockReturnValueOnce(Effect.succeed(null));
    try {
      const waiter = yield* transport
        .dispatchTurn(request)
        .pipe(
          config,
          Effect.provideService(Clock.Clock, { ...clock, sleep: () => Effect.interrupt }),
          Effect.forkChild,
        );
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(waiter)));
      assert.lengthOf(spy.mock.calls, 1);
      assert.lengthOf(status.mock.calls, 0);
    } finally {
      spy.mockRestore();
      status.mockRestore();
    }
  }).pipe(Effect.scoped, Effect.provide(db)),
);

it.live(
  "recovers an accepted review after disconnection and route removal without launching again",
  () =>
    Effect.gen(function* () {
      const { transport, request, revision, sql } = yield* fixture;
      yield* transport.preflight!(request);
      const accepted = yield* Deferred.make<{ threadId: string; turnId: string }>();
      const dispatch = yield* transport
        .dispatchTurn({
          ...request,
          onAccepted: (threadId, turnId) =>
            Deferred.succeed(accepted, { threadId, turnId }).pipe(Effect.asVoid),
        })
        .pipe(Effect.forkChild);
      const identity = yield* Deferred.await(accepted).pipe(Effect.timeout("3 seconds"));
      const { threadId, turnId } = identity;
      const pending = yield* Jobs.status(turnId);
      assert.equal(pending?.state, "queued");
      assert.equal(pending?.job.revision, revision);
      yield* Fiber.interrupt(dispatch);
      const recovered = makeReviewTransport(local, sql, []);
      const record: DispatchOutboxRecord = {
        ...request,
        inputDigest: null,
        debitPending: false,
        threadId: null,
        turnId: null,
        status: "reserved",
        structuredOutput: null,
        usage: null,
        costUsd: null,
        durationMs: null,
        pricingSource: "tariff_estimate",
        settledAtMs: null,
        errorMessage: null,
        createdAtMs: 0,
        updatedAtMs: 0,
      };
      assert.deepEqual(yield* recovered.findReservation!(record), identity);
      yield* Effect.flip(recovered.findReservation!({ ...record, projectId: "other" }));
      assert.isNull(yield* recovered.readAcceptedTurn!("demo", threadId, turnId));
      const claim = yield* Jobs.claim(offer);
      assert.isNotNull(claim);
      assert.deepEqual(claim.review, { model: request.model, prompt: request.prompt });
      const review = {
        text: "Review result",
        usage: { inputTokens: 10, outputTokens: 8, cachedInputTokens: 2 },
      };
      const finished = yield* Jobs.finish(route.workerId, turnId, claim.leaseToken, {
        ok: true,
        exitCode: 0,
        review,
        outputSha256: NodeCrypto.createHash("sha256").update(review.text).digest("hex"),
      });
      yield* Effect.flip(recovered.readAcceptedTurn!("other", threadId, turnId));
      yield* Effect.flip(recovered.readAcceptedTurn!("demo", threadId, "wrong"));
      yield* Effect.flip(recovered.dispatchTurn({ ...request, threadId }));
      const expected = {
        ...identity,
        status: "completed",
        completedAtMs: finished.updatedAtMs,
        ...review,
      } as const;
      assert.deepEqual(yield* recovered.readAcceptedTurn!("demo", threadId, turnId), expected);
      assert.deepEqual(
        yield* recovered.readAcceptedTurn!("demo", threadId, turnId, record),
        expected,
      );
      const stale = yield* Effect.forEach(
        [
          { dispatchId: "different-dispatch" },
          { correlationId: "different-run" },
          { providerInstanceId: "local-provider" },
        ],
        (changed) =>
          recovered.readAcceptedTurn!("demo", threadId, turnId, { ...record, ...changed }).pipe(
            Effect.exit,
            Effect.map(Exit.isFailure),
          ),
      );
      assert.deepEqual(stale, [true, true, true]);
      assert.deepEqual(yield* transport.dispatchTurn(request), expected);
      yield* Effect.flip(transport.dispatchTurn({ ...request, prompt: "changed" }));
      assert.lengthOf(yield* Jobs.list("demo"), 1);
      assert.isNull(yield* Jobs.claim(offer));
    }).pipe(Effect.scoped, config, Effect.provide(db)),
);

it.live(
  "refuses invalid remote requests before queueing and revalidates the workspace at dispatch",
  () =>
    Effect.gen(function* () {
      const { transport, request, workspacePath } = yield* fixture;
      const pinned = { ...request, providerInstanceId: "local-provider" };
      const preflight = yield* Effect.exit(transport.preflight!(pinned));
      const launch = yield* Effect.flip(
        transport.dispatchTurn({
          ...pinned,
          onAccepted: () =>
            Effect.fail(
              new AgentTurnTransportError({
                reason: "provider_error",
                message: "Unexpected remote acceptance",
              }),
            ),
        }),
      );
      assert.isEmpty(yield* Jobs.list("demo"));
      assert.isTrue(Exit.isFailure(preflight));
      assert.strictEqual(launch.rejectedBeforeLaunch, "provider_failed");
      for (const change of [
        { model: "other" },
        { providerFamily: "claude" as const },
        { threadId: "continuation" },
        { prompt: "a".repeat(32001) },
        { timeoutMs: 0 },
        { workspacePath: null },
      ]) {
        const input = { ...request, ...change };
        yield* Effect.flip(transport.preflight!(input));
        yield* Effect.flip(transport.dispatchTurn(input));
      }
      yield* Effect.flip(transport.preflight!(request)).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ T3CODE_FACTORY_MEMBER_PROVIDERS: "[]" }),
        ),
      );
      yield* transport.preflight!(request);
      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(workspacePath, "new"), "dirty"));
      yield* Effect.flip(transport.dispatchTurn(request));
      assert.isEmpty(yield* Jobs.list("demo"));
    }).pipe(Effect.scoped, config, Effect.provide(db)),
);

it.live(
  "keeps uncertain worker charges open and releases only unclaimed cancellations at zero cost",
  () =>
    Effect.gen(function* () {
      const { transport, request } = yield* fixture;
      for (const pickup of [false, true]) {
        const accepted = yield* Deferred.make<{ threadId: string; turnId: string }>();
        const dispatch = yield* transport
          .dispatchTurn({
            ...request,
            dispatchId: pickup ? "picked" : "unclaimed",
            onAccepted: (threadId, turnId) =>
              Deferred.succeed(accepted, { threadId, turnId }).pipe(Effect.asVoid),
          })
          .pipe(Effect.forkChild);
        const { threadId, turnId } = yield* Deferred.await(accepted).pipe(
          Effect.timeout("3 seconds"),
        );
        if (pickup) assert.isNotNull(yield* Jobs.claim(offer));
        yield* Jobs.cancel(turnId);
        const read = transport.readAcceptedTurn!("demo", threadId, turnId);
        if (pickup) {
          yield* Effect.flip(read);
          yield* Effect.flip(Fiber.join(dispatch));
        } else {
          const result = yield* read;
          assert.equal(result?.status, "interrupted");
          assert.equal(result?.usage?.inputTokens, 0);
          assert.isTrue(result?.usage?.cancelledBeforePickup);
          assert.deepEqual(yield* Fiber.join(dispatch), result);
        }
      }
    }).pipe(Effect.scoped, config, Effect.provide(db)),
);

it.live("ends a job the worker never ran, at zero cost, saying why", () =>
  Effect.gen(function* () {
    const { transport, request } = yield* fixture;
    for (const reason of [
      "snapshot_integrity",
      "snapshot_too_large",
      "snapshot_missing",
    ] as const) {
      const accepted = yield* Deferred.make<{ threadId: string; turnId: string }>();
      const dispatch = yield* transport
        .dispatchTurn({
          ...request,
          dispatchId: reason,
          onAccepted: (threadId, turnId) =>
            Deferred.succeed(accepted, { threadId, turnId }).pipe(Effect.asVoid),
        })
        .pipe(Effect.forkChild);
      const { threadId, turnId } = yield* Deferred.await(accepted).pipe(
        Effect.timeout("3 seconds"),
      );
      const claim = yield* Jobs.claim(offer);
      assert.strictEqual(claim?.job.jobId, turnId);
      yield* Jobs.abandon(offer.workerId, turnId, claim!.leaseToken, reason);
      const result = yield* transport.readAcceptedTurn!("demo", threadId, turnId);
      assert.strictEqual(result?.status, "failed");
      assert.deepEqual(result?.usage, {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cancelledBeforePickup: true,
      });
      assert.include(result?.errorMessage, `Remote review did not run (${reason})`);
      assert.include(result?.errorMessage, "Nothing was charged.");
      assert.deepEqual(yield* Fiber.join(dispatch), result);
    }
  }).pipe(Effect.scoped, config, Effect.provide(db)),
);

it.effect("keeps unrelated steps local without requiring a migrated queue", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const pass = makeReviewTransport(
      {
        dispatchTurn: () =>
          Effect.succeed({ threadId: "local", turnId: "turn", text: "", status: "completed" }),
      },
      sql,
      [route],
    );
    const request: AgentTurnDispatchRequest = {
      dispatchId: "disp:local",
      correlationId: "correlation",
      projectId: route.projectId,
      requestId: "request",
      nodeId: "node",
      stepId: "node",
      attemptId: "attempt",
      providerFamily: "claude",
      model: "model",
      prompt: "hello",
      role: "builder",
      timeoutMs: 1000,
    };
    yield* pass.preflight!(request);
    assert.isTrue(pass.hasRemoteReviewer?.(route.projectId));
    assert.isFalse(pass.hasRemoteReviewer?.("other"));
    yield* pass.preflight!({ ...request, effort: "high" });
    assert.equal((yield* pass.dispatchTurn(request)).threadId, "local");
    assert.equal(
      (yield* pass.dispatchTurn({ ...request, role: "reviewer", projectId: "other" })).threadId,
      "local",
    );
  }).pipe(Effect.provide(db)),
);

it.live(
  "keeps builder patches out of provider readback and binds private retrieval to the exact dispatch",
  () =>
    Effect.gen(function* () {
      const { sql, request, workspacePath, revision } = yield* fixture;
      const transport = makeReviewTransport(local, sql, [], [route]);
      const build = { ...request, role: "builder" };
      const effortError = yield* Effect.flip(transport.preflight!({ ...build, effort: "high" }));
      assert.strictEqual(effortError.rejectedBeforeLaunch, "effort_unavailable");
      yield* Effect.flip(transport.preflight!({ ...build, model: "wrong" }));
      yield* Effect.flip(transport.preflight!(build)).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ T3CODE_FACTORY_MEMBER_PROVIDERS: "[]" }),
        ),
      );
      yield* transport.preflight!(build);
      const accepted = yield* Deferred.make<{ threadId: string; turnId: string }>();
      const dispatch = yield* transport
        .dispatchTurn({
          ...build,
          onAccepted: (threadId, turnId) =>
            Deferred.succeed(accepted, { threadId, turnId }).pipe(Effect.asVoid),
        })
        .pipe(Effect.forkChild);
      const identity = yield* Deferred.await(accepted).pipe(Effect.timeout("3 seconds"));
      yield* Fiber.interrupt(dispatch);
      assert.match(identity.threadId, /^factory-build:/);
      assert.isNull(yield* Jobs.claim(offer));
      const claim = yield* Jobs.claim({
        ...offer,
        actions: offer.actions.map((action) => ({ ...action, actionId: "build.codex" })),
      });
      assert.isNotNull(claim);
      const recovered = makeReviewTransport(local, sql, []);
      const record: DispatchOutboxRecord = {
        ...build,
        inputDigest: null,
        debitPending: false,
        threadId: null,
        turnId: null,
        status: "reserved",
        structuredOutput: null,
        usage: null,
        costUsd: null,
        durationMs: null,
        pricingSource: "tariff_estimate",
        settledAtMs: null,
        errorMessage: null,
        createdAtMs: 0,
        updatedAtMs: 0,
      };
      assert.deepEqual(yield* recovered.findReservation!(record), identity);
      const review = {
        text: "Built",
        usage: { inputTokens: 6, outputTokens: 4, cachedInputTokens: 2 },
        patch:
          "diff --git a/change b/change\nnew file mode 100644\n--- /dev/null\n+++ b/change\n@@ -0,0 +1 @@\n+new\n",
      };
      const receipt = { ...build, ...identity, text: review.text };
      yield* Effect.flip(recovered.loadBuilderPatch!(receipt));
      const finished = yield* Jobs.finish(route.workerId, identity.turnId, claim.leaseToken, {
        ok: true,
        exitCode: 0,
        review,
        outputSha256: NodeCrypto.createHash("sha256").update(review.text).digest("hex"),
      });
      const read = yield* recovered.readAcceptedTurn!(
        build.projectId,
        identity.threadId,
        identity.turnId,
        record,
      );
      assert.deepEqual(read, {
        ...identity,
        status: "completed",
        completedAtMs: finished.updatedAtMs,
        text: review.text,
        usage: review.usage,
      });
      assert.deepEqual(yield* recovered.loadBuilderPatch!(receipt), {
        revision,
        patch: review.patch,
      });
      for (const field of [
        "dispatchId",
        "threadId",
        "turnId",
        "projectId",
        "requestId",
        "correlationId",
        "text",
      ]) {
        yield* Effect.flip(recovered.loadBuilderPatch!({ ...receipt, [field]: "other" }));
      }
      yield* Effect.flip(recovered.dispatchTurn({ ...build, threadId: identity.threadId }));
      assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(workspacePath)), [".git"]);
    }).pipe(Effect.scoped, config, Effect.provide(db)),
);

it.live(
  "queues an admitted repair for a sleeping builder exactly once and refuses a changed pin or lost trust by name",
  () =>
    Effect.gen(function* () {
      const { sql, request, workspacePath } = yield* fixture;
      yield* runFleetMigrations();
      yield* runFactoryExecutionMigrations();
      yield* sql`INSERT INTO factory_fleet_workers (worker_id,host_name,os,labels_json,allowed_project_ids_json,capabilities_json,
    interactive_slots_total,headless_slots_total,status,isolation_mode,enrolled_at_ms,health_note)
    VALUES ('worker','Workshop','linux','{"dispatch":"distributed"}','["demo"]','["node.build"]',0,1,'active','one_worker_per_project',0,'health:sleep')`;
      const pin = JSON.stringify(route);
      yield* sql`INSERT INTO factory_builder_reports(worker_id,route,signed_in,reported_at_ms) VALUES('worker',${pin},1,0)`;
      yield* sql`INSERT INTO factory_builder_choices VALUES('demo','worker','Workshop',${pin})`;
      const trusted = Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ demo: workspacePath }),
          T3CODE_FACTORY_DEFAULT_PROVIDER: "codex",
          T3CODE_FACTORY_DEFAULT_MODEL: route.model,
        }),
      );
      const transport = yield* routeReviews(local, sql, sql).pipe(trusted);
      const repair = {
        ...request,
        dispatchId: "repair",
        attemptId: "repair-1",
        role: "builder",
        prompt: "Fix the failed check",
      };
      assert.include(
        (yield* Effect.flip(transport.preflight!(repair)).pipe(config)).message,
        "Workshop",
      );
      yield* sql`UPDATE factory_builder_reports SET route=json_set(route,'$.model','other')`;
      assert.include(
        (yield* Effect.flip(transport.preflight!(repair)).pipe(trusted)).message,
        "Workshop",
      );
      yield* sql`UPDATE factory_builder_reports SET route=${pin}`;
      const build = { ...repair, preparationKey: {} };
      yield* transport.preflight!(build).pipe(trusted);
      const accepted = yield* Deferred.make<void>();
      const dispatch = yield* transport
        .dispatchTurn({
          ...build,
          onAccepted: () => Deferred.succeed(accepted, undefined).pipe(Effect.asVoid),
        })
        .pipe(trusted, Effect.forkChild);
      yield* Deferred.await(accepted).pipe(Effect.timeout("3 seconds"));
      assert.equal((yield* Jobs.queued(route.projectId))[0]?.workerId, route.workerId);
      yield* sql`UPDATE factory_fleet_workers SET health_note=NULL`;
      const back = {
        ...offer,
        actions: offer.actions.map((action) => ({ ...action, actionId: "build.codex" })),
      };
      const claim = yield* Jobs.claim(back);
      assert.isNotNull(claim);
      assert.isNull(yield* Jobs.claim(back));
      yield* Jobs.finish(route.workerId, claim.job.jobId, claim.leaseToken, {
        ok: true,
        exitCode: 0,
        outputSha256: NodeCrypto.createHash("sha256").update("Fixed").digest("hex"),
        review: {
          text: "Fixed",
          patch: "diff",
          usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
        },
      });
      assert.equal((yield* Fiber.join(dispatch)).status, "completed");
      assert.lengthOf(yield* Jobs.list(route.projectId), 1);

      // Switching away while the next build waits ends that wait, with the reason and no charge.
      yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
        provider_family,model,status,created_at_ms,updated_at_ms)
        VALUES('waiting','corr','node','node','waiting-1','codex',${route.model},'dispatched',1,1)`;
      const queued = yield* Deferred.make<void>();
      const waiting = yield* transport
        .dispatchTurn({
          ...build,
          dispatchId: "waiting",
          preparationKey: {},
          onAccepted: () => Deferred.succeed(queued, undefined).pipe(Effect.asVoid),
        })
        .pipe(trusted, Effect.forkChild);
      yield* Deferred.await(queued).pipe(Effect.timeout("3 seconds"));
      yield* chooseBuilder(sql, "demo", null, []).pipe(trusted);
      assert.deepInclude(yield* Fiber.join(waiting), {
        status: "interrupted",
        errorMessage: changed,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cancelledBeforePickup: true,
        },
      });
      assert.isNull(yield* Jobs.claim(back));

      // Removing the chosen computer says to choose again, also when read back after a restart.
      yield* sql`INSERT INTO factory_builder_choices VALUES('demo','worker','Workshop',${pin})`;
      const pending = yield* Deferred.make<readonly [string, string]>();
      const removed = yield* transport
        .dispatchTurn({
          ...build,
          dispatchId: "removed",
          preparationKey: {},
          onAccepted: (thread, turn) =>
            Deferred.succeed(pending, [thread, turn] as const).pipe(Effect.asVoid),
        })
        .pipe(trusted, Effect.forkChild);
      const [thread, turn] = yield* Deferred.await(pending).pipe(Effect.timeout("3 seconds"));
      yield* sql`UPDATE factory_fleet_workers SET status='revoked'`;
      yield* Jobs.endForRemovedWorker(route.workerId);
      const advice =
        "Remote build did not start: its worker Workshop was removed. Choose where builds run in Connections → Workers, then start again. Nothing was charged.";
      assert.equal((yield* Fiber.join(removed)).errorMessage, advice);
      const restarted = yield* routeReviews(local, sql, sql).pipe(trusted);
      assert.equal(
        (yield* restarted.readAcceptedTurn!(route.projectId, thread, turn).pipe(trusted))
          ?.errorMessage,
        advice,
      );
    }).pipe(Effect.scoped, Effect.provide(db)),
);

it.live.each([
  { setting: [{ ...route, workerId: "admin" }], ends: "admin" },
  { setting: [], ends: "this server" },
  { setting: "invalid", ends: "refused" },
])("follows the administrator's builder setting over a saved choice ($ends)", ({ setting, ends }) =>
  Effect.gen(function* () {
    const { sql, request, workspacePath } = yield* fixture;
    yield* runFleetMigrations();
    yield* runFactoryExecutionMigrations();
    yield* sql`INSERT INTO factory_builder_choices VALUES('demo','worker','Workshop',${JSON.stringify(route)})`;
    const settings = Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({
        env: {
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ demo: workspacePath }),
          T3CODE_FACTORY_REMOTE_BUILDERS: JSON.stringify(setting),
        },
      }),
    );
    const here = {
      ...local,
      dispatchTurn: () =>
        Effect.succeed({
          threadId: "local",
          turnId: "local",
          text: "",
          status: "completed" as const,
        }),
    };
    const transport = yield* routeReviews(here, sql, sql).pipe(settings);
    const queued = yield* Deferred.make<string>();
    const dispatch = transport
      .dispatchTurn({
        ...request,
        role: "builder",
        preparationKey: {},
        onAccepted: () => Deferred.succeed(queued, "queued").pipe(Effect.asVoid),
      })
      .pipe(
        settings,
        Effect.as("this server"),
        Effect.orElseSucceed(() => "refused"),
      );
    const outcome = yield* Effect.raceFirst(dispatch, Deferred.await(queued));
    assert.strictEqual(outcome, ends === "admin" ? "queued" : ends);
    assert.deepEqual(
      (yield* Jobs.queued("demo")).map((job) => job.workerId),
      ends === "admin" ? ["admin"] : [],
    );
  }).pipe(Effect.scoped, Effect.provide(db)),
);

it.live("refuses a clean checkout that advances after builder preflight", () =>
  Effect.gen(function* () {
    const { sql, request, git } = yield* fixture;
    const transport = makeReviewTransport(
      local,
      sql,
      [],
      [{ ...route, syncFromCoordinator: true }],
    );
    const build = { ...request, role: "builder", preparationKey: {} };
    const revoked = Effect.fail(
      new AgentTurnTransportError({
        reason: "invalid_input",
        message: "revoked",
        rejectedBeforeLaunch: "workspace_not_leased",
      }),
    );
    yield* Effect.flip(
      transport.dispatchTurn({ ...build, verifyLaunch: revoked, onAccepted: () => revoked }),
    );
    assert.isEmpty(yield* Jobs.list(route.projectId));
    let leased = true;
    const upload = vi.spyOn(SnapshotObjects, "uploadSnapshot").mockImplementationOnce(() =>
      Effect.sync(() => {
        leased = false;
        return null;
      }),
    );
    try {
      const verifyLaunch = Effect.suspend(() => (leased ? Effect.void : revoked));
      const rejected = yield* Effect.flip(
        transport.dispatchTurn({ ...build, verifyLaunch, onAccepted: () => revoked }),
      );
      assert.strictEqual(upload.mock.calls.length, 1);
      assert.isEmpty(yield* Jobs.list(route.projectId));
      assert.strictEqual(rejected.rejectedBeforeLaunch, "workspace_not_leased");
    } finally {
      upload.mockRestore();
    }
    yield* transport.preflight!(build);
    yield* Effect.promise(() =>
      git(
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "new revision",
      ),
    );
    const refused = yield* Effect.flip(transport.dispatchTurn({ ...build }));
    assert.include(refused.message, "changed after");
    assert.isEmpty(yield* Jobs.list(route.projectId));
    assert.strictEqual(refused.rejectedBeforeLaunch, "provider_failed");
  }).pipe(Effect.scoped, config, Effect.provide(db)),
);

it.live.each(["draining", "revoked", "active"] as const)(
  "says why a pinned agent turn never started when its worker is %s",
  (status) =>
    Effect.gen(function* () {
      const { request, sql } = yield* fixture;
      yield* runFleetMigrations();
      yield* sql`INSERT INTO factory_fleet_workers (
        worker_id, host_name, os, labels_json, allowed_project_ids_json, capabilities_json,
        interactive_slots_total, headless_slots_total, status, isolation_mode, enrolled_at_ms
      ) VALUES ('worker', 'mac-1.local', 'macos', '{"dispatch":"distributed"}', '["demo"]',
        '["node.build"]', 0, 1, ${status}, 'one_worker_per_project', 1)`;
      // The queue and the state database are the same here; production passes both.
      const transport = makeReviewTransport(local, sql, [route], [], sql);
      const enqueue = Jobs.enqueueReview;
      const spy = vi
        .spyOn(Jobs, "enqueueReview")
        // The fixture's request carries no launch check.
        .mockImplementationOnce((job, input, snapshot) =>
          enqueue(job, input, snapshot).pipe(
            Effect.tap(() => sql`UPDATE factory_distributed_jobs SET deadline_ms = 1`),
          ),
        );
      try {
        const result = yield* transport.dispatchTurn(request).pipe(config);
        assert.strictEqual(result.status, "interrupted");
        assert.strictEqual(
          result.errorMessage,
          {
            draining:
              "Remote review did not start: its worker mac-1.local is paused. Resume it in Connections → Workers, then start again. Nothing was charged.",
            revoked:
              "Remote review did not start: its worker mac-1.local was removed. Add a worker for this project and set ANDURIL_FACTORY_REMOTE_REVIEWS to it on the server, then start again. Nothing was charged.",
            active:
              "Remote review did not start: its worker mac-1.local did not take it in time. Check that the worker is running, then start again. Nothing was charged.",
          }[status],
        );
      } finally {
        spy.mockRestore();
      }
    }).pipe(Effect.scoped, Effect.provide(db)),
);

it.live(
  "reads back a queued remote turn after Git packs the same revision into different bytes",
  () =>
    Effect.gen(function* () {
      const { request, sql } = yield* fixture;
      const transport = makeReviewTransport(local, sql, [{ ...route, syncFromCoordinator: true }]);
      let packs = 0;
      const pack = vi
        .spyOn(Snapshot, "packRevision")
        .mockImplementation(() => Effect.sync(() => new Uint8Array([++packs])));
      try {
        const accepted = yield* Deferred.make<string>();
        const first = yield* transport
          .dispatchTurn({
            ...request,
            onAccepted: (_thread, turnId) => Deferred.succeed(accepted, turnId).pipe(Effect.asVoid),
          })
          .pipe(config, Effect.forkChild);
        const turnId = yield* Deferred.await(accepted).pipe(Effect.timeout("3 seconds"));
        yield* Fiber.interrupt(first);
        const replayed = yield* Deferred.make<void>();
        const replay = yield* transport
          .dispatchTurn({
            ...request,
            onAccepted: () => Deferred.succeed(replayed, undefined).pipe(Effect.asVoid),
          })
          .pipe(config, Effect.forkChild);
        yield* Deferred.await(replayed);
        yield* Jobs.cancel(turnId);
        const result = yield* Fiber.join(replay);
        assert.strictEqual(result.status, "interrupted");
        assert.lengthOf(yield* Jobs.list("demo"), 1);
        // A replay with a different prompt is a different request and is still refused.
        const changed = yield* Effect.flip(
          transport.dispatchTurn({ ...request, prompt: "Review something else" }).pipe(config),
        );
        assert.strictEqual(changed.message, "Remote agent outcome requires reconciliation.");
      } finally {
        pack.mockRestore();
      }
    }).pipe(Effect.scoped, Effect.provide(db)),
);

it.live.each(["revoked", "active"] as const)(
  "says what to do when a running agent turn's worker is removed (%s)",
  (status) =>
    Effect.gen(function* () {
      const { request, sql } = yield* fixture;
      yield* runFleetMigrations();
      yield* sql`INSERT INTO factory_fleet_workers (
        worker_id, host_name, os, labels_json, allowed_project_ids_json, capabilities_json,
        interactive_slots_total, headless_slots_total, status, isolation_mode, enrolled_at_ms
      ) VALUES ('worker', 'mac-1.local', 'macos', '{"dispatch":"distributed"}', '["demo"]',
        '["node.build"]', 0, 1, ${status}, 'one_worker_per_project', 1)`;
      const transport = makeReviewTransport(local, sql, [route], [], sql);
      const enqueue = Jobs.enqueueReview;
      // The worker picked the turn up, then it was removed (or lost) while it ran.
      const spy = vi
        .spyOn(Jobs, "enqueueReview")
        .mockImplementationOnce((job, input, snapshot) =>
          enqueue(job, input, snapshot).pipe(
            Effect.tap(
              () =>
                sql`UPDATE factory_distributed_jobs SET state = 'indeterminate', worker_id = 'worker'`,
            ),
          ),
        );
      try {
        const failure = yield* Effect.flip(transport.dispatchTurn(request).pipe(config));
        if (status === "revoked") {
          assert.strictEqual(
            failure.unresolvedReason,
            "Remote review stopped: its worker mac-1.local was removed while the turn was running, so Factory cannot tell what the turn used. A project owner can accept its estimated cost in Run detail, then start again. Starting again can cost a second time.",
          );
        } else {
          assert.isUndefined(failure.unresolvedReason);
          assert.strictEqual(failure.message, "Remote agent outcome requires reconciliation.");
        }
      } finally {
        spy.mockRestore();
      }
    }).pipe(Effect.scoped, Effect.provide(db)),
);
