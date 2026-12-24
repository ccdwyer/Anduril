// oxlint-disable effecttsgo/node-builtin-import -- Disposable folder with a FIFO and a link in place of worker files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, it, vi, beforeEach } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as TestClock from "effect/testing/TestClock";
import { builderOptions, chooseBuilder, waitingBuilders, savedBuilder } from "./BuilderChoice.ts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { runAuthoringMigrations } from "../authoring/registry/AuthoringMigrations.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import * as LeaseStore from "../fleet/leases/LeaseStore.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import { runSchedulerMigrations } from "../fleet/scheduler/SchedulerMigrations.ts";
import * as JobStore from "./JobStore.ts";
import { reviewMigration } from "./ReviewMigration.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import { distributedMigration } from "./Migration.ts";
import { checkNotRunMigration, distributedReasonMigration } from "./ReasonMigration.ts";
import { Claim } from "./Protocol.ts";
import { handleWorkerJob } from "./WorkerHttp.ts";
import { handleWorkerInstallFile, isWorkerInstallFile } from "./WorkerInstall.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";

// These tests are about other gates; builds are on for every project here.
beforeEach(() => {
  vi.stubEnv("T3CODE_FACTORY", "1");
  vi.stubEnv("T3CODE_FACTORY_EXECUTION_ENABLED", "1");
});
afterEach(() => void vi.unstubAllEnvs());

const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
const services = Layer.mergeAll(
  sqlite,
  WorkerRegistry.layerWith({
    signingSecret: "test-worker-signing-secret-c1-b1",
    keyId: "test-key-1",
    now: () => 1700000000000,
  }).pipe(Layer.provide(sqlite)),
);

const projectId = ProjectId.make("alpha");
const workerId = WorkerId.make("linux-runner");
const labels = { dispatch: "distributed" };
const pin = { projectId, actionId: "build", version: 1, contentSha256: "a".repeat(64) };
const job = {
  ...pin,
  jobId: "job",
  requestId: "request",
  runId: "run",
  stepId: "step",
  revision: "b".repeat(40),
  capability: "node.build",
  timeoutMs: 60000,
};
const receipt = { ok: true, exitCode: 0, outputSha256: "c".repeat(64) };
const pull = { actions: [pin] };
const enrollment = {
  workerId,
  hostName: "linux",
  os: "linux",
  labels,
  allowedProjectIds: [projectId],
  capabilities: ["os.linux", "node.build"],
  interactiveSlotsTotal: 0,
  headlessSlotsTotal: 1,
} as const;

const init = Effect.gen(function* () {
  yield* runFleetMigrations();
  yield* runSchedulerMigrations();
  yield* distributedMigration;
  yield* reviewMigration;
  yield* distributedEventsMigration;
  yield* distributedReasonMigration;
  yield* checkNotRunMigration;
  yield* JobStore.enqueue(job);
  const registry = yield* WorkerRegistryPort;
  const { enrollmentToken } = yield* registry.enroll(enrollment);
  return { registry, token: enrollmentToken };
});
const call = (
  token: string,
  operation: "pull" | "renew" | "finish" | "setup" | "manifest" | "snapshot" | "abandon",
  body: unknown,
  id = workerId,
  headers: Record<string, string> = {},
) =>
  handleWorkerJob(
    HttpServerRequest.fromWeb(
      new Request("http://localhost/jobs/" + operation, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + token,
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    ),
    id,
    operation,
  );
const decodeClaim = Schema.decodeUnknownEffect(Claim);
const decodeCredential = Schema.decodeUnknownEffect(
  Schema.Struct({ token: Schema.String, hostName: Schema.String }),
);
const acquire = (token: string) =>
  Effect.gen(function* () {
    const response = yield* call(token, "pull", pull);
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers["cache-control"], "no-store");
    const result = yield* Effect.promise(() => HttpServerResponse.toWeb(response).json());
    const claim = yield* decodeClaim(result);
    assert.deepStrictEqual(claim.job, job);
    assert.strictEqual(claim.leaseDurationMs, 30_000);
    return { jobId: job.jobId, leaseToken: claim.leaseToken };
  });

it.effect(
  "suggests only routed, registered checks without checking the worker in before approval",
  () =>
    Effect.gen(function* () {
      const { registry, token } = yield* init;
      yield* runAuthoringMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_trusted_actions
      (action_id, content_sha256, version, script_rel_path, display_label, registered_at_ms)
      VALUES ('build', ${pin.contentSha256}, 1, 'checks/build', 'Build', 1)`;
      const request = (routes: unknown, project = "alpha") =>
        call(token, "manifest", { projectId: project }).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              T3CODE_FACTORY: "1",
              T3CODE_FACTORY_EXECUTION_ENABLED: "1",
              T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify(routes),
            }),
          ),
        );
      const route = { ...pin, capability: "node.build" };
      const reply = yield* request([
        route,
        { ...route, projectId: "other" },
        { ...route, actionId: "unregistered" },
      ]);
      assert.strictEqual(reply.status, 200);
      assert.deepStrictEqual(yield* Effect.promise(() => HttpServerResponse.toWeb(reply).json()), {
        checks: [{ ...pin, scriptRelPath: "checks/build", syncFromCoordinator: false }],
      });
      // A worker compares this with its own manifest at startup, before it pulls a job.
      const synced = yield* request([{ ...route, syncFromCoordinator: true }]);
      assert.deepStrictEqual(yield* Effect.promise(() => HttpServerResponse.toWeb(synced).json()), {
        checks: [{ ...pin, scriptRelPath: "checks/build", syncFromCoordinator: true }],
      });
      assert.strictEqual((yield* request([route], "other")).status, 403);
      for (const change of [
        { version: 2 },
        { contentSha256: "b".repeat(64) },
        { capability: "xcode.build" },
      ]) {
        const unavailable = yield* request([{ ...route, ...change }]);
        assert.strictEqual(unavailable.status, 200);
        assert.deepStrictEqual(
          yield* Effect.promise(() => HttpServerResponse.toWeb(unavailable).json()),
          { checks: [], reason: "capability" in change ? "missing_capability" : "not_registered" },
        );
      }
      assert.strictEqual((yield* registry.listWorkers({}))[0]?.lastCheckInAtMs, null);
    }).pipe(Effect.provide(services)),
);

it.effect("provisions an interactive worker privately without switching its dispatch mode", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    const registry = yield* WorkerRegistryPort;
    const { enrollmentToken: code } = yield* registry.enroll({
      ...enrollment,
      oneTimeSetup: true,
      labels: {},
      interactiveSlotsTotal: 1,
      headlessSlotsTotal: 0,
    });
    const reply = yield* call(code, "setup", { projectId });
    assert.strictEqual(reply.status, 200);
    const { token, hostName } = yield* decodeCredential(
      yield* Effect.promise(() => HttpServerResponse.toWeb(reply).json()),
    );
    assert.strictEqual(hostName, enrollment.hostName);
    assert.strictEqual(
      (yield* registry.checkIn({ workerId, bearerToken: token })).worker.interactiveSlotsTotal,
      1,
    );
    assert.strictEqual((yield* call(token, "pull", pull)).status, 403);
  }).pipe(Effect.provide(services)),
);

it.effect("exchanges a project setup code exactly once before worker polling", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    yield* runSchedulerMigrations();
    yield* distributedMigration;
    yield* reviewMigration;
    const registry = yield* WorkerRegistryPort;
    const { enrollmentToken: code } = yield* registry.enroll({ ...enrollment, oneTimeSetup: true });
    assert.strictEqual((yield* call(code, "setup", { projectId: "other" })).status, 401);
    const reply = yield* call(code, "setup", { projectId });
    assert.strictEqual(reply.status, 200);
    assert.strictEqual(reply.headers["cache-control"], "no-store");
    const { token } = yield* decodeCredential(
      yield* Effect.promise(() => HttpServerResponse.toWeb(reply).json()),
    );
    assert.strictEqual((yield* call(code, "setup", { projectId })).status, 401);
    assert.strictEqual((yield* call(token, "pull", pull)).status, 204);
  }).pipe(Effect.provide(services)),
);

it.effect("keeps the setup code of a worker that needs a check the server cannot offer yet", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    yield* runAuthoringMigrations();
    const registry = yield* WorkerRegistryPort;
    const sql = yield* SqlClient.SqlClient;
    const { enrollmentToken: code } = yield* registry.enroll({ ...enrollment, oneTimeSetup: true });
    const needsChecks = { "x-factory-worker-setup": "checks" };
    const setup = (token: string, routes: unknown) =>
      call(token, "setup", { projectId }, workerId, needsChecks).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            T3CODE_FACTORY: "1",
            T3CODE_FACTORY_EXECUTION_ENABLED: "1",
            T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify(routes),
          }),
        ),
      );
    const route = { ...pin, capability: "node.build" };
    const refusal = (reply: HttpServerResponse.HttpServerResponse) =>
      Effect.promise(() => HttpServerResponse.toWeb(reply).json());

    const unrouted = yield* setup(code, []);
    assert.strictEqual(unrouted.status, 409);
    assert.deepStrictEqual(yield* refusal(unrouted), {
      error: "worker_not_ready",
      reason: "no_routes",
    });
    const unregistered = yield* setup(code, [route]);
    assert.deepStrictEqual(yield* refusal(unregistered), {
      error: "worker_not_ready",
      reason: "not_registered",
    });
    assert.strictEqual((yield* setup("fws1_" + "x".repeat(43), [])).status, 401);

    yield* sql`INSERT INTO factory_trusted_actions
      (action_id, content_sha256, version, script_rel_path, display_label, registered_at_ms)
      VALUES ('build', ${pin.contentSha256}, 1, 'checks/build', 'Build', 1)`;
    const ready = yield* setup(code, [route]);
    assert.strictEqual(ready.status, 200);
    assert.strictEqual((yield* setup(code, [route])).status, 401);
  }).pipe(Effect.provide(services)),
);

it.effect(
  "only accepts enrollment credentials bound to this worker and rejects self-granted capabilities",
  () =>
    Effect.gen(function* () {
      const { registry, token } = yield* init;
      const scoped = yield* registry.issueShortLivedCredential({ workerId, projectId });
      for (const bad of [scoped.token, "invalid"]) {
        assert.strictEqual((yield* call(bad, "pull", null)).status, 401);
      }
      assert.strictEqual((yield* call(token, "pull", pull, WorkerId.make("other"))).status, 401);
      assert.strictEqual(
        (yield* call(token, "pull", { actions: [{ ...pin, capabilities: ["node.build"] }] }))
          .status,
        400,
      );
      assert.strictEqual(
        (yield* call(token, "pull", { actions: [{ ...pin, projectId: "beta" }] })).status,
        204,
      );
      yield* registry.updateLabels({ workerId, labels, capabilities: ["os.linux"] });
      assert.strictEqual((yield* call(token, "pull", pull)).status, 204);
      assert.strictEqual((yield* JobStore.status(job.jobId))?.state, "queued");
    }).pipe(Effect.provide(services)),
);

it.effect("does not double-book a dedicated queue worker through an exclusive fleet lease", () =>
  Effect.gen(function* () {
    const { token } = yield* init;
    yield* acquire(token);
    const leases = yield* LeasePort;
    const result = yield* leases
      .acquire({
        workerId,
        projectId,
        requestId: FactoryRequestId.make("other"),
        runId: FactoryRunId.make("other-run"),
        stepId: FactoryStepId.make("other-step"),
        attemptId: FactoryAttemptId.make("other-attempt"),
        slotId: SlotId.make("linux-runner:headless:1"),
        poolKind: "headless",
        slotPolicy: "exclusive",
        emitterId: FactoryEmitterId.make("other-emitter"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 30_000,
      })
      .pipe(Effect.result);
    assert.strictEqual(result._tag, "Failure");
    assert.strictEqual((yield* JobStore.status(job.jobId))?.state, "running");
  }).pipe(Effect.provide(LeaseStore.layer.pipe(Layer.provideMerge(services)))),
);

it.effect("keeps a blocked headless pool idle until a health report clears it", () =>
  Effect.gen(function* () {
    const { registry, token } = yield* init;
    const report = (healthNote: string | null) =>
      registry.checkIn({ workerId, bearerToken: token, healthNote });
    yield* report("health:sleep");
    assert.strictEqual((yield* call(token, "pull", pull)).status, 204);
    assert.strictEqual((yield* JobStore.status(job.jobId))?.state, "queued");
    yield* report(null);
    yield* acquire(token);
  }).pipe(Effect.provide(services)),
);

it.effect("requires dedicated headless workers and refuses an occupied legacy slot", () =>
  Effect.gen(function* () {
    yield* init;
    const registry = yield* WorkerRegistryPort;
    const noCapacity = WorkerId.make("interactive-only");
    const invalid = yield* registry
      .enroll({
        ...enrollment,
        workerId: noCapacity,
        headlessSlotsTotal: 0,
        interactiveSlotsTotal: 1,
      })
      .pipe(Effect.flip);
    assert.strictEqual(invalid.reason, "invalid_input");
    for (const [index, change] of (
      [{ labels: {} }, { allowedProjectIds: null }] as const
    ).entries()) {
      const id = WorkerId.make("alternative-" + index);
      const other = yield* registry.enroll({ ...enrollment, ...change, workerId: id });
      assert.strictEqual((yield* call(other.enrollmentToken, "pull", pull, id)).status, 403);
    }
    const sql = yield* SqlClient.SqlClient;
    const old = yield* registry.enroll({ ...enrollment, workerId: noCapacity });
    yield* sql`UPDATE factory_fleet_workers SET headless_slots_total = 0, interactive_slots_total = 1 WHERE worker_id = ${noCapacity}`;
    assert.strictEqual((yield* call(old.enrollmentToken, "pull", pull, noCapacity)).status, 403);
    const legacyId = WorkerId.make("legacy-fallback");
    const legacy = yield* registry.enroll({
      ...enrollment,
      workerId: legacyId,
      allowedProjectIds: [projectId, ProjectId.make("beta")],
    });
    yield* sql`UPDATE factory_fleet_workers SET isolation_mode = 'one_worker_per_project' WHERE worker_id = ${legacyId}`;
    assert.strictEqual((yield* call(legacy.enrollmentToken, "pull", pull, legacyId)).status, 403);
    const id = WorkerId.make("occupied");
    const other = yield* registry.enroll({ ...enrollment, workerId: id });
    yield* sql`INSERT INTO factory_scheduler_slots
      (slot_id, worker_id, pool_kind, occupied_by_request_id, occupied_by_run_id, occupied_by_step_id, occupied_by_project_id, assigned_at_ms)
      VALUES ('slot',${id},'headless','request','run','step','alpha',1)`;
    assert.strictEqual((yield* call(other.enrollmentToken, "pull", pull, id)).status, 403);
  }).pipe(Effect.provide(services)),
);

it.effect("fences renewals and receipts, respects capacity and lets an existing job drain", () =>
  Effect.gen(function* () {
    const { registry, token } = yield* init;
    const lease = yield* acquire(token);
    yield* JobStore.enqueue({ ...job, jobId: "next", stepId: "next" });
    assert.strictEqual((yield* call(token, "pull", pull)).status, 204);
    const id = WorkerId.make("other");
    const other = yield* registry.enroll({ ...enrollment, workerId: id });
    assert.strictEqual(
      (yield* call(other.enrollmentToken, "finish", { ...lease, receipt }, id)).status,
      409,
    );
    assert.strictEqual(
      (yield* call(token, "renew", { ...lease, leaseToken: "wrong" })).status,
      409,
    );
    assert.strictEqual(
      (yield* call(token, "finish", { ...lease, receipt: { ...receipt, ok: false } })).status,
      400,
    );
    yield* registry.drain(workerId, "maintenance");
    assert.strictEqual((yield* call(token, "pull", pull)).status, 204);
    const renewed = yield* call(token, "renew", lease);
    assert.strictEqual(renewed.status, 200);
    assert.deepStrictEqual(yield* Effect.promise(() => HttpServerResponse.toWeb(renewed).json()), {
      leaseUntilMs: 30_000,
      leaseDurationMs: 30_000,
    });
    assert.strictEqual((yield* call(token, "finish", { ...lease, receipt })).status, 200);
    // A dropped acknowledgement is safe to replay while draining, but a
    // different result under the same lease must never overwrite the first.
    assert.strictEqual((yield* call(token, "finish", { ...lease, receipt })).status, 200);
    assert.strictEqual(
      (yield* call(token, "finish", {
        ...lease,
        receipt: { ...receipt, outputSha256: "9".repeat(64) },
      })).status,
      409,
    );
    assert.deepStrictEqual((yield* JobStore.status(job.jobId))?.receipt, receipt);
    // An idle response keeps the worker polling without claiming the next job.
    assert.strictEqual((yield* call(token, "pull", pull)).status, 204);
    const admin = WorkerRegistry.getWorkerRegistryAdmin(registry);
    if (!admin) return assert.fail("missing registry admin");
    yield* admin.reactivateWorker(workerId, { onlyDraining: true });
    const resumed = yield* call(token, "pull", pull);
    assert.strictEqual(resumed.status, 200);
    const claim = yield* decodeClaim(
      yield* Effect.promise(() => HttpServerResponse.toWeb(resumed).json()),
    );
    assert.strictEqual(claim.job.jobId, "next");
    yield* registry.revoke(workerId, "retired");
    assert.strictEqual((yield* call(token, "pull", pull)).status, 401);
  }).pipe(Effect.provide(services)),
);

it.effect(
  "refuses a claim while builds can't be checked, and cancels waiting work only once they are off",
  () =>
    Effect.gen(function* () {
      const { token } = yield* init;
      yield* runFactoryExecutionMigrations();
      const sql = yield* SqlClient.SqlClient;
      const state = () =>
        sql<{
          state: string;
        }>`SELECT state FROM factory_distributed_jobs WHERE job_id = ${job.jobId}`;
      // A storage failure reading the switch refuses the claim but keeps the job waiting.
      yield* sql`ALTER TABLE factory_builds_switches RENAME COLUMN enabled TO unreadable`;
      assert.strictEqual((yield* call(token, "pull", pull)).status, 204);
      assert.deepStrictEqual(yield* state(), [{ state: "queued" }]);
      // Once the switch reads as off, the waiting job is cancelled.
      yield* sql`ALTER TABLE factory_builds_switches RENAME COLUMN unreadable TO enabled`;
      assert.strictEqual((yield* call(token, "pull", pull)).status, 204);
      assert.deepStrictEqual(yield* state(), [{ state: "cancelled" }]);
    }).pipe(
      Effect.provide(services),
      // No server setting for builds: the saved switches decide.
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ T3CODE_FACTORY: "1" }),
      ),
    ),
);

it.effect("gives a draining worker's next check to another ready worker", () =>
  Effect.gen(function* () {
    const { registry, token } = yield* init;
    const lease = yield* acquire(token);
    yield* JobStore.enqueue({ ...job, jobId: "next", stepId: "next" });
    yield* registry.drain(workerId, "maintenance");
    const id = WorkerId.make("second");
    const second = yield* registry.enroll({ ...enrollment, workerId: id });
    const taken = yield* call(second.enrollmentToken, "pull", pull, id);
    assert.strictEqual(taken.status, 200);
    const claim = yield* decodeClaim(
      yield* Effect.promise(() => HttpServerResponse.toWeb(taken).json()),
    );
    assert.strictEqual(claim.job.jobId, "next");
    assert.strictEqual((yield* call(token, "finish", { ...lease, receipt })).status, 200);
  }).pipe(Effect.provide(services)),
);

it.effect("gives a missing snapshot its own reason and abandons the lease exactly once", () =>
  Effect.gen(function* () {
    const { token } = yield* init;
    const lease = yield* acquire(token);
    const body = (response: HttpServerResponse.HttpServerResponse) =>
      Effect.promise(() => HttpServerResponse.toWeb(response).json());
    const snapshot = yield* call(token, "snapshot", lease);
    assert.strictEqual(snapshot.status, 404);
    assert.deepStrictEqual(yield* body(snapshot), { error: "snapshot_missing" });
    assert.strictEqual((yield* call(token, "abandon", { ...lease, reason: "flaky" })).status, 400);
    assert.strictEqual(
      (yield* call(token, "abandon", { ...lease, leaseToken: "wrong", reason: "snapshot_missing" }))
        .status,
      409,
    );
    const abandoned = yield* call(token, "abandon", { ...lease, reason: "snapshot_missing" });
    assert.strictEqual(abandoned.status, 200);
    assert.deepStrictEqual(yield* body(abandoned), { accepted: true });
    assert.strictEqual(
      (yield* call(token, "abandon", { ...lease, reason: "snapshot_missing" })).status,
      409,
    );
    assert.strictEqual((yield* call(token, "finish", { ...lease, receipt })).status, 409);
    const view = yield* JobStore.status(job.jobId);
    assert.strictEqual(view?.state, "indeterminate");
    assert.strictEqual(view?.indeterminateReason, "snapshot_missing");
  }).pipe(Effect.provide(services)),
);

it.effect("takes a check that did not run back from its worker without a verdict", () =>
  Effect.gen(function* () {
    const { token } = yield* init;
    const lease = yield* acquire(token);
    const report = { ...lease, reason: "check_tool_missing", program: "bwrap" };
    for (const bad of [
      { ...report, program: "rm -rf" },
      { ...lease, reason: "snapshot_missing", program: "bwrap" },
      { ...report, ok: true },
    ])
      assert.strictEqual((yield* call(token, "abandon", bad)).status, 400);
    assert.strictEqual((yield* call(token, "abandon", report)).status, 200);
    assert.strictEqual((yield* call(token, "finish", { ...lease, receipt })).status, 409);
    assert.deepInclude(yield* JobStore.status(job.jobId), {
      state: "indeterminate",
      receipt: null,
      checkNotRun: { reason: "check_tool_missing", program: "bwrap" },
    });
  }).pipe(Effect.provide(services)),
);

it.effect("signals removal only to the worker credential current when access was revoked", () =>
  Effect.gen(function* () {
    const { registry, token } = yield* init;
    const admin = WorkerRegistry.getWorkerRegistryAdmin(registry);
    if (!admin) return assert.fail("missing registry admin");
    const current = yield* admin.rotateWorkerCredential(workerId);
    yield* registry.revoke(workerId, "retired");
    const removed = yield* registry.getWorker(workerId);
    assert.strictEqual(Option.getOrThrow(removed).status, "revoked");
    for (const credential of ["invalid", token, current.enrollmentToken]) {
      const result = yield* call(credential, "pull", pull);
      assert.strictEqual(result.status, 401);
      assert.strictEqual(
        result.headers["x-factory-worker-wipe"],
        credential === current.enrollmentToken ? "requested" : undefined,
      );
    }
    // A removed worker that reconnects must not look like it came back.
    assert.deepStrictEqual(yield* registry.getWorker(workerId), removed);
    assert.strictEqual((yield* JobStore.status(job.jobId))?.state, "queued");
  }).pipe(Effect.provide(services)),
);

it.effect("rechecks operator policy and revocation for every active lease operation", () =>
  Effect.gen(function* () {
    const { registry, token } = yield* init;
    const lease = yield* acquire(token);
    for (const change of [
      { allowedProjectIds: [ProjectId.make("beta")] },
      { allowedProjectIds: [projectId], capabilities: ["os.linux"] },
    ]) {
      yield* registry.updateLabels({ workerId, labels, ...change });
      assert.strictEqual((yield* call(token, "renew", lease)).status, 403);
      assert.strictEqual((yield* call(token, "finish", { ...lease, receipt })).status, 403);
    }
    yield* registry.revoke(workerId, "lost");
    assert.strictEqual((yield* call(token, "renew", lease)).status, 401);
    assert.strictEqual((yield* call(token, "finish", { ...lease, receipt })).status, 401);
    assert.strictEqual((yield* JobStore.status(job.jobId))?.state, "running");
  }).pipe(Effect.provide(services)),
);

it.effect("holds queued jobs while Factory is off and lets a running one finish", () =>
  Effect.gen(function* () {
    const { token } = yield* init;
    const off = Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ T3CODE_FACTORY_EXECUTION_ENABLED: "1" }),
    );
    assert.strictEqual((yield* call(token, "pull", pull).pipe(off)).status, 204);
    assert.strictEqual((yield* JobStore.status(job.jobId))?.state, "queued");
    const lease = yield* acquire(token);
    assert.strictEqual((yield* call(token, "renew", lease).pipe(off)).status, 200);
    assert.strictEqual((yield* call(token, "finish", { ...lease, receipt }).pipe(off)).status, 200);
    assert.strictEqual((yield* JobStore.status(job.jobId))?.state, "passed");
  }).pipe(Effect.provide(services)),
);

it.effect("checks enrollment again after the body arrives", () =>
  Effect.gen(function* () {
    const { registry, token } = yield* init;
    const request = HttpServerRequest.fromWeb(
      new Request("http://localhost/jobs/pull", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
      }),
    );
    Object.defineProperty(request, "json", {
      value: registry.revoke(workerId, "lost during upload").pipe(Effect.as(pull)),
    });
    const result = yield* handleWorkerJob(request, workerId, "pull");
    assert.strictEqual(result.status, 401);
    assert.strictEqual(result.headers["x-factory-worker-wipe"], "requested");
    assert.strictEqual((yield* JobStore.status(job.jobId))?.state, "queued");
  }).pipe(Effect.provide(services)),
);

it.effect(
  "counts only accepted lease renewals as contact while a builder is busy for over a minute",
  () =>
    Effect.gen(function* () {
      const { registry, token } = yield* init;
      yield* runFactoryExecutionMigrations();
      const sql = yield* SqlClient.SqlClient;
      const model = "demo";
      const action = { ...pin, actionId: "build.codex", model };
      const offer = call(token, "pull", { actions: [action] }, workerId, {
        "x-factory-builder": "snapshot",
      });
      assert.equal((yield* offer).status, 204);
      const workers = yield* registry.listWorkers({ projectId });
      yield* chooseBuilder(sql, projectId, workerId, workers);
      yield* JobStore.enqueueReview(
        { ...job, jobId: "long", stepId: "long", actionId: action.actionId, timeoutMs: 180000 },
        { model, prompt: "Build", workerId },
        new Uint8Array([1]),
      );
      const response = yield* offer;
      const { leaseToken } = yield* decodeClaim(
        yield* Effect.promise(() => HttpServerResponse.toWeb(response).json()),
      );
      for (let n = 0; n < 4; n++) {
        yield* TestClock.adjust("20 seconds");
        assert.equal((yield* call(token, "renew", { jobId: "long", leaseToken })).status, 200);
      }
      assert.equal((yield* waitingBuilders(sql)).size, 0);
      assert.equal(
        (yield* builderOptions(sql, projectId, workers, true))?.builder.choices[0]?.status,
        "ready",
      );
      assert.deepEqual(yield* sql`SELECT signed_in,reported_at_ms FROM factory_builder_reports`, [
        { signed_in: 1, reported_at_ms: 0 },
      ]);
      yield* sql`CREATE TRIGGER fail_contact BEFORE UPDATE OF renewed_at_ms ON factory_builder_reports BEGIN SELECT RAISE(ABORT,'contact unavailable'); END`;
      yield* TestClock.adjust("10 seconds");
      const renewal = yield* call(token, "renew", { jobId: "long", leaseToken });
      assert.equal(renewal.status, 200);
      assert.deepEqual(yield* Effect.promise(() => HttpServerResponse.toWeb(renewal).json()), {
        leaseUntilMs: 120000,
        leaseDurationMs: 30000,
      });
      yield* TestClock.adjust("61 seconds");
      assert.equal((yield* call(token, "renew", { jobId: "long", leaseToken })).status, 409);
      assert.deepEqual((yield* waitingBuilders(sql)).get(projectId), {
        name: "linux",
        reason: "away",
      });
      assert.equal((yield* savedBuilder(sql, projectId, []))?.workerId, workerId);
      yield* registry.revoke(workerId, "removed");
      assert.include((yield* Effect.flip(savedBuilder(sql, projectId, []))).message, "linux");
    }).pipe(
      Effect.provide(services),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY: "1",
          T3CODE_FACTORY_EXECUTION_ENABLED: "1",
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: "/repo" }),
          T3CODE_FACTORY_DEFAULT_PROVIDER: "codex",
          T3CODE_FACTORY_DEFAULT_MODEL: "demo",
        }),
      ),
    ),
);

const builderEnv = (extra: Record<string, string> = {}) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({
      env: {
        T3CODE_FACTORY: "1",
        T3CODE_FACTORY_EXECUTION_ENABLED: "1",
        T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({ alpha: "/repo" }),
        T3CODE_FACTORY_DEFAULT_PROVIDER: "codex",
        T3CODE_FACTORY_DEFAULT_MODEL: "demo",
        ...extra,
      },
    }),
  );
// A build queued for the chosen computer, which has not asked for work since.
const waitingBuild = Effect.gen(function* () {
  const { registry, token } = yield* init;
  yield* runFactoryExecutionMigrations();
  const sql = yield* SqlClient.SqlClient;
  const poll = (as = token, id = workerId, contentSha256 = pin.contentSha256) =>
    call(
      as,
      "pull",
      { actions: [{ ...pin, contentSha256, actionId: "build.codex", model: "demo" }] },
      id,
      { "x-factory-builder": "snapshot" },
    );
  const choose = (id: WorkerId | null) =>
    registry
      .listWorkers({ projectId })
      .pipe(Effect.flatMap((workers) => chooseBuilder(sql, projectId, id, workers)));
  yield* poll();
  yield* choose(workerId);
  yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
    provider_family,model,status,created_at_ms,updated_at_ms)
    VALUES('waiting','corr','build','build','attempt','codex','demo','dispatched',1,1)`;
  yield* JobStore.enqueueReview(
    { ...job, jobId: "waiting", stepId: "waiting", actionId: "build.codex" },
    { model: "demo", prompt: "PRIVATE PROMPT", workerId },
    new Uint8Array([1]),
  );
  const outcome = Effect.gen(function* () {
    const [turn] = yield* sql<{ reason: string | null }>`
      SELECT error_message AS reason FROM factory_dispatch_outbox WHERE dispatch_id='waiting'`;
    return { state: (yield* JobStore.status("waiting"))?.state, reason: turn?.reason ?? null };
  });
  return { registry, token, sql, poll, choose, outcome };
});
const builderChanged = {
  state: "cancelled" as const,
  reason: "The build computer changed before this build started. Nothing was charged.",
};
const stillWaiting = { state: "queued" as const, reason: null };

it.effect("gives the old computer nothing once a waiting build's destination changes", () =>
  Effect.gen(function* () {
    const { registry, sql, poll, choose, outcome } = yield* waitingBuild;
    const other = WorkerId.make("second");
    const second = yield* registry.enroll({ ...enrollment, workerId: other, hostName: "second" });
    assert.strictEqual((yield* poll(second.enrollmentToken, other)).status, 204);
    // Rolls the change back, so each one starts from the same waiting build.
    const attempt = <A, E, R>(change: Effect.Effect<A, E, R>) =>
      sql
        .withTransaction(change.pipe(Effect.andThen(outcome), Effect.flatMap(Effect.fail)))
        .pipe(Effect.flip);
    // The same choice again is not a change.
    assert.deepStrictEqual(yield* attempt(choose(workerId)), stillWaiting);
    assert.deepStrictEqual(yield* attempt(choose(null)), builderChanged);
    assert.deepStrictEqual(yield* attempt(choose(other)), builderChanged);
    // An updated Codex waits for the owner to confirm it, and the build for the old version ends then.
    const updated = "e".repeat(64);
    assert.strictEqual((yield* poll(undefined, undefined, updated)).status, 204);
    assert.deepStrictEqual(yield* outcome, stillWaiting);
    yield* choose(workerId);
    assert.deepStrictEqual(yield* outcome, builderChanged);
    assert.strictEqual((yield* poll()).status, 204);
    assert.deepStrictEqual(
      yield* sql`SELECT input_json FROM factory_distributed_reviews WHERE job_id='waiting'`,
      [{ input_json: null }],
    );
  }).pipe(Effect.provide(services), builderEnv()),
);

it.effect.each([
  {
    name: "the project's model changed",
    env: { T3CODE_FACTORY_DEFAULT_MODEL: "newer" },
    ends: {
      state: "cancelled" as const,
      reason: "The project's default model changed before this build started. Nothing was charged.",
    },
  },
  {
    name: "an administrator fixed builds to this server",
    env: { T3CODE_FACTORY_REMOTE_BUILDERS: "[]" },
    ends: builderChanged,
  },
  {
    name: "the administrator setting cannot be read",
    env: { T3CODE_FACTORY_REMOTE_BUILDERS: "broken" },
    ends: stillWaiting,
  },
  {
    name: "the repository is no longer trusted",
    env: { T3CODE_FACTORY_PROJECT_REPOS_JSON: "{}" },
    ends: stillWaiting,
  },
])("rechecks a waiting build when the computer asks for it: $name", ({ env, ends }) =>
  Effect.gen(function* () {
    const { poll, outcome } = yield* waitingBuild.pipe(builderEnv());
    assert.strictEqual((yield* poll().pipe(builderEnv(env))).status, 204);
    assert.deepStrictEqual(yield* outcome, ends);
    // Settings that only blocked the pickup release the same build once they are repaired.
    const status = (yield* poll().pipe(builderEnv())).status;
    assert.strictEqual(status, ends === stillWaiting ? 200 : 204);
  }).pipe(Effect.provide(services)),
);

it.effect("holds a waiting build while its computer is paused and refuses a removed one", () =>
  Effect.gen(function* () {
    const { registry, poll, outcome } = yield* waitingBuild;
    yield* registry.drain(workerId, "pause");
    assert.strictEqual((yield* poll()).status, 204);
    assert.deepStrictEqual(yield* outcome, stillWaiting);
    yield* registry.revoke(workerId, "removed");
    assert.strictEqual((yield* poll()).status, 401);
    assert.notStrictEqual((yield* outcome).state, "running");
  }).pipe(Effect.provide(services), builderEnv()),
);

it.effect("lets a builder change that is being saved win over a pull that arrives meanwhile", () =>
  Effect.gen(function* () {
    const { sql, poll, choose, outcome } = yield* waitingBuild;
    const held = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const change = yield* sql
      .withTransaction(
        choose(null).pipe(
          Effect.andThen(Deferred.succeed(held, undefined)),
          Effect.andThen(Deferred.await(release)),
        ),
      )
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(held);
    const pull = yield* poll().pipe(Effect.forkChild({ startImmediately: true }));
    for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
    assert.isUndefined(pull.pollUnsafe());
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(change);
    assert.strictEqual((yield* Fiber.join(pull)).status, 204);
    assert.deepStrictEqual(yield* outcome, builderChanged);
  }).pipe(Effect.provide(services), builderEnv()),
);

it.effect("keeps a build running when its pickup commits before the builder change", () =>
  Effect.gen(function* () {
    const { token, poll, choose, outcome } = yield* waitingBuild;
    const held = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const claim = JobStore.claim;
    const spy = vi.spyOn(JobStore, "claim").mockImplementationOnce((offer) =>
      claim(offer).pipe(
        Effect.tap(() => Deferred.succeed(held, undefined)),
        Effect.tap(() => Deferred.await(release)),
      ),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
    const pull = yield* poll().pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(held);
    const change = yield* choose(null).pipe(Effect.forkChild({ startImmediately: true }));
    for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
    assert.isUndefined(change.pollUnsafe());
    yield* Deferred.succeed(release, undefined);
    const response = yield* Fiber.join(pull);
    yield* Fiber.join(change);
    assert.strictEqual(response.status, 200);
    const { leaseToken } = yield* decodeClaim(
      yield* Effect.promise(() => HttpServerResponse.toWeb(response).json()),
    );
    assert.deepStrictEqual(yield* outcome, { state: "running", reason: null });
    assert.strictEqual((yield* call(token, "renew", { jobId: "waiting", leaseToken })).status, 200);
  }).pipe(Effect.scoped, Effect.provide(services), builderEnv()),
);

it.effect("withholds review prompts from a worker with multiple project grants", () =>
  Effect.gen(function* () {
    const { registry, token } = yield* init;
    const model = "gpt-5.3-codex";
    const action = { ...pin, actionId: "review.codex", model };
    yield* JobStore.enqueueReview(
      { ...job, jobId: "review", stepId: "review", actionId: action.actionId },
      { model, prompt: "private", workerId },
    );
    yield* registry.updateLabels({
      workerId,
      labels,
      allowedProjectIds: [projectId, ProjectId.make("other")],
    });
    const response = yield* call(token, "pull", { actions: [action] });
    assert.isTrue(response.status === 204 || response.status === 403);
    assert.strictEqual((yield* JobStore.status("review"))?.state, "queued");
    yield* registry.updateLabels({ workerId, labels, allowedProjectIds: [projectId] });
    const claimed = yield* call(token, "pull", { actions: [action] });
    assert.strictEqual(claimed.status, 200);
    const body = yield* decodeClaim(
      yield* Effect.promise(() => HttpServerResponse.toWeb(claimed).json()),
    );
    assert.deepStrictEqual(body.review, { model, prompt: "private" });
    yield* registry.updateLabels({
      workerId,
      labels,
      allowedProjectIds: [projectId, ProjectId.make("other")],
    });
    assert.strictEqual(
      (yield* call(token, "renew", { jobId: "review", leaseToken: body.leaseToken })).status,
      403,
    );
  }).pipe(Effect.provide(services)),
);

it.effect(
  "serves the worker installer and its files to a computer with no checkout, and nothing else",
  () =>
    Effect.gen(function* () {
      const text = (response: HttpServerResponse.HttpServerResponse) =>
        Effect.promise(() => HttpServerResponse.toWeb(response).text());
      const installer = yield* handleWorkerInstallFile("install.sh");
      assert.strictEqual(installer.status, 200);
      assert.match(yield* text(installer), /^#!\/bin\/sh\n/);
      assert.include(yield* text(yield* handleWorkerInstallFile("worker.mjs")), "--setup");
      for (const name of ["worker.test.mjs", "../worker.mjs", "install.sh/"])
        assert.isFalse(isWorkerInstallFile(name));
      // A FIFO, link or folder put where a worker file belongs is never read or served.
      const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "worker-install-"));
      NodeFS.writeFileSync(NodePath.join(folder, "install.sh"), "#!/bin/sh\n");
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(folder, "worker.mjs")]);
      NodeFS.symlinkSync(NodePath.join(folder, "install.sh"), NodePath.join(folder, "builder.mjs"));
      NodeFS.mkdirSync(NodePath.join(folder, "codex-review.mjs"));
      assert.strictEqual((yield* handleWorkerInstallFile("install.sh", folder)).status, 200);
      for (const name of ["worker.mjs", "builder.mjs", "codex-review.mjs"] as const)
        assert.strictEqual((yield* handleWorkerInstallFile(name, folder)).status, 404);
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
);
