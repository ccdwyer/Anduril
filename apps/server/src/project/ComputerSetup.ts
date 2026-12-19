import type { ComputerSetupResponse, Project, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Path from "effect/Path";
import * as FileSystem from "effect/FileSystem";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Use copy-on-write where supported, preserving relative links without sharing writable files.
import * as NodeFSP from "node:fs/promises";
import { sha256Hex } from "../factory/authoring/registry/CanonicalSerializer.ts";
import { ProcessRunner } from "../processRunner.ts";
import { checkGit, computerExecutable } from "./ComputerTools.ts";
import {
  inspectDependencies,
  installDependencies,
  type DependencyStatus,
} from "./ProjectDependencies.ts";
import { inspectPythonDependencies, installPythonDependencies } from "./PythonDependencies.ts";

type Target = Pick<Project, "id" | "workspaceRoot">;
type ProjectStatus = NonNullable<ComputerSetupResponse["project"]>;

const repositoryStatus = Effect.fn("ComputerSetup.repositoryStatus")(function* (
  root: string,
  git: string | null,
): Effect.fn.Return<ProjectStatus["repository"], never, ProcessRunner> {
  if (!git) return "no-git";
  const command = yield* computerExecutable("git");
  if (!command) return "no-git";
  const runner = yield* ProcessRunner;
  const probe = (args: string[]) =>
    runner
      .run({
        command,
        args: ["-C", root, "rev-parse", ...args],
        timeout: "5 seconds",
        maxOutputBytes: 4096,
        env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      })
      .pipe(
        Effect.map((r) => (r.code === 0 && !r.timedOut ? r.stdout.trim() : null)),
        Effect.orElseSucceed(() => null),
      );
  if ((yield* probe(["--is-inside-work-tree"])) !== "true") return "not-repository";
  return (yield* probe(["--verify", "HEAD^{commit}"])) ? "ready" : "no-commit";
});

const approval = Effect.fn("ComputerSetup.approval")(function* ({ id, workspaceRoot }: Target) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ fingerprint: string }>`SELECT fingerprint FROM factory_computer_setup
    WHERE project_id=${id} AND workspace_root=${workspaceRoot}`;
  return row?.fingerprint;
});

const dependencyKey = (items: readonly DependencyStatus[]) =>
  sha256Hex(JSON.stringify(items.map(({ manager, fingerprint }) => [manager, fingerprint])));

const packages = Effect.fn("ComputerSetup.packages")(function* (root: string) {
  const [js, py] = yield* Effect.all([inspectDependencies(root), inspectPythonDependencies(root)], {
    concurrency: 2,
  });
  const items: DependencyStatus[] = [];
  if (js.kind !== "none" && !(js.manager === "Python" && py.kind !== "none")) items.push(js);
  if (py.kind !== "none" && !(py.kind === "ready" && !py.fingerprint)) items.push(py);
  const fingerprint = dependencyKey(items);
  return { items, fingerprint };
});

export const inspectProjectSetup = Effect.fn("ComputerSetup.inspectProjectSetup")(function* (
  project: Target,
  git: string | null,
) {
  const { items, fingerprint } = yield* packages(project.workspaceRoot);
  const saved = yield* approval(project);
  return {
    projectId: project.id,
    repository: yield* repositoryStatus(project.workspaceRoot, git),
    dependencies: items.flatMap(({ kind, manager }) =>
      kind === "none" ? [] : [{ kind, manager }],
    ),
    fingerprint,
    approved: items.length > 0 && saved === fingerprint,
    copyEnabled: saved !== undefined,
  } satisfies ProjectStatus;
});

export const checkProjectReady = Effect.fn("ComputerSetup.checkProjectReady")(
  function* (project: Target) {
    const status = yield* inspectProjectSetup(project, yield* checkGit());
    return (
      status.repository === "ready" &&
      (status.dependencies.length === 0 ||
        (status.approved && status.dependencies.every(({ kind }) => kind === "ready")))
    );
  },
  Effect.orElseSucceed(() => false),
);

export const disablePreparation = Effect.fn("ComputerSetup.disablePreparation")(function* (
  project: Target,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM factory_computer_setup WHERE project_id=${project.id} AND workspace_root=${project.workspaceRoot}`;
});

export const prepareProject = Effect.fn("ComputerSetup.prepareProject")(function* (
  project: Target,
  expected: string,
) {
  const { workspaceRoot: root, id } = project;
  const { items, fingerprint } = yield* packages(root);
  if (expected !== fingerprint) return "changed" as const;
  if (
    !items.length ||
    items.some((i) => !i.fingerprint || (i.kind !== "missing" && i.kind !== "ready"))
  )
    return "failed" as const;
  for (const { manager, kind, fingerprint: key } of items) {
    if (kind === "ready" || !key) continue;
    const install = manager === "Python" ? installPythonDependencies : installDependencies;
    if ((yield* install(root, key)).kind !== "ready") return "failed" as const;
  }
  const after = yield* packages(root);
  if (after.fingerprint !== expected) return "changed" as const;
  if (after.items.some((i) => i.kind !== "ready")) return "failed" as const;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO factory_computer_setup(project_id,workspace_root,fingerprint)
    VALUES(${id},${root},${expected})
    ON CONFLICT(project_id) DO UPDATE SET workspace_root=excluded.workspace_root,fingerprint=excluded.fingerprint`;
  return undefined;
});

const copyPackages = Effect.fn("ComputerSetup.copyPackages")(function* (
  source: string,
  target: string,
  relative: string,
  copiedLinks: { link: string; destination: string }[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const from = path.resolve(source, relative);
  const to = path.resolve(target, relative);
  const parent = path.dirname(to);
  if (
    !from.startsWith(source + path.sep) ||
    !to.startsWith(target + path.sep) ||
    (yield* fs.realPath(from)) !== from ||
    (yield* fs.realPath(parent)) !== parent ||
    (yield* fs.lstat(from)).type !== "Directory"
  )
    return false;
  // Never merge into a tracked directory or follow a link left by the checkout.
  yield* fs.makeDirectory(to);
  yield* Effect.tryPromise({
    try: async () => {
      for (const entry of await NodeFSP.readdir(from))
        await NodeFSP.cp(path.join(from, entry), path.join(to, entry), {
          recursive: true,
          force: false,
          errorOnExist: true,
          mode: NodeFSP.constants.COPYFILE_FICLONE,
          filter: async (src) => {
            const stat = await NodeFSP.lstat(src);
            if (stat.isSymbolicLink()) {
              const link = await NodeFSP.readlink(src);
              const actual = await NodeFSP.realpath(src);
              if (
                path.isAbsolute(link) ||
                !actual.startsWith(source + path.sep) ||
                !path.resolve(path.dirname(src), link).startsWith(source + path.sep)
              )
                throw new Error("Dependency link outside the project");
              copiedLinks.push({
                link: path.relative(source, src),
                destination: path.relative(source, actual),
              });
              return false;
            } else if (!stat.isFile() && !stat.isDirectory())
              throw new Error("Invalid dependency file");
            return true;
          },
        });
    },
    catch: () => "copy-failed" as const,
  });
  return true;
});

export const prepareWorktreeDependencies = Effect.fn("ComputerSetup.prepareWorktreeDependencies")(
  function* (id: ProjectId, workspaceRoot: string, worktreeRoot: string) {
    const approved = yield* approval({ id, workspaceRoot });
    if (!approved) return true;
    const fs = yield* FileSystem.FileSystem;
    const source = yield* fs.realPath(workspaceRoot);
    const target = yield* fs.realPath(worktreeRoot);
    const original = yield* packages(source);
    if (!original.items.length) return !(yield* packages(target)).items.length;
    if (
      original.fingerprint !== approved ||
      original.items.some((i) => i.kind !== "ready") ||
      (yield* packages(target)).fingerprint !== approved
    )
      return false;
    // Linked and supervised agents may not run project setup commands. Give each an
    // independent copy of the files explicitly prepared on this computer instead.
    const copiedLinks: { link: string; destination: string }[] = [];
    for (const item of original.items) {
      const folders =
        item.manager === "Python"
          ? [".venv"]
          : (item.directories ?? [""]).map((dir) => (dir ? dir + "/node_modules" : "node_modules"));
      for (const folder of folders)
        if (!(yield* copyPackages(source, target, folder, copiedLinks))) return false;
    }
    const path = yield* Path.Path;
    // Recreate links only after their destinations exist in this checkout.
    for (const { link, destination } of copiedLinks) {
      const dest = path.join(target, destination);
      const name = path.join(target, link);
      if ((yield* fs.realPath(dest)) !== dest || !dest.startsWith(target + path.sep)) return false;
      yield* fs.symlink(path.relative(path.dirname(name), dest), name);
    }
    return (yield* approval({ id, workspaceRoot })) === approved;
  },
  Effect.orElseSucceed(() => false),
);
