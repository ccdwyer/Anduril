import { workerServe } from "../../distributed/WorkerServe.ts";
import { acquireServeLock } from "../../../environment/ServeLock.ts";
import { canManageServerSetup } from "../../../project/ComputerSetupHttp.ts";
import { INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ServerConfig } from "../../../config.ts";
import { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../../../policy/ManagedPolicy.ts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAdministrativeClientScopes,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  FactoryFleetEnrollWorkerInput,
  FactoryFleetEnrollWorkerResult,
  SlotId,
  WorkerId,
  LOCAL_COORDINATOR_WORKER_ID,
} from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { runAuthoringMigrations } from "../../authoring/registry/AuthoringMigrations.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { LeasePort } from "../leases/LeasePort.ts";
import * as ProjectRoleStore from "../../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../../roles/RolesMigrations.ts";
import * as LeaseStore from "../leases/LeaseStore.ts";
import { runFleetMigrations } from "./FleetMigrations.ts";
import { QueueClient } from "../../distributed/QueueClient.ts";
import * as JobStore from "../../distributed/JobStore.ts";
import { distributedMigration } from "../../distributed/Migration.ts";
import {
  checkNotRunMigration,
  distributedReasonMigration,
} from "../../distributed/ReasonMigration.ts";
import { reviewMigration } from "../../distributed/ReviewMigration.ts";
import * as FleetRegistryRpc from "./FleetRegistryRpc.ts";
import * as WorkerRegistry from "./WorkerRegistry.ts";

const decodeEnrollment = Schema.decodeEffect(FactoryFleetEnrollWorkerInput);
const encodeEnrollment = Schema.encodeEffect(FactoryFleetEnrollWorkerResult);
const makeTestLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const registry = WorkerRegistry.layerWith({ signingSecret: "rpc-test-secret" }).pipe(
    Layer.provide(sqlite),
  );
  const leases = LeaseStore.layer.pipe(Layer.provide(Layer.mergeAll(sqlite, registry)));
  const roles = ProjectRoleStore.layer.pipe(Layer.provide(sqlite));
  const identity = ProjectRoleStore.steeringIdentityLayer.pipe(Layer.provide(roles));
  const rpc = FleetRegistryRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(registry, leases, identity, roles)),
  );
  return Layer.mergeAll(sqlite, registry, leases, roles, identity, rpc);
};

it.effect("limits setup guidance to managed projects and matching registered checks", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    yield* runRolesMigrations();
    yield* runAuthoringMigrations();
    const sql = yield* SqlClient.SqlClient;
    const roles = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;
    const projectId = ProjectId.make("alpha");
    const actorId = SteeringAuthorId.make("owner");
    const session = { subject: "owner", scopes: [AuthOrchestrationOperateScope] };
    yield* roles.registerPrincipal({ actorId, subject: session.subject, displayName: "Owner" });
    yield* roles.setRole({ projectId, actorId, role: "owner" });
    const pin = {
      projectId,
      actionId: "build",
      version: 1,
      capability: "xcode.build",
      contentSha256: "a".repeat(64),
    };
    const guidance = (routes: unknown, caller = session) =>
      rpc.listWorkers({ projectId }, caller).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify(routes) }),
        ),
        Effect.map((result) => result.checkSetup),
      );
    const other = { ...pin, projectId: "other", capability: "other.private" };
    assert.deepStrictEqual(yield* guidance([other]), { reason: "no_routes" });
    assert.deepStrictEqual(yield* guidance([pin, pin]), { reason: "invalid_routes" });
    assert.deepStrictEqual(yield* guidance([pin]), {
      reason: "not_registered",
      pending: [{ actionId: "build", version: 1, contentSha256: pin.contentSha256 }],
    });
    yield* sql`INSERT INTO factory_trusted_actions
      (action_id, content_sha256, version, script_rel_path, display_label, registered_at_ms, workspace_dir)
      VALUES ('build', ${pin.contentSha256}, 1, 'checks/build', 'Build', 1, '/srv/alpha')`;
    assert.deepStrictEqual(
      yield* guidance([pin, other, { ...pin, actionId: "unknown", capability: "not.available" }]),
      {
        capabilities: ["xcode.build"],
        pending: [{ actionId: "unknown", version: 1, contentSha256: pin.contentSha256 }],
      },
    );
    const reader = SteeringAuthorId.make("reader");
    yield* roles.registerPrincipal({ actorId: reader, subject: "reader", displayName: "PM" });
    yield* roles.setRole({ projectId, actorId: reader, role: "pm" });
    assert.isUndefined(yield* guidance([pin], { ...session, subject: "reader" }));
    assert.isUndefined(yield* guidance([pin], { ...session, scopes: [] }));
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("returns only a temporary setup code to a permitted project operator", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    yield* runRolesMigrations();
    const roles = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;
    const actorId = SteeringAuthorId.make("owner");
    const projectId = ProjectId.make("alpha");
    const session = { subject: "owner", scopes: [AuthOrchestrationOperateScope] };
    yield* roles.registerPrincipal({ actorId, subject: session.subject, displayName: "Owner" });
    yield* roles.setRole({ projectId, actorId, role: "owner" });
    const request = yield* decodeEnrollment({
      oneTimeSetup: true,
      hostName: "mac",
      os: "macos",
      labels: { dispatch: "distributed" },
      allowedProjectIds: [projectId],
      capabilities: ["os.macos", "node.build"],
      interactiveSlotsTotal: 0,
      headlessSlotsTotal: 1,
    });
    assert.isTrue(
      yield* Effect.isFailure(
        rpc.enrollWorker({ ...request, allowedProjectIds: [ProjectId.make("other")] }, session),
      ),
    );
    const windows = rpc.enrollWorker({ ...request, os: "windows" }, session);
    assert.include((yield* Effect.flip(windows)).message, "Windows PCs can't run Factory work yet");
    assert.lengthOf((yield* rpc.listWorkers({ projectId }, session)).workers, 0);
    const result = yield* encodeEnrollment(yield* rpc.enrollWorker(request, session));
    assert.notProperty(result, "localWorkerScript");
    assert.isTrue(result.enrollmentToken.startsWith("fws1_"));
    assert.strictEqual(result.setupExpiresAtMs, result.worker.enrolledAtMs + 300_000);
    const list = rpc.listWorkers({ projectId }, session);
    assert.strictEqual((yield* list).workers[0]?.setup?.used, false);
    const pm = SteeringAuthorId.make("reader");
    yield* roles.registerPrincipal({ actorId: pm, subject: "reader", displayName: "PM" });
    yield* roles.setRole({ projectId, actorId: pm, role: "pm" });
    const readOnly = yield* rpc.listWorkers({ projectId }, { ...session, subject: "reader" });
    assert.strictEqual(readOnly.workers.length, 1);
    assert.notProperty(readOnly.workers[0], "setup");
    const reissue = { workerId: WorkerId.make(result.worker.workerId) };
    const pmReissue = rpc.reissueWorkerSetup(reissue, { ...session, subject: "reader" });
    assert.strictEqual((yield* Effect.flip(pmReissue)).reason, "operator_required");
    const reissued = yield* encodeEnrollment(yield* rpc.reissueWorkerSetup(reissue, session));
    assert.strictEqual(reissued.worker.workerId, result.worker.workerId);
    assert.notStrictEqual(reissued.enrollmentToken, result.enrollmentToken);
    assert.strictEqual((yield* list).workers.length, 1);
    const local = yield* decodeEnrollment({
      ...request,
      hostName: "mac2",
      useCoordinatorCheckout: true,
    });
    const localResult = yield* encodeEnrollment(yield* rpc.enrollWorker(local, session));
    const recovery = { projectId, useCoordinatorCheckout: true };

    assert.notProperty(yield* list, "localWorkerScript");
    assert.notProperty(
      yield* rpc.listWorkers(recovery, { ...session, subject: "reader" }),
      "localWorkerScript",
    );
    assert.notProperty(
      yield* rpc.listWorkers(recovery, { ...session, scopes: [] }),
      "localWorkerScript",
    );
    if (!import.meta.dirname.startsWith("/")) {
      assert.notProperty(localResult, "localWorkerScript");
      return;
    }
    assert.isTrue(localResult.workerInstallerAvailable);
    assert.strictEqual(
      localResult.localWorkerScript,
      decodeURIComponent(
        new URL("../../../../../../scripts/factory/distributed/worker.mjs", import.meta.url)
          .pathname,
      ),
    );
    assert.strictEqual(
      (yield* rpc.listWorkers(recovery, session)).localWorkerScript,
      localResult.localWorkerScript,
    );
  }).pipe(Effect.provide(Layer.merge(makeTestLayer(), NodeServices.layer))),
);

it.effect(
  "enforces operator role on fleet mutations, revokes leases on revokeWorker, and scopes listLeases per PM",
  () =>
    Effect.gen(function* () {
      yield* runFleetMigrations();
      yield* runRolesMigrations();

      const roles = yield* ProjectRoleStore.ProjectRoleStore;
      const leases = yield* LeasePort;
      const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");

      yield* roles.registerPrincipal({
        subject: "subj-op",
        actorId: SteeringAuthorId.make("op-global"),
        displayName: "Global Operator",
        globalOperator: true,
      });
      yield* roles.registerPrincipal({
        subject: "subj-alice",
        actorId: SteeringAuthorId.make("pm-alice"),
        displayName: "PM Alice",
      });
      yield* roles.setRole({
        projectId: projectAlpha,
        actorId: SteeringAuthorId.make("pm-alice"),
        role: "pm",
      });

      const opSession = { subject: "subj-op", scopes: [AuthOrchestrationOperateScope] } as const;
      const aliceSession = {
        subject: "subj-alice",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const mcpSession = {
        subject: MCP_CLIENT_SUBJECT,
        scopes: [AuthOrchestrationOperateScope],
      } as const;

      // Non-operator PM cannot enroll workers.
      const pmEnrollErr = yield* rpc
        .enrollWorker(
          {
            hostName: "mac-01",
            os: "macos",
            capabilities: ["os.macos"],
            interactiveSlotsTotal: 1,
            headlessSlotsTotal: 1,
          },
          aliceSession,
        )
        .pipe(Effect.flip);
      assert.strictEqual(pmEnrollErr.reason, "operator_required");

      // MCP client is denied even on reads.
      const mcpReadErr = yield* rpc.listWorkers({}, mcpSession).pipe(Effect.flip);
      assert.strictEqual(mcpReadErr.reason, "not_permitted");

      // Operator enrolls two workers, updates labels, and drains one.
      const enrolled1 = yield* rpc.enrollWorker(
        {
          workerId: WorkerId.make("mac-01"),
          hostName: "mac-01.local",
          os: "macos",
          labels: { pool: TrimmedNonEmptyString.make("mac") },
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 2,
        },
        opSession,
      );
      const enrolled2 = yield* rpc.enrollWorker(
        {
          workerId: WorkerId.make("linux-01"),
          hostName: "linux-01.local",
          os: "linux",
          capabilities: ["os.linux", "browser.chromium"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 4,
        },
        opSession,
      );

      const updated = yield* rpc.updateLabels(
        {
          workerId: enrolled1.worker.workerId,
          labels: { pool: TrimmedNonEmptyString.make("mac-primary") },
          capabilities: ["os.macos", "ios.simulator", "internal.private"],
        },
        opSession,
      );
      assert.strictEqual(updated.worker.labels["pool"], "mac-primary");

      const visible = yield* rpc.listWorkers({ projectId: projectAlpha }, aliceSession);
      const shared = visible.workers.find(
        (worker) => worker.workerId === enrolled1.worker.workerId,
      );
      assert.deepStrictEqual(shared?.labels, {});
      assert.deepStrictEqual(shared?.capabilities, ["os.macos", "ios.simulator"]);
      assert.notProperty(updated.worker, "lastLeaseAtMs");
      assert.include(updated.worker.capabilities, "internal.private");

      // Acquire leases on both projects.
      yield* leases.acquire({
        workerId: enrolled1.worker.workerId,
        projectId: projectAlpha,
        requestId: FactoryRequestId.make("req:alpha"),
        runId: FactoryRunId.make("run:alpha"),
        stepId: FactoryStepId.make("step:alpha"),
        attemptId: FactoryAttemptId.make("att:alpha"),
        slotId: SlotId.make("slot:a1"),
        poolKind: "interactive",
        emitterId: FactoryEmitterId.make("emit:a"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 60_000,
      });
      yield* leases.acquire({
        workerId: enrolled2.worker.workerId,
        projectId: projectBeta,
        requestId: FactoryRequestId.make("req:beta"),
        runId: FactoryRunId.make("run:beta"),
        stepId: FactoryStepId.make("step:beta"),
        attemptId: FactoryAttemptId.make("att:beta"),
        slotId: SlotId.make("slot:b1"),
        poolKind: "headless",
        emitterId: FactoryEmitterId.make("emit:b"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 60_000,
      });

      // PM Alice sees ONLY project-alpha leases; explicit filter on project-beta is forbidden.
      const aliceLeases = yield* rpc.listLeases({ activeOnly: true }, aliceSession);
      assert.strictEqual(aliceLeases.leases.length, 1);
      assert.strictEqual(aliceLeases.leases[0]!.projectId, projectAlpha);

      const aliceBetaErr = yield* rpc
        .listLeases({ projectId: projectBeta }, aliceSession)
        .pipe(Effect.flip);
      assert.strictEqual(aliceBetaErr.reason, "not_permitted");

      const port = yield* ProjectRolePort;
      const restricted = Effect.provideService(
        ProjectRolePort,
        ProjectRolePort.of({ ...port, canAccessProject: () => Effect.succeed(false) }),
      );
      assert.isEmpty((yield* rpc.listLeases({}, aliceSession).pipe(restricted)).leases);
      assert.isEmpty((yield* rpc.listWorkers({}, aliceSession).pipe(restricted)).workers);
      yield* roles.setRole({
        projectId: projectAlpha,
        actorId: SteeringAuthorId.make("pm-alice"),
        role: "operator",
      });
      const blocked = yield* rpc
        .enrollWorker(
          {
            hostName: "restricted.local",
            os: "linux",
            capabilities: ["os.linux"],
            interactiveSlotsTotal: 0,
            headlessSlotsTotal: 1,
            allowedProjectIds: [projectAlpha],
          },
          aliceSession,
        )
        .pipe(restricted, Effect.flip);
      assert.strictEqual(blocked.reason, "operator_required");

      const inspectOnly = Effect.provideService(
        ProjectRolePort,
        ProjectRolePort.of({
          ...port,
          canAccessProject: (check) => Effect.succeed(check.action === "read_request"),
        }),
      );
      const restrictedFleet = yield* rpc
        .listWorkers({ projectId: projectAlpha }, aliceSession)
        .pipe(inspectOnly);
      assert.isFalse(restrictedFleet.canManageFleet);
      assert.deepStrictEqual(restrictedFleet.manageableWorkerIds, []);
      assert.isTrue(
        (yield* rpc.listWorkers({ projectId: projectAlpha }, aliceSession)).canManageFleet,
      );

      // Operator sees both leases.
      const opLeases = yield* rpc.listLeases({ activeOnly: true }, opSession);
      assert.strictEqual(opLeases.leases.length, 2);
      const leased = (yield* rpc.listWorkers({}, opSession)).workers;
      for (const lease of opLeases.leases) {
        const worker = leased.find((candidate) => candidate.workerId === lease.workerId);
        assert.strictEqual(worker?.lastLeaseAtMs, lease.acquiredAtMs);
      }
      const sharedLease = (yield* rpc.listWorkers({ projectId: projectAlpha }, aliceSession))
        .workers;
      assert.isTrue(sharedLease.every((worker) => !("lastLeaseAtMs" in worker)));

      const denied = yield* rpc
        .drainWorker({ workerId: enrolled2.worker.workerId }, { ...opSession, scopes: [] })
        .pipe(Effect.flip);
      assert.strictEqual(denied.reason, "not_permitted");

      // Operator drains linux-01 and revokes mac-01 (which revokes its active lease).
      const drained = yield* rpc.drainWorker(
        { workerId: enrolled2.worker.workerId, reason: "maintenance" },
        opSession,
      );
      assert.strictEqual(drained.worker.status, "draining");

      const resume = { workerId: drained.worker.workerId };
      assert.strictEqual(
        (yield* Effect.flip(rpc.resumeWorker(resume, aliceSession))).reason,
        "operator_required",
      );
      assert.strictEqual(
        (yield* Effect.flip(rpc.resumeWorker(resume, { ...opSession, scopes: [] }))).reason,
        "not_permitted",
      );
      assert.strictEqual((yield* rpc.resumeWorker(resume, opSession)).worker.status, "active");
      assert.strictEqual(
        (yield* Effect.flip(rpc.resumeWorker(resume, opSession))).reason,
        "invalid_input",
      );
      const revoked = yield* rpc.revokeWorker(
        {
          workerId: enrolled1.worker.workerId,
          reason: TrimmedNonEmptyString.make("hardware retired"),
        },
        opSession,
      );
      assert.strictEqual(revoked.worker.status, "revoked");
      assert.strictEqual(
        (yield* Effect.flip(rpc.resumeWorker({ workerId: revoked.worker.workerId }, opSession)))
          .reason,
        "worker_revoked",
      );
      assert.strictEqual(revoked.revokedLeasesCount, 1);
      assert.isTrue(revoked.wipeRequested);
      assert.isTrue(revoked.auditNote.includes("cannot be cryptographically recalled"));

      const workers = yield* rpc.listWorkers({}, opSession);
      assert.strictEqual(workers.workers.length, 2);
      const removed = workers.workers.find((worker) => worker.status === "revoked");
      assert.strictEqual(removed?.workspaceWipe?.verifiedClean, null);
      const readOnly = yield* rpc.listWorkers(
        { projectId: projectAlpha, status: "revoked" },
        aliceSession,
      );
      assert.strictEqual(readOnly.workers.length, 1);
      assert.notProperty(readOnly.workers[0], "workspaceWipe");

      // This server's own worker can pause but never be removed: nothing would re-enroll it.
      const local = yield* rpc.enrollWorker(
        {
          workerId: LOCAL_COORDINATOR_WORKER_ID,
          hostName: "local-coordinator",
          os: "macos",
          capabilities: ["headless.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 8,
        },
        opSession,
      );
      const kept = yield* rpc
        .revokeWorker(
          { workerId: local.worker.workerId, reason: TrimmedNonEmptyString.make("retired") },
          opSession,
        )
        .pipe(Effect.flip);
      assert.strictEqual(kept.reason, "invalid_input");
      assert.include(kept.message, "Pause it");
      assert.strictEqual(
        (yield* rpc.drainWorker({ workerId: local.worker.workerId }, opSession)).worker.status,
        "draining",
      );
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("ends a removed worker's remote jobs at once instead of waiting for their leases", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    yield* runRolesMigrations();
    yield* distributedMigration;
    yield* reviewMigration;
    yield* distributedReasonMigration;
    yield* checkNotRunMigration;
    const roles = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;
    const actorId = SteeringAuthorId.make("op");
    const session = { subject: "op", scopes: [AuthOrchestrationOperateScope] } as const;
    yield* roles.registerPrincipal({
      actorId,
      subject: "op",
      displayName: "Op",
      globalOperator: true,
    });
    const job = {
      projectId: "alpha",
      actionId: "test",
      version: 1,
      contentSha256: "a".repeat(64),
      capability: "lint",
      requestId: "request",
      runId: "run",
      revision: "b".repeat(40),
      timeoutMs: 60_000,
    };
    const claimFor = (workerId: string) =>
      JobStore.claim({
        workerId,
        slots: 1,
        actions: [{ ...job, capabilities: ["lint"] }],
      });
    yield* JobStore.enqueue({ ...job, jobId: "running", stepId: "running" });
    assert.isNotNull(yield* claimFor("mac-01"));
    yield* JobStore.enqueue({ ...job, jobId: "elsewhere", stepId: "elsewhere" });
    assert.isNotNull(yield* claimFor("linux-01"));
    const agent = (jobId: string, workerId: string) =>
      JobStore.enqueueReview(
        { ...job, jobId, stepId: jobId, actionId: "build.codex" },
        { workerId, model: "gpt-5", prompt: "Build it." },
      );
    yield* agent("pinned", "mac-01");
    yield* agent("other-pin", "linux-01");
    yield* rpc.enrollWorker(
      {
        workerId: WorkerId.make("mac-01"),
        hostName: "mac-01.local",
        os: "macos",
        capabilities: ["lint"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 1,
      },
      session,
    );
    yield* rpc.revokeWorker(
      { workerId: WorkerId.make("mac-01"), reason: TrimmedNonEmptyString.make("retired") },
      session,
    );
    const state = (jobId: string) => JobStore.status(jobId).pipe(Effect.map((v) => v?.state));
    // Its lease would otherwise run for up to 30 more seconds after removal.
    assert.strictEqual(yield* state("running"), "indeterminate");
    // Only this worker may take a build pinned to it, so it can never start now.
    assert.strictEqual(yield* state("pinned"), "cancelled");
    assert.strictEqual(yield* state("elsewhere"), "running");
    assert.strictEqual(yield* state("other-pin"), "queued");
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "tells project readers whether remote checks have a ready worker and how This server is",
  () =>
    Effect.gen(function* () {
      yield* runFleetMigrations();
      yield* runRolesMigrations();
      yield* runAuthoringMigrations();
      const sql = yield* SqlClient.SqlClient;
      const roles = yield* ProjectRoleStore.ProjectRoleStore;
      const leases = yield* LeasePort;
      const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;
      const projectId = ProjectId.make("alpha");
      yield* roles.registerPrincipal({
        actorId: SteeringAuthorId.make("op"),
        subject: "op",
        displayName: "Op",
        globalOperator: true,
      });
      const reader = SteeringAuthorId.make("reader");
      yield* roles.registerPrincipal({ actorId: reader, subject: "reader", displayName: "PM" });
      yield* roles.setRole({ projectId, actorId: reader, role: "pm" });
      const op = { subject: "op", scopes: [AuthOrchestrationOperateScope] } as const;
      const pin = {
        projectId,
        actionId: "lint",
        version: 1,
        capability: "lint",
        contentSha256: "a".repeat(64),
      };
      const health = (routes: unknown) =>
        rpc.listWorkers({ projectId }, { subject: "reader", scopes: [] }).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ T3CODE_FACTORY_REMOTE_CHECKS: JSON.stringify(routes) }),
          ),
          Effect.map((result) => result.health),
        );
      // Checks without a remote route run on This server.
      assert.deepStrictEqual(yield* health([]), { remoteChecks: "none", thisServer: "running" });
      yield* sql`INSERT INTO factory_trusted_actions
      (action_id, content_sha256, version, script_rel_path, display_label, registered_at_ms, workspace_dir)
      VALUES ('lint', ${pin.contentSha256}, 1, 'checks/lint', 'Lint', 1, '/srv/alpha')`;
      assert.deepStrictEqual(yield* health([pin]), {
        remoteChecks: "unavailable",
        thisServer: "running",
      });
      const worker = yield* rpc.enrollWorker(
        {
          hostName: "linux-01",
          os: "linux",
          labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
          allowedProjectIds: [projectId],
          capabilities: ["lint"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        },
        op,
      );
      const checkedIn = (ms: number) =>
        sql`UPDATE factory_fleet_workers SET last_check_in_at_ms = ${ms}
        WHERE worker_id = ${worker.worker.workerId}`;
      const now = yield* Clock.currentTimeMillis;
      yield* checkedIn(now - 1_000);
      assert.strictEqual((yield* health([pin]))?.remoteChecks, "ready");
      const offline = new Proxy(sql, { apply: () => sql`SELECT * FROM missing_queue_table` });
      const duringOutage = yield* health([pin]).pipe(Effect.provideService(QueueClient, offline));
      assert.deepStrictEqual(duringOutage, {
        remoteChecks: "unavailable",
        thisServer: "running",
        queueUnavailable: "unreachable",
      });
      const fenced = new Proxy(sql, {
        apply: (_, __, [parts]: [TemplateStringsArray]) =>
          Effect.succeed(parts.at(-1)?.includes("AS owned") ? [{ owned: false }] : []),
      });
      assert.deepStrictEqual(
        yield* health([pin]).pipe(Effect.provideService(QueueClient, fenced)),
        {
          remoteChecks: "unavailable",
          thisServer: "running",
          queueUnavailable: "restart",
        },
      );
      assert.strictEqual((yield* health([pin]))?.remoteChecks, "ready");
      yield* checkedIn(now - 61_000);
      assert.strictEqual((yield* health([pin]))?.remoteChecks, "unavailable");
      yield* checkedIn(now);
      yield* rpc.drainWorker({ workerId: worker.worker.workerId }, op);
      assert.strictEqual((yield* health([pin]))?.remoteChecks, "unavailable");
      yield* rpc.resumeWorker({ workerId: worker.worker.workerId }, op);
      assert.strictEqual((yield* health([pin]))?.remoteChecks, "ready");
      assert.strictEqual((yield* health([pin, pin]))?.remoteChecks, "unavailable");

      const local = yield* rpc.enrollWorker(
        {
          workerId: LOCAL_COORDINATOR_WORKER_ID,
          hostName: "local-coordinator",
          os: "macos",
          capabilities: ["headless.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 8,
        },
        op,
      );
      const lease = yield* leases.acquire({
        workerId: local.worker.workerId,
        projectId,
        requestId: FactoryRequestId.make("req"),
        runId: FactoryRunId.make("run"),
        stepId: FactoryStepId.make("step"),
        attemptId: FactoryAttemptId.make("att"),
        slotId: SlotId.make("slot"),
        poolKind: "headless",
        emitterId: FactoryEmitterId.make("emit"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 60_000,
      });
      yield* rpc.drainWorker({ workerId: local.worker.workerId }, op);
      // Its running step still finishes; nothing new starts.
      assert.strictEqual((yield* health([]))?.thisServer, "draining");
      yield* leases.release({ ...lease });
      assert.strictEqual((yield* health([]))?.thisServer, "paused");
      yield* rpc.resumeWorker({ workerId: local.worker.workerId }, op);
      assert.strictEqual((yield* health([]))?.thisServer, "running");
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("says which paused worker holds queued remote jobs and until when", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    yield* runRolesMigrations();
    yield* runAuthoringMigrations();
    yield* distributedMigration;
    yield* reviewMigration;
    yield* distributedReasonMigration;
    yield* checkNotRunMigration;
    const sql = yield* SqlClient.SqlClient;
    const roles = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;
    const projectId = ProjectId.make("alpha");
    yield* roles.registerPrincipal({
      actorId: SteeringAuthorId.make("reader"),
      subject: "reader",
      displayName: "PM",
    });
    yield* roles.setRole({ projectId, actorId: SteeringAuthorId.make("reader"), role: "pm" });
    yield* roles.registerPrincipal({
      actorId: SteeringAuthorId.make("op"),
      subject: "op",
      displayName: "Op",
      globalOperator: true,
    });
    const op = { subject: "op", scopes: [AuthOrchestrationOperateScope] } as const;
    const enroll = (workerId: string, capabilities: Array<string>) =>
      rpc.enrollWorker(
        {
          workerId: WorkerId.make(workerId),
          hostName: `${workerId}.local`,
          os: "macos",
          labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
          allowedProjectIds: [projectId],
          capabilities,
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        },
        op,
      );
    yield* enroll("mac-01", ["lint", "e2e"]);
    yield* enroll("linux-01", ["e2e"]);
    yield* sql`UPDATE factory_fleet_workers SET last_check_in_at_ms = ${yield* Clock.currentTimeMillis}`;
    const job = {
      projectId: "alpha",
      actionId: "test",
      version: 1,
      contentSha256: "a".repeat(64),
      requestId: "request",
      runId: "run",
      revision: "b".repeat(40),
    };
    const check = (jobId: string, capability: string, projectId = "alpha") =>
      JobStore.enqueue({ ...job, projectId, jobId, stepId: jobId, capability, timeoutMs: 60_000 });
    const agent = (jobId: string, workerId: string) =>
      JobStore.enqueueReview(
        {
          ...job,
          jobId,
          stepId: jobId,
          capability: "lint",
          actionId: "build.codex",
          timeoutMs: 30_000,
        },
        { workerId, model: "gpt-5", prompt: "Build it." },
      );
    yield* agent("pinned", "mac-01");
    yield* check("lint", "lint");
    yield* check("e2e", "e2e");
    yield* check("beta-lint", "lint", "beta");
    yield* agent("other-pin", "linux-01");
    const held = rpc
      .listWorkers({ projectId }, { subject: "reader", scopes: [] })
      .pipe(Effect.map((result) => result.health?.held));
    assert.isUndefined(yield* held);

    yield* rpc.drainWorker({ workerId: WorkerId.make("mac-01") }, op);
    const pinned = yield* JobStore.status("pinned");
    // The lint check has no other worker, and the agent step may only run on mac-01.
    assert.deepStrictEqual(yield* held, [
      { workerId: "mac-01", jobs: 2, untilMs: pinned!.createdAtMs + 30_000 },
    ]);
    yield* rpc.resumeWorker({ workerId: WorkerId.make("mac-01") }, op);
    assert.isUndefined(yield* held);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("tells a check registrar whether the project repository is confirmed", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    yield* runRolesMigrations();
    yield* runAuthoringMigrations();
    const roles = yield* ProjectRoleStore.ProjectRoleStore;
    const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;
    yield* roles.registerPrincipal({
      actorId: SteeringAuthorId.make("op"),
      subject: "op",
      displayName: "Op",
      globalOperator: true,
    });
    const confirmed = (repos?: Record<string, string>) =>
      rpc
        .listWorkers(
          { projectId: ProjectId.make("alpha") },
          { subject: "op", scopes: [AuthOrchestrationOperateScope] },
        )
        .pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown(
              repos ? { T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify(repos) } : {},
            ),
          ),
          Effect.map((result) => result.repositoryConfirmed),
        );
    // Registration reads the committed script from this checkout, so say so before the owner types.
    assert.strictEqual(yield* confirmed(), false);
    assert.strictEqual(yield* confirmed({ beta: "/srv/beta" }), false);
    assert.strictEqual(yield* confirmed({ alpha: "/srv/alpha" }), true);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "checks only this server's private address on demand and rechecks before every code",
  () =>
    Effect.gen(function* () {
      yield* runFleetMigrations();
      yield* runRolesMigrations();
      const roles = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* FleetRegistryRpc.FleetRegistryRpc;
      const projectId = ProjectId.make("shop");
      const actorId = SteeringAuthorId.make("operator");
      const session = { subject: "operator", scopes: [AuthOrchestrationOperateScope] };
      const startup = {
        subject: INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
        scopes: AuthAdministrativeClientScopes,
      };
      const port = yield* ProjectRolePort;
      assert.isTrue(yield* canManageServerSetup(startup, port.resolveActor));
      assert.isFalse(yield* canManageServerSetup({ ...startup, scopes: [] }, port.resolveActor));
      yield* roles.registerPrincipal({
        actorId,
        subject: session.subject,
        displayName: "Operator",
      });
      yield* roles.setRole({ projectId, actorId, role: "operator" });
      assert.isFalse(yield* canManageServerSetup(startup, port.resolveActor));
      const admin = { ...startup, subject: session.subject };
      assert.isFalse(yield* canManageServerSetup(admin, port.resolveActor));
      assert.isTrue(
        yield* canManageServerSetup(admin, () =>
          Effect.succeedSome({
            actorId,
            displayName: "Operator",
            globalOperator: true,
            rolesByProject: {},
          }),
        ),
      );
      const name = "shop.example.ts.net";
      const expectedWorkerAddress = "https://" + name + ":9443";
      const self = { DNSName: name + ".", CapMap: { https: null } };
      let status: object = { BackendState: "NeedsLogin" };
      let routes: {
        Web?: Record<string, { Handlers: Record<string, { Proxy: string }> }>;
        TCP?: object;
        AllowFunnel?: object;
        Foreground?: object;
      } = {};
      let id = "wrong";
      const offline = new Set<string>();
      const probes: string[] = [];
      let calls = 0;
      const changes: string[] = [];
      const publishing = yield* Deferred.make<void>();
      let delayPublish = false;
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
        const read = command.args[0] === "status";
        if (read || command.args[1] === "status") {
          assert.deepEqual(
            command.args,
            read ? ["status", "--json"] : ["serve", "status", "--json"],
          );
        } else {
          const line = command.args.join(" ");
          changes.push(line);
          if (line === "serve --bg --https=9443 http://127.0.0.1:4100") {
            if (delayPublish)
              return Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Effect.never));
            routes = {
              Web: { [name + ":9443"]: { Handlers: { "/": { Proxy: "http://127.0.0.1:4100" } } } },
            };
          } else {
            assert.equal(line, "serve --https=9443 --set-path=/ off");
            const handlers = routes.Web?.[name + ":9443"]?.Handlers;
            assert.isDefined(handlers?.["/"]);
            if (handlers) delete handlers["/"];
            if (!handlers || Object.keys(handlers).length === 0) routes = {};
          }
        }
        calls++;
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stderr: Stream.empty,
            all: Stream.empty,
            stdout: Stream.make(new TextEncoder().encode(JSON.stringify(read ? status : routes))),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });
      const config = yield* ServerConfig;
      yield* Effect.gen(function* () {
        const check = rpc
          .listWorkers({ projectId, checkWorkerAddress: true }, session)
          .pipe(Effect.map((result) => result.workerAddress));
        const normal = yield* rpc.listWorkers({ projectId, useCoordinatorCheckout: true }, session);
        assert.include(normal.workerPairCommand ?? "", "--base-dir");
        assert.isUndefined(normal.workerAddress);
        assert.isTrue(
          yield* Effect.isFailure(
            rpc.listWorkers({ projectId, checkWorkerAddress: true }, { ...session, scopes: [] }),
          ),
        );
        assert.isTrue(
          yield* Effect.isFailure(
            rpc.listWorkers(
              { projectId: ProjectId.make("other"), checkWorkerAddress: true },
              session,
            ),
          ),
        );
        assert.equal(
          yield* check.pipe(
            Effect.provide(
              ManagedPolicy.layerTest({
                schemaVersion: 1,
                organization: "Fixture",
                limits: { clients: ["local-browser"] },
              }),
            ),
          ),
          "policy",
        );
        assert.deepEqual(
          yield* workerServe("publish").pipe(
            Effect.provide(
              ManagedPolicy.layerTest({
                schemaVersion: 1,
                organization: "Fixture",
                limits: { clients: ["local-browser"] },
              }),
            ),
          ),
          { address: "policy" },
        );
        assert.equal(calls, 0);
        assert.deepEqual(yield* workerServe("publish"), { address: "login" });
        assert.equal(yield* check, "unavailable");
        status = { BackendState: "Running", Self: { ...self, CapMap: {} } };
        assert.deepEqual(yield* workerServe("publish"), {
          address: "disabled",
          addressOwned: false,
        });
        assert.equal(yield* check, "disabled");
        status = { BackendState: "Running", Self: { CapMap: { https: null } } };
        assert.equal(yield* check, "disabled");
        status = { BackendState: "Running", Self: self };
        assert.equal(yield* check, "missing");
        const route = (proxy: string, mount = "/") => ({
          Web: {
            ["other.example.ts.net:443"]: { Handlers: { "/": { Proxy: "http://127.0.0.1:4100" } } },
            [name + ":9443"]: { Handlers: { [mount]: { Proxy: proxy } } },
          },
        });
        routes = route("http://127.0.0.1:4100", "/sub");
        assert.equal(yield* check, "missing");
        const site = (proxy: string) => ({ Handlers: { "/": { Proxy: proxy } } });
        routes = { Web: { [name + ":443"]: site("http://127.0.0.1:4101") } };
        assert.equal(yield* check, "missing");
        assert.deepEqual(probes, []);
        routes = {
          Web: {
            [name + ":443"]: {
              Handlers: {
                "/": { Proxy: "4100" },
                "/api": { Proxy: "4101" },
              },
            },
          },
        };
        assert.equal(yield* check, "different");
        assert.deepEqual(probes, []);
        routes = route("http://127.0.0.1:4100");
        assert.equal(yield* check, "different");
        const request = yield* decodeEnrollment({
          oneTimeSetup: true,
          hostName: "desk",
          os: "macos",
          labels: { dispatch: "distributed" },
          allowedProjectIds: [projectId],
          capabilities: ["node.build"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
          expectedWorkerAddress,
        });
        assert.isTrue(yield* Effect.isFailure(rpc.enrollWorker(request, session)));
        assert.lengthOf((yield* rpc.listWorkers({ projectId }, session)).workers, 0);
        id = "shop";
        offline.add(expectedWorkerAddress);
        assert.equal(yield* check, "starting");
        assert.isTrue(yield* Effect.isFailure(rpc.enrollWorker(request, session)));
        assert.lengthOf((yield* rpc.listWorkers({ projectId }, session)).workers, 0);
        offline.clear();
        routes = route("http://localhost:4100/");
        assert.deepEqual(yield* check, { origin: expectedWorkerAddress });
        const preferred = "https://" + name + ":8443";
        const lowest = "https://" + name;
        routes = {
          Web: {
            [name + ":9443"]: site("4100"),
            [name + ":443"]: site("http://localhost:4100"),
            [name + ":8443"]: site("4100"),
          },
        };
        probes.length = 0;
        assert.deepEqual(yield* check, { origin: preferred });
        assert.deepEqual(probes, [preferred]);
        offline.add(preferred);
        probes.length = 0;
        assert.deepEqual(yield* check, { origin: lowest });
        assert.deepEqual(probes, [preferred, lowest]);
        offline.add(lowest);
        assert.deepEqual(yield* check, { origin: expectedWorkerAddress });
        offline.clear();
        probes.length = 0;
        const issued = yield* rpc.enrollWorker(request, session);
        assert.deepEqual(probes, [expectedWorkerAddress]);
        assert.equal(issued.verifiedWorkerAddress, expectedWorkerAddress);
        const replacement = { workerId: issued.worker.workerId, expectedWorkerAddress };
        id = "wrong";
        assert.isTrue(yield* Effect.isFailure(rpc.reissueWorkerSetup(replacement, session)));
        id = "shop";
        assert.equal(
          (yield* rpc.reissueWorkerSetup(replacement, session)).verifiedWorkerAddress,
          expectedWorkerAddress,
        );

        assert.deepEqual(changes, []);
        routes = route("http://127.0.0.1:4100");
        assert.deepEqual(yield* workerServe("remove"), {
          address: { origin: expectedWorkerAddress },
          addressOwned: false,
        });
        for (routes of [
          route("http://127.0.0.1:4101"),
          route("4101", "/other"),
          { TCP: { "9443": { TCPForward: "localhost:4101" } } },
          { AllowFunnel: { [name + ":9443"]: true } },
        ]) {
          assert.deepEqual(yield* workerServe("publish"), { address: "occupied" });
        }
        routes = {};
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* acquireServeLock(config.baseDir);
            assert.deepEqual(yield* workerServe("publish"), { address: "busy" });
          }),
        );
        assert.deepEqual(changes, []);
        offline.add(expectedWorkerAddress);
        assert.deepEqual(yield* workerServe("publish"), {
          address: "starting",
          addressOwned: true,
        });
        offline.clear();
        assert.deepEqual(yield* workerServe("publish"), {
          address: { origin: expectedWorkerAddress },
          addressOwned: true,
        });
        const published = routes;
        for (const conflict of [
          { AllowFunnel: { [name + ":9443"]: true } },
          { Foreground: { session: { TCP: { "9443": { HTTPS: true } } } } },
        ]) {
          routes = { ...published, ...conflict };
          assert.deepEqual(yield* workerServe("inspect"), { address: "occupied" });
          assert.deepEqual(yield* workerServe("remove"), { address: "occupied" });
          routes = published;
          assert.deepEqual(yield* workerServe("inspect"), {
            address: { origin: expectedWorkerAddress },
            addressOwned: true,
          });
        }
        assert.lengthOf(changes, 1);
        assert.deepEqual(
          yield* workerServe("inspect").pipe(
            Effect.provideService(ServerConfig, {
              ...config,
              port: 4101,
              tailscaleServePort: 9443,
            }),
          ),
          { address: "stale", addressOwned: true },
        );
        routes = route("http://127.0.0.1:4101");
        assert.deepEqual(yield* workerServe("remove"), { address: "stale" });
        assert.lengthOf(changes, 1);
        routes = {};
        yield* workerServe("publish");
        assert.deepEqual(yield* workerServe("remove"), { address: "missing" });
        assert.lengthOf(changes, 3);
        const file = (yield* Path.Path).join(config.stateDir, "worker-address.json");
        const fs = yield* FileSystem.FileSystem;
        for (const contents of [
          "{",
          '{"environmentId":"other","name":"shop.example.ts.net","port":9443,"proxy":"http://127.0.0.1:4100"}',
          '{"environmentId":"shop","name":"previous.example.ts.net","port":9443,"proxy":"http://127.0.0.1:4100"}',
        ]) {
          yield* fs.writeFileString(file, contents);
          routes = route("http://127.0.0.1:4100");
          const before = changes.length;
          assert.deepEqual(yield* workerServe("remove"), {
            address: { origin: expectedWorkerAddress },
            addressOwned: false,
          });
          assert.lengthOf(changes, before);
          routes = {};
          assert.deepEqual(yield* workerServe("publish"), {
            address: { origin: expectedWorkerAddress },
            addressOwned: true,
          });
          const handlers = routes.Web?.[name + ":9443"]?.Handlers;
          if (!handlers) return yield* Effect.die("No published route");
          handlers["/other"] = { Proxy: "http://127.0.0.1:4200" };
          const policy = ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Fixture",
            limits: { clients: ["local-browser"] },
          });
          assert.deepEqual(yield* workerServe("inspect").pipe(Effect.provide(policy)), {
            address: "policy",
            addressOwned: true,
          });
          assert.deepEqual(yield* workerServe("remove").pipe(Effect.provide(policy)), {
            address: "missing",
          });
          assert.deepEqual(routes.Web?.[name + ":9443"]?.Handlers, {
            "/other": { Proxy: "http://127.0.0.1:4200" },
          });
        }
        routes = {};
        delayPublish = true;
        const pending = yield* workerServe("publish").pipe(Effect.forkChild);
        yield* Deferred.await(publishing);
        yield* TestClock.adjust("11 seconds");
        assert.deepEqual(yield* Fiber.join(pending), { address: "unavailable" });
        assert.deepEqual(yield* workerServe("inspect"), {
          address: "missing",
          addressOwned: false,
        });
        routes = route("http://127.0.0.1:4100");
        assert.deepEqual(yield* workerServe("inspect"), {
          address: { origin: expectedWorkerAddress },
          addressOwned: true,
        });
        assert.deepEqual(yield* workerServe("remove"), { address: "missing" });
      }).pipe(
        Effect.provideService(ServerConfig, { ...config, port: 4100, tailscaleServePort: 9443 }),
        Effect.provideService(ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("shop")),
          getDescriptor: Effect.die("unexpected"),
        }),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FetchHttpClient.Fetch, async (input) => {
          const url = new URL(String(input));
          assert.equal(url.pathname, "/.well-known/t3/environment");
          assert.equal(url.hostname, name);
          probes.push(url.origin);
          if (offline.has(url.origin)) throw new TypeError("No connection");
          return Response.json({
            environmentId: id,
            label: "Shop",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.1",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            capabilities: { repositoryIdentity: true },
          });
        }),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makeTestLayer(),
          ManagedPolicy.layerTest(),
          FetchHttpClient.layer,
          ServerConfig.layerTest(".", { prefix: "worker-address-" }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);
