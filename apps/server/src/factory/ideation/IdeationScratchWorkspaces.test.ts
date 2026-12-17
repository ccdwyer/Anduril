// oxlint-disable effecttsgo/node-builtin-import -- Test creates real temporary git repositories and worktrees.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { LeasePort, LeasePortError } from "../fleet/leases/LeasePort.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import {
  WorktreeSessionCoordinator,
  layer as CoordinatorLayer,
} from "../execution/WorktreeSessionCoordinator.ts";
import { IdeationEngine, layer as IdeationEngineLayer } from "./IdeationEngine.ts";
import { runFactoryIdeationMigrations } from "./IdeationMigrations.ts";
import * as IdeationScratchWorkspaces from "./IdeationScratchWorkspaces.ts";
import * as YoloYeetModeService from "./YoloYeetModeService.ts";

const git = (cwd: string, args: ReadonlyArray<string>) =>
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

const tempProject = Effect.acquireRelease(
  Effect.sync(() => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ideation-scratch-"));
    const repoPath = NodePath.join(tempDir, "repo");
    const worktreeRoot = NodePath.join(tempDir, "worktrees");
    NodeFS.mkdirSync(repoPath, { recursive: true });
    NodeFS.mkdirSync(worktreeRoot, { recursive: true });
    git(repoPath, ["init", "-b", "main"]);
    NodeFS.writeFileSync(NodePath.join(repoPath, "README.md"), "# Demo\n");
    git(repoPath, ["add", "."]);
    git(repoPath, ["commit", "-m", "initial"]);
    return { tempDir, repoPath, worktreeRoot, baseSha: git(repoPath, ["rev-parse", "HEAD"]) };
  }),
  ({ tempDir }) => Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
);

const unused = () => Effect.fail(new LeasePortError({ reason: "store", message: "unused" }));
const noLeases = Layer.succeed(
  LeasePort,
  LeasePort.of({
    acquire: unused,
    renew: unused,
    release: unused,
    revokeForWorker: () => Effect.succeed([]),
    verifyActiveFence: () =>
      Effect.succeed({ valid: false, reason: "stale_fence", message: "unused" }),
    getActiveLease: () => Effect.succeedNone,
    listLeases: () => Effect.succeed([]),
  }),
);

// A file database so a second build of the layers sees what the first one left.
const serverStack = (filename: string) => {
  const sqlite = NodeSqliteClient.layer({ filename });
  const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));
  const modes = YoloYeetModeService.layer.pipe(Layer.provide(sqlite));
  const coordinator = CoordinatorLayer.pipe(Layer.provide(Layer.mergeAll(ledger, noLeases, modes)));
  return Layer.mergeAll(sqlite, coordinator, IdeationEngineLayer.pipe(Layer.provide(sqlite)));
};

const configFor = (project: { repoPath: string; worktreeRoot: string }) =>
  ConfigProvider.fromUnknown({
    T3CODE_FACTORY: "true",
    T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({
      "proj-a": { repoPath: project.repoPath, worktreeRoot: project.worktreeRoot },
    }),
  });

const startSession = (sessionId: string) =>
  Effect.gen(function* () {
    const engine = yield* IdeationEngine;
    return yield* engine.startSession({
      sessionId,
      projectId: "proj-a",
      requestId: `req:${sessionId}`,
      ownerActorId: "pm-alice",
    });
  });

const prepare = (
  project: { repoPath: string; worktreeRoot: string; baseSha: string },
  sessionId: string,
) =>
  Effect.gen(function* () {
    const coordinator = yield* WorktreeSessionCoordinator;
    return yield* coordinator.prepareScratchWorkspace({
      repoPath: project.repoPath,
      worktreeRoot: project.worktreeRoot,
      baseSha: project.baseSha,
      sessionId,
      verifyLease: Effect.void,
    });
  });

const withProject = <A, E, R>(
  body: (project: Effect.Success<typeof tempProject>) => Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(tempProject, (project) =>
    body(project).pipe(Effect.provideService(ConfigProvider.ConfigProvider, configFor(project))),
  );

describe("IdeationScratchWorkspaces", () => {
  it.effect(
    "removes a checkout left from before a restart at boot and keeps one Factory did not make",
    () =>
      withProject((project) =>
        Effect.gen(function* () {
          const db = NodePath.join(project.tempDir, "state.sqlite");
          const stray = NodePath.join(project.worktreeRoot, "ideation", "stray");

          const leftover = yield* Effect.gen(function* () {
            yield* runFactoryIdeationMigrations();
            yield* runFactoryExecutionMigrations();
            yield* startSession("sess:old");
            return yield* prepare(project, "sess:old");
          }).pipe(Effect.provide(serverStack(db), { local: true }));
          git(project.repoPath, ["worktree", "add", "--detach", stray, project.baseSha]);
          assert.isTrue(NodeFS.existsSync(leftover.workspacePath));

          const listed = yield* Effect.gen(function* () {
            const coordinator = yield* WorktreeSessionCoordinator;
            return yield* coordinator.listScratchWorkspaces(project);
          }).pipe(
            Effect.provide(
              IdeationScratchWorkspaces.layerWithSweeps.pipe(Layer.provideMerge(serverStack(db))),
              { local: true },
            ),
          );

          assert.isFalse(NodeFS.existsSync(leftover.workspacePath));
          assert.notInclude(git(project.repoPath, ["worktree", "list"]), "sess");
          assert.deepStrictEqual(
            listed.map(({ sessionId }) => sessionId),
            [null],
          );
          assert.isTrue(NodeFS.existsSync(NodePath.join(stray, "README.md")));
        }),
      ),
  );

  it.effect("sweeps ended or vanished sessions on the timer, never a checkout in use", () =>
    withProject((project) =>
      Effect.gen(function* () {
        yield* runFactoryIdeationMigrations();
        yield* runFactoryExecutionMigrations();
        yield* startSession("sess:live");
        yield* startSession("sess:done");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE factory_ideation_sessions SET stage = 'ready_for_build'
          WHERE session_id = 'sess:done'`;
        const live = yield* prepare(project, "sess:live");
        const done = yield* prepare(project, "sess:done");
        const gone = yield* prepare(project, "sess:gone");
        const scratch = yield* IdeationScratchWorkspaces.IdeationScratchWorkspaces;

        const whileRunning = yield* scratch.whileBusy("sess:done", scratch.sweep("ended"));
        assert.deepStrictEqual(whileRunning.removed, [gone.workspacePath]);
        assert.deepStrictEqual(whileRunning.kept, [
          {
            workspacePath: done.workspacePath,
            reason: "Workspace kept. An ideation turn is still running in it.",
          },
        ]);
        assert.isTrue(NodeFS.existsSync(done.workspacePath));

        assert.deepStrictEqual((yield* scratch.sweep("ended")).removed, [done.workspacePath]);
        assert.isTrue(NodeFS.existsSync(live.workspacePath));
        assert.deepStrictEqual((yield* scratch.sweep("all_idle")).removed, [live.workspacePath]);
      }).pipe(
        Effect.provide(
          IdeationScratchWorkspaces.layer.pipe(
            Layer.provideMerge(serverStack(NodePath.join(project.tempDir, "state.sqlite"))),
          ),
        ),
      ),
    ),
  );
});
