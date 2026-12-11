// @effect-diagnostics nodeBuiltinImport:off -- Test creates real temporary git repositories and worktrees.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId, SteeringAuthorId, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import * as ApplicationRevertService from "./ApplicationRevertService.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import { GitHubPrTransportPort, type RemotePullRequestView } from "./GitHubPrDeliveryService.ts";

const gitSync = (cwd: string, args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Test Author",
      "-c",
      "user.email=test@factory.local",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();

const initTempRepo = () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-revert-test-"));
  const repoPath = NodePath.join(tempDir, "repo");
  const worktreeRoot = NodePath.join(tempDir, "worktrees");
  NodeFS.mkdirSync(repoPath, { recursive: true });
  NodeFS.mkdirSync(worktreeRoot, { recursive: true });

  gitSync(repoPath, ["init", "-b", "main"]);
  NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nline2\n");
  NodeFS.writeFileSync(NodePath.join(repoPath, "other.txt"), "untouched\n");
  gitSync(repoPath, ["add", "."]);
  gitSync(repoPath, ["commit", "-m", "initial commit"]);
  const preRunTreeSha = gitSync(repoPath, ["rev-parse", "HEAD^{tree}"]);
  return { tempDir, repoPath, worktreeRoot, preRunTreeSha };
};

/**
 * Local git-backed PR transport that actually merges the revert branch onto `main`
 * in the real temp repository so `git diff --exit-code preRunTreeSha postRevertTreeSha`
 * exercises authentic git tree parity!
 */
const makeRealGitPrTransport = (repoPath: string) => {
  const prs: Array<RemotePullRequestView> = [];
  let createCalls = 0;

  const layer = Layer.succeed(
    GitHubPrTransportPort,
    GitHubPrTransportPort.of({
      pushBranch: () => Effect.succeed({ pushed: true as const }),
      findPullRequests: () => Effect.succeed([...prs]),
      createPullRequest: (input) =>
        Effect.sync(() => {
          createCalls += 1;
          const headSha = gitSync(repoPath, ["rev-parse", input.headBranch]);
          const pr: RemotePullRequestView = {
            prNumber: 200 + createCalls,
            prUrl: `https://github.com/${input.repo}/pull/${200 + createCalls}`,
            state: "open",
            baseBranch: input.baseBranch,
            headBranch: input.headBranch,
            headSha,
            body: input.body,
          };
          prs.push(pr);
          return pr;
        }),
      mergePullRequest: (input) =>
        Effect.sync(() => {
          const pr = prs.find((p) => p.prNumber === input.prNumber)!;
          gitSync(repoPath, ["checkout", pr.baseBranch]);
          gitSync(repoPath, ["merge", "--no-ff", "-m", `Merge PR #${pr.prNumber}`, pr.headBranch]);
          const mergeCommitSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
          const idx = prs.findIndex((p) => p.prNumber === input.prNumber);
          prs[idx] = { ...pr, state: "merged", mergeCommitSha, mergeMethod: input.mergeMethod };
          return {
            merged: true,
            mergeCommitSha,
            mergeMethod: input.mergeMethod,
          };
        }),
    }),
  );

  return { layer, getCreateCalls: () => createCalls, prs };
};

const makeRoleLayer = () =>
  Layer.succeed(
    ProjectRolePort,
    ProjectRolePort.of({
      resolveActor: (session) => {
        if (session.subject === "operator-1") {
          return Effect.succeedSome({
            actorId: SteeringAuthorId.make("operator-1"),
            displayName: TrimmedNonEmptyString.make("Operator"),
            rolesByProject: { [ProjectId.make("proj-1")]: ["operator"] },
            globalOperator: false,
          });
        }
        if (session.subject === "pm-only") {
          return Effect.succeedSome({
            actorId: SteeringAuthorId.make("pm-only"),
            displayName: TrimmedNonEmptyString.make("PM Only"),
            rolesByProject: { [ProjectId.make("proj-1")]: ["pm"] },
            globalOperator: false,
          });
        }
        return Effect.succeedNone;
      },
      canAccessProject: () => Effect.succeed(true),
      canAccessRequest: () => Effect.succeed(true),
      listVisibleRequestIds: () => Effect.succeed([]),
      bindRequestProject: () => Effect.void,
      getProjectForRequest: () => Effect.succeedNone,
      listProjectMembers: () => Effect.succeed([]),
      setRole: () => Effect.die("unused"),
      revokeRole: () => Effect.die("unused"),
    }),
  );

describe("ApplicationRevertService", () => {
  it.effect(
    "reverts a landed PR with exact tree parity (T6), rejects non-operators, and adopts idempotently on retry",
    () =>
      Effect.gen(function* () {
        const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
        try {
          // Land a feature commit (merge commit) onto main
          gitSync(repoPath, ["checkout", "-b", "feat/banner"]);
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nbanner added\nline2\n");
          gitSync(repoPath, ["add", "app.txt"]);
          gitSync(repoPath, ["commit", "-m", "feat: add banner"]);
          gitSync(repoPath, ["checkout", "main"]);
          gitSync(repoPath, ["merge", "--no-ff", "-m", "Merge feat/banner", "feat/banner"]);
          const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);

          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
          const roles = makeRoleLayer();
          const { layer: transport, getCreateCalls } = makeRealGitPrTransport(repoPath);
          const revertLayer = ApplicationRevertService.layer.pipe(
            Layer.provide(Layer.mergeAll(roles, ledger, transport)),
          );

          yield* Effect.gen(function* () {
            yield* runFactoryExecutionMigrations();
            const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
            const service = yield* ApplicationRevertService.ApplicationRevertService;

            yield* store.createCorrelation({
              correlationId: "corr-rev-1",
              projectId: "proj-1",
              requestId: "req-rev-1",
              preRunTreeSha,
            });
            yield* store.updateCorrelation("corr-rev-1", {
              prNumber: 10,
              mergeCommitSha: mergeSha,
              mergeMethod: "merge",
              status: "merged",
            });

            // 1. Non-operator/owner (PM-only) is refused
            const denied = yield* Effect.exit(
              service.revertRun({
                session: { subject: "pm-only", scopes: [] as never },
                sourceCorrelationId: "corr-rev-1",
                repo: "org/app",
                repoPath,
                worktreeRoot,
                baseBranch: "main",
                reason: "unauthorized attempt",
              }),
            );
            assert.isTrue(Exit.isFailure(denied));
            assert.strictEqual(getCreateCalls(), 0);

            // 2. Authorized operator reverts and achieves exact tree parity (T6!)
            const result = yield* service.revertRun({
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-rev-1",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Revert regression",
            });
            assert.strictEqual(result.operation.status, "verified_restored");
            assert.isTrue(result.exactTreeMatch);
            assert.isFalse(result.adoptedExisting);
            assert.strictEqual(result.operation.postRevertTreeSha, preRunTreeSha);
            assert.strictEqual(getCreateCalls(), 1);
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(repoPath, "app.txt"), "utf8"),
              "line1\nline2\n",
            );

            // 3. Retry adopts existing revert idempotently with zero duplicate PRs
            const retry = yield* service.revertRun({
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-rev-1",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Revert regression",
            });
            assert.isTrue(retry.adoptedExisting);
            assert.strictEqual(retry.operation.revertId, result.operation.revertId);
            assert.strictEqual(getCreateCalls(), 1);
          }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "preserves unrelated intervening commits (never force-resets) and parks cleanly as conflict_parked on merge conflict",
    () =>
      Effect.gen(function* () {
        const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
        try {
          // Commit 1 (squashed feature PR modifying app.txt)
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nfeature-v1\nline2\n");
          gitSync(repoPath, ["add", "app.txt"]);
          gitSync(repoPath, ["commit", "-m", "feat: squash PR #20"]);
          const featureSquashSha = gitSync(repoPath, ["rev-parse", "HEAD"]);

          // Commit 2 (intervening unrelated commit on other.txt)
          NodeFS.writeFileSync(
            NodePath.join(repoPath, "other.txt"),
            "important intervening work\n",
          );
          gitSync(repoPath, ["add", "other.txt"]);
          gitSync(repoPath, ["commit", "-m", "chore: unrelated commit"]);

          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
          const roles = makeRoleLayer();
          const { layer: transport, getCreateCalls } = makeRealGitPrTransport(repoPath);
          const revertLayer = ApplicationRevertService.layer.pipe(
            Layer.provide(Layer.mergeAll(roles, ledger, transport)),
          );

          yield* Effect.gen(function* () {
            yield* runFactoryExecutionMigrations();
            const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
            const service = yield* ApplicationRevertService.ApplicationRevertService;

            // Control test 1: Revert feature PR #20 while preserving unrelated commit on other.txt
            yield* store.createCorrelation({
              correlationId: "corr-intervening",
              projectId: "proj-1",
              requestId: "req-intervening",
              preRunTreeSha,
            });
            yield* store.updateCorrelation("corr-intervening", {
              prNumber: 20,
              mergeCommitSha: featureSquashSha,
              mergeMethod: "squash",
              status: "merged",
            });

            const res = yield* service.revertRun({
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-intervening",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Revert PR #20 without losing intervening commit",
            });
            assert.strictEqual(res.operation.status, "verified_restored");
            // Exact tree parity is false because the unrelated intervening commit was preserved!
            assert.isFalse(res.exactTreeMatch);
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(repoPath, "app.txt"), "utf8"),
              "line1\nline2\n",
            );
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(repoPath, "other.txt"), "utf8"),
              "important intervening work\n",
            );

            // Control test 2: Conflicting revert parks cleanly as conflict_parked (zero PRs opened!)
            NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "conflict-A\nline2\n");
            gitSync(repoPath, ["add", "app.txt"]);
            gitSync(repoPath, ["commit", "-m", "feat: commit A"]);
            const commitA = gitSync(repoPath, ["rev-parse", "HEAD"]);

            NodeFS.writeFileSync(
              NodePath.join(repoPath, "app.txt"),
              "conflict-B-overwrites-A\nline2\n",
            );
            gitSync(repoPath, ["add", "app.txt"]);
            gitSync(repoPath, ["commit", "-m", "feat: commit B conflicts with A"]);

            yield* store.createCorrelation({
              correlationId: "corr-conflict",
              projectId: "proj-1",
              requestId: "req-conflict",
              preRunTreeSha,
            });
            yield* store.updateCorrelation("corr-conflict", {
              prNumber: 21,
              mergeCommitSha: commitA,
              mergeMethod: "squash",
              status: "merged",
            });

            const prsBeforeConflict = getCreateCalls();
            const conflictRes = yield* service.revertRun({
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-conflict",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Attempt conflicting revert",
            });
            assert.strictEqual(conflictRes.operation.status, "conflict_parked");
            assert.strictEqual(getCreateCalls(), prsBeforeConflict);
            // main was NOT force-reset
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(repoPath, "app.txt"), "utf8"),
              "conflict-B-overwrites-A\nline2\n",
            );
          }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "reverts a multi-commit rebase merge cleanly in reverse commit order with exact tree parity",
    () =>
      Effect.gen(function* () {
        const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
        try {
          // Two sequential rebased commits landed onto main
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nstep-1\nline2\n");
          gitSync(repoPath, ["add", "app.txt"]);
          gitSync(repoPath, ["commit", "-m", "feat: rebase commit 1"]);
          const sha1 = gitSync(repoPath, ["rev-parse", "HEAD"]);

          NodeFS.writeFileSync(
            NodePath.join(repoPath, "app.txt"),
            "line1\nstep-1\nstep-2\nline2\n",
          );
          gitSync(repoPath, ["add", "app.txt"]);
          gitSync(repoPath, ["commit", "-m", "feat: rebase commit 2"]);
          const sha2 = gitSync(repoPath, ["rev-parse", "HEAD"]);

          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
          const roles = makeRoleLayer();
          const { layer: transport } = makeRealGitPrTransport(repoPath);
          const revertLayer = ApplicationRevertService.layer.pipe(
            Layer.provide(Layer.mergeAll(roles, ledger, transport)),
          );

          yield* Effect.gen(function* () {
            yield* runFactoryExecutionMigrations();
            const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
            const service = yield* ApplicationRevertService.ApplicationRevertService;

            yield* store.createCorrelation({
              correlationId: "corr-rebase-1",
              projectId: "proj-1",
              requestId: "req-rebase-1",
              preRunTreeSha,
            });
            yield* store.updateCorrelation("corr-rebase-1", {
              prNumber: 30,
              mergeCommitSha: sha2,
              mergeMethod: "rebase",
              status: "merged",
            });

            const res = yield* service.revertRun({
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-rebase-1",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Revert multi-commit rebase PR",
              sourceLandedShas: [sha1, sha2],
            });

            assert.strictEqual(res.operation.status, "verified_restored");
            assert.isTrue(res.exactTreeMatch);
            assert.strictEqual(res.operation.postRevertTreeSha, preRunTreeSha);
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(repoPath, "app.txt"), "utf8"),
              "line1\nline2\n",
            );
          }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "fails with tree_parity_mismatch and status=failed when post-revert tree does not restore pre-run state (H-3)",
    () =>
      Effect.gen(function* () {
        const { tempDir, repoPath, worktreeRoot } = initTempRepo();
        try {
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nbad-change\nline2\n");
          gitSync(repoPath, ["add", "app.txt"]);
          gitSync(repoPath, ["commit", "-m", "feat: bad change"]);
          const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
          const wrongPreRunTreeSha = gitSync(repoPath, ["rev-parse", "HEAD^{tree}"]);

          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
          const roles = makeRoleLayer();
          const { layer: transport } = makeRealGitPrTransport(repoPath);
          const revertLayer = ApplicationRevertService.layer.pipe(
            Layer.provide(Layer.mergeAll(roles, ledger, transport)),
          );

          yield* Effect.gen(function* () {
            yield* runFactoryExecutionMigrations();
            const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
            const service = yield* ApplicationRevertService.ApplicationRevertService;

            yield* store.createCorrelation({
              correlationId: "corr-parity-fail",
              projectId: "proj-1",
              requestId: "req-parity-fail",
              preRunTreeSha: wrongPreRunTreeSha,
            });
            yield* store.updateCorrelation("corr-parity-fail", {
              prNumber: 40,
              mergeCommitSha: mergeSha,
              mergeMethod: "squash",
              status: "merged",
            });

            const err = yield* Effect.flip(
              service.revertRun({
                session: { subject: "operator-1", scopes: [] as never },
                sourceCorrelationId: "corr-parity-fail",
                repo: "org/app",
                repoPath,
                worktreeRoot,
                baseBranch: "main",
                reason: "Check parity failure handling",
              }),
            );
            assert.strictEqual(err.reason, "verification_failed");
            assert.include(err.message, "tree_parity_mismatch");

            const recorded = yield* store.findRevertBySourceCorrelation("corr-parity-fail");
            assert.strictEqual(recorded._tag, "Some");
            if (recorded._tag === "Some") {
              assert.strictEqual(recorded.value.status, "failed");
              assert.isFalse(recorded.value.exactTreeMatch);
              assert.include(recorded.value.errorMessage ?? "", "tree_parity_mismatch");
            }
          }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("fails closed with missing_pre_run_tree when preRunTreeSha is null (H-3)", () =>
    Effect.gen(function* () {
      const { tempDir, repoPath, worktreeRoot } = initTempRepo();
      try {
        NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nchange\nline2\n");
        gitSync(repoPath, ["add", "app.txt"]);
        gitSync(repoPath, ["commit", "-m", "feat: change without preRunTreeSha"]);
        const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);

        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
        const roles = makeRoleLayer();
        const { layer: transport } = makeRealGitPrTransport(repoPath);
        const revertLayer = ApplicationRevertService.layer.pipe(
          Layer.provide(Layer.mergeAll(roles, ledger, transport)),
        );

        yield* Effect.gen(function* () {
          yield* runFactoryExecutionMigrations();
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const service = yield* ApplicationRevertService.ApplicationRevertService;

          yield* store.createCorrelation({
            correlationId: "corr-null-tree",
            projectId: "proj-1",
            requestId: "req-null-tree",
            preRunTreeSha: null,
          });
          yield* store.updateCorrelation("corr-null-tree", {
            prNumber: 41,
            mergeCommitSha: mergeSha,
            mergeMethod: "squash",
            status: "merged",
          });

          const err = yield* Effect.flip(
            service.revertRun({
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-null-tree",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Verify null preRunTreeSha fails closed",
            }),
          );
          assert.strictEqual(err.reason, "verification_failed");
          assert.include(err.message, "missing_pre_run_tree");

          const recorded = yield* store.findRevertBySourceCorrelation("corr-null-tree");
          assert.strictEqual(recorded._tag, "Some");
          if (recorded._tag === "Some") {
            assert.strictEqual(recorded.value.status, "failed");
            assert.include(recorded.value.errorMessage ?? "", "missing_pre_run_tree");
          }
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "verifies path-scoped revert parity against merge parent when unrelated PR landed BEFORE sourceMergeSha (N-5)",
    () =>
      Effect.gen(function* () {
        const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
        try {
          const prepareBaseSha = gitSync(repoPath, ["rev-parse", "HEAD"]);

          // Unrelated PR lands on main BETWEEN prepareSession and sourceMergeSha
          NodeFS.writeFileSync(NodePath.join(repoPath, "other.txt"), "unrelated PR\n");
          gitSync(repoPath, ["add", "other.txt"]);
          gitSync(repoPath, ["commit", "-m", "chore: unrelated PR landed before merge"]);

          // Now source PR merges onto main
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nfeature\nline2\n");
          gitSync(repoPath, ["add", "app.txt"]);
          gitSync(repoPath, ["commit", "-m", "feat: source PR"]);
          const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);

          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
          const roles = makeRoleLayer();
          const { layer: transport } = makeRealGitPrTransport(repoPath);
          const revertLayer = ApplicationRevertService.layer.pipe(
            Layer.provide(Layer.mergeAll(roles, ledger, transport)),
          );

          yield* Effect.gen(function* () {
            yield* runFactoryExecutionMigrations();
            const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
            const service = yield* ApplicationRevertService.ApplicationRevertService;

            yield* store.createCorrelation({
              correlationId: "corr-pre-merge-intervening",
              projectId: "proj-1",
              requestId: "req-pre-merge-intervening",
              baseSha: prepareBaseSha,
              preRunTreeSha,
            });
            yield* store.updateCorrelation("corr-pre-merge-intervening", {
              prNumber: 42,
              mergeCommitSha: mergeSha,
              mergeMethod: "squash",
              status: "merged",
            });

            const res = yield* service.revertRun({
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-pre-merge-intervening",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Revert with unrelated PR landed before source merge",
            });

            assert.strictEqual(res.operation.status, "verified_restored");
            assert.isFalse(res.exactTreeMatch);
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(repoPath, "app.txt"), "utf8"),
              "line1\nline2\n",
            );
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(repoPath, "other.txt"), "utf8"),
              "unrelated PR\n",
            );
          }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );
});
