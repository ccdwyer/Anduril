// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 verification for checkpoint bundle integrity tests.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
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
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeFakeLeaseStore, makeFakeWorkerRegistry } from "../fakes/FakeFleetPorts.ts";
import { CheckpointPort } from "./CheckpointPort.ts";
import { LeasePort } from "../leases/LeasePort.ts";
import { WorkerRegistryPort } from "../registry/WorkerRegistryPort.ts";
import { runCheckpointMigrations } from "./CheckpointMigrations.ts";
import * as CheckpointRestorer from "./CheckpointRestorer.ts";
import * as CheckpointSecretScanner from "./CheckpointSecretScanner.ts";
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

          // Capture and restore operate on worker-owned trees and never create a commit.
          for (const repo of [workerARepo, workerBRepo]) {
            yield* runGit(repo, ["config", "--unset", "user.name"]);
            yield* runGit(repo, ["config", "--unset", "user.email"]);
            yield* runGit(repo, ["config", "user.useConfigOnly", "true"]);
          }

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

            // Hand off the lease from worker-a to worker-b (fence increments to 2) before restoring.
            yield* leases.release({
              leaseId: leaseA.leaseId,
              workerId: workerA.worker.workerId,
              fenceToken: leaseA.fenceToken,
            });
            const leaseB = yield* leases.acquire({
              workerId: workerB.worker.workerId,
              projectId: PROJECT_ALPHA,
              requestId: REQ_1,
              runId: RUN_1,
              stepId: STEP_1,
              attemptId: ATT_1,
              slotId: SlotId.make("worker-b:headless:1"),
              poolKind: "headless",
              emitterId: FactoryEmitterId.make("emitter:worker-b"),
              emitterEpoch: EPOCH_1,
              ttlMs: 60_000,
            });
            assert.strictEqual(leaseB.fenceToken, FactoryLeaseFence.make(2));

            // Restore onto worker-b!
            const restored = yield* checkpoints.restoreToWorkspace({
              checkpointId: manifest.checkpointId,
              targetWorkerId: workerB.worker.workerId,
              targetWorkspacePath: workerBRepo,
              leaseFence: leaseB.fenceToken,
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

  it.effect(
    "S2-08: captures untracked files via temporary GIT_INDEX_FILE without mutating real .git/index and validates corrupt bundles before destructive reset",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const restorer = yield* CheckpointRestorer.CheckpointRestorer;

          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-c1-s208-" });
          const refused = yield* Effect.flip(
            restorer.captureWorkspaceState(path.parse(rootDir).root),
          );
          assert.strictEqual(refused.reason, "store");
          assert.include(refused.message, "Install Git outside the project to run this check.");
          const originDir = path.join(rootDir, "origin.git");
          const sourceRepo = path.join(rootDir, "source");
          const targetRepo = path.join(rootDir, "target");

          yield* fs.makeDirectory(originDir, { recursive: true });
          yield* runGit(originDir, ["init", "--bare"]);
          yield* fs.makeDirectory(sourceRepo, { recursive: true });
          yield* runGit(sourceRepo, ["init"]);
          yield* runGit(sourceRepo, ["config", "user.email", "s208@example.test"]);
          yield* runGit(sourceRepo, ["config", "user.name", "S208"]);
          yield* fs.writeFileString(
            path.join(sourceRepo, "pnpm-lock.yaml"),
            "lockfileVersion: '9.0'\n",
          );
          yield* fs.writeFileString(path.join(sourceRepo, "index.ts"), "export const v = 1;\n");
          yield* runGit(sourceRepo, ["add", "."]);
          yield* runGit(sourceRepo, ["commit", "-m", "initial"]);
          yield* runGit(sourceRepo, ["remote", "add", "origin", originDir]);
          yield* runGit(sourceRepo, ["push", "origin", "HEAD"]);
          yield* runGit(rootDir, ["clone", originDir, targetRepo]);

          // Create a brand-new UNTRACKED file in sourceRepo.
          const untrackedContent = "export const createdByAgent = 'preserved-across-handoff';\n";
          yield* fs.writeFileString(path.join(sourceRepo, "new-feature.ts"), untrackedContent);

          const indexBefore = yield* fs.readFile(path.join(sourceRepo, ".git", "index"));
          const captured = yield* restorer.captureWorkspaceState(sourceRepo);
          const indexAfter = yield* fs.readFile(path.join(sourceRepo, ".git", "index"));

          // Real .git/index must be byte-for-byte untouched!
          assert.deepStrictEqual(indexAfter, indexBefore);
          const diffText = new TextDecoder().decode(captured.uncommittedDiffBytes);
          assert.include(diffText, "new-feature.ts");
          assert.include(diffText, "preserved-across-handoff");

          // Restore onto targetRepo -> untracked file is materialized cleanly!
          const manifest = {
            checkpointId: FactoryCheckpointId.make("ckpt:s208-untracked"),
            projectId: PROJECT_ALPHA,
            requestId: REQ_1,
            runId: RUN_1,
            stepId: STEP_1,
            attemptId: ATT_1,
            sourceWorkerId: WorkerId.make("worker-a"),
            sourceCommit: captured.sourceCommit,
            dependencyLockHash: captured.dependencyLockHash,
            uncommittedDiffSha256: NodeCrypto.createHash("sha256")
              .update(captured.uncommittedDiffBytes)
              .digest("hex"),
            uncommittedDiffBytes: captured.uncommittedDiffBytes.byteLength,
            intentRevision: REV_1,
            turnSummary: "Added new-feature.ts",
            openWaits: [],
            secretScanPassed: true as const,
            createdAtMs: NonNegativeInt.make(1_700_000_000_000),
          };
          yield* restorer.restoreWorkspace({
            manifest,
            diffBytes: captured.uncommittedDiffBytes,
            targetWorkspacePath: targetRepo,
          });
          assert.strictEqual(
            yield* fs.readFileString(path.join(targetRepo, "new-feature.ts")),
            untrackedContent,
          );

          // Place precious local state in targetRepo and pass a CORRUPT diff bundle.
          // restoreWorkspace MUST reject BEFORE running `git checkout --force` / `git clean -fd`!
          const sentinelPath = path.join(targetRepo, "precious-uncommitted.txt");
          yield* fs.writeFileString(sentinelPath, "must-survive-corrupt-restore");
          const corruptBytes = new TextEncoder().encode("not a valid git patch at all\n");
          const corruptManifest = {
            ...manifest,
            uncommittedDiffSha256: NodeCrypto.createHash("sha256")
              .update(corruptBytes)
              .digest("hex"),
            uncommittedDiffBytes: corruptBytes.byteLength,
          };
          const corruptErr = yield* Effect.flip(
            restorer.restoreWorkspace({
              manifest: corruptManifest,
              diffBytes: corruptBytes,
              targetWorkspacePath: targetRepo,
            }),
          );
          assert.strictEqual(corruptErr.reason, "invalid_manifest");
          assert.isTrue(yield* fs.exists(sentinelPath));
          assert.strictEqual(
            yield* fs.readFileString(sentinelPath),
            "must-survive-corrupt-restore",
          );

          // R2-S2-11: Non-40-hex sourceCommit ("HEAD") is rejected BEFORE any git command or reset.
          const refCommitErr = yield* Effect.flip(
            restorer.restoreWorkspace({
              manifest: { ...manifest, sourceCommit: TrimmedNonEmptyString.make("HEAD") },
              diffBytes: captured.uncommittedDiffBytes,
              targetWorkspacePath: targetRepo,
            }),
          );
          assert.strictEqual(refCommitErr.reason, "invalid_manifest");
          assert.isTrue(yield* fs.exists(sentinelPath));

          // R2-S2-11: Checkpoint whose uncommitted diff modifies pnpm-lock.yaml restores cleanly!
          yield* fs.writeFileString(
            path.join(sourceRepo, "pnpm-lock.yaml"),
            "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      zod: 3.24.0\n",
          );
          const lockCaptured = yield* restorer.captureWorkspaceState(sourceRepo);
          const lockManifest = {
            ...manifest,
            checkpointId: FactoryCheckpointId.make("ckpt:s211-lockfile"),
            sourceCommit: TrimmedNonEmptyString.make(lockCaptured.sourceCommit),
            dependencyLockHash: lockCaptured.dependencyLockHash,
            uncommittedDiffSha256: NodeCrypto.createHash("sha256")
              .update(lockCaptured.uncommittedDiffBytes)
              .digest("hex"),
            uncommittedDiffBytes: lockCaptured.uncommittedDiffBytes.byteLength,
          };
          const lockRestored = yield* restorer.restoreWorkspace({
            manifest: lockManifest,
            diffBytes: lockCaptured.uncommittedDiffBytes,
            targetWorkspacePath: targetRepo,
          });
          assert.strictEqual(
            lockRestored.verifiedDependencyLockHash,
            lockCaptured.dependencyLockHash,
          );
          assert.include(
            yield* fs.readFileString(path.join(targetRepo, "pnpm-lock.yaml")),
            "zod: 3.24.0",
          );
        }).pipe(
          Effect.provide(
            CheckpointRestorer.layer.pipe(Layer.provide(CheckpointSecretScanner.layer)),
          ),
        ),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
