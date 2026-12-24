// oxlint-disable effecttsgo/node-builtin-import -- Real temporary git repositories, as Delivery's rollback runs on.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import { makeFakeReadOnlyRecoveryGuardPort } from "../ops/fakes/FakeOpsPorts.ts";
import * as ApplicationRevertService from "../execution/ApplicationRevertService.ts";
import {
  ExecutionRpc,
  ExecutionRpcError,
  type RevertRunRpcInput,
} from "../execution/ExecutionRpc.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import {
  GitHubPrTransportError,
  GitHubPrTransportPort,
  type RemotePullRequestView,
} from "../execution/GitHubPrDeliveryService.ts";
import { runExecutionLedgerMigrations } from "../execution/testkit/LedgerMigrations.ts";
import { ErrorWatchDraftBoard, layer as boardLayer } from "./ErrorWatchDraftBoard.ts";
import { ErrorWatchDrafts } from "./ErrorWatchDrafts.ts";
import { runFactoryErrorWatchMigrations } from "./ErrorWatchMigrations.ts";
import type { ErrorWatchError } from "./ErrorWatchRecorder.ts";
import { makeTestRoles } from "./ErrorWatchTestRoles.ts";

const PROJECT = ProjectId.make("project-error-watch");

const git = (cwd: string, args: ReadonlyArray<string>) =>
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

/** A repo whose main has one merged feature; `laterEdit` lands a change on the same line after it. */
const landFeature = (laterEdit: boolean) => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "error-watch-revert-"));
  const repoPath = NodePath.join(tempDir, "repo");
  const worktreeRoot = NodePath.join(tempDir, "worktrees");
  NodeFS.mkdirSync(repoPath, { recursive: true });
  NodeFS.mkdirSync(worktreeRoot, { recursive: true });
  git(repoPath, ["init", "-b", "main"]);
  NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nline2\n");
  git(repoPath, ["add", "."]);
  git(repoPath, ["commit", "-m", "initial commit"]);
  const preRunTreeSha = git(repoPath, ["rev-parse", "HEAD^{tree}"]);
  git(repoPath, ["checkout", "-b", "feat/banner"]);
  NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nbanner added\nline2\n");
  git(repoPath, ["commit", "-am", "feat: add banner"]);
  git(repoPath, ["checkout", "main"]);
  git(repoPath, ["merge", "--no-ff", "-m", "Merge feat/banner", "feat/banner"]);
  const mergeSha = git(repoPath, ["rev-parse", "HEAD"]);
  const landed = {
    prHeadSha: git(repoPath, ["rev-parse", "feat/banner"]),
    mergeCommitSha: mergeSha,
    landedBaseSha: git(repoPath, ["rev-parse", "HEAD^1"]),
    landedTreeSha: git(repoPath, ["rev-parse", "HEAD^{tree}"]),
  };
  if (laterEdit) {
    NodeFS.writeFileSync(NodePath.join(repoPath, "app.txt"), "line1\nbanner v2\nline2\n");
    git(repoPath, ["commit", "-am", "feat: banner v2"]);
  }
  return { tempDir, repoPath, worktreeRoot, preRunTreeSha, landed };
};

/**
 * GitHub as Delivery's rollback sees it. `create` refuses or loses the create reply; `merge`
 * refuses while required checks wait. Both can change between attempts.
 */
const makeGitHub = (repoPath: string) => {
  const mode: { create?: "refused" | "lost"; merge?: "waiting" } = {};
  const prs: Array<RemotePullRequestView> = [];
  let hidden = false;
  const layer = Layer.succeed(
    GitHubPrTransportPort,
    GitHubPrTransportPort.of({
      pushBranch: (input) => input.beforePush().pipe(Effect.as({ pushed: true as const })),
      findPullRequests: (input) =>
        Effect.sync(() => (hidden ? [] : prs.filter((pr) => pr.headBranch === input.headBranch))),
      createPullRequest: (input) =>
        Effect.suspend(() => {
          if (mode.create === "refused") {
            return Effect.fail(
              new GitHubPrTransportError({
                reason: "create_failed",
                message: "Resource not accessible by integration",
              }),
            );
          }
          const pr: RemotePullRequestView = {
            prNumber: 201 + prs.length,
            prUrl: `https://github.com/${input.repo}/pull/${201 + prs.length}`,
            state: "open",
            baseBranch: input.baseBranch,
            headBranch: input.headBranch,
            headSha: git(repoPath, ["rev-parse", input.headBranch]),
            body: input.body,
          };
          prs.push(pr);
          if (mode.create === "lost") {
            hidden = true;
            return Effect.fail(
              new GitHubPrTransportError({ reason: "ambiguous_readback", message: "reply lost" }),
            );
          }
          return Effect.succeed(pr);
        }),
      readMergeActivity: (input) =>
        Effect.succeed(
          prs.find((pr) => pr.prNumber === input.prNumber)?.state === "open"
            ? { status: "idle" as const }
            : { status: "active" as const, detail: `PR #${input.prNumber} is not open.` },
        ),
      mergePullRequest: (input) =>
        Effect.gen(function* () {
          if (mode.merge === "waiting") {
            return yield* new GitHubPrTransportError({
              reason: "merge_failed",
              message: "Waiting for required checks",
            });
          }
          if (input.beforeMerge) yield* input.beforeMerge();
          const index = prs.findIndex((pr) => pr.prNumber === input.prNumber);
          const pr = prs[index]!;
          git(repoPath, ["checkout", pr.baseBranch]);
          if (input.mergeMethod === "squash") {
            git(repoPath, ["merge", "--squash", pr.headBranch]);
            git(repoPath, ["commit", "-m", `Squash PR #${pr.prNumber}`]);
          } else {
            git(repoPath, ["merge", "--no-ff", "-m", `Merge PR #${pr.prNumber}`, pr.headBranch]);
          }
          const mergeCommitSha = git(repoPath, ["rev-parse", "HEAD"]);
          prs[index] = { ...pr, state: "merged", mergeCommitSha, mergeMethod: input.mergeMethod };
          return { merged: true, mergeCommitSha, mergeMethod: input.mergeMethod };
        }),
    }),
  );
  return {
    mode,
    prs,
    layer,
    show: () => {
      hidden = false;
    },
  };
};

/**
 * Delivery's checked undo behind the RPC error watch calls. The server derives the repo and paths
 * from the project; here they are the fixture's.
 */
const deliveryRpc = (repo: { repoPath: string; worktreeRoot: string }) =>
  Layer.effect(
    ExecutionRpc,
    Effect.gen(function* () {
      const service = yield* ApplicationRevertService.ApplicationRevertService;
      const reasons: string[] = [];
      const revertRun = (input: RevertRunRpcInput, session: ProjectRoleSession) => {
        reasons.push(input.reason);
        return service
          .revertRun({
            session,
            sourceCorrelationId: input.sourceCorrelationId,
            expectedMergeCommitSha: input.expectedMergeCommitSha ?? "",
            repo: "org/app",
            repoPath: repo.repoPath,
            worktreeRoot: repo.worktreeRoot,
            baseBranch: "main",
            reason: input.reason,
            ...(input.releaseUnopenedPr ? { releaseUnopenedPr: input.releaseUnopenedPr } : {}),
          })
          .pipe(
            Effect.map((revert) => ({ revert })),
            Effect.mapError(
              (error) =>
                new ExecutionRpcError({
                  reason:
                    error.reason === "not_permitted"
                      ? "not_permitted"
                      : error.reason === "conflict_parked"
                        ? "conflict_parked"
                        : "execution_failed",
                  message: error.message,
                }),
            ),
          );
      };
      revertRunReasons = reasons;
      return { revertRun } as unknown as ExecutionRpc["Service"];
    }),
  );
let revertRunReasons: string[] = [];

const setup = (options: { laterEdit?: boolean } = {}) => {
  const repo = landFeature(options.laterEdit === true);
  const roles = makeTestRoles();
  const owner = roles.sign("owner-1", "owner-1", { [PROJECT]: ["owner"] });
  const github = makeGitHub(repo.repoPath);
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));
  const revert = ApplicationRevertService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(roles.layer, ledger, github.layer, makeFakeReadOnlyRecoveryGuardPort().layer),
    ),
  );
  const rpc = deliveryRpc(repo).pipe(Layer.provide(revert));
  const board = boardLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, roles.layer, rpc, ledger)));
  return { repo, owner, github, layer: Layer.mergeAll(sqlite, ledger, board) };
};

const seed = (t: ReturnType<typeof setup>, names: { incident?: string; release?: string } = {}) =>
  Effect.gen(function* () {
    yield* runExecutionLedgerMigrations();
    yield* runFactoryErrorWatchMigrations();
    const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
    yield* store.createCorrelation({
      correlationId: "corr-a",
      projectId: PROJECT,
      requestId: "req-a",
      preRunTreeSha: t.repo.preRunTreeSha,
    });
    yield* store.updateCorrelation("corr-a", {
      prNumber: 10,
      ...t.repo.landed,
      mergeMethod: "merge",
      status: "merged",
    });
    const incident = names.incident ?? "4471";
    const release = names.release ?? "web@4f2c9a1";
    const created = yield* (yield* ErrorWatchDrafts).createDraft({
      projectId: PROJECT,
      idempotencyKey: `error-watch:sentry:${incident}:${release}`,
      kind: "revert",
      title: `Revert corr-a: sentry error ${incident} in release ${release}`,
      body: `Error watch: sentry error ${incident} in release ${release}.`,
      requestedBy: "owner-1",
      change: { correlationId: "corr-a", mergeCommitSha: t.repo.landed.mergeCommitSha },
      incident: { source: "sentry", incidentKey: incident, release },
    });
    return { projectId: PROJECT, draftId: created.draftRequestId };
  });

const attempt = <A>(effect: Effect.Effect<A, ErrorWatchError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

const cleanup = (t: ReturnType<typeof setup>) =>
  Effect.sync(() => NodeFS.rmSync(t.repo.tempDir, { recursive: true, force: true }));

describe("ErrorWatchDraftBoard mirrors Delivery's real rollback outcome", () => {
  it.effect("a conflict that opened no pull request is shown as stopped, never approved", () => {
    const t = setup({ laterEdit: true });
    return Effect.gen(function* () {
      const key = yield* seed(t);
      const board = yield* ErrorWatchDraftBoard;
      const view = yield* board.approve({ ...key, reason: "" }, t.owner);
      assert.strictEqual(view.state, "in_delivery");
      assert.strictEqual(view.revert?.phase, "conflict");
      assert.strictEqual(view.revert?.prNumber, null);
      assert.include(view.revert?.detail ?? "", "no PR opened");
      assert.isFalse(view.revert?.canRetry);
      assert.strictEqual(t.github.prs.length, 0);
      // The stop is on record, so the draft cannot be thrown away as if nothing ran.
      assert.include(
        yield* attempt(board.discard({ ...key, reason: "" }, t.owner)),
        "still waiting",
      );
    }).pipe(Effect.ensuring(cleanup(t)), Effect.provide(t.layer));
  });

  it.effect(
    "a pull request GitHub refused to create is shown as not opened and can be retried",
    () => {
      const t = setup();
      t.github.mode.create = "refused";
      return Effect.gen(function* () {
        const key = yield* seed(t);
        const board = yield* ErrorWatchDraftBoard;
        const view = yield* board
          .approve({ ...key, reason: "" }, t.owner)
          .pipe(
            Effect.catch(() => board.list(PROJECT, t.owner).pipe(Effect.map((all) => all[0]!))),
          );
        assert.strictEqual(view.state, "in_delivery");
        assert.strictEqual(view.revert?.phase, "not_created");
        assert.strictEqual(view.revert?.prNumber, null);
        assert.isTrue(view.revert?.canRetry);
        assert.strictEqual(t.github.prs.length, 0);

        delete t.github.mode.create;
        const retried = yield* board.approve({ ...key, reason: "" }, t.owner);
        assert.strictEqual(retried.revert?.phase, "restored");
        assert.strictEqual(retried.revert?.prNumber, 201);
      }).pipe(Effect.ensuring(cleanup(t)), Effect.provide(t.layer));
    },
  );

  it.effect("a create whose reply was lost reads as unconfirmed, not approved", () => {
    const t = setup();
    t.github.mode.create = "lost";
    return Effect.gen(function* () {
      const key = yield* seed(t);
      const board = yield* ErrorWatchDraftBoard;
      yield* Effect.ignore(board.approve({ ...key, reason: "" }, t.owner));
      const [view] = yield* board.list(PROJECT, t.owner);
      assert.strictEqual(view?.state, "in_delivery");
      assert.strictEqual(view?.revert?.phase, "unconfirmed");
      assert.isString(view?.revert?.revertId);
      assert.include(
        yield* attempt(board.discard({ ...key, reason: "" }, t.owner)),
        "still waiting",
      );
    }).pipe(Effect.ensuring(cleanup(t)), Effect.provide(t.layer));
  });

  it.effect("a refused merge keeps the open revert pull request on the draft", () => {
    const t = setup();
    t.github.mode.merge = "waiting";
    return Effect.gen(function* () {
      const key = yield* seed(t);
      const board = yield* ErrorWatchDraftBoard;
      yield* Effect.ignore(board.approve({ ...key, reason: "" }, t.owner));
      const [view] = yield* board.list(PROJECT, t.owner);
      assert.strictEqual(view?.state, "in_delivery");
      assert.strictEqual(view?.revert?.phase, "pr_open");
      assert.strictEqual(view?.revert?.prNumber, 201);
      assert.strictEqual(view?.revert?.prUrl, "https://github.com/org/app/pull/201");
      assert.isTrue(view?.revert?.canRetry);
      // The revert pull request is still open, so the draft cannot be discarded as if nothing happened.
      assert.include(
        yield* attempt(board.discard({ ...key, reason: "" }, t.owner)),
        "still waiting",
      );

      delete t.github.mode.merge;
      const merged = yield* board.approve({ ...key, reason: "" }, t.owner);
      assert.strictEqual(merged.revert?.phase, "restored");
      assert.strictEqual(merged.revert?.prNumber, 201);
    }).pipe(Effect.ensuring(cleanup(t)), Effect.provide(t.layer));
  });

  it.effect("a rollback that merged and restored the tree says so", () => {
    const t = setup();
    return Effect.gen(function* () {
      const key = yield* seed(t);
      const board = yield* ErrorWatchDraftBoard;
      const view = yield* board.approve({ ...key, reason: "Users cannot sign in." }, t.owner);
      assert.strictEqual(view.state, "in_delivery");
      assert.strictEqual(view.revert?.phase, "restored");
      assert.isFalse(view.revert?.canRetry);
      assert.include(yield* attempt(board.approve({ ...key, reason: "" }, t.owner)), "already");
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const record = yield* ledger.getRevertOperation(view.revert!.revertId);
      assert.isTrue(Option.isSome(record) && record.value.exactTreeMatch === true);
    }).pipe(Effect.ensuring(cleanup(t)), Effect.provide(t.layer));
  });

  it.effect("long incident and release names still give Delivery a reason it accepts", () => {
    const t = setup();
    const incident = `checkout-${"x".repeat(320)}`;
    const release = `web@${"9".repeat(200)}`;
    return Effect.gen(function* () {
      const key = yield* seed(t, { incident, release });
      const board = yield* ErrorWatchDraftBoard;
      const view = yield* board.approve(
        { ...key, reason: `Sign-in broke for every user. ${"Urgent. ".repeat(40)}` },
        t.owner,
      );
      assert.strictEqual(view.revert?.phase, "restored");
      const [reason] = revertRunReasons;
      assert.isAtMost(reason!.length, 500);
      assert.notMatch(reason!, /[\r\n]|<!--|-->/);
      assert.include(reason!, "sentry");
      assert.include(reason!, "Sign-in broke for every user.");
    }).pipe(Effect.ensuring(cleanup(t)), Effect.provide(t.layer));
  });

  it.effect("a note over one line is refused at entry with a plain message", () => {
    const t = setup();
    return Effect.gen(function* () {
      const key = yield* seed(t);
      const board = yield* ErrorWatchDraftBoard;
      const message = yield* attempt(
        board.approve({ ...key, reason: "Sign-in broke.\nRoll it back." }, t.owner),
      );
      assert.strictEqual(
        message,
        "Keep the note to one line of up to 500 characters, without HTML comments.",
      );
      assert.include(
        yield* attempt(board.discard({ ...key, reason: "dup <!-- hidden -->" }, t.owner)),
        "one line",
      );
      const [view] = yield* board.list(PROJECT, t.owner);
      assert.strictEqual(view?.state, "draft");
      assert.strictEqual(revertRunReasons.length, 0);
    }).pipe(Effect.ensuring(cleanup(t)), Effect.provide(t.layer));
  });
});
