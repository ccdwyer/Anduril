// oxlint-disable-next-line effecttsgo/node-builtin-import -- Real filesystem verification for workspace wipe and isolation boundary tests.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Real filesystem verification for workspace wipe and isolation boundary tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Real filesystem verification for workspace wipe and isolation boundary tests.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { FactoryCheckpointId } from "@t3tools/contracts/factoryCheckpoints";
import { SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { OrgRolePolicyPort } from "../org/policies/OrgRolePolicyPort.ts";
import * as CheckpointMigrations from "./checkpoints/CheckpointMigrations.ts";
import * as CheckpointRpc from "./checkpoints/CheckpointRpc.ts";
import * as CheckpointStore from "./checkpoints/CheckpointStore.ts";
import {
  createNodeIsolationSystemAdapter,
  formatProjectOsUser,
  makeIsolationProbe,
  sanitizeProjectSlug,
  scrubEnvironment,
} from "./isolation/IsolationProbe.ts";
import * as LeaseFenceVerifier from "./leases/LeaseFenceVerifier.ts";
import * as LeaseStore from "./leases/LeaseStore.ts";
import * as FleetMigrations from "./registry/FleetMigrations.ts";
import * as FleetRegistryRpc from "./registry/FleetRegistryRpc.ts";
import * as WorkerAuthMiddleware from "./registry/WorkerAuthMiddleware.ts";
import * as WorkerHttpHandler from "./registry/WorkerHttpHandler.ts";
import * as WorkerRegistry from "./registry/WorkerRegistry.ts";
import * as AffinityPolicy from "./scheduler/AffinityPolicy.ts";
import * as FleetScheduler from "./scheduler/FleetScheduler.ts";
import * as SchedulerMigrations from "./scheduler/SchedulerMigrations.ts";
import * as SlotPoolManager from "./scheduler/SlotPoolManager.ts";
import { makeWorkerAgent } from "./worker/WorkerAgent.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import * as RolesMigrations from "../roles/RolesMigrations.ts";
import {
  makeFakeC1Layer,
  makeFakeCheckpointStore,
  makeFakeIsolationProbe,
} from "./fakes/FakeFleetPorts.ts";
import { C1WorkerHttpGateway } from "./FleetGateways.ts";
import { CheckpointPort } from "./checkpoints/CheckpointPort.ts";
import { IsolationProbePort } from "./isolation/IsolationProbePort.ts";
import { LeaseFenceVerifierPort } from "./leases/LeaseFenceVerifierPort.ts";
import { LeasePort, LeasePortError } from "./leases/LeasePort.ts";
import { SchedulerPort } from "./scheduler/SchedulerPort.ts";
import { WorkerRegistryPort } from "./registry/WorkerRegistryPort.ts";

const PROJECT_A = ProjectId.make("project-alpha");
const PROJECT_B = ProjectId.make("project-beta");
const REQ_1 = FactoryRequestId.make("req:s2-c1-1");
const REQ_2 = FactoryRequestId.make("req:s2-c1-2");
const RUN_1 = FactoryRunId.make("run:s2-c1-1");
const RUN_2 = FactoryRunId.make("run:s2-c1-2");
const STEP_1 = FactoryStepId.make("step:s2-c1-1");
const STEP_2 = FactoryStepId.make("step:s2-c1-2");
const ATT_1 = FactoryAttemptId.make("att:s2-c1-1");
const ATT_2 = FactoryAttemptId.make("att:s2-c1-2");
const EMITTER_1 = FactoryEmitterId.make("runner:w-1");
const EMITTER_2 = FactoryEmitterId.make("runner:w-2");
const EPOCH_1 = FactoryEmitterEpoch.make(1);
const REV_1 = FactoryIntentRevision.make(1);
const LOCK_HASH = NodeCrypto.createHash("sha256").update("lock-s2").digest("hex");

const makeFullC1SqliteLayer = (options?: {
  readonly now?: () => number;
  readonly enrollmentTtlMs?: number;
  readonly orgPolicy?: OrgRolePolicyPort["Service"];
}) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-s2-c1-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  const registry = WorkerRegistry.layerWith({
    signingSecret: "s2-c1-signing-secret",
    ...(options?.now === undefined ? {} : { now: options.now }),
    ...(options?.enrollmentTtlMs === undefined ? {} : { enrollmentTtlMs: options.enrollmentTtlMs }),
  }).pipe(Layer.provide(sqlite));
  const leases = (
    options?.now === undefined ? LeaseStore.layer : LeaseStore.layerWith({ now: options.now })
  ).pipe(Layer.provide(Layer.mergeAll(sqlite, registry)));
  const rolesDeps =
    options?.orgPolicy !== undefined
      ? Layer.mergeAll(sqlite, Layer.succeed(OrgRolePolicyPort, options.orgPolicy))
      : sqlite;
  const roles = ProjectRoleStore.layer.pipe(Layer.provide(rolesDeps));
  const identity = ProjectRoleStore.steeringIdentityLayer.pipe(Layer.provide(roles));
  const slots = SlotPoolManager.layer.pipe(Layer.provide(sqlite));
  const affinity = AffinityPolicy.layer.pipe(Layer.provide(sqlite));
  const scheduler = FleetScheduler.layer.pipe(
    Layer.provide(Layer.mergeAll(sqlite, registry, slots, affinity)),
  );
  const fleetRpc = FleetRegistryRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(registry, leases, identity, roles, scheduler)),
  );
  const checkpoints = CheckpointStore.liveLayer.pipe(
    Layer.provide(Layer.mergeAll(sqlite, config, registry, leases)),
  );
  const checkpointRpc = CheckpointRpc.layer.pipe(Layer.provide(Layer.mergeAll(checkpoints, roles)));
  const auth = WorkerAuthMiddleware.layer.pipe(Layer.provide(Layer.mergeAll(registry, leases)));
  const workerHttp = WorkerHttpHandler.layer.pipe(
    Layer.provide(Layer.mergeAll(registry, leases, checkpoints, auth)),
  );
  const workerGateway = WorkerHttpHandler.gatewayLayer.pipe(Layer.provide(workerHttp));
  const fenceVerifier = LeaseFenceVerifier.layer.pipe(
    Layer.provide(Layer.mergeAll(sqlite, leases, registry)),
  );

  return Layer.mergeAll(
    sqlite,
    config,
    registry,
    leases,
    roles,
    identity,
    slots,
    affinity,
    scheduler,
    fleetRpc,
    checkpoints,
    checkpointRpc,
    auth,
    workerHttp,
    workerGateway,
    fenceVerifier,
  );
};

describe("Fable Slice 2 Remediation — Milestone C1 (S2-01..S2-07, S2-16..S2-19)", () => {
  it.effect("keeps checkpoint restores scoped to a request when step and fence match", () =>
    Effect.gen(function* () {
      yield* FleetMigrations.runFleetMigrations();
      const agent = yield* makeWorkerAgent().pipe(
        Effect.provideService(IsolationProbePort, makeFakeIsolationProbe().service),
        Effect.provideService(CheckpointPort, makeFakeCheckpointStore().service),
      );
      yield* agent.enroll({
        workerId: WorkerId.make("restore"),
        hostName: "restore.local",
        os: "linux",
        capabilities: ["os.linux"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 2,
      });
      const input = {
        projectId: PROJECT_A,
        requestId: REQ_1,
        runId: RUN_1,
        stepId: STEP_1,
        attemptId: ATT_1,
        slotId: SlotId.make("restore:headless:1"),
        poolKind: "headless",
        emitterId: EMITTER_1,
        emitterEpoch: EPOCH_1,
        ttlMs: 30000,
      } as const;
      const { lease: first } = yield* agent.acquireLease(input);
      const { lease: other } = yield* agent.acquireLease({
        ...input,
        requestId: REQ_2,
        attemptId: ATT_2,
        slotId: SlotId.make("restore:headless:2"),
      });
      assert.strictEqual(first.fenceToken, other.fenceToken);
      const { checkpointId } = yield* agent.uploadCheckpoint({
        leaseId: first.leaseId,
        sourceCommit: "abc123def456",
        dependencyLockHash: LOCK_HASH,
        uncommittedDiffBytes: new Uint8Array(),
        intentRevision: REV_1,
        turnSummary: "First request",
        openWaits: [],
      });
      const rejected = yield* agent
        .restoreCheckpoint({ checkpointId, leaseId: other.leaseId })
        .pipe(Effect.flip);
      assert.strictEqual(rejected.reason, "checkpoint_error");
      yield* agent.restoreCheckpoint({ checkpointId, leaseId: first.leaseId });
    }).pipe(Effect.provide(makeFullC1SqliteLayer())),
  );

  it.effect.each(["renew", "release"] as const)(
    "drops expired headless ownership after a rejected %s but keeps the wipe target",
    (operation) =>
      Effect.gen(function* () {
        yield* FleetMigrations.runFleetMigrations();
        const agent = yield* makeWorkerAgent().pipe(
          Effect.provideService(IsolationProbePort, makeFakeIsolationProbe().service),
        );
        yield* agent.enroll({
          workerId: WorkerId.make("expiry"),
          hostName: "expiry.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
        const { lease, boundary } = yield* agent.acquireLease({
          projectId: PROJECT_A,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          slotId: SlotId.make("expiry:headless:1"),
          poolKind: "headless",
          emitterId: EMITTER_1,
          emitterEpoch: EPOCH_1,
          ttlMs: 30_000,
        });
        yield* agent.renewLease(lease.leaseId, 0).pipe(Effect.flip);
        assert.deepStrictEqual((yield* agent.getState()).activeLeases, [lease]);
        yield* TestClock.adjust(30_000);
        const attempt =
          operation === "renew"
            ? agent.renewLease(lease.leaseId, 30_000)
            : agent.releaseLease(lease.leaseId);
        assert.strictEqual((yield* attempt.pipe(Effect.flip)).reason, "lease_error");
        const state = yield* agent.getState();
        assert.deepStrictEqual(state.activeLeases, []);
        assert.deepStrictEqual(state.trackedWorkspaces, [boundary.workspaceDir]);
        assert.strictEqual((yield* attempt.pipe(Effect.flip)).reason, "lease_not_held");
      }).pipe(Effect.provide(makeFullC1SqliteLayer())),
  );

  it.effect("does not clean an interactive workspace until its lease is held", () =>
    Effect.gen(function* () {
      yield* FleetMigrations.runFleetMigrations();
      const leases = yield* LeasePort;
      const rootDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-slot-owner-"));
      try {
        let clipboardClean = true;
        const probe = makeIsolationProbe({
          rootDir,
          hostOs: "linux",
          adapter: {
            ...createNodeIsolationSystemAdapter(),
            platform: () => "linux",
            runCommand: () => ({ exitCode: 0, stdout: "0", stderr: "" }),
            clearClipboard: () => clipboardClean,
            getProcessEnv: () => ({}),
          },
        });
        let preparationMs = 0;
        let fenceUnavailable = false;
        const agent = yield* makeWorkerAgent().pipe(
          Effect.provideService(LeasePort, {
            ...leases,
            verifyActiveFence: (input) =>
              fenceUnavailable
                ? Effect.fail(
                    new LeasePortError({ reason: "store", message: "Fence lookup failed" }),
                  )
                : leases.verifyActiveFence(input),
          }),
          Effect.provideService(IsolationProbePort, {
            ...probe,
            prepareProjectBoundary: (...args) =>
              probe
                .prepareProjectBoundary(...args)
                .pipe(Effect.tap(() => TestClock.adjust(preparationMs))),
          }),
        );
        const workerId = WorkerId.make("slot-holder");
        yield* agent.enroll({
          workerId,
          hostName: "slot-holder.local",
          os: "linux",
          capabilities: ["os.linux", "browser.chromium"],
          allowedProjectIds: [PROJECT_A],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        });
        const input = {
          projectId: PROJECT_A,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          slotId: SlotId.make("slot-holder:interactive:1"),
          poolKind: "interactive",
          emitterId: EMITTER_1,
          emitterEpoch: EPOCH_1,
          ttlMs: 60_000,
        } as const;
        const owner = yield* agent.acquireLease(input);
        const profile = NodePath.join(owner.boundary.workspaceDir, "browser-profile");
        NodeFS.mkdirSync(profile);
        const session = NodePath.join(profile, "session");
        NodeFS.writeFileSync(session, "active");
        const sibling = yield* agent
          .acquireLease({ ...input, stepId: STEP_2, attemptId: ATT_2 })
          .pipe(Effect.flip);
        assert.strictEqual(sibling.reason, "lease_error");
        assert.isTrue(NodeFS.existsSync(session));
        for (const poolKind of ["interactive", "headless"] as const) {
          const extra = yield* agent
            .acquireLease({
              ...input,
              stepId: STEP_2,
              attemptId: ATT_2,
              poolKind,
              slotId: SlotId.make("slot-holder:" + poolKind + ":2"),
            })
            .pipe(Effect.result);
          assert.strictEqual(extra._tag, "Failure");
          assert.deepStrictEqual(yield* leases.listLeases({ workerId, activeOnly: true }), [
            owner.lease,
          ]);
        }
        const duplicate = yield* agent.acquireLease(input).pipe(Effect.flip);
        assert.strictEqual(duplicate.reason, "lease_error");
        assert.isTrue(NodeFS.existsSync(session), "rejected retry removed the active session");
        yield* agent.releaseLease(owner.lease.leaseId);
        clipboardClean = false;
        assert.strictEqual(
          (yield* agent.acquireLease(input).pipe(Effect.flip)).reason,
          "isolation_error",
        );
        assert.deepStrictEqual(yield* leases.listLeases({ workerId, activeOnly: true }), []);
        clipboardClean = true;
        fenceUnavailable = true;
        assert.strictEqual(
          (yield* agent.acquireLease(input).pipe(Effect.flip)).reason,
          "lease_error",
        );
        assert.deepStrictEqual(yield* leases.listLeases({ workerId, activeOnly: true }), []);
        fenceUnavailable = false;
        const retry = yield* agent.acquireLease(input);
        yield* TestClock.adjust(input.ttlMs);
        const successor = yield* agent.acquireLease({ ...input, stepId: STEP_2, attemptId: ATT_2 });
        NodeFS.mkdirSync(profile);
        NodeFS.writeFileSync(session, "successor");
        yield* agent.releaseLease(retry.lease.leaseId).pipe(Effect.flip);
        assert.isTrue(NodeFS.existsSync(session), "late release removed the successor's session");
        assert.deepStrictEqual((yield* agent.getState()).activeLeases, [successor.lease]);
        yield* agent.releaseLease(successor.lease.leaseId);
        assert.isFalse(NodeFS.existsSync(session));
        const expired = yield* agent.acquireLease(input);
        yield* TestClock.adjust(input.ttlMs);
        const remote = yield* leases.acquire({ ...input, workerId, slotPolicy: "exclusive" });
        NodeFS.mkdirSync(profile);
        NodeFS.writeFileSync(session, "new session outside this agent");
        yield* agent.releaseLease(expired.lease.leaseId).pipe(Effect.flip);
        assert.isTrue(NodeFS.existsSync(session));
        assert.deepStrictEqual((yield* agent.getState()).activeLeases, []);
        yield* leases.release(remote);
        preparationMs = input.ttlMs;
        const late = yield* agent.acquireLease(input).pipe(Effect.flip);
        assert.strictEqual(late.reason, "lease_not_held");
        assert.deepStrictEqual((yield* agent.getState()).activeLeases, []);
        preparationMs = 0;
        const ready = yield* agent.acquireLease(input);
        yield* agent.releaseLease(ready.lease.leaseId);
      } finally {
        NodeFS.rmSync(rootDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(makeFullC1SqliteLayer())),
  );

  it.effect(
    "S2-01 & S2-16: ignores worker-supplied nowMs/checkedInAtMs/createdAtMs, clamps TTL, verifies HMAC/kid/scope/expiry, and prevents capability overwrite",
    () => {
      let nowMs = 1_700_000_000_000;
      return Effect.gen(function* () {
        yield* FleetMigrations.runFleetMigrations();
        yield* CheckpointMigrations.runCheckpointMigrations();
        yield* SchedulerMigrations.runSchedulerMigrations();
        yield* RolesMigrations.runRolesMigrations();

        const registry = yield* WorkerRegistryPort;
        const leases = yield* LeasePort;
        const gateway = yield* C1WorkerHttpGateway;
        const sql = yield* SqlClient.SqlClient;

        const enrolled = yield* registry.enroll({
          workerId: WorkerId.make("w-clock-1"),
          hostName: "mac-clock.local",
          os: "macos",
          allowedProjectIds: [PROJECT_A],
          capabilities: ["os.macos", "node.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        });

        // S2-16: checkIn does NOT overwrite operator-configured capabilities and returns server clock.
        const checkIn = yield* registry.checkIn({
          workerId: enrolled.worker.workerId,
          bearerToken: enrolled.enrollmentToken,
          reportedCapabilities: ["os.macos", "ios.simulator", "admin.override"],
        });
        assert.strictEqual(checkIn.serverTimeMs, nowMs);
        assert.deepStrictEqual(checkIn.worker.capabilities, ["os.macos", "node.build"]);

        // S2-16: forged/tampered HMAC or unknown kid is rejected even if token hash matches DB.
        const parts = enrolled.enrollmentToken.split(".");
        const forgedSig = `${parts[0]}.${parts[1]}.${parts[2]}.0000000000000000000000000000000000000000000000000000000000000000`;
        const forgedHash = NodeCrypto.createHash("sha256").update(forgedSig).digest("hex");
        yield* sql`
          UPDATE factory_fleet_worker_credentials
          SET token_sha256 = ${forgedHash}
          WHERE worker_id = ${enrolled.worker.workerId}
        `;
        const forgedAuth = yield* Effect.flip(
          registry.authenticateWorkerToken(enrolled.worker.workerId, forgedSig),
        );
        assert.strictEqual(forgedAuth.reason, "invalid_token");

        // Restore real hash & check short-lived project-scoped credential enforcement.
        const realHash = NodeCrypto.createHash("sha256")
          .update(enrolled.enrollmentToken)
          .digest("hex");
        yield* sql`
          UPDATE factory_fleet_worker_credentials
          SET token_sha256 = ${realHash}
          WHERE worker_id = ${enrolled.worker.workerId}
        `;
        const shortLived = yield* registry.issueShortLivedCredential({
          workerId: enrolled.worker.workerId,
          projectId: PROJECT_A,
          ttlMs: 60_000,
        });
        // Short-lived credential cannot be used for enrollment-only checkIn route.
        const shortCheckInRes = yield* gateway.workerCheckIn({
          workerId: enrolled.worker.workerId,
          authorizationHeader: `Bearer ${shortLived.token}`,
          body: { clockOffsetMs: 0 },
        });
        assert.strictEqual(shortCheckInRes._tag, "Error");
        if (shortCheckInRes._tag === "Error") {
          assert.strictEqual(shortCheckInRes.status, 401);
        }

        // S2-01: acquire lease with huge TTL -> clamped to MAX_LEASE_TTL_MS.
        const lease = yield* leases.acquire({
          workerId: enrolled.worker.workerId,
          projectId: PROJECT_A,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          slotId: SlotId.make("w-clock-1:headless:1"),
          poolKind: "headless",
          emitterId: EMITTER_1,
          emitterEpoch: EPOCH_1,
          ttlMs: 1_000_000_000_000,
        });
        assert.strictEqual(lease.expiresAtMs, nowMs + LeaseStore.MAX_LEASE_TTL_MS);

        // Renew via HTTP with absurd extendTtlMs -> clamped to MAX_LEASE_TTL_MS.
        nowMs += 5_000;
        const renewRes = yield* gateway.workerLeaseHeartbeat({
          workerId: enrolled.worker.workerId,
          authorizationHeader: `Bearer ${shortLived.token}`,
          body: {
            leaseId: lease.leaseId,
            fenceToken: lease.fenceToken,
            extendTtlMs: 999_999_999_999,
            nowMs: nowMs - 10_000, // forged worker clock MUST be ignored
          },
        });
        assert.strictEqual(renewRes._tag, "Json");
        if (renewRes._tag === "Json") {
          const body = renewRes.body as { readonly lease: { readonly expiresAtMs: number } };
          assert.strictEqual(body.lease.expiresAtMs, nowMs + LeaseStore.MAX_LEASE_TTL_MS);
        }

        // Advance server clock past expiry; heartbeat with forged past nowMs MUST fail 409 lease_expired.
        nowMs += LeaseStore.MAX_LEASE_TTL_MS + 1_000;
        const expiredRes = yield* gateway.workerLeaseHeartbeat({
          workerId: enrolled.worker.workerId,
          authorizationHeader: `Bearer ${enrolled.enrollmentToken}`,
          body: {
            leaseId: lease.leaseId,
            fenceToken: lease.fenceToken,
            extendTtlMs: 30_000,
            nowMs: lease.expiresAtMs - 1,
          },
        });
        assert.strictEqual(expiredRes._tag, "Error");
        if (expiredRes._tag === "Error") {
          assert.strictEqual(expiredRes.status, 409);
        }

        // S2-16: enrollment token expires after enrollmentTtlMs.
        nowMs += 10_000;
        const expiredAuth = yield* Effect.flip(
          registry.authenticateWorkerToken(enrolled.worker.workerId, enrolled.enrollmentToken),
        );
        assert.strictEqual(expiredAuth.reason, "invalid_token");
        assert.include(expiredAuth.message.toLowerCase(), "expired");
      }).pipe(
        Effect.provide(
          makeFullC1SqliteLayer({
            now: () => nowMs,
            enrollmentTtlMs: LeaseStore.MAX_LEASE_TTL_MS + 10_000,
          }),
        ),
      );
    },
  );

  it.effect(
    "S2-02 & S2-17: reconciles C1 lease fencing without stale bypasses, allows non-C1 local attempts, rejects unknown/offline workers on acquire, and requires leaseFence+workerId for artifacts",
    () => {
      let nowMs = 1_700_000_000_000;
      return Effect.gen(function* () {
        yield* FleetMigrations.runFleetMigrations();
        yield* CheckpointMigrations.runCheckpointMigrations();
        yield* SchedulerMigrations.runSchedulerMigrations();
        yield* RolesMigrations.runRolesMigrations();

        const sql = yield* SqlClient.SqlClient;
        const registry = yield* WorkerRegistryPort;
        const leases = yield* LeasePort;
        const verifier = yield* LeaseFenceVerifierPort;

        // S2-17: acquire for non-existent worker MUST fail closed.
        const unknownWorkerErr = yield* Effect.flip(
          leases.acquire({
            workerId: WorkerId.make("ghost-worker"),
            projectId: PROJECT_A,
            requestId: REQ_1,
            runId: RUN_1,
            stepId: STEP_1,
            attemptId: ATT_1,
            slotId: SlotId.make("ghost:headless:1"),
            poolKind: "headless",
            emitterId: EMITTER_1,
            emitterEpoch: EPOCH_1,
            ttlMs: 10_000,
          }),
        );
        assert.strictEqual(unknownWorkerErr.reason, "not_found");

        const w1 = yield* registry.enroll({
          workerId: WorkerId.make("w-fence-1"),
          hostName: "w-fence-1.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
        const w2 = yield* registry.enroll({
          workerId: WorkerId.make("w-fence-2"),
          hostName: "w-fence-2.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });

        // S2-02: local-only non-C1 attempt (no C1 leases exist for step) passes cleanly when factory_attempts matches.
        yield* sql`
          CREATE TABLE IF NOT EXISTS factory_attempts (
            attempt_id TEXT PRIMARY KEY,
            request_id TEXT NOT NULL,
            step_id TEXT NOT NULL,
            lease_fence INTEGER NOT NULL,
            emitter_id TEXT,
            active INTEGER NOT NULL DEFAULT 1
          )
        `;
        const localStep = FactoryStepId.make("step:local-only");
        yield* sql`
          INSERT INTO factory_attempts (attempt_id, request_id, step_id, lease_fence, emitter_id, active)
          VALUES ('att:local', ${REQ_1}, ${localStep}, 1, ${EMITTER_1}, 1)
        `;
        const localInput = {
          requestId: REQ_1,
          stepId: localStep,
          attemptId: FactoryAttemptId.make("att:local"),
          leaseFence: FactoryLeaseFence.make(1),
          emitterId: EMITTER_1,
        };
        assert.isTrue((yield* verifier.verifyLeaseForEffect(localInput)).valid);

        // A handoff can issue and release the first fleet lease before the attempt read.
        let handedOff = false;
        const handoff = Effect.gen(function* () {
          const lease = yield* leases.acquire({
            workerId: w1.worker.workerId,
            projectId: PROJECT_A,
            requestId: REQ_1,
            runId: RUN_1,
            stepId: localStep,
            attemptId: ATT_1,
            slotId: SlotId.make("w-fence-1:headless:1"),
            poolKind: "headless",
            emitterId: EMITTER_2,
            emitterEpoch: EPOCH_1,
            ttlMs: 10_000,
          });
          yield* leases.release(lease);
          handedOff = true;
        });
        const racingSql = new Proxy(sql, {
          apply(target, receiver, args) {
            const query = Reflect.apply(target, receiver, args) as Statement.Statement<unknown>;
            return Array.isArray(args[0]) && args[0].join("").includes("FROM factory_attempts")
              ? handoff.pipe(Effect.andThen(query))
              : query;
          },
        });
        const afterHandoff = yield* verifier
          .verifyLeaseForEffect(localInput)
          .pipe(Effect.provideService(SqlClient.SqlClient, racingSql));
        assert.isTrue(handedOff);
        assert.isFalse(afterHandoff.valid);

        // S2-02: C1 acquire -> expire -> re-acquire by w2 increments fence; w1 is rejected, w2 accepted.
        const lease1 = yield* leases.acquire({
          workerId: w1.worker.workerId,
          projectId: PROJECT_A,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          slotId: SlotId.make("w-fence-1:headless:1"),
          poolKind: "headless",
          emitterId: EMITTER_1,
          emitterEpoch: EPOCH_1,
          ttlMs: 10_000,
        });
        nowMs += 15_000;
        const lease2 = yield* leases.acquire({
          workerId: w2.worker.workerId,
          projectId: PROJECT_A,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_2,
          slotId: SlotId.make("w-fence-2:headless:1"),
          poolKind: "headless",
          emitterId: EMITTER_2,
          emitterEpoch: EPOCH_1,
          ttlMs: 10_000,
        });
        assert.isAbove(lease2.fenceToken, lease1.fenceToken);

        const staleEffect = yield* verifier.verifyLeaseForEffect({
          requestId: REQ_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          leaseFence: lease1.fenceToken,
          emitterId: EMITTER_1,
        });
        assert.isFalse(staleEffect.valid);

        const freshEffect = yield* verifier.verifyLeaseForEffect({
          requestId: REQ_1,
          stepId: STEP_1,
          attemptId: ATT_2,
          leaseFence: lease2.fenceToken,
          emitterId: EMITTER_2,
        });
        assert.isTrue(freshEffect.valid);

        // S2-17: verifyWorkerAccessForArtifact fails closed when workerId or leaseFence omitted.
        const omittedFence = yield* verifier.verifyWorkerAccessForArtifact({
          requestId: REQ_1,
          projectId: PROJECT_A,
          stepId: STEP_1,
          attemptId: ATT_2,
          workerId: w2.worker.workerId,
        });
        assert.isFalse(omittedFence.valid);
        const omittedWorker = yield* verifier.verifyWorkerAccessForArtifact({
          requestId: REQ_1,
          projectId: PROJECT_A,
          stepId: STEP_1,
          attemptId: ATT_2,
          leaseFence: lease2.fenceToken,
        });
        assert.isFalse(omittedWorker.valid);
        const validArtifact = yield* verifier.verifyWorkerAccessForArtifact({
          requestId: REQ_1,
          projectId: PROJECT_A,
          stepId: STEP_1,
          attemptId: ATT_2,
          workerId: w2.worker.workerId,
          leaseFence: lease2.fenceToken,
        });
        assert.isTrue(validArtifact.valid);
      }).pipe(Effect.provide(makeFullC1SqliteLayer({ now: () => nowMs })));
    },
  );

  it.effect(
    "S2-03 & S2-19: blocks fail-open FleetRegistryRpc fallback, enforces per-project operator scope, separates subject vs actor_id, makes bindRequestProject insert-only, supports bootstrapInitialOwner & OrgRolePolicyPort delegation",
    () => {
      let policyOverrideAllow = false;
      const orgPolicy: OrgRolePolicyPort["Service"] = {
        authorize: () =>
          Effect.succeed({
            allowed: policyOverrideAllow,
            role: policyOverrideAllow ? "operator" : null,
            effectiveRole: policyOverrideAllow ? "operator" : null,
            reason: policyOverrideAllow ? "policy_override_allow" : "policy_override_deny",
          } as never),
      } as unknown as OrgRolePolicyPort["Service"];

      return Effect.gen(function* () {
        yield* FleetMigrations.runFleetMigrations();
        yield* CheckpointMigrations.runCheckpointMigrations();
        yield* SchedulerMigrations.runSchedulerMigrations();
        yield* RolesMigrations.runRolesMigrations();

        const roles = yield* ProjectRoleStore.ProjectRoleStore;
        const fleetRpc = yield* FleetRegistryRpc.FleetRegistryRpc;
        const scheduler = yield* SchedulerPort;

        // S2-19: bootstrapInitialOwner succeeds when 0 principals exist, fails once >=1 exist.
        const owner = yield* roles.bootstrapInitialOwner({
          subject: "subj-owner",
          actorId: SteeringAuthorId.make("actor-owner"),
          displayName: "Initial Owner",
        });
        assert.isTrue(owner.globalOperator);
        const secondBootstrap = yield* Effect.flip(
          roles.bootstrapInitialOwner({
            subject: "subj-hijack",
            actorId: SteeringAuthorId.make("actor-hijack"),
            displayName: "Hijacker",
          }),
        );
        assert.strictEqual(secondBootstrap.reason, "not_permitted");

        // Register project-A operator and project-B operator.
        yield* roles.registerPrincipal({
          subject: "subj-op-a",
          actorId: SteeringAuthorId.make("actor-op-a"),
          displayName: "Op A",
        });
        yield* roles.setRole({
          projectId: PROJECT_A,
          actorId: SteeringAuthorId.make("actor-op-a"),
          role: "operator",
        });

        // S2-19: subject lookup NEVER matches another principal's actor_id!
        const spoofedActor = yield* roles.resolveActor({
          subject: "actor-owner", // matches owner's actor_id, NOT any subject
          scopes: [AuthOrchestrationOperateScope],
        });
        assert.isTrue(Option.isNone(spoofedActor));

        // S2-19: bindRequestProject is insert-only (refuses moving existing request to another project).
        yield* roles.bindRequestProject(REQ_1, PROJECT_A);
        const rebindErr = yield* Effect.flip(roles.bindRequestProject(REQ_1, PROJECT_B));
        assert.strictEqual(rebindErr.reason, "not_permitted");

        // S2-19: OrgRolePolicyPort delegation applies cleanly in canAccessProject.
        policyOverrideAllow = true;
        assert.isTrue(
          yield* roles.canAccessProject({
            actorId: SteeringAuthorId.make("actor-op-a"),
            projectId: PROJECT_B,
            action: "manage_fleet",
          }),
        );
        policyOverrideAllow = false;
        assert.isFalse(
          yield* roles.canAccessProject({
            actorId: SteeringAuthorId.make("actor-op-a"),
            projectId: PROJECT_B,
            action: "read_request",
          }),
        );

        const ownerSession = {
          subject: "subj-owner",
          scopes: [AuthOrchestrationOperateScope],
        } as const;
        const opASession = {
          subject: "subj-op-a",
          scopes: [AuthOrchestrationOperateScope],
        } as const;
        const unregisteredOperateSession = {
          subject: "subj-unregistered-attacker",
          scopes: [AuthOrchestrationOperateScope],
        } as const;

        // S2-03: unregistered session with operate scope MUST be denied (no SteeringIdentity fail-open!).
        const unregEnrollErr = yield* Effect.flip(
          fleetRpc.enrollWorker(
            {
              hostName: "rogue.local",
              os: "linux",
              allowedProjectIds: [PROJECT_A],
              capabilities: ["os.linux"],
              interactiveSlotsTotal: 0,
              headlessSlotsTotal: 1,
            },
            unregisteredOperateSession,
          ),
        );
        assert.strictEqual(unregEnrollErr.reason, "operator_required");

        // Global owner enrolls a project-B worker and a shared (A+B) worker; op-A enrolls a project-A worker.
        const enrollA = fleetRpc.enrollWorker(
          {
            hostName: "worker-a.local",
            os: "linux",
            allowedProjectIds: [PROJECT_A],
            capabilities: ["os.linux"],
            interactiveSlotsTotal: 0,
            headlessSlotsTotal: 1,
          },
          opASession,
        );
        assert.strictEqual((yield* Effect.flip(enrollA)).reason, "operator_required");
        policyOverrideAllow = true;
        const workerA = yield* enrollA;
        const registry = yield* WorkerRegistryPort;
        yield* registry.checkIn({
          workerId: workerA.worker.workerId,
          bearerToken: workerA.enrollmentToken,
        });
        const workerB = yield* fleetRpc.enrollWorker(
          {
            hostName: "worker-b.local",
            os: "linux",
            allowedProjectIds: [PROJECT_B],
            capabilities: ["os.linux"],
            interactiveSlotsTotal: 0,
            headlessSlotsTotal: 1,
          },
          ownerSession,
        );
        const sharedWorker = yield* fleetRpc.enrollWorker(
          {
            hostName: "worker-shared.local",
            os: "linux",
            allowedProjectIds: [PROJECT_A, PROJECT_B],
            capabilities: ["os.linux"],
            interactiveSlotsTotal: 0,
            headlessSlotsTotal: 1,
          },
          ownerSession,
        );

        // S2-03: op-A CANNOT revoke workerB OR sharedWorker (not operator on ALL allowedProjectIds).
        const revokeBErr = yield* Effect.flip(
          fleetRpc.revokeWorker(
            { workerId: workerB.worker.workerId, reason: "cross-tenant" },
            opASession,
          ),
        );
        assert.strictEqual(revokeBErr.reason, "operator_required");

        const revokeSharedErr = yield* Effect.flip(
          fleetRpc.revokeWorker(
            { workerId: sharedWorker.worker.workerId, reason: "partial-scope" },
            opASession,
          ),
        );
        assert.strictEqual(revokeSharedErr.reason, "operator_required");

        // S2-03: listWorkers({}) filters by authorized projects for op-A (does not leak project-B-only workerB).
        const visibleToOpA = yield* fleetRpc.listWorkers({}, opASession);
        const visibleIds = visibleToOpA.workers.map((w) => w.workerId);
        assert.include(visibleIds, workerA.worker.workerId);
        assert.notInclude(visibleIds, workerB.worker.workerId);

        const targetA = { workerId: workerA.worker.workerId };
        yield* fleetRpc.drainWorker(targetA, opASession);
        policyOverrideAllow = false;
        assert.strictEqual(
          (yield* Effect.flip(fleetRpc.resumeWorker(targetA, opASession))).reason,
          "operator_required",
        );
        policyOverrideAllow = true;
        assert.strictEqual(
          (yield* fleetRpc.resumeWorker(targetA, opASession)).worker.status,
          "active",
        );

        // S2-18: atomic revokeWorker frees occupied scheduler slots for workerA.
        const assigned = yield* scheduler.requestSlot({
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_A,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
          preferredWorkerId: workerA.worker.workerId,
        });
        assert.strictEqual(assigned._tag, "Assigned");
        yield* fleetRpc.revokeWorker(
          { workerId: workerA.worker.workerId, reason: "decommission" },
          opASession,
        );
        const slotsAfterRevoke = yield* scheduler.listSlots({
          workerId: workerA.worker.workerId,
          occupiedOnly: true,
        });
        assert.strictEqual(slotsAfterRevoke.length, 0);
      }).pipe(Effect.provide(makeFullC1SqliteLayer({ orgPolicy })));
    },
  );

  it.effect(
    "S2-04 & S2-05: real FS workspace wipe on revoke, interactive teardown removes projects/<slug>/interactive, recordWorkspaceWipe fails not_found on 0 rows, slug hash prevents prefix collisions, and scheduler enforces isolationMode",
    () =>
      Effect.gen(function* () {
        yield* FleetMigrations.runFleetMigrations();
        yield* SchedulerMigrations.runSchedulerMigrations();

        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;

        // S2-04: recordWorkspaceWipe with no revocation row MUST fail not_found.
        const noRevokeErr = yield* Effect.flip(
          registry.recordWorkspaceWipe({
            workerId: WorkerId.make("never-revoked"),
            verifiedClean: true,
          }),
        );
        assert.strictEqual(noRevokeErr.reason, "not_found");

        // S2-04: WorkerAgent default FS wipe actually deletes files and sets verifiedClean = true.
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-s204-wipe-"));
        try {
          const fakeC1 = makeFakeC1Layer();
          const realProbe = makeIsolationProbe({
            rootDir: NodePath.join(tmpDir, "agent-iso"),
            hostOs: "linux",
          });
          const agent = yield* makeWorkerAgent().pipe(
            Effect.provide(
              Layer.mergeAll(fakeC1.layer, Layer.succeed(IsolationProbePort, realProbe)),
            ),
          );
          const enrolled = yield* agent.enroll({
            workerId: WorkerId.make("w-wipe-1"),
            hostName: "w-wipe-1.local",
            os: "linux",
            capabilities: ["os.linux", "browser.chromium", "node.build"],
            interactiveSlotsTotal: 0,
            headlessSlotsTotal: 1,
          });
          const leaseRes = yield* agent.acquireLease({
            projectId: PROJECT_A,
            requestId: REQ_1,
            runId: RUN_1,
            stepId: STEP_1,
            attemptId: ATT_1,
            slotId: SlotId.make("w-wipe-1:headless:1"),
            poolKind: "headless",
            emitterId: EMITTER_1,
            emitterEpoch: EPOCH_1,
            ttlMs: 60_000,
          });
          const workspaceDir = leaseRes.boundary.workspaceDir;
          NodeFS.writeFileSync(NodePath.join(workspaceDir, "secret.txt"), "remove-me");
          assert.isTrue(NodeFS.existsSync(NodePath.join(workspaceDir, "secret.txt")));

          yield* fakeC1.workerRegistry.service.revoke(enrolled.worker.workerId, "compromised");
          const wipeResult = yield* agent.handleRevocationWipe("compromised");
          assert.isTrue(wipeResult.verifiedClean);
          assert.isFalse(NodeFS.existsSync(workspaceDir));

          // S2-04 & R2-S2-13: IsolationProbe teardownInteractiveSlot removes the target slot's
          // browser-profile/tmp directories without glob-deleting unrelated project directories.
          const probeRoot = NodePath.join(tmpDir, "iso-root");
          const probe = makeIsolationProbe({
            rootDir: probeRoot,
            hostOs: "linux",
          });
          const boundary = yield* probe.prepareProjectBoundary(PROJECT_A, "interactive");
          const unrelatedProjectFile = NodePath.join(boundary.workspaceDir, "other-project.txt");
          NodeFS.writeFileSync(unrelatedProjectFile, "must-survive");
          const slotBrowserDir = NodePath.join(
            probeRoot,
            "slots",
            "w_interactive_1",
            "browser-profile",
          );
          NodeFS.mkdirSync(slotBrowserDir, { recursive: true });
          const markerFile = NodePath.join(slotBrowserDir, "cookies.db");
          NodeFS.writeFileSync(markerFile, "session-data");
          const teardown = yield* probe.teardownInteractiveSlot(SlotId.make("w:interactive:1"));
          assert.isTrue(teardown.clean);
          assert.isFalse(NodeFS.existsSync(markerFile));
          assert.isTrue(NodeFS.existsSync(unrelatedProjectFile));
        } finally {
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }

        // S2-05: two project IDs with identical 24-char prefix get distinct slugs and OS users.
        const projPrefixA = ProjectId.make("org-acme-platform-service-alpha");
        const projPrefixB = ProjectId.make("org-acme-platform-service-beta");
        assert.notStrictEqual(sanitizeProjectSlug(projPrefixA), sanitizeProjectSlug(projPrefixB));
        assert.notStrictEqual(formatProjectOsUser(projPrefixA), formatProjectOsUser(projPrefixB));

        // S2-05: widened env scrubbing catches PGPASSWORD, DATABASE_URL, GOOGLE_APPLICATION_CREDENTIALS, API_KEY.
        const scrubbed = scrubEnvironment({
          PATH: "/usr/bin",
          PGPASSWORD: "pw",
          DATABASE_URL: "postgres://u:p@h/db",
          GOOGLE_APPLICATION_CREDENTIALS: "/etc/gcp.json",
          STRIPE_API_KEY: "sk_live_x",
        });
        assert.deepStrictEqual(scrubbed.sanitizedEnv, { PATH: "/usr/bin" });

        // S2-05: FleetScheduler enforces requiredIsolationMode.
        const fallback = yield* registry.enroll({
          workerId: WorkerId.make("w-isolated-fallback"),
          allowedProjectIds: [PROJECT_A],
          hostName: "fallback.local",
          os: "linux",
          capabilities: ["os.linux", "node.build"],
          isolationMode: "one_worker_per_project",
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
        yield* registry.checkIn({
          workerId: fallback.worker.workerId,
          bearerToken: fallback.enrollmentToken,
        });
        const placement = yield* scheduler.requestSlot({
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_A,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
          requiredIsolationMode: "os_user_and_exclusive_slot",
        });
        assert.strictEqual(placement._tag, "Queued");
      }).pipe(Effect.provide(makeFullC1SqliteLayer())),
  );

  it.effect(
    "S2-07 & S2-18: binds checkpoints to active lease project/run/fence, enforces active lease on restore & bundle download, filters listForRequest per row, enforces CAS releaseSlot & idempotent requestSlot",
    () =>
      Effect.gen(function* () {
        yield* FleetMigrations.runFleetMigrations();
        yield* CheckpointMigrations.runCheckpointMigrations();
        yield* SchedulerMigrations.runSchedulerMigrations();
        yield* RolesMigrations.runRolesMigrations();

        const sql = yield* SqlClient.SqlClient;
        const registry = yield* WorkerRegistryPort;
        const leases = yield* LeasePort;
        const checkpoints = yield* CheckpointPort;
        const roles = yield* ProjectRoleStore.ProjectRoleStore;
        const checkpointRpc = yield* CheckpointRpc.CheckpointRpc;
        const gateway = yield* C1WorkerHttpGateway;
        const scheduler = yield* SchedulerPort;

        const wA = yield* registry.enroll({
          workerId: WorkerId.make("w-ckpt-a"),
          hostName: "w-ckpt-a.local",
          os: "linux",
          allowedProjectIds: [PROJECT_A, PROJECT_B],
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 2,
        });
        const leaseA = yield* leases.acquire({
          workerId: wA.worker.workerId,
          projectId: PROJECT_A,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          slotId: SlotId.make("w-ckpt-a:headless:1"),
          poolKind: "headless",
          emitterId: EMITTER_1,
          emitterEpoch: EPOCH_1,
          ttlMs: 60_000,
        });

        // S2-07: worker leased on PROJECT_A cannot save a checkpoint claiming PROJECT_B.
        const mismatchErr = yield* Effect.flip(
          checkpoints.save({
            checkpointId: FactoryCheckpointId.make("ckpt:cross-proj"),
            projectId: PROJECT_B,
            requestId: REQ_1,
            runId: RUN_1,
            stepId: STEP_1,
            attemptId: ATT_1,
            sourceWorkerId: wA.worker.workerId,
            leaseFence: leaseA.fenceToken,
            sourceCommit: "044f59fdb96833eac8fc96041bf280eaefc4b2a5",
            dependencyLockHash: LOCK_HASH,
            uncommittedDiffBytes: new Uint8Array(),
            intentRevision: REV_1,
            turnSummary: "Cross-project save attempt",
            openWaits: [],
          }),
        );
        assert.strictEqual(mismatchErr.reason, "not_permitted");

        // Save legitimate checkpoint under PROJECT_A and verify lease_fence persisted in SQLite.
        const saved = yield* checkpoints.save({
          checkpointId: FactoryCheckpointId.make("ckpt:proj-a-1"),
          projectId: PROJECT_A,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          sourceWorkerId: wA.worker.workerId,
          leaseFence: leaseA.fenceToken,
          sourceCommit: "044f59fdb96833eac8fc96041bf280eaefc4b2a5",
          dependencyLockHash: LOCK_HASH,
          uncommittedDiffBytes: new Uint8Array(),
          intentRevision: REV_1,
          turnSummary: "Legitimate save",
          openWaits: [],
        });
        const [fenceRow] = yield* sql<{ readonly lease_fence: number | null }>`
          SELECT lease_fence FROM factory_checkpoints WHERE checkpoint_id = ${saved.checkpointId}
        `;
        assert.strictEqual(fenceRow?.lease_fence, leaseA.fenceToken);

        // S2-07: a different worker holding an active lease ONLY on STEP_2 (PROJECT_B)
        // cannot download STEP_1's checkpoint bundle even with a valid fenceHeader.
        const wB = yield* registry.enroll({
          workerId: WorkerId.make("w-ckpt-b"),
          hostName: "w-ckpt-b.local",
          os: "linux",
          allowedProjectIds: [PROJECT_A, PROJECT_B],
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
        const leaseB = yield* leases.acquire({
          workerId: wB.worker.workerId,
          projectId: PROJECT_B,
          requestId: REQ_2,
          runId: RUN_2,
          stepId: STEP_2,
          attemptId: ATT_2,
          slotId: SlotId.make("w-ckpt-b:headless:1"),
          poolKind: "headless",
          emitterId: EMITTER_2,
          emitterEpoch: EPOCH_1,
          ttlMs: 60_000,
        });
        const crossStepDownload = yield* gateway.getCheckpointBundle({
          checkpointId: saved.checkpointId,
          workerIdHeader: wB.worker.workerId,
          authorizationHeader: `Bearer ${wB.enrollmentToken}`,
          leaseTokenHeader: String(leaseB.fenceToken),
        });
        assert.strictEqual(crossStepDownload._tag, "Error");
        if (crossStepDownload._tag === "Error") {
          assert.isTrue(
            crossStepDownload.status === 401 ||
              crossStepDownload.status === 403 ||
              crossStepDownload.status === 409,
          );
        }

        // S2-07: CheckpointRpc.listForRequest filters rows per row's projectId (not only first row).
        yield* roles.registerPrincipal({
          subject: "subj-pm-a",
          actorId: SteeringAuthorId.make("pm-a"),
          displayName: "PM A",
        });
        yield* roles.setRole({
          projectId: PROJECT_A,
          actorId: SteeringAuthorId.make("pm-a"),
          role: "pm",
        });
        // Insert a second row sharing REQ_1 but belonging to PROJECT_B directly to test per-row filtering.
        yield* sql`
          INSERT INTO factory_checkpoints (
            checkpoint_id, project_id, request_id, run_id, step_id, attempt_id,
            source_worker_id, source_commit, dependency_lock_hash, uncommitted_diff_sha256,
            uncommitted_diff_bytes, intent_revision, turn_summary, open_waits_json,
            secret_scan_passed, diff_rel_path, created_at_ms, lease_fence
          ) VALUES (
            'ckpt:mixed-proj-b', ${PROJECT_B}, ${REQ_1}, ${RUN_2}, ${STEP_2}, ${ATT_2},
            ${wA.worker.workerId}, '044f59fdb96833eac8fc96041bf280eaefc4b2a5', ${LOCK_HASH},
            ${saved.uncommittedDiffSha256}, 0, 1, 'B secret', '[]',
            1, ${`${saved.uncommittedDiffSha256}.patch`}, 1700000001000, 1
          )
        `;
        const listed = yield* checkpointRpc.listForRequest(
          { requestId: REQ_1 },
          { subject: "subj-pm-a", scopes: [AuthOrchestrationReadScope] },
        );
        assert.deepStrictEqual(
          listed.checkpoints.map((c) => c.checkpointId),
          [saved.checkpointId],
        );

        // S2-18: idempotent requestSlot per (requestId, runId, stepId) holds strictly 1 slot,
        // and CAS releaseSlot rejects wrong expectedRunId without freeing the slot.
        yield* registry.checkIn({ workerId: wA.worker.workerId, bearerToken: wA.enrollmentToken });
        const request = scheduler.requestSlot({
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_A,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux"],
        });
        assert.strictEqual((yield* request.pipe(Effect.flip)).reason, "slot_unavailable");
        yield* leases.release(leaseA);
        const first = yield* request;
        const duplicate = yield* request;
        assert.strictEqual(first._tag, "Assigned");
        assert.strictEqual(duplicate._tag, "Assigned");
        if (first._tag === "Assigned" && duplicate._tag === "Assigned") {
          assert.strictEqual(duplicate.slot.slotId, first.slot.slotId);
          const occupied = yield* scheduler.listSlots({ occupiedOnly: true });
          assert.strictEqual(occupied.length, 1);

          const wrongCas = yield* Effect.exit(scheduler.releaseSlot(first.slot.slotId, RUN_2));
          assert.isTrue(Exit.isFailure(wrongCas));
          const stillOccupied = yield* scheduler.listSlots({ occupiedOnly: true });
          assert.strictEqual(stillOccupied.length, 1);

          yield* scheduler.releaseSlot(first.slot.slotId, RUN_1);
          const freed = yield* scheduler.listSlots({ occupiedOnly: true });
          assert.strictEqual(freed.length, 0);
        }
      }).pipe(Effect.provide(makeFullC1SqliteLayer())),
  );
});
