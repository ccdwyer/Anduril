import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  FactoryAttemptId,
  FactoryCheckpointId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  SlotId,
  TrimmedNonEmptyString,
  WorkerId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { makeFakeLeaseStore, makeFakeWorkerRegistry } from "../../c1/fakes/FakeC1Ports.ts";
import { CheckpointPort } from "../../c1/ports/CheckpointPort.ts";
import { LeasePort } from "../../c1/ports/LeasePort.ts";
import { WorkerRegistryPort } from "../../c1/ports/WorkerRegistryPort.ts";
import { runCheckpointMigrations } from "./CheckpointMigrations.ts";
import * as CheckpointRestorer from "./CheckpointRestorer.ts";
import * as CheckpointStore from "./CheckpointStore.ts";

const PROJECT_ALPHA = ProjectId.make("proj:alpha");
const REQ_1 = FactoryRequestId.make("req:xhost-1");
const RUN_1 = FactoryRunId.make("run:1");
const STEP_1 = FactoryStepId.make("step:1");
const ATT_1 = FactoryAttemptId.make("att:1");
const EMITTER_A = FactoryEmitterId.make("runner:worker-a");
const EPOCH_1 = FactoryEmitterEpoch.make(1);
const REV_1 = FactoryIntentRevision.make(1);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make("git", [...args], { cwd }));
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: 3 },
        );
        return { stdout, stderr, exitCode };
      }),
    );
    if (result.exitCode !== 0) {
      return yield* Effect.die(
        `git ${args.join(" ")} failed (${result.exitCode}): ${result.stderr}`,
      );
    }
    return result.stdout.trim();
  });

describe("CheckpointRestorer (cross-host git repo restore)", () => {
  it.effect(
    "restores checkpoint from worker-a onto worker-b with identical commit, verified dependencyLockHash, applied diff, and zero credentials",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-c1-xhost-" });
          const workerARepo = path.join(tmpRoot, "worker-a-repo");
          const workerBRepo = path.join(tmpRoot, "worker-b-repo");
          const checkpointsDir = path.join(tmpRoot, "state", "factory", "checkpoints");

          // 1. Initialize worker-a git repo with package.json, pnpm-lock.yaml, and src/app.ts.
          yield* fs.makeDirectory(path.join(workerARepo, "src"), { recursive: true });
          yield* runGit(workerARepo, ["init", "-b", "main"]);
          yield* runGit(workerARepo, ["config", "user.name", "Factory Test"]);
          yield* runGit(workerARepo, ["config", "user.email", "factory@test.local"]);
          yield* fs.writeFileString(
            path.join(workerARepo, "package.json"),
            JSON.stringify({ name: "demo-app", version: "1.0.0" }, null, 2) + "\n",
          );
          yield* fs.writeFileString(
            path.join(workerARepo, "pnpm-lock.yaml"),
            "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}\n",
          );
          yield* fs.writeFileString(
            path.join(workerARepo, "src", "app.ts"),
            "export const greeting = () => 'hello';\n",
          );
          yield* runGit(workerARepo, ["add", "."]);
          yield* runGit(workerARepo, ["commit", "-m", "initial commit"]);
          const initialCommit = yield* runGit(workerARepo, ["rev-parse", "HEAD"]);

          // 2. Clone worker-a into worker-b (simulating a second independent worker host).
          yield* runGit(tmpRoot, ["clone", workerARepo, workerBRepo]);
          yield* runGit(workerBRepo, ["config", "user.name", "Factory Test"]);
          yield* runGit(workerBRepo, ["config", "user.email", "factory@test.local"]);

          // Also advance worker-b by one local throwaway commit to prove restore detaches back to exact `sourceCommit`.
          yield* fs.writeFileString(path.join(workerBRepo, "scratch.txt"), "throwaway\n");
          yield* runGit(workerBRepo, ["add", "scratch.txt"]);
          yield* runGit(workerBRepo, ["commit", "-m", "stale work on worker-b"]);

          // 3. Make uncommitted edits on worker-a (modify tracked file + add staged-intent new file).
          const updatedAppSource = [
            "export const greeting = (name: string) => `hello, ${name}`;",
            "export const version = 2;",
            "",
          ].join("\n");
          yield* fs.writeFileString(path.join(workerARepo, "src", "app.ts"), updatedAppSource);

          // 4. Wire live SQLite + CheckpointStore + CheckpointRestorer + Fake worker/lease ports.
          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const fakeWorkers = makeFakeWorkerRegistry();
          const fakeLeases = makeFakeLeaseStore({ workerRegistry: fakeWorkers });
          const fullLayer = CheckpointStore.liveLayerWith({ checkpointsDir }).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                sqlite,
                NodeServices.layer,
                Layer.succeed(WorkerRegistryPort, fakeWorkers.service),
                Layer.succeed(LeasePort, fakeLeases.service),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            yield* runCheckpointMigrations();
            const sql = yield* SqlClient.SqlClient;
            const registry = yield* WorkerRegistryPort;
            const leases = yield* LeasePort;
            const restorer = yield* CheckpointRestorer.CheckpointRestorer;
            const checkpoints = yield* CheckpointPort;

            const workerA = yield* registry.enroll({
              workerId: WorkerId.make("worker-a"),
              hostName: TrimmedNonEmptyString.make("worker-a.local"),
              os: "macos",
              capabilities: ["os.macos", "node.build"],
              interactiveSlotsTotal: 1,
              headlessSlotsTotal: 1,
            });
            const workerB = yield* registry.enroll({
              workerId: WorkerId.make("worker-b"),
              hostName: TrimmedNonEmptyString.make("worker-b.local"),
              os: "linux",
              capabilities: ["os.linux", "node.build"],
              interactiveSlotsTotal: 1,
              headlessSlotsTotal: 1,
            });

            const leaseA = yield* leases.acquire({
              workerId: workerA.worker.workerId,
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

            // Capture workspace state on worker-a and save checkpoint.
            const captured = yield* restorer.captureWorkspaceState(workerARepo);
            assert.strictEqual(captured.sourceCommit, initialCommit);
            assert.isAbove(captured.uncommittedDiffBytes.byteLength, 0);

            const manifest = yield* checkpoints.save({
              checkpointId: FactoryCheckpointId.make("ckpt:xhost-1"),
              projectId: PROJECT_ALPHA,
              requestId: REQ_1,
              runId: RUN_1,
              stepId: STEP_1,
              attemptId: ATT_1,
              sourceWorkerId: workerA.worker.workerId,
              leaseFence: leaseA.fenceToken,
              sourceCommit: captured.sourceCommit,
              dependencyLockHash: captured.dependencyLockHash,
              uncommittedDiffBytes: captured.uncommittedDiffBytes,
              intentRevision: REV_1,
              turnSummary: "Updated greeting signature in src/app.ts",
              openWaits: [],
            });
            assert.strictEqual(manifest.secretScanPassed, true);

            // Restore onto worker-b!
            const restored = yield* checkpoints.restoreToWorkspace({
              checkpointId: manifest.checkpointId,
              targetWorkerId: workerB.worker.workerId,
              targetWorkspacePath: workerBRepo,
              leaseFence: FactoryLeaseFence.make(2),
              restoredAtMs: 1_700_000_050_000,
            });

            assert.strictEqual(restored.verifiedCommit, initialCommit);
            assert.strictEqual(restored.verifiedDependencyLockHash, captured.dependencyLockHash);
            assert.strictEqual(restored.appliedDiffBytes, captured.uncommittedDiffBytes.byteLength);

            // Verify worker-b HEAD, lockfile hash, and applied uncommitted file match worker-a byte-for-byte.
            const workerBHead = yield* runGit(workerBRepo, ["rev-parse", "HEAD"]);
            assert.strictEqual(workerBHead, initialCommit);
            const workerBAppSource = yield* fs.readFileString(
              path.join(workerBRepo, "src", "app.ts"),
            );
            assert.strictEqual(workerBAppSource, updatedAppSource);
            assert.isFalse(yield* fs.exists(path.join(workerBRepo, "scratch.txt")));

            // Verify audit row written in `factory_checkpoint_restores`.
            const auditRows = yield* sql<{
              readonly checkpoint_id: string;
              readonly target_worker_id: string;
              readonly verified_commit: string;
              readonly verified_dependency_lock_hash: string;
            }>`
            SELECT checkpoint_id, target_worker_id, verified_commit, verified_dependency_lock_hash
            FROM factory_checkpoint_restores
            WHERE checkpoint_id = ${manifest.checkpointId}
          `;
            assert.strictEqual(auditRows.length, 1);
            assert.strictEqual(auditRows[0]?.target_worker_id, "worker-b");
            assert.strictEqual(auditRows[0]?.verified_commit, initialCommit);
            assert.strictEqual(
              auditRows[0]?.verified_dependency_lock_hash,
              captured.dependencyLockHash,
            );

            // Verify dependency lockfile hash mismatch is caught on restore.
            const mismatchedLockManifest = {
              ...manifest,
              dependencyLockHash: "f".repeat(64),
            };
            const lockErr = yield* Effect.flip(
              restorer.restoreWorkspace({
                manifest: mismatchedLockManifest,
                diffBytes: captured.uncommittedDiffBytes,
                targetWorkspacePath: workerBRepo,
              }),
            );
            assert.strictEqual(lockErr.reason, "sha256_mismatch");

            // Verify revoked target worker is refused on restore.
            yield* registry.revoke(workerB.worker.workerId, "compromised");
            const revokedErr = yield* Effect.flip(
              checkpoints.restoreToWorkspace({
                checkpointId: manifest.checkpointId,
                targetWorkerId: workerB.worker.workerId,
                targetWorkspacePath: workerBRepo,
                leaseFence: FactoryLeaseFence.make(3),
              }),
            );
            assert.strictEqual(revokedErr.reason, "worker_revoked");
          }).pipe(Effect.provide(fullLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
