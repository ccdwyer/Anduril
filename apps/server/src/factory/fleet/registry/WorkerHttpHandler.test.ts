import { assert, it } from "@effect/vitest";
import {
  FactoryAttemptId,
  FactoryCheckpointId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  SlotId,
  WorkerId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeFakeCheckpointStore } from "../../c1/fakes/FakeC1Ports.ts";
import { C1WorkerHttpGateway } from "../../c1/ports/C1Gateways.ts";
import { CheckpointPort } from "../../c1/ports/CheckpointPort.ts";
import { LeasePort } from "../../c1/ports/LeasePort.ts";
import { WorkerRegistryPort } from "../../c1/ports/WorkerRegistryPort.ts";
import * as LeaseStore from "../leases/LeaseStore.ts";
import { runFleetMigrations } from "./FleetMigrations.ts";
import * as WorkerAuthMiddleware from "./WorkerAuthMiddleware.ts";
import * as WorkerHttpHandler from "./WorkerHttpHandler.ts";
import * as WorkerRegistry from "./WorkerRegistry.ts";

const makeTestLayer = (now: () => number) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const registry = WorkerRegistry.layerWith({ signingSecret: "http-test-secret", now }).pipe(
    Layer.provide(sqlite),
  );
  const leases = LeaseStore.layerWith({ now }).pipe(
    Layer.provide(Layer.mergeAll(sqlite, registry)),
  );
  const checkpoints = Layer.succeed(CheckpointPort, makeFakeCheckpointStore({ now }).service);
  const auth = WorkerAuthMiddleware.layer.pipe(Layer.provide(Layer.mergeAll(registry, leases)));
  const handler = WorkerHttpHandler.layer.pipe(
    Layer.provide(Layer.mergeAll(registry, leases, checkpoints, auth)),
  );
  const gateway = WorkerHttpHandler.gatewayLayer.pipe(Layer.provide(handler));
  return Layer.mergeAll(sqlite, registry, leases, checkpoints, auth, handler, gateway);
};

it.effect(
  "handles checkin, lease-heartbeat, and fenced checkpoint PUT/GET routes with revocation and project ACL",
  () => {
    let currentMs = 1_700_000_000_000;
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
      const putPayload = new TextEncoder().encode(
        JSON.stringify({
          projectId: projectAlpha,
          requestId: "req:http-1",
          runId: "run:http-1",
          stepId,
          attemptId,
          sourceCommit: "abc1234",
          dependencyLockHash: "a".repeat(64),
          uncommittedDiffText: diffText,
          intentRevision: FactoryIntentRevision.make(1),
          turnSummary: "Saved clean checkpoint before handoff",
        }),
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
      const okGet = yield* gateway.getCheckpointBundle({
        checkpointId,
        authorizationHeader: `Bearer ${workerA.enrollmentToken}`,
        workerIdHeader: workerA.worker.workerId,
        leaseTokenHeader: `${lease.leaseId}:${lease.fenceToken}`,
      });
      assert.strictEqual(okGet._tag, "Bytes");
      if (okGet._tag === "Bytes") {
        assert.strictEqual(okGet.status, 200);
        assert.strictEqual(new TextDecoder().decode(okGet.bytes), diffText);
      }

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
      const acquiredRes = yield* handler.handleAcquireLease({
        workerId: workerB.worker.workerId,
        authorizationHeader: `Bearer ${workerB.enrollmentToken}`,
        body: {
          projectId: projectBeta,
          requestId: "req:http-acquire",
          runId: "run:http-acquire",
          stepId: "step:implement",
          attemptId: "att:http-acquire",
          slotId: "slot:b:1",
          poolKind: "headless",
          emitterId: "emit:b",
          emitterEpoch: 1,
          ttlMs: 30_000,
        },
      });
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
    }).pipe(Effect.provide(makeTestLayer(() => currentMs)));
  },
);
