// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes SHA-256 fixture digests in unit tests.
import * as NodeCrypto from "node:crypto";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryWaitClass,
  FactoryWaitId,
} from "@t3tools/contracts/factory";
import { CheckpointManifest, FactoryCheckpointId } from "@t3tools/contracts/factoryCheckpoints";
import { ArtifactBinding, CriterionId } from "@t3tools/contracts/factoryEvidence";
import { SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../../config.ts";
import { layerFactoryC1FleetRoutes } from "../../../http.ts";
import { runFactoryMigrations } from "../../FactoryMigrations.ts";
import * as FactoryCoordinator from "../../FactoryCoordinator.ts";
import { ArtifactStorePort } from "../../evidence/artifacts/ArtifactStorePort.ts";
import { runFactoryEvidenceMigrations } from "../../evidence/EvidenceMigrations.ts";
import * as ArtifactStore from "../../evidence/artifacts/ArtifactStore.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import { C1WorkerHttpGateway, layerWorkerHttpStub } from "../FleetGateways.ts";
import { CheckpointPort } from "../checkpoints/CheckpointPort.ts";
import { IsolationProbePort } from "../isolation/IsolationProbePort.ts";
import { LeaseFenceVerifierPort } from "../leases/LeaseFenceVerifierPort.ts";
import { LeasePort } from "../leases/LeasePort.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { SchedulerPort } from "../scheduler/SchedulerPort.ts";
import { WorkerRegistryPort } from "../registry/WorkerRegistryPort.ts";
import {
  makeFakeC1Layer,
  makeFakeCheckpointStore,
  makeFakeIsolationProbe,
  makeFakeLeaseStore,
  makeFakeProjectRoleStore,
  makeFakeScheduler,
  makeFakeWorkerRegistry,
} from "./FakeFleetPorts.ts";

const sha256 = (text: string) =>
  NodeCrypto.createHash("sha256").update(new TextEncoder().encode(text)).digest("hex");
const decodeArtifactBinding = Schema.decodeUnknownSync(ArtifactBinding);

const PROJECT_ALPHA = ProjectId.make("proj:alpha");
const PROJECT_BETA = ProjectId.make("proj:beta");
const REQ_ALPHA = FactoryRequestId.make("req:alpha-1");
const REQ_BETA = FactoryRequestId.make("req:beta-1");
const RUN_1 = FactoryRunId.make("run:1");
const RUN_2 = FactoryRunId.make("run:2");
const STEP_1 = FactoryStepId.make("step:1");
const STEP_2 = FactoryStepId.make("step:2");
const ATTEMPT_1 = FactoryAttemptId.make("att:1");
const ATTEMPT_2 = FactoryAttemptId.make("att:2");
const EMITTER_A = FactoryEmitterId.make("runner:mac-1");
const EMITTER_B = FactoryEmitterId.make("runner:mac-2");
const EPOCH_1 = FactoryEmitterEpoch.make(1);
const REV_1 = FactoryIntentRevision.make(1);

describe("C1 Wave 0 contracts, fakes, and seams", () => {
  it("supports standalone fake port constructors", () => {
    const workers = makeFakeWorkerRegistry();
    assert.deepStrictEqual(workers.snapshot(), []);
    const leases = makeFakeLeaseStore({ workerRegistry: workers });
    assert.deepStrictEqual(leases.snapshot(), []);
    assert.isDefined(makeFakeScheduler({ workerRegistry: workers }));
    const checkpoints = makeFakeCheckpointStore({ workerRegistry: workers, leaseStore: leases });
    assert.deepStrictEqual(checkpoints.snapshot(), []);
    assert.isDefined(makeFakeProjectRoleStore());
    assert.isDefined(makeFakeIsolationProbe());
  });

  it("supports scheduler_slot wait class and enforces secret-free CheckpointManifest schema", () => {
    const decodeWaitClass = Schema.decodeUnknownExit(FactoryWaitClass);
    assert.isTrue(Exit.isSuccess(decodeWaitClass("scheduler_slot")));

    const decodeManifest = Schema.decodeUnknownExit(CheckpointManifest);
    const valid = {
      checkpointId: "ckpt:1",
      projectId: PROJECT_ALPHA,
      requestId: REQ_ALPHA,
      runId: RUN_1,
      stepId: STEP_1,
      attemptId: ATTEMPT_1,
      sourceWorkerId: "worker:mac-1",
      sourceCommit: "abc123def456",
      dependencyLockHash: sha256("pnpm-lock.yaml"),
      uncommittedDiffSha256: sha256("diff --git a/a.ts b/a.ts"),
      uncommittedDiffBytes: 24,
      intentRevision: 1,
      turnSummary: "Implemented login form validation",
      openWaits: [
        {
          waitId: "wait:1",
          waitClass: "scheduler_slot",
          unblocker: "Waiting for an iOS simulator. Both Mac slots are occupied.",
          openedAtMs: 1_700_000_000_000,
          deadlineMs: null,
        },
      ],
      secretScanPassed: true,
      createdAtMs: 1_700_000_000_100,
    };
    assert.isTrue(Exit.isSuccess(decodeManifest(valid)));
    // Must reject checkpoints where secretScanPassed is not literally true
    assert.isTrue(Exit.isFailure(decodeManifest({ ...valid, secretScanPassed: false })));
    // Must reject non-SHA256 dependencyLockHash
    assert.isTrue(Exit.isFailure(decodeManifest({ ...valid, dependencyLockHash: "not-a-hash" })));
  });

  it.effect("enforces atomic lease acquisition CAS and rejects stale fence holders", () => {
    const env = makeFakeC1Layer();
    return Effect.gen(function* () {
      const registry = yield* WorkerRegistryPort;
      const leases = yield* LeasePort;
      const verifier = yield* LeaseFenceVerifierPort;

      const w1 = yield* registry.enroll({
        workerId: WorkerId.make("mac-1"),
        hostName: TrimmedNonEmptyString.make("mac-1.local"),
        os: "macos",
        capabilities: ["os.macos", "ios.simulator", "node.build"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 2,
      });
      const w2 = yield* registry.enroll({
        workerId: WorkerId.make("mac-2"),
        hostName: TrimmedNonEmptyString.make("mac-2.local"),
        os: "macos",
        capabilities: ["os.macos", "ios.simulator", "node.build"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 2,
      });

      // First worker acquires step lease with fence token 1
      const lease1 = yield* leases.acquire({
        workerId: w1.worker.workerId,
        projectId: PROJECT_ALPHA,
        requestId: REQ_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        attemptId: ATTEMPT_1,
        slotId: SlotId.make("mac-1:interactive:1"),
        poolKind: "interactive",
        emitterId: EMITTER_A,
        emitterEpoch: EPOCH_1,
        ttlMs: 30_000,
        nowMs: 1_000,
      });
      assert.strictEqual(lease1.fenceToken, FactoryLeaseFence.make(1));

      // Second worker racing on the same step is atomically refused
      const raceError = yield* Effect.flip(
        leases.acquire({
          workerId: w2.worker.workerId,
          projectId: PROJECT_ALPHA,
          requestId: REQ_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATTEMPT_2,
          slotId: SlotId.make("mac-2:interactive:1"),
          poolKind: "interactive",
          emitterId: EMITTER_B,
          emitterEpoch: EPOCH_1,
          ttlMs: 30_000,
          nowMs: 1_000,
        }),
      );
      assert.strictEqual(raceError.reason, "lease_conflict");

      // After lease1 expires, w2 acquires fence token 2 (monotonically incremented)
      const lease2 = yield* leases.acquire({
        workerId: w2.worker.workerId,
        projectId: PROJECT_ALPHA,
        requestId: REQ_ALPHA,
        runId: RUN_1,
        stepId: STEP_1,
        attemptId: ATTEMPT_2,
        slotId: SlotId.make("mac-2:interactive:1"),
        poolKind: "interactive",
        emitterId: EMITTER_B,
        emitterEpoch: EPOCH_1,
        ttlMs: 30_000,
        nowMs: 40_000,
      });
      assert.strictEqual(lease2.fenceToken, FactoryLeaseFence.make(2));

      // Stale holder (fence 1) is rejected by both LeasePort and LeaseFenceVerifierPort
      const staleEffect = yield* verifier.verifyLeaseForEffect({
        requestId: REQ_ALPHA,
        stepId: STEP_1,
        attemptId: ATTEMPT_1,
        leaseFence: lease1.fenceToken,
        emitterId: EMITTER_A,
      });
      assert.isFalse(staleEffect.valid);
      assert.strictEqual(staleEffect.reason, "stale_fence");

      const staleArtifact = yield* verifier.verifyWorkerAccessForArtifact({
        requestId: REQ_ALPHA,
        stepId: STEP_1,
        attemptId: ATTEMPT_1,
        leaseFence: lease1.fenceToken,
        workerId: w1.worker.workerId,
        projectId: PROJECT_ALPHA,
      });
      assert.isFalse(staleArtifact.valid);
      assert.strictEqual(staleArtifact.reason, "stale_fence");

      // Active holder (fence 2) passes both effect and artifact fence checks
      const validEffect = yield* verifier.verifyLeaseForEffect({
        requestId: REQ_ALPHA,
        stepId: STEP_1,
        attemptId: ATTEMPT_2,
        leaseFence: lease2.fenceToken,
        emitterId: EMITTER_B,
      });
      assert.isTrue(validEffect.valid);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect(
    "immediately denies revoked workers across check-in, credentials, leases, and wipes",
    () => {
      const env = makeFakeC1Layer();
      return Effect.gen(function* () {
        const registry = yield* WorkerRegistryPort;
        const leases = yield* LeasePort;

        const enrolled = yield* registry.enroll({
          workerId: WorkerId.make("mac-revoke-1"),
          hostName: TrimmedNonEmptyString.make("mac-revoke-1.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        });

        // Active check-in and credential minting succeed before revocation
        const checkInOk = yield* registry.checkIn({
          workerId: enrolled.worker.workerId,
          bearerToken: enrolled.enrollmentToken,
          clockOffsetMs: 12,
          clockUncertaintyMs: 4,
        });
        assert.isFalse(checkInOk.wipePending);

        const credOk = yield* registry.issueShortLivedCredential({
          workerId: enrolled.worker.workerId,
          projectId: PROJECT_ALPHA,
        });
        assert.strictEqual(credOk.projectId, PROJECT_ALPHA);

        yield* leases.acquire({
          workerId: enrolled.worker.workerId,
          projectId: PROJECT_ALPHA,
          requestId: REQ_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATTEMPT_1,
          slotId: SlotId.make("mac-revoke-1:interactive:1"),
          poolKind: "interactive",
          emitterId: EMITTER_A,
          emitterEpoch: EPOCH_1,
          ttlMs: 60_000,
        });

        // Revoke worker and active leases
        const revokeRes = yield* registry.revoke(enrolled.worker.workerId, "compromised host");
        const revokedLeases = yield* leases.revokeForWorker(enrolled.worker.workerId);
        assert.strictEqual(revokeRes.worker.status, "revoked");
        assert.isTrue(revokeRes.wipeRequested);
        assert.include(revokeRes.auditNote, "cannot be cryptographically recalled");
        assert.strictEqual(revokedLeases.length, 1);

        // Revoked worker cannot check in
        const checkInError = yield* Effect.flip(
          registry.checkIn({
            workerId: enrolled.worker.workerId,
            bearerToken: enrolled.enrollmentToken,
          }),
        );
        assert.strictEqual(checkInError.reason, "worker_revoked");

        // Revoked worker cannot mint credentials
        const credError = yield* Effect.flip(
          registry.issueShortLivedCredential({
            workerId: enrolled.worker.workerId,
            projectId: PROJECT_ALPHA,
          }),
        );
        assert.strictEqual(credError.reason, "worker_revoked");

        // Revoked worker cannot acquire new leases
        const leaseError = yield* Effect.flip(
          leases.acquire({
            workerId: enrolled.worker.workerId,
            projectId: PROJECT_ALPHA,
            requestId: REQ_ALPHA,
            runId: RUN_1,
            stepId: STEP_2,
            attemptId: ATTEMPT_2,
            slotId: SlotId.make("mac-revoke-1:headless:1"),
            poolKind: "headless",
            emitterId: EMITTER_A,
            emitterEpoch: EPOCH_1,
            ttlMs: 60_000,
          }),
        );
        assert.strictEqual(leaseError.reason, "worker_revoked");

        // Reachable workspace wipe confirmation is recorded
        const wipe = yield* registry.recordWorkspaceWipe({
          workerId: enrolled.worker.workerId,
          verifiedClean: true,
          note: "Worktrees and simulator erased",
        });
        assert.isTrue(wipe.verifiedClean);
        assert.strictEqual(env.workerRegistry.wipesFor(enrolled.worker.workerId).length, 1);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "separates interactive/headless slot pools, tracks affinity moves, avoids forced fallback, and transfers slots",
    () => {
      const env = makeFakeC1Layer();
      return Effect.gen(function* () {
        const registry = yield* WorkerRegistryPort;
        const scheduler = yield* SchedulerPort;

        // Two Mac workers with 1 interactive slot each (2 total) and 0 headless slots on mac-1
        yield* registry.enroll({
          workerId: WorkerId.make("mac-1"),
          hostName: TrimmedNonEmptyString.make("mac-1.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator", "xcode.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        });
        yield* registry.enroll({
          workerId: WorkerId.make("mac-2"),
          hostName: TrimmedNonEmptyString.make("mac-2.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator", "xcode.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        });

        // A headless job CANNOT steal an interactive slot!
        const headlessWait = yield* scheduler.requestSlot({
          requestId: FactoryRequestId.make("req:headless-1"),
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "headless",
          requiredCapabilities: ["os.macos"],
        });
        assert.strictEqual(headlessWait._tag, "Queued");

        // A Linux React-Web job does NOT silently fall back to Mac when no Linux worker is active
        const linuxWait = yield* scheduler.requestSlot({
          requestId: FactoryRequestId.make("req:linux-web-1"),
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.linux", "browser.chromium"],
        });
        assert.strictEqual(linuxWait._tag, "Queued");
        if (linuxWait._tag === "Queued") {
          assert.strictEqual(linuxWait.queueState.totalMatchingSlots, 0);
        }

        // Fill both Mac interactive iOS simulator slots
        const assign1 = yield* scheduler.requestSlot({
          requestId: REQ_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
        });
        assert.strictEqual(assign1._tag, "Assigned");

        const assign2 = yield* scheduler.requestSlot({
          requestId: REQ_BETA,
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_BETA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
        });
        assert.strictEqual(assign2._tag, "Assigned");

        // Third iOS simulator request queues with dynamic PM-visible unblocker message
        const thirdSim = yield* scheduler.requestSlot({
          requestId: FactoryRequestId.make("req:ios-3"),
          runId: RUN_1,
          stepId: STEP_1,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
        });
        assert.strictEqual(thirdSim._tag, "Queued");
        if (thirdSim._tag === "Queued") {
          assert.strictEqual(
            thirdSim.queueState.waitingReason,
            "Waiting for an iOS simulator. Both Mac slots are occupied.",
          );
          assert.strictEqual(thirdSim.queueState.occupiedCount, 2);
          assert.strictEqual(thirdSim.queueState.totalMatchingSlots, 2);
        }

        // C2-11 slot transfer: transfer assign1's slot to child run without releasing
        if (assign1._tag === "Assigned") {
          const transferred = yield* scheduler.transferSlot({
            slotId: assign1.slot.slotId,
            fromRunId: RUN_1,
            toRunId: RUN_2,
            toStepId: STEP_2,
            projectId: PROJECT_ALPHA,
          });
          assert.strictEqual(transferred.occupiedByRunId, RUN_2);
          assert.strictEqual(transferred.occupiedByStepId, STEP_2);

          // Drain mac-1, release slots, and request again for REQ_ALPHA -> moves to mac-2 with reason
          yield* scheduler.releaseSlot(assign1.slot.slotId);
          if (assign2._tag === "Assigned") {
            yield* scheduler.releaseSlot(assign2.slot.slotId);
          }
          yield* registry.drain(assign1.workerId, "maintenance");
          const reassigned = yield* scheduler.requestSlot({
            requestId: REQ_ALPHA,
            runId: RUN_2,
            stepId: STEP_2,
            projectId: PROJECT_ALPHA,
            requiredPool: "interactive",
            requiredCapabilities: ["os.macos", "ios.simulator"],
          });
          assert.strictEqual(reassigned._tag, "Assigned");
          if (reassigned._tag === "Assigned") {
            assert.notStrictEqual(reassigned.workerId, assign1.workerId);
            assert.strictEqual(reassigned.reassignmentReason, "preferred_worker_draining");
          }
          const placement = yield* scheduler.getRequestPlacement(REQ_ALPHA);
          assert.isTrue(Option.isSome(placement));
          if (Option.isSome(placement)) {
            assert.strictEqual(placement.value.lastReassignmentReason, "preferred_worker_draining");
          }
        }
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "blocks secret-bearing checkpoints and restores clean checkpoints across workers",
    () => {
      const env = makeFakeC1Layer();
      return Effect.gen(function* () {
        const registry = yield* WorkerRegistryPort;
        const leases = yield* LeasePort;
        const checkpoints = yield* CheckpointPort;

        const w1 = yield* registry.enroll({
          workerId: WorkerId.make("worker-a"),
          hostName: TrimmedNonEmptyString.make("worker-a.local"),
          os: "macos",
          capabilities: ["os.macos", "node.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        });
        const w2 = yield* registry.enroll({
          workerId: WorkerId.make("worker-b"),
          hostName: TrimmedNonEmptyString.make("worker-b.local"),
          os: "macos",
          capabilities: ["os.macos", "node.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        });

        const lease = yield* leases.acquire({
          workerId: w1.worker.workerId,
          projectId: PROJECT_ALPHA,
          requestId: REQ_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATTEMPT_1,
          slotId: SlotId.make("worker-a:headless:1"),
          poolKind: "headless",
          emitterId: EMITTER_A,
          emitterEpoch: EPOCH_1,
          ttlMs: 60_000,
        });

        const lockHash = sha256("lockfile-v1");

        // Secret-bearing diff must be rejected with checkpoint_secret_detected
        const secretError = yield* Effect.flip(
          checkpoints.save({
            projectId: PROJECT_ALPHA,
            requestId: REQ_ALPHA,
            runId: RUN_1,
            stepId: STEP_1,
            attemptId: ATTEMPT_1,
            sourceWorkerId: w1.worker.workerId,
            leaseFence: lease.fenceToken,
            sourceCommit: TrimmedNonEmptyString.make("111122223333"),
            dependencyLockHash: lockHash,
            uncommittedDiffBytes: new TextEncoder().encode(
              "+const token = 'ghp_1234567890abcdefghij123456';\n",
            ),
            intentRevision: REV_1,
            turnSummary: "Added auth client",
            openWaits: [],
          }),
        );
        assert.strictEqual(secretError.reason, "checkpoint_secret_detected");

        // Clean diff succeeds and restores to worker-b with verified commit + lock hash
        const cleanDiff = new TextEncoder().encode(
          "diff --git a/src/app.ts b/src/app.ts\n+export const ok = true;\n",
        );
        const saved = yield* checkpoints.save({
          checkpointId: FactoryCheckpointId.make("ckpt:clean-1"),
          projectId: PROJECT_ALPHA,
          requestId: REQ_ALPHA,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATTEMPT_1,
          sourceWorkerId: w1.worker.workerId,
          leaseFence: lease.fenceToken,
          sourceCommit: TrimmedNonEmptyString.make("111122223333"),
          dependencyLockHash: lockHash,
          uncommittedDiffBytes: cleanDiff,
          intentRevision: REV_1,
          turnSummary: "Implemented clean app update",
          openWaits: [
            {
              waitId: FactoryWaitId.make("wait:sim-1"),
              waitClass: "scheduler_slot",
              unblocker: TrimmedNonEmptyString.make("Waiting for an iOS simulator."),
              openedAtMs: 1_700_000_001_000,
              deadlineMs: null,
            },
          ],
        });
        assert.strictEqual(saved.secretScanPassed, true);
        assert.strictEqual(saved.uncommittedDiffBytes, cleanDiff.byteLength);

        const restored = yield* checkpoints.restoreToWorkspace({
          checkpointId: saved.checkpointId,
          targetWorkerId: w2.worker.workerId,
          targetWorkspacePath: "/tmp/worker-b/workspace",
          leaseFence: lease.fenceToken,
        });
        assert.strictEqual(restored.verifiedCommit, "111122223333");
        assert.strictEqual(restored.verifiedDependencyLockHash, lockHash);
        assert.strictEqual(restored.appliedDiffBytes, cleanDiff.byteLength);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "enforces strict multi-PM project isolation and integrates with SteeringIdentity.layerFromProjectRoles",
    () => {
      const env = makeFakeC1Layer();
      const alice = SteeringAuthorId.make("pm-alice");
      const bob = SteeringAuthorId.make("pm-bob");
      const ownerAlpha = SteeringAuthorId.make("owner-alpha");

      const identityLayer = SteeringIdentity.layerFromProjectRoles().pipe(Layer.provide(env.layer));

      return Effect.gen(function* () {
        const roles = yield* ProjectRolePort;
        const identity = yield* SteeringIdentity.SteeringIdentity;

        yield* roles.setRole({
          projectId: PROJECT_ALPHA,
          actorId: alice,
          displayName: TrimmedNonEmptyString.make("Alice PM"),
          role: "pm",
        });
        yield* roles.setRole({
          projectId: PROJECT_ALPHA,
          actorId: ownerAlpha,
          displayName: TrimmedNonEmptyString.make("Alpha Owner"),
          role: "owner",
        });
        yield* roles.setRole({
          projectId: PROJECT_BETA,
          actorId: bob,
          displayName: TrimmedNonEmptyString.make("Bob PM"),
          role: "pm",
        });

        yield* roles.bindRequestProject(REQ_ALPHA, PROJECT_ALPHA);
        yield* roles.bindRequestProject(REQ_BETA, PROJECT_BETA);

        // Alice sees only Alpha; Bob sees only Beta (0 cross-project accesses)
        assert.isTrue(yield* roles.canAccessRequest(alice, REQ_ALPHA, "read_request"));
        assert.isTrue(yield* roles.canAccessRequest(alice, REQ_ALPHA, "approve"));
        assert.isFalse(yield* roles.canAccessRequest(alice, REQ_BETA, "read_request"));
        assert.isFalse(yield* roles.canAccessRequest(alice, REQ_BETA, "read_artifact"));
        assert.isFalse(yield* roles.canAccessRequest(alice, REQ_BETA, "steer"));

        assert.isTrue(yield* roles.canAccessRequest(bob, REQ_BETA, "read_request"));
        assert.isFalse(yield* roles.canAccessRequest(bob, REQ_ALPHA, "read_request"));

        assert.deepStrictEqual(yield* roles.listVisibleRequestIds(alice, [REQ_ALPHA, REQ_BETA]), [
          REQ_ALPHA,
        ]);
        assert.deepStrictEqual(yield* roles.listVisibleRequestIds(bob, [REQ_ALPHA, REQ_BETA]), [
          REQ_BETA,
        ]);

        // SteeringIdentity.layerFromProjectRoles resolves per-project PM/owner and blocks MCP subject
        assert.strictEqual(
          identity.actorOf({ subject: alice, scopes: [AuthOrchestrationOperateScope] }),
          alice,
        );
        assert.isNull(
          identity.actorOf({
            subject: MCP_CLIENT_SUBJECT,
            scopes: [AuthOrchestrationOperateScope],
          }),
        );
        assert.strictEqual(identity.requestPm(REQ_ALPHA), alice);
        assert.strictEqual(identity.projectOwner(REQ_ALPHA), ownerAlpha);
        assert.strictEqual(identity.requestPm(REQ_BETA), bob);
        assert.strictEqual(identity.controlRoleOf(ownerAlpha), "owner");
        assert.isNull(identity.controlRoleOf(alice));
      }).pipe(Effect.provide(Layer.mergeAll(env.layer, identityLayer)));
    },
  );

  it.effect(
    "probes host isolation and falls back to one_worker_per_project when unsupported",
    () => {
      const env = makeFakeC1Layer({
        supportsOsUserPerProject: true,
        supportsExclusiveInteractiveSlot: true,
      });
      return Effect.gen(function* () {
        const probe = yield* IsolationProbePort;

        const supported = yield* probe.probeHost("macos");
        assert.strictEqual(supported.recommendedMode, "os_user_and_exclusive_slot");
        const boundary = yield* probe.prepareProjectBoundary(PROJECT_ALPHA, "headless");
        assert.strictEqual(boundary.osUser, "factory-proj-proj_alpha");

        const teardown = yield* probe.teardownInteractiveSlot(SlotId.make("mac-1:interactive:1"));
        assert.isTrue(teardown.clean);

        // Simulate host without OS-user isolation -> automatic N10 fallback
        env.isolationProbe.setHostSupport({
          supportsOsUserPerProject: false,
          supportsExclusiveInteractiveSlot: true,
        });
        const fallback = yield* probe.probeHost("linux");
        assert.strictEqual(fallback.recommendedMode, "one_worker_per_project");
        const fallbackBoundary = yield* probe.prepareProjectBoundary(PROJECT_ALPHA, "headless");
        assert.isNull(fallbackBoundary.osUser);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("routes C1 worker and checkpoint HTTP endpoints to C1WorkerHttpGateway", () => {
    const webHandler = HttpRouter.toWebHandler(
      layerFactoryC1FleetRoutes.pipe(Layer.provideMerge(layerWorkerHttpStub)),
      { disableLogger: true },
    );
    return Effect.gen(function* () {
      try {
        const checkInRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://localhost/api/factory/fleet/workers/mac-1/checkin", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer tok" },
              body: JSON.stringify({ clockOffsetMs: 5 }),
            }),
          ),
        );
        assert.strictEqual(checkInRes.status, 501);

        const badJsonRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://localhost/api/factory/fleet/workers/mac-1/lease-heartbeat", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer tok" },
              body: "{bad-json",
            }),
          ),
        );
        assert.strictEqual(badJsonRes.status, 400);

        const getBundleRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://localhost/api/factory/fleet/checkpoints/ckpt-1/bundle", {
              method: "GET",
              headers: { authorization: "Bearer tok" },
            }),
          ),
        );
        assert.strictEqual(getBundleRes.status, 501);

        const putBundleRes = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://localhost/api/factory/fleet/checkpoints/ckpt-1/bundle", {
              method: "PUT",
              headers: { authorization: "Bearer tok", "x-factory-worker-id": "mac-1" },
              body: new Uint8Array([1, 2, 3]),
            }),
          ),
        );
        assert.strictEqual(putBundleRes.status, 501);
      } finally {
        yield* Effect.promise(() => webHandler.dispose());
      }
    });
  });

  it.effect("returns 403 worker_revoked from worker HTTP check-in when gateway rejects", () => {
    const mockGateway = Layer.succeed(
      C1WorkerHttpGateway,
      C1WorkerHttpGateway.of({
        workerCheckIn: () =>
          Effect.succeed({
            _tag: "Error",
            status: 403,
            code: "worker_revoked",
            message: "Worker mac-1 is revoked.",
          }),
        workerLeaseHeartbeat: () =>
          Effect.succeed({ _tag: "Json", status: 200, body: { ok: true } }),
        getCheckpointBundle: () =>
          Effect.succeed({
            _tag: "Bytes",
            status: 200,
            bytes: new Uint8Array([42]),
            mimeType: "application/octet-stream",
          }),
        putCheckpointBundle: () =>
          Effect.succeed({ _tag: "Json", status: 200, body: { saved: true } }),
        handleAcquireLease: () => Effect.succeed({ _tag: "Json", status: 200, body: { ok: true } }),
        handleReleaseLease: () => Effect.succeed({ _tag: "Json", status: 200, body: { ok: true } }),
        handleRequestSlot: () => Effect.succeed({ _tag: "Json", status: 200, body: { ok: true } }),
        handleConfirmWipe: () => Effect.succeed({ _tag: "Json", status: 200, body: { ok: true } }),
      }),
    );
    const webHandler = HttpRouter.toWebHandler(
      layerFactoryC1FleetRoutes.pipe(Layer.provideMerge(mockGateway)),
      { disableLogger: true },
    );
    return Effect.gen(function* () {
      try {
        const res = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://localhost/api/factory/fleet/workers/mac-1/checkin", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer revoked-tok" },
              body: JSON.stringify({}),
            }),
          ),
        );
        assert.strictEqual(res.status, 403);
        const body = (yield* Effect.promise(() => res.json())) as { readonly error: string };
        assert.strictEqual(body.error, "worker_revoked");
      } finally {
        yield* Effect.promise(() => webHandler.dispose());
      }
    });
  });

  it.effect(
    "enforces LeaseFenceVerifierPort inside FactoryCoordinator and ArtifactStore when active",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-c1-fence-seam-" });
        const dbLayer = NodeSqliteClient.layer({ filename: ":memory:" });
        const configLayer = ServerConfig.layerTest(tempDir, tempDir);
        const rejectVerifier = Layer.succeed(
          LeaseFenceVerifierPort,
          LeaseFenceVerifierPort.of({
            verifyLeaseForEffect: Effect.fn("TestRejectVerifier.verifyLeaseForEffect")(() =>
              Effect.succeed({
                valid: false,
                reason: "stale_fence" as const,
                message: "Stale worker lease rejected in test.",
              }),
            ),
            verifyWorkerAccessForArtifact: Effect.fn(
              "TestRejectVerifier.verifyWorkerAccessForArtifact",
            )(() =>
              Effect.succeed({
                valid: false,
                reason: "stale_fence" as const,
                message: "Stale worker artifact upload rejected in test.",
              }),
            ),
          }),
        );

        const seamLayer = Layer.mergeAll(FactoryCoordinator.layer, ArtifactStore.layer).pipe(
          Layer.provide(Layer.mergeAll(dbLayer, configLayer, rejectVerifier)),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          yield* runFactoryMigrations();
          yield* runFactoryEvidenceMigrations();
          const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
          const artifacts = yield* ArtifactStorePort;

          const fence = yield* coordinator.registerAttempt({
            requestId: REQ_ALPHA,
            runId: RUN_1,
            stepId: STEP_1,
            parentStepId: null,
            attemptId: ATTEMPT_1,
            label: "verify",
          });
          yield* coordinator.bindEmitter({ attemptId: ATTEMPT_1, emitterId: EMITTER_A });
          const turnEpoch = yield* coordinator.beginTurn(ATTEMPT_1);

          // Coordinator marks event as late when LeaseFenceVerifierPort rejects the lease fence
          const appended = yield* coordinator.appendEvent({
            eventId: FactoryEventId.make("evt:stale-1"),
            requestId: REQ_ALPHA,
            runId: RUN_1,
            stepId: STEP_1,
            attemptId: ATTEMPT_1,
            turnEpoch,
            leaseFence: fence,
            emitterId: EMITTER_A,
            emitterEpoch: EPOCH_1,
            sourceSeq: 0,
            observedAt: 1_700_000_000_000,
            replayed: false,
            kind: "action",
            label: "Stale runner action",
            payload: { type: "action", itemKind: "tool_call" },
          });
          assert.isTrue(appended.event.late);

          // ArtifactStore refuses writes when LeaseFenceVerifierPort rejects
          const bytes = new TextEncoder().encode("screenshot-bytes");
          const artifactErr = yield* Effect.flip(
            artifacts.record({
              requestId: REQ_ALPHA,
              runId: RUN_1,
              stepId: STEP_1,
              kind: "screenshot",
              mimeType: "image/png",
              bytes,
              leaseFence: fence,
              workerId: WorkerId.make("mac-stale"),
              projectId: PROJECT_ALPHA,
              binding: decodeArtifactBinding({
                buildId: "build-1",
                headRevision: "deadbeef",
                attemptId: ATTEMPT_1,
                criterionId: CriterionId.make("crit:1"),
                toolCallId: "tool:1",
                contentSha256: sha256("screenshot-bytes"),
                intentRevision: REV_1,
                viewers: [SteeringAuthorId.make("pm-alice")],
              }),
            }),
          );
          assert.strictEqual(artifactErr.reason, "not_permitted");
          assert.isTrue(path.isAbsolute(tempDir));
        }).pipe(Effect.provide(Layer.mergeAll(dbLayer, seamLayer)));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
