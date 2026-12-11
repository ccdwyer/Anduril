// @effect-diagnostics nodeBuiltinImport:off -- Test creates real temporary git repositories and worktrees.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  FactoryAttemptId,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryStepId,
  WorkerId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { LeasePort, LeasePortError } from "../c1/ports/LeasePort.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import * as WorktreeSessionCoordinator from "./WorktreeSessionCoordinator.ts";

const runGitSync = (cwd: string, args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Factory Test",
      "-c",
      "user.email=test@factory.local",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();

const createTempRepo = (): {
  readonly tempDir: string;
  readonly repoDir: string;
  readonly worktreeRoot: string;
} => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-wt-test-"));
  const repoDir = NodePath.join(tempDir, "repo");
  const worktreeRoot = NodePath.join(tempDir, "worktrees");
  NodeFS.mkdirSync(repoDir, { recursive: true });
  NodeFS.mkdirSync(worktreeRoot, { recursive: true });

  runGitSync(repoDir, ["init", "-b", "main"]);
  NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "# Demo\n");
  NodeFS.writeFileSync(NodePath.join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  runGitSync(repoDir, ["add", "."]);
  runGitSync(repoDir, ["commit", "-m", "initial"]);

  return { tempDir, repoDir, worktreeRoot };
};

const makeMockLeaseLayer = (validFence: number) =>
  Layer.succeed(
    LeasePort,
    LeasePort.of({
      acquire: () => Effect.fail(new LeasePortError({ reason: "store", message: "unused" })),
      renew: () => Effect.fail(new LeasePortError({ reason: "store", message: "unused" })),
      release: () => Effect.fail(new LeasePortError({ reason: "store", message: "unused" })),
      revokeForWorker: () => Effect.succeed([]),
      verifyActiveFence: (input) =>
        Effect.succeed(
          input.fenceToken === validFence
            ? { valid: true }
            : { valid: false, reason: "stale_fence", message: "Fence mismatch" },
        ),
      getActiveLease: () => Effect.succeedNone,
      listLeases: () => Effect.succeed([]),
    }),
  );

const makeTestLayer = (validFence = 7) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
  const lease = makeMockLeaseLayer(validFence);
  const coord = WorktreeSessionCoordinator.layer.pipe(Layer.provide(Layer.mergeAll(ledger, lease)));
  return Layer.mergeAll(sqlite, ledger, lease, coord);
};

describe("WorktreeSessionCoordinator", () => {
  it.effect(
    "prepares worktree, enforces clean tree & lease fence, and records immutable CandidateManifest",
    () =>
      Effect.gen(function* () {
        const { tempDir, repoDir, worktreeRoot } = createTempRepo();
        try {
          yield* runFactoryExecutionMigrations();
          const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const coord = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;

          yield* ledger.createCorrelation({
            correlationId: "corr-wt-1",
            projectId: "proj-1",
            requestId: "req-wt-1",
          });

          const prepared = yield* coord.prepareSession({
            repoPath: repoDir,
            worktreeRoot,
            correlationId: "corr-wt-1",
            baseRef: "main",
          });
          assert.isFalse(prepared.reused);
          assert.strictEqual(prepared.branchName, "factory/corr-wt-1");
          assert.strictEqual(prepared.lockfileDigest.length, 64);

          // Reuse succeeds when clean
          const reused = yield* coord.prepareSession({
            repoPath: repoDir,
            worktreeRoot,
            correlationId: "corr-wt-1",
            baseRef: "main",
          });
          assert.isTrue(reused.reused);
          assert.strictEqual(reused.workspacePath, prepared.workspacePath);

          // Uncommitted change fails finalizeCandidate
          NodeFS.writeFileSync(NodePath.join(prepared.workspacePath, "feature.txt"), "hello\n");
          const dirtyExit = yield* Effect.exit(
            coord.finalizeCandidate({
              worktreeRoot,
              workspacePath: prepared.workspacePath,
              correlationId: "corr-wt-1",
              projectId: "proj-1",
              requestId: FactoryRequestId.make("req-wt-1"),
              runId: "run-1",
              stepId: FactoryStepId.make("step-build"),
              attemptId: FactoryAttemptId.make("att-1"),
              workerId: WorkerId.make("worker-1"),
              leaseId: "lease-1",
              leaseFence: FactoryLeaseFence.make(7),
              baseSha: prepared.baseSha,
              branchName: prepared.branchName,
            }),
          );
          assert.isTrue(Exit.isFailure(dirtyExit));

          // Commit the change
          runGitSync(prepared.workspacePath, ["add", "feature.txt"]);
          runGitSync(prepared.workspacePath, ["commit", "-m", "feat: add feature"]);

          // Stale lease fence is rejected before finalization
          const staleExit = yield* Effect.exit(
            coord.finalizeCandidate({
              worktreeRoot,
              workspacePath: prepared.workspacePath,
              correlationId: "corr-wt-1",
              projectId: "proj-1",
              requestId: FactoryRequestId.make("req-wt-1"),
              runId: "run-1",
              stepId: FactoryStepId.make("step-build"),
              attemptId: FactoryAttemptId.make("att-1"),
              workerId: WorkerId.make("worker-1"),
              leaseId: "lease-1",
              leaseFence: FactoryLeaseFence.make(6),
              baseSha: prepared.baseSha,
              branchName: prepared.branchName,
            }),
          );
          assert.isTrue(Exit.isFailure(staleExit));

          // Valid lease fence writes immutable CandidateManifest
          const manifest = yield* coord.finalizeCandidate({
            worktreeRoot,
            workspacePath: prepared.workspacePath,
            correlationId: "corr-wt-1",
            projectId: "proj-1",
            requestId: FactoryRequestId.make("req-wt-1"),
            runId: "run-1",
            stepId: FactoryStepId.make("step-build"),
            attemptId: FactoryAttemptId.make("att-1"),
            workerId: WorkerId.make("worker-1"),
            leaseId: "lease-1",
            leaseFence: FactoryLeaseFence.make(7),
            baseSha: prepared.baseSha,
            branchName: prepared.branchName,
            lockfileDigest: prepared.lockfileDigest,
            testReport: { passed: 3, failed: 0 },
          });
          assert.deepStrictEqual(manifest.changedPaths, ["feature.txt"]);
          assert.notStrictEqual(manifest.headSha, manifest.baseSha);
          assert.strictEqual(manifest.buildDigest.length, 64);

          const stored = yield* ledger.getLatestCandidateManifest("corr-wt-1");
          if (Option.isNone(stored)) assert.fail("Expected latest candidate manifest");
          assert.strictEqual(stored.value.candidateId, manifest.candidateId);

          // Path escape is rejected
          const escapeExit = yield* Effect.exit(
            coord.cleanupSession({
              repoPath: repoDir,
              worktreeRoot,
              workspacePath: NodePath.join(worktreeRoot, "..", "repo"),
            }),
          );
          assert.isTrue(Exit.isFailure(escapeExit));

          // Clean removal works
          const removed = yield* coord.cleanupSession({
            repoPath: repoDir,
            worktreeRoot,
            workspacePath: prepared.workspacePath,
          });
          assert.isTrue(removed.removed);
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(makeTestLayer(7))),
  );
});
