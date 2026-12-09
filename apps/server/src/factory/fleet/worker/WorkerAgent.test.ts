// @effect-diagnostics-next-line nodeBuiltinImport:off -- Computes deterministic SHA-256 fixture lock hashes in tests.
import * as NodeCrypto from "node:crypto";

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
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { makeFakeC1Layer } from "../../c1/fakes/FakeC1Ports.ts";
import {
  DEFAULT_WORKER_CHECKIN_INTERVAL_MS,
  LINUX_WEB_ONLY_CAPABILITIES,
  WorkerAgent,
  layer as workerAgentLayer,
  makeLayer,
  makeWorkerAgent,
  normalizeWorkerCapabilities,
  type WorkerHealthSignal,
} from "./WorkerAgent.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const REQ_1 = FactoryRequestId.make("req:worker-1");
const RUN_1 = FactoryRunId.make("run:worker-1");
const STEP_1 = FactoryStepId.make("step:worker-1");
const ATT_1 = FactoryAttemptId.make("att:worker-1");
const ATT_2 = FactoryAttemptId.make("att:worker-2");
const EMITTER_MAC_1 = FactoryEmitterId.make("runner:mac-01");
const EMITTER_MAC_2 = FactoryEmitterId.make("runner:mac-02");
const LOCK_HASH = NodeCrypto.createHash("sha256").update("pnpm-lock-v9").digest("hex");

describe("WorkerAgent (C1-6 / C1-7 portable Mac & Linux worker daemon)", () => {
  it("enforces Linux web-only capability normalization and degrades capabilities on host signals", () => {
    const linuxCaps = normalizeWorkerCapabilities("linux", ["ios.simulator", "xcode.build"]);
    assert.deepStrictEqual(linuxCaps, LINUX_WEB_ONLY_CAPABILITIES);
    assert.isFalse(linuxCaps.includes("ios.simulator"));
    assert.isFalse(linuxCaps.includes("xcode.build"));

    const lostCapture = normalizeWorkerCapabilities(
      "macos",
      ["os.macos", "ios.simulator", "capture.window", "node.build"],
      "lost_capture_permission",
    );
    assert.isFalse(lostCapture.includes("capture.window"));
    assert.isTrue(lostCapture.includes("node.build"));

    const simContention = normalizeWorkerCapabilities(
      "macos",
      ["os.macos", "ios.simulator", "capture.window"],
      "simulator_contention",
    );
    assert.isFalse(simContention.includes("ios.simulator"));
  });

  it.effect(
    "enrolls macOS worker, measures 10s check-in clock offset, acquires/renews/releases leases, and rejects Linux ios.simulator",
    () =>
      Effect.gen(function* () {
        let clockMs = 1_700_000_000_000;
        const fakeC1 = makeFakeC1Layer({ now: () => (clockMs += 100) });

        const agent = yield* makeWorkerAgent({
          now: () => clockMs,
          measureRoundTripMs: () => 20,
        }).pipe(Effect.provide(fakeC1.layer));

        // Linux worker attempting to advertise ios.simulator is refused at enrollment.
        const badLinuxExit = yield* Effect.exit(
          agent.enroll({
            workerId: WorkerId.make("linux-bad-01"),
            hostName: "linux-web-01",
            os: "linux",
            capabilities: ["os.linux", "ios.simulator"],
            interactiveSlotsTotal: 1,
            headlessSlotsTotal: 2,
          }),
        );
        assert.isTrue(Exit.isFailure(badLinuxExit));

        // Valid macOS enrollment.
        const enrolled = yield* agent.enroll({
          workerId: WorkerId.make("mac-01"),
          hostName: "mac-runner-01",
          os: "macos",
          labels: { pool: "mac-primary" },
          capabilities: [
            "os.macos",
            "ios.simulator",
            "browser.chromium",
            "capture.window",
            "node.build",
          ],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 2,
        });
        assert.strictEqual(enrolled.worker.workerId, WorkerId.make("mac-01"));
        assert.strictEqual(enrolled.probe.recommendedMode, "os_user_and_exclusive_slot");

        // 10s check-in with clock offset & uncertainty measurement.
        const checkIn = yield* agent.checkIn();
        assert.isFalse(checkIn.revoked);
        assert.isNotNull(checkIn.checkIn);
        assert.strictEqual(checkIn.clockUncertaintyMs, 10);
        assert.isNotNull(checkIn.clockOffsetMs);

        const stateAfterCheckIn = yield* agent.getState();
        assert.strictEqual(stateAfterCheckIn.checkInIntervalMs, DEFAULT_WORKER_CHECKIN_INTERVAL_MS);

        // Acquire, renew, and release an interactive lease.
        const { lease, boundary } = yield* agent.acquireLease({
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          slotId: SlotId.make("mac-01:interactive:1"),
          poolKind: "interactive",
          emitterId: EMITTER_MAC_1,
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 30_000,
        });
        assert.strictEqual(boundary.projectId, PROJECT_ALPHA);
        assert.strictEqual(lease.fenceToken, 1);

        const renewed = yield* agent.renewLease(lease.leaseId, 45_000);
        assert.isAbove(renewed.expiresAtMs, lease.expiresAtMs);

        const released = yield* agent.releaseLease(lease.leaseId);
        assert.isNotNull(released.releasedAtMs);
      }),
  );

  it.effect(
    "uploads secret-free checkpoint on worker-1 and restores it on worker-2 using FactoryCheckpointId",
    () =>
      Effect.gen(function* () {
        let clockMs = 1_700_000_050_000;
        const fakeC1 = makeFakeC1Layer({ now: () => (clockMs += 100) });

        const agent1 = yield* makeWorkerAgent({ now: () => clockMs }).pipe(
          Effect.provide(fakeC1.layer),
        );
        const agent2 = yield* makeWorkerAgent({ now: () => clockMs }).pipe(
          Effect.provide(fakeC1.layer),
        );

        yield* agent1.enroll({
          workerId: WorkerId.make("mac-01"),
          hostName: "mac-01",
          os: "macos",
          capabilities: ["os.macos", "node.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 2,
        });
        yield* agent2.enroll({
          workerId: WorkerId.make("linux-01"),
          hostName: "linux-01",
          os: "linux",
          capabilities: LINUX_WEB_ONLY_CAPABILITIES,
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 2,
        });

        const { lease: lease1 } = yield* agent1.acquireLease({
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          slotId: SlotId.make("mac-01:headless:1"),
          poolKind: "headless",
          emitterId: EMITTER_MAC_1,
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 30_000,
        });

        const diffText = "diff --git a/src/app.ts b/src/app.ts\n+export const ok = true;\n";
        const ckptId = FactoryCheckpointId.make("ckpt:cross-host-1");
        const saved = yield* agent1.uploadCheckpoint({
          leaseId: lease1.leaseId,
          checkpointId: ckptId,
          sourceCommit: "abc123def456",
          dependencyLockHash: LOCK_HASH,
          uncommittedDiffBytes: new TextEncoder().encode(diffText),
          intentRevision: FactoryIntentRevision.make(2),
          turnSummary: "Implemented web dashboard component; ready for verification.",
          openWaits: [],
        });
        assert.strictEqual(saved.checkpointId, ckptId);
        assert.strictEqual(saved.secretScanPassed, true);

        yield* agent1.releaseLease(lease1.leaseId);

        const { lease: lease2 } = yield* agent2.acquireLease({
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_2,
          slotId: SlotId.make("linux-01:headless:1"),
          poolKind: "headless",
          emitterId: EMITTER_MAC_2,
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 30_000,
        });

        const restored = yield* agent2.restoreCheckpoint({
          leaseId: lease2.leaseId,
          checkpointId: ckptId,
        });
        assert.strictEqual(restored.targetWorkerId, WorkerId.make("linux-01"));
        assert.strictEqual(restored.verifiedCommit, "abc123def456");
        assert.strictEqual(restored.verifiedDependencyLockHash, LOCK_HASH);
        assert.strictEqual(restored.appliedDiffBytes, diffText.length);
      }),
  );

  it.effect(
    "executes reachable workspace wipe on revoke and reports explicit status for sleep, screen_lock, lost_capture_permission, and simulator_contention",
    () =>
      Effect.gen(function* () {
        let clockMs = 1_700_000_100_000;
        const fakeC1 = makeFakeC1Layer({ now: () => (clockMs += 100) });
        const wipedDirs: Array<string> = [];

        const agentLayer = Layer.provide(
          makeLayer({
            now: () => clockMs,
            onWipeWorkspace: (dir) => {
              wipedDirs.push(dir);
              return true;
            },
          }),
          fakeC1.layer,
        );
        const agent = yield* WorkerAgent.pipe(Effect.provide(agentLayer));

        assert.isDefined(workerAgentLayer);

        const workerId = WorkerId.make("mac-02");
        yield* agent.enroll({
          workerId,
          hostName: "mac-runner-02",
          os: "macos",
          capabilities: [
            "os.macos",
            "ios.simulator",
            "capture.window",
            "browser.chromium",
            "node.build",
          ],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 2,
        });

        // Report all four § 7 degradation signals and verify interactive lease gating + capability updates.
        const signals: ReadonlyArray<WorkerHealthSignal> = [
          "sleep",
          "screen_lock",
          "lost_capture_permission",
          "simulator_contention",
        ];
        for (const signal of signals) {
          const report = yield* agent.reportHealthSignal(signal);
          assert.strictEqual(report.signal, signal);
          assert.isTrue(report.blocksInteractive);

          const checkInRes = yield* agent.checkIn();
          assert.strictEqual(checkInRes.healthReport.signal, signal);

          const blockedInteractive = yield* Effect.exit(
            agent.acquireLease({
              projectId: PROJECT_ALPHA,
              requestId: REQ_1,
              runId: RUN_1,
              stepId: STEP_1,
              attemptId: ATT_1,
              slotId: SlotId.make("mac-02:interactive:1"),
              poolKind: "interactive",
              emitterId: EMITTER_MAC_2,
              emitterEpoch: FactoryEmitterEpoch.make(1),
              ttlMs: 30_000,
            }),
          );
          assert.isTrue(Exit.isFailure(blockedInteractive));
        }

        // Recover to healthy, acquire a lease so workspace is tracked, then revoke worker.
        yield* agent.reportHealthSignal("healthy");
        const { boundary } = yield* agent.acquireLease({
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          slotId: SlotId.make("mac-02:interactive:1"),
          poolKind: "interactive",
          emitterId: EMITTER_MAC_2,
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 30_000,
        });

        // Operator revokes worker on coordinator.
        yield* fakeC1.workerRegistry.service.revoke(workerId, "Lost trust in host.");

        // Next check-in detects worker_revoked and immediately performs reachable workspace wipe.
        const afterRevoke = yield* agent.checkIn();
        assert.isTrue(afterRevoke.revoked);
        assert.isNotNull(afterRevoke.wipeExecuted);
        assert.isTrue(afterRevoke.wipeExecuted?.verifiedClean ?? false);
        assert.deepStrictEqual(wipedDirs, [boundary.workspaceDir]);
        assert.strictEqual(fakeC1.workerRegistry.wipesFor(workerId).length, 1);

        const finalState = yield* agent.getState();
        assert.isTrue(finalState.revoked);
        assert.isFalse(finalState.enrolled);
        assert.strictEqual(finalState.activeLeases.length, 0);
      }),
  );
});
