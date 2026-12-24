// oxlint-disable effecttsgo/node-builtin-import -- Exercise real Git worktrees in disposable folders.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it, expect, afterEach } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import { makeFakeReadOnlyRecoveryGuardPort } from "../ops/fakes/FakeOpsPorts.ts";
import { resolveProjectBase } from "./WorktreeSessionCoordinator.ts";
import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { undoLocal, recoverLocalDeliveries } from "./LocalDelivery.ts";
import {
  conflictingLocalTip,
  createLocalUndo,
  localUndoPaths,
  applyLocalCheckout,
  localCheckoutFolder,
  prepareLocalCheckout,
} from "./LocalCheckout.ts";

const folders: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});
function fixture() {
  const folder = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "local-test-")),
  );
  folders.push(folder);
  const repoPath = NodePath.join(folder, "project");
  NodeFS.mkdirSync(repoPath);
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        cwd: repoPath,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: NodeOS.devNull,
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    ).trim();
  const file = (name: string) => NodePath.join(repoPath, name);
  const write = (name: string, value = "mine") => NodeFS.writeFileSync(file(name), value);
  git("init", "-q", "-b", "main");
  write("app", "old");
  write("other");
  write(".gitignore", "ignored\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const baseSha = git("rev-parse", "HEAD");
  git("switch", "-qc", "candidate");
  write("app", "new");
  write("added");
  write("ignored", "new");
  git("add", "-f", ".");
  git("commit", "-qm", "build");
  const headSha = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  return { git, file, write, folder, target: { repoPath, baseBranch: "main", baseSha, headSha } };
}
it("adds exactly the approved build and keeps unrelated edits", async () => {
  const { git, file, write, target } = fixture();
  write("other", "keep");
  write("untracked");
  write(".git/hooks/post-merge", "#!/bin/sh\ntouch hook-ran");
  NodeFS.chmodSync(file(".git/hooks/post-merge"), 0o755);
  await applyLocalCheckout(target);
  expect(git("rev-parse", "main")).toBe(target.headSha);
  expect(await conflictingLocalTip(target)).toBeUndefined();
  git("commit", "--allow-empty", "-qm", "later");
  expect(await conflictingLocalTip(target)).toBeUndefined();
  expect(NodeFS.readFileSync(file("app"), "utf8")).toBe("new");
  expect(NodeFS.readFileSync(file("other"), "utf8")).toBe("keep");
  expect(NodeFS.existsSync(file("hook-ran"))).toBe(false);
});
it.each(["other", "none"])("finds the checkout when it is %s", async (kind) => {
  const { git, target, folder } = fixture();
  git("switch", "-q", "--detach");
  const other = NodePath.join(folder, "second");
  if (kind === "other") git("worktree", "add", "-q", other, "main");
  expect(await localCheckoutFolder(target.repoPath, target.baseBranch)).toBe(
    kind === "other" ? "second" : null,
  );
  await applyLocalCheckout(target);
  expect(git("rev-parse", "main")).toBe(target.headSha);
  expect(git("rev-parse", "HEAD")).toBe(target.baseSha);
  if (kind === "other")
    expect(NodeFS.readFileSync(NodePath.join(other, "app"), "utf8")).toBe("new");
});
it.each([
  "app",
  "added",
  "ADDED",
  "ignored",
  ".git/MERGE_HEAD",
  ".git/rebase-apply",
  ".git/CHERRY_PICK_HEAD",
  "staged",
  "hidden",
  "skip",
  "filter",
  "sparse",
  "moved",
  "submodule",
  "case",
  "symlink",
])("refuses %s without overwriting", async (kind) => {
  const { git, target, write, file, folder } = fixture();
  if (kind === "staged") {
    write("app");
    git("add", "app");
  } else if (kind === "hidden" || kind === "skip")
    git("update-index", kind === "hidden" ? "--assume-unchanged" : "--skip-worktree", "app");
  else if (kind === "filter") git("config", "filter.custom.smudge", "touch ran");
  else if (kind === "sparse") git("config", "core.sparseCheckout", "true");
  else if (kind === "moved") git("commit", "--allow-empty", "-qm", "other");
  else if (["submodule", "case", "symlink"].includes(kind)) {
    git("switch", "-q", "candidate");
    if (kind === "submodule")
      git("update-index", "--add", "--cacheinfo", "160000," + target.baseSha + ",module");
    if (kind === "case") git("mv", "app", "App");
    if (kind === "symlink") {
      NodeFS.mkdirSync(file("dir"));
      write("dir/item");
      git("add", "dir");
    }
    git("commit", "-qm", "change");
    target.headSha = git("rev-parse", "HEAD");
    git("switch", "-q", "main");
    if (kind === "symlink") NodeFS.symlinkSync(folder, file("dir"));
  } else write(kind);
  const before = git("rev-parse", "main");
  const attempt = expect(applyLocalCheckout(target)).rejects;
  if (kind === "case") await attempt.toThrow(/App.*app/);
  else if (kind === "submodule") await attempt.toThrow(/in module\..*manually/);
  else if (kind === "ADDED") await attempt.toThrow(/ADDED.*added/);
  else await attempt.toThrow();
  expect(git("rev-parse", "main")).toBe(before);
  expect(NodeFS.existsSync(file("ran"))).toBe(false);
  expect(NodeFS.existsSync(NodePath.join(folder, "item"))).toBe(false);
});
it("recovers before, between and after the two Git steps", async () => {
  const { git, target } = fixture();
  expect(await applyLocalCheckout(target, true)).toBe("cancelled");
  git("read-tree", "-m", "-u", "main", "candidate");
  expect(await applyLocalCheckout(target, true)).toBe("landed");
  expect(await applyLocalCheckout(target, true)).toBe("landed");
});
it("finishes recovery without disturbing unrelated staged and unstaged edits", async () => {
  const { git, target, write, file } = fixture();
  git("read-tree", "-m", "-u", "main", "candidate");
  write("other", "staged");
  git("add", "other");
  write(".gitignore", "ignored\nnotes\n");
  expect(await applyLocalCheckout(target, true)).toBe("landed");
  expect(git("rev-parse", "main")).toBe(target.headSha);
  expect(git("diff", "--cached", "--name-only")).toBe("other");
  expect(git("show", ":other")).toBe("staged");
  expect(git("diff", "--name-only")).toBe(".gitignore");
  expect(NodeFS.readFileSync(file(".gitignore"), "utf8")).toBe("ignored\nnotes\n");
});

it("asks for a retry if an already landed branch returns to its base", async () => {
  const { git, target } = fixture();
  git("merge", "--ff-only", "candidate");
  const apply = await prepareLocalCheckout(target);
  git("update-ref", "refs/heads/main", target.baseSha, target.headSha);
  await expect(apply(false)).rejects.toThrow(/try again/i);
});

it("accepts an NFD disk spelling of an NFC candidate file", async () => {
  const { git, target, file, write } = fixture();
  const name = "café";
  git("config", "core.precomposeUnicode", "true");
  write(name, "original");
  git("add", name);
  git("commit", "-qm", "original");
  target.baseSha = git("rev-parse", "HEAD");
  git("switch", "-qc", "accent");
  write(name, "approved");
  git("commit", "-qam", "accent");
  target.headSha = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  // On normalizing disks this changes the directory spelling of the tracked file.
  // On other disks the NFD file is separate and must survive the update.
  write(name.normalize("NFD"), "original");
  if (!NodeFS.readdirSync(target.repoPath).includes(name.normalize("NFD"))) {
    NodeFS.renameSync(file(name), file("temp"));
    NodeFS.renameSync(file("temp"), file(name.normalize("NFD")));
  }
  expect(NodeFS.readdirSync(target.repoPath)).toContain(name.normalize("NFD"));
  expect(await applyLocalCheckout(target)).toBe("landed");
  expect(NodeFS.readFileSync(file(name), "utf8")).toBe("approved");
  if (
    NodeFS.readdirSync(target.repoPath).includes(name) &&
    NodeFS.readdirSync(target.repoPath).includes(name.normalize("NFD"))
  )
    expect(NodeFS.readFileSync(file(name.normalize("NFD")), "utf8")).toBe("original");
});

function wrapGit(folder: string, script: string) {
  NodeFS.writeFileSync(
    NodePath.join(folder, "git"),
    `#!/bin/sh
export PATH="${process.env.PATH}"
${script}
exec git "$@"
`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", folder + NodePath.delimiter + process.env.PATH);
}

it.each(["lock", "hidden"])(
  "retains an uncertain outcome after the branch advances despite a new %s entry",
  async (kind) => {
    const { git, target, folder, file } = fixture();
    wrapGit(
      folder,
      `for arg in "$@"; do
    if [ "$arg" = update-ref ]; then
      git "$@" || exit 1
      ${kind === "lock" ? "printf owner > .git/index.lock" : "git update-index --assume-unchanged app || exit 1"}
      exit 0
    fi
  done`,
    );
    await expect(applyLocalCheckout(target)).rejects.toMatchObject({
      uncertain: true,
      message: expect.stringContaining(kind === "lock" ? "lock" : "app"),
    });
    expect(git("rev-parse", "main")).toBe(target.headSha);
    expect(await applyLocalCheckout(target, true)).toBe("landed");
    if (kind === "lock") expect(NodeFS.readFileSync(file(".git/index.lock"), "utf8")).toBe("owner");
    else expect(git("ls-files", "-v", "app")).toBe("h app");
  },
);

it("keeps Git's default filesystem protections in the private merge", async () => {
  const { git, target, folder, file } = fixture();
  git("config", "core.protectHFS", "false");
  git("config", "core.protectNTFS", "false");
  wrapGit(
    folder,
    `for arg in "$@"; do
    if [ "$arg" = "--no-overwrite-ignore" ]; then printf '%s\\n' "$@" > ../merge-args; fi
  done`,
  );
  expect(await applyLocalCheckout(target)).toBe("landed");
  const args = NodeFS.readFileSync(file("../merge-args"), "utf8");
  expect(args).toContain("--no-overwrite-ignore");
  expect(args).not.toMatch(/core\.protect(hfs|ntfs)=false/i);
});

it("allows only one concurrent delivery", async () => {
  const { target } = fixture();
  const results = await Promise.allSettled([
    applyLocalCheckout(target),
    applyLocalCheckout(target),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
});

it.each(["ignored", "added"])("protects a late %s file at the Git write", async (name) => {
  const { target, git, folder, file } = fixture();
  wrapGit(
    folder,
    `for arg in "$@"; do
  if [ "$arg" = "--no-overwrite-ignore" ]; then printf late > "${name}"; fi
done`,
  );
  await expect(applyLocalCheckout(target)).rejects.toThrow();
  expect(NodeFS.readFileSync(file(name), "utf8")).toBe("late");
  expect(git("rev-parse", "main")).toBe(target.baseSha);
  expect(NodeFS.readFileSync(file("app"), "utf8")).toBe("old");
});
it.each(["lock", "partial", "edited"])(
  "preserves an interrupted checkout with %s",
  async (mode) => {
    const { target, git, write, file } = fixture();
    if (mode === "edited") git("read-tree", "-m", "-u", "main", "candidate");
    const name = mode === "lock" ? ".git/index.lock" : "app";
    write(name, "mine");
    await expect(applyLocalCheckout(target, true)).rejects.toMatchObject({
      uncertain: true,
      message: expect.stringMatching(/Nothing was deleted.*app/),
    });
    expect(git("rev-parse", "main")).toBe(target.baseSha);
    expect(NodeFS.readFileSync(file(name), "utf8")).toBe("mine");
  },
);
it("keeps configuration and refs intact with a clean checkout and a reflog entry", async () => {
  const { target, git, file, write } = fixture();
  git("config", "core.fsmonitor", file("monitor"));
  write("monitor", "#!/bin/sh\ntouch ran");
  NodeFS.chmodSync(file("monitor"), 0o755);
  git("config", "core.autocrlf", "true");
  const config = NodeFS.readFileSync(file(".git/config"));
  const refs = git("for-each-ref", "--format=%(refname)");
  await applyLocalCheckout(target);
  expect(NodeFS.existsSync(file("ran"))).toBe(false);
  expect(NodeFS.readFileSync(file(".git/config"))).toEqual(config);
  expect(git("for-each-ref", "--format=%(refname)")).toBe(refs);
  git("config", "--unset", "core.fsmonitor");
  NodeFS.unlinkSync(file("monitor"));
  expect(git("status", "--porcelain")).toBe("");
  expect(git("log", "-1", "--format=%H")).toBe(target.headSha);
  expect(git("reflog", "show", "-1", "--format=%gs", "main")).toContain("Add approved build");
});

it.effect(
  "reconciles the saved intent after interruption and records the local receipt once",
  () => {
    const { target, git } = fixture();
    const provider = ConfigProvider.fromUnknown({
      T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({
        project: { repoPath: target.repoPath, baseBranch: "main" },
      }),
    });
    const raw = JSON.stringify({
      ...target,
      decisionId: "approved",
      candidateId: "build",
      buildId: "verified",
      revision: 1,
    });
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_execution_correlations
      (correlation_id,project_id,request_id,repo_path,base_branch,base_sha,local_delivery,status,created_at_ms,updated_at_ms)
      VALUES ('id','project','request',${target.repoPath},'main',${target.baseSha},${raw},'completed',1,1)`;
      const read = sql`SELECT local_delivery,status,merge_commit_sha FROM factory_execution_correlations`;
      yield* recoverLocalDeliveries();
      expect((yield* read)[0]?.local_delivery).toBeNull();
      yield* sql`UPDATE factory_execution_correlations SET local_delivery=${raw}`;
      git("read-tree", "-m", "-u", "main", "candidate");
      yield* recoverLocalDeliveries();
      yield* recoverLocalDeliveries();
      expect((yield* read)[0]).toMatchObject({
        status: "merged",
        merge_commit_sha: target.headSha,
      });
      expect(git("rev-parse", "main")).toBe(target.headSha);
      const undo = yield* Effect.promise(async () =>
        createLocalUndo(target, await localUndoPaths(target)),
      );
      const pending = JSON.stringify({
        ...JSON.parse(raw),
        undo: { baseSha: undo.baseSha, headSha: undo.headSha, completed: false },
      });
      yield* sql`UPDATE factory_execution_correlations SET local_delivery=${pending}`;
      yield* recoverLocalDeliveries();
      expect((yield* read)[0]?.local_delivery).toBe(raw);
      yield* sql`UPDATE factory_execution_correlations SET local_delivery=${pending}`;
      git("read-tree", "-m", "-u", undo.baseSha, undo.headSha);
      yield* recoverLocalDeliveries();
      expect(git("rev-parse", "HEAD")).toBe(undo.headSha);
      yield* sql`UPDATE factory_execution_correlations SET local_delivery=${pending}`;
      yield* recoverLocalDeliveries();
      yield* recoverLocalDeliveries();
      expect((yield* read)[0]?.local_delivery).toContain('"completed":true');
      expect(git("rev-parse", "HEAD")).toBe(undo.headSha);
    }).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, provider),
      Effect.provide([
        NodeSqliteClient.layer({ filename: ":memory:" }),
        makeFakeReadOnlyRecoveryGuardPort().layer,
      ]),
    );
  },
);

it("recovers with an ignored dependency tree and unrelated new files", async () => {
  const { target, git, write, file } = fixture();
  write(".git/info/exclude", "node_modules/\n");
  NodeFS.mkdirSync(file("node_modules"));
  write("node_modules/item");
  write("notes");
  git("read-tree", "-m", "-u", "main", "candidate");
  expect(await applyLocalCheckout(target, true)).toBe("landed");
  expect(NodeFS.readFileSync(file("notes"), "utf8")).toBe("mine");
});
it.each(["edited", "descendant"])("recognizes an already landed build after %s", async (kind) => {
  const { target, git, write, file } = fixture();
  git("merge", "--ff-only", "candidate");
  write("app", "later");
  if (kind === "descendant") git("commit", "-qam", "later");
  const tip = git("rev-parse", "main");
  for (const recovery of [true, false])
    expect(await applyLocalCheckout(target, recovery)).toBe("landed");
  expect(git("rev-parse", "main")).toBe(tip);
  expect(NodeFS.readFileSync(file("app"), "utf8")).toBe("later");
});
it("ignores a deleted detached worktree but detects an in-progress rebase", async () => {
  const { target, git, folder, file, write } = fixture();
  const dir = NodePath.join(folder, "abandoned");
  git("worktree", "add", "-q", "--detach", dir);
  NodeFS.rmSync(dir, { recursive: true });
  const marker = ".git/worktrees/abandoned/rebase-merge";
  NodeFS.mkdirSync(file(marker));
  write(marker + "/head-name", "refs/heads/main\n");
  await expect(applyLocalCheckout(target)).rejects.toThrow(/Finish/);
  NodeFS.rmSync(file(marker), { recursive: true });
  expect(await applyLocalCheckout(target)).toBe("landed");
});
it("honors global line endings and refuses filters from global attributes", async () => {
  const { target, git, file, write } = fixture();
  git("switch", "-q", "candidate");
  write("app", "new\n");
  git("commit", "-qam", "line ending");
  target.headSha = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  write("attributes", "app filter=lfs\n");
  write("global", "[core]\n autocrlf = true\n attributesFile = " + file("attributes") + "\n");
  vi.stubEnv("GIT_CONFIG_GLOBAL", file("global"));
  await expect(applyLocalCheckout(target)).rejects.toThrow(/filter/);
  expect(git("rev-parse", "main")).toBe(target.baseSha);
  write("attributes", "");
  await applyLocalCheckout(target);
  expect(NodeFS.readFileSync(file("app"), "utf8")).toBe("new\r\n");
});

it.each(["xdg", "home"])(
  "checks the default %s attributes unless explicitly overridden",
  async (source) => {
    const { target, git, file, write, folder } = fixture();
    vi.stubEnv("HOME", folder);
    vi.stubEnv("XDG_CONFIG_HOME", source === "xdg" ? NodePath.join(folder, "xdg") : "");
    vi.stubEnv("GIT_CONFIG_GLOBAL", NodeOS.devNull);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    const dir = NodePath.join(folder, source === "xdg" ? "xdg" : ".config", "git");
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, "attributes"), "app filter=lfs\n");
    await expect(applyLocalCheckout(target)).rejects.toThrow(/filter.*app/);
    expect(git("rev-parse", "main")).toBe(target.baseSha);
    expect(NodeFS.readFileSync(file("app"), "utf8")).toBe("old");
    write("global", "[core]\n attributesFile = " + NodeOS.devNull + "\n");
    vi.stubEnv("GIT_CONFIG_GLOBAL", file("global"));
    expect(await applyLocalCheckout(target)).toBe("landed");
  },
);

it("explains how to update older Git installations", async () => {
  const { target, folder } = fixture();
  NodeFS.writeFileSync(NodePath.join(folder, "git"), "#!/bin/sh\necho 'git version 2.39.5'\n", {
    mode: 0o755,
  });
  vi.stubEnv("PATH", folder + NodePath.delimiter + process.env.PATH);
  await expect(applyLocalCheckout(target)).rejects.toThrow(
    /2.40.*Mac.*Software Update.*Linux.*package manager/,
  );
});

it("undoes a whole delivery over later unrelated work without changing the user's index", async () => {
  const { git, file, write, target } = fixture();
  git("switch", "-q", "candidate");
  git("mv", "app", "renamed");
  git("rm", "-q", ".gitignore");
  NodeFS.chmodSync(file("added"), 0o755);
  NodeFS.symlinkSync("renamed", file("link"));
  git("add", "-A");
  git("commit", "-qm", "finish feature");
  target.headSha = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  await applyLocalCheckout(target);
  write("later");
  git("add", "later");
  git("commit", "-qm", "later delivery");
  const tip = git("rev-parse", "HEAD");
  write("other", "staged");
  git("add", "other");
  write("other", "unsaved");
  const undo = await createLocalUndo(target, await localUndoPaths(target));
  await applyLocalCheckout(undo);
  expect(git("rev-parse", "HEAD^")).toBe(tip);
  expect(git("diff", "--name-only", target.baseSha, "HEAD")).toBe("later");
  expect(git("show", ":other")).toBe("staged");
  expect(NodeFS.readFileSync(file("other"), "utf8")).toBe("unsaved");
  expect(NodeFS.readFileSync(file("app"), "utf8")).toBe("old");
  expect(NodeFS.existsSync(file(".gitignore"))).toBe(true);
  expect(NodeFS.lstatSync(file("link"), { throwIfNoEntry: false })).toBeUndefined();
  expect(await applyLocalCheckout(undo, true)).toBe("landed");
  expect(git("rev-parse", "HEAD")).toBe(undo.headSha);
});
it("restores an executable bit and a rename without content changes", async () => {
  const { git, file, target } = fixture();
  git("switch", "-q", "candidate");
  git("mv", ".gitignore", "renamed-ignore");
  NodeFS.chmodSync(file("other"), 0o755);
  git("add", "-A");
  git("commit", "-qm", "change mode and rename");
  target.headSha = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  await applyLocalCheckout(target);
  expect(NodeFS.statSync(file("other")).mode & 0o111).toBeTruthy();
  await applyLocalCheckout(await createLocalUndo(target, await localUndoPaths(target)));
  expect(NodeFS.statSync(file("other")).mode & 0o111).toBe(0);
  expect(NodeFS.existsSync(file(".gitignore"))).toBe(true);
  expect(NodeFS.existsSync(file("renamed-ignore"))).toBe(false);
  expect(git("rev-parse", "HEAD^{tree}")).toBe(git("rev-parse", target.baseSha + "^{tree}"));
});

it.each(["staged", "edited", "committed", "missing"])(
  "refuses undo with %s work on a delivered file",
  async (kind) => {
    const { git, write, file, target } = fixture();
    if (kind === "missing") {
      await expect(localUndoPaths(target)).rejects.toThrow(/history/);
      return;
    }
    await applyLocalCheckout(target);
    const paths = await localUndoPaths(target);
    write("app", "later");
    if (kind !== "edited") git("add", "app");
    if (kind === "committed") git("commit", "-qm", "later");
    const tip = git("rev-parse", "HEAD");
    await expect(createLocalUndo(target, paths).then((u) => applyLocalCheckout(u))).rejects.toThrow(
      /later|Save/,
    );
    expect(git("rev-parse", "HEAD")).toBe(tip);
    expect(NodeFS.readFileSync(file("app"), "utf8")).toBe("later");
  },
);
it.effect("refuses a waiting candidate based on the delivery after undo", () =>
  Effect.gen(function* () {
    const { git, write, target } = fixture();
    const origin = NodePath.join(NodePath.dirname(target.repoPath), "origin.git");
    git("clone", "--bare", "-q", ".", origin);
    git("remote", "add", "origin", origin);
    yield* Effect.promise(() => applyLocalCheckout(target));
    git("switch", "-qc", "waiting");
    write("waiting");
    git("add", ".");
    git("commit", "-qm", "waiting");
    const waiting = { ...target, baseSha: target.headSha, headSha: git("rev-parse", "HEAD") };
    git("switch", "-q", "main");
    const undo = yield* Effect.promise(async () =>
      createLocalUndo(target, await localUndoPaths(target)),
    );
    yield* Effect.promise(() => applyLocalCheckout(undo));
    yield* Effect.promise(async () => {
      await expect(applyLocalCheckout(waiting)).rejects.toThrow(/branch changed/);
    });
    expect(yield* resolveProjectBase(target.repoPath, "main", true)).toBe(undo.headSha);
    expect(git("rev-parse", "HEAD")).toBe(undo.headSha);
  }),
);

it.effect.each(["restart", "retry", "wrong files", "staged inverse"] as const)(
  "guards the pending undo receipt on %s",
  (scenario) => {
    const { target, git, write } = fixture();
    const guard = makeFakeReadOnlyRecoveryGuardPort();
    const receipt = {
      ...target,
      decisionId: "approved",
      candidateId: "build",
      buildId: "verified",
      revision: 1,
    };
    const raw = JSON.stringify(receipt);
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      yield* Effect.promise(() => applyLocalCheckout(target));
      yield* sql`INSERT INTO factory_execution_correlations
        (correlation_id,project_id,request_id,repo_path,base_branch,base_sha,local_delivery,status,
         merge_commit_sha,landed_base_sha,intent_revision,created_at_ms,updated_at_ms)
        VALUES ('id','project','request',${target.repoPath},'main',${target.baseSha},${raw},
        'merged',${target.headSha},${target.baseSha},1,1,1)`;
      const read = sql`SELECT local_delivery,local_delivery_issue FROM factory_execution_correlations`;
      const paths = yield* Effect.promise(() => localUndoPaths(target));
      const press = (confirmed = paths) =>
        undoLocal(
          sql,
          ledger,
          guard.service,
          {
            correlationId: "id",
            repo: "",
            baseBranch: "main",
            title: "change",
            summary: "change",
            decisionId: SteeringDecisionId.make("approved"),
            viewerActorId: SteeringAuthorId.make("owner"),
            expectedBuildId: "verified",
            expectedHeadSha: target.headSha,
            expectedIntentRevision: FactoryIntentRevision.make(1),
            checkAccess: () => Effect.void,
            humanDelivery: true,
          },
          confirmed,
        );
      if (scenario === "staged inverse") {
        git("read-tree", "-m", "-u", target.headSha, target.baseSha);
        // A final receipt alone cannot distinguish refusal before the claim from cleanup after it.
        yield* sql`CREATE TRIGGER reject_claim BEFORE UPDATE OF local_delivery ON factory_execution_correlations
          WHEN json_extract(NEW.local_delivery,'$.undo.completed')=0
          BEGIN SELECT RAISE(ABORT, 'pending undo should never be stored'); END`;
        expect(String(yield* Effect.flip(press()))).toContain("Save or move");
        expect((yield* read)[0]?.local_delivery).toBe(raw);
        yield* recoverLocalDeliveries();
        expect(git("write-tree")).toBe(git("rev-parse", target.baseSha + "^{tree}"));
        expect(git("rev-parse", "HEAD")).toBe(target.headSha);
        return;
      }
      const undo = yield* Effect.promise(() => createLocalUndo(target, paths));
      const pending = JSON.stringify({
        ...receipt,
        undo: { baseSha: undo.baseSha, headSha: undo.headSha, completed: false },
      });
      yield* sql`UPDATE factory_execution_correlations SET local_delivery=${pending}`;
      if (scenario === "wrong files") {
        for (const wrong of [[], ["other"]]) {
          expect(String(yield* Effect.flip(press(wrong)))).toContain("list of files changed");
          expect((yield* read)[0]?.local_delivery).toBe(pending);
          expect(git("rev-parse", "HEAD")).toBe(target.headSha);
        }
        return;
      }
      write("other", "later");
      git("commit", "-qam", "unrelated change");
      const later = git("rev-parse", "HEAD");
      write("app", "unfinished");
      if (scenario === "restart") yield* recoverLocalDeliveries();
      else yield* Effect.flip(press());
      expect((yield* read)[0]).toMatchObject({
        local_delivery: pending,
        local_delivery_issue: expect.stringContaining("app"),
      });
      expect(git("rev-parse", "HEAD")).toBe(later);
      write("app", "new");
      if (scenario === "restart") yield* recoverLocalDeliveries();
      else expect(String(yield* Effect.flip(press()))).toContain("review");
      expect((yield* read)[0]?.local_delivery).toBe(raw);
      expect(git("rev-parse", "HEAD")).toBe(later);
      yield* press();
      expect(git("rev-parse", "HEAD^")).toBe(later);
      expect(git("diff", "--name-only", target.baseSha, "HEAD")).toBe("other");
      expect((yield* read)[0]?.local_delivery).toContain('"completed":true');
    }).pipe(
      Effect.provide(ExecutionLedgerStore.layer),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_FACTORY_PROJECT_REPOS_JSON: JSON.stringify({
            project: { repoPath: target.repoPath, baseBranch: "main" },
          }),
        }),
      ),
      Effect.provide([NodeSqliteClient.layer({ filename: ":memory:" }), guard.layer]),
    );
  },
);

it("does not run the project's signature verifier when checking later changes", async () => {
  const { target, git, write, file, folder } = fixture();
  await applyLocalCheckout(target);
  write("app", "later");
  git("commit", "-qam", "overlap");
  const signed = git("cat-file", "commit", "HEAD").replace(
    "\n\n",
    "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n Zml4dHVyZQ==\n -----END PGP SIGNATURE-----\n\n",
  );
  const object = NodePath.join(folder, "signed");
  NodeFS.writeFileSync(object, signed + "\n");
  const sha = git("hash-object", "-t", "commit", "-w", object);
  git("update-ref", "refs/heads/main", sha);
  const verifier = NodePath.join(folder, "verifier");
  NodeFS.writeFileSync(verifier, "#!/bin/sh\ntouch invoked\nexit 1\n", { mode: 0o755 });
  git("config", "gpg.program", verifier);
  git("config", "log.showSignature", "true");
  const paths = await localUndoPaths(target);
  await expect(createLocalUndo(target, paths)).rejects.toThrow(/later change/);
  expect(NodeFS.existsSync(file("invoked"))).toBe(false);
});
