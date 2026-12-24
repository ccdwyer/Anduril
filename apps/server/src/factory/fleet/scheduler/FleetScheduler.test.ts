import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterId,
  FactoryEmitterEpoch,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SchedulerQueueState, SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as FactoryCoordinator from "../../FactoryCoordinator.ts";
import { runFactoryMigrations } from "../../FactoryMigrations.ts";
import { makeFakeWorkerRegistry } from "../fakes/FakeFleetPorts.ts";
import { LeasePort } from "../leases/LeasePort.ts";
import { SchedulerPort } from "./SchedulerPort.ts";
import { type EnrollWorkerInput, WorkerRegistryPort } from "../registry/WorkerRegistryPort.ts";
import { makeFakeHarnessCapabilityPolicyPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { HarnessCapabilityPolicyPort } from "../../providers/HarnessCapabilityPolicyPort.ts";
import * as LeaseStore from "../leases/LeaseStore.ts";
import * as WorkerRegistry from "../registry/WorkerRegistry.ts";
import { runFleetMigrations } from "../registry/FleetMigrations.ts";
import * as AffinityPolicy from "./AffinityPolicy.ts";
import * as FleetScheduler from "./FleetScheduler.ts";
import { runSchedulerMigrations } from "./SchedulerMigrations.ts";
import * as SlotPoolManager from "./SlotPoolManager.ts";

const PROJECT_ALPHA = ProjectId.make("proj:alpha");
const PROJECT_BETA = ProjectId.make("proj:beta");
const REQ_1 = FactoryRequestId.make("req:1");
const REQ_2 = FactoryRequestId.make("req:2");
const REQ_3 = FactoryRequestId.make("req:3");
const RUN_1 = FactoryRunId.make("run:1");
const RUN_2 = FactoryRunId.make("run:2");
const STEP_1 = FactoryStepId.make("step:1");
const STEP_2 = FactoryStepId.make("step:2");
const encodeQueue = Schema.encodeEffect(Schema.Array(SchedulerQueueState));

const enrollAndCheckIn = Effect.fn("test.enrollAndCheckIn")(function* (
  registry: WorkerRegistryPort["Service"],
  input: EnrollWorkerInput,
  checkedInAtMs = 0,
) {
  const enrolled = yield* registry.enroll(input);
  yield* registry.checkIn({
    workerId: enrolled.worker.workerId,
    bearerToken: enrolled.enrollmentToken,
    checkedInAtMs,
  });
  return enrolled;
});

const makeTestEnv = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const fakeRegistry = makeFakeWorkerRegistry();
  const registryLayer = Layer.succeed(WorkerRegistryPort, fakeRegistry.service);
  const baseDeps = Layer.mergeAll(sqlite, registryLayer);
  const schedLayer = FleetScheduler.liveLayer.pipe(Layer.provideMerge(baseDeps));
  return { fakeRegistry, layer: schedLayer };
};

const makeTestEnvWithCoordinator = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const fakeRegistry = makeFakeWorkerRegistry();
  const registryLayer = Layer.succeed(WorkerRegistryPort, fakeRegistry.service);
  const coordLayer = FactoryCoordinator.layer.pipe(Layer.provideMerge(sqlite));
  const poolAndAffinity = Layer.mergeAll(SlotPoolManager.layer, AffinityPolicy.layer).pipe(
    Layer.provideMerge(sqlite),
  );
  const schedLayer = FleetScheduler.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(sqlite, registryLayer, coordLayer, poolAndAffinity)),
  );
  return { fakeRegistry, layer: schedLayer };
};

const schedulerWithCommitHook = Effect.fn("test.schedulerWithCommitHook")(function* (
  hook: Effect.Effect<void>,
) {
  const sql = yield* SqlClient.SqlClient;
  const registry = yield* WorkerRegistryPort;
  return yield* SchedulerPort.pipe(
    Effect.provide(Layer.fresh(FleetScheduler.layer)),
    Effect.provideService(WorkerRegistryPort, {
      ...registry,
      listWorkers: (filter) =>
        registry.listWorkers(filter).pipe(Effect.tap(() => sql.afterCommit(hook))),
    }),
  );
});

describe("FleetScheduler", () => {
  it.effect.each(["placement", "occupancy"])(
    "ages check-ins after a delayed roster read for %s",
    (operation) => {
      const registry = makeFakeWorkerRegistry().service;
      const layer = FleetScheduler.liveLayer.pipe(
        Layer.provideMerge(
          Layer.succeed(WorkerRegistryPort, {
            ...registry,
            listWorkers: (filter) =>
              registry.listWorkers(filter).pipe(Effect.tap(() => TestClock.adjust(1))),
          }),
        ),
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      );
      return Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const scheduler = yield* SchedulerPort;
        const workerId = WorkerId.make("delayed-roster");
        const enrolled = yield* enrollAndCheckIn(registry, {
          workerId,
          hostName: "delayed.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
        yield* TestClock.adjust(60_000);
        const available =
          operation === "placement"
            ? scheduler
                .requestSlot({
                  requestId: REQ_1,
                  projectId: PROJECT_ALPHA,
                  runId: RUN_1,
                  stepId: STEP_1,
                  requiredPool: "headless",
                  requiredCapabilities: ["os.linux"],
                })
                .pipe(Effect.map((result) => result._tag === "Assigned"))
            : scheduler.getPoolOccupancy().pipe(Effect.map((pool) => pool.headlessTotal > 0));
        assert.isFalse(yield* available);
        yield* registry.checkIn({
          workerId,
          bearerToken: enrolled.enrollmentToken,
          checkedInAtMs: 60_001,
        });
        assert.isTrue(yield* available);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("does not place work on a host that times out during queue cleanup", () => {
    const env = makeTestEnvWithCoordinator();
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* runSchedulerMigrations();
      const registry = yield* WorkerRegistryPort;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const scheduler = yield* SchedulerPort.pipe(
        Effect.provide(Layer.fresh(FleetScheduler.layer)),
        Effect.provideService(FactoryCoordinator.FactoryCoordinator, {
          ...coordinator,
          appendEvent: (event) =>
            coordinator
              .appendEvent(event)
              .pipe(
                Effect.tap(() =>
                  event.kind === "wait_closed" ? TestClock.adjust(1) : Effect.void,
                ),
              ),
        }),
      );
      const poll = (requestId: FactoryRequestId) =>
        scheduler.requestSlot({
          requestId,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        });
      assert.strictEqual((yield* poll(REQ_1))._tag, "Queued");
      const checkedIn = FleetScheduler.DEFAULT_STALE_QUEUE_TTL_MS - 60_000;
      yield* TestClock.adjust(checkedIn);
      const workerId = WorkerId.make("age-during-prune");
      const { enrollmentToken } = yield* enrollAndCheckIn(
        registry,
        {
          workerId,
          hostName: "worker.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        },
        checkedIn,
      );
      yield* TestClock.adjust(60_000);
      const waiting = yield* poll(REQ_2);
      if (waiting._tag !== "Queued") return assert.fail("assigned to stale worker");
      assert.strictEqual(waiting.queueState.totalMatchingSlots, 0);
      yield* registry.checkIn({
        workerId,
        bearerToken: enrollmentToken,
        checkedInAtMs: checkedIn + 60_001,
      });
      assert.strictEqual((yield* poll(REQ_2))._tag, "Assigned");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect.each(["interactive", "headless"] as const)(
    "skips affinity grace when the preferred worker has no %s pool",
    (requiredPool) => {
      const env = makeTestEnv();
      return Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const preferredWorkerId = WorkerId.make("wrong-pool");
        const capable = WorkerId.make("capable");
        for (const workerId of [preferredWorkerId, capable]) {
          const interactive = (workerId === capable) === (requiredPool === "interactive");
          yield* enrollAndCheckIn(registry, {
            workerId,
            hostName: workerId,
            os: "macos",
            capabilities: ["os.macos"],
            interactiveSlotsTotal: interactive ? 1 : 0,
            headlessSlotsTotal: interactive ? 0 : 1,
          });
        }
        const result = yield* scheduler.requestSlot({
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool,
          requiredCapabilities: ["os.macos"],
          preferredWorkerId,
          graceWindowMs: 30_000,
        });
        if (result._tag !== "Assigned") return assert.fail(result.queueState.waitingReason);
        assert.strictEqual(result.workerId, capable);
        assert.strictEqual(result.reassignmentReason, "capability_mismatch");
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect.each(["placement", "transfer"] as const)(
    "rejects a second %s for a step running under a local lease",
    (path) => {
      const env = makeTestEnv();
      return Effect.gen(function* () {
        yield* runFleetMigrations();
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const leases = yield* LeasePort;
        const workerId = WorkerId.make("hybrid");
        yield* enrollAndCheckIn(registry, {
          workerId,
          hostName: "hybrid.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 2,
        });
        const job = { requestId: REQ_1, projectId: PROJECT_ALPHA, runId: RUN_1, stepId: STEP_1 };
        const lease = yield* leases.acquire({
          ...job,
          workerId,
          slotId: SlotId.make("verify:local"),
          poolKind: "headless",
          slotPolicy: "exclusive",
          attemptId: FactoryAttemptId.make("local-a"),
          emitterId: FactoryEmitterId.make("local-e"),
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 30_000,
        });
        const request = {
          ...job,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        } as const;
        if (path === "placement") {
          assert.strictEqual(
            (yield* scheduler.requestSlot(request).pipe(Effect.flip)).reason,
            "slot_unavailable",
          );
          assert.deepStrictEqual(yield* scheduler.listSlots({ occupiedOnly: true }), []);
          yield* leases.release(lease);
          assert.strictEqual((yield* scheduler.requestSlot(request))._tag, "Assigned");
        } else {
          const source = yield* scheduler.requestSlot({
            ...request,
            requestId: REQ_2,
            runId: RUN_2,
            stepId: STEP_2,
          });
          if (source._tag !== "Assigned") return assert.fail("Expected source placement");
          const transfer = scheduler.transferSlot({
            slotId: source.slot.slotId,
            fromRunId: RUN_2,
            toRunId: RUN_1,
            toRequestId: REQ_1,
            toStepId: STEP_1,
            projectId: PROJECT_ALPHA,
          });
          assert.strictEqual((yield* transfer.pipe(Effect.flip)).reason, "slot_unavailable");
          assert.deepStrictEqual(yield* scheduler.listSlots({ occupiedOnly: true }), [source.slot]);
          yield* leases.release(lease);
          assert.strictEqual((yield* transfer).occupiedByRequestId, REQ_1);
        }
      }).pipe(Effect.provide(LeaseStore.layer.pipe(Layer.provideMerge(env.layer))));
    },
  );

  it.effect.each(["local", "scheduler", "leased placement"] as const)(
    "accounts for shared headless capacity with %s work first",
    (first) => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const registryLayer = WorkerRegistry.layerWith({ signingSecret: "disposable-test" }).pipe(
        Layer.provideMerge(sqlite),
      );
      const layer = Layer.mergeAll(FleetScheduler.liveLayer, LeaseStore.layer).pipe(
        Layer.provideMerge(registryLayer),
      );
      return Effect.gen(function* () {
        yield* runFleetMigrations();
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const leases = yield* LeasePort;
        const workerId = WorkerId.make("hybrid");
        yield* enrollAndCheckIn(registry, {
          workerId,
          hostName: "hybrid.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: first === "leased placement" ? 2 : 1,
        });
        const local = leases.acquire({
          workerId,
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          slotId: SlotId.make("verify:local"),
          poolKind: "headless",
          slotPolicy: "exclusive",
          attemptId: FactoryAttemptId.make("local-a"),
          emitterId: FactoryEmitterId.make("local-e"),
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 30_000,
        });
        const scheduled = scheduler.requestSlot({
          requestId: REQ_2,
          projectId: PROJECT_ALPHA,
          runId: RUN_2,
          stepId: STEP_2,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        });
        if (first === "local") {
          const lease = yield* local;
          assert.strictEqual((yield* scheduled)._tag, "Queued");
          yield* leases.release(lease);
          assert.strictEqual((yield* scheduled)._tag, "Assigned");
        } else {
          const assigned = yield* scheduled;
          if (assigned._tag !== "Assigned") return assert.fail("Expected scheduler placement");
          if (first === "leased placement") {
            yield* leases.acquire({
              workerId,
              requestId: REQ_2,
              projectId: PROJECT_ALPHA,
              runId: RUN_2,
              stepId: STEP_2,
              slotId: assigned.slot.slotId,
              poolKind: "headless",
              slotPolicy: "scheduled",
              attemptId: FactoryAttemptId.make("scheduled-a"),
              emitterId: FactoryEmitterId.make("scheduled-e"),
              emitterEpoch: FactoryEmitterEpoch.make(1),
              ttlMs: 30_000,
            });
            assert.lengthOf(yield* scheduler.listSlots(), 2);
            const other = yield* local;
            assert.lengthOf(yield* scheduler.listSlots(), 1);
            yield* leases.release(other);
            assert.lengthOf(yield* scheduler.listSlots(), 2);
          } else {
            assert.strictEqual((yield* local.pipe(Effect.flip)).reason, "lease_conflict");
          }
          yield* scheduler.releaseSlot(assigned.slot.slotId, RUN_2);
          yield* leases.release(yield* local);
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("returns unleased capacity when a project leaves the worker scope", () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const registryLayer = WorkerRegistry.layerWith({ signingSecret: "disposable-test" }).pipe(
      Layer.provideMerge(sqlite),
    );
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      yield* runSchedulerMigrations();
      const registry = yield* WorkerRegistryPort;
      const scheduler = yield* SchedulerPort;
      const workerId = WorkerId.make("rescope");
      yield* enrollAndCheckIn(registry, {
        workerId,
        hostName: "rescope.local",
        os: "linux",
        capabilities: ["os.linux"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 1,
      });
      const request = {
        requestId: REQ_1,
        projectId: PROJECT_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        requiredPool: "headless",
        requiredCapabilities: ["os.linux"],
      } as const;
      assert.strictEqual((yield* scheduler.requestSlot(request))._tag, "Assigned");
      yield* registry.updateLabels({ workerId, labels: {}, allowedProjectIds: [PROJECT_BETA] });
      yield* FleetScheduler.reapExpiredLeasesAndSlots();
      const second = yield* scheduler.requestSlot({
        ...request,
        requestId: REQ_2,
        runId: RUN_2,
        projectId: PROJECT_BETA,
      });
      assert.strictEqual(second._tag, "Assigned");
    }).pipe(Effect.provide(FleetScheduler.liveLayer.pipe(Layer.provideMerge(registryLayer))));
  });

  it.effect.each([
    { allowedProjectIds: null },
    { allowedProjectIds: [PROJECT_ALPHA, PROJECT_BETA] },
  ] as const)(
    "keeps a legacy single-project worker with scope %j out of placements and leases",
    ({ allowedProjectIds }) => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const registryLayer = WorkerRegistry.layerWith({ signingSecret: "disposable-test" }).pipe(
        Layer.provideMerge(sqlite),
      );
      const layer = Layer.mergeAll(FleetScheduler.liveLayer, LeaseStore.layer).pipe(
        Layer.provideMerge(registryLayer),
      );
      return Effect.gen(function* () {
        yield* runFleetMigrations();
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const leases = yield* LeasePort;
        const sql = yield* SqlClient.SqlClient;
        const workerId = WorkerId.make("fallback");
        yield* enrollAndCheckIn(registry, {
          workerId,
          hostName: "fallback.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
          allowedProjectIds,
        });
        yield* sql`UPDATE factory_fleet_workers SET isolation_mode='one_worker_per_project' WHERE worker_id=${workerId}`;
        const job = { requestId: REQ_1, projectId: PROJECT_ALPHA, runId: RUN_1, stepId: STEP_1 };
        const placement = yield* scheduler.requestSlot({
          ...job,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        });
        const leased = yield* leases
          .acquire({
            ...job,
            workerId,
            slotId: SlotId.make("fallback-local"),
            poolKind: "headless",
            attemptId: FactoryAttemptId.make("fallback-a"),
            emitterId: FactoryEmitterId.make("fallback-e"),
            emitterEpoch: FactoryEmitterEpoch.make(1),
            ttlMs: 30_000,
            requestId: REQ_2,
          })
          .pipe(Effect.result);
        assert.deepStrictEqual([placement._tag, leased._tag], ["Queued", "Failure"]);
        assert.deepStrictEqual(yield* scheduler.listSlots(), []);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("reads a consistent placement while the queued step is assigned", () => {
    const env = makeTestEnv();
    return Effect.gen(function* () {
      yield* runSchedulerMigrations();
      const registry = yield* WorkerRegistryPort;
      const scheduler = yield* SchedulerPort;
      const sql = yield* SqlClient.SqlClient;
      const request = {
        requestId: REQ_1,
        projectId: PROJECT_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        requiredPool: "headless",
        requiredCapabilities: ["os.linux"],
      } as const;
      assert.strictEqual((yield* scheduler.requestSlot(request))._tag, "Queued");
      yield* enrollAndCheckIn(registry, {
        workerId: WorkerId.make("snapshot"),
        hostName: "snapshot.local",
        os: "linux",
        capabilities: ["os.linux"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 1,
      });
      const locked = yield* Deferred.make<void>();
      const unlock = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(unlock))),
        ),
      );
      yield* Deferred.await(locked);
      const reading = yield* Effect.forkChild(scheduler.getRequestPlacement(REQ_1), {
        startImmediately: true,
      });
      const assigning = yield* Effect.forkChild(scheduler.requestSlot(request), {
        startImmediately: true,
      });
      yield* Deferred.succeed(unlock, undefined);
      yield* Fiber.join(holder);
      assert.strictEqual((yield* Fiber.join(assigning))._tag, "Assigned");
      const placement = Option.getOrThrow(yield* Fiber.join(reading));
      assert.isNotNull(placement.queueWait);
      assert.isNull(placement.activeSlotId);
      assert.deepStrictEqual(placement.history, []);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect.each(["initial", "updated"])(
    "records the %s wait before assignment at queue commit",
    (phase) => {
      const env = makeTestEnvWithCoordinator();
      return Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const request = {
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        } as const;
        if (phase === "updated") {
          yield* scheduler.requestSlot({ ...request, requiredCapabilities: ["node.build"] });
        }
        const assign = Effect.gen(function* () {
          yield* enrollAndCheckIn(registry, {
            workerId: WorkerId.make("just-ready"),
            hostName: "linux.local",
            os: "linux",
            capabilities: ["os.linux"],
            interactiveSlotsTotal: 0,
            headlessSlotsTotal: 1,
          });
          yield* scheduler.requestSlot(request);
        }).pipe(Effect.orDie);
        const first = yield* schedulerWithCommitHook(assign);
        assert.strictEqual((yield* first.requestSlot(request))._tag, "Queued");
        assert.deepStrictEqual(yield* scheduler.getQueueState(), []);
        const events = yield* coordinator.readEvents({ requestId: REQ_1, afterSeq: 0 });
        assert.deepStrictEqual(
          events.map((event) => event.kind),
          phase === "initial"
            ? ["wait_opened", "wait_closed"]
            : ["wait_opened", "wait_opened", "wait_closed"],
        );
        assert.deepStrictEqual((yield* coordinator.readProjection(REQ_1)).openWaits, {});
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("keeps a new queue wait when the previous run closes in the same millisecond", () => {
    const env = makeTestEnvWithCoordinator();
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* runSchedulerMigrations();
      const registry = yield* WorkerRegistryPort;
      const scheduler = yield* SchedulerPort;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const request = {
        requestId: REQ_1,
        projectId: PROJECT_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        requiredPool: "headless",
        requiredCapabilities: ["os.linux"],
      } as const;
      assert.strictEqual((yield* scheduler.requestSlot(request))._tag, "Queued");
      const workerId = WorkerId.make("handoff");
      yield* enrollAndCheckIn(registry, {
        workerId,
        hostName: "linux.local",
        os: "linux",
        capabilities: ["os.linux"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 1,
      });
      const requeue = Effect.gen(function* () {
        const [slot] = yield* scheduler.listSlots({ workerId, occupiedOnly: true });
        if (!slot) return assert.fail("expected a placement");
        yield* scheduler.releaseSlot(slot.slotId, RUN_1);
        yield* registry.drain(workerId);
        yield* scheduler.requestSlot({ ...request, runId: RUN_2 });
      }).pipe(Effect.orDie);
      const assigning = yield* schedulerWithCommitHook(requeue);
      assert.strictEqual((yield* assigning.requestSlot(request))._tag, "Assigned");
      assert.strictEqual((yield* scheduler.getQueueState())[0]?.runId, RUN_2);
      const projection = yield* coordinator.readProjection(REQ_1);
      assert.lengthOf(Object.keys(projection.openWaits), 1);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect.each(["unchanged", "changed"])(
    "pairs a migrated queue entry with a missing wait ID when its reason is %s",
    (reason) => {
      const env = makeTestEnvWithCoordinator();
      return Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runSchedulerMigrations();
        const sql = yield* SqlClient.SqlClient;
        const scheduler = yield* SchedulerPort;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const request = {
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        } as const;
        const waitingReason =
          reason === "changed"
            ? "Waiting for a slot"
            : FleetScheduler.buildSchedulerWaitingReason({
                ...request,
                occupiedCount: 0,
                totalMatchingSlots: 0,
              });
        yield* sql`INSERT INTO factory_scheduler_queue
          (request_id, project_id, required_pool, required_capabilities_json,
            waiting_reason, occupied_count, total_matching_slots, enqueued_at_ms)
          VALUES (${REQ_1}, ${PROJECT_ALPHA}, 'headless', '["os.linux"]', ${waitingReason}, 0, 0, 0)`;
        yield* scheduler.requestSlot(request);
        yield* scheduler.requestSlot(request);
        yield* FleetScheduler.reapExpiredLeasesAndSlots({
          nowMs: FleetScheduler.DEFAULT_STALE_QUEUE_TTL_MS,
        });
        const events = yield* coordinator.readEvents({ requestId: REQ_1, afterSeq: 0 });
        assert.deepStrictEqual(
          events.map((event) => event.kind),
          ["wait_opened", "wait_closed"],
        );
        assert.deepStrictEqual((yield* coordinator.readProjection(REQ_1)).openWaits, {});
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("recovers a queued wait after its first coordinator write fails", () => {
    const env = makeTestEnvWithCoordinator();
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* runSchedulerMigrations();
      const sql = yield* SqlClient.SqlClient;
      const scheduler = yield* SchedulerPort;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const request = {
        requestId: REQ_1,
        projectId: PROJECT_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        requiredPool: "headless",
        requiredCapabilities: ["os.linux"],
      } as const;
      yield* sql`CREATE TEMP TRIGGER fail_wait BEFORE INSERT ON factory_events
        BEGIN SELECT RAISE(ABORT, 'fixture: event store unavailable'); END`;
      const first = yield* Effect.result(scheduler.requestSlot(request));
      yield* sql`DROP TRIGGER fail_wait`;
      assert.strictEqual((yield* scheduler.requestSlot(request))._tag, "Queued");
      assert.lengthOf(yield* scheduler.getQueueState(), 1);
      const events = yield* coordinator.readEvents({ requestId: REQ_1, afterSeq: 0 });
      assert.deepStrictEqual(
        events.map((event) => event.kind),
        ["wait_opened"],
      );
      assert.strictEqual(first._tag, "Failure");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect.each(["assignment", "transfer"])(
    "rolls back %s if completing the scheduler wait fails",
    (mode) => {
      const env = makeTestEnvWithCoordinator();
      return Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runSchedulerMigrations();
        const sql = yield* SqlClient.SqlClient;
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("handoff"),
          hostName: "handoff.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
        const request = {
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        } as const;
        const parent = yield* scheduler.requestSlot(request);
        if (parent._tag !== "Assigned") return assert.fail("expected parent placement");
        const child = { ...request, requestId: REQ_2, runId: RUN_2, stepId: STEP_2 };
        const queued = yield* scheduler.requestSlot(child);
        if (queued._tag !== "Queued") return assert.fail("expected queue");
        if (mode === "assignment") yield* scheduler.releaseSlot(parent.slot.slotId, RUN_1);
        const claim =
          mode === "assignment"
            ? scheduler.requestSlot(child).pipe(Effect.asVoid)
            : scheduler
                .transferSlot({
                  slotId: parent.slot.slotId,
                  fromRunId: RUN_1,
                  toRunId: RUN_2,
                  toStepId: STEP_2,
                  toRequestId: REQ_2,
                  projectId: PROJECT_ALPHA,
                })
                .pipe(Effect.asVoid);
        yield* sql`CREATE TEMP TRIGGER fail_wait BEFORE INSERT ON factory_events
          BEGIN SELECT RAISE(ABORT, 'fixture: event store unavailable'); END`;
        const failed = yield* Effect.result(claim);
        yield* sql`DROP TRIGGER fail_wait`;
        assert.deepStrictEqual(yield* scheduler.getQueueState(), [queued.queueState]);
        assert.strictEqual(failed._tag, "Failure");
        yield* claim;
        assert.deepStrictEqual(yield* scheduler.getQueueState(), []);
        assert.deepStrictEqual((yield* coordinator.readProjection(REQ_2)).openWaits, {});
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("keeps independent waits and FIFO positions for sibling steps of one request", () => {
    const env = makeTestEnvWithCoordinator();
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* runSchedulerMigrations();
      const registry = yield* WorkerRegistryPort;
      const scheduler = yield* SchedulerPort;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const poll = (stepId: FactoryStepId) =>
        scheduler.requestSlot({
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        });
      assert.strictEqual((yield* poll(STEP_2))._tag, "Queued");
      assert.strictEqual((yield* poll(STEP_1))._tag, "Queued");
      const queued = yield* scheduler.getQueueState({ projectId: PROJECT_ALPHA });
      const wire = yield* encodeQueue(queued);
      assert.deepStrictEqual(
        wire.map((row) => [row.runId, row.stepId]),
        [
          [RUN_1, STEP_2],
          [RUN_1, STEP_1],
        ],
      );
      yield* enrollAndCheckIn(registry, {
        workerId: WorkerId.make("siblings"),
        hostName: "siblings.local",
        os: "linux",
        capabilities: ["os.linux"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 1,
      });
      assert.strictEqual((yield* poll(STEP_1))._tag, "Queued");
      const first = yield* poll(STEP_2);
      if (first._tag !== "Assigned") return assert.fail("expected first queued sibling");
      assert.lengthOf(yield* scheduler.getQueueState(), 1);
      const active = Option.getOrThrow(yield* scheduler.getRequestPlacement(REQ_1));
      assert.strictEqual(active.queueWait?.stepId, STEP_1);
      yield* scheduler.releaseSlot(first.slot.slotId, RUN_1);
      assert.strictEqual((yield* poll(STEP_1))._tag, "Assigned");
      assert.deepStrictEqual(yield* scheduler.getQueueState(), []);
      const events = yield* coordinator.readEvents({ requestId: REQ_1, afterSeq: 0 });
      const waits = events.filter((event) => event.kind === "wait_closed");
      assert.deepStrictEqual(
        waits.map((event) => event.stepId),
        [STEP_2, STEP_1],
      );
      assert.strictEqual(
        new Set(
          waits.map((event) =>
            event.payload.type === "wait_closed" ? event.payload.waitId : null,
          ),
        ).size,
        2,
      );
    }).pipe(Effect.provide(env.layer));
  });

  it.effect.each([
    { requiredPool: "interactive" },
    { requiredCapabilities: ["ios.simulator"] },
    { requiredIsolationMode: "one_worker_per_project" },
    { runId: FactoryRunId.make("run:another") },
  ] as const)(
    "keeps the parent when handoff would bypass queued requirements %j",
    (requirements) => {
      const env = makeTestEnv();
      return Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("linux"),
          hostName: "linux.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
        const request = {
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        } as const;
        const parent = yield* scheduler.requestSlot(request);
        if (parent._tag !== "Assigned") return assert.fail("expected parent placement");
        const child = yield* scheduler.requestSlot({
          ...request,
          requestId: REQ_2,
          runId: RUN_2,
          stepId: STEP_2,
          ...requirements,
        });
        if (child._tag !== "Queued") return assert.fail("expected queued child");
        const outcome = yield* scheduler
          .transferSlot({
            slotId: parent.slot.slotId,
            fromRunId: RUN_1,
            toRunId: RUN_2,
            toStepId: STEP_2,
            toRequestId: REQ_2,
            projectId: PROJECT_ALPHA,
          })
          .pipe(Effect.result);
        assert.strictEqual(outcome._tag, "Failure");
        assert.deepStrictEqual(yield* scheduler.listSlots(), [parent.slot]);
        assert.deepStrictEqual(yield* scheduler.getQueueState(), [child.queueState]);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect.each(["child", "sibling"] as const)(
    "reconciles only the transferred step's wait when a %s is queued",
    (waiting) => {
      const env = makeTestEnvWithCoordinator();
      return Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("handoff"),
          hostName: "handoff.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
        const request = {
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        } as const;
        const parent = yield* scheduler.requestSlot(request);
        if (parent._tag !== "Assigned") return assert.fail("expected parent placement");
        const child = { ...request, requestId: REQ_2, runId: RUN_2, stepId: STEP_2 };
        assert.strictEqual(
          (yield* scheduler.requestSlot({
            ...child,
            stepId: waiting === "child" ? STEP_2 : STEP_1,
          }))._tag,
          "Queued",
        );
        yield* scheduler.transferSlot({
          slotId: parent.slot.slotId,
          fromRunId: RUN_1,
          toRunId: RUN_2,
          toStepId: STEP_2,
          toRequestId: REQ_2,
          projectId: PROJECT_ALPHA,
        });
        assert.strictEqual((yield* scheduler.requestSlot(child))._tag, "Assigned");
        assert.lengthOf(yield* scheduler.getQueueState(), waiting === "child" ? 0 : 1);
        const events = yield* coordinator.readEvents({ requestId: REQ_2, afterSeq: 0 });
        assert.deepStrictEqual(
          events.map((event) => event.kind),
          waiting === "child" ? ["wait_opened", "wait_closed"] : ["wait_opened"],
        );
        const placement = Option.getOrThrow(yield* scheduler.getRequestPlacement(REQ_2));
        assert.strictEqual(placement.preferredWorkerId, parent.workerId);
        assert.lengthOf(placement.history, 1);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect.each(["queued", "placed"] as const)(
    "preserves the parent's slot when the %s child belongs to another project",
    (state) => {
      const env = makeTestEnv();
      return Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("handoff"),
          hostName: "handoff.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
        const request = {
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        } as const;
        const child = {
          ...request,
          requestId: REQ_2,
          projectId: PROJECT_BETA,
          runId: RUN_2,
          stepId: STEP_2,
        };
        if (state === "placed") {
          const prior = yield* scheduler.requestSlot(child);
          if (prior._tag !== "Assigned") return assert.fail("expected child placement");
          yield* scheduler.releaseSlot(prior.slot.slotId, RUN_2);
        }
        const parent = yield* scheduler.requestSlot(request);
        if (parent._tag !== "Assigned") return assert.fail("expected parent placement");
        if (state === "queued")
          assert.strictEqual((yield* scheduler.requestSlot(child))._tag, "Queued");
        const result = yield* scheduler
          .transferSlot({
            slotId: parent.slot.slotId,
            fromRunId: RUN_1,
            toRunId: RUN_2,
            toStepId: STEP_2,
            toRequestId: REQ_2,
            projectId: PROJECT_ALPHA,
          })
          .pipe(Effect.result);
        assert.deepStrictEqual(yield* scheduler.listSlots(), [parent.slot]);
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure")
          assert.strictEqual(result.failure.reason, "project_not_allowed");
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("uses the time after acquiring the sweep transaction for queue expiry", () => {
    const env = makeTestEnv();
    return Effect.gen(function* () {
      yield* runSchedulerMigrations();
      const sql = yield* SqlClient.SqlClient;
      const scheduler = yield* SchedulerPort;
      yield* scheduler.requestSlot({
        requestId: REQ_1,
        projectId: PROJECT_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        requiredPool: "interactive",
        requiredCapabilities: ["os.macos"],
      });
      const locked = yield* Deferred.make<void>();
      const unlock = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(unlock))),
        ),
      );
      yield* Deferred.await(locked);
      const sweep = yield* Effect.forkChild(
        FleetScheduler.reapExpiredLeasesAndSlots({ staleQueueTtlMs: 1_000 }),
        { startImmediately: true },
      );
      yield* TestClock.adjust(1_000);
      yield* Deferred.succeed(unlock, undefined);
      yield* Fiber.join(holder);
      assert.strictEqual((yield* Fiber.join(sweep)).prunedQueueCount, 1);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect.each(["reaper", "poll"] as const)(
    "closes abandoned coordinator waits removed by %s exactly once",
    (trigger) => {
      const env = makeTestEnvWithCoordinator();
      return Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runSchedulerMigrations();
        const scheduler = yield* SchedulerPort;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const request = (requestId: FactoryRequestId, nowMs: number) =>
          scheduler.requestSlot({
            requestId,
            projectId: PROJECT_ALPHA,
            runId: RUN_1,
            stepId: STEP_1,
            requiredPool: "interactive",
            requiredCapabilities: ["os.macos"],
            nowMs,
          });
        assert.strictEqual((yield* request(REQ_1, 0))._tag, "Queued");
        const nowMs = FleetScheduler.DEFAULT_STALE_QUEUE_TTL_MS;
        if (trigger === "poll") yield* request(REQ_2, nowMs);
        else yield* FleetScheduler.reapExpiredLeasesAndSlots({ nowMs });
        yield* FleetScheduler.reapExpiredLeasesAndSlots({ nowMs });
        const events = yield* coordinator.readEvents({ requestId: REQ_1, afterSeq: 0 });
        assert.deepStrictEqual(
          events.map((event) => event.kind),
          ["wait_opened", "wait_closed"],
        );
        assert.strictEqual(events[1]?.runId, RUN_1);
        assert.strictEqual(events[1]?.stepId, STEP_1);
        const opened = events[0]?.payload;
        if (opened?.type !== "wait_opened") return assert.fail("expected a scheduler wait");
        assert.deepStrictEqual(events[1]?.payload, {
          type: "wait_closed",
          waitId: opened.waitId,
          outcome: "cancelled",
        });
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect.each(["reaper", "poll"])(
    "retries failed %s cancellation without blocking other requests",
    (trigger) => {
      const env = makeTestEnvWithCoordinator();
      return Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runSchedulerMigrations();
        const sql = yield* SqlClient.SqlClient;
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const poll = (requestId: FactoryRequestId, nowMs: number) =>
          scheduler.requestSlot({
            requestId,
            projectId: PROJECT_ALPHA,
            runId: RUN_1,
            stepId: STEP_1,
            requiredPool: "headless",
            requiredCapabilities: ["os.linux"],
            nowMs,
          });
        yield* poll(REQ_1, 0);
        yield* poll(REQ_2, 0);
        const nowMs = FleetScheduler.DEFAULT_STALE_QUEUE_TTL_MS;
        yield* enrollAndCheckIn(
          registry,
          {
            workerId: WorkerId.make("available"),
            hostName: "available.local",
            os: "linux",
            capabilities: ["os.linux"],
            interactiveSlotsTotal: 0,
            headlessSlotsTotal: 1,
          },
          nowMs,
        );
        yield* sql`CREATE TEMP TRIGGER fail_one_wait BEFORE INSERT ON factory_events
          WHEN NEW.request_id='req:1' BEGIN SELECT RAISE(ABORT, 'fixture: wait unavailable'); END`;
        if (trigger === "reaper") yield* FleetScheduler.reapExpiredLeasesAndSlots({ nowMs });
        else assert.strictEqual((yield* poll(REQ_3, nowMs))._tag, "Assigned");
        assert.deepStrictEqual((yield* coordinator.readProjection(REQ_2)).openWaits, {});
        yield* sql`DROP TRIGGER fail_one_wait`;
        const retry = yield* FleetScheduler.reapExpiredLeasesAndSlots({ nowMs });
        assert.strictEqual(retry.prunedQueueCount, 1);
        assert.deepStrictEqual((yield* coordinator.readProjection(REQ_1)).openWaits, {});
        assert.deepStrictEqual(yield* scheduler.getQueueState(), []);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect.each(["live", "expired"] as const)(
    "separates coordinator waits across runs when the previous waiter is %s",
    (state) => {
      const env = makeTestEnvWithCoordinator();
      return Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runSchedulerMigrations();
        const scheduler = yield* SchedulerPort;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const poll = (runId: FactoryRunId, nowMs: number) =>
          scheduler.requestSlot({
            requestId: REQ_1,
            projectId: PROJECT_ALPHA,
            runId,
            stepId: STEP_1,
            requiredPool: "interactive",
            requiredCapabilities: ["os.macos"],
            nowMs,
          });
        assert.strictEqual((yield* poll(RUN_1, 0))._tag, "Queued");
        const ttl = FleetScheduler.DEFAULT_STALE_QUEUE_TTL_MS;
        if (state === "live") {
          assert.strictEqual(
            (yield* poll(RUN_2, ttl - 1).pipe(Effect.flip)).reason,
            "slot_unavailable",
          );
        } else {
          assert.strictEqual((yield* poll(RUN_2, ttl))._tag, "Queued");
        }
        const queued = yield* scheduler.getQueueState({ projectId: PROJECT_ALPHA });
        assert.deepStrictEqual(
          queued.map((row) => [row.runId, row.enqueuedAtMs]),
          state === "live" ? [[RUN_1, 0]] : [[RUN_2, ttl]],
        );
        const events = yield* coordinator.readEvents({ requestId: REQ_1, afterSeq: 0 });
        assert.deepStrictEqual(
          events.map((event) => [event.kind, event.runId]),
          state === "live"
            ? [["wait_opened", RUN_1]]
            : [
                ["wait_opened", RUN_1],
                ["wait_closed", RUN_1],
                ["wait_opened", RUN_2],
              ],
        );
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("returns an expired waiter behind a continuously polling request", () => {
    const env = makeTestEnv();
    return Effect.gen(function* () {
      yield* runSchedulerMigrations();
      const registry = yield* WorkerRegistryPort;
      const scheduler = yield* SchedulerPort;
      const request = (requestId: FactoryRequestId, nowMs: number) =>
        scheduler.requestSlot({
          requestId,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos"],
          nowMs,
        });
      const ttl = FleetScheduler.DEFAULT_STALE_QUEUE_TTL_MS;
      assert.strictEqual((yield* request(REQ_1, 0))._tag, "Queued");
      assert.strictEqual((yield* request(REQ_2, 1))._tag, "Queued");
      assert.strictEqual((yield* request(REQ_2, ttl - 1))._tag, "Queued");
      yield* enrollAndCheckIn(
        registry,
        {
          workerId: WorkerId.make("new-mac"),
          hostName: "new-mac.local",
          os: "macos",
          capabilities: ["os.macos"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        },
        ttl,
      );
      const returning = yield* request(REQ_1, ttl);
      assert.strictEqual(returning._tag, "Queued");
      if (returning._tag === "Queued") assert.strictEqual(returning.queueState.enqueuedAtMs, ttl);
      assert.strictEqual((yield* request(REQ_2, ttl))._tag, "Assigned");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("rechecks worker health after harness qualification before committing a slot", () => {
    const env = makeTestEnv();
    return Effect.gen(function* () {
      yield* runSchedulerMigrations();
      const registry = yield* WorkerRegistryPort;
      const scheduler = yield* SchedulerPort;
      const workerId = WorkerId.make("qualifying");
      const enrollment = yield* enrollAndCheckIn(registry, {
        workerId,
        hostName: "qualifying.local",
        os: "macos",
        capabilities: ["os.macos"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 0,
      });
      const request = scheduler.requestSlot({
        requestId: REQ_1,
        projectId: PROJECT_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        requiredPool: "interactive",
        requiredCapabilities: ["os.macos"],
        harnessFamily: "openai_codex",
      });
      const qualify = (during: Effect.Effect<void>) =>
        request.pipe(
          Effect.provideService(HarnessCapabilityPolicyPort, {
            ...makeFakeHarnessCapabilityPolicyPort().service,
            assertEligibleForRole: () =>
              during.pipe(Effect.as({ eligible: true, track: null, reason: null })),
          }),
        );
      yield* TestClock.adjust(60_000);
      assert.strictEqual((yield* qualify(TestClock.adjust(1)))._tag, "Queued");
      yield* registry.checkIn({
        workerId,
        bearerToken: enrollment.enrollmentToken,
        checkedInAtMs: 60_001,
      });
      assert.strictEqual(
        (yield* qualify(registry.drain(workerId).pipe(Effect.orDie, Effect.asVoid)))._tag,
        "Queued",
      );
      assert.deepStrictEqual(yield* scheduler.listSlots(), []);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect(
    "withdraws blocked pools on health check-in without disturbing leases or configured capacity",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const registryLayer = WorkerRegistry.layerWith({ signingSecret: "disposable-test" }).pipe(
        Layer.provideMerge(sqlite),
      );
      const layer = Layer.mergeAll(FleetScheduler.liveLayer, LeaseStore.layer).pipe(
        Layer.provideMerge(registryLayer),
      );
      return Effect.gen(function* () {
        yield* runFleetMigrations();
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const leases = yield* LeasePort;
        const workerId = WorkerId.make("health");
        const { enrollmentToken } = yield* registry.enroll({
          workerId,
          hostName: "health.local",
          os: "macos",
          capabilities: ["os.macos"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        });
        const report = (healthNote: string | null) =>
          registry.checkIn({
            workerId,
            bearerToken: enrollmentToken,
            healthNote,
          });
        const job = {
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos"],
        } as const;
        yield* report("health:screen_lock: locked");
        const held = yield* scheduler.requestSlot(job);
        const slots = yield* scheduler.listSlots();
        yield* report(null);
        const ready = yield* scheduler.requestSlot(job);
        if (ready._tag !== "Assigned") return assert.fail("expected recovery");
        const input = {
          ...job,
          workerId,
          slotId: ready.slot.slotId,
          poolKind: job.requiredPool,
          attemptId: FactoryAttemptId.make("health-1"),
          emitterId: FactoryEmitterId.make("health"),
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 30_000,
          slotPolicy: "scheduled",
        } as const;
        yield* report("health:lost_capture_permission");
        const blocked = yield* Effect.isFailure(leases.acquire(input));
        yield* report("health:sleep");
        const sleeping = yield* scheduler.listSlots({ occupiedOnly: false });
        assert.deepStrictEqual(
          {
            placement: held._tag,
            pools: slots.map((s) => s.poolKind),
            blocked,
            free: sleeping.filter((s) => s.occupiedByRequestId === null).length,
          },
          { placement: "Queued", pools: ["headless"], blocked: true, free: 0 },
        );
        yield* report(null);
        const live = yield* leases.acquire(input);
        yield* report("health:simulator_contention");
        assert.isTrue((yield* leases.verifyActiveFence(live)).valid);
        assert.strictEqual((yield* scheduler.listSlots()).length, 2);
        yield* leases.release(live);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "retires stale capacity after 60 seconds and restores it only for active workers",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const registryLayer = WorkerRegistry.layerWith({ signingSecret: "disposable-test" }).pipe(
        Layer.provideMerge(sqlite),
      );
      return Effect.gen(function* () {
        yield* runFleetMigrations();
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const workerId = WorkerId.make("heartbeat");
        const { enrollmentToken } = yield* registry.enroll({
          workerId,
          hostName: "heartbeat.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 2,
        });
        const checkIn = registry.checkIn({ workerId, bearerToken: enrollmentToken });
        const job = {
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        } as const;
        assert.strictEqual((yield* scheduler.requestSlot(job))._tag, "Queued");
        assert.deepStrictEqual(yield* scheduler.listSlots(), []);
        yield* checkIn;
        yield* TestClock.adjust(60_000);
        const first = yield* scheduler.requestSlot(job);
        if (first._tag !== "Assigned") return assert.fail("expected a live placement");
        yield* TestClock.adjust(1);
        const next = { ...job, requestId: REQ_2, runId: RUN_2 };
        const waiting = yield* scheduler.requestSlot(next);
        assert.strictEqual(waiting._tag, "Queued");
        if (waiting._tag === "Queued") assert.strictEqual(waiting.queueState.totalMatchingSlots, 0);
        assert.deepStrictEqual(yield* scheduler.listSlots(), [first.slot]);
        assert.strictEqual(
          (yield* scheduler.requestSlot(job).pipe(Effect.flip)).reason,
          "worker_unavailable",
        );
        const transfer = scheduler.transferSlot({
          slotId: first.slot.slotId,
          fromRunId: RUN_1,
          toRunId: RUN_2,
          toRequestId: REQ_3,
          toStepId: STEP_2,
          projectId: PROJECT_ALPHA,
        });
        assert.strictEqual((yield* transfer.pipe(Effect.flip)).reason, "worker_unavailable");
        assert.deepStrictEqual(yield* scheduler.listSlots(), [first.slot]);
        yield* checkIn;
        assert.strictEqual((yield* scheduler.requestSlot(next))._tag, "Assigned");
        assert.strictEqual((yield* transfer).occupiedByRunId, RUN_2);
        yield* registry.drain(workerId);
        yield* checkIn;
        assert.strictEqual(
          (yield* scheduler
            .transferSlot({
              slotId: first.slot.slotId,
              fromRunId: RUN_2,
              toRunId: RUN_1,
              toStepId: STEP_1,
              projectId: PROJECT_ALPHA,
            })
            .pipe(Effect.flip)).reason,
          "worker_unavailable",
        );
        yield* scheduler.releaseSlot(first.slot.slotId, RUN_2);
        assert.strictEqual((yield* scheduler.requestSlot(job))._tag, "Queued");
        yield* registry.revoke(workerId, "retired");
        assert.strictEqual((yield* checkIn.pipe(Effect.flip)).reason, "worker_revoked");
        assert.strictEqual((yield* scheduler.requestSlot(job))._tag, "Queued");
      }).pipe(Effect.provide(FleetScheduler.liveLayer.pipe(Layer.provideMerge(registryLayer))));
    },
  );

  it.effect(
    "does not reserve a worker for a queued harness that cannot run on its platform",
    () => {
      const env = makeTestEnv();
      return Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("unqualified"),
          hostName: "unqualified.local",
          os: "macos",
          capabilities: ["os.macos"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        });
        const job = {
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos"],
        } as const;
        const waiting = yield* scheduler
          .requestSlot({
            ...job,
            requestId: REQ_1,
            harnessFamily: "openai_codex",
          })
          .pipe(
            Effect.provideService(HarnessCapabilityPolicyPort, {
              ...makeFakeHarnessCapabilityPolicyPort().service,
              assertEligibleForRole: () =>
                Effect.succeed({ eligible: false, track: null, reason: null }),
            }),
          );
        assert.strictEqual(waiting._tag, "Queued");
        const ready = yield* scheduler.requestSlot({ ...job, requestId: REQ_2 });
        assert.strictEqual(ready._tag, "Assigned");
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("keeps a simulator available when the first waiter only needs macOS", () => {
    const env = makeTestEnv();
    return Effect.gen(function* () {
      yield* runSchedulerMigrations();
      const registry = yield* WorkerRegistryPort;
      const scheduler = yield* SchedulerPort;
      const general = {
        requestId: REQ_1,
        projectId: PROJECT_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        requiredPool: "interactive",
        requiredCapabilities: ["os.macos"],
        nowMs: 100,
      } as const;
      const simulator = {
        ...general,
        requestId: REQ_2,
        requiredCapabilities: ["ios.simulator"],
        nowMs: 101,
      } as const;
      yield* enrollAndCheckIn(registry, {
        workerId: WorkerId.make("reserved"),
        hostName: "reserved.local",
        os: "macos",
        labels: { dispatch: "distributed" },
        capabilities: ["os.macos", "ios.simulator"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      });
      assert.strictEqual((yield* scheduler.requestSlot(general))._tag, "Queued");
      yield* scheduler.requestSlot(simulator);
      for (const id of ["a", "b"]) {
        yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make(id),
          hostName: id + ".local",
          os: "macos",
          capabilities: id === "a" ? ["os.macos", "ios.simulator"] : ["os.macos"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        });
      }
      const later = yield* scheduler.requestSlot({ ...general, requestId: REQ_3, nowMs: 102 });
      assert.strictEqual(later._tag, "Queued");
      const specialized = yield* scheduler.requestSlot({ ...simulator, nowMs: 103 });
      assert.strictEqual(specialized._tag, "Assigned");
      if (specialized._tag === "Assigned") assert.strictEqual(specialized.workerId, "a");
      const first = yield* scheduler.requestSlot({ ...general, nowMs: 104 });
      assert.strictEqual(first._tag, "Assigned");
      if (first._tag === "Assigned") assert.strictEqual(first.workerId, "b");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect.each(["occupied", "released", "expired"] as const)(
    "reserves only usable capacity during preferred worker grace (%s)",
    (mode) => {
      const env = makeTestEnv();
      return Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        for (const id of ["a", "b"]) {
          yield* enrollAndCheckIn(
            registry,
            {
              workerId: WorkerId.make(id),
              hostName: id + ".local",
              os: "macos",
              capabilities: id === "b" ? ["os.macos", "ios.simulator"] : ["os.macos"],
              interactiveSlotsTotal: 1,
              headlessSlotsTotal: 0,
            },
            100,
          );
        }
        const job = {
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "interactive",
          requiredCapabilities: ["ios.simulator"],
          nowMs: 100,
        } as const;
        const busy = yield* scheduler.requestSlot(job);
        if (busy._tag !== "Assigned") return assert.fail("expected simulator placement");
        const first = {
          ...job,
          requestId: REQ_2,
          runId: RUN_2,
          preferredWorkerId: WorkerId.make("b"),
          requiredCapabilities: ["os.macos"],
          graceWindowMs: 5000,
          nowMs: 200,
        } as const;
        assert.strictEqual((yield* scheduler.requestSlot(first))._tag, "Queued");
        if (mode === "released") yield* scheduler.releaseSlot(busy.slot.slotId, RUN_1, 300);
        const nowMs = mode === "expired" ? 5200 : 400;
        const later = yield* scheduler.requestSlot({
          ...job,
          requestId: REQ_3,
          requiredCapabilities: mode === "released" ? ["ios.simulator"] : ["os.macos"],
          nowMs,
        });
        assert.strictEqual(later._tag, mode === "occupied" ? "Assigned" : "Queued");
        if (mode !== "occupied") {
          const result = yield* scheduler.requestSlot({ ...first, nowMs });
          if (result._tag !== "Assigned") return assert.fail("expected earlier waiter to run");
          assert.strictEqual(result.workerId, mode === "released" ? "b" : "a");
        }
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("reserves the scarce slot for an older live waiter while allowing other work", () => {
    const env = makeTestEnv();
    return Effect.gen(function* () {
      yield* runSchedulerMigrations();
      const registry = yield* WorkerRegistryPort;
      const scheduler = yield* SchedulerPort;
      const job = {
        requestId: REQ_1,
        projectId: PROJECT_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        requiredPool: "interactive",
        requiredCapabilities: ["ios.simulator"],
        nowMs: 100,
      } as const;
      yield* scheduler.requestSlot(job);
      const crossProject = yield* scheduler
        .requestSlot({ ...job, projectId: PROJECT_BETA })
        .pipe(Effect.flip);
      assert.strictEqual(crossProject.reason, "invalid_input");
      yield* scheduler.requestSlot({ ...job, nowMs: 290_000 });
      for (const id of ["a", "b"]) {
        yield* enrollAndCheckIn(
          registry,
          {
            workerId: WorkerId.make(id),
            hostName: id + ".local",
            os: "macos",
            capabilities: id === "a" ? ["os.macos", "ios.simulator"] : ["os.macos"],
            interactiveSlotsTotal: 1,
            headlessSlotsTotal: 0,
          },
          310_000,
        );
      }
      const later = yield* scheduler.requestSlot({
        ...job,
        requestId: REQ_2,
        requiredCapabilities: ["os.macos"],
        preferredWorkerId: WorkerId.make("a"),
        nowMs: 310_000,
      });
      assert.strictEqual(later._tag, "Assigned");
      if (later._tag === "Assigned") {
        assert.strictEqual(later.workerId, "b");
        assert.include(later.reassignmentMessage ?? "", "earlier requests");
      }
      const blocked = yield* scheduler.requestSlot({ ...job, requestId: REQ_3, nowMs: 310_001 });
      assert.strictEqual(blocked._tag, "Queued");
      if (blocked._tag === "Queued") {
        assert.strictEqual(blocked.queueState.occupiedCount, 0);
        assert.include(blocked.queueState.waitingReason, "earlier");
      }
      assert.strictEqual(
        (yield* scheduler.requestSlot({ ...job, nowMs: 310_002 }))._tag,
        "Assigned",
      );
    }).pipe(Effect.provide(env.layer));
  });

  it.effect(
    "fences a lost worker before freeing capacity and preserves a fresh retry across reaping",
    () => {
      let now = 1000;
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const registryLayer = WorkerRegistry.layerWith({
        signingSecret: "disposable-test",
        now: () => now,
      }).pipe(Layer.provideMerge(sqlite));
      const layer = Layer.mergeAll(
        FleetScheduler.liveLayer,
        LeaseStore.layerWith({ now: () => now }),
      ).pipe(Layer.provideMerge(registryLayer));
      return Effect.gen(function* () {
        yield* runFleetMigrations();
        yield* runSchedulerMigrations();
        const sql = yield* SqlClient.SqlClient;
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const leases = yield* LeasePort;
        const workerId = WorkerId.make("lost");
        yield* enrollAndCheckIn(registry, {
          workerId,
          hostName: "lost.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 2,
        });
        const job = {
          requestId: REQ_1,
          projectId: PROJECT_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        } as const;
        const first = yield* scheduler.requestSlot({ ...job, nowMs: now });
        if (first._tag !== "Assigned") return assert.fail("expected initial placement");
        const input = {
          ...job,
          workerId,
          slotId: first.slot.slotId,
          poolKind: job.requiredPool,
          attemptId: FactoryAttemptId.make("attempt-1"),
          emitterId: FactoryEmitterId.make("emit-1"),
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 30000,
        };
        const wrongRun = yield* leases.acquire({ ...input, runId: RUN_2 }).pipe(Effect.flip);
        assert.strictEqual(wrongRun.reason, "lease_conflict");
        const concurrentRun = yield* scheduler
          .requestSlot({ ...job, runId: RUN_2, nowMs: now })
          .pipe(Effect.result);
        const original = yield* leases.acquire(input).pipe(Effect.result);
        assert.deepStrictEqual([concurrentRun._tag, original._tag], ["Failure", "Success"]);
        if (original._tag === "Failure") return assert.fail(original.failure.message);
        const lease = original.success;
        yield* sql`UPDATE factory_fleet_workers SET status='offline' WHERE worker_id=${workerId}`;
        now += 1;
        assert.isFalse((yield* leases.verifyActiveFence(lease)).valid);
        assert.strictEqual(
          (yield* leases.renew({ ...lease, extendTtlMs: 30000 }).pipe(Effect.flip)).reason,
          "stale_fence",
        );
        assert.strictEqual(
          (yield* scheduler.requestSlot({ ...job, nowMs: now }).pipe(Effect.flip)).reason,
          "worker_unavailable",
        );
        const lost = yield* FleetScheduler.reapExpiredLeasesAndSlots({ nowMs: now });
        assert.deepStrictEqual(lost.reapedLeaseIds, [lease.leaseId]);
        assert.deepStrictEqual(lost.releasedSlotIds, [input.slotId]);
        assert.deepStrictEqual(yield* scheduler.listSlots({ workerId }), []);
        yield* sql`UPDATE factory_fleet_workers SET status='active' WHERE worker_id=${workerId}`;
        now += 1;
        assert.isFalse((yield* leases.verifyActiveFence(lease)).valid);
        assert.strictEqual((yield* scheduler.requestSlot({ ...job, nowMs: now }))._tag, "Assigned");
        assert.strictEqual(
          (yield* FleetScheduler.reapExpiredLeasesAndSlots({ nowMs: now })).releasedSlotCount,
          0,
        );
        const next = yield* leases.acquire({
          ...input,
          attemptId: FactoryAttemptId.make("attempt-2"),
        });
        assert.strictEqual(next.fenceToken, lease.fenceToken + 1);
        assert.isFalse((yield* leases.verifyActiveFence(lease)).valid);
        assert.isTrue((yield* leases.verifyActiveFence(next)).valid);
        yield* scheduler.releaseSlot(input.slotId, RUN_2, now).pipe(Effect.flip);
        assert.isTrue((yield* leases.verifyActiveFence(next)).valid);
        yield* scheduler.transferSlot({
          slotId: input.slotId,
          fromRunId: RUN_1,
          toRunId: RUN_2,
          toRequestId: REQ_2,
          toStepId: STEP_2,
          projectId: PROJECT_ALPHA,
          nowMs: ++now,
        });
        const parentActive = (yield* leases.verifyActiveFence(next)).valid;
        const child = yield* leases.acquire({
          ...input,
          runId: RUN_2,
          requestId: REQ_2,
          stepId: STEP_2,
          attemptId: FactoryAttemptId.make("attempt-child"),
        });
        assert.isTrue((yield* leases.verifyActiveFence(child)).valid);
        yield* scheduler.releaseSlot(input.slotId, RUN_2, ++now);
        const childActive = (yield* leases.verifyActiveFence(child)).valid;
        assert.strictEqual((yield* leases.release(child)).releasedAtMs, now);
        assert.strictEqual(
          (yield* leases.release({ ...child, fenceToken: next.fenceToken }).pipe(Effect.flip))
            .reason,
          "stale_fence",
        );
        assert.strictEqual((yield* leases.release(next).pipe(Effect.flip)).reason, "stale_fence");
        assert.deepStrictEqual(
          { parentActive, childActive },
          { parentActive: false, childActive: false },
        );
        assert.deepStrictEqual(yield* leases.listLeases({ workerId, activeOnly: true }), []);
        const retry = { ...job, nowMs: now };
        assert.strictEqual((yield* scheduler.requestSlot(retry))._tag, "Assigned");
        const finished = yield* leases.acquire(input);
        yield* leases.release(finished);
        const reaper = FleetScheduler.reapExpiredLeasesAndSlots({ nowMs: now });
        assert.deepStrictEqual((yield* reaper).releasedSlotIds, [input.slotId]);
        assert.strictEqual((yield* scheduler.requestSlot(retry))._tag, "Assigned");
        assert.deepStrictEqual((yield* reaper).releasedSlotIds, []);
        // Recreate the v2 schema in this in-memory database on either side of lease admission.
        const upgrade = Effect.gen(function* () {
          yield* sql`ALTER TABLE factory_scheduler_slots DROP COLUMN occupied_lease_id`;
          yield* sql`DROP INDEX factory_scheduler_queue_by_step`;
          yield* sql`DROP INDEX factory_scheduler_queue_by_pool`;
          yield* sql`DROP INDEX factory_scheduler_queue_by_arrival`;
          yield* sql`ALTER TABLE factory_scheduler_queue DROP COLUMN eligible_platforms_json`;
          yield* sql`ALTER TABLE factory_scheduler_queue DROP COLUMN run_id`;
          yield* sql`ALTER TABLE factory_scheduler_queue DROP COLUMN step_id`;
          yield* sql`ALTER TABLE factory_scheduler_queue DROP COLUMN queue_order`;
          yield* sql`DELETE FROM factory_scheduler_sql_migrations WHERE migration_id >= 3`;
          yield* runSchedulerMigrations();
        });
        yield* upgrade;
        assert.deepStrictEqual((yield* reaper).releasedSlotIds, []);
        const restarted = yield* leases.acquire(input);
        yield* upgrade;
        assert.isTrue((yield* leases.verifyActiveFence(restarted)).valid);
        yield* leases.release(restarted);
        assert.deepStrictEqual((yield* reaper).releasedSlotIds, [input.slotId]);
      }).pipe(Effect.provide(layer));
    },
  );

  it("formats dynamic waiting reasons for simulator, browser, headless, and zero-match pools", () => {
    assert.strictEqual(
      FleetScheduler.buildSchedulerWaitingReason({
        requiredPool: "interactive",
        requiredCapabilities: ["os.macos", "ios.simulator"],
        occupiedCount: 2,
        totalMatchingSlots: 2,
      }),
      "Waiting for an iOS simulator. Both Mac slots are occupied.",
    );
    assert.strictEqual(
      FleetScheduler.buildSchedulerWaitingReason({
        requiredPool: "interactive",
        requiredCapabilities: ["os.linux", "browser.chromium"],
        occupiedCount: 2,
        totalMatchingSlots: 2,
      }),
      "Waiting for a browser slot. Both browser slots are occupied.",
    );
    assert.strictEqual(
      FleetScheduler.buildSchedulerWaitingReason({
        requiredPool: "headless",
        requiredCapabilities: ["node.build"],
        occupiedCount: 3,
        totalMatchingSlots: 3,
      }),
      "Waiting for a headless slot (3/3 matching slots occupied).",
    );
  });

  it.effect(
    "enforces strict pool separation, emits dynamic iOS simulator wait reason, and forbids forced fallback to Mac",
    () => {
      const env = makeTestEnv();
      return Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;

        // Enroll 2 Mac workers (1 interactive slot each, 0 headless slots) + 1 Linux web worker (1 interactive, 1 headless).
        const mac1 = yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("mac-runner-01"),
          hostName: TrimmedNonEmptyString.make("mac-runner-01.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator", "xcode.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        });
        const mac2 = yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("mac-runner-02"),
          hostName: TrimmedNonEmptyString.make("mac-runner-02.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator", "xcode.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        });
        const linux1 = yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("linux-web-01"),
          hostName: TrimmedNonEmptyString.make("linux-web-01.local"),
          os: "linux",
          capabilities: ["os.linux", "browser.chromium", "node.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        });

        // 1. Headless macOS job CANNOT claim free interactive Mac slots.
        const headlessMac = yield* scheduler.requestSlot({
          requestId: FactoryRequestId.make("req:headless-mac"),
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "headless",
          requiredCapabilities: ["os.macos"],
          nowMs: 1_000,
        });
        assert.strictEqual(headlessMac._tag, "Queued");
        if (headlessMac._tag === "Queued") {
          assert.strictEqual(headlessMac.queueState.totalMatchingSlots, 0);
          assert.strictEqual(headlessMac.queueState.occupiedCount, 0);
        }

        // 2. Occupy both Mac iOS simulator slots.
        const sim1 = yield* scheduler.requestSlot({
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 2_000,
        });
        const sim2 = yield* scheduler.requestSlot({
          requestId: REQ_2,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_BETA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 2_100,
        });
        assert.strictEqual(sim1._tag, "Assigned");
        assert.strictEqual(sim2._tag, "Assigned");

        // 3. Third iOS simulator job gets exact dynamic unblocker message.
        const sim3 = yield* scheduler.requestSlot({
          requestId: REQ_3,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 2_200,
        });
        assert.strictEqual(sim3._tag, "Queued");
        if (sim3._tag === "Queued") {
          assert.strictEqual(
            sim3.queueState.waitingReason,
            "Waiting for an iOS simulator. Both Mac slots are occupied.",
          );
          assert.strictEqual(sim3.queueState.occupiedCount, 2);
          assert.strictEqual(sim3.queueState.totalMatchingSlots, 2);
        }

        // 4. Zero forced fallback: drain linux-web-01, release Mac slots, and request a Linux Chromium job.
        // Even though Macs are completely free, the Linux web job MUST wait visibly rather than falling back to macOS!
        if (sim1._tag === "Assigned") yield* scheduler.releaseSlot(sim1.slot.slotId);
        if (sim2._tag === "Assigned") yield* scheduler.releaseSlot(sim2.slot.slotId);
        yield* registry.drain(linux1.worker.workerId, "kernel upgrade");

        const linuxWebWait = yield* scheduler.requestSlot({
          requestId: FactoryRequestId.make("req:linux-web"),
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.linux", "browser.chromium"],
          nowMs: 3_000,
        });
        assert.strictEqual(linuxWebWait._tag, "Queued");
        if (linuxWebWait._tag === "Queued") {
          assert.strictEqual(linuxWebWait.queueState.totalMatchingSlots, 0);
          assert.include(linuxWebWait.queueState.waitingReason, "os.linux");
          assert.include(
            linuxWebWait.queueState.waitingReason,
            "No active matching slots available",
          );
        }

        // Confirm Mac slots remained untouched by the Linux web request.
        const macSlots = yield* scheduler.listSlots({ workerId: mac1.worker.workerId });
        assert.isTrue(macSlots.every((s) => s.occupiedByRequestId === null));
        const mac2Slots = yield* scheduler.listSlots({ workerId: mac2.worker.workerId });
        assert.isTrue(mac2Slots.every((s) => s.occupiedByRequestId === null));
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "enforces project allowlists, sticky affinity, grace window timeout, and reassignment reasons",
    () => {
      const env = makeTestEnv();
      return Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;

        const w1 = yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("mac-runner-01"),
          hostName: TrimmedNonEmptyString.make("mac-runner-01.local"),
          os: "macos",
          allowedProjectIds: [PROJECT_ALPHA],
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        });
        const w2 = yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("mac-runner-02"),
          hostName: TrimmedNonEmptyString.make("mac-runner-02.local"),
          os: "macos",
          allowedProjectIds: null,
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        });

        // PROJECT_BETA cannot land on mac-runner-01 (allowlisted to PROJECT_ALPHA only).
        const betaPlacement = yield* scheduler.requestSlot({
          requestId: REQ_2,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_BETA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 1_000,
        });
        assert.strictEqual(betaPlacement._tag, "Assigned");
        if (betaPlacement._tag === "Assigned") {
          assert.strictEqual(betaPlacement.workerId, w2.worker.workerId);
          yield* scheduler.releaseSlot(betaPlacement.slot.slotId);
        }

        // Initial placement for REQ_1 lands on mac-runner-01 and records sticky affinity.
        const initial = yield* scheduler.requestSlot({
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 2_000,
        });
        assert.strictEqual(initial._tag, "Assigned");
        if (initial._tag !== "Assigned") return;
        assert.strictEqual(initial.workerId, w1.worker.workerId);
        assert.isNull(initial.reassignmentReason);
        yield* scheduler.releaseSlot(initial.slot.slotId);

        // Occupy mac-runner-01 with another Alpha request, leaving mac-runner-02 free.
        const blocker = yield* scheduler.requestSlot({
          requestId: REQ_3,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          preferredWorkerId: w1.worker.workerId,
          nowMs: 2_500,
        });
        assert.strictEqual(blocker._tag, "Assigned");

        // Within graceWindowMs (5_000 ms), REQ_1 waits for its preferred worker mac-runner-01.
        const graceWait = yield* scheduler.requestSlot({
          requestId: REQ_1,
          runId: RUN_2,
          stepId: STEP_2,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          graceWindowMs: 5_000,
          nowMs: 3_000,
        });
        assert.strictEqual(graceWait._tag, "Queued");
        if (graceWait._tag === "Queued") {
          assert.include(graceWait.queueState.waitingReason, "mac-runner-01");
        }

        // After grace window expires (3_000 + 6_000 >= 5_000), REQ_1 moves to mac-runner-02 with slot_occupied_timeout.
        const movedAfterGrace = yield* scheduler.requestSlot({
          requestId: REQ_1,
          runId: RUN_2,
          stepId: STEP_2,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          graceWindowMs: 5_000,
          nowMs: 9_000,
        });
        assert.strictEqual(movedAfterGrace._tag, "Assigned");
        if (movedAfterGrace._tag !== "Assigned") return;
        assert.strictEqual(movedAfterGrace.workerId, w2.worker.workerId);
        assert.strictEqual(movedAfterGrace.reassignmentReason, "slot_occupied_timeout");
        assert.include(
          movedAfterGrace.reassignmentMessage ?? "",
          "Moved from mac-runner-01 to mac-runner-02",
        );

        // Release both slots, drain mac-runner-02, and request again -> moves back to mac-runner-01 with preferred_worker_draining.
        yield* scheduler.releaseSlot(movedAfterGrace.slot.slotId);
        if (blocker._tag === "Assigned") yield* scheduler.releaseSlot(blocker.slot.slotId);
        yield* registry.drain(w2.worker.workerId, "maintenance");

        const movedFromDrain = yield* scheduler.requestSlot({
          requestId: REQ_1,
          runId: RUN_2,
          stepId: STEP_2,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 12_000,
        });
        assert.strictEqual(movedFromDrain._tag, "Assigned");
        if (movedFromDrain._tag !== "Assigned") return;
        assert.strictEqual(movedFromDrain.workerId, w1.worker.workerId);
        assert.strictEqual(movedFromDrain.reassignmentReason, "preferred_worker_draining");
        assert.strictEqual(
          movedFromDrain.reassignmentMessage,
          "Moved from mac-runner-02 to mac-runner-01 (mac-runner-02 is paused).",
        );

        // Verify RequestPlacementView tracks full history and latest move.
        const placementOpt = yield* scheduler.getRequestPlacement(REQ_1);
        assert.isTrue(Option.isSome(placementOpt));
        if (Option.isSome(placementOpt)) {
          assert.strictEqual(placementOpt.value.preferredWorkerId, w1.worker.workerId);
          assert.strictEqual(placementOpt.value.activeWorkerId, w1.worker.workerId);
          assert.strictEqual(
            placementOpt.value.lastReassignmentReason,
            "preferred_worker_draining",
          );
          assert.strictEqual(
            placementOpt.value.lastReassignmentMessage,
            "Moved from mac-runner-02 to mac-runner-01 (mac-runner-02 is paused).",
          );
          assert.isNull(placementOpt.value.queueWait);
          assert.strictEqual(placementOpt.value.history.length, 3);
        }

        // Verify C2-11 slot transfer works through SchedulerPort.
        const transferred = yield* scheduler.transferSlot({
          slotId: movedFromDrain.slot.slotId,
          fromRunId: RUN_2,
          toRunId: FactoryRunId.make("run:child-1"),
          toStepId: FactoryStepId.make("step:child-1"),
          projectId: PROJECT_ALPHA,
          nowMs: 13_000,
        });
        assert.strictEqual(transferred.occupiedByRunId, FactoryRunId.make("run:child-1"));
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "emits real scheduler_slot wait_opened, wait_closed, and host_reassignment action events to FactoryCoordinator",
    () => {
      const env = makeTestEnvWithCoordinator();
      return Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;

        const w1 = yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("mac-runner-01"),
          hostName: TrimmedNonEmptyString.make("mac-runner-01.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        });
        const w2 = yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("mac-runner-02"),
          hostName: TrimmedNonEmptyString.make("mac-runner-02.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        });

        // Occupy both slots.
        const a1 = yield* scheduler.requestSlot({
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 1_000,
        });
        const a2 = yield* scheduler.requestSlot({
          requestId: REQ_2,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 1_100,
        });

        // REQ_3 queues -> emits wait_opened(scheduler_slot).
        const queued = yield* scheduler.requestSlot({
          requestId: REQ_3,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 1_200,
        });
        assert.strictEqual(queued._tag, "Queued");

        // Free mac-runner-01 -> REQ_3 gets assigned -> emits wait_closed(completed).
        if (a1._tag === "Assigned") yield* scheduler.releaseSlot(a1.slot.slotId);
        const assigned3 = yield* scheduler.requestSlot({
          requestId: REQ_3,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 2_000,
        });
        assert.strictEqual(assigned3._tag, "Assigned");

        // Free both slots, revoke mac-runner-01, request REQ_3 again -> moves to mac-runner-02 and emits action event.
        if (assigned3._tag === "Assigned") yield* scheduler.releaseSlot(assigned3.slot.slotId);
        if (a2._tag === "Assigned") yield* scheduler.releaseSlot(a2.slot.slotId);
        yield* registry.revoke(w1.worker.workerId, "hardware failure");

        const reassigned3 = yield* scheduler.requestSlot({
          requestId: REQ_3,
          runId: RUN_2,
          stepId: STEP_2,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
          nowMs: 3_000,
        });
        assert.strictEqual(reassigned3._tag, "Assigned");
        if (reassigned3._tag === "Assigned") {
          assert.strictEqual(reassigned3.workerId, w2.worker.workerId);
          assert.strictEqual(reassigned3.reassignmentReason, "preferred_worker_revoked");
        }

        // Also verify recordPlacement emits host_reassignment action when explicit move is recorded.
        yield* scheduler.recordPlacement({
          requestId: REQ_3,
          projectId: PROJECT_ALPHA,
          workerId: w2.worker.workerId,
          slotId: null,
          poolKind: "interactive",
          fromWorkerId: w1.worker.workerId,
          reassignmentReason: "operator_override",
          recordedAtMs: 4_000,
        });

        const events = yield* coordinator.readEvents({ requestId: REQ_3, afterSeq: 0 });
        assert.strictEqual(events.length, 4);
        assert.strictEqual(events[0]?.kind, "wait_opened");
        assert.strictEqual(
          events[0]?.label,
          "Waiting for an iOS simulator. Both Mac slots are occupied.",
        );
        assert.strictEqual(events[1]?.kind, "wait_closed");
        assert.strictEqual(events[2]?.kind, "action");
        assert.strictEqual(
          events[2]?.label,
          "Moved from mac-runner-01 to mac-runner-02 (mac-runner-01 was revoked).",
        );
        assert.strictEqual(events[3]?.kind, "action");
        assert.include(events[3]?.label ?? "", "operator override");
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "R2-S2-12: clamps worker slot totals to <= 64, enforces FIFO queue order, and reaps expired leases/slots",
    () => {
      const env = makeTestEnv();
      return Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;

        // 1. Worker declaring 500 slots is clamped to <= 64 per pool.
        const hugeWorker = yield* enrollAndCheckIn(registry, {
          workerId: WorkerId.make("huge-worker"),
          hostName: TrimmedNonEmptyString.make("huge.local"),
          os: "linux",
          capabilities: ["os.linux", "node.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 500,
        });
        const hugeSlots = yield* scheduler.listSlots({
          workerId: hugeWorker.worker.workerId,
          poolKind: "headless",
        });
        assert.strictEqual(hugeSlots.length, SlotPoolManager.MAX_SLOTS_PER_POOL_PER_WORKER);

        // 2. FIFO ordering: REQ_1 occupies the single interactive slot, REQ_2 queues at t=1000.
        // Once REQ_1 releases, REQ_3 (t=2000) CANNOT jump ahead of earlier-queued REQ_2!
        const a1 = yield* scheduler.requestSlot({
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.linux"],
          nowMs: 500,
        });
        assert.strictEqual(a1._tag, "Assigned");

        const q2 = yield* scheduler.requestSlot({
          requestId: REQ_2,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.linux"],
          nowMs: 1_000,
        });
        assert.strictEqual(q2._tag, "Queued");

        if (a1._tag === "Assigned") {
          yield* scheduler.releaseSlot(a1.slot.slotId);
        }

        // A later request with an earlier lexical ID must wait even within the same millisecond.
        const tied = {
          requestId: FactoryRequestId.make("req:0"),
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.linux"],
          nowMs: 1_000,
        } as const;
        assert.strictEqual((yield* scheduler.requestSlot(tied))._tag, "Queued");
        assert.strictEqual(
          (yield* scheduler.requestSlot({ ...tied, nowMs: 1_500 }))._tag,
          "Queued",
        );
        assert.deepStrictEqual(
          (yield* scheduler.getQueueState()).map((row) => row.requestId),
          [REQ_2, tied.requestId],
        );

        // REQ_3 tries to jump ahead -> blocked by FIFO!
        const blocked3 = yield* scheduler.requestSlot({
          requestId: REQ_3,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.linux"],
          nowMs: 2_000,
        });
        assert.strictEqual(blocked3._tag, "Queued");

        // REQ_2 (head of queue) claims the slot cleanly!
        const served2 = yield* scheduler.requestSlot({
          requestId: REQ_2,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.linux"],
          nowMs: 2_100,
        });
        assert.strictEqual(served2._tag, "Assigned");

        // 3. reapExpiredLeasesAndSlots prunes abandoned stale queue rows cleanly.
        const reaped = yield* FleetScheduler.reapExpiredLeasesAndSlots({
          nowMs: 100_000,
          staleQueueTtlMs: 10_000,
        });
        assert.strictEqual(reaped.prunedQueueCount, 2);
      }).pipe(Effect.provide(env.layer));
    },
  );
});
