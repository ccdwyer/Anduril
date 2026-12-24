// oxlint-disable effecttsgo/node-builtin-import -- Test creates real temporary git repositories and worktrees.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as ApplicationRevertService from "./ApplicationRevertService.ts";
import { makeFakeReadOnlyRecoveryGuardPort } from "../ops/fakes/FakeOpsPorts.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runExecutionLedgerMigrations } from "./testkit/LedgerMigrations.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import {
  GitHubPrTransportError,
  GitHubPrTransportPort,
  type MergeActivity,
  type RemotePullRequestView,
} from "./GitHubPrDeliveryService.ts";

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
const makeRealGitPrTransport = (
  repoPath: string,
  loseReplies = false,
  afterTargetLookup?: () => void,
  ready = () => true,
) => {
  let duringPush: "concurrent open" | "concurrent closed" | "moved head" | undefined;
  const prs: Array<RemotePullRequestView> = [];
  let pushCalls = 0;
  let createCalls = 0;
  let mergeCalls = 0;
  let marker = "";
  let stale: RemotePullRequestView[] | undefined;
  let inconsistentMerge: "two parents" | "rebase receipt" | undefined;
  const failNext: {
    create?: GitHubPrTransportError;
    merge?: GitHubPrTransportError;
    /** Merge, then lose the answer behind a stale PR list. */
    mergeReply?: boolean;
  } = {};
  // A fresh read, unlike the PR list, which may be stale.
  let mergeActivity = (prNumber: number): Effect.Effect<MergeActivity, GitHubPrTransportError> => {
    const pr = prs.find((p) => p.prNumber === prNumber);
    return Effect.succeed(
      pr?.state === "open"
        ? { status: "idle" }
        : { status: "active", detail: `PR #${prNumber} is ${pr?.state ?? "missing"}.` },
    );
  };
  let activityReads = 0;
  const lost = new GitHubPrTransportError({
    reason: "ambiguous_readback",
    message: "response lost",
  });

  const layer = Layer.succeed(
    GitHubPrTransportPort,
    GitHubPrTransportPort.of({
      pushBranch: Effect.fn("test.revertPush")(function* (input) {
        afterTargetLookup?.();
        yield* input.beforePush();
        pushCalls++;
        if (duringPush === "moved head")
          return { pushed: true as const, confirmHead: Effect.fail(lost) };
        if (duringPush) {
          prs.push({
            prNumber: 198,
            prUrl: `https://github.com/${input.repo}/pull/198`,
            state: duringPush === "concurrent open" ? "open" : "closed",
            baseBranch: "main",
            headBranch: input.branchName,
            headSha: input.headSha,
            body: marker,
          });
        }
        return { pushed: true as const };
      }),
      findPullRequests: (input) =>
        Effect.sync(() => {
          marker = input.requestMarker;
          const result = stale ?? [...prs];
          stale = undefined;
          // Like `gh pr list --head`, which the live transport runs.
          return result.filter((pr) => pr.headBranch === input.headBranch);
        }),
      createPullRequest: (input) =>
        Effect.suspend(() => {
          const failure = failNext.create;
          delete failNext.create;
          if (failure) return Effect.fail(failure);
          // GitHub allows one open PR per head and base branch.
          return prs.some(
            (pr) =>
              pr.state === "open" &&
              pr.headBranch === input.headBranch &&
              pr.baseBranch === input.baseBranch,
          )
            ? Effect.fail(
                new GitHubPrTransportError({
                  reason: "create_failed",
                  message: `GraphQL: A pull request already exists for org:${input.headBranch}.`,
                }),
              )
            : Effect.void;
        }).pipe(
          Effect.map(() => {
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
            if (loseReplies) stale = [];
            prs.push(pr);
            return pr;
          }),
          Effect.filterOrFail(
            () => !loseReplies,
            () => lost,
          ),
        ),
      readMergeActivity: (input) =>
        Effect.suspend(() => {
          activityReads++;
          return mergeActivity(input.prNumber);
        }),
      mergePullRequest: (input) =>
        Effect.gen(function* () {
          if (!ready()) {
            return yield* new GitHubPrTransportError({
              reason: "merge_failed",
              message: "Waiting for required checks",
            });
          }
          // The live readiness read refuses a PR that has already merged.
          if (prs.some((p) => p.prNumber === input.prNumber && p.state === "merged")) {
            return yield* new GitHubPrTransportError({
              reason: "readback_failed",
              message:
                "The pull request changed. Confirm the remote branch and merge state before retrying delivery.",
            });
          }
          if (input.beforeMerge) yield* input.beforeMerge();
          if (failNext.merge) {
            const failure = failNext.merge;
            delete failNext.merge;
            return yield* failure;
          }
          mergeCalls++;
          if (loseReplies) stale = [...prs];
          const loseReply = failNext.mergeReply;
          delete failNext.mergeReply;
          if (loseReply) stale = [...prs];
          const pr = prs.find((p) => p.prNumber === input.prNumber)!;
          gitSync(repoPath, ["checkout", pr.baseBranch]);
          if (input.mergeMethod === "squash" && inconsistentMerge !== "two parents") {
            gitSync(repoPath, ["merge", "--squash", pr.headBranch]);
            gitSync(repoPath, ["commit", "-m", `Squash PR #${pr.prNumber}`]);
          } else {
            gitSync(repoPath, [
              "merge",
              "--no-ff",
              "-m",
              `Merge PR #${pr.prNumber}`,
              pr.headBranch,
            ]);
          }
          const fixtureRemote = NodePath.join(repoPath, "..", "origin.git");
          if (NodeFS.existsSync(fixtureRemote)) {
            gitSync(repoPath, ["push", fixtureRemote, pr.baseBranch]);
          }
          const mergeCommitSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
          const idx = prs.findIndex((p) => p.prNumber === input.prNumber);
          prs[idx] = { ...pr, state: "merged", mergeCommitSha, mergeMethod: input.mergeMethod };
          if (loseReply) return yield* lost;
          return {
            merged: true,
            mergeCommitSha,
            mergeMethod:
              inconsistentMerge === "rebase receipt" ? ("rebase" as const) : input.mergeMethod,
          };
        }).pipe(
          Effect.filterOrFail(
            () => !loseReplies,
            () => lost,
          ),
        ),
    }),
  );

  return {
    layer,
    simulatePush: (mode: typeof duringPush) => {
      duringPush = mode;
    },
    simulateMismatch: (mode: typeof inconsistentMerge) => {
      inconsistentMerge = mode;
    },
    failNext,
    setMergeActivity: (read: typeof mergeActivity) => {
      mergeActivity = read;
    },
    getActivityReads: () => activityReads,
    getPushCalls: () => pushCalls,
    getMergeCalls: () => mergeCalls,
    getCreateCalls: () => createCalls,
    prs,
  };
};

const makeRoleLayer = (authorized = () => true, requestAllowed = () => true) =>
  Layer.succeed(
    ProjectRolePort,
    ProjectRolePort.of({
      resolveActor: (session) => {
        if (session.subject === "operator-1" && authorized()) {
          return Effect.succeedSome({
            actorId: SteeringAuthorId.make("operator-1"),
            displayName: TrimmedNonEmptyString.make("Operator"),
            rolesByProject: { [ProjectId.make("proj-1")]: ["operator"] },
            globalOperator: false,
          });
        }
        if (session.subject === "owner-1") {
          return Effect.succeedSome({
            actorId: SteeringAuthorId.make("owner-1"),
            displayName: TrimmedNonEmptyString.make("Owner"),
            rolesByProject: { [ProjectId.make("proj-1")]: ["owner"] },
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
      canAccessRequest: () => Effect.succeed(requestAllowed()),
      listVisibleRequestIds: () => Effect.succeed([]),
      bindRequestProject: () => Effect.void,
      getProjectForRequest: () => Effect.succeedNone,
      listProjectMembers: () => Effect.succeed([]),
      setRole: () => Effect.die("unused"),
      revokeRole: () => Effect.die("unused"),
    }),
  );

describe("ApplicationRevertService", () => {
  it.effect.each([
    "squash",
    "merge",
    "two parents",
    "rebase receipt",
    "missing source head",
    "wrong source head",
    "changed source head",
    "wrong source tree",
    "wrong source base",
    "changed source tree",
    "changed source base",
    "replaced after merge",
    "parked after merge",
    "delivery PR returned on create",
    "concurrent open",
    "concurrent closed",
    "moved head",
  ] as const)("checks landed rollback history and adopts idempotently (T6, %s)", (scenario) =>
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
        const sourceHead = gitSync(repoPath, ["rev-parse", "feat/banner"]);

        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const roles = makeRoleLayer();
        const {
          layer: transport,
          getCreateCalls,
          getMergeCalls,
          getPushCalls,
          prs,
          simulateMismatch,
          simulatePush,
        } = makeRealGitPrTransport(repoPath);
        const pushRace =
          scenario === "concurrent open" ||
          scenario === "concurrent closed" ||
          scenario === "moved head";
        if (pushRace) simulatePush(scenario);
        if (scenario === "two parents" || scenario === "rebase receipt") simulateMismatch(scenario);
        const revertLayer = ApplicationRevertService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(roles, ledger, transport, makeFakeReadOnlyRecoveryGuardPort().layer),
          ),
        );

        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const service = yield* ApplicationRevertService.ApplicationRevertService;

          yield* store.createCorrelation({
            correlationId: "corr-rev-1",
            projectId: "proj-1",
            requestId: "req-rev-1",
            preRunTreeSha,
          });
          yield* store.updateCorrelation("corr-rev-1", {
            prNumber: scenario === "delivery PR returned on create" ? 201 : 10,
            prHeadSha:
              scenario === "missing source head"
                ? null
                : scenario === "wrong source head"
                  ? mergeSha
                  : sourceHead,
            mergeCommitSha: mergeSha,
            landedBaseSha:
              scenario === "wrong source base"
                ? sourceHead
                : gitSync(repoPath, ["rev-parse", "HEAD^1"]),
            landedTreeSha:
              scenario === "wrong source tree"
                ? preRunTreeSha
                : gitSync(repoPath, ["rev-parse", "HEAD^{tree}"]),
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
          const reason = "Rollback regression. Closes #421 and notifies @reviewer";
          const attempt = service.revertRun({
            session: { subject: "operator-1", scopes: [] as never },
            sourceCorrelationId: "corr-rev-1",
            revertMergeMethod: scenario === "merge" ? "merge" : "squash",
            repo: "org/app",
            repoPath,
            worktreeRoot,
            baseBranch: "main",
            reason,
            ...(scenario.endsWith("after merge")
              ? {
                  resolvePostRevertTreeSha: () =>
                    Effect.gen(function* () {
                      yield* store.updateCorrelation(
                        "corr-rev-1",
                        scenario === "parked after merge"
                          ? { status: "remote_unknown_parked" }
                          : { mergeCommitSha: sourceHead },
                      );
                      return gitSync(repoPath, ["rev-parse", "HEAD^{tree}"]);
                    }).pipe(Effect.orDie),
                }
              : {}),
            runVerificationCheck: () =>
              Effect.gen(function* () {
                if (scenario === "changed source head")
                  yield* store.updateCorrelation("corr-rev-1", { prHeadSha: mergeSha });
                if (scenario === "changed source base")
                  yield* store.updateCorrelation("corr-rev-1", { landedBaseSha: sourceHead });
                if (scenario === "changed source tree")
                  yield* store.updateCorrelation("corr-rev-1", { landedTreeSha: preRunTreeSha });
                return { ok: true };
              }).pipe(Effect.orDie),
          });
          if (scenario === "delivery PR returned on create") {
            assert.strictEqual((yield* Effect.flip(attempt)).reason, "invalid_state");
            assert.strictEqual(getCreateCalls(), 1);
            assert.strictEqual(getMergeCalls(), 0);
            assert.strictEqual(gitSync(repoPath, ["rev-parse", "main"]), mergeSha);
            return;
          }
          if (pushRace) {
            const result = yield* Effect.result(attempt);
            assert.strictEqual(getPushCalls(), 1);
            assert.strictEqual(getCreateCalls(), 0);
            if (scenario === "concurrent open") {
              assert.strictEqual(result._tag, "Success");
              if (result._tag === "Success") {
                assert.strictEqual(result.success.operation.revertPrNumber, 198);
                assert.strictEqual(result.success.operation.status, "verified_restored");
              }
              assert.strictEqual(getMergeCalls(), 1);
            } else {
              assert.strictEqual(result._tag, "Failure");
              assert.strictEqual(getMergeCalls(), 0);
              assert.strictEqual(gitSync(repoPath, ["rev-parse", "main"]), mergeSha);
            }
            return;
          }
          if (scenario.endsWith("after merge")) {
            const stopped = yield* Effect.flip(attempt);
            assert.strictEqual(stopped.reason, "invalid_state");
            const saved = yield* store.findRevertBySourceCorrelation("corr-rev-1");
            if (saved._tag === "None") assert.fail("Missing rollback");
            assert.strictEqual(saved.value.status, "merged");
            assert.strictEqual(getMergeCalls(), 1);
            yield* store.updateCorrelation("corr-rev-1", {
              status: "merged",
              mergeCommitSha: mergeSha,
            });
            const recovered = yield* service.revertRun({
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-rev-1",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Verify original release",
            });
            assert.strictEqual(recovered.operation.status, "verified_restored");
            assert.strictEqual(getMergeCalls(), 1);
            return;
          }
          if (scenario.includes("source ")) {
            const failure = yield* Effect.flip(attempt);
            assert.strictEqual(
              failure.reason,
              scenario.startsWith("changed") ? "invalid_state" : "verification_failed",
            );
            assert.strictEqual(getPushCalls(), 0);
            assert.strictEqual(getCreateCalls(), 0);
            assert.strictEqual(getMergeCalls(), 0);
            assert.strictEqual(gitSync(repoPath, ["rev-parse", "main"]), mergeSha);
            return;
          }
          if (scenario === "two parents" || scenario === "rebase receipt") {
            assert.strictEqual((yield* Effect.flip(attempt)).reason, "verification_failed");
            assert.strictEqual(getMergeCalls(), 1);
            const current = yield* store.findRevertBySourceCorrelation("corr-rev-1");
            if (current._tag === "None") assert.fail("Missing rollback receipt");
            assert.notStrictEqual(current.value.status, "verified_restored");
            return;
          }
          const result = yield* attempt;
          assert.strictEqual(result.operation.status, "verified_restored");
          assert.strictEqual(result.operation.reason, reason);
          const commit = gitSync(repoPath, [
            "show",
            "-s",
            "--format=%B",
            result.operation.revertCommitSha!,
          ]);
          for (const published of [commit, prs[0]!.body]) {
            assert.include(published, "Rollback regression");
            assert.notInclude(published, "Closes #421");
            assert.notInclude(published, "@reviewer");
          }
          assert.isTrue(result.exactTreeMatch);
          assert.isFalse(result.adoptedExisting);
          assert.strictEqual(result.operation.postRevertTreeSha, preRunTreeSha);
          assert.strictEqual(getCreateCalls(), 1);
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(repoPath, "app.txt"), "utf8"),
            "line1\nline2\n",
          );

          // 3. Retry adopts existing revert idempotently with zero duplicate PRs
          const retryInput = {
            session: { subject: "operator-1", scopes: [] as never },
            sourceCorrelationId: "corr-rev-1",
            repo: "org/app",
            repoPath,
            worktreeRoot,
            baseBranch: "main",
            reason: "Revert regression",
          };
          const retry = yield* service.revertRun(retryInput);
          assert.isTrue(retry.adoptedExisting);
          assert.strictEqual(retry.operation.revertId, result.operation.revertId);

          yield* store.updateRevertOperation(result.operation.revertId, {
            revertPrNumber: 10,
            revertPrUrl: "https://github.com/org/app/pull/10",
          });
          assert.strictEqual(
            (yield* Effect.flip(service.revertRun(retryInput))).reason,
            "invalid_state",
          );
          yield* store.updateRevertOperation(result.operation.revertId, {
            revertPrNumber: result.operation.revertPrNumber,
            revertPrUrl: result.operation.revertPrUrl,
          });

          for (const patch of [
            { revertPrUrl: null },
            { revertPrNumber: null, revertPrUrl: null },
            { postRevertTreeSha: null },
            { exactTreeMatch: false },
          ]) {
            yield* store.updateRevertOperation(result.operation.revertId, patch);
            const denied = yield* Effect.flip(service.revertRun(retryInput));
            assert.strictEqual(denied.reason, "verification_failed");
            yield* store.updateRevertOperation(result.operation.revertId, {
              revertPrNumber: result.operation.revertPrNumber,
              revertPrUrl: result.operation.revertPrUrl,
              postRevertTreeSha: result.operation.postRevertTreeSha,
              exactTreeMatch: result.operation.exactTreeMatch,
            });
          }
          assert.strictEqual(getMergeCalls(), 1);

          if (scenario === "merge") {
            yield* store.updateCorrelation("corr-rev-1", { prNumber: 11 });
          } else {
            retryInput.repo = "org/other";
          }
          const mismatch = yield* Effect.flip(service.revertRun(retryInput));
          assert.strictEqual(mismatch.reason, "invalid_state");
          assert.strictEqual(getCreateCalls(), 1);
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect.each(["squash", "merge"] as const)(
    "reconciles lost create and merge replies across stale reads without replay, preserves later work and parks conflicts (%s)",
    (method) =>
      Effect.gen(function* () {
        const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
        try {
          // An older, already reverted release has the same inverse patch.
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nfeature-v1\nline2\n");
          gitSync(repoPath, ["commit", "-am", "previous release"]);
          gitSync(repoPath, ["revert", "--no-edit", "HEAD"]);
          const earlierUndo = gitSync(repoPath, ["rev-parse", "HEAD"]);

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
          const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
            Layer.provide(sqlite),
          );
          const remote = NodePath.join(tempDir, "origin.git");
          gitSync(repoPath, ["clone", "--bare", repoPath, remote]);
          gitSync(repoPath, ["remote", "add", "origin", remote]);
          let authorized = true;
          let revokeAtLookup = true;
          let checksPassed = false;
          let revokeDuringReview = true;
          let requestAllowed = true;
          const roles = makeRoleLayer(
            () => authorized,
            () => requestAllowed,
          );
          const {
            layer: transport,
            getCreateCalls,
            getMergeCalls,
            getPushCalls,
            prs,
          } = makeRealGitPrTransport(
            repoPath,
            true,
            () => {
              if (revokeAtLookup) authorized = false;
            },
            () => {
              if (checksPassed && revokeDuringReview) requestAllowed = false;
              return checksPassed;
            },
          );
          const revertLayer = ApplicationRevertService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(roles, ledger, transport, makeFakeReadOnlyRecoveryGuardPort().layer),
            ),
          );

          yield* Effect.gen(function* () {
            yield* runExecutionLedgerMigrations();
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

            const request = {
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-intervening",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Revert PR #20 without losing intervening commit",
            };
            const revoked = yield* Effect.flip(
              service.revertRun({
                ...request,
                runVerificationCheck: () =>
                  Effect.sync(() => {
                    authorized = false;
                    return { ok: true };
                  }),
              }),
            );
            assert.strictEqual(revoked.reason, "not_permitted");
            assert.strictEqual(getCreateCalls(), 0);
            authorized = true;
            const revokedAtLookup = yield* Effect.flip(service.revertRun(request));
            assert.strictEqual(revokedAtLookup.reason, "not_permitted");
            assert.strictEqual(getPushCalls(), 0);
            assert.strictEqual(getCreateCalls(), 0);
            revokeAtLookup = false;
            authorized = true;
            requestAllowed = false;
            const denied = yield* Effect.flip(service.revertRun(request));
            assert.strictEqual(denied.reason, "not_permitted");
            assert.strictEqual(getPushCalls(), 0);
            requestAllowed = true;
            const created = yield* service.revertRun(request);
            assert.strictEqual(getPushCalls(), 1);
            assert.strictEqual(created.operation.status, "checking");
            assert.include(created.operation.errorMessage ?? "", "unconfirmed");
            // The retry's stale read finds no PR; the read after pushing finds it, so nothing is created twice.
            const absent = yield* Effect.flip(service.revertRun(request));
            assert.include(absent.message, "Waiting for required checks");
            const retried = yield* store.findRevertBySourceCorrelation(request.sourceCorrelationId);
            if (retried._tag === "None") assert.fail("Missing revert receipt");
            assert.strictEqual(retried.value.revertId, created.operation.revertId);
            assert.strictEqual(getCreateCalls(), 1);
            assert.strictEqual(getMergeCalls(), 0);
            const opened = prs[0]!;
            prs[0] = { ...opened, prUrl: "https://github.com/org/other/pull/201" };
            const wrongTarget = yield* Effect.flip(service.revertRun(request));
            assert.strictEqual(wrongTarget.reason, "invalid_state");
            const saved = yield* store.findRevertBySourceCorrelation(request.sourceCorrelationId);
            if (saved._tag === "None") assert.fail("Missing revert receipt");
            assert.strictEqual(saved.value.revertPrUrl, "https://github.com/org/app/pull/201");
            prs[0] = opened;
            const held = yield* Effect.flip(service.revertRun(request));
            assert.strictEqual(held.reason, "transport_error");
            assert.include(held.message, "Waiting for required checks");
            assert.strictEqual(getMergeCalls(), 0);
            checksPassed = true;
            const deniedDuringReview = yield* Effect.flip(service.revertRun(request));
            assert.strictEqual(deniedDuringReview.reason, "not_permitted");
            assert.strictEqual(getMergeCalls(), 0);
            revokeDuringReview = false;
            requestAllowed = true;
            const pending = yield* service.revertRun({ ...request, revertMergeMethod: method });
            assert.strictEqual(pending.operation.status, "pr_opened");
            assert.strictEqual(getMergeCalls(), 1);
            assert.include(pending.operation.errorMessage ?? "", "unconfirmed");
            const stale = yield* service.revertRun(request);
            assert.strictEqual(stale.operation.status, "pr_opened");
            NodeFS.writeFileSync(NodePath.join(repoPath, "after.txt"), "after merge\n");
            gitSync(repoPath, ["add", "after.txt"]);
            gitSync(repoPath, ["commit", "-m", "later work after lost merge acknowledgement"]);
            const tip = gitSync(repoPath, ["rev-parse", "HEAD"]);
            const receipt = prs[0]!;
            prs[0] = { ...receipt, mergeMethod: "rebase" };
            assert.strictEqual(
              (yield* Effect.flip(service.revertRun(request))).reason,
              "verification_failed",
            );
            prs[0] = { ...receipt, mergeCommitSha: earlierUndo };
            const staleReceipt = yield* Effect.flip(service.revertRun(request));
            assert.strictEqual(staleReceipt.reason, "verification_failed");
            assert.strictEqual(getMergeCalls(), 1);
            prs[0] = receipt;
            gitSync(remote, ["update-ref", "-d", "refs/heads/main"]);
            const deleted = yield* Effect.flip(service.revertRun(request));
            assert.strictEqual(deleted.reason, "invalid_state");
            const parked = yield* store.findRevertBySourceCorrelation(request.sourceCorrelationId);
            if (parked._tag === "None") assert.fail("Missing recorded revert");
            assert.notStrictEqual(parked.value.status, "verified_restored");
            gitSync(repoPath, ["push", "origin", "main"]);
            prs[0] = { ...receipt, prUrl: "https://github.com/Org/App/pull/201" };
            // Recording a revert that already landed must not wait on a build that cannot run now.
            const res = yield* service.revertRun({
              ...request,
              runVerificationCheck: () =>
                Effect.succeed({
                  ok: false,
                  blocked: true,
                  detail: "The build preset is disabled.",
                }),
            });
            assert.strictEqual(gitSync(repoPath, ["rev-parse", "HEAD"]), tip);
            assert.strictEqual(res.operation.revertId, created.operation.revertId);
            assert.isNull(res.operation.errorMessage);
            assert.strictEqual(getCreateCalls(), 1);
            assert.strictEqual(getMergeCalls(), 1);
            assert.strictEqual(res.operation.status, "verified_restored");
            const landed = yield* store.getRevertOperation(res.operation.revertId);
            if (landed._tag === "None") assert.fail("Missing confirmed revert");
            assert.strictEqual(landed.value.revertMergeMethod, method);
            assert.strictEqual(landed.value.revertMergeSha, receipt.mergeCommitSha);
            assert.strictEqual(
              landed.value.revertMergeBaseSha,
              gitSync(repoPath, ["rev-parse", `${receipt.mergeCommitSha}^1`]),
            );
            // Exact tree parity is false because the unrelated intervening commit was preserved!
            assert.isFalse(res.exactTreeMatch);
            const replay = yield* service.revertRun(request);
            assert.isTrue(replay.adoptedExisting);
            assert.isFalse(replay.exactTreeMatch);
            assert.strictEqual(getMergeCalls(), 1);
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(repoPath, "app.txt"), "utf8"),
              "line1\nline2\n",
            );
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(repoPath, "other.txt"), "utf8"),
              "important intervening work\n",
            );

            gitSync(repoPath, ["remote", "remove", "origin"]);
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
              preRunTreeSha: gitSync(repoPath, ["rev-parse", `${commitA}^1^{tree}`]),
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
            assert.include(conflictRes.operation.errorMessage ?? "", "app.txt");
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
          const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
            Layer.provide(sqlite),
          );
          const roles = makeRoleLayer();
          const {
            layer: transport,
            getPushCalls,
            getCreateCalls,
            getMergeCalls,
          } = makeRealGitPrTransport(repoPath);
          const revertLayer = ApplicationRevertService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(roles, ledger, transport, makeFakeReadOnlyRecoveryGuardPort().layer),
            ),
          );

          yield* Effect.gen(function* () {
            yield* runExecutionLedgerMigrations();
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

            const revert = () =>
              service.revertRun({
                session: { subject: "operator-1", scopes: [] as never },
                sourceCorrelationId: "corr-rebase-1",
                repo: "org/app",
                repoPath,
                worktreeRoot,
                baseBranch: "main",
                reason: "Revert multi-commit rebase PR",
              });
            assert.strictEqual((yield* Effect.flip(revert())).reason, "invalid_state");
            yield* store.updateCorrelation("corr-rebase-1", { sourceLandedShas: [sha2] });
            assert.strictEqual((yield* Effect.flip(revert())).reason, "verification_failed");
            assert.strictEqual(gitSync(repoPath, ["rev-parse", "main"]), sha2);
            yield* store.updateCorrelation("corr-rebase-1", {
              baseSha: gitSync(repoPath, ["rev-parse", `${sha1}^1`]),
            });
            assert.strictEqual((yield* Effect.flip(revert())).reason, "verification_failed");
            assert.strictEqual(getPushCalls(), 0);
            assert.strictEqual(getCreateCalls(), 0);
            assert.strictEqual(getMergeCalls(), 0);
            assert.strictEqual(gitSync(repoPath, ["rev-parse", "main"]), sha2);
            yield* store.updateCorrelation("corr-rebase-1", { sourceLandedShas: [sha1, sha2] });
            const res = yield* revert();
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
          const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
            Layer.provide(sqlite),
          );
          const roles = makeRoleLayer();
          const { layer: transport } = makeRealGitPrTransport(repoPath);
          const revertLayer = ApplicationRevertService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(roles, ledger, transport, makeFakeReadOnlyRecoveryGuardPort().layer),
            ),
          );

          yield* Effect.gen(function* () {
            yield* runExecutionLedgerMigrations();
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
            assert.strictEqual(gitSync(repoPath, ["rev-parse", "main"]), mergeSha);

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
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const roles = makeRoleLayer();
        const { layer: transport } = makeRealGitPrTransport(repoPath);
        const revertLayer = ApplicationRevertService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(roles, ledger, transport, makeFakeReadOnlyRecoveryGuardPort().layer),
          ),
        );

        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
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
          assert.strictEqual(gitSync(repoPath, ["rev-parse", "main"]), mergeSha);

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

  it.effect.each([
    "stable",
    "separate lines",
    "nearby later edit",
    "one unchanged line",
    "zero display context",
    "colored diff",
    "between two changes",
    "added header",
    "push",
    "merge",
    "source",
    "source host",
    "source pin",
    "pin change",
    "prBranch",
    "prDecisionId",
    "interpretedRunId",
    "pmThreadId",
    "pmActorId",
    "host change",
    "host setting",
    "project settings",
    "receipt",
    "amend",
    "dirty",
  ] as const)("retains earlier work and stops on changes to the rollback target (%s)", (boundary) =>
    Effect.gen(function* () {
      const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
      try {
        if (boundary === "zero display context") gitSync(repoPath, ["config", "diff.context", "0"]);
        if (boundary === "colored diff") gitSync(repoPath, ["config", "color.diff", "always"]);
        if (boundary === "between two changes")
          gitSync(repoPath, ["config", "diff.interHunkContext", "10"]);
        const editLine =
          boundary === "one unchanged line" ||
          boundary === "zero display context" ||
          boundary === "colored diff"
            ? "line3"
            : boundary === "nearby later edit" || boundary === "between two changes"
              ? "line4"
              : boundary === "separate lines"
                ? "line6"
                : null;
        const laterEdit = editLine !== null || boundary === "added header";
        const shouldLand = boundary === "stable" || laterEdit;
        const sourceChanged = [
          "prBranch",
          "prDecisionId",
          "interpretedRunId",
          "pmThreadId",
          "pmActorId",
        ].includes(boundary);
        const tail = laterEdit ? "line3\nline4\nline5\nline6\n" : "";
        const expected =
          (boundary === "added header" ? "header\n" : "") +
          "line1\nline2\n" +
          (editLine ? tail.replace(editLine, "later fix") : tail);
        const prepareBaseSha = gitSync(repoPath, ["rev-parse", "HEAD"]);

        // Unrelated PR lands on main BETWEEN prepareSession and sourceMergeSha
        NodeFS.writeFileSync(NodePath.join(repoPath, "other.txt"), "unrelated PR\n");
        NodeFS.appendFileSync(NodePath.join(repoPath, "app.txt"), tail);
        gitSync(repoPath, ["add", "other.txt", "app.txt"]);
        gitSync(repoPath, ["commit", "-m", "chore: unrelated PR landed before merge"]);

        // Now source PR merges onto main
        const withFeature = (text: string) => {
          const first = text.replace("line2", "feature\nline2");
          return boundary === "between two changes"
            ? first.replace("line6", "second feature\nline6")
            : first;
        };
        NodeFS.writeFileSync(
          NodePath.join(repoPath, "app.txt"),
          withFeature("line1\nline2\n" + tail),
        );
        gitSync(repoPath, ["add", "app.txt"]);
        gitSync(repoPath, ["commit", "-m", "feat: source PR"]);
        const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);

        if (laterEdit) {
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), withFeature(expected));
          gitSync(repoPath, ["commit", "-am", "unrelated later change in app.txt"]);
        }

        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const roles = makeRoleLayer();
        const remote = NodePath.join(tempDir, "origin.git");
        if (!shouldLand) {
          gitSync(repoPath, ["checkout", "-b", "hotfix"]);
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "urgent later edit\n");
          gitSync(repoPath, ["commit", "-am", "hotfix on same lines"]);
          gitSync(repoPath, ["checkout", "main"]);
        }
        gitSync(repoPath, ["clone", "--bare", repoPath, remote]);
        gitSync(repoPath, ["remote", "add", "origin", remote]);
        const config = { GH_HOST: "github.com" };
        const advance = () =>
          gitSync(remote, ["update-ref", "refs/heads/main", "refs/heads/hotfix"]);
        const {
          layer: transport,
          getPushCalls,
          getCreateCalls,
          getMergeCalls,
        } = makeRealGitPrTransport(
          repoPath,
          false,
          () => {
            if (boundary === "push") advance();
            if (boundary === "host setting") config.GH_HOST = "second.invalid";
          },
          () => {
            if (boundary === "merge") advance();
            return true;
          },
        );
        const revertLayer = ApplicationRevertService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(roles, ledger, transport, makeFakeReadOnlyRecoveryGuardPort().layer),
          ),
        );

        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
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
            prBranch: "factory/source",
            prDecisionId: "gate:run:review:release",
            interpretedRunId: "run",
            pmThreadId: "req-pre-merge-intervening",
            pmActorId: "pm-1",
            prHost: boundary === "source pin" ? "previous.test" : "github.com",
            prUrl:
              boundary === "source host"
                ? "https://previous.test/org/app/pull/42"
                : "https://github.com/org/app/pull/42",
            mergeCommitSha: mergeSha,
            mergeMethod: "squash",
            status: "merged",
          });

          let projectMatches = true;
          const undo = service
            .revertRun({
              checkTarget: Effect.sync(() => projectMatches),
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-pre-merge-intervening",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Revert with unrelated PR landed before source merge",
              runVerificationCheck: ({ workspacePath }) =>
                Effect.gen(function* () {
                  if (shouldLand) {
                    assert.strictEqual(
                      NodeFS.readFileSync(NodePath.join(workspacePath, "app.txt"), "utf8"),
                      expected,
                    );
                  }
                  if (boundary === "amend" || boundary === "dirty") {
                    NodeFS.writeFileSync(
                      NodePath.join(workspacePath, "app.txt"),
                      "untested edit\n",
                    );
                    if (boundary === "amend")
                      gitSync(workspacePath, ["commit", "--amend", "-a", "--no-edit"]);
                  }
                  if (boundary === "project settings") projectMatches = false;
                  if (sourceChanged) {
                    yield* store.updateCorrelation("corr-pre-merge-intervening", {
                      [boundary]: "replacement",
                    });
                  }
                  if (boundary === "pin change") {
                    yield* store.updateCorrelation("corr-pre-merge-intervening", {
                      prHost: "previous.test",
                    });
                  }
                  if (boundary === "host change") {
                    yield* store.updateCorrelation("corr-pre-merge-intervening", {
                      prUrl: "https://previous.test/org/app/pull/42",
                    });
                  }
                  if (boundary === "source") {
                    yield* store.updateCorrelation("corr-pre-merge-intervening", {
                      mergeCommitSha: prepareBaseSha,
                    });
                  }
                  if (boundary === "receipt") {
                    const current = yield* store.findRevertBySourceCorrelation(
                      "corr-pre-merge-intervening",
                    );
                    if (current._tag === "None") assert.fail("Missing rollback");
                    yield* store.updateRevertOperation(current.value.revertId, {
                      status: "pr_opened",
                      revertPrNumber: 123,
                      revertPrUrl: "https://github.com/org/app/pull/123",
                    });
                  }
                  return { ok: true };
                }).pipe(Effect.orDie),
            })
            .pipe(
              Effect.provideService(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromUnknown(config),
              ),
            );

          if (!shouldLand) {
            const failure = yield* Effect.flip(undo);
            assert.strictEqual(getMergeCalls(), 0);
            assert.strictEqual(getPushCalls(), boundary === "merge" ? 1 : 0);
            assert.strictEqual(getCreateCalls(), boundary === "merge" ? 1 : 0);
            if (boundary === "amend" || boundary === "dirty") {
              assert.strictEqual(failure.reason, "verification_failed");
              assert.strictEqual(gitSync(remote, ["rev-parse", "main"]), mergeSha);
              return;
            }
            if (boundary === "receipt") {
              const saved = yield* store.findRevertBySourceCorrelation(
                "corr-pre-merge-intervening",
              );
              if (saved._tag === "None") assert.fail("Missing rollback");
              assert.strictEqual(saved.value.revertPrNumber, 123);
              return;
            }
            if (
              sourceChanged ||
              boundary === "source" ||
              boundary === "source host" ||
              boundary === "source pin" ||
              boundary === "pin change" ||
              boundary === "host change" ||
              boundary === "project settings"
            ) {
              assert.strictEqual(failure.reason, "invalid_state");
              assert.strictEqual(gitSync(remote, ["rev-parse", "main"]), mergeSha);
              return;
            }
            if (boundary === "host setting") {
              assert.include(failure.message, "review the rollback target");
              assert.strictEqual(gitSync(remote, ["rev-parse", "main"]), mergeSha);
              return;
            }
            if (boundary === "merge") {
              // The PR exists by now, so the reply must not claim nothing was written.
              assert.notInclude(failure.message, "before writing to GitHub");
              assert.include(failure.message, "so Factory did not merge revert PR #");
            } else {
              assert.include(failure.message, "so Factory stopped before writing to GitHub");
            }
            assert.strictEqual(gitSync(remote, ["show", "main:app.txt"]), "urgent later edit");
            return;
          }
          const res = yield* undo;
          assert.strictEqual(getPushCalls(), 1);
          assert.strictEqual(getCreateCalls(), 1);
          assert.strictEqual(getMergeCalls(), 1);
          assert.strictEqual(res.operation.status, "verified_restored");
          assert.strictEqual(gitSync(remote, ["show", "main:app.txt"]), expected.trimEnd());
          assert.strictEqual(gitSync(remote, ["show", "main:other.txt"]), "unrelated PR");
          assert.isFalse(res.exactTreeMatch);
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(repoPath, "app.txt"), "utf8"),
            expected,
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

  it.effect(
    "rebuilds an unpublished rollback after an unrelated commit lands during its push",
    () =>
      Effect.gen(function* () {
        const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
        try {
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nfeature\nline2\n");
          gitSync(repoPath, ["commit", "-am", "feat: source PR"]);
          const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
          let landUnrelated = true;
          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
            Layer.provide(sqlite),
          );
          const roles = makeRoleLayer();
          const {
            layer: transport,
            getPushCalls,
            getCreateCalls,
            getMergeCalls,
          } = makeRealGitPrTransport(repoPath, false, () => {
            if (!landUnrelated) return;
            landUnrelated = false;
            NodeFS.writeFileSync(NodePath.join(repoPath, "other.txt"), "later unrelated\n");
            gitSync(repoPath, ["commit", "-am", "chore: unrelated change during push"]);
          });
          const revertLayer = ApplicationRevertService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(roles, ledger, transport, makeFakeReadOnlyRecoveryGuardPort().layer),
            ),
          );
          yield* Effect.gen(function* () {
            yield* runExecutionLedgerMigrations();
            const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
            const service = yield* ApplicationRevertService.ApplicationRevertService;
            yield* store.createCorrelation({
              correlationId: "corr-push-race",
              projectId: "proj-1",
              requestId: "req-push-race",
              preRunTreeSha,
            });
            yield* store.updateCorrelation("corr-push-race", {
              prNumber: 43,
              mergeCommitSha: mergeSha,
              mergeMethod: "squash",
              status: "merged",
            });
            const undo = service.revertRun({
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-push-race",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Roll back after a push race",
            });
            const first = yield* Effect.flip(undo);
            assert.include(first.message, "The base branch moved");
            assert.strictEqual(getCreateCalls(), 0);
            const stale = yield* store.findRevertBySourceCorrelation("corr-push-race");
            if (stale._tag === "None") assert.fail("Missing rollback");

            const res = yield* undo;
            assert.strictEqual(res.operation.status, "verified_restored");
            assert.notStrictEqual(res.operation.revertId, stale.value.revertId);
            const retired = yield* store.getRevertOperation(stale.value.revertId);
            if (retired._tag === "None") assert.fail("Missing retired rollback");
            assert.strictEqual(retired.value.status, "failed");
            // Written before the rebuild runs, so it must not claim the rebuild happened.
            assert.strictEqual(
              retired.value.errorMessage,
              "Base advanced before the revert PR was opened. Retired so it can be rebuilt on the new base.",
            );
            assert.isNull(retired.value.revertPrNumber);
            assert.isFalse(res.exactTreeMatch);
            assert.strictEqual(gitSync(repoPath, ["show", "main:app.txt"]), "line1\nline2");
            assert.strictEqual(gitSync(repoPath, ["show", "main:other.txt"]), "later unrelated");
            assert.strictEqual(getPushCalls(), 1);
            assert.strictEqual(getCreateCalls(), 1);
            assert.strictEqual(getMergeCalls(), 1);
          }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("never rebuilds a rollback whose PR request went unanswered after the base moves", () =>
    Effect.gen(function* () {
      const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
      try {
        NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nfeature\nline2\n");
        gitSync(repoPath, ["commit", "-am", "feat: source PR"]);
        const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const roles = makeRoleLayer();
        // GitHub opens the PR, the reply is lost and the next PR list is stale and empty.
        const fake = makeRealGitPrTransport(repoPath, true);
        const revertLayer = ApplicationRevertService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(roles, ledger, fake.layer, makeFakeReadOnlyRecoveryGuardPort().layer),
          ),
        );
        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const service = yield* ApplicationRevertService.ApplicationRevertService;
          yield* store.createCorrelation({
            correlationId: "corr-lost-create",
            projectId: "proj-1",
            requestId: "req-lost-create",
            preRunTreeSha,
          });
          yield* store.updateCorrelation("corr-lost-create", {
            prNumber: 45,
            mergeCommitSha: mergeSha,
            mergeMethod: "squash",
            status: "merged",
          });
          const undo = service.revertRun({
            session: { subject: "operator-1", scopes: [] as never },
            sourceCorrelationId: "corr-lost-create",
            repo: "org/app",
            repoPath,
            worktreeRoot,
            baseBranch: "main",
            reason: "Roll back after a lost create reply",
          });
          const first = yield* undo;
          assert.include(first.operation.errorMessage ?? "", "unconfirmed");
          assert.strictEqual(fake.prs.length, 1);
          NodeFS.writeFileSync(NodePath.join(repoPath, "other.txt"), "later unrelated\n");
          gitSync(repoPath, ["commit", "-am", "chore: unrelated change after the create"]);

          const held = yield* Effect.flip(undo);
          assert.include(held.message, `factory/revert-${first.operation.revertId}`);
          const row = yield* store.getRevertOperation(first.operation.revertId);
          if (row._tag === "None") assert.fail("Missing rollback");
          assert.notStrictEqual(row.value.status, "failed");
          assert.include(row.value.errorMessage ?? "", "unconfirmed");
          // The board shows the held rollback with the reason, so it is not silently stuck.
          assert.include(row.value.errorMessage ?? "", held.message);
          // The PR the lost reply hid shows up on the next read; still no second one.
          const later = yield* Effect.flip(undo);
          assert.include(later.message, "was awaiting review, so Factory will not merge it");
          assert.deepStrictEqual([fake.getCreateCalls(), fake.prs.length], [1, 1]);
          const latest = yield* store.findRevertBySourceCorrelation("corr-lost-create");
          if (latest._tag === "None") assert.fail("Missing rollback");
          assert.strictEqual(latest.value.revertId, first.operation.revertId);
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, fake.layer, revertLayer)));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect.each([
    "GitHub never opened it",
    "a PR turned up after all",
    "an operator asks",
    "a late PR from the retired branch",
  ] as const)("an owner releases a held rollback only once GitHub shows no PR (%s)", (scenario) =>
    Effect.gen(function* () {
      const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
      try {
        NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nfeature\nline2\n");
        gitSync(repoPath, ["commit", "-am", "feat: source PR"]);
        const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const roles = makeRoleLayer();
        let pushes = 0;
        let heldBranch = "";
        const fake = makeRealGitPrTransport(repoPath, false, () => {
          pushes += 1;
          // The retired branch's PR shows up while the rebuild is pushing.
          if (scenario === "a late PR from the retired branch" && pushes === 2) {
            fake.prs.push({
              prNumber: 199,
              prUrl: "https://github.com/org/app/pull/199",
              state: "open",
              baseBranch: "main",
              headBranch: heldBranch,
              headSha: heldSha,
              body: latePrBody,
            });
          }
        });
        let latePrBody = "";
        let heldSha = "";
        const revertLayer = ApplicationRevertService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(roles, ledger, fake.layer, makeFakeReadOnlyRecoveryGuardPort().layer),
          ),
        );
        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const service = yield* ApplicationRevertService.ApplicationRevertService;
          yield* store.createCorrelation({
            correlationId: "corr-held",
            projectId: "proj-1",
            requestId: "req-held",
            preRunTreeSha,
          });
          yield* store.updateCorrelation("corr-held", {
            prNumber: 46,
            mergeCommitSha: mergeSha,
            mergeMethod: "squash",
            status: "merged",
          });
          const run = (subject: string, release?: string) =>
            service.revertRun({
              session: { subject, scopes: [] as never },
              sourceCorrelationId: "corr-held",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Roll back a held rollback",
              ...(release ? { releaseUnopenedPr: { revertBranch: release } } : {}),
            });
          // The create gets no answer and GitHub truly never opened the PR.
          fake.failNext.create = new GitHubPrTransportError({
            reason: "ambiguous_readback",
            message: "gh pr create timed out",
          });
          const first = yield* run("owner-1");
          assert.include(first.operation.errorMessage ?? "", "unconfirmed");
          heldBranch = first.operation.revertBranch;
          heldSha = first.operation.revertCommitSha!;
          latePrBody = `<!-- factory-revert-marker:${first.operation.revertId}:corr-held -->`;
          NodeFS.writeFileSync(NodePath.join(repoPath, "other.txt"), "later unrelated\n");
          gitSync(repoPath, ["commit", "-am", "chore: unrelated change"]);
          const held = yield* Effect.flip(run("owner-1"));
          assert.include(held.message, heldBranch);

          if (scenario === "an operator asks") {
            const refused = yield* Effect.flip(run("operator-1", heldBranch));
            assert.strictEqual(refused.reason, "not_permitted");
            assert.deepStrictEqual([fake.getCreateCalls(), fake.prs.length], [0, 0]);
            return;
          }
          if (scenario === "a PR turned up after all") {
            fake.prs.push({
              prNumber: 199,
              prUrl: "https://github.com/org/app/pull/199",
              state: "open",
              baseBranch: "main",
              headBranch: heldBranch,
              headSha: first.operation.revertCommitSha!,
              body: yield* Effect.sync(() => latePrBody),
            });
            const adopted = yield* Effect.flip(run("owner-1", heldBranch));
            assert.include(adopted.message, "PR #199");
            const row = yield* store.getRevertOperation(first.operation.revertId);
            if (row._tag === "None") assert.fail("Missing rollback");
            assert.strictEqual(row.value.revertPrNumber, 199);
            assert.notStrictEqual(row.value.status, "failed");
            assert.deepStrictEqual([fake.getCreateCalls(), fake.prs.length], [0, 1]);
            return;
          }
          if (scenario === "a late PR from the retired branch") {
            const blocked = yield* Effect.flip(run("owner-1", heldBranch));
            assert.include(blocked.message, heldBranch);
            assert.include(blocked.message, "#199");
            assert.strictEqual(fake.getCreateCalls(), 0);
            return;
          }
          const released = yield* run("owner-1", heldBranch);
          assert.strictEqual(released.operation.status, "verified_restored");
          assert.notStrictEqual(released.operation.revertId, first.operation.revertId);
          const retired = yield* store.getRevertOperation(first.operation.revertId);
          if (retired._tag === "None") assert.fail("Missing retired rollback");
          assert.strictEqual(retired.value.status, "failed");
          assert.include(retired.value.errorMessage ?? "", "owner-1");
          assert.include(retired.value.errorMessage ?? "", heldBranch);
          // Asking again changes nothing.
          const again = yield* run("owner-1", heldBranch);
          assert.strictEqual(again.operation.revertId, released.operation.revertId);
          assert.deepStrictEqual([fake.getCreateCalls(), fake.getMergeCalls()], [1, 1]);
          assert.strictEqual(gitSync(repoPath, ["show", "main:app.txt"]), "line1\nline2");
          assert.strictEqual(gitSync(repoPath, ["show", "main:other.txt"]), "later unrelated");
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, fake.layer, revertLayer)));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect.each([
    "create refused",
    "create unanswered",
    "merge refused",
    "merge queued",
    "merge activity unreadable",
    "merge landed behind a stale open read",
  ] as const)(
    "retries an unconfirmed revert write only once GitHub shows it did not happen (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
        try {
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nfeature\nline2\n");
          gitSync(repoPath, ["commit", "-am", "feat: source PR"]);
          const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
            Layer.provide(sqlite),
          );
          const roles = makeRoleLayer();
          const fake = makeRealGitPrTransport(repoPath);
          const revertLayer = ApplicationRevertService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(roles, ledger, fake.layer, makeFakeReadOnlyRecoveryGuardPort().layer),
            ),
          );
          yield* Effect.gen(function* () {
            yield* runExecutionLedgerMigrations();
            const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
            const service = yield* ApplicationRevertService.ApplicationRevertService;
            yield* store.createCorrelation({
              correlationId: "corr-unconfirmed",
              projectId: "proj-1",
              requestId: "req-unconfirmed",
              preRunTreeSha,
            });
            yield* store.updateCorrelation("corr-unconfirmed", {
              prNumber: 44,
              mergeCommitSha: mergeSha,
              mergeMethod: "squash",
              status: "merged",
            });
            const undo = service.revertRun({
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-unconfirmed",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Roll back after an unconfirmed write",
            });
            const refusal = "gh pr create failed for org/app: GraphQL: Base ref must be a branch";
            if (scenario === "create refused" || scenario === "create unanswered") {
              fake.failNext.create = new GitHubPrTransportError(
                scenario === "create refused"
                  ? { reason: "create_failed", message: refusal }
                  : { reason: "ambiguous_readback", message: "gh pr create timed out" },
              );
              const first = yield* undo;
              assert.strictEqual(fake.getCreateCalls(), 0);
              if (scenario === "create unanswered") {
                // A retry that finds no PR creates it; GitHub refuses a second open one.
                assert.include(first.operation.errorMessage ?? "", "unconfirmed");
              } else {
                // GitHub refused the request, so no PR exists and the error is the reason shown.
                assert.strictEqual(
                  first.operation.errorMessage,
                  `Revert PR was not created: ${refusal}`,
                );
              }
              assert.isNull(first.operation.revertPrNumber);
            } else if (scenario === "merge landed behind a stale open read") {
              fake.failNext.mergeReply = true;
              const first = yield* undo;
              assert.include(first.operation.errorMessage ?? "", "unconfirmed");
              assert.strictEqual(fake.getMergeCalls(), 1);
              // The PR list and the activity read both still show it open.
              fake.setMergeActivity(() => Effect.succeed({ status: "idle" }));
            } else {
              fake.failNext.merge = new GitHubPrTransportError({
                reason: "merge_failed",
                message: "gh pr merge #201 failed: GraphQL: Pull request is not mergeable",
              });
              const first = yield* undo;
              assert.strictEqual(first.operation.status, "pr_opened");
              assert.include(first.operation.errorMessage ?? "", "unconfirmed");
              assert.strictEqual(fake.getMergeCalls(), 0);
              if (scenario !== "merge refused") {
                fake.setMergeActivity(() =>
                  scenario === "merge queued"
                    ? Effect.succeed({ status: "active", detail: "PR #201 is in the merge queue." })
                    : Effect.fail(
                        new GitHubPrTransportError({
                          reason: "readback_failed",
                          message: "GitHub did not answer.",
                        }),
                      ),
                );
                const held = yield* undo;
                assert.strictEqual(held.operation.status, "pr_opened");
                assert.include(held.operation.errorMessage ?? "", "unconfirmed");
                assert.include(
                  held.operation.errorMessage ?? "",
                  scenario === "merge queued"
                    ? "PR #201 is in the merge queue."
                    : "GitHub did not answer.",
                );
                assert.strictEqual(fake.getMergeCalls(), 0);
                assert.strictEqual(fake.getActivityReads(), 1);
                // Checking again repeats the read.
                fake.setMergeActivity(() => Effect.succeed({ status: "idle" }));
              }
            }
            const res = yield* undo;
            assert.strictEqual(res.operation.status, "verified_restored");
            assert.isNull(res.operation.errorMessage);
            assert.strictEqual(fake.getCreateCalls(), 1);
            assert.strictEqual(fake.getMergeCalls(), 1);
            assert.strictEqual(
              fake.getActivityReads(),
              scenario.startsWith("create")
                ? 0
                : scenario === "merge refused" || scenario.startsWith("merge landed")
                  ? 1
                  : 2,
            );
            assert.strictEqual(fake.prs.length, 1);
          }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, fake.layer, revertLayer)));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect.each(["failed", "blocked"] as const)(
    "publishes no rollback whose project check %s and says why",
    (outcome) =>
      Effect.gen(function* () {
        const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
        try {
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nfeature\nline2\n");
          gitSync(repoPath, ["commit", "-am", "feat: source PR"]);
          const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
            Layer.provide(sqlite),
          );
          const roles = makeRoleLayer();
          const {
            layer: transport,
            getPushCalls,
            getCreateCalls,
            getMergeCalls,
          } = makeRealGitPrTransport(repoPath, false);
          const revertLayer = ApplicationRevertService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(roles, ledger, transport, makeFakeReadOnlyRecoveryGuardPort().layer),
            ),
          );
          yield* Effect.gen(function* () {
            yield* runExecutionLedgerMigrations();
            const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
            const service = yield* ApplicationRevertService.ApplicationRevertService;
            yield* store.createCorrelation({
              correlationId: "corr-check",
              projectId: "proj-1",
              requestId: "req-check",
              preRunTreeSha,
            });
            yield* store.updateCorrelation("corr-check", {
              prNumber: 45,
              mergeCommitSha: mergeSha,
              mergeMethod: "squash",
              status: "merged",
            });
            const detail =
              outcome === "failed"
                ? "Web build failed (exit 1)."
                : "No build check is configured for this project.";
            const checked: Array<string> = [];
            const undo = (result: { ok: boolean; blocked?: boolean; detail?: string }) =>
              service.revertRun({
                session: { subject: "operator-1", scopes: [] as never },
                sourceCorrelationId: "corr-check",
                repo: "org/app",
                repoPath,
                worktreeRoot,
                baseBranch: "main",
                reason: "Roll back the banner",
                runVerificationCheck: ({ revertCommitSha }) => {
                  checked.push(revertCommitSha);
                  return Effect.succeed(result);
                },
              });
            const refused = yield* Effect.flip(
              undo({ ok: false, detail, ...(outcome === "blocked" ? { blocked: true } : {}) }),
            );
            assert.strictEqual(
              refused.reason,
              outcome === "failed" ? "verification_failed" : "verification_blocked",
            );
            assert.include(refused.message, detail);
            assert.deepStrictEqual(refused.revertCheck, { status: outcome, detail });
            const saved = yield* store.findRevertBySourceCorrelation("corr-check");
            if (saved._tag === "None") assert.fail("Missing rollback");
            assert.strictEqual(saved.value.status, outcome === "failed" ? "failed" : "checking");
            assert.strictEqual(saved.value.errorMessage, detail);
            assert.isNull(saved.value.revertPrNumber);
            assert.strictEqual(getPushCalls(), 0);
            assert.strictEqual(getCreateCalls(), 0);
            assert.strictEqual(gitSync(repoPath, ["rev-parse", "main"]), mergeSha);

            const restored = yield* undo({ ok: true });
            assert.strictEqual(restored.operation.status, "verified_restored");
            assert.strictEqual(
              restored.operation.revertId === saved.value.revertId,
              outcome === "blocked",
            );
            assert.strictEqual(checked.length, 2);
            assert.strictEqual(getPushCalls(), 1);
            assert.strictEqual(getCreateCalls(), 1);
            assert.strictEqual(getMergeCalls(), 1);
          }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  const unprepared = <E>(
    setup: (repoPath: string, tempDir: string) => string,
    check: (input: {
      revert: () => Effect.Effect<
        ApplicationRevertService.RevertRunResult,
        ApplicationRevertService.ApplicationRevertError
      >;
      store: ExecutionLedgerStore.ExecutionLedgerStore["Service"];
      repoPath: string;
      getPushCalls: () => number;
    }) => Effect.Effect<void, E>,
  ) =>
    Effect.gen(function* () {
      const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
      try {
        const mergeSha = setup(repoPath, tempDir);
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const roles = makeRoleLayer();
        const { layer: transport, getPushCalls } = makeRealGitPrTransport(repoPath);
        const revertLayer = ApplicationRevertService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(roles, ledger, transport, makeFakeReadOnlyRecoveryGuardPort().layer),
          ),
        );
        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const service = yield* ApplicationRevertService.ApplicationRevertService;
          yield* store.createCorrelation({
            correlationId: "corr-unprepared",
            projectId: "proj-1",
            requestId: "req-unprepared",
            preRunTreeSha,
          });
          yield* store.updateCorrelation("corr-unprepared", {
            prNumber: 52,
            mergeCommitSha: mergeSha,
            mergeMethod: "squash",
            status: "merged",
          });
          const revert = () =>
            service.revertRun({
              session: { subject: "operator-1", scopes: [] as never },
              sourceCorrelationId: "corr-unprepared",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Roll back the release",
            });
          yield* check({ revert, store, repoPath, getPushCalls });
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    });

  it.effect(
    "ends a rollback Git could not prepare as failed with its cause, and a fixed retry succeeds",
    () =>
      unprepared(
        (repoPath, tempDir) => {
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nrelease\nline2\n");
          gitSync(repoPath, ["commit", "-am", "feat: release"]);
          gitSync(repoPath, ["remote", "add", "origin", NodePath.join(tempDir, "missing.git")]);
          return gitSync(repoPath, ["rev-parse", "HEAD"]);
        },
        ({ revert, store, repoPath }) =>
          Effect.gen(function* () {
            const err = yield* Effect.flip(revert());
            assert.strictEqual(err.reason, "git_error");
            assert.include(err.message, "nothing was pushed and no pull request was opened");
            assert.include(err.message, "try the rollback again");
            // Git's own output stays in the server log; the person sees the step that failed.
            assert.include(err.message, 'The Git step "fetch origin" failed.');
            assert.notInclude(err.message, "missing.git");
            assert.notInclude(err.message, "exit 128");
            const failed = Option.getOrThrow(
              yield* store.findRevertBySourceCorrelation("corr-unprepared"),
            );
            assert.strictEqual(failed.status, "failed");
            assert.strictEqual(failed.errorMessage, err.message);
            assert.isNumber(failed.completedAtMs);
            gitSync(repoPath, ["remote", "remove", "origin"]);
            const retried = yield* revert();
            assert.strictEqual(retried.operation.status, "verified_restored");
            assert.notStrictEqual(retried.operation.revertId, failed.revertId);
          }),
      ),
  );

  it.effect(
    "ends a rollback of an already undone delivery as failed without leaving its branch behind",
    () =>
      unprepared(
        (repoPath) => {
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nrelease\nline2\n");
          gitSync(repoPath, ["commit", "-am", "feat: release"]);
          const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
          gitSync(repoPath, ["revert", "--no-edit", "HEAD"]);
          return mergeSha;
        },
        ({ revert, store, repoPath, getPushCalls }) =>
          Effect.gen(function* () {
            for (const attempt of [1, 2]) {
              const err = yield* Effect.flip(revert());
              assert.strictEqual(err.reason, "invalid_state", `attempt ${attempt}`);
              assert.include(err.message, "main already undoes this delivery");
              const failed = Option.getOrThrow(
                yield* store.findRevertBySourceCorrelation("corr-unprepared"),
              );
              assert.strictEqual(failed.status, "failed");
              assert.strictEqual(failed.errorMessage, err.message);
              assert.strictEqual(gitSync(repoPath, ["branch", "--list", "factory/revert-*"]), "");
            }
            assert.strictEqual(getPushCalls(), 0);
          }),
      ),
  );

  it.effect(
    "rebuilds a planned rollback whose branch an interrupted attempt left at the base",
    () =>
      unprepared(
        (repoPath) => {
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nrelease\nline2\n");
          gitSync(repoPath, ["commit", "-am", "feat: release"]);
          return gitSync(repoPath, ["rev-parse", "HEAD"]);
        },
        ({ revert, store, repoPath }) =>
          Effect.gen(function* () {
            const source = Option.getOrThrow(yield* store.getCorrelationById("corr-unprepared"));
            yield* store.recordRevertOperation({
              revertId: "rev-interrupted",
              sourceCorrelationId: "corr-unprepared",
              sourcePrNumber: source.prNumber,
              sourceMergeSha: source.mergeCommitSha!,
              sourceMergeMethod: source.mergeMethod!,
              preRunTreeSha: source.preRunTreeSha,
              revertBranch: "factory/revert-rev-interrupted",
              status: "planned",
              actorId: "operator-1",
              reason: "Roll back the release",
              nowMs: 1,
            });
            gitSync(repoPath, ["branch", "factory/revert-rev-interrupted", "main"]);
            const resumed = yield* revert();
            assert.strictEqual(resumed.operation.revertId, "rev-interrupted");
            assert.strictEqual(resumed.operation.status, "verified_restored");
            assert.isTrue(resumed.exactTreeMatch);
          }),
      ),
  );

  it.effect("lets only an owner publish a blocked rollback without its build check, once", () =>
    Effect.gen(function* () {
      const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
      try {
        NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nfeature\nline2\n");
        gitSync(repoPath, ["commit", "-am", "feat: source PR"]);
        const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        let authorized = true;
        let denyAfterCheck = false;
        const roles = makeRoleLayer(
          () => true,
          () => authorized,
        );
        const {
          layer: transport,
          getPushCalls,
          getCreateCalls,
          getMergeCalls,
          prs,
        } = makeRealGitPrTransport(repoPath, false);
        const revertLayer = ApplicationRevertService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(roles, ledger, transport, makeFakeReadOnlyRecoveryGuardPort().layer),
          ),
        );
        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const service = yield* ApplicationRevertService.ApplicationRevertService;
          yield* store.createCorrelation({
            correlationId: "corr-skip",
            projectId: "proj-1",
            requestId: "req-skip",
            preRunTreeSha,
          });
          yield* store.updateCorrelation("corr-skip", {
            prNumber: 46,
            mergeCommitSha: mergeSha,
            mergeMethod: "squash",
            status: "merged",
          });
          const missing = "No build check is configured for this project.";
          let result: { ok: boolean; blocked?: boolean; detail?: string } = {
            ok: false,
            detail: "Web build failed (exit 1).",
          };
          let checks = 0;
          const undo = (subject: string, blockedReason?: string) =>
            service.revertRun({
              session: { subject, scopes: [] as never },
              sourceCorrelationId: "corr-skip",
              repo: "org/app",
              repoPath,
              worktreeRoot,
              baseBranch: "main",
              reason: "Roll back the banner",
              ...(blockedReason !== undefined ? { skipBlockedCheck: { blockedReason } } : {}),
              runVerificationCheck: () => {
                checks++;
                if (denyAfterCheck) authorized = false;
                return Effect.succeed(result);
              },
            });
          const latest = Effect.map(
            store.findRevertBySourceCorrelation("corr-skip"),
            Option.getOrThrow,
          );

          const notOwner = yield* Effect.flip(undo("operator-1", missing));
          assert.strictEqual(notOwner.reason, "not_permitted");
          assert.include(notOwner.message, "owner");
          assert.strictEqual(checks, 0);

          const broken = yield* Effect.flip(undo("owner-1", "Web build failed (exit 1)."));
          assert.strictEqual(broken.reason, "verification_failed");
          const failedOp = yield* latest;
          assert.strictEqual(failedOp.status, "failed");
          assert.isNull(failedOp.checkSkip);

          result = { ok: false, blocked: true, detail: missing };
          assert.strictEqual(
            (yield* Effect.flip(undo("operator-1"))).reason,
            "verification_blocked",
          );
          const held = yield* latest;
          assert.notStrictEqual(held.revertId, failedOp.revertId);
          assert.strictEqual(held.status, "checking");
          assert.strictEqual(held.errorMessage, missing);

          const stale = yield* Effect.flip(undo("owner-1", "The web preset is awaiting review."));
          assert.strictEqual(stale.reason, "verification_blocked");
          assert.include(stale.message, "different reason");
          assert.isNull((yield* latest).checkSkip);
          assert.strictEqual(getPushCalls(), 0);
          assert.strictEqual(getCreateCalls(), 0);

          // A recorded skip covers only the reason the owner confirmed.
          denyAfterCheck = true;
          assert.strictEqual(
            (yield* Effect.flip(undo("owner-1", missing))).reason,
            "not_permitted",
          );
          assert.strictEqual((yield* latest).checkSkip?.reason, missing);
          assert.deepStrictEqual([getPushCalls(), getCreateCalls()], [0, 0]);
          denyAfterCheck = false;
          authorized = true;
          result = { ok: false, blocked: true, detail: "The web preset is awaiting review." };
          const otherReason = yield* Effect.flip(undo("operator-1"));
          assert.strictEqual(otherReason.reason, "verification_blocked");
          assert.strictEqual(getPushCalls(), 0);
          result = { ok: false, blocked: true, detail: missing };

          const published = yield* undo("owner-1", missing);
          assert.strictEqual(published.operation.revertId, held.revertId);
          assert.strictEqual(published.operation.status, "verified_restored");
          const skip = published.operation.checkSkip;
          if (!skip) assert.fail("Missing skipped check record");
          assert.strictEqual(skip.actorId, "owner-1");
          assert.strictEqual(skip.reason, missing);
          assert.include(prs[0]?.body ?? "", "Published without build check by `owner-1`");
          assert.include(prs[0]?.body ?? "", missing);

          const repeated = yield* undo("owner-1", missing);
          result = { ok: true };
          const fixed = yield* undo("operator-1");
          for (const again of [repeated, fixed]) {
            assert.isTrue(again.adoptedExisting);
            assert.strictEqual(again.operation.revertId, held.revertId);
            assert.deepStrictEqual(again.operation.checkSkip, skip);
          }
          assert.strictEqual(getPushCalls(), 1);
          assert.strictEqual(getCreateCalls(), 1);
          assert.strictEqual(getMergeCalls(), 1);
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect.each(["builds", "breaks the build", "has no preset", "moves head"] as const)(
    "runs the project build on a rollback that %s before publishing it",
    (scenario) =>
      Effect.gen(function* () {
        const { tempDir, repoPath, worktreeRoot } = initTempRepo();
        try {
          const working =
            'import fs from "node:fs";\nfs.mkdirSync("dist");\nfs.writeFileSync("dist/index.html", "ok");\n';
          const broken = 'throw new Error("broken build");\n';
          const breaks = scenario === "breaks the build";
          NodeFS.writeFileSync(NodePath.join(repoPath, "build.mjs"), breaks ? broken : working);
          gitSync(repoPath, ["add", "build.mjs"]);
          gitSync(repoPath, ["commit", "--amend", "--no-edit"]);
          const preRunTreeSha = gitSync(repoPath, ["rev-parse", "HEAD^{tree}"]);
          if (breaks) NodeFS.writeFileSync(NodePath.join(repoPath, "build.mjs"), working);
          NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nfeature\nline2\n");
          gitSync(repoPath, ["commit", "-am", "feat: source PR"]);
          const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
          const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
          const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
            Layer.provide(sqlite),
          );
          const roles = makeRoleLayer();
          const {
            layer: transport,
            getCreateCalls,
            getMergeCalls,
          } = makeRealGitPrTransport(repoPath, false);
          const revertLayer = ApplicationRevertService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(roles, ledger, transport, makeFakeReadOnlyRecoveryGuardPort().layer),
            ),
          );
          yield* Effect.gen(function* () {
            yield* runExecutionLedgerMigrations();
            yield* runFactoryPluginMigrations();
            const sql = yield* SqlClient.SqlClient;
            if (scenario !== "has no preset") {
              const preset = {
                schemaVersion: 1,
                platform: "web",
                presetId: "local-preset",
                buildCommand: "node build.mjs",
                previewCommand: "node preview.mjs",
                targetUrl: "http://localhost:4173/",
                accountProvider: { mode: "none" },
                login: { mode: "none" },
              };
              yield* sql`INSERT INTO factory_plugins VALUES ('factory.verifier.web','1','verifier','[]','[]','{}',1)`;
              yield* sql`INSERT INTO factory_plugin_project_bindings
                (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms)
                VALUES ('proj-1','factory.verifier.web',1,${JSON.stringify(preset)},'{}',1)`;
            }
            const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
            const service = yield* ApplicationRevertService.ApplicationRevertService;
            yield* store.createCorrelation({
              correlationId: "corr-build",
              projectId: "proj-1",
              requestId: "req-build",
              preRunTreeSha,
            });
            yield* store.updateCorrelation("corr-build", {
              prNumber: 47,
              mergeCommitSha: mergeSha,
              mergeMethod: "squash",
              status: "merged",
            });
            const attempt = yield* Effect.result(
              service.revertRun({
                session: { subject: "operator-1", scopes: [] as never },
                sourceCorrelationId: "corr-build",
                repo: "org/app",
                repoPath,
                worktreeRoot,
                baseBranch: "main",
                reason: "Roll back the banner",
                runVerificationCheck: (check) => {
                  if (scenario === "moves head")
                    gitSync(check.workspacePath, ["commit", "--allow-empty", "-m", "moved"]);
                  return ApplicationRevertService.runRevertBuildCheck({
                    ...check,
                    projectId: "proj-1",
                  }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                },
              }),
            );
            if (scenario === "builds") {
              if (attempt._tag === "Failure") assert.fail(attempt.failure.message);
              assert.strictEqual(attempt.success.operation.status, "verified_restored");
              assert.isNull(attempt.success.operation.checkSkip);
              assert.strictEqual(getMergeCalls(), 1);
              return;
            }
            if (attempt._tag === "Success") assert.fail("The rollback was published");
            assert.strictEqual(
              attempt.failure.reason,
              breaks ? "verification_failed" : "verification_blocked",
            );
            assert.include(
              attempt.failure.message,
              breaks
                ? "Web build failed (exit 1)"
                : scenario === "has no preset"
                  ? "no web build preset"
                  : "Could not check out the pinned candidate commit",
            );
            assert.strictEqual(getCreateCalls(), 0);
            assert.strictEqual(gitSync(repoPath, ["rev-parse", "main"]), mergeSha);
          }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("reverts a squash receipt recorded after the base moved exactly once", () =>
    Effect.gen(function* () {
      const { tempDir, repoPath, worktreeRoot, preRunTreeSha } = initTempRepo();
      try {
        const baseSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
        NodeFS.writeFileSync(NodePath.join(repoPath, "other.txt"), "landed first\n");
        gitSync(repoPath, ["commit", "-am", "chore: unrelated change before the merge"]);
        const movedBase = gitSync(repoPath, ["rev-parse", "HEAD"]);
        NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nfeature\nline2\n");
        gitSync(repoPath, ["commit", "-am", "Squash PR #44"]);
        const mergeSha = gitSync(repoPath, ["rev-parse", "HEAD"]);
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const roles = makeRoleLayer();
        const { layer: transport, getMergeCalls } = makeRealGitPrTransport(repoPath);
        const revertLayer = ApplicationRevertService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(roles, ledger, transport, makeFakeReadOnlyRecoveryGuardPort().layer),
          ),
        );
        yield* Effect.gen(function* () {
          yield* runExecutionLedgerMigrations();
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const service = yield* ApplicationRevertService.ApplicationRevertService;
          yield* store.createCorrelation({
            correlationId: "corr-moved-squash",
            projectId: "proj-1",
            requestId: "req-moved-squash",
            baseSha,
            preRunTreeSha,
          });
          yield* store.updateCorrelation("corr-moved-squash", {
            prNumber: 44,
            mergeCommitSha: mergeSha,
            mergeMethod: "squash",
            landedBaseSha: movedBase,
            landedTreeSha: gitSync(repoPath, ["rev-parse", `${mergeSha}^{tree}`]),
            sourceLandedShas: [mergeSha],
            status: "merged",
          });
          const undo = service.revertRun({
            session: { subject: "operator-1", scopes: [] as never },
            sourceCorrelationId: "corr-moved-squash",
            expectedMergeCommitSha: mergeSha,
            repo: "org/app",
            repoPath,
            worktreeRoot,
            baseBranch: "main",
            reason: "Roll back the recovered squash",
          });
          const first = yield* undo;
          assert.strictEqual(first.operation.status, "verified_restored");
          assert.strictEqual(first.operation.sourceMergeSha, mergeSha);
          assert.strictEqual(gitSync(repoPath, ["show", "main:app.txt"]), "line1\nline2");
          assert.strictEqual(gitSync(repoPath, ["show", "main:other.txt"]), "landed first");
          const again = yield* undo;
          assert.isTrue(again.adoptedExisting);
          assert.strictEqual(again.operation.revertId, first.operation.revertId);
          assert.strictEqual(getMergeCalls(), 1);
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, roles, transport, revertLayer)));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );
});
