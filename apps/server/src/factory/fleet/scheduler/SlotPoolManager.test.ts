import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import { SlotId, WorkerId, type WorkerDescriptor } from "@t3tools/contracts/factoryFleet";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { runSchedulerMigrations } from "./SchedulerMigrations.ts";
import * as SlotPoolManager from "./SlotPoolManager.ts";

const PROJECT_A = ProjectId.make("proj:alpha");
const PROJECT_B = ProjectId.make("proj:beta");
const REQ_1 = FactoryRequestId.make("req:1");
const REQ_2 = FactoryRequestId.make("req:2");
const RUN_1 = FactoryRunId.make("run:1");
const RUN_2 = FactoryRunId.make("run:2");
const STEP_1 = FactoryStepId.make("step:1");
const STEP_2 = FactoryStepId.make("step:2");

const makeWorker = (
  workerId: string,
  interactiveSlotsTotal: number,
  headlessSlotsTotal: number,
): WorkerDescriptor => ({
  workerId: WorkerId.make(workerId),
  hostName: TrimmedNonEmptyString.make(`${workerId}.local`),
  os: "macos",
  labels: {},
  allowedProjectIds: null,
  capabilities: ["os.macos", "ios.simulator", "node.build"],
  interactiveSlotsTotal,
  headlessSlotsTotal,
  status: "active",
  isolationMode: "os_user_and_exclusive_slot",
  enrolledAtMs: 1_700_000_000_000,
  lastCheckInAtMs: null,
  clockOffsetMs: null,
  clockUncertaintyMs: null,
});

const testLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  return SlotPoolManager.layer.pipe(Layer.provideMerge(sqlite));
};

describe("SlotPoolManager", () => {
  it.effect.each(["interactive", "headless"] as const)(
    "counts a busy high-numbered slot against a reduced %s pool until release",
    (pool) =>
      Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const manager = yield* SlotPoolManager.SlotPoolManager;
        const worker = makeWorker("resized", 2, 2);
        yield* manager.syncWorkerSlots([worker]);
        const held = yield* manager.claimSlot({
          slotId: SlotId.make("resized:" + pool + ":2"),
          requiredPool: pool,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_A,
        });
        const sync = manager.syncWorkerSlots([makeWorker("resized", 1, 1)]);
        yield* sync;
        const next = manager.claimFirstAvailableSlot({
          candidateWorkerIds: [worker.workerId],
          requiredPool: pool,
          requestId: REQ_2,
          runId: RUN_2,
          stepId: STEP_2,
          projectId: PROJECT_A,
        });
        assert.isTrue(Option.isNone(yield* next));
        assert.deepStrictEqual(yield* manager.listSlots({ poolKind: pool }), [held]);
        yield* manager.releaseSlot(held.slotId, RUN_1);
        yield* sync;
        assert.strictEqual(Option.getOrThrow(yield* next).slotId, "resized:" + pool + ":1");
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "strictly partitions interactive and headless pools so headless jobs can NEVER claim interactive slots",
    () =>
      Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const manager = yield* SlotPoolManager.SlotPoolManager;

        // Worker has 2 interactive slots and 1 headless slot.
        const mac1 = makeWorker("mac-runner-01", 2, 1);
        yield* manager.syncWorkerSlots([
          mac1,
          {
            ...makeWorker("remote", 0, 1),
            labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
          },
        ]);

        const allSlots = yield* manager.listSlots();
        assert.strictEqual(allSlots.length, 3);
        assert.strictEqual(allSlots.filter((s) => s.poolKind === "interactive").length, 2);
        assert.strictEqual(allSlots.filter((s) => s.poolKind === "headless").length, 1);

        // Claim the single headless slot.
        const headless1 = yield* manager.claimFirstAvailableSlot({
          candidateWorkerIds: [mac1.workerId],
          requiredPool: "headless",
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_A,
          assignedAtMs: 1_000,
        });
        assert.isTrue(Option.isSome(headless1));
        if (Option.isSome(headless1)) {
          assert.strictEqual(headless1.value.poolKind, "headless");
          assert.strictEqual(headless1.value.slotId, SlotId.make("mac-runner-01:headless:1"));
        }

        // Second headless job MUST NOT steal any of the 2 free interactive slots!
        const headless2 = yield* manager.claimFirstAvailableSlot({
          candidateWorkerIds: [mac1.workerId],
          requiredPool: "headless",
          requestId: REQ_2,
          runId: RUN_2,
          stepId: STEP_2,
          projectId: PROJECT_A,
          assignedAtMs: 2_000,
        });
        assert.isTrue(Option.isNone(headless2));

        // Direct claimSlot attempt targeting an interactive slot with requiredPool='headless' fails with pool_mismatch!
        const mismatchError = yield* Effect.flip(
          manager.claimSlot({
            slotId: SlotId.make("mac-runner-01:interactive:1"),
            requiredPool: "headless",
            requestId: REQ_2,
            runId: RUN_2,
            stepId: STEP_2,
            projectId: PROJECT_A,
            assignedAtMs: 2_000,
          }),
        );
        assert.strictEqual(mismatchError.reason, "pool_mismatch");

        // Interactive slots remain completely free and claimable for interactive jobs.
        const occupancy = yield* manager.getPoolOccupancy();
        assert.deepStrictEqual(occupancy, {
          interactiveOccupied: 0,
          interactiveTotal: 2,
          headlessOccupied: 1,
          headlessTotal: 1,
        });

        const interactiveClaim = yield* manager.claimSlot({
          slotId: SlotId.make("mac-runner-01:interactive:1"),
          requiredPool: "interactive",
          requestId: REQ_2,
          runId: RUN_2,
          stepId: STEP_2,
          projectId: PROJECT_B,
          assignedAtMs: 3_000,
        });
        assert.strictEqual(interactiveClaim.poolKind, "interactive");
        assert.strictEqual(interactiveClaim.occupiedByRequestId, REQ_2);

        // Claiming an already occupied slot fails with slot_unavailable.
        const occupiedErr = yield* Effect.flip(
          manager.claimSlot({
            slotId: SlotId.make("mac-runner-01:interactive:1"),
            requiredPool: "interactive",
            requestId: REQ_1,
            runId: RUN_1,
            stepId: STEP_1,
            projectId: PROJECT_A,
            assignedAtMs: 3_100,
          }),
        );
        assert.strictEqual(occupiedErr.reason, "slot_unavailable");
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "supports atomic slot handoff via transferSlot (C2-11) and forbids cross-project transfers",
    () =>
      Effect.gen(function* () {
        yield* runSchedulerMigrations();
        const manager = yield* SlotPoolManager.SlotPoolManager;

        const mac1 = makeWorker("mac-runner-01", 1, 1);
        yield* manager.syncWorkerSlots([mac1]);

        const claimed = yield* manager.claimSlot({
          slotId: SlotId.make("mac-runner-01:interactive:1"),
          requiredPool: "interactive",
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_A,
          assignedAtMs: 1_000,
        });

        // Wrong owner run rejected.
        const wrongOwner = yield* Effect.flip(
          manager.transferSlot({
            slotId: claimed.slotId,
            fromRunId: FactoryRunId.make("run:other"),
            toRunId: RUN_2,
            toStepId: STEP_2,
            projectId: PROJECT_A,
            nowMs: 2_000,
          }),
        );
        assert.strictEqual(wrongOwner.reason, "invalid_input");

        // Cross-project transfer strictly rejected.
        const crossProject = yield* Effect.flip(
          manager.transferSlot({
            slotId: claimed.slotId,
            fromRunId: RUN_1,
            toRunId: RUN_2,
            toStepId: STEP_2,
            projectId: PROJECT_B,
            nowMs: 2_000,
          }),
        );
        assert.strictEqual(crossProject.reason, "project_not_allowed");

        const child = yield* manager.claimSlot({
          slotId: SlotId.make("mac-runner-01:headless:1"),
          requiredPool: "headless",
          requestId: REQ_2,
          runId: RUN_2,
          stepId: STEP_2,
          projectId: PROJECT_A,
          assignedAtMs: 2_100,
        });
        const handoff = manager.transferSlot({
          slotId: claimed.slotId,
          fromRunId: RUN_1,
          toRunId: RUN_2,
          toStepId: STEP_2,
          toRequestId: REQ_2,
          projectId: PROJECT_A,
          nowMs: 2_500,
        });
        assert.strictEqual((yield* handoff.pipe(Effect.flip)).reason, "slot_unavailable");
        const unchanged = yield* manager.findActiveSlotForRequest(REQ_1);
        assert.deepStrictEqual(Option.getOrThrow(unchanged), claimed);
        yield* manager.releaseSlot(child.slotId);
        const transferred = yield* handoff;
        assert.strictEqual(transferred.slotId, claimed.slotId);
        assert.strictEqual(transferred.occupiedByRunId, RUN_2);
        assert.strictEqual(transferred.occupiedByStepId, STEP_2);
        assert.strictEqual(transferred.occupiedByRequestId, REQ_2);
        assert.strictEqual(transferred.occupiedByProjectId, PROJECT_A);
        assert.strictEqual(transferred.assignedAtMs, 2_500);

        const activeForReq2 = yield* manager.findActiveSlotForRequest(REQ_2);
        assert.isTrue(Option.isSome(activeForReq2));

        // Release slot clears occupancy cleanly.
        const released = yield* manager.releaseSlot(claimed.slotId);
        assert.isNull(released.occupiedByRequestId);
        assert.isNull(released.occupiedByRunId);
        assert.isNull(released.assignedAtMs);

        // Missing slot returns not_found on release and transfer.
        const notFoundErr = yield* Effect.flip(manager.releaseSlot(SlotId.make("missing:slot:1")));
        assert.strictEqual(notFoundErr.reason, "not_found");
      }).pipe(Effect.provide(testLayer())),
  );
});
