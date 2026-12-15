// oxlint-disable effecttsgo/node-builtin-import -- Isolated real Git fixtures without provider/network access.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import { it, expect } from "@effect/vitest";
import { applyBuilderPatch } from "./ApplyBuilderPatch.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const fixture = async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "patch-fixture-"));
  const repo = NodePath.join(root, "repo");
  const cwd = NodePath.join(root, "leased");
  const command =
    (dir: string) =>
    (...args: string[]) =>
      exec("git", args, {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.invalid",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.invalid",
        },
      }).then(({ stdout }) => stdout);
  await command(root)("init", "-q", repo);
  const git = command(repo);
  const checkout = command(cwd);
  await NodeFSP.writeFile(NodePath.join(repo, "old"), "old\n");
  await NodeFSP.writeFile(NodePath.join(repo, "gone"), "gone\n");
  await NodeFSP.writeFile(NodePath.join(repo, ".gitignore"), "ignored\n");
  await git("add", "-A");
  await git("commit", "-qm", "base");
  const revision = (await git("rev-parse", "HEAD")).trim();
  await git("worktree", "add", "-q", "-b", "factory/test", cwd);
  const patch = async () => {
    await git("add", "-A");
    return git("diff", "--cached", "--no-renames", "--binary", "--full-index", revision);
  };
  const dispose = async () => {
    await git("worktree", "remove", "--force", cwd);
    await git("worktree", "prune");
    await NodeFSP.rm(root, { force: true, recursive: true });
  };
  return { root, cwd, repo, git, checkout, revision, patch, dispose };
};
const setup = Effect.acquireRelease(Effect.promise(fixture), (f) => Effect.promise(f.dispose));
const read = (path: string) => Effect.promise(() => NodeFSP.readFile(path, "utf8"));

it.live("applies new, changed and deleted files without staging them and replays exactly", () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const patch = yield* Effect.promise(async () => {
      await NodeFSP.writeFile(NodePath.join(f.repo, "old"), "changed\n");
      await NodeFSP.unlink(NodePath.join(f.repo, "gone"));
      await NodeFSP.mkdir(NodePath.join(f.repo, "src"));
      await NodeFSP.writeFile(NodePath.join(f.repo, "src/new file"), "new\n");
      return f.patch();
    });
    const run = applyBuilderPatch(f.cwd, f.revision, patch);
    yield* run;
    yield* run;
    expect(yield* Effect.promise(() => f.checkout("diff", "--cached"))).toBe("");
    expect(yield* read(NodePath.join(f.cwd, "src/new file"))).toBe("new\n");
    const old = NodePath.join(f.cwd, "old");
    yield* Effect.promise(() => NodeFSP.writeFile(old, "local\n"));
    yield* Effect.flip(run);
    expect(yield* read(old)).toBe("local\n");
  }).pipe(Effect.scoped),
);

it.live(
  "updates only a linked factory branch, without hooks, and recognizes only its own dispatch",
  () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const patch = yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(f.repo, "old"), "result\n");
        const diff = await f.patch();
        await NodeFSP.writeFile(
          NodePath.join(f.repo, ".git/hooks/reference-transaction"),
          "#!/bin/sh\nexit 1\n",
          { mode: 0o700 },
        );
        return diff;
      });
      const run = applyBuilderPatch(f.cwd, f.revision, patch, "dispatch-1");
      const head = Effect.promise(() => f.checkout("rev-parse", "HEAD"));
      yield* run;
      const result = yield* head;
      expect(result.trim()).not.toBe(f.revision);
      expect(yield* Effect.promise(() => f.checkout("status", "--porcelain"))).toBe("");
      yield* run;
      expect(yield* head).toBe(result);
      yield* Effect.flip(applyBuilderPatch(f.cwd, f.revision, patch, "dispatch-2"));
      yield* Effect.flip(applyBuilderPatch(f.repo, f.revision, patch, "dispatch-1"));
    }).pipe(Effect.scoped),
);

it.live("refuses protected paths, ignored files, noncanonical patches and symlink parents", () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const reject = (patch: string) => Effect.flip(applyBuilderPatch(f.cwd, f.revision, patch));
    for (const file of [".env.local", "ignored"]) {
      const patch = yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(f.repo, file), "worker\n");
        await f.git("add", "--force", file);
        return f.patch();
      });
      yield* reject(patch);
      expect(yield* Effect.promise(() => NodeFSP.readdir(f.cwd))).not.toContain(file);
      yield* Effect.promise(() => f.git("rm", "--force", file));
    }
    const patch = yield* Effect.promise(async () => {
      await NodeFSP.mkdir(NodePath.join(f.repo, "nested"));
      await NodeFSP.writeFile(NodePath.join(f.repo, "nested/path"), "new\n");
      return f.patch();
    });
    yield* reject(patch.replaceAll("nested/path", "../path"));
    yield* reject("junk\n" + patch);
    yield* Effect.promise(() => NodeFSP.symlink(f.root, NodePath.join(f.cwd, "nested")));
    yield* reject(patch);
    expect(yield* Effect.promise(() => NodeFSP.readdir(f.root))).not.toContain("path");
  }).pipe(Effect.scoped),
);

it.live("leaves staged changes, untracked files and other writers' index locks intact", () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const lock = NodePath.join(
      (yield* Effect.promise(() => f.checkout("rev-parse", "--absolute-git-dir"))).trim(),
      "index.lock",
    );
    const path = NodePath.join(f.cwd, "new");
    const patch = yield* Effect.promise(async () => {
      await NodeFSP.writeFile(NodePath.join(f.repo, "new"), "worker\n");
      await NodeFSP.writeFile(lock, "owner");
      return f.patch();
    });
    const refuse = Effect.flip(applyBuilderPatch(f.cwd, f.revision, patch, "dispatch"));
    yield* refuse;
    expect(yield* read(lock)).toBe("owner");
    yield* Effect.promise(async () => {
      await NodeFSP.unlink(lock);
      await NodeFSP.writeFile(path, "local\n");
    });
    yield* refuse;
    expect(yield* read(path)).toBe("local\n");
    yield* Effect.promise(() => NodeFSP.writeFile(path, "worker\n"));
    yield* refuse;
    expect(yield* read(path)).toBe("worker\n");
    yield* Effect.promise(() => NodeFSP.writeFile(path, "local\n"));
    yield* Effect.promise(() => f.checkout("add", "new"));
    yield* refuse;
    expect(yield* Effect.promise(() => f.checkout("show", ":new"))).toBe("local\n");
  }).pipe(Effect.scoped),
);
