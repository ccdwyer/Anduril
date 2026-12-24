import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { makeFakeProjectRoleStore, makeFakeWorkerRegistry } from "../fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { SchedulerPort } from "./SchedulerPort.ts";
import { WorkerRegistryPort } from "../registry/WorkerRegistryPort.ts";
import { LeasePort } from "../leases/LeasePort.ts";
import * as JobStore from "../../distributed/JobStore.ts";
import { distributedMigration } from "../../distributed/Migration.ts";
import { reviewMigration } from "../../distributed/ReviewMigration.ts";
import * as LeaseStore from "../leases/LeaseStore.ts";
import { runFleetMigrations } from "../registry/FleetMigrations.ts";
import * as FleetScheduler from "./FleetScheduler.ts";
import { runSchedulerMigrations } from "./SchedulerMigrations.ts";
import * as SchedulerRpc from "./SchedulerRpc.ts";

const PROJECT_ALPHA = ProjectId.make("proj:alpha");
const PROJECT_BETA = ProjectId.make("proj:beta");
const REQ_ALPHA = FactoryRequestId.make("req:alpha-1");
const REQ_BETA = FactoryRequestId.make("req:beta-1");
const RUN_1 = FactoryRunId.make("run:1");
const STEP_1 = FactoryStepId.make("step:1");

const ALICE = SteeringAuthorId.make("pm-alice");
const BOB = SteeringAuthorId.make("pm-bob");
const ALICE_SESSION = { subject: ALICE, scopes: [AuthOrchestrationReadScope] };
const BOB_SESSION = { subject: BOB, scopes: [AuthOrchestrationReadScope] };
const MCP_SESSION = { subject: MCP_CLIENT_SUBJECT, scopes: [AuthOrchestrationReadScope] };

const makeRpcTestEnv = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const fakeRegistry = makeFakeWorkerRegistry();
  const fakeRoles = makeFakeProjectRoleStore();
  const registryLayer = Layer.succeed(WorkerRegistryPort, fakeRegistry.service);
  const restricted = new Set<ProjectId>();
  const rolesLayer = Layer.succeed(
    ProjectRolePort,
    ProjectRolePort.of({
      ...fakeRoles.service,
      canAccessProject: (check) =>
        restricted.has(check.projectId)
          ? Effect.succeed(false)
          : fakeRoles.service.canAccessProject(check),
    }),
  );

  const schedLayer = FleetScheduler.liveLayer.pipe(
    Layer.provideMerge(Layer.mergeAll(sqlite, registryLayer)),
  );
  const rpcLayer = SchedulerRpc.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(schedLayer, rolesLayer)),
  );

  return { fakeRoles, restricted, layer: rpcLayer };
};

describe("SchedulerRpc", () => {
  it.effect("counts live distributed capacity without offering it to ordinary placements", () => {
    const env = makeRpcTestEnv();
    return Effect.gen(function* () {
      yield* runSchedulerMigrations();
      yield* distributedMigration;
      yield* reviewMigration;
      const registry = yield* WorkerRegistryPort;
      const scheduler = yield* SchedulerPort;
      const roles = yield* ProjectRolePort;
      const rpc = yield* SchedulerRpc.SchedulerRpc;
      env.fakeRoles.registerPrincipal({ subject: ALICE, actorId: ALICE, displayName: "Alice PM" });
      yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: ALICE, role: "pm" });
      const totals = rpc
        .getSchedulerState({}, ALICE_SESSION)
        .pipe(Effect.map((state) => [state.headlessOccupied, state.headlessTotal]));
      const enroll = (id: string, ...projects: ProjectId[]) =>
        registry.enroll({
          workerId: WorkerId.make(id),
          hostName: id,
          os: "macos",
          labels: { dispatch: "distributed" },
          allowedProjectIds: projects,
          capabilities: ["node.build"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
      const first = yield* enroll("first", PROJECT_ALPHA, PROJECT_BETA);
      const second = yield* enroll("second", PROJECT_ALPHA);
      const privateHost = yield* enroll("private", PROJECT_BETA);
      assert.deepStrictEqual(yield* totals, [0, 0]);
      for (const { worker, enrollmentToken } of [first, second, privateHost]) {
        yield* registry.checkIn({
          workerId: worker.workerId,
          bearerToken: enrollmentToken,
          checkedInAtMs: 0,
        });
      }
      assert.deepStrictEqual(yield* totals, [0, 2]);
      assert.deepStrictEqual(yield* scheduler.listSlots({}), []);
      const action = {
        projectId: PROJECT_ALPHA,
        actionId: "check",
        version: 1,
        contentSha256: "a".repeat(64),
      };
      yield* JobStore.enqueue({
        ...action,
        jobId: "check",
        requestId: REQ_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        revision: "b".repeat(40),
        capability: "node.build",
        timeoutMs: 60000,
      });
      assert.isNotNull(
        yield* JobStore.claim({
          workerId: first.worker.workerId,
          slots: 1,
          actions: [{ ...action, capabilities: ["node.build"] }],
        }),
      );
      assert.deepStrictEqual(yield* totals, [1, 2]);
      yield* registry.drain(first.worker.workerId);
      yield* registry.revoke(second.worker.workerId, "Retire");
      assert.deepStrictEqual(yield* totals, [1, 1]);
      const projectState = rpc.getSchedulerState({ projectId: PROJECT_ALPHA }, ALICE_SESSION);
      assert.deepStrictEqual((yield* projectState).projectCheckLeases, [
        { workerId: first.worker.workerId, count: 1, nextExpiryAtMs: 30_000 },
      ]);
      assert.notProperty(yield* rpc.getSchedulerState({}, ALICE_SESSION), "projectCheckLeases");
      env.fakeRoles.registerPrincipal({ subject: BOB, actorId: BOB, displayName: "Bob PM" });
      yield* roles.setRole({ projectId: PROJECT_BETA, actorId: BOB, role: "pm" });
      const betaState = yield* rpc.getSchedulerState({ projectId: PROJECT_BETA }, BOB_SESSION);
      assert.deepStrictEqual(betaState.projectCheckLeases, []);
      yield* TestClock.adjust(30_000);
      assert.deepStrictEqual(yield* totals, [0, 0]);
      assert.deepStrictEqual((yield* projectState).projectCheckLeases, []);
      const third = yield* enroll("third", PROJECT_ALPHA);
      yield* registry.checkIn({
        workerId: third.worker.workerId,
        bearerToken: third.enrollmentToken,
        checkedInAtMs: 30000,
      });
      assert.deepStrictEqual(yield* totals, [0, 1]);
      yield* TestClock.adjust(60_001);
      assert.deepStrictEqual(yield* totals, [0, 0]);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("shows local work as busy capacity in queue reasons and fleet totals", () => {
    const env = makeRpcTestEnv();
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      yield* runSchedulerMigrations();
      const registry = yield* WorkerRegistryPort;
      const scheduler = yield* SchedulerPort;
      const roles = yield* ProjectRolePort;
      const rpc = yield* SchedulerRpc.SchedulerRpc;
      const leases = yield* LeasePort;
      env.fakeRoles.registerPrincipal({ subject: ALICE, actorId: ALICE, displayName: "Alice PM" });
      yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: ALICE, role: "pm" });
      const workerId = WorkerId.make("local");
      const enrolled = yield* registry.enroll({
        workerId,
        hostName: "local.test",
        os: "linux",
        capabilities: ["os.linux"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 1,
      });
      yield* registry.checkIn({
        workerId,
        bearerToken: enrolled.enrollmentToken,
        checkedInAtMs: 0,
      });
      const lease = yield* leases.acquire({
        workerId,
        requestId: REQ_BETA,
        projectId: PROJECT_BETA,
        runId: RUN_1,
        stepId: STEP_1,
        slotId: SlotId.make("verify:local"),
        poolKind: "headless",
        slotPolicy: "exclusive",
        attemptId: FactoryAttemptId.make("a"),
        emitterId: FactoryEmitterId.make("e"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 30_000,
      });
      yield* scheduler.requestSlot({
        requestId: REQ_ALPHA,
        projectId: PROJECT_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        requiredPool: "headless",
        requiredCapabilities: ["os.linux"],
      });
      const state = rpc.getSchedulerState({ projectId: PROJECT_ALPHA }, ALICE_SESSION);
      const busy = yield* state;
      assert.deepStrictEqual(
        [
          busy.headlessOccupied,
          busy.headlessTotal,
          busy.queues[0]?.occupiedCount,
          busy.queues[0]?.totalMatchingSlots,
        ],
        [1, 1, 1, 1],
      );
      assert.notInclude(JSON.stringify(busy), REQ_BETA);
      assert.deepStrictEqual(yield* scheduler.listSlots({ occupiedOnly: true }), []);
      yield* leases.release(lease);
      const free = yield* state;
      assert.deepStrictEqual([free.headlessOccupied, free.headlessTotal], [0, 1]);
    }).pipe(Effect.provide(LeaseStore.layer.pipe(Layer.provideMerge(env.layer))));
  });

  it.effect("reports queues and occupancy from one snapshot during assignment", () => {
    const env = makeRpcTestEnv();
    return Effect.gen(function* () {
      yield* runSchedulerMigrations();
      const sql = yield* SqlClient.SqlClient;
      const registry = yield* WorkerRegistryPort;
      const scheduler = yield* SchedulerPort;
      const roles = yield* ProjectRolePort;
      const rpc = yield* SchedulerRpc.SchedulerRpc;
      env.fakeRoles.registerPrincipal({ subject: ALICE, actorId: ALICE, displayName: "Alice PM" });
      yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: ALICE, role: "pm" });
      const request = {
        requestId: REQ_ALPHA,
        projectId: PROJECT_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        requiredPool: "headless",
        requiredCapabilities: ["os.linux"],
      } as const;
      assert.strictEqual((yield* scheduler.requestSlot(request))._tag, "Queued");
      const workerId = WorkerId.make("one");
      const enrollment = yield* registry.enroll({
        workerId,
        hostName: "one.local",
        os: "linux",
        capabilities: ["os.linux"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 1,
      });
      yield* registry.checkIn({
        workerId,
        bearerToken: enrollment.enrollmentToken,
        checkedInAtMs: 0,
      });
      const locked = yield* Deferred.make<void>();
      const unlock = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(unlock))),
        ),
      );
      yield* Deferred.await(locked);
      const reading = yield* Effect.forkChild(
        rpc.getSchedulerState({ projectId: PROJECT_ALPHA }, ALICE_SESSION),
        { startImmediately: true },
      );
      const assigning = yield* Effect.forkChild(scheduler.requestSlot(request), {
        startImmediately: true,
      });
      yield* Deferred.succeed(unlock, undefined);
      yield* Fiber.join(holder);
      assert.strictEqual((yield* Fiber.join(assigning))._tag, "Assigned");
      const snapshot = yield* Fiber.join(reading);
      assert.lengthOf(snapshot.queues, 1);
      assert.strictEqual(snapshot.headlessOccupied, 0);
      assert.strictEqual(snapshot.headlessTotal, 1);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect(
    "returns live pool occupancy, project-scoped queues, and request placement with multi-PM ACL enforcement",
    () => {
      const env = makeRpcTestEnv();
      return Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const roles = yield* ProjectRolePort;
        const rpc = yield* SchedulerRpc.SchedulerRpc;

        // Register two PMs on separate projects.
        env.fakeRoles.registerPrincipal({
          subject: ALICE,
          actorId: ALICE,
          displayName: "Alice PM",
        });
        env.fakeRoles.registerPrincipal({
          subject: BOB,
          actorId: BOB,
          displayName: "Bob PM",
        });
        yield* roles.setRole({ projectId: PROJECT_ALPHA, actorId: ALICE, role: "pm" });
        yield* roles.setRole({ projectId: PROJECT_BETA, actorId: BOB, role: "pm" });
        yield* roles.bindRequestProject(REQ_ALPHA, PROJECT_ALPHA);
        yield* roles.bindRequestProject(REQ_BETA, PROJECT_BETA);

        // Enroll 1 Mac worker (1 interactive, 2 headless).
        const mac = yield* registry.enroll({
          workerId: WorkerId.make("mac-runner-01"),
          hostName: TrimmedNonEmptyString.make("mac-runner-01.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator", "node.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 2,
        });
        yield* registry.checkIn({
          workerId: mac.worker.workerId,
          bearerToken: mac.enrollmentToken,
          checkedInAtMs: 0,
        });

        // Assign REQ_ALPHA to the single interactive slot; queue REQ_BETA behind it.
        const a1 = yield* scheduler.requestSlot({
          requestId: REQ_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 1_000,
        });
        assert.strictEqual(a1._tag, "Assigned");

        const qBeta = yield* scheduler.requestSlot({
          requestId: REQ_BETA,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_BETA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 1_100,
        });
        assert.strictEqual(qBeta._tag, "Queued");

        // Alice sees slot occupancy and ZERO queues from Bob's project.
        const aliceState = yield* rpc.getSchedulerState({}, ALICE_SESSION);
        assert.strictEqual(aliceState.interactiveOccupied, 1);
        assert.strictEqual(aliceState.interactiveTotal, 1);
        assert.strictEqual(aliceState.headlessOccupied, 0);
        assert.strictEqual(aliceState.headlessTotal, 2);
        assert.strictEqual(aliceState.queues.length, 0);

        // Bob sees his own queued request when querying unfiltered or for PROJECT_BETA.
        const bobState = yield* rpc.getSchedulerState({ projectId: PROJECT_BETA }, BOB_SESSION);
        assert.strictEqual(bobState.queues.length, 1);
        assert.strictEqual(bobState.queues[0]?.requestId, REQ_BETA);

        // Alice is denied explicit access to PROJECT_BETA scheduler state.
        const aliceDeniedState = yield* Effect.flip(
          rpc.getSchedulerState({ projectId: PROJECT_BETA }, ALICE_SESSION),
        );
        assert.strictEqual(aliceDeniedState.reason, "not_permitted");

        // Alice can inspect REQ_ALPHA placement, but NOT REQ_BETA placement.
        const alphaPlacement = yield* rpc.getRequestPlacement(
          { requestId: REQ_ALPHA },
          ALICE_SESSION,
        );
        assert.isNotNull(alphaPlacement.placement);
        assert.strictEqual(
          alphaPlacement.placement?.activeWorkerId,
          WorkerId.make("mac-runner-01"),
        );

        const aliceDeniedBeta = yield* Effect.flip(
          rpc.getRequestPlacement({ requestId: REQ_BETA }, ALICE_SESSION),
        );
        assert.strictEqual(aliceDeniedBeta.reason, "not_permitted");

        // Bob can inspect REQ_BETA placement (shows queue wait).
        const bobPlacement = yield* rpc.getRequestPlacement({ requestId: REQ_BETA }, BOB_SESSION);
        assert.isNotNull(bobPlacement.placement?.queueWait);
        assert.strictEqual(
          bobPlacement.placement?.queueWait?.waitingReason,
          "Waiting for an iOS simulator. The Mac slot is occupied.",
        );

        // Unfiltered totals count shared capacity and authorized dedicated workers only.
        const beta = yield* registry.enroll({
          workerId: WorkerId.make("beta-private"),
          hostName: TrimmedNonEmptyString.make("beta.local"),
          os: "linux",
          capabilities: ["node.build"],
          allowedProjectIds: [PROJECT_BETA],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 3,
        });
        yield* registry.checkIn({
          workerId: beta.worker.workerId,
          bearerToken: beta.enrollmentToken,
          checkedInAtMs: 0,
        });
        assert.strictEqual((yield* rpc.getSchedulerState({}, BOB_SESSION)).headlessTotal, 5);
        assert.strictEqual((yield* rpc.getSchedulerState({}, ALICE_SESSION)).headlessTotal, 2);
        env.restricted.add(PROJECT_BETA);
        const restricted = yield* rpc.getSchedulerState({}, BOB_SESSION);
        assert.deepStrictEqual(restricted.queues, []);
        assert.strictEqual(restricted.headlessTotal, 0);
        assert.strictEqual(restricted.interactiveOccupied, 0);
        assert.strictEqual(
          (yield* Effect.flip(rpc.getRequestPlacement({ requestId: REQ_BETA }, BOB_SESSION)))
            .reason,
          "not_permitted",
        );
        env.restricted.clear();

        yield* registry.drain(WorkerId.make("mac-runner-01"));
        const draining = yield* rpc.getSchedulerState({ projectId: PROJECT_ALPHA }, ALICE_SESSION);
        assert.strictEqual(draining.interactiveOccupied, 1);
        assert.strictEqual(draining.interactiveTotal, 1);
        assert.strictEqual(draining.headlessTotal, 0);
        yield* registry.revoke(WorkerId.make("beta-private"), "Retire test runner");
        assert.strictEqual((yield* rpc.getSchedulerState({}, BOB_SESSION)).headlessTotal, 0);

        // A stale placement must not authorize access to a differently bound request.
        yield* roles.bindRequestProject(REQ_BETA, PROJECT_ALPHA);
        for (const session of [ALICE_SESSION, BOB_SESSION]) {
          assert.strictEqual(
            (yield* Effect.flip(rpc.getRequestPlacement({ requestId: REQ_BETA }, session))).reason,
            "not_permitted",
          );
        }

        // MCP client session is rejected.
        const mcpDenied = yield* Effect.flip(rpc.getSchedulerState({}, MCP_SESSION));
        assert.strictEqual(mcpDenied.reason, "not_permitted");
      }).pipe(Effect.provide(env.layer));
    },
  );
});
