import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { LeaseId, SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { LeasePort } from "../leases/LeasePort.ts";
import { WorkerRegistryPort } from "./WorkerRegistryPort.ts";
import * as LeaseStore from "../leases/LeaseStore.ts";
import { runFleetMigrations } from "./FleetMigrations.ts";
import * as WorkerAuthMiddleware from "./WorkerAuthMiddleware.ts";
import * as WorkerRegistry from "./WorkerRegistry.ts";

const makeLayer = (now: () => number) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const registry = WorkerRegistry.layerWith({ signingSecret: "auth-mw-secret", now }).pipe(
    Layer.provide(sqlite),
  );
  const leases = LeaseStore.layerWith({ now }).pipe(
    Layer.provide(Layer.mergeAll(sqlite, registry)),
  );
  const auth = WorkerAuthMiddleware.layer.pipe(Layer.provide(Layer.mergeAll(registry, leases)));
  return Layer.mergeAll(sqlite, registry, leases, auth);
};

it.effect("parses bearer tokens, lease fence headers, and lease token headers strictly", () =>
  Effect.sync(() => {
    assert.strictEqual(WorkerAuthMiddleware.extractBearerToken("Bearer abc.123"), "abc.123");
    assert.strictEqual(WorkerAuthMiddleware.extractBearerToken("bearer tok"), "tok");
    assert.isNull(WorkerAuthMiddleware.extractBearerToken("Basic xyz"));
    assert.isNull(WorkerAuthMiddleware.extractBearerToken(null));

    assert.strictEqual(WorkerAuthMiddleware.parseLeaseFenceHeader("7"), 7);
    assert.isNull(WorkerAuthMiddleware.parseLeaseFenceHeader("0"));
    assert.isNull(WorkerAuthMiddleware.parseLeaseFenceHeader("-1"));
    assert.isNull(WorkerAuthMiddleware.parseLeaseFenceHeader("abc"));

    assert.deepStrictEqual(WorkerAuthMiddleware.parseLeaseTokenHeader("lease:1:3"), {
      kind: "lease_and_fence",
      leaseId: LeaseId.make("lease:1"),
      fenceToken: FactoryLeaseFence.make(3),
    });
    assert.deepStrictEqual(WorkerAuthMiddleware.parseLeaseTokenHeader("4"), {
      kind: "fence_only",
      fenceToken: FactoryLeaseFence.make(4),
    });
    assert.deepStrictEqual(WorkerAuthMiddleware.parseLeaseTokenHeader("lease:abc"), {
      kind: "lease_id_only",
      leaseId: LeaseId.make("lease:abc"),
    });
    assert.isNull(WorkerAuthMiddleware.parseLeaseTokenHeader("  "));
  }),
);

it.effect(
  "returns 401 on invalid/expired credentials, 403 worker_revoked on revoked workers, and enforces active lease fences",
  () => {
    let currentMs = 1_700_000_000_000;
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      const registry = yield* WorkerRegistryPort;
      const leases = yield* LeasePort;
      const auth = yield* WorkerAuthMiddleware.WorkerAuthMiddleware;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");
      const stepId = FactoryStepId.make("step:auth-1");
      const attemptId = FactoryAttemptId.make("att:auth-1");

      const enrolled = yield* registry.enroll({
        workerId: WorkerId.make("worker-auth-1"),
        hostName: "mac-auth.local",
        os: "macos",
        allowedProjectIds: [projectAlpha],
        capabilities: ["os.macos"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 1,
      });

      // Missing/wrong bearer token -> 401.
      const missingAuth = yield* auth
        .authenticateWorker(enrolled.worker.workerId, null)
        .pipe(Effect.flip);
      assert.strictEqual(missingAuth.status, 401);
      assert.strictEqual(missingAuth.code, "unauthorized");

      const badAuth = yield* auth
        .authenticateWorker(enrolled.worker.workerId, "Bearer wrong-token")
        .pipe(Effect.flip);
      assert.strictEqual(badAuth.status, 401);

      // Valid token succeeds.
      const okAuth = yield* auth.authenticateWorker(
        enrolled.worker.workerId,
        `Bearer ${enrolled.enrollmentToken}`,
      );
      assert.strictEqual(okAuth.worker.workerId, enrolled.worker.workerId);

      // Project allowlist enforcement.
      yield* auth.requireProjectAllowed(okAuth.worker, projectAlpha);
      const forbiddenProject = yield* auth
        .requireProjectAllowed(okAuth.worker, projectBeta)
        .pipe(Effect.flip);
      assert.strictEqual(forbiddenProject.status, 403);
      assert.strictEqual(forbiddenProject.code, "project_not_allowed");

      // Acquire lease -> verify both lease token and fence headers succeed.
      const lease = yield* leases.acquire({
        workerId: enrolled.worker.workerId,
        projectId: projectAlpha,
        requestId: FactoryRequestId.make("req:1"),
        runId: FactoryRunId.make("run:1"),
        stepId,
        attemptId,
        slotId: SlotId.make("slot:1"),
        poolKind: "headless",
        emitterId: FactoryEmitterId.make("emit:1"),
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 30_000,
      });

      const verifiedLease = yield* auth.verifyActiveLeaseToken({
        workerId: enrolled.worker.workerId,
        projectId: projectAlpha,
        stepId,
        leaseTokenHeader: `${lease.leaseId}:${lease.fenceToken}`,
      });
      assert.strictEqual(verifiedLease.leaseId, lease.leaseId);

      const verifiedFence = yield* auth.verifyActiveLeaseFence({
        workerId: enrolled.worker.workerId,
        stepId,
        attemptId,
        leaseFenceHeader: String(lease.fenceToken),
      });
      assert.strictEqual(verifiedFence, lease.fenceToken);

      // Stale fence -> 409 stale_fence.
      const staleFenceErr = yield* auth
        .verifyActiveLeaseFence({
          workerId: enrolled.worker.workerId,
          stepId,
          attemptId,
          leaseFenceHeader: String(lease.fenceToken + 99),
        })
        .pipe(Effect.flip);
      assert.strictEqual(staleFenceErr.status, 409);
      assert.strictEqual(staleFenceErr.code, "stale_fence");

      // Expired short-lived credential -> 401.
      const shortCred = yield* registry.issueShortLivedCredential({
        workerId: enrolled.worker.workerId,
        projectId: projectAlpha,
        ttlMs: 1_000,
      });
      currentMs += 2_000;
      const expiredErr = yield* auth
        .authenticateWorker(enrolled.worker.workerId, `Bearer ${shortCred.token}`)
        .pipe(Effect.flip);
      assert.strictEqual(expiredErr.status, 401);

      // Revoked worker -> 403 worker_revoked on both bearer auth and fence check!
      yield* registry.revoke(enrolled.worker.workerId, "Compromised");
      const revokedAuth = yield* auth
        .authenticateWorker(enrolled.worker.workerId, `Bearer ${enrolled.enrollmentToken}`)
        .pipe(Effect.flip);
      assert.strictEqual(revokedAuth.status, 403);
      assert.strictEqual(revokedAuth.code, "worker_revoked");

      const revokedFence = yield* auth
        .verifyActiveLeaseFence({
          workerId: enrolled.worker.workerId,
          stepId,
          attemptId,
          leaseFenceHeader: String(lease.fenceToken),
        })
        .pipe(Effect.flip);
      assert.strictEqual(revokedFence.status, 403);
      assert.strictEqual(revokedFence.code, "worker_revoked");
    }).pipe(Effect.provide(makeLayer(() => currentMs)));
  },
);
