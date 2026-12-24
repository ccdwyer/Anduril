// oxlint-disable effecttsgo/node-builtin-import -- Isolated Git fixtures with no network or host configuration.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import { afterEach, assert, it, beforeEach } from "@effect/vitest";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { StepFailed, type TrustedActionHandler } from "../interpreter/ControlFlowExecutor.ts";
import * as JobStore from "./JobStore.ts";
import type { JobSpec } from "./Protocol.ts";
import * as Snapshot from "./Snapshot.ts";
import * as SnapshotObjects from "./SnapshotObjects.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import { reviewMigration } from "./ReviewMigration.ts";
import { distributedMigration } from "./Migration.ts";
import { checkNotRunMigration, distributedReasonMigration } from "./ReasonMigration.ts";
import { checkSetup, makeRemoteCheckHandler } from "./RemoteCheck.ts";
import * as CheckRoutes from "../fleet/checks/CheckRoutes.ts";
import { runAuthoringMigrations } from "../authoring/registry/AuthoringMigrations.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import { registeredCheckRefusal } from "../fleet/checks/TrustedChecks.ts";
import { recordBuildsCancellations } from "../execution/BuildsSwitch.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";

// These tests are about other gates; builds are on for every project here.
beforeEach(() => void vi.stubEnv("T3CODE_FACTORY_EXECUTION_ENABLED", "1"));
afterEach(() => void vi.unstubAllEnvs());

const script = "#!/bin/sh\nexit 0\n";
const action = {
  actionId: "test",
  version: 1,
  contentSha256: NodeCrypto.createHash("sha256").update(script).digest("hex"),
};
const pin = { ...action, projectId: "project", capability: "lint" };
const offer = {
  workerId: "runner",
  slots: 1,
  actions: [{ ...action, projectId: "project", capabilities: ["lint"] }],
};
const config = (value?: string, repo?: string) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown({
      T3CODE_FACTORY_EXECUTION_ENABLED: "1",
      ...(value === undefined ? {} : { T3CODE_FACTORY_REMOTE_CHECKS: value }),
      ...(repo === undefined
        ? {}
        : { T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ project: repo }) }),
    }),
  );
const context = (extensions = {}, maxDurationMs = 30_000) =>
  ({
    runId: "run",
    node: {
      nodeId: "step",
      kind: "trusted_action",
      trustedAction: action,
      extensions,
      budget: { maxDurationMs },
    },
    definition: { projectId: "project" },
    descriptor: { ...action, scriptRelPath: "check" },
    input: "private",
    outputs: { private: "unrelated" },
  }) as unknown as Parameters<TrustedActionHandler>[0];
const database = NodeSqliteClient.layer({ filename: ":memory:" });
const local: TrustedActionHandler = () => Effect.succeed({ output: "local" });
const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const fixture = Effect.gen(function* () {
  yield* distributedMigration;
  yield* reviewMigration;
  yield* distributedEventsMigration;
  yield* distributedReasonMigration;
  yield* checkNotRunMigration;
  yield* runAuthoringMigrations();
  const sql = yield* SqlClient.SqlClient;
  const workspacePath = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "remote-check-"))),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const root = yield* Effect.promise(() => NodeFSP.realpath(workspacePath));
  yield* sql`
    INSERT INTO factory_trusted_actions (
      action_id, content_sha256, version, script_rel_path, display_label, description,
      registered_at_ms, workspace_dir
    ) VALUES (${action.actionId}, ${action.contentSha256}, 1, 'check', 'Check', '', 1, ${root})`;
  const git = (...args: string[]) =>
    exec("git", args, {
      cwd: workspacePath,
      env: { PATH: process.env.PATH, HOME: workspacePath, GIT_CONFIG_NOSYSTEM: "1" },
    });
  const commit = async () => {
    await git("add", "-A");
    await git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "test",
    );
    return (await git("rev-parse", "HEAD")).stdout.trim();
  };
  const { baseSha, revision } = yield* Effect.promise(async () => {
    await git("init", "-q");
    await NodeFSP.writeFile(NodePath.join(workspacePath, "check"), script);
    const baseSha = await commit();
    await NodeFSP.writeFile(NodePath.join(workspacePath, "marker"), "committed");
    return { baseSha, revision: await commit() };
  });
  const handler = makeRemoteCheckHandler({
    sql,
    stateSql: sql,
    local,
    resolveWorkspace: () => Effect.succeed({ workspacePath, baseSha, requestId: "request" }),
  });
  const remote = (value: string) => config(value, workspacePath);
  return {
    handler,
    workspacePath,
    revision,
    commit,
    remote,
    configured: remote(JSON.stringify([pin])),
  };
});

it.live(
  "replays a detached remote check without redispatch, even after configuration changes",
  () =>
    Effect.gen(function* () {
      const { configured, handler, revision, workspacePath, commit } = yield* fixture;
      const run = handler(context()).pipe(configured);
      const queued = yield* Deferred.make<void>();
      const enqueue = JobStore.enqueue;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi
            .spyOn(JobStore, "enqueue")
            .mockImplementation((job) =>
              enqueue(job).pipe(Effect.tap(() => Deferred.succeed(queued, undefined))),
            ),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const waiter = yield* run.pipe(Effect.forkChild);
      yield* Deferred.await(queued);
      const claim = yield* JobStore.claim(offer);
      assert.isNotNull(claim);
      if (!claim) return;
      assert.deepEqual(claim.job, {
        ...pin,
        jobId: claim.job.jobId,
        requestId: "request",
        stepId: "step",
        runId: "run",
        revision,
        timeoutMs: 30_000,
      });
      yield* Fiber.interrupt(waiter);
      yield* JobStore.finish(offer.workerId, claim.job.jobId, claim.leaseToken, {
        exitCode: 0,
        ok: true,
        outputSha256: "f".repeat(64),
      });
      const replay = yield* run;
      assert.deepInclude(replay.output, {
        jobId: claim.job.jobId,
        revision,
        workerId: "runner",
        outputSha256: "f".repeat(64),
      });
      yield* Effect.flip(
        handler({ ...context(), requestId: FactoryRequestId.make("sibling") }).pipe(configured),
      );
      yield* Effect.flip(handler(context()).pipe(config()));
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(workspacePath, "marker"), "changed");
        await commit();
      });
      yield* Effect.flip(run);
      assert.lengthOf(yield* JobStore.list("project"), 1);
      assert.isNull(yield* JobStore.claim(offer));
    }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live(
  "rejects dirty or mismatched scripts, arguments and invalid routing without local fallback",
  () =>
    Effect.gen(function* () {
      const { configured, handler, workspacePath, commit, remote } = yield* fixture;
      assert.equal((yield* handler(context()).pipe(config())).output, "local");
      const refusal = <A, E extends { readonly message: string }, R>(run: Effect.Effect<A, E, R>) =>
        Effect.flip(run).pipe(Effect.map((error) => error.message));
      const invalid = "Invalid ANDURIL_FACTORY_REMOTE_CHECKS configuration.";
      const mismatch =
        "Remote check requires the exact approved action, no arguments and the repository root.";
      for (const [raw, message] of [
        ["", invalid],
        ["invalid", invalid],
        [JSON.stringify([pin, pin]), invalid],
        [JSON.stringify([{ ...pin, version: 2 }]), mismatch],
        [JSON.stringify([{ ...pin, contentSha256: "1".repeat(64) }]), mismatch],
      ] as const) {
        assert.strictEqual(yield* refusal(handler(context()).pipe(remote(raw))), message, raw);
      }
      const nested = Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY_EXECUTION_ENABLED: "1",
          T3CODE_FACTORY_REMOTE_CHECKS: { pin },
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ project: workspacePath }),
        }),
      );
      assert.strictEqual(yield* refusal(handler(context()).pipe(nested)), invalid);
      // The descriptor agrees with the route here, so only the step's own action can differ.
      for (const changed of [{ version: 2 }, { contentSha256: "1".repeat(64) }]) {
        const base = context();
        const routed = { ...base, descriptor: { ...base.descriptor, ...changed } };
        const raw = JSON.stringify([{ ...pin, ...changed }]);
        assert.strictEqual(yield* refusal(handler(routed).pipe(remote(raw))), mismatch);
      }
      for (const ext of [{ args: ["--fix"] }, { args: 1 }, { cwdRelPath: "other" }])
        assert.strictEqual(yield* refusal(handler(context(ext)).pipe(configured)), mismatch);
      const unclean = "Remote check requires a clean commit with the approved script.";
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(workspacePath, "untracked"), "untracked"),
      );
      assert.strictEqual(yield* refusal(handler(context()).pipe(configured)), unclean);
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(workspacePath, "check"), "different");
        await commit();
      });
      assert.strictEqual(yield* refusal(handler(context()).pipe(configured)), unclean);
      assert.isEmpty(yield* JobStore.list("project"));
    }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live.each(["stopped", "reassigned", "moved", "rebased"] as const)(
  "does not queue a check when the workspace is %s during revision inspection",
  (change) =>
    Effect.gen(function* () {
      const { configured, workspacePath, revision } = yield* fixture;
      const sql = yield* SqlClient.SqlClient;
      const original = { workspacePath, baseSha: revision, requestId: "request" };
      let inspected = false;
      const handler = makeRemoteCheckHandler({
        sql,
        stateSql: sql,
        local,
        resolveWorkspace: () =>
          Effect.sync(() => {
            if (!inspected) {
              inspected = true;
              return original;
            }
            switch (change) {
              case "stopped":
                return null;
              case "reassigned":
                return { ...original, requestId: "other" };
              case "moved":
                return { ...original, workspacePath: workspacePath + "-other" };
              case "rebased":
                return { ...original, baseSha: "b".repeat(40) };
            }
          }),
      });
      const refusal = yield* Effect.flip(handler(context()).pipe(configured));
      assert.notInstanceOf(refusal, StepFailed);
      assert.isEmpty(yield* JobStore.list("project"));
    }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live("refuses a check registered from a checkout the project no longer points at", () =>
  Effect.gen(function* () {
    const { handler, workspacePath } = yield* fixture;
    const sql = yield* SqlClient.SqlClient;
    const previous = yield* Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "remote-check-old-"))),
      (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
    );
    const register = (root: string) => sql`
      INSERT OR REPLACE INTO factory_trusted_actions (
        action_id, content_sha256, version, script_rel_path, display_label, description,
        registered_at_ms, workspace_dir
      ) VALUES (${action.actionId}, ${action.contentSha256}, 1, 'check', 'Check', '', 1, ${root})`;
    const repointed = Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        T3CODE_FACTORY_EXECUTION_ENABLED: "1",
        T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify([pin]),
        T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ project: workspacePath }),
      }),
    );
    yield* register(yield* Effect.promise(() => NodeFSP.realpath(previous)));
    const refused = yield* Effect.flip(handler(context()).pipe(repointed));
    assert.include(refused.message, "register it again");
    assert.isEmpty(yield* JobStore.list("project"));

    yield* register(yield* Effect.promise(() => NodeFSP.realpath(workspacePath)));
    const current = registeredCheckRefusal(sql, "project", action.actionId, action.contentSha256);
    assert.isNull(yield* current.pipe(repointed));
  }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live("reads the registry from the state database when the queue is another database", () =>
  Effect.gen(function* () {
    const { configured, workspacePath, revision } = yield* fixture;
    const stateSql = yield* SqlClient.SqlClient;
    const queueSql = Context.get(
      yield* Layer.build(NodeSqliteClient.layer({ filename: ":memory:" })),
      SqlClient.SqlClient,
    );
    const inQueue = Effect.provideService(SqlClient.SqlClient, queueSql);
    yield* Effect.all([distributedMigration, reviewMigration, distributedEventsMigration]).pipe(
      inQueue,
    );
    const handler = makeRemoteCheckHandler({
      sql: queueSql,
      stateSql,
      local,
      resolveWorkspace: () =>
        Effect.succeed({ workspacePath, baseSha: revision, requestId: "request" }),
    });
    const queued = yield* Deferred.make<void>();
    const enqueue = JobStore.enqueue;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi
          .spyOn(JobStore, "enqueue")
          .mockImplementation((job) =>
            enqueue(job).pipe(Effect.tap(() => Deferred.succeed(queued, undefined))),
          ),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    const waiter = yield* handler(context()).pipe(configured, Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(queued), Fiber.join(waiter));
    yield* Fiber.interrupt(waiter);
    assert.lengthOf(yield* JobStore.list("project").pipe(inQueue), 1);
    assert.isEmpty(yield* JobStore.list("project"));
  }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live("queues no check while the server setting switches builds off, and says so", () =>
  Effect.gen(function* () {
    const { handler, workspacePath } = yield* fixture;
    const refused = yield* Effect.flip(
      handler(context()).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            T3CODE_FACTORY_EXECUTION_ENABLED: "0",
            T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify([pin]),
            T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ project: workspacePath }),
          }),
        ),
      ),
    );
    assert.instanceOf(refused, StepFailed);
    assert.strictEqual(refused.reason, "builds_disabled");
    assert.include(refused.message, "for every project by the server setting");
    assert.isEmpty(yield* JobStore.list("project"));
  }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live("refuses to queue a check removed after the run verified it", () =>
  Effect.gen(function* () {
    const { configured, handler } = yield* fixture;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM factory_trusted_actions`;
    const refused = yield* Effect.flip(handler(context()).pipe(configured));
    assert.include(refused.message, "no longer registered");
    assert.isEmpty(yield* JobStore.list("project"));
  }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live("refuses a check registered before registrations recorded their checkout", () =>
  Effect.gen(function* () {
    const { configured, handler } = yield* fixture;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE factory_trusted_actions SET workspace_dir = NULL`;
    const refused = yield* Effect.flip(handler(context({}, 1000)).pipe(configured));
    assert.include(refused.message, "register it again");
    assert.isEmpty(yield* JobStore.list("project"));
  }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live("rechecks the lease after staging a remote check snapshot", () =>
  Effect.gen(function* () {
    const { remote, workspacePath, revision } = yield* fixture;
    const sql = yield* SqlClient.SqlClient;
    let leased = true;
    const handler = makeRemoteCheckHandler({
      sql,
      stateSql: sql,
      local,
      resolveWorkspace: () =>
        Effect.succeed(leased ? { workspacePath, baseSha: revision, requestId: "request" } : null),
    });
    const pack = vi
      .spyOn(Snapshot, "packRevision")
      .mockReturnValueOnce(Effect.succeed(new Uint8Array([1])));
    const upload = vi.spyOn(SnapshotObjects, "uploadSnapshot").mockImplementationOnce(() =>
      Effect.sync(() => {
        leased = false;
        return null;
      }),
    );
    try {
      const synced = remote(JSON.stringify([{ ...pin, syncFromCoordinator: true }]));
      yield* Effect.flip(handler(context({}, 1000)).pipe(synced));
      assert.strictEqual(upload.mock.calls.length, 1);
      assert.isEmpty(yield* JobStore.list("project"));
    } finally {
      upload.mockRestore();
      pack.mockRestore();
    }
  }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live("reads back a finished check after Git packs the same revision into different bytes", () =>
  Effect.gen(function* () {
    const { handler, remote } = yield* fixture;
    const synced = remote(JSON.stringify([{ ...pin, syncFromCoordinator: true }]));
    let packs = 0;
    const pack = vi
      .spyOn(Snapshot, "packRevision")
      .mockImplementation(() => Effect.sync(() => new Uint8Array([++packs])));
    const queued = yield* Deferred.make<void>();
    const enqueue = JobStore.enqueue;
    const spy = vi
      .spyOn(JobStore, "enqueue")
      .mockImplementation((job, snapshot) =>
        enqueue(job, snapshot).pipe(Effect.tap(() => Deferred.succeed(queued, undefined))),
      );
    try {
      const waiter = yield* handler(context()).pipe(synced, Effect.forkChild);
      yield* Deferred.await(queued);
      yield* Fiber.interrupt(waiter);
      const claim = yield* JobStore.claim(offer);
      if (!claim) return assert.fail("no claim");
      yield* JobStore.finish(offer.workerId, claim.job.jobId, claim.leaseToken, {
        exitCode: 0,
        ok: true,
        outputSha256: "f".repeat(64),
      });
      // A restart after a Git upgrade: the stored job is read back, not packed or queued again.
      const replay = yield* handler(context()).pipe(synced);
      assert.deepInclude(replay.output, { jobId: claim.job.jobId, outputSha256: "f".repeat(64) });
      assert.strictEqual(packs, 1);
      // A replay that asks for a different job is still refused.
      const changed = yield* Effect.flip(handler(context({}, 20_000)).pipe(synced));
      assert.strictEqual(
        changed.message,
        "Remote check could not access or reconcile its durable job.",
      );
      const unsynced = yield* Effect.flip(handler(context()).pipe(remote(JSON.stringify([pin]))));
      assert.strictEqual(
        unsynced.message,
        "Remote check could not access or reconcile its durable job.",
      );
      assert.lengthOf(yield* JobStore.list("project"), 1);
    } finally {
      spy.mockRestore();
      pack.mockRestore();
    }
  }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live(
  "says a check refused for its snapshot did not run and what the server owner does next",
  () =>
    Effect.gen(function* () {
      const { configured, handler } = yield* fixture;
      const queued = yield* Deferred.make<void>();
      const enqueue = JobStore.enqueue;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi
            .spyOn(JobStore, "enqueue")
            .mockImplementation((job) =>
              enqueue(job).pipe(Effect.tap(() => Deferred.succeed(queued, undefined))),
            ),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const waiter = yield* handler(context()).pipe(configured, Effect.flip, Effect.forkChild);
      yield* Deferred.await(queued);
      const claim = yield* JobStore.claim(offer);
      assert.isNotNull(claim);
      if (!claim) return;
      yield* JobStore.abandon(
        offer.workerId,
        claim.job.jobId,
        claim.leaseToken,
        "snapshot_missing",
      );
      const refusal = yield* Fiber.join(waiter);
      // A retry rereads the same finished job, so the run fails instead of retrying.
      assert.instanceOf(refusal, StepFailed);
      assert.strictEqual(
        refusal.message,
        `Remote check ${claim.job.jobId} did not run: the coordinator staged no snapshot for this job because its route does not send one, while the worker’s action expects one. The server owner can turn on Send this server’s snapshot of each revision for this check in Connections → Workers, or remove syncFrom from the worker’s manifest. Retrying this step will not help. Start a new run after that.`,
      );
    }).pipe(Effect.scoped, Effect.provide(database)),
);

it.effect("does not cancel a live check when the coordinator clock is ahead of the queue", () =>
  Effect.gen(function* () {
    const { configured, handler } = yield* fixture;
    const clock = yield* Clock.Clock;
    const enqueue = JobStore.enqueue;
    const spy = vi
      .spyOn(JobStore, "enqueue")
      .mockImplementationOnce((job) =>
        enqueue(job).pipe(
          Effect.map((view) => ({ ...view, createdAtMs: view.createdAtMs - 60_000 })),
        ),
      );
    try {
      const waiter = yield* handler(context()).pipe(
        configured,
        Effect.provideService(Clock.Clock, { ...clock, sleep: () => Effect.interrupt }),
        Effect.forkChild,
      );
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(waiter)));
      assert.strictEqual((yield* JobStore.list("project"))[0]?.state, "queued");
    } finally {
      spy.mockRestore();
    }
  }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live.each([
  {
    recorded: true,
    name: "a check cancelled because builds went off fails for good, even once they are back on",
  },
  {
    recorded: false,
    name: "a cancelled check sees the off switch before the worker records its reason",
  },
])("$name", ({ recorded }) =>
  Effect.gen(function* () {
    const { handler, workspacePath } = yield* fixture;
    yield* runFactoryExecutionMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO factory_builds_switches (scope, enabled, updated_by, updated_at_ms)
      VALUES ('server', 1, 'admin', 1), ('project:project', 1, 'owner', 1)`;
    const enqueue = JobStore.enqueue;
    // Right after the job is queued, the owner switches builds off and on again, as setBuilds does,
    // before the waiter looks at the job.
    const flipOffAndOn = Effect.gen(function* () {
      yield* sql`UPDATE factory_builds_switches SET enabled = 0 WHERE scope <> 'server'`;
      const cancelled = yield* JobStore.cancelQueuedForProject("project");
      if (!recorded) return;
      yield* recordBuildsCancellations(sql, cancelled, "project_off", 2);
      yield* sql`UPDATE factory_builds_switches SET enabled = 1`;
    }).pipe(Effect.orDie);
    const enqueueThenFlip = <E>(
      job: JobSpec,
      snapshot?: Uint8Array,
      verifyAfterStaging?: Effect.Effect<void, E>,
    ) => enqueue(job, snapshot, verifyAfterStaging).pipe(Effect.tap(() => flipOffAndOn));
    const spy = vi.spyOn(JobStore, "enqueue").mockImplementationOnce(enqueueThenFlip);
    try {
      const failure = yield* Effect.flip(
        handler(context()).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify([pin]),
              T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ project: workspacePath }),
            }),
          ),
        ),
      );
      assert.instanceOf(failure, StepFailed);
      assert.strictEqual(failure.reason, "builds_disabled");
      assert.include(failure.message, "switched off for this project");
    } finally {
      spy.mockRestore();
    }
  }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live("cancels an unclaimed job at its original deadline and refuses replay", () =>
  Effect.gen(function* () {
    const { configured, handler } = yield* fixture;
    const run = handler(context({}, 1000)).pipe(configured);
    assert.instanceOf(yield* Effect.flip(run), StepFailed);
    assert.instanceOf(yield* Effect.flip(run), StepFailed);
    const jobs = yield* JobStore.list("project");
    assert.lengthOf(jobs, 1);
    assert.equal(jobs[0]?.state, "cancelled");
    assert.isNull(yield* JobStore.claim(offer));
  }).pipe(Effect.scoped, Effect.provide(database)),
);

const addWorker = (status: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO factory_fleet_workers (
      worker_id, host_name, os, labels_json, allowed_project_ids_json, capabilities_json,
      interactive_slots_total, headless_slots_total, status, isolation_mode, enrolled_at_ms
    ) VALUES ('runner', 'mac-1.local', 'macos', '{"dispatch":"distributed"}', '["project"]',
      '["lint"]', 0, 1, ${status}, 'one_worker_per_project', 1)
    ON CONFLICT (worker_id) DO UPDATE SET status = excluded.status`;
  });

it.live("says why nobody picked up a check and what the owner can do", () =>
  Effect.gen(function* () {
    const { configured, handler } = yield* fixture;
    yield* runFleetMigrations();
    const sql = yield* SqlClient.SqlClient;
    // Ready workers for another project or another capability are not candidates.
    yield* sql`INSERT INTO factory_fleet_workers (
      worker_id, host_name, os, labels_json, allowed_project_ids_json, capabilities_json,
      interactive_slots_total, headless_slots_total, status, isolation_mode, enrolled_at_ms
    ) VALUES
      ('other-project', 'a.local', 'linux', '{"dispatch":"distributed"}', '["other"]', '["lint"]',
        0, 1, 'active', 'one_worker_per_project', 1),
      ('other-check', 'b.local', 'linux', '{"dispatch":"distributed"}', '["project"]', '["build"]',
        0, 1, 'active', 'one_worker_per_project', 1)`;
    const failure = (runId: string) =>
      handler({ ...context({}, 1000), runId: FactoryRunId.make(runId) }).pipe(
        configured,
        Effect.flip,
        Effect.map((error) => error.message.replace(/ [0-9a-f]{64} /, " <job> ")),
      );
    assert.strictEqual(
      yield* failure("none"),
      "Remote check <job> was not picked up in time: no worker for this project offers the “lint” capability. Add one in Connections → Workers, then start a new run.",
    );
    yield* addWorker("draining");
    assert.strictEqual(
      yield* failure("draining"),
      "Remote check <job> was not picked up in time: mac-1.local is paused. Resume a worker or add one in Connections → Workers, then start a new run.",
    );
    yield* addWorker("active");
    assert.strictEqual(
      yield* failure("ignored"),
      "Remote check <job> was not picked up in time: mac-1.local did not take it. Check that the worker is running and that its approved checks include this one, then start a new run.",
    );
  }).pipe(Effect.scoped, Effect.provide(database)),
);

const advice =
  " The code was not judged. Fix this, or pause that worker in Connections → Workers so another one takes the check. Then start a new run.";
const older =
  " A worker set up before this version also reports a check it could not start this way.";
it.live.each([
  [
    { reason: "check_tool_missing", program: "bwrap" },
    "Check “test” did not run on mac-1.local: it stopped because “bwrap” was not found or could not be run. It may be missing on that computer, or this change may have removed it from the project." +
      advice,
  ],
  [
    { reason: "check_not_started", program: undefined },
    "Check “test” did not run on mac-1.local: that computer could not start it. The program its first line names may be missing there, or the check’s file is for another kind of computer." +
      advice,
  ],
  [
    { reason: "worker_problem", program: undefined },
    "Check “test” did not run on mac-1.local: that computer could not prepare the check. Check its free disk space and permissions. It may also have taken too long." +
      advice,
  ],
  [{ exitCode: 1 }, "Check “test” failed on mac-1.local with exit code 1."],
  [
    { exitCode: 127 },
    "Check “test” failed on mac-1.local with exit code 127. That usually means a program is missing." +
      older,
  ],
  [
    { exitCode: null },
    "Check “test” failed on mac-1.local. It gave no exit code. It may have been stopped because it ran too long or printed too much, or it may have crashed." +
      older,
  ],
] as const)("stops the run and says whether the check ran for %o", ([result, message]) =>
  Effect.gen(function* () {
    const { configured, handler } = yield* fixture;
    yield* runFleetMigrations();
    yield* addWorker("active");
    const queued = yield* Deferred.make<void>();
    const enqueue = JobStore.enqueue;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi
          .spyOn(JobStore, "enqueue")
          .mockImplementation((job) =>
            enqueue(job).pipe(Effect.tap(() => Deferred.succeed(queued, undefined))),
          ),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    const waiter = yield* handler(context()).pipe(configured, Effect.flip, Effect.forkChild);
    yield* Deferred.await(queued);
    const claim = yield* JobStore.claim(offer);
    if (!claim) return assert.fail("no claim");
    const lease = [offer.workerId, claim.job.jobId, claim.leaseToken] as const;
    yield* "reason" in result
      ? JobStore.reportNotRun(...lease, result.reason, result.program)
      : JobStore.finish(...lease, { ok: false, ...result, outputSha256: "f".repeat(64) });
    const failure = yield* Fiber.join(waiter);
    assert.instanceOf(failure, StepFailed);
    assert.strictEqual(failure.message, message);
    // Replaying the step reads the same ended job: nothing runs again and nothing passes.
    const again = yield* handler(context()).pipe(configured, Effect.flip);
    assert.strictEqual(again.message, message);
    assert.lengthOf(yield* JobStore.list("project"), 1);
  }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live.each(["removed", "silent"] as const)(
  "says a check has no result when its worker was %s while it ran",
  (how) =>
    Effect.gen(function* () {
      const { configured, handler } = yield* fixture;
      yield* runFleetMigrations();
      yield* addWorker("active");
      const queued = yield* Deferred.make<void>();
      const enqueue = JobStore.enqueue;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi
            .spyOn(JobStore, "enqueue")
            .mockImplementation((job) =>
              enqueue(job).pipe(Effect.tap(() => Deferred.succeed(queued, undefined))),
            ),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const waiter = yield* handler(context()).pipe(configured, Effect.flip, Effect.forkChild);
      yield* Deferred.await(queued);
      const claim = yield* JobStore.claim(offer);
      if (!claim) return assert.fail("no claim");
      const sql = yield* SqlClient.SqlClient;
      if (how === "removed") {
        yield* addWorker("revoked");
        yield* JobStore.endForRemovedWorker("runner");
      } else yield* sql`UPDATE factory_distributed_jobs SET lease_until_ms = 1`;
      const failure = yield* Fiber.join(waiter);
      assert.instanceOf(failure, StepFailed);
      assert.strictEqual(
        failure.message,
        how === "removed"
          ? `Remote check ${claim.job.jobId} has no result: mac-1.local was removed while it ran this check. Result unknown. Work may already have run. Ask the server owner to check what happened before starting again.`
          : `Remote check ${claim.job.jobId} has no result: mac-1.local stopped responding while it ran this check. Result unknown. Work may already have run. Ask the server owner to check what happened before starting again.`,
      );
    }).pipe(Effect.scoped, Effect.provide(database)),
);

it.live(
  "routes a check from a stored route without the env setting, and the env route wins for the same check",
  () =>
    Effect.gen(function* () {
      const { handler, workspacePath, remote } = yield* fixture;
      yield* runFleetMigrations();
      const sql = yield* SqlClient.SqlClient;
      const stored = config(undefined, workspacePath);
      const queued = yield* Queue.unbounded<void>();
      const enqueue = JobStore.enqueue;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi
            .spyOn(JobStore, "enqueue")
            .mockImplementation((job, snapshot) =>
              enqueue(job, snapshot).pipe(Effect.tap(() => Queue.offer(queued, undefined))),
            ),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const dispatched = (runId: string, provide: typeof stored) =>
        Effect.gen(function* () {
          const waiter = yield* handler({ ...context(), runId: FactoryRunId.make(runId) }).pipe(
            provide,
            Effect.forkChild,
          );
          yield* Queue.take(queued);
          yield* Fiber.interrupt(waiter);
          const claim = yield* JobStore.claim({
            ...offer,
            workerId: `runner-${runId}`,
            actions: [{ ...offer.actions[0]!, capabilities: ["lint", "stored"] }],
          });
          return claim?.job.capability;
        });
      // Only another project has a route, so this one still runs on This server.
      yield* CheckRoutes.putRoute({ ...pin, projectId: "elsewhere", syncFromCoordinator: false });
      assert.equal((yield* handler(context()).pipe(stored)).output, "local");
      assert.deepStrictEqual(yield* checkSetup("project").pipe(stored), { reason: "no_routes" });

      // No restart and no env setting: the stored route sends the check to a worker.
      yield* CheckRoutes.putRoute({ ...pin, syncFromCoordinator: false });
      assert.deepStrictEqual(yield* checkSetup("project").pipe(stored), { capabilities: ["lint"] });
      assert.strictEqual(yield* dispatched("stored-run", stored), "lint");

      // An operator's env route still overrides the stored one for the same check.
      yield* CheckRoutes.putRoute({ ...pin, capability: "stored", syncFromCoordinator: false });
      assert.strictEqual(yield* dispatched("env-run", remote(JSON.stringify([pin]))), "lint");
      assert.strictEqual(yield* dispatched("stored-again", stored), "stored");

      // Unreadable stored routes refuse the step rather than running it here.
      yield* sql`DROP TABLE factory_remote_check_routes`;
      yield* sql`CREATE TABLE factory_remote_check_routes (project_id TEXT)`;
      const refused = yield* Effect.flip(
        handler({ ...context(), runId: FactoryRunId.make("broken") }).pipe(stored),
      );
      assert.strictEqual(refused.message, "Invalid ANDURIL_FACTORY_REMOTE_CHECKS configuration.");
    }).pipe(Effect.scoped, Effect.provide(database)),
);
