import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { FactoryCheckpointId } from "@t3tools/contracts/factoryCheckpoints";
import { SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeFakeCheckpointStore } from "../fakes/FakeFleetPorts.ts";
import { C1WorkerHttpGateway } from "../FleetGateways.ts";
import { CheckpointPort } from "../checkpoints/CheckpointPort.ts";
import { SchedulerPort } from "../scheduler/SchedulerPort.ts";
import { LeasePort } from "../leases/LeasePort.ts";
import { WorkerRegistryPort } from "./WorkerRegistryPort.ts";
import * as LeaseStore from "../leases/LeaseStore.ts";
import * as FleetScheduler from "../scheduler/FleetScheduler.ts";
import { runSchedulerMigrations } from "../scheduler/SchedulerMigrations.ts";
import { runFleetMigrations } from "./FleetMigrations.ts";
import * as WorkerAuthMiddleware from "./WorkerAuthMiddleware.ts";
import * as WorkerHttpHandler from "./WorkerHttpHandler.ts";
import * as WorkerRegistry from "./WorkerRegistry.ts";

const makeTestLayer = (now: () => number, afterRead: () => void) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const registry = WorkerRegistry.layerWith({ signingSecret: "http-test-secret", now }).pipe(
    Layer.provide(sqlite),
  );
  const leases = LeaseStore.layerWith({ now }).pipe(
    Layer.provide(Layer.mergeAll(sqlite, registry)),
  );
  const scheduler = FleetScheduler.liveLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, registry)));
  const store = makeFakeCheckpointStore({ now }).service;
  const checkpoints = Layer.succeed(CheckpointPort, {
    ...store,
    readDiffBundle: (id) => store.readDiffBundle(id).pipe(Effect.tap(() => Effect.sync(afterRead))),
  });
  const auth = WorkerAuthMiddleware.layer.pipe(Layer.provide(Layer.mergeAll(registry, leases)));
  const handler = WorkerHttpHandler.layer.pipe(
    Layer.provide(Layer.mergeAll(registry, leases, checkpoints, auth)),
  );
  const gateway = WorkerHttpHandler.gatewayLayer.pipe(Layer.provide(handler));
  return Layer.mergeAll(sqlite, registry, leases, checkpoints, auth, handler, gateway, scheduler);
};

it.effect(
  "handles checkin, lease-heartbeat, and fenced checkpoint PUT/GET routes with revocation and project ACL",
  () => {
    let currentMs = 1_700_000_000_000;
    let readMs = 0;
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      const registry = yield* WorkerRegistryPort;
      const leases = yield* LeasePort;
      const gateway = yield* C1WorkerHttpGateway;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");
      const stepId = FactoryStepId.make("step:http-1");
      const attemptId = FactoryAttemptId.make("att:http-1");
      const checkpointId = FactoryCheckpointId.make("ckpt:http-1");

      const workerA = yield* registry.enroll({
        workerId: WorkerId.make("worker-a"),
        hostName: "mac-a.local",
        os: "macos",
        allowedProjectIds: [projectAlpha],
        capabilities: ["os.macos"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      });
      const workerB = yield* registry.enroll({
        workerId: WorkerId.make("worker-b"),
        hostName: "mac-b.local",
        os: "macos",
        allowedProjectIds: [projectBeta],
        capabilities: ["os.macos"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      });

      // 1. POST /checkin
      const badCheckIn = yield* gateway.workerCheckIn({
        workerId: workerA.worker.workerId,
        authorizationHeader: "Bearer invalid",
        body: { clockOffsetMs: 5 },
      });
      assert.strictEqual(badCheckIn._tag, "Error");
      if (badCheckIn._tag === "Error") assert.strictEqual(badCheckIn.status, 401);

      const okCheckIn = yield* gateway.workerCheckIn({
        workerId: workerA.worker.workerId,
        authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
        body: { clockOffsetMs: -15, clockUncertaintyMs: 4 },
      });
      assert.strictEqual(okCheckIn._tag, "Json");
      if (okCheckIn._tag === "Json") assert.strictEqual(okCheckIn.status, 200);

      // 2. Acquire lease & POST /lease-heartbeat
      const lease = yield* leases.acquire({
        workerId: workerA.worker.workerId,
        projectId: projectAlpha,
        requestId: FactoryRequestId.make("req:http-1"),
        runId: FactoryRunId.make("run:http-1"),
        stepId,
        attemptId,
        slotId: SlotId.make("slot:1"),
        poolKind: "headless",
        emitterId: FactoryEmitterId.make("emit:1"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 30_000,
      });

      currentMs += 5_000;
      const heartbeat = yield* gateway.workerLeaseHeartbeat({
        workerId: workerA.worker.workerId,
        authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
        body: {
          leaseId: lease.leaseId,
          fenceToken: lease.fenceToken,
          extendTtlMs: 30_000,
        },
      });
      assert.strictEqual(heartbeat._tag, "Json");
      if (heartbeat._tag === "Json") assert.strictEqual(heartbeat.status, 200);

      const staleHeartbeat = yield* gateway.workerLeaseHeartbeat({
        workerId: workerA.worker.workerId,
        authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
        body: {
          leaseId: lease.leaseId,
          fenceToken: lease.fenceToken + 1,
          extendTtlMs: 30_000,
        },
      });
      assert.strictEqual(staleHeartbeat._tag, "Error");
      if (staleHeartbeat._tag === "Error") {
        assert.strictEqual(staleHeartbeat.status, 409);
        assert.strictEqual(staleHeartbeat.code, "stale_fence");
      }

      // 3. PUT /checkpoints/:checkpointId/bundle
      const diffText = "diff --git a/app.ts b/app.ts\n+export const ok = true;\n";
      const putMetadata = {
        projectId: projectAlpha,
        requestId: "req:http-1",
        runId: "run:http-1",
        stepId,
        attemptId,
        sourceCommit: "abc1234",
        dependencyLockHash: "a".repeat(64),
        intentRevision: FactoryIntentRevision.make(1),
        turnSummary: "Saved clean checkpoint before handoff",
      };
      const putPayload = new TextEncoder().encode(
        JSON.stringify({ ...putMetadata, uncommittedDiffText: diffText }),
      );

      // Stale fence on PUT is rejected with 409.
      const stalePut = yield* gateway.putCheckpointBundle({
        checkpointId,
        authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
        workerIdHeader: workerA.worker.workerId,
        leaseFenceHeader: "99",
        body: putPayload,
      });
      assert.strictEqual(stalePut._tag, "Error");
      if (stalePut._tag === "Error") assert.strictEqual(stalePut.status, 409);

      const concurrent = yield* leases.acquire({
        ...lease,
        requestId: FactoryRequestId.make("req:http-2"),
        runId: FactoryRunId.make("run:http-2"),
        slotId: SlotId.make("slot:2"),
        ttlMs: 30_000,
      });
      assert.strictEqual(concurrent.fenceToken, lease.fenceToken);
      const unscoped = yield* gateway.putCheckpointBundle({
        checkpointId: FactoryCheckpointId.make("ckpt:ambiguous"),
        authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
        workerIdHeader: workerA.worker.workerId,
        leaseFenceHeader: String(lease.fenceToken),
        body: new TextEncoder().encode(
          JSON.stringify({
            stepId,
            attemptId,
            sourceCommit: "abc1234",
            dependencyLockHash: "a".repeat(64),
            uncommittedDiffText: diffText,
            intentRevision: FactoryIntentRevision.make(1),
            turnSummary: "No request supplied",
          }),
        ),
      });
      assert.strictEqual(unscoped.status, 409);

      const uploadEncoded = (id: string, encoded: string, plain?: string) =>
        gateway.putCheckpointBundle({
          checkpointId: FactoryCheckpointId.make(id),
          authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
          workerIdHeader: workerA.worker.workerId,
          leaseFenceHeader: String(lease.fenceToken),
          body: new TextEncoder().encode(
            JSON.stringify({
              ...putMetadata,
              uncommittedDiffBase64: encoded,
              uncommittedDiffText: plain,
            }),
          ),
        });
      const encoded = Buffer.from(diffText).toString("base64");
      const damaged = yield* uploadEncoded("ckpt:damaged", "%%%");
      const conflicting = yield* uploadEncoded("ckpt:conflict", encoded, "different bytes");
      const valid = yield* uploadEncoded("ckpt:valid", encoded);
      assert.deepStrictEqual([damaged.status, conflicting.status, valid.status], [400, 400, 200]);

      // Valid active fence on PUT succeeds.
      const okPut = yield* gateway.putCheckpointBundle({
        checkpointId,
        authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
        workerIdHeader: workerA.worker.workerId,
        leaseFenceHeader: String(lease.fenceToken),
        body: putPayload,
      });
      assert.strictEqual(okPut._tag, "Json");
      if (okPut._tag === "Json") assert.strictEqual(okPut.status, 200);

      // Secret in diff is rejected with 422 checkpoint_secret_detected.
      const secretPayload = new TextEncoder().encode(
        JSON.stringify({
          projectId: projectAlpha,
          requestId: "req:http-1",
          runId: "run:http-1",
          stepId,
          attemptId,
          sourceCommit: "abc1234",
          dependencyLockHash: "a".repeat(64),
          uncommittedDiffText: "+const token = 'ghp_1234567890123456789012345';",
          intentRevision: FactoryIntentRevision.make(1),
          turnSummary: "Oops secret",
        }),
      );
      const secretPut = yield* gateway.putCheckpointBundle({
        checkpointId: FactoryCheckpointId.make("ckpt:secret"),
        authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
        workerIdHeader: workerA.worker.workerId,
        leaseFenceHeader: String(lease.fenceToken),
        body: secretPayload,
      });
      assert.strictEqual(secretPut._tag, "Error");
      if (secretPut._tag === "Error") {
        assert.strictEqual(secretPut.status, 422);
        assert.strictEqual(secretPut.code, "checkpoint_secret_detected");
      }

      // 4. GET /checkpoints/:checkpointId/bundle
      // Worker B (only allowed project-beta) is denied 403 project_not_allowed.
      const crossProjectGet = yield* gateway.getCheckpointBundle({
        checkpointId,
        authorizationHeader: `Bearer ${workerB.enrollmentToken}`,
        workerIdHeader: workerB.worker.workerId,
        leaseTokenHeader: `${lease.leaseId}:${lease.fenceToken}`,
      });
      assert.strictEqual(crossProjectGet._tag, "Error");
      if (crossProjectGet._tag === "Error") {
        assert.strictEqual(crossProjectGet.status, 403);
        assert.strictEqual(crossProjectGet.code, "project_not_allowed");
      }

      // Worker A with valid active lease token downloads exact bytes.
      const download = gateway.getCheckpointBundle({
        checkpointId,
        authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
        workerIdHeader: workerA.worker.workerId,
        leaseTokenHeader: `${lease.leaseId}:${lease.fenceToken}`,
      });
      const okGet = yield* download;
      assert.strictEqual(okGet._tag, "Bytes");
      if (okGet._tag === "Bytes") {
        assert.strictEqual(okGet.status, 200);
        assert.strictEqual(new TextDecoder().decode(okGet.bytes), diffText);
      }

      readMs = 30_000;
      const expiredGet = yield* download;
      assert.strictEqual(expiredGet.status, 409);

      // Revoking Worker A immediately returns 403 worker_revoked on checkin, heartbeat, GET, and PUT.
      yield* registry.revoke(workerA.worker.workerId, "Revoked mid-step");

      const revokedCheckIn = yield* gateway.workerCheckIn({
        workerId: workerA.worker.workerId,
        authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
        body: {},
      });
      assert.strictEqual(revokedCheckIn._tag, "Error");
      if (revokedCheckIn._tag === "Error") {
        assert.strictEqual(revokedCheckIn.status, 403);
        assert.strictEqual(revokedCheckIn.code, "worker_revoked");
      }

      const revokedGet = yield* gateway.getCheckpointBundle({
        checkpointId,
        authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
        workerIdHeader: workerA.worker.workerId,
        leaseTokenHeader: `${lease.leaseId}:${lease.fenceToken}`,
      });
      assert.strictEqual(revokedGet._tag, "Error");
      if (revokedGet._tag === "Error") {
        assert.strictEqual(revokedGet.status, 403);
        assert.strictEqual(revokedGet.code, "worker_revoked");
      }

      // R2-S2-01: Revoked Worker A can still confirm workspace wipe via handleConfirmWipe!
      const handler = yield* WorkerHttpHandler.WorkerHttpHandler;
      const wipeRes = yield* handler.handleConfirmWipe({
        workerId: workerA.worker.workerId,
        authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
        body: { verifiedClean: true, note: "Disk wiped clean" },
      });
      assert.strictEqual(wipeRes._tag, "Json");
      if (wipeRes._tag === "Json") assert.strictEqual(wipeRes.status, 200);

      // R2-S2-01: Active Worker B can acquire and release a lease via HTTP handlers.
      yield* runSchedulerMigrations();
      const scheduler = yield* SchedulerPort;
      const checkIn = registry.checkIn({
        workerId: workerB.worker.workerId,
        bearerToken: workerB.enrollmentToken,
      });
      yield* checkIn;
      const acquire = (slotId: string) =>
        handler.handleAcquireLease({
          workerId: workerB.worker.workerId,
          authorizationHeader: `Bearer ${workerB.enrollmentToken}`,
          body: {
            projectId: projectBeta,
            requestId: "req:http-acquire",
            runId: "run:http-acquire",
            stepId: "step:implement",
            attemptId: "att:http-acquire",
            slotId,
            poolKind: "headless",
            emitterId: "emit:b",
            emitterEpoch: 1,
            ttlMs: 30_000,
          },
        });
      assert.strictEqual((yield* acquire("slot:b:1")).status, 409);
      const placement = yield* scheduler.requestSlot({
        projectId: projectBeta,
        requestId: FactoryRequestId.make("req:http-acquire"),
        runId: FactoryRunId.make("run:http-acquire"),
        stepId: FactoryStepId.make("step:implement"),
        requiredPool: "headless",
        requiredCapabilities: ["os.macos"],
        nowMs: currentMs,
      });
      if (placement._tag !== "Assigned") return assert.fail("expected live worker B");
      currentMs += 60_001;
      assert.strictEqual((yield* acquire(placement.slot.slotId)).status, 409);
      yield* checkIn;
      const acquiredRes = yield* acquire(placement.slot.slotId);
      assert.strictEqual(acquiredRes._tag, "Json");
      if (acquiredRes._tag === "Json") {
        assert.strictEqual(acquiredRes.status, 200);
        const body = acquiredRes.body as {
          readonly lease: { readonly leaseId: string; readonly fenceToken: number };
        };
        const releasedRes = yield* handler.handleReleaseLease({
          workerId: workerB.worker.workerId,
          authorizationHeader: `Bearer ${workerB.enrollmentToken}`,
          body: { leaseId: body.lease.leaseId, fenceToken: body.lease.fenceToken },
        });
        assert.strictEqual(releasedRes._tag, "Json");
        if (releasedRes._tag === "Json") assert.strictEqual(releasedRes.status, 200);
      }
    }).pipe(
      Effect.provide(
        makeTestLayer(
          () => currentMs,
          () => {
            currentMs += readMs;
          },
        ),
      ),
    );
  },
);
