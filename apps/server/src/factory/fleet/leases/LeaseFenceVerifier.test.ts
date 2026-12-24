import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as FactoryCoordinator from "../../FactoryCoordinator.ts";
import { runFactoryMigrations } from "../../FactoryMigrations.ts";
import { LeaseFenceVerifierPort } from "./LeaseFenceVerifierPort.ts";
import { LeasePort } from "./LeasePort.ts";
import { WorkerRegistryPort } from "../registry/WorkerRegistryPort.ts";
import { runFleetMigrations } from "../registry/FleetMigrations.ts";
import * as WorkerRegistry from "../registry/WorkerRegistry.ts";
import * as LeaseFenceVerifier from "./LeaseFenceVerifier.ts";
import * as LeaseStore from "./LeaseStore.ts";

const makeTestLayer = (now: () => number) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const registry = WorkerRegistry.layerWith({ signingSecret: "verifier-secret", now }).pipe(
    Layer.provide(sqlite),
  );
  const leases = LeaseStore.layerWith({ now }).pipe(
    Layer.provide(Layer.mergeAll(sqlite, registry)),
  );
  const verifier = LeaseFenceVerifier.layerWith({ now }).pipe(
    Layer.provide(Layer.mergeAll(leases, registry)),
  );
  const coordinator = FactoryCoordinator.layer.pipe(
    Layer.provide(Layer.mergeAll(sqlite, verifier)),
  );
  return Layer.mergeAll(sqlite, registry, leases, verifier, coordinator);
};

it.effect(
  "rejects stale fences, cross-project mismatches, and revoked workers on effects, coordinator checks, and artifact uploads",
  () => {
    let currentMs = 1_700_000_000_000;
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* runFleetMigrations();

      const registry = yield* WorkerRegistryPort;
      const leases = yield* LeasePort;
      const verifier = yield* LeaseFenceVerifierPort;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");
      const requestId = FactoryRequestId.make("req:fence-1");
      const runId = FactoryRunId.make("run:fence-1");
      const stepId = FactoryStepId.make("step:fence-1");
      const attempt1 = FactoryAttemptId.make("att:fence-1");
      const attempt2 = FactoryAttemptId.make("att:fence-2");
      const emitter1 = FactoryEmitterId.make("emit:worker-1");
      const emitter2 = FactoryEmitterId.make("emit:worker-2");

      const w1 = yield* registry.enroll({
        workerId: WorkerId.make("worker-1"),
        hostName: "mac-1.local",
        os: "macos",
        allowedProjectIds: [projectAlpha],
        capabilities: ["os.macos"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      });
      const w2 = yield* registry.enroll({
        workerId: WorkerId.make("worker-2"),
        hostName: "mac-2.local",
        os: "macos",
        allowedProjectIds: [projectAlpha],
        capabilities: ["os.macos"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      });

      // Acquire lease 1 (fence 1) for worker-1 and mirror attempt in FactoryCoordinator.
      const lease1 = yield* leases.acquire({
        workerId: w1.worker.workerId,
        projectId: projectAlpha,
        requestId,
        runId,
        stepId,
        attemptId: attempt1,
        slotId: SlotId.make("slot:1"),
        poolKind: "interactive",
        emitterId: emitter1,
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 10_000,
      });

      const coordFence = yield* coordinator.registerAttempt({
        attemptId: attempt1,
        requestId,
        runId,
        stepId,
        parentStepId: null,
        label: "build",
      });
      assert.strictEqual(coordFence, lease1.fenceToken);
      yield* coordinator.bindEmitter({ attemptId: attempt1, emitterId: emitter1 });
      const opened = yield* coordinator.openEmitterEpoch(emitter1, (emitterEpoch) => ({
        eventId: FactoryEventId.make(`handshake:${emitterEpoch}`),
        requestId,
        runId,
        stepId,
        attemptId: attempt1,
        turnEpoch: null,
        leaseFence: lease1.fenceToken,
        emitterId: emitter1,
        emitterEpoch,
        sourceSeq: 0,
        observedAt: currentMs,
        replayed: false,
        kind: "liveness",
        label: "Runner connected",
        payload: {
          type: "handshake",
          clockOffsetMs: 0,
          clockUncertaintyMs: 0,
        },
      }));
      assert.isFalse(opened.event.late);
      const emitterEpoch1 = opened.event.emitterEpoch;
      const turnEpoch1 = yield* coordinator.beginTurn(attempt1);

      // Active fence 1 passes effect, coordinator, and artifact checks.
      const effectOk = yield* verifier.verifyLeaseForEffect({
        requestId,
        stepId,
        attemptId: attempt1,
        leaseFence: lease1.fenceToken,
        emitterId: emitter1,
        emitterEpoch: emitterEpoch1,
      });
      assert.isTrue(effectOk.valid);

      const coordOk = yield* coordinator.isCurrent({
        attemptId: attempt1,
        leaseFence: lease1.fenceToken,
        emitterId: emitter1,
        emitterEpoch: emitterEpoch1,
        turnEpoch: turnEpoch1,
      });
      assert.isTrue(coordOk);

      const artifactOk = yield* verifier.verifyWorkerAccessForArtifact({
        requestId,
        stepId,
        attemptId: attempt1,
        leaseFence: lease1.fenceToken,
        workerId: w1.worker.workerId,
        projectId: projectAlpha,
      });
      assert.isTrue(artifactOk.valid);

      // Cross-project artifact upload is rejected with project_mismatch.
      const wrongProject = yield* verifier.verifyWorkerAccessForArtifact({
        requestId,
        stepId,
        attemptId: attempt1,
        leaseFence: lease1.fenceToken,
        workerId: w1.worker.workerId,
        projectId: projectBeta,
      });
      assert.isFalse(wrongProject.valid);
      assert.strictEqual(wrongProject.reason, "project_mismatch");

      // Lease 1 expires; worker-2 acquires fence 2.
      currentMs += 15_000;
      const lease2 = yield* leases.acquire({
        workerId: w2.worker.workerId,
        projectId: projectAlpha,
        requestId,
        runId,
        stepId,
        attemptId: attempt2,
        slotId: SlotId.make("slot:2"),
        poolKind: "interactive",
        emitterId: emitter2,
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 30_000,
      });
      assert.strictEqual(lease2.fenceToken, FactoryLeaseFence.make(2));

      // Stale worker-1 (fence 1) is now rejected everywhere!
      const staleEffect = yield* verifier.verifyLeaseForEffect({
        requestId,
        stepId,
        attemptId: attempt1,
        leaseFence: lease1.fenceToken,
        emitterId: emitter1,
        emitterEpoch: emitterEpoch1,
      });
      assert.isFalse(staleEffect.valid);
      assert.strictEqual(staleEffect.reason, "stale_fence");

      // Coordinator's Wave 0 seam automatically rejects stale attempt1 via LeaseFenceVerifierPort!
      const coordStale = yield* coordinator.isCurrent({
        attemptId: attempt1,
        leaseFence: lease1.fenceToken,
        emitterId: emitter1,
        emitterEpoch: emitterEpoch1,
        turnEpoch: turnEpoch1,
      });
      assert.isFalse(coordStale);

      const staleArtifact = yield* verifier.verifyWorkerAccessForArtifact({
        requestId,
        stepId,
        attemptId: attempt1,
        leaseFence: lease1.fenceToken,
        workerId: w1.worker.workerId,
        projectId: projectAlpha,
      });
      assert.isFalse(staleArtifact.valid);
      assert.strictEqual(staleArtifact.reason, "stale_fence");

      // Revoking active owner worker-2 immediately rejects fence 2 even before lease expiry!
      yield* registry.revoke(w2.worker.workerId, "Immediate security revoke");

      const revokedEffect = yield* verifier.verifyLeaseForEffect({
        requestId,
        stepId,
        attemptId: attempt2,
        leaseFence: lease2.fenceToken,
        emitterId: emitter2,
        emitterEpoch: FactoryEmitterEpoch.make(1),
      });
      assert.isFalse(revokedEffect.valid);
      assert.strictEqual(revokedEffect.reason, "worker_revoked");

      const revokedArtifact = yield* verifier.verifyWorkerAccessForArtifact({
        requestId,
        stepId,
        attemptId: attempt2,
        leaseFence: lease2.fenceToken,
        workerId: w2.worker.workerId,
        projectId: projectAlpha,
      });
      assert.isFalse(revokedArtifact.valid);
      assert.strictEqual(revokedArtifact.reason, "worker_revoked");
    }).pipe(Effect.provide(makeTestLayer(() => currentMs)));
  },
);

it.effect.each(["release", "expiry"] as const)(
  "rejects effects after lease %s during the worker lookup",
  (change) => {
    let now = 1_000;
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      const registry = yield* WorkerRegistryPort;
      const leases = yield* LeasePort;
      const workerId = WorkerId.make("slow-lookup");
      yield* registry.enroll({
        workerId,
        hostName: "slow.local",
        os: "linux",
        capabilities: ["os.linux"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 1,
      });
      const lease = yield* leases.acquire({
        workerId,
        projectId: ProjectId.make("alpha"),
        requestId: FactoryRequestId.make("request"),
        runId: FactoryRunId.make("run"),
        stepId: FactoryStepId.make("check"),
        attemptId: FactoryAttemptId.make("attempt"),
        slotId: SlotId.make("slot"),
        poolKind: "headless",
        emitterId: FactoryEmitterId.make("runner"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 10_000,
      });
      const verifier = yield* LeaseFenceVerifierPort.pipe(
        Effect.provide(
          LeaseFenceVerifier.layerWith({ now: () => now }).pipe(
            Layer.provide(
              Layer.succeed(WorkerRegistryPort, {
                ...registry,
                getWorker: (id) =>
                  registry.getWorker(id).pipe(
                    Effect.tap(() =>
                      change === "release"
                        ? leases.release(lease).pipe(Effect.orDie, Effect.asVoid)
                        : Effect.sync(() => {
                            now = lease.expiresAtMs;
                          }),
                    ),
                  ),
              }),
            ),
          ),
        ),
      );
      const verdict = yield* verifier.verifyLeaseForEffect({
        ...lease,
        leaseFence: lease.fenceToken,
      });
      assert.isFalse(verdict.valid);
    }).pipe(Effect.provide(makeTestLayer(() => now)));
  },
);

it.effect("default LeaseFenceVerifier.layer constructs cleanly", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    const verifier = yield* LeaseFenceVerifierPort;
    const result = yield* verifier.verifyLeaseForEffect({
      requestId: FactoryRequestId.make("req:none"),
      stepId: FactoryStepId.make("step:none"),
      attemptId: FactoryAttemptId.make("att:none"),
      leaseFence: FactoryLeaseFence.make(1),
      emitterId: FactoryEmitterId.make("emit:none"),
    });
    assert.isFalse(result.valid);
    assert.strictEqual(result.reason, "not_found");
  }).pipe(
    Effect.provide(
      (() => {
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const registry = WorkerRegistry.layer.pipe(Layer.provide(sqlite));
        const leases = LeaseStore.layer.pipe(Layer.provide(Layer.mergeAll(sqlite, registry)));
        const verifier = LeaseFenceVerifier.layer.pipe(
          Layer.provide(Layer.mergeAll(leases, registry)),
        );
        return Layer.mergeAll(sqlite, registry, leases, verifier);
      })(),
    ),
  ),
);
