// oxlint-disable effecttsgo/node-builtin-import -- Git must hold the branch lock across the checkout.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import * as NodeReadline from "node:readline";

export interface LocalTarget {
  repoPath: string;
  baseBranch: string;
  baseSha: string;
  headSha: string;
}
export class CheckoutRefusal extends Schema.TaggedError<CheckoutRefusal>()("CheckoutRefusal", {
  message: Schema.String,
  uncertain: Schema.Boolean,
}) {}
export const isCheckoutRefusal = Schema.is(CheckoutRefusal);
const refusal = (message: string, uncertain = false) => new CheckoutRefusal({ message, uncertain });
const unsafe = "Could not safely update this project. Check the project folder and try again.";
export const undoBranchMoved =
  "The project branch changed. Refresh the project and review the files again before undoing this change.";
const moved = (undo: boolean) =>
  undo
    ? undoBranchMoved
    : "The project branch changed. Request a fresh build on the updated branch. This starts another paid build.";
const split = (s: string) => s.split("\0").filter(Boolean);
const env = {
  get PATH() {
    return process.env.PATH;
  },
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: NodeOS.devNull,
  GIT_ATTR_NOSYSTEM: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_LITERAL_PATHSPECS: "1",
};
const flags = [
  "-c",
  "core.hooksPath=" + NodeOS.devNull,
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "submodule.recurse=false",
  "-c",
  "commit.gpgSign=false",
  "-c",
  "maintenance.auto=false",
  "-c",
  "gc.auto=0",
  "-c",
  "core.attributesFile=" + NodeOS.devNull,
  "-c",
  "core.excludesFile=" + NodeOS.devNull,
];
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const git = async (cwd: string, args: string[], extra: Record<string, string> = {}) =>
  (
    await execFile("git", [...flags, ...args], {
      cwd,
      env: { ...env, ...extra },
      encoding: "utf8",
      timeout: args.includes("--ff-only") ? 0 : 30000,
      maxBuffer: 16 * 1024 * 1024,
    })
  ).stdout;

const statIfPresent = async (file: string) =>
  NodeFSP.lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return undefined;
    throw e;
  });
const exists = async (file: string) => !!(await statIfPresent(file));
const missing = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === 1;
const fileSettings = async (cwd: string) => {
  // Read only file conversion options. No executable settings from the owner's configuration
  // reach any other Git operation.
  const { stdout } = await execFile(
    "git",
    [
      "config",
      "--null",
      "--show-scope",
      "--includes",
      "--get-regexp",
      "^core\\.(autocrlf|eol|safecrlf|symlinks|attributesfile)$",
    ],
    {
      cwd,
      encoding: "utf8",
      timeout: 30000,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
        GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
        GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
      },
    },
  ).catch((error: unknown) => {
    if (missing(error)) return { stdout: "" };
    throw error;
  });
  const settings: string[] = [];
  let attributesFile: string | undefined;
  const rows = split(stdout);
  for (let i = 0; i < rows.length; i += 2) {
    if (rows[i] !== "system" && rows[i] !== "global") continue;
    const [key, value] = rows[i + 1]!.split("\n");
    if (key === "core.attributesfile") {
      const file = value?.startsWith("~/")
        ? NodePath.join(NodeOS.homedir(), value.slice(2))
        : value;
      if (!file || !NodePath.isAbsolute(file)) throw refusal(unsafe);
      attributesFile = file;
    } else settings.push("-c", key + "=" + (value ?? "true"));
  }
  if (!attributesFile) {
    const config = process.env.XDG_CONFIG_HOME || NodePath.join(NodeOS.homedir(), ".config");
    const file = NodePath.join(config, "git", "attributes");
    if (await exists(file)) attributesFile = NodePath.resolve(file);
  }
  if (attributesFile) settings.push("-c", "core.attributesfile=" + attributesFile);
  return settings;
};

const inspectConfig = async (cwd: string) => {
  const settings = await fileSettings(cwd);
  for (const row of split(await git(cwd, ["config", "--null", "--list", "--includes"]))) {
    const [key, value] = row.split("\n");
    if (!key) throw refusal(unsafe);
    if (
      /^(filter\.|extensions\.partialclone|remote\..*\.promisor|core\.(sparsecheckout|attributesfile|worktree)$|include(if)?\.)/i.test(
        key,
      ) &&
      !(key === "core.attributesfile" && value === NodeOS.devNull)
    )
      throw refusal(
        "This project uses filters or special checkout settings. Ask the project owner to apply this build manually.",
      );
    if (/^core\.(autocrlf|eol|symlinks|filemode|ignorecase|precomposeunicode|safecrlf)$/i.test(key))
      settings.push("-c", key + "=" + (value ?? "true"));
  }
  return settings;
};

const fold = (name: string) => name.normalize("NFD").toLowerCase();
const overlaps = (a: string, b: string) =>
  a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
async function inspectFiles(cwd: string, paths: string[], head: string, settings: string[]) {
  const run = (args: string[]) => git(cwd, [...settings, ...args]);
  const affected = (name: string) => paths.some((p) => overlaps(fold(p), fold(name)));
  for (const name of paths) {
    let dir = cwd;
    for (const part of name.split("/")) {
      const stat = await statIfPresent(dir);
      if (!stat) break;
      if (!stat.isDirectory())
        throw refusal("Check the folder containing " + name + " before trying again.");
      const collision = (await NodeFSP.readdir(dir)).find(
        (n) => n.normalize("NFC") !== part.normalize("NFC") && fold(n) === fold(part),
      );
      if (collision)
        throw refusal(
          "Move or rename " +
            NodePath.relative(cwd, NodePath.join(dir, collision)) +
            " before adding " +
            name +
            ".",
        );
      dir = NodePath.join(dir, part);
    }
  }
  const entries = split(await run(["ls-files", "-v", "-z", "--", ...paths]));
  const hidden = entries.filter((e) => e[0] !== "H" && affected(e.slice(2)));
  if (hidden.length)
    throw refusal(
      "Restore normal tracking before trying again for " + hidden.map((e) => e.slice(2)).join(", "),
    );
  for (const source of [[], ["--source=" + head], ["--cached"]]) {
    const attrs = split(await run(["check-attr", ...source, "-z", "filter", "--", ...paths]));
    for (let i = 2; i < attrs.length; i += 3)
      if (!["unspecified", "unset"].includes(attrs[i]!))
        throw refusal(
          "A file filter is needed for " +
            attrs[i - 2] +
            ". Ask the project owner to apply this build manually.",
        );
  }
  const changes = split(
    await run([
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--ignored=matching",
      "--ignore-submodules=all",
      "--",
      ...paths,
    ]),
  );
  return changes.filter((row) => affected(row.slice(3).replace(/\/$/, "")));
}

// A private detached HEAD lets Git protect ignored files with --no-overwrite-ignore
// while the real branch stays locked at the approved base until the files are ready.
async function checkout(cwd: string, base: string, head: string, settings: string[]) {
  const tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "local-delivery-"));
  try {
    await git(tmp, [
      "init",
      "--bare",
      "--template=",
      "--object-format=" + (head.length === 64 ? "sha256" : "sha1"),
      ".",
    ]);
    await NodeFSP.writeFile(NodePath.join(tmp, "HEAD"), base + "\n");
    const location = async (name: string) =>
      (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", name])).trimEnd();
    const info = await location("info/attributes");
    if (await exists(info))
      throw refusal(
        "This project has custom file rules. Ask the owner to apply the build manually.",
      );
    await git(
      cwd,
      [
        ...settings,
        "merge",
        "--ff-only",
        "--no-overwrite-ignore",
        "--no-edit",
        "--no-stat",
        "--no-gpg-sign",
        head,
      ],
      {
        GIT_DIR: tmp,
        GIT_WORK_TREE: cwd,
        GIT_INDEX_FILE: await location("index"),
        GIT_OBJECT_DIRECTORY: await location("objects"),
      },
    );
  } finally {
    await NodeFSP.rm(tmp, { recursive: true, force: true });
  }
}

async function advance(
  cwd: string,
  ref: string,
  old: string,
  head: string | null,
  undo: boolean,
  write: () => Promise<boolean | void>,
) {
  const child = NodeChildProcess.spawn(
    "git",
    [
      ...flags,
      "update-ref",
      "-m",
      undo ? "Undo approved build in project" : "Add approved build to project",
      "--stdin",
    ],
    {
      cwd,
      env,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const closed = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  child.stdin.on("error", () => child.stdin.destroy());
  const lines = NodeReadline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    const command = head ? `update ${ref} ${head} ${old}` : `verify ${ref} ${old}`;
    child.stdin.write(`start\noption no-deref\n${command}\nprepare\n`);
    if ((await lines.next()).value !== "start: ok" || (await lines.next()).value !== "prepare: ok")
      throw refusal(moved(undo));
    if ((await write()) === false) return;
    child.stdin.end("commit\n");
    if (!(await closed)) throw refusal(unsafe, true);
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end("abort\n");
    await closed;
  }
}

async function branchFolder(root: string, ref: string) {
  const list = await git(root, ["worktree", "list", "--porcelain", "-z"]);
  const rows = list
    .split("\0\0")
    .map(split)
    .filter((row) => row.includes("branch " + ref));
  if (rows.length > 1 || rows[0]?.some((line) => line.startsWith("prunable")))
    throw refusal(unsafe);
  return rows[0]?.[0]?.slice("worktree ".length);
}

// Display only the folder name. The write path resolves and validates the checkout again.
export async function localCheckoutFolder(repoPath: string, baseBranch: string) {
  const dir = await branchFolder(repoPath, "refs/heads/" + baseBranch);
  return dir ? NodePath.basename(dir) : null;
}

export async function conflictingLocalTip({ repoPath, baseBranch, baseSha, headSha }: LocalTarget) {
  const tip = (
    await git(repoPath, ["rev-parse", "--verify", "--end-of-options", "refs/heads/" + baseBranch])
  ).trim();
  if (tip === baseSha || tip === headSha) return;
  // Delivery can finish recording a change that is already on the branch.
  try {
    await git(repoPath, ["merge-base", "--is-ancestor", headSha, tip]);
  } catch (error) {
    if (missing(error)) return tip;
    throw error;
  }
}

export async function prepareLocalCheckout(target: LocalTarget, undo?: "new" | "pending") {
  const { repoPath, baseBranch, baseSha, headSha } = target;
  const root = await NodeFSP.realpath(repoPath);
  if ((await NodeFSP.lstat(repoPath)).isSymbolicLink()) throw refusal(unsafe);
  const ref = "refs/heads/" + baseBranch;
  if (
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(headSha) ||
    !/^[a-f0-9]+$/.test(baseSha) ||
    headSha.length !== baseSha.length ||
    headSha === baseSha
  )
    throw refusal(unsafe);
  const version = (await git(root, ["--version"])).match(/git version (\d+)\.(\d+)/);
  if (!version || Number(version[1]) < 2 || (version[1] === "2" && Number(version[2]) < 40))
    throw refusal(
      "This needs Git 2.40 or newer. On a Mac, update Command Line Tools in Software Update. On Linux, update Git with your distribution’s package manager. Then try again.",
    );
  await git(root, ["check-ref-format", ref]);
  const resolve = async (cwd: string, ...args: string[]) =>
    (await git(cwd, ["rev-parse", "--path-format=absolute", ...args])).trimEnd();
  if (
    (await resolve(root, "--show-toplevel")) !== root ||
    (await git(root, ["for-each-ref", "--format=%(symref)", ref])).trim()
  )
    throw refusal(unsafe);
  const common = await resolve(root, "--git-common-dir");
  const tip = () => resolve(root, "--verify", ref);
  const landed = async (current: string) => {
    if (current === baseSha) return false;
    if (current !== headSha) {
      try {
        await git(root, ["merge-base", "--is-ancestor", headSha, current]);
      } catch (error) {
        if (missing(error) && undo === "pending") return false;
        if (missing(error)) throw refusal(moved(!!undo));
        throw error;
      }
    }
    return true;
  };
  const tree = async () => {
    // A rebase detaches the branch. Stale detached worktrees may no longer have a folder.
    const worktrees = NodePath.join(common, "worktrees");
    const dirs = (await exists(worktrees))
      ? (await NodeFSP.readdir(worktrees)).map((n) => NodePath.join(worktrees, n))
      : [];
    for (const gitDir of [common, ...dirs]) {
      for (const operation of ["rebase-merge", "rebase-apply"]) {
        const file = NodePath.join(gitDir, operation, "head-name");
        if ((await exists(file)) && (await NodeFSP.readFile(file, "utf8")).trim() === ref)
          throw refusal("Finish the current Git operation and try again.");
      }
    }
    const dir = await branchFolder(root, ref);
    if (
      dir &&
      ((await NodeFSP.realpath(dir)) !== dir ||
        (await git(dir, ["symbolic-ref", "HEAD"])).trim() !== ref ||
        (await resolve(dir, "--git-common-dir")) !== common)
    )
      throw refusal(unsafe);
    return dir;
  };
  await git(root, ["merge-base", "--is-ancestor", baseSha, headSha]);
  if (await landed(await tip()))
    return async (_recover: boolean) => {
      if (!(await landed(await tip())))
        throw refusal("The project branch changed back. Please try again.");
      return "landed" as const;
    };
  await inspectConfig(root);
  const paths = split(
    await git(root, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--name-only",
      "-z",
      baseSha,
      headSha,
    ]),
  );
  if (
    !paths.length ||
    paths.some(
      (p) =>
        p.includes("\ufffd") ||
        p.split("/").some((x) => !x || x === ".." || x === "." || fold(x) === ".git"),
    )
  )
    throw refusal(unsafe);
  const names = new Map<string, string>();
  for (const path of paths) {
    const key = fold(path);
    const other = names.get(key);
    if (other)
      throw refusal(
        "Ask the builder to use distinct names for " +
          other +
          " and " +
          path +
          " before trying again.",
      );
    names.set(key, path);
  }
  for (const sha of [baseSha, headSha]) {
    const modules = split(await git(root, ["ls-tree", "-rz", sha]))
      .filter((row) => row.startsWith("160000 "))
      .map((row) => row.slice(row.indexOf("\t") + 1));
    if (modules.length)
      throw refusal(
        "This project includes separate repositories in " +
          modules.join(", ") +
          ". Ask the owner to apply this build manually.",
      );
  }
  const dir = await tree();
  const partial =
    "Your files may hold part of the change. Nothing was deleted by recovery. Check these files before continuing: " +
    paths.join(", ");
  const check = async (recover: boolean) => {
    if ((await tree()) !== dir) throw refusal(unsafe);
    if (!dir) return { dirty: [], settings: [] };
    const settings = await inspectConfig(dir);
    const gitDir = await resolve(dir, "--absolute-git-dir");
    if (!(await NodeFSP.lstat(NodePath.join(gitDir, "index"))).isFile()) throw refusal(unsafe);
    for (const marker of [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-merge",
      "rebase-apply",
      "sequencer",
      "index.lock",
    ]) {
      if (await exists(NodePath.join(gitDir, marker)))
        throw refusal(
          recover
            ? partial + ". Ask the owner to check the unfinished Git operation or lock."
            : "Finish the current Git operation and try again.",
          recover,
        );
    }
    const dirty = await inspectFiles(dir, paths, headSha, settings);
    if (!recover && dirty.length)
      throw refusal(
        "Save or move these files before trying again: " +
          dirty.map((row) => row.slice(3)).join(", "),
      );
    return { dirty, settings };
  };
  // Recovery treats an exact staged inverse as an interrupted checkout. Exclude
  // pre-existing edits before the undo intent can survive a crash.
  if (undo === "new") await check(false);
  return async (recover: boolean) => {
    const current = await tip();
    if (await landed(current)) return "landed" as const;
    if (undo === "pending" && current !== baseSha) {
      // Verify and lock the new tip without moving it while inspecting a stranded undo.
      await advance(root, ref, current, null, true, async () => {
        if ((await check(true)).dirty.length) throw refusal(partial, true);
        return false;
      });
      return "superseded" as const;
    }
    let cancelled = false;
    await advance(root, ref, baseSha, headSha, !!undo, async () => {
      const { dirty, settings } = await check(recover);
      if (recover && !dirty.length) {
        cancelled = true;
        return false;
      }
      if (!dir) return;
      if (recover) {
        // Keep unrelated staged and unstaged work out of both comparisons.
        const diff = ["--name-only", "--no-ext-diff", "--no-textconv", "--no-renames", "-z"];
        if (
          dirty.some((row) => row.startsWith("??") || row.startsWith("!!")) ||
          (await git(dir, [...settings, "diff", "--cached", ...diff, headSha, "--", ...paths])) ||
          (await git(dir, [...settings, "diff-files", ...diff, "--", ...paths]))
        )
          throw refusal(partial, true);
      } else {
        try {
          await checkout(dir, baseSha, headSha, settings);
        } catch (error) {
          if (isCheckoutRefusal(error)) throw error;
          throw refusal("Check these files before retrying the update: " + paths.join(", "), true);
        }
      }
    });
    if (cancelled) return "cancelled" as const;
    // The branch has moved. Retain the intent even if verification itself fails.
    try {
      if ((await tip()) !== headSha || (await check(true)).dirty.length)
        throw refusal(partial, true);
    } catch (error) {
      throw refusal(isCheckoutRefusal(error) ? error.message : partial, true);
    }
    return "landed" as const;
  };
}

export async function applyLocalCheckout(target: LocalTarget, recover = false) {
  return (await prepareLocalCheckout(target))(recover);
}

const missingDelivery =
  "The original change is no longer in this branch’s history. Ask the project owner to check the branch before making more changes.";
const laterEdits =
  "Nothing was changed. A later change edited the same files, so this one can't be undone automatically. To remove it, start a new request that says what to take out.";
const rawDiff = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--raw",
  "--no-abbrev",
  "-z",
];

async function undoBase({ repoPath, baseBranch, headSha, baseSha }: LocalTarget) {
  const ref = "refs/heads/" + baseBranch;
  await git(repoPath, ["check-ref-format", ref]);
  if (![headSha, baseSha].every((sha) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)))
    throw refusal(unsafe);
  try {
    const tip = (await git(repoPath, ["rev-parse", "--verify", ref])).trim();
    await git(repoPath, ["merge-base", "--is-ancestor", baseSha, headSha]);
    await git(repoPath, ["merge-base", "--is-ancestor", headSha, tip]);
    return tip;
  } catch {
    throw refusal(missingDelivery);
  }
}

async function undoDetails(target: LocalTarget, confirmed?: readonly string[]) {
  const tip = await undoBase(target);
  const paths = split(
    await git(target.repoPath, [
      "diff",
      "--name-only",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "-z",
      target.baseSha,
      target.headSha,
    ]),
  );
  if (!paths.length || paths.some((p) => p.includes("\ufffd"))) throw refusal(unsafe);
  if (confirmed && (paths.length !== confirmed.length || paths.some((p, i) => p !== confirmed[i])))
    throw refusal("The list of files changed. Refresh and review the change again.");
  return { paths, tip };
}

export async function localUndoPaths(target: LocalTarget, confirmed?: readonly string[]) {
  return (await undoDetails(target, confirmed)).paths;
}

export async function createLocalUndo(target: LocalTarget, confirmed: readonly string[]) {
  const { repoPath, headSha, baseSha } = target;
  const { paths, tip } = await undoDetails(target, confirmed);
  await inspectConfig(repoPath);
  if (
    tip !== headSha &&
    (
      await git(repoPath, [
        "rev-list",
        "--full-history",
        "-1",
        headSha + ".." + tip,
        "--",
        ...paths,
      ])
    ).trim()
  )
    throw refusal(laterEdits);
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "local-undo-"));
  try {
    const index = { GIT_INDEX_FILE: NodePath.join(dir, "index") };
    await git(repoPath, ["read-tree", tip], index);
    await git(repoPath, ["restore", "--staged", "--source=" + baseSha, "--", ...paths], index);
    const tree = (await git(repoPath, ["write-tree"], index)).trim();
    // Compare object IDs and modes, including both sides of renames and symlinks.
    if (
      (await git(repoPath, [...rawDiff, tip, tree])) !==
      (await git(repoPath, [...rawDiff, headSha, baseSha]))
    )
      throw refusal(laterEdits);
    const commit = (
      await git(repoPath, [
        "-c",
        "user.name=Factory",
        "-c",
        "user.email=factory",
        "commit-tree",
        tree,
        "-p",
        tip,
        "-m",
        "Undo local change " + headSha,
      ])
    ).trim();
    return { ...target, baseSha: tip, headSha: commit };
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}
