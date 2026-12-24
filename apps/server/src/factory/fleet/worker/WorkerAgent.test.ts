// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 fixture lock hashes in tests.
import * as NodeCrypto from "node:crypto";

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
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { makeFakeC1Layer } from "../fakes/FakeFleetPorts.ts";
import { CheckpointPort } from "../checkpoints/CheckpointPort.ts";
import { IsolationProbePort } from "../isolation/IsolationProbePort.ts";
import { LeasePort } from "../leases/LeasePort.ts";
import { WorkerRegistryPort } from "../registry/WorkerRegistryPort.ts";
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
  it.effect("releases a shared lease if preparation falls back to a dedicated host", () =>
    Effect.gen(function* () {
      const fake = makeFakeC1Layer({ now: () => 1_000 });
      const fallback = makeFakeC1Layer({ supportsOsUserPerProject: false });
      const agent = yield* makeWorkerAgent({ now: () => 1_000 }).pipe(
        Effect.provideService(IsolationProbePort, {
          ...fake.isolationProbe.service,
          prepareProjectBoundary: fallback.isolationProbe.service.prepareProjectBoundary,
        }),
        Effect.provide(fake.layer),
      );
      const workerId = WorkerId.make("lost-isolation");
      const enrolled = yield* agent.enroll({
        workerId,
        hostName: "lost-isolation.local",
        os: "linux",
        capabilities: ["os.linux"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 1,
      });
      assert.strictEqual(enrolled.worker.isolationMode, "os_user_and_exclusive_slot");
      const result = yield* agent
        .acquireLease({
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          slotId: SlotId.make("lost-isolation:headless:1"),
          poolKind: "headless",
          emitterId: EMITTER_MAC_1,
          emitterEpoch: FactoryEmitterEpoch.make(1),
          ttlMs: 30_000,
        })
        .pipe(Effect.result);
      assert.strictEqual(result._tag, "Failure");
      assert.deepStrictEqual(
        yield* fake.leaseStore.service.listLeases({ workerId, activeOnly: true }),
        [],
      );
      const state = yield* agent.getState();
      assert.deepStrictEqual(state.activeLeases, []);
      assert.lengthOf(state.trackedWorkspaces, 1);
    }),
  );

  it.effect.each([
    { supportsOsUserPerProject: false },
    { supportsExclusiveInteractiveSlot: false },
  ])("does not advertise unsupported host isolation after a failed probe %j", (features) =>
    Effect.gen(function* () {
      const fake = makeFakeC1Layer(features);
      const agent = yield* makeWorkerAgent().pipe(Effect.provide(fake.layer));
      const enrolled = yield* agent.enroll({
        hostName: "fallback.local",
        os: "linux",
        capabilities: ["os.linux"],
        interactiveSlotsTotal: 0,
        headlessSlotsTotal: 1,
        allowedProjectIds: [PROJECT_ALPHA],
        isolationMode: "os_user_and_exclusive_slot",
      });
      assert.strictEqual(enrolled.probe.recommendedMode, "one_worker_per_project");
      assert.strictEqual(enrolled.worker.isolationMode, "one_worker_per_project");
      assert.strictEqual(
        (yield* agent.checkIn()).checkIn?.worker.isolationMode,
        "one_worker_per_project",
      );
    }),
  );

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
        const persisted = yield* Deferred.make<void>();
        const deliver = yield* Deferred.make<void>();
        const firstApplied = yield* Deferred.make<void>();
        const firstResponse = yield* Deferred.make<void>();
        let delayRenewal = false;
        let cleanupConfirmed = false;

        const agent = yield* makeWorkerAgent({
          now: () => clockMs,
          measureRoundTripMs: () => 20,
        }).pipe(
          Effect.provideService(IsolationProbePort, {
            ...fakeC1.isolationProbe.service,
            teardownInteractiveSlot: (slotId) =>
              fakeC1.isolationProbe.service
                .teardownInteractiveSlot(slotId)
                .pipe(Effect.map((report) => ({ ...report, clean: cleanupConfirmed }))),
          }),
          Effect.provideService(LeasePort, {
            ...fakeC1.leaseStore.service,
            renew: (input) =>
              fakeC1.leaseStore.service.renew(input).pipe(
                Effect.tap(() =>
                  input.extendTtlMs === 90_000
                    ? Deferred.succeed(firstApplied, undefined).pipe(
                        Effect.andThen(Deferred.await(firstResponse)),
                      )
                    : Effect.void,
                ),
                Effect.tap(() =>
                  delayRenewal
                    ? Deferred.succeed(persisted, undefined).pipe(
                        Effect.andThen(Deferred.await(deliver)),
                      )
                    : Effect.void,
                ),
              ),
          }),
          Effect.provide(fakeC1.layer),
        );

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
        const dirty = yield* Effect.exit(agent.releaseLease(lease.leaseId));
        assert.isTrue(Exit.isFailure(dirty));
        assert.deepStrictEqual((yield* agent.getState()).activeLeases, [renewed]);
        const earlier = yield* Effect.forkChild(agent.renewLease(lease.leaseId, 90_000));
        yield* Deferred.await(firstApplied);
        const later = yield* Effect.forkChild(agent.renewLease(lease.leaseId, 50_000), {
          startImmediately: true,
        });
        yield* Deferred.succeed(firstResponse, undefined);
        yield* Fiber.join(earlier);
        const latest = yield* Fiber.join(later);
        assert.deepStrictEqual((yield* agent.getState()).activeLeases, [latest]);
        cleanupConfirmed = true;
        delayRenewal = true;
        const renewal = yield* Effect.forkChild(
          Effect.exit(agent.renewLease(lease.leaseId, 60_000)),
        );
        yield* Deferred.await(persisted);
        const released = yield* agent.releaseLease(lease.leaseId);
        assert.isNotNull(released.releasedAtMs);
        yield* Deferred.succeed(deliver, undefined);
        const late = yield* Fiber.join(renewal);
        assert.deepStrictEqual((yield* agent.getState()).activeLeases, []);
        assert.isTrue(Exit.isFailure(late));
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
        const restoring = yield* Deferred.make<void>();
        const finishRestore = yield* Deferred.make<void>();
        const operations: string[] = [];
        const agent2 = yield* makeWorkerAgent({
          now: () => clockMs,
          onWipeWorkspace: () => {
            operations.push("wipe");
            return true;
          },
        }).pipe(
          Effect.provideService(LeasePort, {
            ...fakeC1.leaseStore.service,
            release: (input) =>
              fakeC1.leaseStore.service
                .release(input)
                .pipe(Effect.tap(() => Effect.sync(() => operations.push("release")))),
          }),
          Effect.provideService(CheckpointPort, {
            ...fakeC1.checkpointStore.service,
            restoreToWorkspace: (input) =>
              fakeC1.checkpointStore.service.restoreToWorkspace(input).pipe(
                Effect.tap(() => Deferred.succeed(restoring, undefined)),
                Effect.tap(() => Deferred.await(finishRestore)),
                Effect.tap(() => Effect.sync(() => operations.push("restore"))),
              ),
          }),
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

        const { lease: lease2, boundary } = yield* agent2.acquireLease({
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

        const outside = yield* agent2
          .restoreCheckpoint({
            leaseId: lease2.leaseId,
            checkpointId: ckptId,
            targetWorkspacePath: boundary.workspaceDir + "-other-slot",
          })
          .pipe(Effect.flip);
        assert.strictEqual(outside.reason, "isolation_error");
        const restore = yield* Effect.forkChild(
          agent2.restoreCheckpoint({
            leaseId: lease2.leaseId,
            checkpointId: ckptId,
          }),
        );
        yield* Deferred.await(restoring);
        const release = yield* Effect.forkChild(agent2.releaseLease(lease2.leaseId), {
          startImmediately: true,
        });
        const sibling = yield* agent2.acquireLease({
          ...lease2,
          stepId: FactoryStepId.make("step:sibling"),
          slotId: SlotId.make("linux-01:interactive:1"),
          poolKind: "interactive",
          ttlMs: 30_000,
        });
        assert.notStrictEqual(sibling.boundary.workspaceDir, boundary.workspaceDir);
        yield* fakeC1.workerRegistry.service.revoke(lease2.workerId, "retired");
        const wiping = yield* Effect.forkChild(agent2.handleRevocationWipe(), {
          startImmediately: true,
        });
        yield* Deferred.succeed(finishRestore, undefined);
        const restored = yield* Fiber.join(restore);
        yield* Fiber.join(release);
        assert.isTrue((yield* Fiber.join(wiping)).verifiedClean);
        assert.deepStrictEqual(operations, ["restore", "release", "wipe", "wipe"]);
        assert.strictEqual(restored.targetWorkerId, WorkerId.make("linux-01"));
        assert.strictEqual(restored.targetWorkspacePath, boundary.workspaceDir);
        assert.strictEqual(restored.verifiedCommit, "abc123def456");
        assert.strictEqual(restored.verifiedDependencyLockHash, LOCK_HASH);
        assert.strictEqual(restored.appliedDiffBytes, diffText.length);
      }),
  );

  it.effect("admits only one identity while concurrent enrollments probe the same host", () =>
    Effect.gen(function* () {
      const fake = makeFakeC1Layer();
      const probing = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const agent = yield* makeWorkerAgent().pipe(
        Effect.provideService(IsolationProbePort, {
          ...fake.isolationProbe.service,
          probeHost: (os) =>
            Deferred.succeed(probing, undefined).pipe(
              Effect.andThen(Deferred.await(finish)),
              Effect.andThen(fake.isolationProbe.service.probeHost(os)),
            ),
        }),
        Effect.provide(fake.layer),
      );
      const enroll = (id: string) =>
        agent.enroll({
          workerId: WorkerId.make(id),
          hostName: "same-host.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
      const first = yield* Effect.forkChild(enroll("first"));
      yield* Deferred.await(probing);
      const second = yield* Effect.forkChild(Effect.exit(enroll("second")), {
        startImmediately: true,
      });
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(first);
      const result = yield* Fiber.join(second);
      assert.deepStrictEqual(
        fake.workerRegistry.snapshot().map((w) => w.workerId),
        ["first"],
      );
      assert.isTrue(Exit.isFailure(result));
      assert.strictEqual((yield* agent.getState()).worker?.workerId, "first");
    }),
  );

  const headlessWorker = {
    workerId: WorkerId.make("busy"),
    hostName: "busy.local",
    os: "linux",
    capabilities: ["os.linux"],
    interactiveSlotsTotal: 0,
    headlessSlotsTotal: 1,
  } as const;
  const headlessLease = {
    projectId: PROJECT_ALPHA,
    requestId: REQ_1,
    runId: RUN_1,
    stepId: STEP_1,
    attemptId: ATT_1,
    slotId: SlotId.make("busy:headless:1"),
    poolKind: "headless",
    emitterId: EMITTER_MAC_1,
    emitterEpoch: FactoryEmitterEpoch.make(1),
    ttlMs: 30_000,
  } as const;

  it.effect("can check in after cancellation during a committed enrollment", () =>
    Effect.gen(function* () {
      const fake = makeFakeC1Layer();
      const registered = yield* Deferred.make<void>();
      const deliver = yield* Deferred.make<void>();
      const agent = yield* makeWorkerAgent().pipe(
        Effect.provideService(WorkerRegistryPort, {
          ...fake.workerRegistry.service,
          enroll: (input) =>
            fake.workerRegistry.service.enroll(input).pipe(
              Effect.tap(() => Deferred.succeed(registered, undefined)),
              Effect.tap(() => Deferred.await(deliver)),
            ),
        }),
        Effect.provide(fake.layer),
      );
      const pending = yield* Effect.forkChild(agent.enroll(headlessWorker));
      yield* Deferred.await(registered);
      const cancel = yield* Effect.forkChild(Fiber.interrupt(pending), { startImmediately: true });
      yield* Deferred.succeed(deliver, undefined);
      yield* Fiber.join(cancel);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(pending)));
      assert.strictEqual(fake.workerRegistry.snapshot().length, 1);
      assert.isTrue((yield* agent.getState()).enrolled);
      assert.strictEqual(
        (yield* agent.checkIn()).checkIn?.worker.workerId,
        headlessWorker.workerId,
      );
    }),
  );

  it.effect.each(["sleep", "revocation", "cancellation"] as const)(
    "withholds work on %s during preparation and completes cleanup",
    (event) =>
      Effect.gen(function* () {
        const fake = makeFakeC1Layer();
        const preparing = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const wiped: string[] = [];
        const agent = yield* makeWorkerAgent({
          onWipeWorkspace: (dir) => {
            wiped.push(dir);
            return true;
          },
        }).pipe(
          Effect.provideService(IsolationProbePort, {
            ...fake.isolationProbe.service,
            prepareProjectBoundary: (...args) =>
              Deferred.succeed(preparing, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.andThen(fake.isolationProbe.service.prepareProjectBoundary(...args)),
              ),
          }),
          Effect.provide(fake.layer),
        );
        const { workerId } = headlessWorker;
        yield* agent.enroll(headlessWorker);
        const acquire = agent.acquireLease(headlessLease);
        const acquiring = yield* Effect.forkChild(Effect.result(acquire));
        yield* Deferred.await(preparing);
        if (event === "cancellation") {
          const cancel = yield* Effect.forkChild(Fiber.interrupt(acquiring), {
            startImmediately: true,
          });
          yield* Deferred.succeed(finish, undefined);
          yield* Fiber.join(cancel);
          assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(acquiring)));
          assert.deepStrictEqual((yield* agent.getState()).activeLeases, []);
          assert.deepStrictEqual(
            yield* fake.leaseStore.service.listLeases({ workerId, activeOnly: true }),
            [],
          );
          assert.strictEqual((yield* agent.getState()).trackedWorkspaces.length, 1);
          yield* agent.releaseLease((yield* acquire).lease.leaseId);
          return;
        }
        if (event === "sleep") {
          yield* agent.reportHealthSignal("sleep");
          yield* Deferred.succeed(finish, undefined);
          const result = yield* Fiber.join(acquiring);
          if (result._tag !== "Failure") return assert.fail("Host accepted work while asleep");
          assert.strictEqual(result.failure.reason, "host_degraded");
          assert.deepStrictEqual((yield* agent.getState()).activeLeases, []);
          assert.deepStrictEqual(
            yield* fake.leaseStore.service.listLeases({ workerId, activeOnly: true }),
            [],
          );
          yield* agent.reportHealthSignal("healthy");
          yield* agent.releaseLease((yield* acquire).lease.leaseId);
          return;
        }
        yield* fake.workerRegistry.service.revoke(workerId, "retired");
        const wiping = yield* Effect.forkChild(agent.handleRevocationWipe(), {
          startImmediately: true,
        });
        yield* Deferred.succeed(finish, undefined);
        assert.strictEqual((yield* Fiber.join(acquiring))._tag, "Failure");
        assert.isTrue((yield* Fiber.join(wiping)).verifiedClean);
        assert.deepStrictEqual((yield* agent.getState()).trackedWorkspaces, []);
        assert.strictEqual(wiped.length, 1);
      }),
  );

  it.effect.each(["renew", "release"] as const)(
    "keeps lease state in sync when canceled after the store commits %s",
    (operation) =>
      Effect.gen(function* () {
        const fake = makeFakeC1Layer();
        const store = fake.leaseStore.service;
        const committed = yield* Deferred.make<void>();
        const deliver = yield* Deferred.make<void>();
        const delay = Deferred.succeed(committed, undefined).pipe(
          Effect.andThen(Deferred.await(deliver)),
        );
        const agent = yield* makeWorkerAgent().pipe(
          Effect.provideService(LeasePort, {
            ...store,
            renew: (input) => store.renew(input).pipe(Effect.tap(() => delay)),
            release: (input) => store.release(input).pipe(Effect.tap(() => delay)),
          }),
          Effect.provide(fake.layer),
        );
        const { workerId } = headlessWorker;
        yield* agent.enroll(headlessWorker);
        const { lease } = yield* agent.acquireLease(headlessLease);
        const pending = yield* Effect.forkChild(
          operation === "renew"
            ? agent.renewLease(lease.leaseId, 5_000)
            : agent.releaseLease(lease.leaseId),
        );
        yield* Deferred.await(committed);
        const cancel = yield* Effect.forkChild(Fiber.interrupt(pending), {
          startImmediately: true,
        });
        yield* Deferred.succeed(deliver, undefined);
        yield* Fiber.join(cancel);
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(pending)));
        assert.deepStrictEqual(
          (yield* agent.getState()).activeLeases,
          yield* store.listLeases({ workerId, activeOnly: true }),
        );
      }),
  );

  it.effect.each([0, 1])(
    "keeps the newer drain when a heartbeat arrives late with %i ms separation",
    (separation) =>
      Effect.gen(function* () {
        const fake = makeFakeC1Layer();
        const received = yield* Deferred.make<void>();
        const deliver = yield* Deferred.make<void>();
        let first = true;
        const agent = yield* makeWorkerAgent().pipe(
          Effect.provideService(WorkerRegistryPort, {
            ...fake.workerRegistry.service,
            checkIn: (input) =>
              Effect.gen(function* () {
                const delayed = first;
                first = false;
                const result = yield* fake.workerRegistry.service.checkIn({
                  ...input,
                  checkedInAtMs: 1000 + (delayed ? 0 : separation),
                });
                if (delayed) {
                  yield* Deferred.succeed(received, undefined);
                  yield* Deferred.await(deliver);
                }
                return result;
              }),
          }),
          Effect.provide(fake.layer),
        );
        const workerId = WorkerId.make("drain-while-pending");
        yield* agent.enroll({
          workerId,
          hostName: "drain.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        });
        const pending = yield* Effect.forkChild(Effect.exit(agent.checkIn()));
        yield* Deferred.await(received);
        yield* fake.workerRegistry.service.drain(workerId);
        yield* agent.checkIn();
        const newer = yield* agent.getState();
        assert.strictEqual(newer.worker?.status, "draining");
        yield* Deferred.succeed(deliver, undefined);
        const late = yield* Fiber.join(pending);
        assert.deepStrictEqual((yield* agent.getState()).worker, newer.worker);
        assert.isTrue(Exit.isFailure(late));
      }),
  );

  it.effect.each(["success", "revoked"] as const)(
    "ignores an old identity's delayed %s check-in after re-enrollment",
    (response) =>
      Effect.gen(function* () {
        const fake = makeFakeC1Layer();
        const received = yield* Deferred.make<void>();
        const deliver = yield* Deferred.make<void>();
        const agent = yield* makeWorkerAgent().pipe(
          Effect.provideService(WorkerRegistryPort, {
            ...fake.workerRegistry.service,
            checkIn: (input) =>
              fake.workerRegistry.service
                .checkIn(input)
                .pipe(
                  Effect.ensuring(
                    Deferred.succeed(received, undefined).pipe(
                      Effect.andThen(Deferred.await(deliver)),
                    ),
                  ),
                ),
          }),
          Effect.provide(fake.layer),
        );
        const config = {
          workerId: WorkerId.make("old-identity"),
          hostName: "reused.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
        } as const;
        yield* agent.enroll(config);
        const revoke = fake.workerRegistry.service.revoke(config.workerId, "retired");
        if (response === "revoked") yield* revoke;
        const pending = yield* Effect.forkChild(Effect.exit(agent.checkIn()));
        yield* Deferred.await(received);
        if (response === "success") yield* revoke;
        yield* agent.handleRevocationWipe();
        const replacement = yield* agent.enroll({
          ...config,
          workerId: WorkerId.make("new-identity"),
        });
        yield* Deferred.succeed(deliver, undefined);
        const late = yield* Fiber.join(pending);
        const current = yield* agent.getState();
        assert.deepStrictEqual(current.worker, replacement.worker);
        assert.isTrue(current.enrolled);
        assert.isNull(current.lastWipe);
        assert.isTrue(Exit.isFailure(late));
      }),
  );

  it.effect("preserves active work if a revocation wipe arrives before retirement", () =>
    Effect.gen(function* () {
      const fake = makeFakeC1Layer();
      const wiped: string[] = [];
      const agent = yield* makeWorkerAgent({
        onWipeWorkspace: (dir) => {
          wiped.push(dir);
          return true;
        },
      }).pipe(Effect.provide(fake.layer));
      yield* agent.enroll(headlessWorker);
      const { lease, boundary } = yield* agent.acquireLease(headlessLease);
      for (const status of ["active", "draining"]) {
        if (status === "draining")
          yield* fake.workerRegistry.service.drain(headlessWorker.workerId);
        const early = yield* Effect.exit(agent.handleRevocationWipe());
        assert.deepStrictEqual(wiped, []);
        assert.isTrue(Exit.isFailure(early));
        assert.deepStrictEqual((yield* agent.getState()).activeLeases, [lease]);
      }
      yield* fake.workerRegistry.service.revoke(headlessWorker.workerId, "retired");
      assert.isTrue((yield* agent.handleRevocationWipe()).verifiedClean);
      assert.deepStrictEqual(wiped, [boundary.workspaceDir]);
    }),
  );

  it.effect("does not apply an old wipe retry queued behind a replacement enrollment", () =>
    Effect.gen(function* () {
      const fake = makeFakeC1Layer();
      const registering = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const replacement = WorkerId.make("replacement");
      const agent = yield* makeWorkerAgent().pipe(
        Effect.provideService(WorkerRegistryPort, {
          ...fake.workerRegistry.service,
          enroll: (input) =>
            fake.workerRegistry.service
              .enroll(input)
              .pipe(
                Effect.tap(() =>
                  input.workerId === replacement
                    ? Deferred.succeed(registering, undefined).pipe(
                        Effect.andThen(Deferred.await(finish)),
                      )
                    : Effect.void,
                ),
              ),
        }),
        Effect.provide(fake.layer),
      );
      yield* agent.enroll(headlessWorker);
      yield* fake.workerRegistry.service.revoke(headlessWorker.workerId, "retired");
      yield* agent.handleRevocationWipe();
      const enrolling = yield* Effect.forkChild(
        agent.enroll({ ...headlessWorker, workerId: replacement }),
      );
      yield* Deferred.await(registering);
      const retry = yield* Effect.forkChild(Effect.exit(agent.handleRevocationWipe()), {
        startImmediately: true,
      });
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(enrolling);
      const result = yield* Fiber.join(retry);
      const current = yield* agent.getState();
      assert.isTrue(current.enrolled);
      assert.strictEqual(current.worker?.workerId, replacement);
      assert.isNull(current.lastWipe);
      assert.isTrue(Exit.isFailure(result));
    }),
  );

  it.effect("finishes revocation cleanup if the heartbeat is canceled during teardown", () =>
    Effect.gen(function* () {
      const fake = makeFakeC1Layer();
      const cleaning = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const wiped: string[] = [];
      const agent = yield* makeWorkerAgent({
        onWipeWorkspace: (dir) => {
          wiped.push(dir);
          return true;
        },
      }).pipe(
        Effect.provideService(IsolationProbePort, {
          ...fake.isolationProbe.service,
          teardownInteractiveSlot: (slotId) =>
            Deferred.succeed(cleaning, undefined).pipe(
              Effect.andThen(Deferred.await(finish)),
              Effect.andThen(fake.isolationProbe.service.teardownInteractiveSlot(slotId)),
            ),
        }),
        Effect.provide(fake.layer),
      );
      yield* agent.enroll({ ...headlessWorker, interactiveSlotsTotal: 1 });
      const { boundary } = yield* agent.acquireLease({
        ...headlessLease,
        poolKind: "interactive",
        slotId: SlotId.make("busy:interactive:1"),
      });
      yield* fake.workerRegistry.service.revoke(headlessWorker.workerId, "retired");
      const heartbeat = yield* Effect.forkChild(agent.checkIn());
      yield* Deferred.await(cleaning);
      const cancel = yield* Effect.forkChild(Fiber.interrupt(heartbeat), {
        startImmediately: true,
      });
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(cancel);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(heartbeat)));
      const state = yield* agent.getState();
      assert.isTrue(state.revoked);
      assert.isTrue(state.lastWipe?.verifiedClean);
      assert.deepStrictEqual(state.activeLeases, []);
      assert.deepStrictEqual(wiped, [boundary.workspaceDir]);
    }),
  );

  it.effect("retries unfinished slot teardown before deleting the workspace on revocation", () =>
    Effect.gen(function* () {
      const fake = makeFakeC1Layer();
      let teardownAttempts = 0;
      let wipeAttempts = 0;
      const agent = yield* makeWorkerAgent({ onWipeWorkspace: () => ++wipeAttempts > 1 }).pipe(
        Effect.provideService(IsolationProbePort, {
          ...fake.isolationProbe.service,
          teardownInteractiveSlot: (slotId) =>
            fake.isolationProbe.service
              .teardownInteractiveSlot(slotId)
              .pipe(Effect.map((report) => ({ ...report, clean: ++teardownAttempts > 1 }))),
        }),
        Effect.provide(fake.layer),
      );
      const workerId = WorkerId.make("retry-wipe");
      const enrollment = {
        workerId,
        hostName: "retry-wipe.local",
        os: "linux",
        capabilities: ["os.linux", "browser.chromium"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 0,
      } as const;
      yield* agent.enroll(enrollment);
      const replacement = { ...enrollment, workerId: WorkerId.make("replacement") };
      const { boundary } = yield* agent.acquireLease({
        projectId: PROJECT_ALPHA,
        requestId: REQ_1,
        runId: RUN_1,
        stepId: STEP_1,
        attemptId: ATT_1,
        slotId: SlotId.make("retry-wipe:interactive:1"),
        poolKind: "interactive",
        emitterId: EMITTER_MAC_1,
        emitterEpoch: FactoryEmitterEpoch.make(1),
        ttlMs: 30_000,
      });
      assert.strictEqual(
        (yield* agent.enroll(replacement).pipe(Effect.flip)).reason,
        "isolation_error",
      );
      yield* fake.workerRegistry.service.revoke(workerId, "retired");
      assert.isFalse((yield* agent.handleRevocationWipe()).verifiedClean);
      assert.isFalse((yield* agent.handleRevocationWipe()).verifiedClean);
      assert.strictEqual(teardownAttempts, 2);
      assert.strictEqual(wipeAttempts, 1);
      const pending = yield* agent.getState();
      assert.deepStrictEqual(pending.trackedWorkspaces, [boundary.workspaceDir]);
      assert.deepStrictEqual(pending.activeLeases, []);
      assert.isTrue(pending.revoked);
      assert.strictEqual(
        (yield* agent.enroll(replacement).pipe(Effect.flip)).reason,
        "isolation_error",
      );
      assert.isTrue((yield* agent.handleRevocationWipe()).verifiedClean);
      assert.deepStrictEqual((yield* agent.getState()).trackedWorkspaces, []);
      assert.strictEqual(teardownAttempts, 2);
      assert.strictEqual(wipeAttempts, 2);
      yield* agent.enroll(replacement);
      const enrolled = yield* agent.getState();
      assert.strictEqual(enrolled.worker?.workerId, replacement.workerId);
      assert.isNull(enrolled.lastWipe);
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
