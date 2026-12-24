// oxlint-disable effecttsgo/node-builtin-import -- Local Git fixtures outside the checkout.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const projectFolder = Effect.fn("test.projectFolder")(function* (projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync("/tmp/m1-repo-"));
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  const repoPath = NodePath.join(dir, "app");
  NodeFS.mkdirSync(repoPath);
  yield* sql`CREATE TABLE projection_projects(project_id TEXT PRIMARY KEY, workspace_root TEXT, deleted_at TEXT)`;
  yield* sql`INSERT INTO projection_projects VALUES(${projectId},${repoPath},NULL)`;
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@fixture.invalid",
        ...args,
      ],
      {
        cwd: repoPath,
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      },
    );
  const init = () => {
    git("init", "-b", "trunk");
    git("commit", "--allow-empty", "-m", "Fixture");
    git("remote", "add", "origin", "git@fixture.invalid:team/app.git");
  };
  const config = {
    repoPath,
    repo: "team/app",
    baseBranch: "trunk",
    worktreeRoot: NodePath.join(dir, "worktrees"),
  };
  return { config, git, init };
});
