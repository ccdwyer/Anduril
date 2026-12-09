import { assert, describe, it } from "@effect/vitest";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  NonNegativeInt,
  ProjectId,
  TrimmedNonEmptyString,
  WorkerId,
  WorkflowEdgeId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeFakeLeaseStore,
  makeFakeScheduler,
  makeFakeWorkerRegistry,
} from "../c1/fakes/FakeC1Ports.ts";
import { LeasePort } from "../c1/ports/LeasePort.ts";
import { SchedulerPort } from "../c1/ports/SchedulerPort.ts";
import { runWorkflowCompositionMigrations } from "./WorkflowCompositionMigrations.ts";
import * as WorkflowResourceManager from "./WorkflowResourceManager.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");

const makeTestEnv = () => {
  const registry = makeFakeWorkerRegistry();
  const leaseStore = makeFakeLeaseStore({ workerRegistry: registry });
  const scheduler = makeFakeScheduler({ workerRegistry: registry });

  const layer = WorkflowResourceManager.layer.pipe(
    Layer.provideMerge(Layer.succeed(SchedulerPort, SchedulerPort.of(scheduler.service))),
    Layer.provideMerge(Layer.succeed(LeasePort, LeasePort.of(leaseStore.service))),
    Layer.provideMerge(Layer.effectDiscard(runWorkflowCompositionMigrations())),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

  return { registry, leaseStore, scheduler, layer };
};

describe("WorkflowResourceManager (C2-11)", () => {
  it.effect(
    "transfers the sole Mac interactive simulator slot from parent to child without deadlock and leaves 0 leaked resources on cleanup",
    () => {
      const env = makeTestEnv();
      return Effect.gen(function* () {
        // Enroll a single Mac worker with 1 interactive simulator slot.
        const { worker } = yield* env.registry.service.enroll({
          workerId: WorkerId.make("mac-sim-01"),
          hostName: TrimmedNonEmptyString.make("mac-sim-01.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: NonNegativeInt.make(1),
          headlessSlotsTotal: NonNegativeInt.make(1),
        });

        const parentRunId = FactoryRunId.make("run:parent-1");
        const parentStepId = FactoryStepId.make("step:parent-1");
        const parentReqId = FactoryRequestId.make("req:parent-1");

        const assigned = yield* env.scheduler.service.requestSlot({
          requestId: parentReqId,
          runId: parentRunId,
          stepId: parentStepId,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
        });
        assert.strictEqual(assigned._tag, "Assigned");
        if (assigned._tag !== "Assigned") return;

        const resources = yield* WorkflowResourceManager.WorkflowResourceManager;
        yield* resources.registerSlot(parentRunId, assigned.slot.slotId);

        const childRunId = FactoryRunId.make("run:child-1");
        const childStepId = FactoryStepId.make("step:child-1");
        const edgeId = WorkflowEdgeId.make("edge:transfer-1");

        // Atomically transfer the sole interactive slot to the child run.
        const handoff = yield* resources.prepareSlotHandoff({
          edgeId,
          parentRunId,
          childRunId,
          childStepId,
          projectId: PROJECT_ALPHA,
          slotHandoff: "transfer_to_child",
          slotId: assigned.slot.slotId,
        });

        assert.isTrue(handoff.slotTransferred);
        assert.isFalse(handoff.releasedBeforeCall);
        assert.strictEqual(handoff.slot?.occupiedByRunId, childRunId);

        // Acquire a lease & hold on the child run.
        const childLease = yield* env.leaseStore.service.acquire({
          workerId: worker.workerId,
          projectId: PROJECT_ALPHA,
          requestId: parentReqId,
          runId: childRunId,
          stepId: childStepId,
          attemptId: FactoryAttemptId.make("att:child-1"),
          slotId: assigned.slot.slotId,
          poolKind: "interactive",
          emitterId: FactoryEmitterId.make("worker:mac-sim-01"),
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 60_000,
        });
        let holdReleased = false;
        yield* resources.registerLease(childRunId, childLease);
        yield* resources.registerHold(childRunId, {
          holdId: "hold:pub-1",
          kind: "publication",
          release: () =>
            Effect.sync(() => {
              holdReleased = true;
            }),
        });

        // Verify SQLite recorded the transfer.
        const sql = yield* SqlClient.SqlClient;
        const transfersBefore = yield* sql<{ readonly state: string }>`
          SELECT state FROM factory_workflow_slot_transfers WHERE edge_id = ${edgeId}
        `;
        assert.strictEqual(transfersBefore[0]?.state, "transferred");

        // Interrupt a guarded child execution and confirm Effect.ensuring leaves 0 leaked slots, leases, or holds.
        const started = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          resources.withGuaranteedCleanup(
            [childRunId],
            "child_cancelled",
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            }),
          ),
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);

        const after = yield* resources.inspectActiveResources();
        assert.strictEqual(after.activeSlots.length, 0);
        assert.strictEqual(after.activeLeases.length, 0);
        assert.strictEqual(after.activeHolds.length, 0);
        assert.isTrue(holdReleased);

        const transfersAfter = yield* sql<{ readonly state: string }>`
          SELECT state FROM factory_workflow_slot_transfers WHERE edge_id = ${edgeId}
        `;
        assert.strictEqual(transfersAfter[0]?.state, "released");
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "releases parent slot before Call (`release_before_call`) so child acquires the sole slot without deadlock",
    () => {
      const env = makeTestEnv();
      return Effect.gen(function* () {
        yield* env.registry.service.enroll({
          workerId: WorkerId.make("mac-sim-02"),
          hostName: TrimmedNonEmptyString.make("mac-sim-02.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: NonNegativeInt.make(1),
          headlessSlotsTotal: NonNegativeInt.make(0),
        });

        const parentRunId = FactoryRunId.make("run:parent-2");
        const assigned = yield* env.scheduler.service.requestSlot({
          requestId: FactoryRequestId.make("req:parent-2"),
          runId: parentRunId,
          stepId: FactoryStepId.make("step:parent-2"),
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
        });
        assert.strictEqual(assigned._tag, "Assigned");
        if (assigned._tag !== "Assigned") return;

        const resources = yield* WorkflowResourceManager.WorkflowResourceManager;
        const handoff = yield* resources.prepareSlotHandoff({
          edgeId: WorkflowEdgeId.make("edge:release-1"),
          parentRunId,
          childRunId: FactoryRunId.make("run:child-2"),
          childStepId: FactoryStepId.make("step:child-2"),
          projectId: PROJECT_ALPHA,
          slotHandoff: "release_before_call",
          slotId: assigned.slot.slotId,
        });

        assert.isFalse(handoff.slotTransferred);
        assert.isTrue(handoff.releasedBeforeCall);

        // Now child can acquire the sole interactive slot immediately (Assigned, NOT Queued).
        const childSlot = yield* env.scheduler.service.requestSlot({
          requestId: FactoryRequestId.make("req:child-2"),
          runId: FactoryRunId.make("run:child-2"),
          stepId: FactoryStepId.make("step:child-2"),
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
        });
        assert.strictEqual(childSlot._tag, "Assigned");

        yield* resources.releaseRunResources(FactoryRunId.make("run:child-2"), "done");
        const after = yield* resources.inspectActiveResources();
        assert.strictEqual(after.activeSlots.length, 0);
        assert.strictEqual(after.activeLeases.length, 0);
        assert.strictEqual(after.activeHolds.length, 0);
      }).pipe(Effect.provide(env.layer));
    },
  );
});
