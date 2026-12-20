// oxlint-disable effecttsgo/node-builtin-import -- Test creates real temporary git repositories and worktrees.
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
  LeaseRecord,
  ProjectId,
  SteeringAuthorId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { LeasePort, LeasePortError } from "../fleet/leases/LeasePort.ts";
import { runFactoryIdeationMigrations } from "../ideation/IdeationMigrations.ts";
import * as YoloYeetModeService from "../ideation/YoloYeetModeService.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import { holdsFactorySession } from "./FactoryThreadGuards.ts";
import {
  resolveServerProjectWorkspaceBinding,
  resolveTrustedActionWorkspace,
} from "./ProjectWorkspaceBinding.ts";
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
    {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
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

const activeLease = Schema.decodeSync(LeaseRecord)({
  leaseId: "lease-1",
  workerId: "worker-1",
  projectId: "proj",
  requestId: "busy",
  runId: "run-1",
  stepId: "build",
  attemptId: "att-1",
  slotId: "slot-1",
  poolKind: "headless",
  fenceToken: 7,
  emitterId: "emitter",
  emitterEpoch: 1,
  acquiredAtMs: 1,
  expiresAtMs: 1000,
  revokedAtMs: null,
  releasedAtMs: null,
});

// Runs on a request's second lease check: after cleanup's dirty check, before it removes anything.
const restartOnRecheck = new Map<
  string,
  { checks: number; restart: Effect.Effect<ReadonlyArray<typeof activeLease>> }
>();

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
      getActiveLease: (stepId, requestId) =>
        requestId === "req-wt-1" && stepId === "step-build"
          ? Effect.succeedSome({
              ...activeLease,
              requestId,
              stepId,
              projectId: ProjectId.make("proj-1"),
            })
          : Effect.succeedNone,
      listLeases: (filter) => {
        const hook = filter?.requestId ? restartOnRecheck.get(filter.requestId) : undefined;
        if (hook && hook.checks++ === 1) return hook.restart;
        return filter?.requestId === "unverifiable"
          ? Effect.fail(new LeasePortError({ reason: "store", message: "lease store offline" }))
          : Effect.succeed(
              filter?.requestId === activeLease.requestId && filter.activeOnly ? [activeLease] : [],
            );
      },
    }),
  );

const makeTestLayer = (validFence = 7) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));
  const lease = makeMockLeaseLayer(validFence);
  const modes = YoloYeetModeService.layer.pipe(Layer.provide(sqlite));
  const coord = WorktreeSessionCoordinator.layer.pipe(
    Layer.provide(Layer.mergeAll(ledger, lease, modes)),
  );
  return Layer.mergeAll(sqlite, ledger, lease, modes, coord);
};

describe("WorktreeSessionCoordinator", () => {
  it.effect("keeps the checkout unbound when the lease expires during Git preparation", () =>
    Effect.gen(function* () {
      const { repoDir, worktreeRoot } = yield* Effect.acquireRelease(
        Effect.sync(createTempRepo),
        ({ tempDir }) =>
          Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
      );
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
      const correlationId = "expired";
      yield* ledger.createCorrelation({ correlationId, projectId: "proj", requestId: "req" });
      const path = NodePath.join(worktreeRoot, correlationId);
      const result = yield* Effect.exit(
        coordinator.prepareSession({
          repoPath: repoDir,
          worktreeRoot,
          correlationId,
          baseRef: "main",
          verifyLease: Effect.suspend(() =>
            NodeFS.existsSync(path) ? Effect.fail({ message: "expired" }) : Effect.void,
          ),
        }),
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(path, "README.md")));
      const record = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
      assert.isNull(record.workspacePath);
      assert.isNull(record.prBranch);
      assert.isNull(record.baseSha);
      assert.isTrue(Exit.isFailure(result));

      const retry = { repoPath: repoDir, worktreeRoot, correlationId, baseRef: "main" };
      assert.isTrue(yield* Effect.isFailure(coordinator.prepareSession(retry)));
      const reclaim = coordinator.prepareSession({ ...retry, verifyLease: Effect.void });
      assert.isTrue(
        yield* Effect.isFailure(
          coordinator.prepareSession({ ...retry, verifyLease: Effect.void, branchName: "other" }),
        ),
      );
      const note = NodePath.join(path, "unfinished.txt");
      NodeFS.writeFileSync(note, "keep this");
      assert.isTrue(yield* Effect.isFailure(reclaim));
      assert.strictEqual(NodeFS.readFileSync(note, "utf8"), "keep this");
      NodeFS.unlinkSync(note);
      const recovered = yield* reclaim;
      assert.isTrue(recovered.reused);
      assert.strictEqual(recovered.workspacePath, NodeFS.realpathSync(path));
      assert.strictEqual(recovered.baseSha, runGitSync(repoDir, ["rev-parse", "main"]));
      assert.strictEqual(
        Option.getOrThrow(yield* ledger.getCorrelationById(correlationId)).workspacePath,
        recovered.workspacePath,
      );
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect.each([
    "clean leftover",
    "dirty leftover",
    "ignored leftover",
    "wrong-HEAD leftover",
    "wrong-branch leftover",
    "no lease",
    "restart leftover",
  ] as const)(
    "adopts an unmarked checkout from an interrupted start only when it is exact (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const { repoDir, worktreeRoot } = yield* Effect.acquireRelease(
          Effect.sync(createTempRepo),
          ({ tempDir }) =>
            Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
        );
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        const correlationId = "interrupted";
        yield* ledger.createCorrelation({ correlationId, projectId: "proj", requestId: "req" });
        const base = runGitSync(repoDir, ["rev-parse", "main"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, ".gitignore"), "*.log\n");
        runGitSync(repoDir, ["add", ".gitignore"]);
        runGitSync(repoDir, ["commit", "-m", "ignore logs"]);
        const ignoring = runGitSync(repoDir, ["rev-parse", "main"]);
        let branch =
          scenario === "wrong-branch leftover" ? "factory/other" : `factory/${correlationId}`;
        let path = NodePath.join(worktreeRoot, correlationId);
        let failedMarker: string | undefined;
        if (scenario === "restart leftover") {
          // The failed run's checkout keeps its marker and stays bound to nothing.
          yield* coordinator.prepareSession({
            repoPath: repoDir,
            worktreeRoot,
            correlationId,
            baseRef: base,
            verifyLease: Effect.void,
          });
          failedMarker = NodePath.join(
            runGitSync(path, ["rev-parse", "--absolute-git-dir"]),
            "factory-session",
          );
          const restart = WorktreeSessionCoordinator.restartWorkspaceBinding(
            correlationId,
            "outer-2",
          );
          yield* ledger.updateCorrelation(correlationId, restart);
          branch = restart.prBranch;
          path = NodePath.join(worktreeRoot, restart.prBranch.slice("factory/".length));
        }
        // The crash came after `git worktree add` and before the session marker was written.
        const pending = NodePath.join(
          NodeFS.realpathSync(
            runGitSync(repoDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
          ),
          "factory-pending",
          NodePath.basename(path),
        );
        NodeFS.mkdirSync(NodePath.dirname(pending), { recursive: true });
        NodeFS.writeFileSync(pending, correlationId);
        runGitSync(repoDir, [
          "worktree",
          "add",
          "-b",
          branch,
          "--",
          path,
          scenario === "ignored leftover" ? ignoring : base,
        ]);
        if (scenario === "dirty leftover")
          NodeFS.writeFileSync(NodePath.join(path, "notes.txt"), "keep");
        if (scenario === "ignored leftover")
          NodeFS.writeFileSync(NodePath.join(path, "build.log"), "keep");
        if (scenario === "wrong-HEAD leftover") {
          NodeFS.writeFileSync(NodePath.join(path, "README.md"), "# Changed\n");
          runGitSync(path, ["commit", "-am", "work after the crash"]);
        }
        const marker = NodePath.join(
          runGitSync(path, ["rev-parse", "--absolute-git-dir"]),
          "factory-session",
        );
        const prepare = coordinator.prepareSession({
          repoPath: repoDir,
          worktreeRoot,
          correlationId,
          baseRef: scenario === "ignored leftover" ? ignoring : base,
          ...(scenario === "no lease" ? {} : { verifyLease: Effect.void }),
        });
        const result = yield* Effect.exit(prepare);
        const record = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
        if (scenario === "clean leftover") {
          assert.isTrue(Exit.isSuccess(result));
          if (Exit.isSuccess(result)) {
            assert.strictEqual(result.value.workspacePath, NodeFS.realpathSync(path));
            assert.strictEqual(result.value.baseSha, base);
          }
          assert.strictEqual(NodeFS.readFileSync(marker, "utf8"), correlationId);
          assert.strictEqual(record.workspacePath, NodeFS.realpathSync(path));
          assert.isFalse(NodeFS.existsSync(pending));
          return;
        }
        assert.isTrue(Exit.isFailure(result));
        if (failedMarker)
          assert.strictEqual(NodeFS.readFileSync(failedMarker, "utf8"), correlationId);
        if (Exit.isFailure(result) && scenario !== "no lease" && scenario !== "restart leftover") {
          const error = result.cause.toString();
          assert.include(
            error,
            scenario === "dirty leftover" || scenario === "ignored leftover"
              ? "uncommitted changes"
              : "is not on factory/interrupted at the base commit. Remove it, then retry.",
          );
        }
        assert.isFalse(NodeFS.existsSync(marker));
        assert.isNull(record.workspacePath);
        assert.isTrue(NodeFS.existsSync(path));
        if (scenario === "dirty leftover")
          assert.strictEqual(NodeFS.readFileSync(NodePath.join(path, "notes.txt"), "utf8"), "keep");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect.each([
    "branch at base",
    "branch moved",
    "branch checked out elsewhere",
    "no lease",
    "pending file only",
    "another correlation's pending file",
  ] as const)("continues a start interrupted before its checkout existed (%s)", (scenario) =>
    Effect.gen(function* () {
      const { repoDir, worktreeRoot } = yield* Effect.acquireRelease(
        Effect.sync(createTempRepo),
        ({ tempDir }) =>
          Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
      );
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
      const correlationId = "half-started";
      yield* ledger.createCorrelation({ correlationId, projectId: "proj", requestId: "req" });
      const base = runGitSync(repoDir, ["rev-parse", "main"]);
      const path = NodePath.join(worktreeRoot, correlationId);
      const branch = `factory/${correlationId}`;
      const pending = NodePath.join(
        NodeFS.realpathSync(
          runGitSync(repoDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        ),
        "factory-pending",
        correlationId,
      );
      const owner =
        scenario === "another correlation's pending file" ? "someone-else" : correlationId;
      NodeFS.mkdirSync(NodePath.dirname(pending), { recursive: true });
      NodeFS.writeFileSync(pending, owner);
      // The crash came after Git made the branch and before the checkout existed.
      if (scenario !== "pending file only" && scenario !== "another correlation's pending file")
        runGitSync(repoDir, ["branch", branch, base]);
      if (scenario === "branch moved") {
        const elsewhere = NodePath.join(worktreeRoot, "scratch");
        runGitSync(repoDir, ["worktree", "add", "--detach", elsewhere, base]);
        NodeFS.writeFileSync(NodePath.join(elsewhere, "README.md"), "# Moved\n");
        runGitSync(elsewhere, ["commit", "-am", "moved"]);
        runGitSync(repoDir, ["branch", "-f", branch, runGitSync(elsewhere, ["rev-parse", "HEAD"])]);
      }
      if (scenario === "branch checked out elsewhere")
        runGitSync(repoDir, ["worktree", "add", NodePath.join(worktreeRoot, "other"), branch]);
      const tip = () =>
        NodeChildProcess.spawnSync(
          "git",
          ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
          {
            cwd: repoDir,
            encoding: "utf8",
          },
        ).stdout.trim();
      const tipBefore = tip();
      const result = yield* Effect.exit(
        coordinator.prepareSession({
          repoPath: repoDir,
          worktreeRoot,
          correlationId,
          baseRef: "main",
          ...(scenario === "no lease" ? {} : { verifyLease: Effect.void }),
        }),
      );
      const record = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
      if (scenario === "branch at base" || scenario === "pending file only") {
        assert.isTrue(Exit.isSuccess(result));
        assert.strictEqual(record.workspacePath, NodeFS.realpathSync(path));
        assert.strictEqual(record.prBranch, branch);
        assert.strictEqual(runGitSync(path, ["rev-parse", "HEAD"]), base);
        assert.strictEqual(runGitSync(path, ["symbolic-ref", "HEAD"]), `refs/heads/${branch}`);
        assert.isFalse(NodeFS.existsSync(pending));
        return;
      }
      assert.isTrue(Exit.isFailure(result));
      assert.isNull(record.workspacePath);
      assert.isFalse(NodeFS.existsSync(path));
      assert.strictEqual(tip(), tipBefore);
      assert.strictEqual(NodeFS.readFileSync(pending, "utf8"), owner);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  const baseScenarios = [
    "behind",
    "diverged",
    "ahead",
    "local ahead",
    "local diverged",
    "unreachable",
    "unreadable history",
  ] as const;
  it.effect.each(baseScenarios)(
    "builds the next request on the right branch version (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const { tempDir, repoDir, worktreeRoot } = yield* Effect.acquireRelease(
          Effect.sync(createTempRepo),
          ({ tempDir }) =>
            Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
        );
        const origin = NodePath.join(tempDir, "origin.git");
        runGitSync(tempDir, ["clone", "--bare", repoDir, origin]);
        runGitSync(repoDir, ["remote", "add", "origin", origin]);
        runGitSync(repoDir, ["fetch", "origin"]);
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        const prepare = (correlationId: string) =>
          ledger
            .createCorrelation({
              correlationId,
              projectId: "proj",
              requestId: correlationId,
              ...(scenario.startsWith("local") ? {} : { repo: "owner/shop" }),
            })
            .pipe(
              Effect.andThen(
                coordinator.prepareSession({
                  repoPath: repoDir,
                  worktreeRoot,
                  correlationId,
                  baseRef: "main",
                }),
              ),
            );
        const first = yield* prepare("first");
        const initial = runGitSync(repoDir, ["rev-parse", "main"]);
        assert.strictEqual(first.baseSha, initial);
        // The first request's PR merges on the host; this checkout never pulls it.
        const host = NodePath.join(tempDir, "host");
        runGitSync(tempDir, ["clone", origin, host]);
        NodeFS.writeFileSync(NodePath.join(host, "merged.txt"), "first request\n");
        runGitSync(host, ["add", "."]);
        runGitSync(host, ["commit", "-m", "Merge first request"]);
        runGitSync(host, ["push", "origin", "main"]);
        const merged = runGitSync(host, ["rev-parse", "HEAD"]);
        if (scenario.endsWith("diverged") || scenario.endsWith("ahead")) {
          if (scenario.endsWith("ahead")) runGitSync(repoDir, ["fetch", "origin"]);
          if (scenario.endsWith("ahead"))
            runGitSync(repoDir, ["merge", "--ff-only", "origin/main"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "local.txt"), "unpushed\n");
          runGitSync(repoDir, ["add", "."]);
          runGitSync(repoDir, ["commit", "-m", "Local only"]);
        }
        if (scenario === "unreachable")
          runGitSync(repoDir, ["remote", "set-url", "origin", NodePath.join(tempDir, "gone.git")]);
        if (scenario === "unreadable history") {
          // A missing commit object must not read as diverged history.
          NodeFS.writeFileSync(NodePath.join(host, "next.txt"), "next request\n");
          runGitSync(host, ["add", "."]);
          runGitSync(host, ["commit", "-m", "Merge next request"]);
          runGitSync(host, ["push", "origin", "main"]);
          runGitSync(repoDir, ["fetch", "origin"]);
          NodeFS.rmSync(
            NodePath.join(repoDir, ".git", "objects", merged.slice(0, 2), merged.slice(2)),
          );
        }
        const localMain = runGitSync(repoDir, ["rev-parse", "main"]);
        if (scenario.startsWith("local ")) {
          const setup = yield* Effect.result(
            WorktreeSessionCoordinator.checkProjectBase(repoDir, "main", true),
          );
          if (scenario === "local diverged") {
            assert.strictEqual(
              setup._tag === "Failure" && setup.failure.reason,
              "ancestry_violation",
            );
            assert.strictEqual(runGitSync(repoDir, ["rev-parse", "origin/main"]), initial);
          } else assert.strictEqual(setup._tag === "Success" && setup.success, localMain);
        }
        const checkout = runGitSync(repoDir, ["symbolic-ref", "HEAD"]);
        const second = yield* Effect.exit(prepare("second"));
        // The owner's checkout and branches stay where they were.
        assert.strictEqual(runGitSync(repoDir, ["rev-parse", "main"]), localMain);
        assert.strictEqual(runGitSync(repoDir, ["symbolic-ref", "HEAD"]), checkout);
        assert.strictEqual(runGitSync(repoDir, ["status", "--porcelain"]), "");
        const record = Option.getOrThrow(yield* ledger.getCorrelationById("second"));
        if (scenario === "local ahead") {
          const session = Option.getOrThrow(Exit.getSuccess(second));
          assert.strictEqual(record.baseSha, localMain);
          assert.strictEqual(
            session.preRunTreeSha,
            runGitSync(repoDir, ["rev-parse", "main^{tree}"]),
          );
          assert.strictEqual(runGitSync(session.workspacePath, ["rev-parse", "HEAD"]), localMain);
          return;
        }
        if (scenario === "behind") {
          assert.isTrue(Exit.isSuccess(second));
          assert.strictEqual(record.baseSha, merged);
          const session = Option.getOrThrow(Exit.getSuccess(second));
          assert.isTrue(NodeFS.existsSync(NodePath.join(session.workspacePath, "merged.txt")));
          // Resuming the same request keeps that base, even after later merges reach origin.
          const resume = () =>
            coordinator.prepareSession({
              repoPath: repoDir,
              worktreeRoot,
              correlationId: "second",
              baseRef: "main",
            });
          assert.strictEqual((yield* resume()).baseSha, merged);
          NodeFS.writeFileSync(NodePath.join(host, "later.txt"), "another request\n");
          runGitSync(host, ["add", "."]);
          runGitSync(host, ["commit", "-m", "Merge another request"]);
          runGitSync(host, ["push", "origin", "main"]);
          assert.strictEqual((yield* resume()).baseSha, merged);
          return;
        }
        assert.isTrue(Exit.isFailure(second));
        assert.isNull(record.baseSha);
        const message = String(Exit.isFailure(second) ? second.cause : "");
        assert.include(
          message,
          scenario === "unreachable"
            ? "Could not refresh main from origin"
            : scenario === "unreadable history"
              ? "Could not compare main with origin"
              : scenario === "ahead"
                ? "share the local commits"
                : "both have new commits",
        );
      }).pipe(Effect.provide(makeTestLayer()), Effect.scoped),
  );

  it.effect("does not recover deleted projects from a stale legacy workspace", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE projects (id TEXT, workspace_root TEXT)`;
      yield* sql`INSERT INTO projects VALUES ('removed-project','/legacy')`;
      yield* sql`CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, deleted_at TEXT)`;
      yield* sql`INSERT INTO projection_projects VALUES ('removed-project','/deleted','yesterday')`;
      assert.isNull(
        yield* resolveServerProjectWorkspaceBinding("removed-project", Option.some(sql)),
      );
      const staleConfig = ConfigProvider.fromUnknown({
        T3CODE_FACTORY_PROJECT_REPOS_JSON: '{"removed-project":"/also-stale"}',
      });
      assert.isNull(
        yield* resolveServerProjectWorkspaceBinding("removed-project", Option.some(sql)).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, staleConfig),
        ),
      );
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("keeps unrelated checkouts, aliases and project directories untouched", () =>
    Effect.gen(function* () {
      const { tempDir, repoDir, worktreeRoot } = createTempRepo();
      try {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coord = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        const input = {
          repoPath: repoDir,
          worktreeRoot,
          correlationId: "foreign",
          baseRef: "main",
        };
        yield* ledger.createCorrelation({
          correlationId: "foreign",
          projectId: "proj",
          requestId: "req",
          repoPath: repoDir,
        });
        const nested = NodePath.join(repoDir, "nested");
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(coord.prepareSession({ ...input, worktreeRoot: nested })),
          ),
        );
        assert.isFalse(NodeFS.existsSync(nested));
        const workspacePath = NodePath.join(worktreeRoot, "foreign");
        runGitSync(repoDir, ["worktree", "add", "-b", "factory/foreign", workspacePath, "main"]);
        const insideForeign = NodePath.join(workspacePath, "nested");
        assert.strictEqual(
          (yield* Effect.flip(coord.prepareSession({ ...input, worktreeRoot: insideForeign })))
            .reason,
          "path_escape",
        );
        assert.isFalse(NodeFS.existsSync(insideForeign));
        const alias = NodePath.join(worktreeRoot, "alias");
        NodeFS.symlinkSync(workspacePath, alias, "dir");
        assert.isTrue(Exit.isFailure(yield* Effect.exit(coord.prepareSession(input))));
        assert.isTrue(
          yield* Effect.isFailure(coord.prepareSession({ ...input, verifyLease: Effect.void })),
        );
        for (const path of [alias, workspacePath]) {
          const error = yield* Effect.flip(coord.cleanupSession({ ...input, workspacePath: path }));
          assert.strictEqual(error.reason, "path_escape");
          assert.strictEqual(
            runGitSync(workspacePath, ["branch", "--show-current"]),
            "factory/foreign",
          );
        }
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("allows trusted actions only in the current project's intact run checkout", () =>
    Effect.gen(function* () {
      const { tempDir, repoDir, worktreeRoot } = createTempRepo();
      try {
        yield* runFactoryExecutionMigrations();
        const sql = yield* SqlClient.SqlClient;
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        yield* sql`CREATE TABLE projects (id TEXT, workspace_root TEXT)`;
        const repoPath = NodeFS.realpathSync(repoDir);
        const root = NodeFS.realpathSync(worktreeRoot);
        yield* sql`INSERT INTO projects VALUES ('proj', ${repoPath})`;
        yield* ledger.createCorrelation({
          correlationId: "trusted",
          projectId: "proj",
          requestId: "req",
          interpretedRunId: "run",
        });
        const { workspacePath } = yield* coordinator.prepareSession({
          repoPath,
          worktreeRoot: root,
          correlationId: "trusted",
          baseRef: "main",
        });
        const { service } = makeFakeProjectRoleStore();
        const resolve = (projectId: string) =>
          resolveTrustedActionWorkspace(
            "run",
            projectId,
            ledger,
            coordinator,
            Option.some(sql),
            service,
          ).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({ T3CODE_FACTORY_WORKTREE_ROOT: root }),
            ),
          );
        assert.strictEqual(yield* resolve("proj"), workspacePath);
        assert.isNull(yield* resolve("other"));
        for (const status of [
          "cancelled",
          "budget_exceeded",
          "failed",
          "timed_out",
          "superseded",
        ]) {
          yield* ledger.updateCorrelation("trusted", { status });
          assert.isNull(yield* resolve("proj"), status);
        }
        yield* ledger.updateCorrelation("trusted", { status: "running" });
        assert.strictEqual(yield* resolve("proj"), workspacePath);
        const pm = {
          actorId: SteeringAuthorId.make("author"),
          projectId: ProjectId.make("proj"),
          role: "pm" as const,
        };
        yield* service.bindRequestProject(FactoryRequestId.make("req"), pm.projectId);
        yield* service.setRole(pm);
        yield* sql`CREATE TABLE orchestration_v2_projection_threads
          (thread_id TEXT, project_id TEXT, deleted_at TEXT, payload_json TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
          ('req', 'proj', NULL, '{"lineage":{"rootThreadId":"req"}}')`;
        yield* sql`CREATE TABLE factory_interpreter_runs (run_id TEXT, project_id TEXT, input_json TEXT)`;
        const input = {
          pmThreadId: "req",
          pmActorId: pm.actorId,
          intentRevision: 0,
          specId: "spec",
          criteriaHash: "a".repeat(64),
        };
        yield* sql`INSERT INTO factory_interpreter_runs VALUES ('run', 'proj', ${JSON.stringify(input)})`;
        yield* ledger.updateCorrelation("trusted", input);
        assert.strictEqual(yield* resolve("proj"), workspacePath);
        yield* service.revokeRole(pm);
        assert.isNull(yield* resolve("proj"));
        yield* service.setRole(pm);
        yield* sql`UPDATE factory_interpreter_runs SET input_json=json_set(input_json,'$.selectedWorkflowSha','sha')`;
        assert.isNull(yield* resolve("proj"));
        yield* service.setRole({ ...pm, role: "owner" });
        assert.strictEqual(yield* resolve("proj"), workspacePath);
        yield* ledger.updateCorrelation("trusted", { intentRevision: 1, criteriaHash: null });
        assert.isNull(yield* resolve("proj"));
        yield* ledger.updateCorrelation("trusted", { criteriaHash: input.criteriaHash });
        yield* sql`UPDATE factory_interpreter_runs SET input_json=json_set(input_json,'$.intentRevision',1)`;
        assert.strictEqual(yield* resolve("proj"), workspacePath);
        yield* sql`UPDATE projects SET workspace_root='/moved'`;
        assert.isNull(yield* resolve("proj"));
        yield* sql`UPDATE projects SET workspace_root=${repoPath}`;
        const original = runGitSync(workspacePath, ["rev-parse", "HEAD"]);
        const unrelated = runGitSync(workspacePath, ["commit-tree", "HEAD^{tree}", "-m", "orphan"]);
        runGitSync(workspacePath, ["update-ref", "HEAD", unrelated, original]);
        assert.isNull(yield* resolve("proj"), "same branch and tree, unrelated history");
        runGitSync(workspacePath, ["update-ref", "HEAD", original, unrelated]);
        assert.strictEqual(yield* resolve("proj"), workspacePath);
        runGitSync(workspacePath, ["switch", "--detach"]);
        assert.isNull(yield* resolve("proj"));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("keeps ignored files and clears the binding only after clean removal", () =>
    Effect.gen(function* () {
      const { tempDir, repoDir, worktreeRoot } = createTempRepo();
      try {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coord = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        const input = { repoPath: repoDir, worktreeRoot, correlationId: "owned", baseRef: "main" };
        yield* ledger.createCorrelation({
          correlationId: "owned",
          projectId: "proj",
          requestId: "req",
        });
        const { workspacePath } = yield* coord.prepareSession(input);
        const cleanup = coord.cleanupSession({ ...input, workspacePath });
        NodeFS.appendFileSync(NodePath.join(repoDir, ".git", "info", "exclude"), "\nprivate.txt\n");
        const file = NodePath.join(workspacePath, "private.txt");
        NodeFS.writeFileSync(file, "preserve");
        const error = yield* Effect.flip(cleanup);
        assert.strictEqual(error.reason, "dirty_worktree");
        assert.include(error.message, "ignored");
        assert.strictEqual(NodeFS.readFileSync(file, "utf8"), "preserve");
        NodeFS.unlinkSync(file);
        const alias = NodePath.join(worktreeRoot, "alias");
        NodeFS.symlinkSync(workspacePath, alias, "dir");
        assert.strictEqual(
          (yield* Effect.flip(coord.cleanupSession({ ...input, workspacePath: alias }))).reason,
          "path_escape",
        );
        assert.isTrue((yield* cleanup).removed);
        assert.isFalse((yield* cleanup).removed);
        assert.isNull(Option.getOrThrow(yield* ledger.getCorrelationById("owned")).workspacePath);
        assert.isFalse((yield* coord.prepareSession(input)).reused);
        yield* ledger.createCorrelation({
          correlationId: "busy",
          projectId: "proj",
          requestId: "busy",
        });
        const busy = yield* coord.prepareSession({ ...input, correlationId: "busy" });
        const blocked = yield* Effect.flip(
          coord.cleanupSession({ ...input, workspacePath: busy.workspacePath }),
        );
        assert.strictEqual(blocked.reason, "stale_fence");
        assert.isTrue(NodeFS.existsSync(busy.workspacePath));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("says why each kept workspace was kept and leaves its files in place", () =>
    Effect.gen(function* () {
      const { tempDir, repoDir, worktreeRoot } = createTempRepo();
      try {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coord = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        const input = { repoPath: repoDir, worktreeRoot, baseRef: "main" };
        const kept = function* (requestId: string, change?: (workspacePath: string) => void) {
          yield* ledger.createCorrelation({
            correlationId: requestId,
            projectId: "proj",
            requestId,
          });
          const { workspacePath } = yield* coord.prepareSession({
            ...input,
            correlationId: requestId,
          });
          change?.(workspacePath);
          const error = yield* Effect.flip(coord.cleanupSession({ ...input, workspacePath }));
          assert.isTrue(NodeFS.existsSync(workspacePath));
          assert.strictEqual(
            Option.getOrThrow(yield* ledger.getCorrelationById(requestId)).workspacePath,
            workspacePath,
          );
          return { error, workspacePath };
        };

        const tracked = yield* kept("tracked", (workspacePath) =>
          NodeFS.appendFileSync(NodePath.join(workspacePath, "README.md"), "edited\n"),
        );
        assert.strictEqual(tracked.error.reason, "dirty_worktree");
        assert.match(tracked.error.message, /^Workspace kept\. Review and move or commit changed/);
        assert.include(
          NodeFS.readFileSync(NodePath.join(tracked.workspacePath, "README.md"), "utf8"),
          "edited",
        );

        const untracked = yield* kept("untracked", (workspacePath) =>
          NodeFS.writeFileSync(NodePath.join(workspacePath, "notes.txt"), "draft"),
        );
        assert.strictEqual(untracked.error.reason, "dirty_worktree");
        assert.match(untracked.error.message, /^Workspace kept\..*untracked/);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(untracked.workspacePath, "notes.txt"), "utf8"),
          "draft",
        );

        const held = yield* kept(activeLease.requestId);
        assert.strictEqual(held.error.reason, "stale_fence");
        assert.strictEqual(
          held.error.message,
          "Workspace kept. Wait for the request’s active work to finish before retrying cleanup.",
        );

        const unverifiable = yield* kept("unverifiable");
        assert.strictEqual(unverifiable.error.reason, "ledger_error");
        assert.strictEqual(
          unverifiable.error.message,
          "Workspace kept. Retry cleanup when Factory can verify active leases.",
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("keeps a workspace whose request restarted while cleanup ran", () =>
    Effect.gen(function* () {
      const { tempDir, repoDir, worktreeRoot } = createTempRepo();
      try {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coord = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        const input = { repoPath: repoDir, worktreeRoot, baseRef: "main" };
        yield* ledger.createCorrelation({
          correlationId: "restarted",
          projectId: "proj",
          requestId: "restarted",
        });
        const { workspacePath } = yield* coord.prepareSession({
          ...input,
          correlationId: "restarted",
        });
        NodeFS.writeFileSync(NodePath.join(workspacePath, ".gitignore"), "build/\n");
        runGitSync(workspacePath, ["add", ".gitignore"]);
        runGitSync(workspacePath, ["commit", "-q", "-m", "ignore build"]);
        yield* ledger.updateCorrelation("restarted", { status: "cancelled" });
        const output = NodePath.join(workspacePath, "build", "out.txt");
        restartOnRecheck.set("restarted", {
          checks: 0,
          restart: ledger.updateCorrelation("restarted", { status: "running" }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                NodeFS.mkdirSync(NodePath.dirname(output));
                NodeFS.writeFileSync(output, "new run");
              }),
            ),
            Effect.as([]),
            Effect.orDie,
          ),
        });
        const error = yield* Effect.flip(coord.cleanupSession({ ...input, workspacePath }));
        assert.strictEqual(error.reason, "stale_fence");
        assert.strictEqual(
          error.message,
          "Workspace kept. Its request changed while cleanup ran. Retry cleanup when the request has finished.",
        );
        assert.strictEqual(NodeFS.readFileSync(output, "utf8"), "new run");
        const record = Option.getOrThrow(yield* ledger.getCorrelationById("restarted"));
        assert.strictEqual(record.workspacePath, workspacePath);
        assert.strictEqual(record.status, "running");

        yield* ledger.createCorrelation({
          correlationId: "leased",
          projectId: "proj",
          requestId: "leased",
        });
        const leased = yield* coord.prepareSession({ ...input, correlationId: "leased" });
        restartOnRecheck.set("leased", { checks: 0, restart: Effect.succeed([activeLease]) });
        const held = yield* Effect.flip(
          coord.cleanupSession({ ...input, workspacePath: leased.workspacePath }),
        );
        assert.strictEqual(held.message, error.message);
        assert.isTrue(NodeFS.existsSync(leased.workspacePath));
      } finally {
        restartOnRecheck.delete("leased");
        restartOnRecheck.delete("restarted");
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect.each(["dirty", "committed"] as const)(
    "starts a restarted run in a fresh worktree, never the failed run's (%s leftover)",
    (leftover) =>
      Effect.gen(function* () {
        const { tempDir, repoDir, worktreeRoot } = createTempRepo();
        try {
          yield* runFactoryExecutionMigrations();
          const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const coord = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
          const correlationId = "corr-restart";
          const input = { repoPath: repoDir, worktreeRoot, correlationId, baseRef: "main" };
          yield* ledger.createCorrelation({ correlationId, projectId: "proj", requestId: "req" });
          const failed = yield* coord.prepareSession(input);
          const leftoverFile = NodePath.join(failed.workspacePath, "half-built.txt");
          NodeFS.writeFileSync(leftoverFile, "from the failed run");
          if (leftover === "committed") {
            runGitSync(failed.workspacePath, ["add", "."]);
            runGitSync(failed.workspacePath, ["commit", "-m", "failed run"]);
          }
          const failedHead = runGitSync(failed.workspacePath, ["rev-parse", "HEAD"]);
          yield* ledger.updateCorrelation(correlationId, {
            ...WorktreeSessionCoordinator.restartWorkspaceBinding(correlationId, "outer-2"),
            outerRunId: "outer-2",
            status: "running",
          });
          const rebound = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
          const restarted = yield* coord.prepareSession({
            ...input,
            ...(rebound.prBranch ? { branchName: rebound.prBranch } : {}),
          });

          assert.notStrictEqual(restarted.workspacePath, failed.workspacePath);
          assert.notStrictEqual(restarted.branchName, failed.branchName);
          assert.isFalse(restarted.reused);
          assert.strictEqual(restarted.baseSha, failed.baseSha);
          assert.strictEqual(
            runGitSync(restarted.workspacePath, ["rev-parse", "HEAD"]),
            restarted.baseSha,
          );
          assert.strictEqual(
            runGitSync(restarted.workspacePath, ["status", "--porcelain", "--untracked-files=all"]),
            "",
          );
          assert.isFalse(
            NodeFS.existsSync(NodePath.join(restarted.workspacePath, "half-built.txt")),
          );
          // The failed run's checkout stays as evidence, outside the request's binding.
          assert.strictEqual(NodeFS.readFileSync(leftoverFile, "utf8"), "from the failed run");
          assert.strictEqual(
            runGitSync(repoDir, ["rev-parse", `refs/heads/${failed.branchName}`]),
            failedHead,
          );
          const orphan = yield* Effect.flip(
            coord.cleanupSession({ ...input, workspacePath: failed.workspacePath }),
          );
          assert.strictEqual(orphan.reason, "path_escape");
          assert.isTrue(NodeFS.existsSync(failed.workspacePath));
          const bound = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
          assert.strictEqual(bound.workspacePath, restarted.workspacePath);
          assert.strictEqual(bound.prBranch, restarted.branchName);
          const again = yield* coord.prepareSession({ ...input, branchName: restarted.branchName });
          assert.isTrue(again.reused);
          assert.strictEqual(again.workspacePath, restarted.workspacePath);
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(makeTestLayer())),
  );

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

          const unusual = " leading\nname.txt";
          NodeFS.writeFileSync(NodePath.join(prepared.workspacePath, unusual), "test");
          runGitSync(prepared.workspacePath, ["add", "--", unusual]);
          runGitSync(prepared.workspacePath, ["commit", "-m", "preserve path"]);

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

          const candidate = {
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
          };
          const finalize = coord.finalizeCandidate(candidate);
          runGitSync(prepared.workspacePath, ["switch", "-q", "-c", "different"]);
          assert.strictEqual((yield* Effect.flip(finalize)).reason, "path_escape");
          assert.isTrue(Option.isNone(yield* ledger.getLatestCandidateManifest("corr-wt-1")));
          runGitSync(prepared.workspacePath, ["switch", "-q", prepared.branchName]);
          for (const mismatch of [{ runId: "other-run" }, { leaseId: "other-lease" }]) {
            const rejected = yield* Effect.result(
              coord.finalizeCandidate({ ...candidate, ...mismatch }),
            );
            assert.strictEqual(
              rejected._tag === "Failure" && rejected.failure.reason,
              "stale_fence",
            );
          }
          assert.isTrue(Option.isNone(yield* ledger.getLatestCandidateManifest("corr-wt-1")));
          const readModes = ledger.getCorrelationById(candidate.correlationId).pipe(
            Effect.map((row) => {
              const current = Option.getOrThrow(row);
              return [current.yeetEnabled, current.yeetBuilt];
            }),
          );
          const sql = yield* SqlClient.SqlClient;
          assert.isTrue(yield* Effect.isFailure(finalize), "mode state unavailable");
          yield* runFactoryIdeationMigrations();
          yield* sql`INSERT INTO factory_ideation_sessions
            (session_id,project_id,request_id,stage,yeet_enabled,created_at_ms,updated_at_ms)
            VALUES ('session','other','req-wt-1','ready_for_build',1,1,1)`;
          assert.isTrue(yield* Effect.isFailure(finalize), "session belongs to another project");
          assert.deepEqual(yield* readModes, [false, false]);
          yield* sql`UPDATE factory_ideation_sessions SET project_id='proj-1' WHERE session_id='session'`;
          yield* sql`CREATE TRIGGER lose_modes BEFORE UPDATE OF yeet_built ON factory_execution_correlations
            BEGIN SELECT RAISE(ABORT, 'modes unavailable'); END`;
          assert.isTrue(yield* Effect.isFailure(finalize));
          assert.isTrue(
            Option.isNone(yield* ledger.getLatestCandidateManifest(candidate.correlationId)),
          );
          yield* sql`DROP TRIGGER lose_modes`;
          const revoked = coord.finalizeCandidate({
            ...candidate,
            verifyBinding: Effect.fail({ message: "project changed during finalization" }),
          });
          assert.isTrue(yield* Effect.isFailure(revoked));
          assert.isTrue(
            Option.isNone(yield* ledger.getLatestCandidateManifest(candidate.correlationId)),
          );
          assert.deepEqual(yield* readModes, [false, false]);
          const switchedOff = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator.pipe(
            Effect.flatMap((session) => session.finalizeCandidate(candidate)),
            Effect.provide(Layer.fresh(WorktreeSessionCoordinator.layer)),
            Effect.provideService(ExecutionLedgerStore.ExecutionLedgerStore, {
              ...ledger,
              recordCandidateManifest: (input) =>
                sql`UPDATE factory_ideation_sessions SET yeet_enabled=0 WHERE session_id='session'`.pipe(
                  Effect.orDie,
                  Effect.andThen(ledger.recordCandidateManifest(input)),
                ),
            }),
            Effect.result,
          );
          assert.deepEqual(
            yield* sql`SELECT yeet_enabled FROM factory_ideation_sessions WHERE session_id='session'`,
            [{ yeet_enabled: 0 }],
          );
          assert.isTrue(switchedOff._tag === "Failure", "YEET revoked before commit");
          assert.deepEqual(yield* readModes, [false, false]);
          assert.isTrue(
            Option.isNone(yield* ledger.getLatestCandidateManifest(candidate.correlationId)),
          );
          yield* sql`UPDATE factory_ideation_sessions SET yeet_enabled=1 WHERE session_id='session'`;
          const [manifest, replay] = yield* Effect.all([finalize, finalize], { concurrency: 2 });
          assert.strictEqual(replay.candidateId, manifest.candidateId);
          assert.lengthOf(yield* sql`SELECT candidate_id FROM factory_candidate_jobs`, 1);
          assert.isTrue(yield* Effect.isFailure(revoked));
          NodeFS.appendFileSync(NodePath.join(prepared.workspacePath, "feature.txt"), "changed\n");
          runGitSync(prepared.workspacePath, ["commit", "-am", "later change"]);
          assert.isTrue(yield* Effect.isFailure(finalize), "same attempt cannot replace its build");
          assert.lengthOf(yield* sql`SELECT candidate_id FROM factory_candidate_manifests`, 1);
          assert.deepEqual(yield* readModes, [true, true]);
          assert.deepStrictEqual(manifest.changedPaths, [unusual, "feature.txt"]);
          // The diff was read and nothing in it loosens a baseline.
          assert.deepStrictEqual(manifest.baselineFindings, []);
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

  it.effect("binds a mobile request's build to its commit, never to a leftover web export", () =>
    Effect.gen(function* () {
      const { tempDir, repoDir, worktreeRoot } = createTempRepo();
      try {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coord = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        const sql = yield* SqlClient.SqlClient;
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
        NodeFS.writeFileSync(NodePath.join(prepared.workspacePath, ".gitignore"), "dist/\n");
        NodeFS.writeFileSync(NodePath.join(prepared.workspacePath, "App.tsx"), "export {};\n");
        runGitSync(prepared.workspacePath, ["add", "."]);
        runGitSync(prepared.workspacePath, ["commit", "-m", "feat: screen"]);
        // An Expo web export left in the tree is not the iOS app this request is verified on.
        NodeFS.mkdirSync(NodePath.join(prepared.workspacePath, "dist"));
        NodeFS.writeFileSync(NodePath.join(prepared.workspacePath, "dist/index.html"), "old");
        yield* runFactoryIdeationMigrations();
        yield* sql`CREATE TABLE factory_evidence_criteria(request_id TEXT, intent_revision INTEGER,
          platform TEXT)`;
        yield* sql`INSERT INTO factory_evidence_criteria VALUES ('req-wt-1',0,'ios')`;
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
        });
        assert.match(manifest.buildId, new RegExp(`^build:${manifest.headSha.slice(0, 12)}:`));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(makeTestLayer(7))),
  );
});

const scratchRepo = Effect.acquireRelease(Effect.sync(createTempRepo), ({ tempDir }) =>
  Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
);
const correlationCount = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM factory_execution_correlations`,
).pipe(Effect.map(([row]) => row?.n ?? -1));
const localBranches = (repo: string) =>
  runGitSync(repo, ["for-each-ref", "--format=%(refname)", "refs/heads/"]).split("\n");
const isDetached = (path: string) => {
  try {
    runGitSync(path, ["symbolic-ref", "-q", "HEAD"]);
    return false;
  } catch {
    return true;
  }
};
const scratchPending = (repo: string, slug: string) =>
  NodePath.join(
    NodeFS.realpathSync(
      runGitSync(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    ),
    "factory-ideation-pending",
    slug,
  );

describe("WorktreeSessionCoordinator scratch workspaces", () => {
  it.effect("checks out one pinned commit, detached, with no branch and no correlation row", () =>
    Effect.gen(function* () {
      const { repoDir, worktreeRoot } = yield* scratchRepo;
      yield* runFactoryExecutionMigrations();
      const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
      const base = runGitSync(repoDir, ["rev-parse", "main"]);
      const input = {
        repoPath: repoDir,
        worktreeRoot,
        sessionId: "ideation:orders-csv",
        baseSha: base,
        verifyLease: Effect.void,
      };
      const scratch = yield* coordinator.prepareScratchWorkspace(input);
      assert.strictEqual(
        scratch.workspacePath,
        NodePath.join(NodeFS.realpathSync(worktreeRoot), "ideation", "ideation-orders-csv"),
      );
      assert.strictEqual(scratch.baseSha, base);
      assert.isFalse(scratch.reused);
      assert.isTrue(isDetached(scratch.workspacePath));
      assert.strictEqual(runGitSync(scratch.workspacePath, ["rev-parse", "HEAD"]), base);
      assert.deepStrictEqual(localBranches(repoDir), ["refs/heads/main"]);
      assert.strictEqual(yield* correlationCount, 0);
      const admin = runGitSync(scratch.workspacePath, ["rev-parse", "--absolute-git-dir"]);
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(admin, "factory-ideation"), "utf8"),
        "ideation:orders-csv",
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(admin, "factory-session")));
      assert.isFalse(NodeFS.existsSync(scratchPending(repoDir, "ideation-orders-csv")));

      // A branch name or short id would let the session's base move under it.
      for (const baseSha of ["main", base.slice(0, 12), "0".repeat(40)])
        assert.isTrue(
          yield* Effect.isFailure(
            coordinator.prepareScratchWorkspace({ ...input, sessionId: "other", baseSha }),
          ),
        );
      assert.isFalse(NodeFS.existsSync(NodePath.join(worktreeRoot, "ideation", "other")));

      NodeFS.writeFileSync(NodePath.join(repoDir, "later.txt"), "later\n");
      runGitSync(repoDir, ["add", "later.txt"]);
      runGitSync(repoDir, ["commit", "-m", "later"]);
      const again = yield* coordinator.prepareScratchWorkspace(input);
      assert.isTrue(again.reused);
      assert.strictEqual(again.workspacePath, scratch.workspacePath);
      assert.strictEqual(runGitSync(scratch.workspacePath, ["rev-parse", "HEAD"]), base);
      assert.deepStrictEqual(localBranches(repoDir), ["refs/heads/main"]);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "leaves the build's own session for the same request alone before, during and after",
    () =>
      Effect.gen(function* () {
        const { repoDir, worktreeRoot } = yield* scratchRepo;
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        const correlationId = "corr-orders";
        yield* ledger.createCorrelation({
          correlationId,
          projectId: "proj",
          requestId: "req-orders",
        });
        const build = {
          repoPath: repoDir,
          worktreeRoot,
          correlationId,
          baseRef: "main",
          verifyLease: Effect.void,
        };
        const binding = Effect.map(ledger.getCorrelationById(correlationId), (record) => {
          const { workspacePath, prBranch, baseSha, worktreeRoot, repoPath, preRunTreeSha } =
            Option.getOrThrow(record);
          return { workspacePath, prBranch, baseSha, worktreeRoot, repoPath, preRunTreeSha };
        });
        const before = yield* coordinator.prepareSession(build);
        const boundBefore = yield* binding;
        const scratchInput = {
          repoPath: repoDir,
          worktreeRoot,
          sessionId: "ideation:req-orders",
          baseSha: before.baseSha,
          verifyLease: Effect.void,
        };
        yield* coordinator.prepareScratchWorkspace(scratchInput);

        const during = yield* coordinator.prepareSession(build);
        assert.isTrue(during.reused);
        assert.strictEqual(during.workspacePath, before.workspacePath);
        assert.strictEqual(during.branchName, "factory/corr-orders");
        assert.strictEqual(during.baseSha, before.baseSha);
        assert.deepStrictEqual(yield* binding, boundBefore);
        assert.strictEqual(
          yield* coordinator.verifyWorkspace({
            worktreeRoot,
            workspacePath: before.workspacePath,
            correlationId,
            projectId: "proj",
            requestId: FactoryRequestId.make("req-orders"),
            baseSha: before.baseSha,
            branchName: before.branchName,
          }),
          before.workspacePath,
        );
        assert.deepStrictEqual(localBranches(repoDir), [
          "refs/heads/factory/corr-orders",
          "refs/heads/main",
        ]);
        assert.strictEqual(yield* correlationCount, 1);

        yield* coordinator.cleanupScratchWorkspace({ ...scratchInput, assertIdle: Effect.void });
        const after = yield* coordinator.prepareSession(build);
        assert.isTrue(after.reused);
        assert.strictEqual(after.workspacePath, before.workspacePath);
        assert.deepStrictEqual(yield* binding, boundBefore);
        assert.isTrue(NodeFS.existsSync(NodePath.join(before.workspacePath, "README.md")));

        // A scratch made first does not stop a later build from starting.
        yield* ledger.createCorrelation({
          correlationId: "corr-later",
          projectId: "proj",
          requestId: "req-later",
        });
        yield* coordinator.prepareScratchWorkspace({
          ...scratchInput,
          sessionId: "ideation:req-later",
        });
        const later = yield* coordinator.prepareSession({ ...build, correlationId: "corr-later" });
        assert.isFalse(later.reused);
        assert.strictEqual(later.branchName, "factory/corr-later");
        assert.strictEqual(yield* correlationCount, 2);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "removes the checkout on cleanup, files and all, but keeps it while a turn may run",
    () =>
      Effect.gen(function* () {
        const { repoDir, worktreeRoot } = yield* scratchRepo;
        yield* runFactoryExecutionMigrations();
        const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        const input = {
          repoPath: repoDir,
          worktreeRoot,
          sessionId: "ideation:orders-csv",
          baseSha: runGitSync(repoDir, ["rev-parse", "main"]),
          verifyLease: Effect.void,
        };
        const { workspacePath } = yield* coordinator.prepareScratchWorkspace(input);
        const admin = runGitSync(workspacePath, ["rev-parse", "--absolute-git-dir"]);
        NodeFS.writeFileSync(NodePath.join(workspacePath, "notes.md"), "turn output");
        NodeFS.writeFileSync(NodePath.join(workspacePath, "README.md"), "edited");

        const kept = yield* Effect.exit(
          coordinator.cleanupScratchWorkspace({
            ...input,
            assertIdle: Effect.fail({ message: "a turn is running" }),
          }),
        );
        assert.isTrue(Exit.isFailure(kept));
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(workspacePath, "notes.md"), "utf8"),
          "turn output",
        );

        assert.deepStrictEqual(
          yield* coordinator.cleanupScratchWorkspace({ ...input, assertIdle: Effect.void }),
          { removed: true },
        );
        assert.isFalse(NodeFS.existsSync(workspacePath));
        assert.isFalse(NodeFS.existsSync(admin));
        assert.notInclude(runGitSync(repoDir, ["worktree", "list", "--porcelain"]), workspacePath);
        assert.deepStrictEqual(localBranches(repoDir), ["refs/heads/main"]);
        assert.deepStrictEqual(
          yield* coordinator.cleanupScratchWorkspace({ ...input, assertIdle: Effect.void }),
          { removed: false },
        );
        assert.strictEqual(runGitSync(repoDir, ["show", "HEAD:README.md"]), "# Demo");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("finds leftovers after a restart, including a start a crash left unmarked", () =>
    Effect.gen(function* () {
      const { repoDir, worktreeRoot } = yield* scratchRepo;
      const base = runGitSync(repoDir, ["rev-parse", "main"]);
      const scratchFor = (sessionId: string) => ({
        repoPath: repoDir,
        worktreeRoot,
        sessionId,
        baseSha: base,
        verifyLease: Effect.void,
      });
      const ideationRoot = NodePath.join(worktreeRoot, "ideation");
      // The process that made these is gone; only Git and the files remain.
      yield* Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        yield* coordinator.prepareScratchWorkspace(scratchFor("ideation:a"));
        yield* ledger.createCorrelation({
          correlationId: "corr-a",
          projectId: "proj",
          requestId: "req-a",
        });
        yield* coordinator.prepareSession({
          repoPath: repoDir,
          worktreeRoot,
          correlationId: "corr-a",
          baseRef: "main",
          verifyLease: Effect.void,
        });
      }).pipe(Effect.provide(makeTestLayer(), { local: true }));
      const pending = scratchPending(repoDir, "ideation-b");
      NodeFS.mkdirSync(NodePath.dirname(pending), { recursive: true });
      NodeFS.writeFileSync(pending, "ideation:b");
      runGitSync(repoDir, [
        "worktree",
        "add",
        "--detach",
        "--",
        NodePath.join(ideationRoot, "ideation-b"),
        base,
      ]);
      runGitSync(repoDir, [
        "worktree",
        "add",
        "--detach",
        "--",
        NodePath.join(ideationRoot, "stray"),
        base,
      ]);

      yield* runFactoryExecutionMigrations();
      const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
      const summary = (listed: ReadonlyArray<WorktreeSessionCoordinator.ListedScratchWorkspace>) =>
        listed
          .map(({ workspacePath, sessionId, interrupted, headSha }) => ({
            name: NodePath.basename(workspacePath),
            sessionId,
            interrupted,
            headSha,
          }))
          .toSorted((a, b) => a.name.localeCompare(b.name));
      assert.deepStrictEqual(
        summary(yield* coordinator.listScratchWorkspaces({ repoPath: repoDir, worktreeRoot })),
        [
          { name: "ideation-a", sessionId: "ideation:a", interrupted: false, headSha: base },
          { name: "ideation-b", sessionId: "ideation:b", interrupted: true, headSha: base },
          { name: "stray", sessionId: null, interrupted: false, headSha: base },
        ],
      );
      for (const sessionId of ["ideation:a", "ideation:b"])
        assert.deepStrictEqual(
          yield* coordinator.cleanupScratchWorkspace({
            ...scratchFor(sessionId),
            assertIdle: Effect.void,
          }),
          { removed: true },
        );
      assert.isFalse(NodeFS.existsSync(pending));
      // Not Factory's: the marker or pending file is what proves ownership, not the folder.
      assert.isTrue(
        yield* Effect.isFailure(
          coordinator.cleanupScratchWorkspace({ ...scratchFor("stray"), assertIdle: Effect.void }),
        ),
      );
      assert.isTrue(
        yield* Effect.isFailure(coordinator.prepareScratchWorkspace(scratchFor("stray"))),
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(ideationRoot, "stray", "README.md")));
      assert.deepStrictEqual(
        summary(yield* coordinator.listScratchWorkspaces({ repoPath: repoDir, worktreeRoot })),
        [{ name: "stray", sessionId: null, interrupted: false, headSha: base }],
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(worktreeRoot, "corr-a", "README.md")));
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("is kept by the build's delete paths and by user worktree removal", () =>
    Effect.gen(function* () {
      const { repoDir, worktreeRoot } = yield* scratchRepo;
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
      const base = runGitSync(repoDir, ["rev-parse", "main"]);
      const input = {
        repoPath: repoDir,
        worktreeRoot,
        sessionId: "ideation:req-x",
        baseSha: base,
        verifyLease: Effect.void,
      };
      const { workspacePath } = yield* coordinator.prepareScratchWorkspace(input);
      const ideationRoot = NodePath.join(worktreeRoot, "ideation");

      for (const root of [worktreeRoot, ideationRoot]) {
        const refused = yield* Effect.flip(
          coordinator.cleanupSession({ repoPath: repoDir, worktreeRoot: root, workspacePath }),
        );
        assert.strictEqual(refused.reason, "path_escape");
      }
      yield* ledger.createCorrelation({
        correlationId: "corr-x",
        projectId: "proj",
        requestId: "req-x",
      });
      const build = yield* coordinator.prepareSession({
        repoPath: repoDir,
        worktreeRoot,
        correlationId: "corr-x",
        baseRef: "main",
        verifyLease: Effect.void,
      });
      assert.isTrue(
        yield* Effect.isFailure(
          coordinator.verifyWorkspace({
            worktreeRoot: ideationRoot,
            workspacePath,
            correlationId: "corr-x",
            projectId: "proj",
            requestId: FactoryRequestId.make("req-x"),
            baseSha: base,
            branchName: build.branchName,
          }),
        ),
      );
      assert.isTrue(holdsFactorySession(workspacePath));
      assert.isTrue(holdsFactorySession(build.workspacePath));
      assert.isTrue(NodeFS.existsSync(NodePath.join(workspacePath, "README.md")));

      // A marked checkout someone moved onto a branch is no longer disposable.
      runGitSync(workspacePath, ["switch", "-c", "kept-work"]);
      assert.isTrue(
        yield* Effect.isFailure(
          coordinator.cleanupScratchWorkspace({ ...input, assertIdle: Effect.void }),
        ),
      );
      assert.isTrue(yield* Effect.isFailure(coordinator.prepareScratchWorkspace(input)));
      assert.isTrue(NodeFS.existsSync(NodePath.join(workspacePath, "README.md")));
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("creates nothing, and removes nothing, when the lease check fails", () =>
    Effect.gen(function* () {
      const { repoDir, worktreeRoot } = yield* scratchRepo;
      yield* runFactoryExecutionMigrations();
      const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
      const input = {
        repoPath: repoDir,
        worktreeRoot,
        sessionId: "ideation:orders-csv",
        baseSha: runGitSync(repoDir, ["rev-parse", "main"]),
      };
      const path = NodePath.join(worktreeRoot, "ideation", "ideation-orders-csv");
      const lost = yield* Effect.flip(
        coordinator.prepareScratchWorkspace({
          ...input,
          verifyLease: Effect.fail({ message: "lease lost" }),
        }),
      );
      assert.strictEqual(lost.reason, "stale_fence");
      assert.isFalse(NodeFS.existsSync(path));

      let checks = 0;
      const expiresLater = Effect.suspend(() =>
        checks++ === 0 ? Effect.void : Effect.fail({ message: "lease expired" }),
      );
      assert.isTrue(
        yield* Effect.isFailure(
          coordinator.prepareScratchWorkspace({ ...input, verifyLease: expiresLater }),
        ),
      );
      assert.isFalse(NodeFS.existsSync(path));
      assert.notInclude(
        runGitSync(repoDir, ["worktree", "list", "--porcelain"]),
        "ideation-orders-csv",
      );

      const made = yield* coordinator.prepareScratchWorkspace({
        ...input,
        verifyLease: Effect.void,
      });
      assert.isFalse(made.reused);
      NodeFS.writeFileSync(NodePath.join(path, "notes.md"), "turn output");
      // A dirty scratch is rebuilt only under a live lease.
      assert.isTrue(
        yield* Effect.isFailure(
          coordinator.prepareScratchWorkspace({
            ...input,
            verifyLease: Effect.fail({ message: "lease lost" }),
          }),
        ),
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(path, "notes.md")));
      const rebuilt = yield* coordinator.prepareScratchWorkspace({
        ...input,
        verifyLease: Effect.void,
      });
      assert.isFalse(rebuilt.reused);
      assert.isFalse(NodeFS.existsSync(NodePath.join(path, "notes.md")));
    }).pipe(Effect.provide(makeTestLayer())),
  );
});
