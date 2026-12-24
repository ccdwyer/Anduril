// oxlint-disable effecttsgo/node-builtin-import -- Test creates real temporary git repositories and worktrees.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { LeaseRecord } from "@t3tools/contracts/factoryFleet";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { LeasePort, LeasePortError } from "../fleet/leases/LeasePort.ts";
import * as YoloYeetModeService from "../ideation/YoloYeetModeService.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import * as WorkspaceCleanup from "./WorkspaceCleanup.ts";
import * as WorktreeSessionCoordinator from "./WorktreeSessionCoordinator.ts";

const git = (cwd: string, args: ReadonlyArray<string>): string =>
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

const tempRepo = () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-cleanup-test-"));
  const repoPath = NodePath.join(tempDir, "repo");
  const worktreeRoot = NodePath.join(tempDir, "worktrees");
  NodeFS.mkdirSync(repoPath, { recursive: true });
  NodeFS.mkdirSync(worktreeRoot, { recursive: true });
  git(repoPath, ["init", "-b", "main"]);
  NodeFS.writeFileSync(NodePath.join(repoPath, "README.md"), "# Demo\n");
  git(repoPath, ["add", "."]);
  git(repoPath, ["commit", "-m", "initial"]);
  return { tempDir, repoPath, worktreeRoot };
};

const lease = Schema.decodeSync(LeaseRecord)({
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

const unused = () => Effect.fail(new LeasePortError({ reason: "store", message: "unused" }));
const leases = Layer.succeed(
  LeasePort,
  LeasePort.of({
    acquire: unused,
    renew: unused,
    release: unused,
    revokeForWorker: () => Effect.succeed([]),
    verifyActiveFence: () => Effect.succeed({ valid: true }),
    getActiveLease: () => Effect.succeedNone,
    listLeases: (filter) =>
      filter?.requestId === "unverifiable"
        ? Effect.fail(new LeasePortError({ reason: "store", message: "lease store offline" }))
        : Effect.succeed(filter?.requestId === lease.requestId && filter.activeOnly ? [lease] : []),
  }),
);

const testLayer = (
  wrapLedger: (
    ledger: ExecutionLedgerStore.ExecutionLedgerStore["Service"],
  ) => ExecutionLedgerStore.ExecutionLedgerStore["Service"] = (ledger) => ledger,
) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const realLedger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
    Layer.provide(sqlite),
  );
  const ledger = Layer.effect(
    ExecutionLedgerStore.ExecutionLedgerStore,
    Effect.gen(function* () {
      return wrapLedger(yield* ExecutionLedgerStore.ExecutionLedgerStore);
    }),
  ).pipe(Layer.provide(realLedger));
  const modes = YoloYeetModeService.layer.pipe(Layer.provide(sqlite));
  const coordinator = WorktreeSessionCoordinator.layer.pipe(
    Layer.provide(Layer.mergeAll(realLedger, leases, modes)),
  );
  return Layer.mergeAll(sqlite, ledger, leases, coordinator);
};

const grace = Duration.hours(24);
const graceMs = Duration.toMillis(grace);

/** Prepares a real session for a request and moves it to `status`. */
const session = Effect.fn(function* (
  repo: ReturnType<typeof tempRepo>,
  requestId: string,
  status: string,
  patch: ExecutionLedgerStore.UpdateCorrelationPatch = {},
) {
  const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
  const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
  yield* ledger.createCorrelation({ correlationId: requestId, projectId: "proj", requestId });
  const prepared = yield* coordinator.prepareSession({
    repoPath: repo.repoPath,
    worktreeRoot: repo.worktreeRoot,
    correlationId: requestId,
    baseRef: "main",
  });
  yield* ledger.updateCorrelation(requestId, {
    status,
    ...(status === "merged" ? { mergeCommitSha: "f".repeat(40) } : {}),
    ...patch,
  });
  return prepared;
});

const binding = Effect.fn(function* (correlationId: string) {
  const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
  return Option.getOrThrow(yield* ledger.getCorrelationById(correlationId)).workspacePath;
});

const withRepo = <A, E, R>(body: (repo: ReturnType<typeof tempRepo>) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(tempRepo),
    (repo) => Effect.andThen(runFactoryExecutionMigrations(), body(repo)),
    (repo) => Effect.sync(() => NodeFS.rmSync(repo.tempDir, { recursive: true, force: true })),
  );

describe("WorkspaceCleanup", () => {
  it.effect("removes clean merged and cancelled workspaces only after the grace period", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const merged = yield* session(repo, "merged-req", "merged");
        const cancelled = yield* session(repo, "cancelled-req", "cancelled");
        // Verification, approval and the PR gate read the candidate's tree from this checkout.
        const untouched = yield* Effect.forEach(
          [
            "running",
            "waiting_approval",
            "completed",
            "pr_opened",
            "pr_closed",
            "failed",
            "budget_exceeded",
          ],
          (status) => session(repo, `${status}-req`, status),
        );

        yield* TestClock.adjust(graceMs - 1);
        assert.deepStrictEqual(yield* WorkspaceCleanup.sweep({ graceMs }), []);
        assert.isTrue(NodeFS.existsSync(merged.workspacePath));

        yield* TestClock.adjust(1);
        const outcomes = yield* WorkspaceCleanup.sweep({ graceMs });
        assert.sameDeepMembers(
          [...outcomes],
          [
            { correlationId: "merged-req", outcome: "removed" },
            { correlationId: "cancelled-req", outcome: "removed" },
          ],
        );
        for (const prepared of [merged, cancelled]) {
          assert.isFalse(NodeFS.existsSync(prepared.workspacePath));
          // The candidate commit stays in Git on its private branch.
          assert.match(
            git(repo.repoPath, ["rev-parse", `refs/heads/${prepared.branchName}`]),
            /^[0-9a-f]{40}$/,
          );
        }
        assert.isTrue(NodeFS.existsSync(repo.worktreeRoot));
        for (const prepared of untouched) assert.isTrue(NodeFS.existsSync(prepared.workspacePath));
        assert.isNull(yield* binding("merged-req"));
        assert.isNull(yield* binding("cancelled-req"));
        // The revert path derives a root from the manifest only when this is null.
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const record = Option.getOrThrow(yield* ledger.getCorrelationById("cancelled-req"));
        assert.strictEqual(record.worktreeRoot, NodeFS.realpathSync(repo.worktreeRoot));
        assert.deepStrictEqual(yield* WorkspaceCleanup.sweep({ graceMs }), []);
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("reaches newer workspaces past a full page of kept ones", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        for (const id of ["dirty-1", "dirty-2", "dirty-3"]) {
          const prepared = yield* session(repo, id, "cancelled");
          NodeFS.writeFileSync(NodePath.join(prepared.workspacePath, "notes.txt"), id);
        }
        yield* TestClock.adjust(1);
        const clean = yield* session(repo, "clean", "cancelled");
        yield* TestClock.adjust(graceMs);
        const outcomes = yield* WorkspaceCleanup.sweep({ graceMs, pageSize: 2 });
        assert.lengthOf(outcomes, 4);
        assert.deepInclude([...outcomes], { correlationId: "clean", outcome: "removed" });
        assert.isFalse(NodeFS.existsSync(clean.workspacePath));
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("keeps going past a row it cannot read and reports that row as kept", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const unreadable = yield* session(repo, "unreadable", "cancelled");
        const clean = yield* session(repo, "clean", "cancelled");
        yield* TestClock.adjust(graceMs);
        assert.sameDeepMembers(
          [...(yield* WorkspaceCleanup.sweep({ graceMs }))],
          [
            {
              correlationId: "unreadable",
              outcome: "kept",
              reason: "ledger_error",
              message: "Workspace kept. Factory could not read this session. The sweep retries it.",
            },
            { correlationId: "clean", outcome: "removed" },
          ],
        );
        assert.isTrue(NodeFS.existsSync(unreadable.workspacePath));
        assert.isFalse(NodeFS.existsSync(clean.workspacePath));
      }),
    ).pipe(
      Effect.provide(
        testLayer((ledger) => ({
          ...ledger,
          findRevertBySourceCorrelation: (id) =>
            id === "unreadable"
              ? Effect.fail(
                  new ExecutionLedgerStore.ExecutionLedgerError({
                    reason: "store",
                    message: "database is locked",
                  }),
                )
              : ledger.findRevertBySourceCorrelation(id),
        })),
      ),
    ),
  );

  it.effect("keeps and explains each workspace it cannot safely remove", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const tracked = yield* session(repo, "tracked", "merged");
        NodeFS.appendFileSync(NodePath.join(tracked.workspacePath, "README.md"), "edited\n");
        const untracked = yield* session(repo, "untracked", "cancelled");
        NodeFS.writeFileSync(NodePath.join(untracked.workspacePath, "notes.txt"), "draft");
        const held = yield* session(repo, lease.requestId, "merged");
        const unverifiable = yield* session(repo, "unverifiable", "merged");
        yield* TestClock.adjust(graceMs);

        const outcomes = yield* WorkspaceCleanup.sweep({ graceMs });
        const dirty =
          "Workspace kept. Review and move or commit changed, untracked or ignored files before retrying cleanup.";
        assert.sameDeepMembers(
          [...outcomes],
          [
            { correlationId: "tracked", outcome: "kept", reason: "dirty_worktree", message: dirty },
            {
              correlationId: "untracked",
              outcome: "kept",
              reason: "dirty_worktree",
              message: dirty,
            },
            {
              correlationId: lease.requestId,
              outcome: "kept",
              reason: "stale_fence",
              message:
                "Workspace kept. Wait for the request’s active work to finish before retrying cleanup.",
            },
            {
              correlationId: "unverifiable",
              outcome: "kept",
              reason: "ledger_error",
              message: "Workspace kept. Retry cleanup when Factory can verify active leases.",
            },
          ],
        );
        for (const [id, prepared] of [
          ["tracked", tracked],
          ["untracked", untracked],
          [lease.requestId, held],
          ["unverifiable", unverifiable],
        ] as const) {
          assert.isTrue(NodeFS.existsSync(prepared.workspacePath));
          assert.strictEqual(yield* binding(id), prepared.workspacePath);
        }
        assert.include(
          NodeFS.readFileSync(NodePath.join(tracked.workspacePath, "README.md"), "utf8"),
          "edited",
        );
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(untracked.workspacePath, "notes.txt"), "utf8"),
          "draft",
        );

        // Kept workspaces are retried: once the owner moves the draft, the next pass removes it.
        NodeFS.rmSync(NodePath.join(untracked.workspacePath, "notes.txt"));
        assert.deepInclude([...(yield* WorkspaceCleanup.sweep({ graceMs }))], {
          correlationId: "untracked",
          outcome: "removed",
        });
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("keeps commits made after a merge and never removes a detached checkout", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const later = yield* session(repo, "later", "merged");
        NodeFS.appendFileSync(NodePath.join(later.workspacePath, "README.md"), "after merge\n");
        git(later.workspacePath, ["commit", "-am", "unpushed"]);
        const unpushed = git(later.workspacePath, ["rev-parse", "HEAD"]);
        const detached = yield* session(repo, "detached", "merged");
        git(detached.workspacePath, ["checkout", "-q", "--detach"]);
        NodeFS.appendFileSync(NodePath.join(detached.workspacePath, "README.md"), "loose\n");
        git(detached.workspacePath, ["commit", "-am", "loose"]);
        yield* TestClock.adjust(graceMs);

        const outcomes = yield* WorkspaceCleanup.sweep({ graceMs });
        // Removing a worktree keeps its branch, so the unpushed commit stays reachable.
        assert.deepInclude([...outcomes], { correlationId: "later", outcome: "removed" });
        assert.strictEqual(
          git(repo.repoPath, ["rev-parse", `refs/heads/${later.branchName}`]),
          unpushed,
        );
        // A commit reachable only from a detached HEAD would be lost, so that checkout stays.
        assert.deepInclude(
          [...outcomes].map(({ correlationId, outcome }) => ({ correlationId, outcome })),
          { correlationId: "detached", outcome: "kept" },
        );
        assert.isTrue(NodeFS.existsSync(detached.workspacePath));
        assert.strictEqual(yield* binding("detached"), detached.workspacePath);
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("never removes the worktree root, even when a session is bound to it", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const sibling = yield* session(repo, "sibling", "running");
        yield* session(repo, "rooted", "cancelled");
        yield* ledger.updateCorrelation("rooted", { workspacePath: repo.worktreeRoot });
        yield* TestClock.adjust(graceMs);
        const [outcome] = yield* WorkspaceCleanup.sweep({ graceMs });
        assert.strictEqual(outcome?.outcome, "kept");
        assert.isTrue(NodeFS.existsSync(repo.worktreeRoot));
        assert.isTrue(NodeFS.existsSync(sibling.workspacePath));
        assert.strictEqual(yield* binding("rooted"), repo.worktreeRoot);
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("treats an unmounted volume behind a symlinked worktree root as unavailable", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        const volume = NodePath.join(repo.tempDir, "volume");
        const linked = NodePath.join(repo.tempDir, "linked-root");
        NodeFS.mkdirSync(volume);
        NodeFS.symlinkSync(volume, linked, "dir");
        yield* ledger.createCorrelation({
          correlationId: "external",
          projectId: "proj",
          requestId: "external",
        });
        const prepared = yield* coordinator.prepareSession({
          repoPath: repo.repoPath,
          worktreeRoot: linked,
          correlationId: "external",
          baseRef: "main",
        });
        yield* ledger.updateCorrelation("external", { status: "cancelled" });
        NodeFS.renameSync(volume, `${volume}.unmounted`);
        yield* TestClock.adjust(graceMs);
        assert.deepStrictEqual(yield* WorkspaceCleanup.sweep({ graceMs }), [
          { correlationId: "external", outcome: "skipped", why: "root_missing" },
        ]);
        assert.strictEqual(yield* binding("external"), prepared.workspacePath);
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("skips a row whose status changed between the read and the cleanup", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const prepared = yield* session(repo, "reopened", "merged");
        yield* TestClock.adjust(graceMs);
        assert.deepStrictEqual(yield* WorkspaceCleanup.sweep({ graceMs }), [
          { correlationId: "reopened", outcome: "skipped", why: "changed" },
        ]);
        assert.isTrue(NodeFS.existsSync(prepared.workspacePath));
        assert.strictEqual(yield* binding("reopened"), prepared.workspacePath);
      }),
    ).pipe(
      Effect.provide(
        testLayer((ledger) => ({
          ...ledger,
          getCorrelationById: (id) =>
            ledger
              .updateCorrelation(id, { status: "running" })
              .pipe(Effect.andThen(ledger.getCorrelationById(id))),
        })),
      ),
    ),
  );

  it.effect("skips a workspace an open revert or a pending delivery still needs", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const reverting = yield* session(repo, "reverting", "merged");
        yield* ledger.recordRevertOperation({
          sourceCorrelationId: "reverting",
          sourceMergeSha: "f".repeat(40),
          sourceMergeMethod: "squash",
          revertBranch: "factory/revert-reverting",
          status: "checking",
          actorId: "alice",
          reason: "regression",
        });
        const confirming = yield* session(repo, "confirming", "cancelled", {
          pendingDelivery: "merge",
          pendingMergeMethod: "squash",
        });
        const unconfirmed = yield* session(repo, "unconfirmed", "merged", {
          mergeCommitSha: null,
        });
        yield* TestClock.adjust(graceMs);

        assert.sameDeepMembers(
          [...(yield* WorkspaceCleanup.sweep({ graceMs }))],
          [
            { correlationId: "reverting", outcome: "skipped", why: "revert_open" },
            { correlationId: "confirming", outcome: "skipped", why: "pending_delivery" },
            { correlationId: "unconfirmed", outcome: "skipped", why: "unconfirmed_merge" },
          ],
        );
        assert.isTrue(NodeFS.existsSync(reverting.workspacePath));
        assert.isTrue(NodeFS.existsSync(confirming.workspacePath));
        assert.isTrue(NodeFS.existsSync(unconfirmed.workspacePath));
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("never touches a restart leftover or any directory the ledger does not bind", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
        const input = {
          repoPath: repo.repoPath,
          worktreeRoot: repo.worktreeRoot,
          correlationId: "restarted",
          baseRef: "main",
        };
        yield* ledger.createCorrelation({
          correlationId: "restarted",
          projectId: "proj",
          requestId: "restarted",
        });
        const failed = yield* coordinator.prepareSession(input);
        const leftover = NodePath.join(failed.workspacePath, "half-built.txt");
        NodeFS.writeFileSync(leftover, "from the failed run");
        yield* ledger.updateCorrelation(
          "restarted",
          WorktreeSessionCoordinator.restartWorkspaceBinding("restarted", "outer-2"),
        );
        const rebound = Option.getOrThrow(yield* ledger.getCorrelationById("restarted"));
        const restarted = yield* coordinator.prepareSession({
          ...input,
          ...(rebound.prBranch ? { branchName: rebound.prBranch } : {}),
        });
        yield* ledger.updateCorrelation("restarted", {
          status: "merged",
          mergeCommitSha: "f".repeat(40),
        });
        const unbound = NodePath.join(repo.worktreeRoot, "someone-elses");
        NodeFS.mkdirSync(unbound);
        NodeFS.writeFileSync(NodePath.join(unbound, "keep.txt"), "keep");
        const pending = NodePath.join(repo.repoPath, ".git", "factory-pending");
        NodeFS.mkdirSync(pending, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(pending, "restarted"), "pending");
        yield* TestClock.adjust(graceMs);

        assert.deepStrictEqual(yield* WorkspaceCleanup.sweep({ graceMs }), [
          { correlationId: "restarted", outcome: "removed" },
        ]);
        assert.isFalse(NodeFS.existsSync(restarted.workspacePath));
        assert.strictEqual(NodeFS.readFileSync(leftover, "utf8"), "from the failed run");
        assert.strictEqual(NodeFS.readFileSync(NodePath.join(unbound, "keep.txt"), "utf8"), "keep");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(pending, "restarted"), "utf8"),
          "pending",
        );
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("clears the binding of a workspace that is already gone, never of an absent root", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const gone = yield* session(repo, "gone", "merged");
        NodeFS.rmSync(gone.workspacePath, { recursive: true, force: true });
        yield* TestClock.adjust(graceMs);
        assert.deepStrictEqual(yield* WorkspaceCleanup.sweep({ graceMs }), [
          { correlationId: "gone", outcome: "unbound" },
        ]);
        assert.isNull(yield* binding("gone"));

        const unmounted = yield* session(repo, "unmounted", "merged");
        NodeFS.renameSync(repo.worktreeRoot, `${repo.worktreeRoot}.offline`);
        yield* TestClock.adjust(graceMs);
        assert.deepStrictEqual(yield* WorkspaceCleanup.sweep({ graceMs }), [
          { correlationId: "unmounted", outcome: "skipped", why: "root_missing" },
        ]);
        assert.strictEqual(yield* binding("unmounted"), unmounted.workspacePath);
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("does not clear a binding that moved after the sweep read it", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const moved = yield* session(repo, "moved", "cancelled");
        NodeFS.rmSync(moved.workspacePath, { recursive: true, force: true });
        yield* TestClock.adjust(graceMs);
        assert.deepStrictEqual(yield* WorkspaceCleanup.sweep({ graceMs }), [
          { correlationId: "moved", outcome: "skipped", why: "changed" },
        ]);
        assert.strictEqual(yield* binding("moved"), `${moved.workspacePath}-rebound`);
      }),
    ).pipe(
      Effect.provide(
        testLayer((ledger) => ({
          ...ledger,
          // Runs after the sweep's re-read and before its compare-and-set.
          findRevertBySourceCorrelation: (id) =>
            ledger.getCorrelationById(id).pipe(
              Effect.flatMap((row) =>
                ledger.updateCorrelation(id, {
                  workspacePath: `${Option.getOrThrow(row).workspacePath}-rebound`,
                }),
              ),
              Effect.andThen(ledger.findRevertBySourceCorrelation(id)),
            ),
        })),
      ),
    ),
  );

  it.effect("does nothing at all unless the server setting turns it on", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        const prepared = yield* session(repo, "merged-req", "merged");
        yield* TestClock.adjust(Duration.days(30));
        const off = (env: Record<string, string>) =>
          WorkspaceCleanup.settings.pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
          );
        assert.isTrue(Option.isNone(yield* off({})));
        assert.isTrue(Option.isNone(yield* off({ T3CODE_FACTORY_WORKSPACE_CLEANUP: "0" })));
        assert.isTrue(
          Option.isNone(
            yield* off({
              T3CODE_FACTORY_WORKSPACE_CLEANUP: "1",
              T3CODE_FACTORY_WORKSPACE_CLEANUP_GRACE_HOURS: "soon",
            }),
          ),
        );
        assert.deepStrictEqual(
          yield* off({ T3CODE_FACTORY_WORKSPACE_CLEANUP: "1" }),
          Option.some({ graceMs }),
        );
        assert.deepStrictEqual(
          yield* off({
            T3CODE_FACTORY_WORKSPACE_CLEANUP: "1",
            T3CODE_FACTORY_WORKSPACE_CLEANUP_GRACE_HOURS: "2",
          }),
          Option.some({ graceMs: Duration.toMillis(Duration.hours(2)) }),
        );

        for (const env of [{}, { T3CODE_FACTORY: "1" }, { T3CODE_FACTORY_WORKSPACE_CLEANUP: "1" }])
          yield* WorkspaceCleanup.run.pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
          );
        assert.isTrue(NodeFS.existsSync(prepared.workspacePath));
        assert.strictEqual(yield* binding("merged-req"), prepared.workspacePath);
      }),
    ).pipe(Effect.provide(testLayer())),
  );
});
