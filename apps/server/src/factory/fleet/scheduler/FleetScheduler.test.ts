import {
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  TrimmedNonEmptyString,
  WorkerId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as FactoryCoordinator from "../../FactoryCoordinator.ts";
import { runFactoryMigrations } from "../../FactoryMigrations.ts";
import { makeFakeWorkerRegistry } from "../../c1/fakes/FakeC1Ports.ts";
import { SchedulerPort } from "../../c1/ports/SchedulerPort.ts";
import { WorkerRegistryPort } from "../../c1/ports/WorkerRegistryPort.ts";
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

describe("FleetScheduler", () => {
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
        const mac1 = yield* registry.enroll({
          workerId: WorkerId.make("mac-runner-01"),
          hostName: TrimmedNonEmptyString.make("mac-runner-01.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator", "xcode.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        });
        const mac2 = yield* registry.enroll({
          workerId: WorkerId.make("mac-runner-02"),
          hostName: TrimmedNonEmptyString.make("mac-runner-02.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator", "xcode.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        });
        const linux1 = yield* registry.enroll({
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

        const w1 = yield* registry.enroll({
          workerId: WorkerId.make("mac-runner-01"),
          hostName: TrimmedNonEmptyString.make("mac-runner-01.local"),
          os: "macos",
          allowedProjectIds: [PROJECT_ALPHA],
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        });
        const w2 = yield* registry.enroll({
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
          "Moved from mac-runner-02 to mac-runner-01 (mac-runner-02 is draining).",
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
            "Moved from mac-runner-02 to mac-runner-01 (mac-runner-02 is draining).",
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

        const w1 = yield* registry.enroll({
          workerId: WorkerId.make("mac-runner-01"),
          hostName: TrimmedNonEmptyString.make("mac-runner-01.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        });
        const w2 = yield* registry.enroll({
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
        const hugeWorker = yield* registry.enroll({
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
        assert.strictEqual(reaped.prunedQueueCount, 1);
      }).pipe(Effect.provide(env.layer));
    },
  );
});
