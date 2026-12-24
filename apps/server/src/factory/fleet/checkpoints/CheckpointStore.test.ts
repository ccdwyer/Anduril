// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes SHA-256 fixture digests in unit tests.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryWaitId,
} from "@t3tools/contracts/factory";
import { FactoryCheckpointId } from "@t3tools/contracts/factoryCheckpoints";
import { SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../../config.ts";
import { makeFakeLeaseStore, makeFakeWorkerRegistry } from "../fakes/FakeFleetPorts.ts";
import { CheckpointPort } from "./CheckpointPort.ts";
import { LeasePort } from "../leases/LeasePort.ts";
import { WorkerRegistryPort } from "../registry/WorkerRegistryPort.ts";
import { runCheckpointMigrations } from "./CheckpointMigrations.ts";
import * as CheckpointRestorer from "./CheckpointRestorer.ts";
import * as CheckpointSecretScanner from "./CheckpointSecretScanner.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import { runFleetMigrations } from "../registry/FleetMigrations.ts";
import * as LeaseStore from "../leases/LeaseStore.ts";
import * as WorkerRegistry from "../registry/WorkerRegistry.ts";

const sha256 = (text: string) =>
  NodeCrypto.createHash("sha256").update(new TextEncoder().encode(text)).digest("hex");

const PROJECT_ALPHA = ProjectId.make("proj:alpha");
const REQ_1 = FactoryRequestId.make("req:ckpt-1");
const RUN_1 = FactoryRunId.make("run:1");
const RUN_2 = FactoryRunId.make("run:2");
const STEP_1 = FactoryStepId.make("step:1");
const ATT_1 = FactoryAttemptId.make("att:1");
const EMITTER_A = FactoryEmitterId.make("runner:worker-a");
const EPOCH_1 = FactoryEmitterEpoch.make(1);
const REV_1 = FactoryIntentRevision.make(1);

const makeStoreTestLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const fakeWorkers = makeFakeWorkerRegistry();
  const fakeLeases = makeFakeLeaseStore({ workerRegistry: fakeWorkers });
  const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-c1-ckpt-store-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  const deps = Layer.mergeAll(
    sqlite,
    configLayer,
    Layer.succeed(WorkerRegistryPort, fakeWorkers.service),
    Layer.succeed(LeasePort, fakeLeases.service),
  );
  return CheckpointStore.liveLayer.pipe(Layer.provideMerge(deps));
};

describe("CheckpointStore", () => {
  it.effect("stores the same diff and waits it scanned even if the caller reuses its inputs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const checkpointsDir = yield* fs.makeTempDirectoryScoped({ prefix: "checkpoint-buffer-" });
        const diff = new TextEncoder().encode("draft one");
        const wait = {
          waitId: FactoryWaitId.make("wait:local"),
          waitClass: "scheduler_slot" as const,
          unblocker: TrimmedNonEmptyString.make("Waiting for Mac"),
          openedAtMs: 0,
          deadlineMs: null,
        };
        const openWaits = [wait];
        const scanner = Layer.succeed(CheckpointSecretScanner.CheckpointSecretScanner, {
          scan: CheckpointSecretScanner.scanCheckpointPayload,
          assertSecretFree: (input) =>
            CheckpointSecretScanner.assertCheckpointSecretFree(input).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  diff.fill(0);
                  wait.unblocker = TrimmedNonEmptyString.make("Waiting for Linux");
                  openWaits.push(wait);
                }),
              ),
            ),
        });
        const layer = CheckpointStore.layerWith({ checkpointsDir }).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              NodeSqliteClient.layer({ filename: ":memory:" }),
              CheckpointRestorer.layer.pipe(Layer.provideMerge(scanner)),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* runCheckpointMigrations();
          const store = yield* CheckpointPort;
          const saved = yield* store.save({
            projectId: PROJECT_ALPHA,
            requestId: REQ_1,
            runId: RUN_1,
            stepId: STEP_1,
            attemptId: ATT_1,
            sourceWorkerId: WorkerId.make("writer"),
            leaseFence: FactoryLeaseFence.make(1),
            sourceCommit: "0123456789abcdef0123456789abcdef01234567",
            dependencyLockHash: sha256("lock"),
            intentRevision: REV_1,
            turnSummary: "Draft",
            openWaits,
            uncommittedDiffBytes: diff,
          });
          assert.strictEqual(saved.uncommittedDiffSha256, sha256("draft one"));
          assert.deepStrictEqual(
            saved.openWaits.map((item) => item.unblocker),
            ["Waiting for Mac"],
          );
          const bundle = yield* store.readDiffBundle(saved.checkpointId);
          assert.strictEqual(new TextDecoder().decode(bundle.diffBytes), "draft one");
        }).pipe(Effect.provide(layer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "stores content-addressed diffs under <stateDir>/factory/checkpoints/<sha256>.patch and refuses secrets before persisting",
    () =>
      Effect.gen(function* () {
        yield* runCheckpointMigrations();
        const registry = yield* WorkerRegistryPort;
        const leases = yield* LeasePort;
        const checkpoints = yield* CheckpointPort;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const w1 = yield* registry.enroll({
          workerId: WorkerId.make("worker-a"),
          hostName: TrimmedNonEmptyString.make("worker-a.local"),
          os: "macos",
          capabilities: ["os.macos", "node.build"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        });

        const lease = yield* leases.acquire({
          workerId: w1.worker.workerId,
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          slotId: SlotId.make("worker-a:headless:1"),
          poolKind: "headless",
          emitterId: EMITTER_A,
          emitterEpoch: EPOCH_1,
          ttlMs: 60_000,
        });

        const lockHash = sha256("pnpm-lock.yaml:v1");
        const checkpointsDir = path.join(config.stateDir, "factory", "checkpoints");

        // 1. Secret-bearing diff is rejected BEFORE creating any file on disk or row in SQLite.
        const secretBytes = new TextEncoder().encode(
          "+const token = 'sk_live_9876543210abcdefABCDEF1234';\n",
        );
        const secretSha = NodeCrypto.createHash("sha256").update(secretBytes).digest("hex");
        const secretErr = yield* Effect.flip(
          checkpoints.save({
            checkpointId: FactoryCheckpointId.make("ckpt:secret-reject"),
            projectId: PROJECT_ALPHA,
            requestId: REQ_1,
            runId: RUN_1,
            stepId: STEP_1,
            attemptId: ATT_1,
            sourceWorkerId: w1.worker.workerId,
            leaseFence: lease.fenceToken,
            sourceCommit: "044f59fdb96833eac8fc96041bf280eaefc4b2a5",
            dependencyLockHash: lockHash,
            uncommittedDiffBytes: secretBytes,
            intentRevision: REV_1,
            turnSummary: "Attempted secret leak",
            openWaits: [],
          }),
        );
        assert.strictEqual(secretErr.reason, "checkpoint_secret_detected");
        assert.isFalse(yield* fs.exists(path.join(checkpointsDir, `${secretSha}.patch`)));
        assert.isTrue(
          Option.isNone(yield* checkpoints.get(FactoryCheckpointId.make("ckpt:secret-reject"))),
        );

        // 2. Clean checkpoint persists exact manifest + content-addressed `.patch` file.
        const cleanDiff = new TextEncoder().encode(
          "diff --git a/src/hello.ts b/src/hello.ts\n--- a/src/hello.ts\n+++ b/src/hello.ts\n@@ -1 +1 @@\n-export const v = 1;\n+export const v = 2;\n",
        );
        const expectedDiffSha = NodeCrypto.createHash("sha256").update(cleanDiff).digest("hex");

        const saved1 = yield* checkpoints.save({
          checkpointId: FactoryCheckpointId.make("ckpt:clean-1"),
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
          runId: RUN_1,
          stepId: STEP_1,
          attemptId: ATT_1,
          sourceWorkerId: w1.worker.workerId,
          leaseFence: lease.fenceToken,
          sourceCommit: "044f59fdb96833eac8fc96041bf280eaefc4b2a5",
          dependencyLockHash: lockHash,
          uncommittedDiffBytes: cleanDiff,
          intentRevision: REV_1,
          turnSummary: "Updated hello constant to 2",
          openWaits: [
            {
              waitId: FactoryWaitId.make("wait:sim-1"),
              waitClass: "scheduler_slot",
              unblocker: TrimmedNonEmptyString.make(
                "Waiting for an iOS simulator. Both Mac slots are occupied.",
              ),
              openedAtMs: 1_700_000_001_000,
              deadlineMs: null,
            },
          ],
          createdAtMs: 1_700_000_002_000,
        });

        assert.strictEqual(saved1.secretScanPassed, true);
        assert.strictEqual(saved1.uncommittedDiffSha256, expectedDiffSha);
        assert.strictEqual(saved1.uncommittedDiffBytes, cleanDiff.byteLength);
        assert.strictEqual(saved1.dependencyLockHash, lockHash);
        assert.strictEqual(saved1.openWaits.length, 1);
        const rejectedDiff = new TextEncoder().encode("different checkpoint for the same ID");
        const rejectedSha = NodeCrypto.createHash("sha256").update(rejectedDiff).digest("hex");
        const duplicate = yield* checkpoints
          .save({
            ...saved1,
            leaseFence: lease.fenceToken,
            uncommittedDiffBytes: rejectedDiff,
          })
          .pipe(Effect.flip);
        assert.strictEqual(duplicate.reason, "store");
        assert.isFalse(yield* fs.exists(path.join(checkpointsDir, `${rejectedSha}.patch`)));
        assert.isFalse(
          (yield* fs.readDirectory(checkpointsDir)).some((name) => name.startsWith(".tmp-")),
        );

        const patchPath = path.join(checkpointsDir, `${expectedDiffSha}.patch`);
        assert.isTrue(yield* fs.exists(patchPath));

        // 3. Save second checkpoint under RUN_2 with a matching RUN_2 lease to test listByRequest filtering.
        const step2 = FactoryStepId.make("step:ckpt-2");
        const lease2 = yield* leases.acquire({
          workerId: w1.worker.workerId,
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
          runId: RUN_2,
          stepId: step2,
          attemptId: ATT_1,
          slotId: SlotId.make("mac-ckpt-01:headless:1"),
          poolKind: "headless",
          emitterId: EMITTER_A,
          emitterEpoch: EPOCH_1,
          ttlMs: 60_000,
        });
        yield* checkpoints.save({
          checkpointId: FactoryCheckpointId.make("ckpt:clean-2"),
          projectId: PROJECT_ALPHA,
          requestId: REQ_1,
          runId: RUN_2,
          stepId: step2,
          attemptId: ATT_1,
          sourceWorkerId: w1.worker.workerId,
          leaseFence: lease2.fenceToken,
          sourceCommit: "044f59fdb96833eac8fc96041bf280eaefc4b2a5",
          dependencyLockHash: lockHash,
          uncommittedDiffBytes: new Uint8Array(),
          intentRevision: REV_1,
          turnSummary: "Clean workspace checkpoint",
          openWaits: [],
          createdAtMs: 1_700_000_003_000,
        });

        const allForReq = yield* checkpoints.listByRequest(REQ_1);
        assert.strictEqual(allForReq.length, 2);
        const run2Only = yield* checkpoints.listByRequest(REQ_1, { runId: RUN_2 });
        assert.strictEqual(run2Only.length, 1);
        assert.strictEqual(run2Only[0]?.checkpointId, FactoryCheckpointId.make("ckpt:clean-2"));

        // 4. readDiffBundle verifies SHA-256 and detects tampering on disk.
        const bundle = yield* checkpoints.readDiffBundle(saved1.checkpointId);
        assert.deepStrictEqual(bundle.diffBytes, cleanDiff);

        yield* fs.writeFileString(patchPath, "tampered patch bytes");
        const tamperErr = yield* Effect.flip(checkpoints.readDiffBundle(saved1.checkpointId));
        assert.strictEqual(tamperErr.reason, "sha256_mismatch");

        // 5. Stale fence and revoked worker are rejected on save.
        const staleErr = yield* Effect.flip(
          checkpoints.save({
            projectId: PROJECT_ALPHA,
            requestId: REQ_1,
            runId: RUN_1,
            stepId: STEP_1,
            attemptId: ATT_1,
            sourceWorkerId: w1.worker.workerId,
            leaseFence: FactoryLeaseFence.make(99),
            sourceCommit: "044f59fdb96833eac8fc96041bf280eaefc4b2a5",
            dependencyLockHash: lockHash,
            uncommittedDiffBytes: new Uint8Array(),
            intentRevision: REV_1,
            turnSummary: "Stale fence attempt",
            openWaits: [],
          }),
        );
        assert.strictEqual(staleErr.reason, "stale_fence");

        yield* registry.revoke(w1.worker.workerId, "decommissioned");
        const revokedErr = yield* Effect.flip(
          checkpoints.save({
            projectId: PROJECT_ALPHA,
            requestId: REQ_1,
            runId: RUN_1,
            stepId: STEP_1,
            attemptId: ATT_1,
            sourceWorkerId: w1.worker.workerId,
            leaseFence: lease.fenceToken,
            sourceCommit: "044f59fdb96833eac8fc96041bf280eaefc4b2a5",
            dependencyLockHash: lockHash,
            uncommittedDiffBytes: new Uint8Array(),
            intentRevision: REV_1,
            turnSummary: "Revoked worker attempt",
            openWaits: [],
          }),
        );
        assert.strictEqual(revokedErr.reason, "worker_revoked");
      }).pipe(Effect.provide(makeStoreTestLayer())),
  );

  it.effect(
    "supports explicit CheckpointStore.layer and CheckpointStore.layerWith composition",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const customDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-c1-ckpt-custom-" });
          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const scannerAndRestorer = CheckpointRestorer.layer.pipe(
            Layer.provideMerge(CheckpointSecretScanner.layer),
            Layer.provideMerge(NodeServices.layer),
          );

          const customLayer = CheckpointStore.layerWith({ checkpointsDir: customDir }).pipe(
            Layer.provideMerge(Layer.mergeAll(sqlite, scannerAndRestorer)),
          );
          yield* Effect.gen(function* () {
            yield* runCheckpointMigrations();
            const store = yield* CheckpointPort;
            assert.isTrue(Option.isNone(yield* store.get(FactoryCheckpointId.make("ckpt:none"))));
          }).pipe(Effect.provide(customLayer));

          const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
            prefix: "t3-c1-ckpt-cfg-",
          }).pipe(Layer.provideMerge(NodeServices.layer));
          const defaultLayer = CheckpointStore.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(sqlite, serverConfigLayer, scannerAndRestorer)),
          );
          yield* Effect.gen(function* () {
            yield* runCheckpointMigrations();
            const store = yield* CheckpointPort;
            assert.isTrue(Option.isNone(yield* store.get(FactoryCheckpointId.make("ckpt:none"))));
          }).pipe(Effect.provide(defaultLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "N-3: scopes checkpoint save and restore active-lease verification by (requestId, stepId) across concurrent requests sharing the same stepId",
    () =>
      Effect.gen(function* () {
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const configLayer = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-c1-ckpt-n3-",
        }).pipe(Layer.provideMerge(NodeServices.layer));
        const workersLayer = WorkerRegistry.layer.pipe(Layer.provideMerge(sqlite));
        const leasesLayer = LeaseStore.layer.pipe(Layer.provideMerge(workersLayer));
        const delayedRestorer = Layer.succeed(CheckpointRestorer.CheckpointRestorer, {
          captureWorkspaceState: () => Effect.die("Unexpected workspace capture"),
          computeDependencyLockHash: () => Effect.die("Unexpected lock hash"),
          restoreWorkspace: ({ manifest, diffBytes }) =>
            TestClock.adjust(60_000).pipe(
              Effect.as({
                verifiedCommit: manifest.sourceCommit,
                verifiedDependencyLockHash: manifest.dependencyLockHash,
                appliedDiffBytes: diffBytes.length,
              }),
            ),
        });
        const fullLayer = CheckpointStore.layer.pipe(
          Layer.provide(Layer.merge(delayedRestorer, CheckpointSecretScanner.layer)),
          Layer.provideMerge(Layer.mergeAll(sqlite, configLayer, workersLayer, leasesLayer)),
        );

        yield* Effect.gen(function* () {
          yield* runFleetMigrations();
          yield* runCheckpointMigrations();

          const registry = yield* WorkerRegistryPort;
          const leases = yield* LeasePort;
          const checkpoints = yield* CheckpointPort;

          const workerA = yield* registry.enroll({
            workerId: WorkerId.make("worker-n3-a"),
            hostName: TrimmedNonEmptyString.make("worker-n3-a.local"),
            os: "macos",
            capabilities: ["os.macos", "node.build"],
            interactiveSlotsTotal: 1,
            headlessSlotsTotal: 2,
          });
          const workerB = yield* registry.enroll({
            workerId: WorkerId.make("worker-n3-b"),
            hostName: TrimmedNonEmptyString.make("worker-n3-b.local"),
            os: "macos",
            capabilities: ["os.macos", "node.build"],
            interactiveSlotsTotal: 1,
            headlessSlotsTotal: 2,
          });

          const reqA = FactoryRequestId.make("req:n3-alpha");
          const reqB = FactoryRequestId.make("req:n3-beta");
          const sharedStep = FactoryStepId.make("step:shared-build");
          const attA = FactoryAttemptId.make("att:n3-a");
          const attB = FactoryAttemptId.make("att:n3-b");

          const leaseA = yield* leases.acquire({
            workerId: workerA.worker.workerId,
            projectId: PROJECT_ALPHA,
            requestId: reqA,
            runId: RUN_1,
            stepId: sharedStep,
            attemptId: attA,
            slotId: SlotId.make("worker-n3-a:headless:1"),
            poolKind: "headless",
            emitterId: FactoryEmitterId.make("runner:worker-n3-a"),
            emitterEpoch: EPOCH_1,
            ttlMs: 60_000,
          });
          const leaseB = yield* leases.acquire({
            workerId: workerB.worker.workerId,
            projectId: PROJECT_ALPHA,
            requestId: reqB,
            runId: RUN_2,
            stepId: sharedStep,
            attemptId: attB,
            slotId: SlotId.make("worker-n3-b:headless:1"),
            poolKind: "headless",
            emitterId: FactoryEmitterId.make("runner:worker-n3-b"),
            emitterEpoch: EPOCH_1,
            ttlMs: 60_000,
          });

          const lockHash = sha256("pnpm-lock.yaml:n3");
          const cleanDiff = new TextEncoder().encode(
            "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;\n",
          );

          // Both concurrent requests sharing `sharedStep` MUST save checkpoints cleanly with their own leases.
          const savedA = yield* checkpoints.save({
            checkpointId: FactoryCheckpointId.make("ckpt:n3-a"),
            projectId: PROJECT_ALPHA,
            requestId: reqA,
            runId: RUN_1,
            stepId: sharedStep,
            attemptId: attA,
            sourceWorkerId: workerA.worker.workerId,
            leaseFence: leaseA.fenceToken,
            sourceCommit: "0123456789abcdef0123456789abcdef01234567",
            dependencyLockHash: lockHash,
            intentRevision: REV_1,
            turnSummary: "Saved request A checkpoint",
            openWaits: [],
            uncommittedDiffBytes: cleanDiff,
          });
          const savedB = yield* checkpoints.save({
            checkpointId: FactoryCheckpointId.make("ckpt:n3-b"),
            projectId: PROJECT_ALPHA,
            requestId: reqB,
            runId: RUN_2,
            stepId: sharedStep,
            attemptId: attB,
            sourceWorkerId: workerB.worker.workerId,
            leaseFence: leaseB.fenceToken,
            sourceCommit: "0123456789abcdef0123456789abcdef01234567",
            dependencyLockHash: lockHash,
            intentRevision: REV_1,
            turnSummary: "Saved request B checkpoint",
            openWaits: [],
            uncommittedDiffBytes: cleanDiff,
          });

          assert.strictEqual(savedA.requestId, reqA);
          assert.strictEqual(savedB.requestId, reqB);

          // Cross-request restore: workerB (holding lease for reqB) MUST NOT be allowed to restore reqA's checkpoint!
          const crossRestoreErr = yield* Effect.flip(
            checkpoints.restoreToWorkspace({
              checkpointId: savedA.checkpointId,
              targetWorkerId: workerB.worker.workerId,
              targetWorkspacePath: "/tmp/nonexistent-n3-cross-restore",
              leaseFence: leaseB.fenceToken,
            }),
          );
          assert.strictEqual(crossRestoreErr.reason, "stale_fence");
          const expired = yield* checkpoints
            .restoreToWorkspace({
              checkpointId: savedA.checkpointId,
              targetWorkerId: workerA.worker.workerId,
              targetWorkspacePath: "/tmp/unused-simulated-workspace",
              leaseFence: leaseA.fenceToken,
            })
            .pipe(Effect.flip);
          assert.strictEqual(expired.reason, "stale_fence");
          const sql = yield* SqlClient.SqlClient;
          assert.deepStrictEqual(
            yield* sql`SELECT checkpoint_id FROM factory_checkpoint_restores`,
            [],
          );
        }).pipe(Effect.provide(fullLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
