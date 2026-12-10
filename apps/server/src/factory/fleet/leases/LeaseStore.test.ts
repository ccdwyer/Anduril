import { assert, it } from "@effect/vitest";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  SlotId,
  WorkerId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { LeasePort } from "../../c1/ports/LeasePort.ts";
import { WorkerRegistryPort } from "../../c1/ports/WorkerRegistryPort.ts";
import { runFleetMigrations } from "../registry/FleetMigrations.ts";
import * as WorkerRegistry from "../registry/WorkerRegistry.ts";
import * as LeaseStore from "./LeaseStore.ts";

const makeTestLayer = (now: () => number) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const registry = WorkerRegistry.layerWith({ signingSecret: "lease-test-secret", now }).pipe(
    Layer.provide(sqlite),
  );
  const leases = LeaseStore.layerWith({ now }).pipe(
    Layer.provide(Layer.mergeAll(sqlite, registry)),
  );
  return Layer.mergeAll(sqlite, registry, leases);
};

it.effect(
  "concurrent racers for the same step produce strictly 1 active lease with fence 1",
  () => {
    const currentMs = 1_700_000_000_000;
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      const sql = yield* SqlClient.SqlClient;
      const registry = yield* WorkerRegistryPort;
      const leases = yield* LeasePort;

      const projectAlpha = ProjectId.make("project-alpha");
      const stepId = FactoryStepId.make("step:race-1");

      const workerIds = [
        WorkerId.make("racer-1"),
        WorkerId.make("racer-2"),
        WorkerId.make("racer-3"),
        WorkerId.make("racer-4"),
      ] as const;

      for (const workerId of workerIds) {
        yield* registry.enroll({
          workerId,
          hostName: `${workerId}.local`,
          os: "macos",
          capabilities: ["os.macos"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        });
      }

      const exits = yield* Effect.all(
        workerIds.map((workerId, idx) =>
          Effect.exit(
            leases.acquire({
              workerId,
              projectId: projectAlpha,
              requestId: FactoryRequestId.make("req:race"),
              runId: FactoryRunId.make("run:race"),
              stepId,
              attemptId: FactoryAttemptId.make(`att:race:${idx}`),
              slotId: SlotId.make(`slot:${idx}`),
              poolKind: "interactive",
              emitterId: FactoryEmitterId.make(`emit:${idx}`),
              emitterEpoch: FactoryEmitterEpoch.make(1),
              ttlMs: 30_000,
            }),
          ),
        ),
        { concurrency: "unbounded" },
      );

      const winners = exits.filter(Exit.isSuccess);
      const losers = exits.filter(Exit.isFailure);

      assert.strictEqual(winners.length, 1);
      assert.strictEqual(losers.length, workerIds.length - 1);
      assert.strictEqual(winners[0]!.value.fenceToken, 1);

      const activeRows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM factory_fleet_leases WHERE step_id = ${stepId} AND active = 1
    `;
      assert.strictEqual(activeRows[0]!.count, 1);

      const activeOpt = yield* leases.getActiveLease(stepId);
      assert.isTrue(Option.isSome(activeOpt));
      assert.strictEqual(Option.getOrThrow(activeOpt).leaseId, winners[0]!.value.leaseId);
    }).pipe(Effect.provide(makeTestLayer(() => currentMs)));
  },
);

it.effect(
  "enforces strictly monotonic fences across expiry, release, drain, and worker revocation",
  () => {
    let currentMs = 1_700_000_000_000;
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      const registry = yield* WorkerRegistryPort;
      const leases = yield* LeasePort;

      const projectAlpha = ProjectId.make("project-alpha");
      const stepId = FactoryStepId.make("step:mono-1");

      const w1 = yield* registry.enroll({
        workerId: WorkerId.make("w1"),
        hostName: "w1.local",
        os: "macos",
        capabilities: ["os.macos"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      });
      const w2 = yield* registry.enroll({
        workerId: WorkerId.make("w2"),
        hostName: "w2.local",
        os: "macos",
        capabilities: ["os.macos"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      });

      // Fence 1 acquired by w1.
      const l1 = yield* leases.acquire({
        workerId: w1.worker.workerId,
        projectId: projectAlpha,
        requestId: FactoryRequestId.make("req:mono"),
        runId: FactoryRunId.make("run:mono"),
        stepId,
        attemptId: FactoryAttemptId.make("att:1"),
        slotId: SlotId.make("slot:1"),
        poolKind: "headless",
        emitterId: FactoryEmitterId.make("emit:1"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 10_000,
      });
      assert.strictEqual(l1.fenceToken, 1);

      // Draining w1 prevents new leases on another step, while letting l1 renew & release!
      yield* registry.drain(w1.worker.workerId, "upgrade");
      const drainNewErr = yield* leases
        .acquire({
          workerId: w1.worker.workerId,
          projectId: projectAlpha,
          requestId: FactoryRequestId.make("req:mono"),
          runId: FactoryRunId.make("run:mono"),
          stepId: FactoryStepId.make("step:other"),
          attemptId: FactoryAttemptId.make("att:other"),
          slotId: SlotId.make("slot:2"),
          poolKind: "headless",
          emitterId: FactoryEmitterId.make("emit:1"),
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 10_000,
        })
        .pipe(Effect.flip);
      assert.strictEqual(drainNewErr.reason, "worker_draining");

      currentMs += 5_000;
      const renewed = yield* leases.renew({
        leaseId: l1.leaseId,
        workerId: w1.worker.workerId,
        fenceToken: l1.fenceToken,
        extendTtlMs: 10_000,
      });
      assert.strictEqual(renewed.expiresAtMs, currentMs + 10_000);

      // Expire l1 -> verifyActiveFence reports lease_expired; w2 takes over with fence 2.
      currentMs += 15_000;
      const expiredCheck = yield* leases.verifyActiveFence({
        stepId,
        fenceToken: l1.fenceToken,
        workerId: w1.worker.workerId,
      });
      assert.isFalse(expiredCheck.valid);
      assert.strictEqual(expiredCheck.reason, "lease_expired");

      const l2 = yield* leases.acquire({
        workerId: w2.worker.workerId,
        projectId: projectAlpha,
        requestId: FactoryRequestId.make("req:mono"),
        runId: FactoryRunId.make("run:mono"),
        stepId,
        attemptId: FactoryAttemptId.make("att:2"),
        slotId: SlotId.make("slot:2"),
        poolKind: "headless",
        emitterId: FactoryEmitterId.make("emit:2"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 20_000,
      });
      assert.strictEqual(l2.fenceToken, 2);

      // Stale fence 1 is rejected while fence 2 is active.
      const staleCheck = yield* leases.verifyActiveFence({
        stepId,
        fenceToken: l1.fenceToken,
        workerId: w1.worker.workerId,
      });
      assert.isFalse(staleCheck.valid);
      assert.strictEqual(staleCheck.reason, "stale_fence");

      // Release l2 -> w2 re-acquires fence 3.
      yield* leases.release({
        leaseId: l2.leaseId,
        workerId: w2.worker.workerId,
        fenceToken: l2.fenceToken,
      });
      const l3 = yield* leases.acquire({
        workerId: w2.worker.workerId,
        projectId: projectAlpha,
        requestId: FactoryRequestId.make("req:mono"),
        runId: FactoryRunId.make("run:mono"),
        stepId,
        attemptId: FactoryAttemptId.make("att:3"),
        slotId: SlotId.make("slot:2"),
        poolKind: "headless",
        emitterId: FactoryEmitterId.make("emit:2"),
        emitterEpoch: FactoryEmitterEpoch.make(2),
        ttlMs: 20_000,
      });
      assert.strictEqual(l3.fenceToken, 3);

      // Revoke w2 and its leases -> fence 3 fails with worker_revoked / lease_revoked.
      const revokedList = yield* leases.revokeForWorker(w2.worker.workerId);
      assert.strictEqual(revokedList.length, 1);
      assert.strictEqual(revokedList[0]!.leaseId, l3.leaseId);

      const revokedLeaseCheck = yield* leases.verifyActiveFence({
        stepId,
        fenceToken: l3.fenceToken,
      });
      assert.isFalse(revokedLeaseCheck.valid);
      assert.strictEqual(revokedLeaseCheck.reason, "lease_revoked");

      yield* registry.revoke(w2.worker.workerId, "Compromised");
      const revokedAcquireErr = yield* leases
        .acquire({
          workerId: w2.worker.workerId,
          projectId: projectAlpha,
          requestId: FactoryRequestId.make("req:mono"),
          runId: FactoryRunId.make("run:mono"),
          stepId,
          attemptId: FactoryAttemptId.make("att:4"),
          slotId: SlotId.make("slot:2"),
          poolKind: "headless",
          emitterId: FactoryEmitterId.make("emit:2"),
          emitterEpoch: FactoryEmitterEpoch.make(3),
          ttlMs: 20_000,
        })
        .pipe(Effect.flip);
      assert.strictEqual(revokedAcquireErr.reason, "worker_revoked");

      const allLeases = yield* leases.listLeases({ projectId: projectAlpha });
      assert.strictEqual(allLeases.length, 3);
      const activeOnly = yield* leases.listLeases({ projectId: projectAlpha, activeOnly: true });
      assert.strictEqual(activeOnly.length, 0);
    }).pipe(Effect.provide(makeTestLayer(() => currentMs)));
  },
);

it.effect(
  "R2-S2-06: two concurrent requests running the same step:implement acquire independent leases and fences cleanly",
  () => {
    const currentMs = 1_700_000_000_000;
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      const registry = yield* WorkerRegistryPort;
      const leases = yield* LeasePort;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");
      const sharedStepId = FactoryStepId.make("step:implement");

      const w1 = yield* registry.enroll({
        workerId: WorkerId.make("worker-req-a"),
        hostName: "mac-a.local",
        os: "macos",
        capabilities: ["os.macos"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      });
      const w2 = yield* registry.enroll({
        workerId: WorkerId.make("worker-req-b"),
        hostName: "mac-b.local",
        os: "macos",
        capabilities: ["os.macos"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      });

      const reqA = FactoryRequestId.make("req:concurrent-a");
      const reqB = FactoryRequestId.make("req:concurrent-b");

      const leaseA = yield* leases.acquire({
        workerId: w1.worker.workerId,
        projectId: projectAlpha,
        requestId: reqA,
        runId: FactoryRunId.make("run:a"),
        stepId: sharedStepId,
        attemptId: FactoryAttemptId.make("att:a:1"),
        slotId: SlotId.make("slot:a:1"),
        poolKind: "headless",
        emitterId: FactoryEmitterId.make("emit:a"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 30_000,
      });
      const leaseB = yield* leases.acquire({
        workerId: w2.worker.workerId,
        projectId: projectBeta,
        requestId: reqB,
        runId: FactoryRunId.make("run:b"),
        stepId: sharedStepId,
        attemptId: FactoryAttemptId.make("att:b:1"),
        slotId: SlotId.make("slot:b:1"),
        poolKind: "headless",
        emitterId: FactoryEmitterId.make("emit:b"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 30_000,
      });

      // Both requests hold independent active leases with fence 1!
      assert.strictEqual(leaseA.fenceToken, 1);
      assert.strictEqual(leaseB.fenceToken, 1);
      assert.notStrictEqual(leaseA.leaseId, leaseB.leaseId);

      // Same request still enforces at-most-1 active lease on step:implement.
      const dupA = yield* leases
        .acquire({
          workerId: w2.worker.workerId,
          projectId: projectAlpha,
          requestId: reqA,
          runId: FactoryRunId.make("run:a"),
          stepId: sharedStepId,
          attemptId: FactoryAttemptId.make("att:a:2"),
          slotId: SlotId.make("slot:a:2"),
          poolKind: "headless",
          emitterId: FactoryEmitterId.make("emit:a2"),
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 30_000,
        })
        .pipe(Effect.flip);
      assert.strictEqual(dupA.reason, "lease_conflict");

      // Releasing reqA and re-acquiring increments ONLY reqA's fence to 2 while reqB stays at 1.
      yield* leases.release({
        leaseId: leaseA.leaseId,
        workerId: w1.worker.workerId,
        fenceToken: leaseA.fenceToken,
      });
      const leaseA2 = yield* leases.acquire({
        workerId: w1.worker.workerId,
        projectId: projectAlpha,
        requestId: reqA,
        runId: FactoryRunId.make("run:a"),
        stepId: sharedStepId,
        attemptId: FactoryAttemptId.make("att:a:2"),
        slotId: SlotId.make("slot:a:1"),
        poolKind: "headless",
        emitterId: FactoryEmitterId.make("emit:a"),
        emitterEpoch: FactoryEmitterEpoch.make(2),
        ttlMs: 30_000,
      });
      assert.strictEqual(leaseA2.fenceToken, 2);

      // Both active fences verify cleanly when scoped by request/attempt.
      const checkA2 = yield* leases.verifyActiveFence({
        stepId: sharedStepId,
        attemptId: leaseA2.attemptId,
        fenceToken: leaseA2.fenceToken,
        workerId: w1.worker.workerId,
        ...({ requestId: reqA } as object),
      });
      const checkB1 = yield* leases.verifyActiveFence({
        stepId: sharedStepId,
        attemptId: leaseB.attemptId,
        fenceToken: leaseB.fenceToken,
        workerId: w2.worker.workerId,
        ...({ requestId: reqB } as object),
      });
      assert.isTrue(checkA2.valid);
      assert.isTrue(checkB1.valid);
    }).pipe(Effect.provide(makeTestLayer(() => currentMs)));
  },
);
