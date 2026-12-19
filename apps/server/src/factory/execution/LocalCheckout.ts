// oxlint-disable effecttsgo/node-builtin-import -- Git must hold the branch lock across the checkout.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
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
const moved =
  "The project branch changed. Request a fresh build on the updated branch. This starts another paid build.";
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
const git = (cwd: string, args: string[], extra: Record<string, string> = {}) =>
  NodeChildProcess.execFileSync("git", [...flags, ...args], {
    cwd,
    env: { ...env, ...extra },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
  });
const inspectConfig = (cwd: string) => {
  const settings: string[] = [];
  for (const row of split(git(cwd, ["config", "--null", "--list", "--includes"]))) {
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
    if (
      /^core\.(autocrlf|eol|symlinks|filemode|ignorecase|precomposeunicode|safecrlf|protecthfs|protectntfs)$/i.test(
        key,
      )
    )
      settings.push("-c", key + "=" + (value ?? "true"));
  }
  return settings;
};

const fold = (name: string) => name.normalize("NFD").toLowerCase();
const overlaps = (a: string, b: string) =>
  a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
function inspectFiles(cwd: string, paths: string[], head: string) {
  const affected = (name: string) => paths.some((p) => overlaps(fold(p), fold(name)));
  for (const name of paths) {
    let dir = cwd;
    for (const part of name.split("/")) {
      const stat = NodeFS.lstatSync(dir, { throwIfNoEntry: false });
      if (!stat) break;
      if (
        !stat.isDirectory() ||
        NodeFS.readdirSync(dir).some((n) => n !== part && fold(n) === fold(part))
      )
        throw refusal("Check the folder or spelling of " + name + " before trying again.");
      dir = NodePath.join(dir, part);
    }
  }
  const entries = split(git(cwd, ["ls-files", "-v", "-z"]));
  const hidden = entries.filter((e) => e[0] !== "H" && affected(e.slice(2)));
  if (hidden.length)
    throw refusal(
      "Restore normal tracking before trying again for " + hidden.map((e) => e.slice(2)).join(", "),
    );
  for (const source of [[], ["--source=" + head], ["--cached"]]) {
    const attrs = split(git(cwd, ["check-attr", ...source, "-z", "filter", "--", ...paths]));
    for (let i = 2; i < attrs.length; i += 3)
      if (!["unspecified", "unset"].includes(attrs[i]!))
        throw refusal(
          "A file filter is needed for " +
            attrs[i - 2] +
            ". Ask the project owner to apply this build manually.",
        );
  }
  const changes = split(
    git(cwd, [
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--ignored=matching",
      "--ignore-submodules=all",
    ]),
  );
  return changes.map((row) => row.slice(3).replace(/\/$/, "")).filter(affected);
}

// A private detached HEAD lets Git protect ignored files with --no-overwrite-ignore
// while the real branch stays locked at the approved base until the files are ready.
function checkout(cwd: string, base: string, head: string, settings: string[]) {
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "local-delivery-"));
  try {
    git(tmp, [
      "init",
      "--bare",
      "--template=",
      "--object-format=" + (head.length === 64 ? "sha256" : "sha1"),
      ".",
    ]);
    NodeFS.writeFileSync(NodePath.join(tmp, "HEAD"), base + "\n");
    const location = (name: string) =>
      git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", name]).trimEnd();
    const info = location("info/attributes");
    if (NodeFS.existsSync(info))
      throw refusal(
        "This project has custom file rules. Ask the owner to apply the build manually.",
      );
    git(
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
        GIT_INDEX_FILE: location("index"),
        GIT_OBJECT_DIRECTORY: location("objects"),
      },
    );
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}

async function advance(cwd: string, ref: string, old: string, head: string, write: () => void) {
  const child = NodeChildProcess.spawn(
    "git",
    [...flags, "update-ref", "-m", "Add approved build to project", "--stdin"],
    {
      cwd,
      env,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 60000,
    },
  );
  const closed = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  child.stdin.on("error", () => child.stdin.destroy());
  const lines = NodeReadline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    child.stdin.write(
      "start\noption no-deref\nupdate " + ref + " " + head + " " + old + "\nprepare\n",
    );
    if ((await lines.next()).value !== "start: ok" || (await lines.next()).value !== "prepare: ok")
      throw refusal(moved);
    write();
    child.stdin.end("commit\n");
    if (!(await closed)) throw refusal(unsafe, true);
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end("abort\n");
    await closed;
  }
}

export async function applyLocalCheckout(target: LocalTarget, recover = false) {
  const { repoPath, baseBranch, baseSha, headSha } = target;
  const root = NodeFS.realpathSync(repoPath);
  if (NodeFS.lstatSync(repoPath).isSymbolicLink()) throw refusal(unsafe);
  const ref = "refs/heads/" + baseBranch;
  if (
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(headSha) ||
    !/^[a-f0-9]+$/.test(baseSha) ||
    headSha.length !== baseSha.length ||
    headSha === baseSha
  )
    throw refusal(unsafe);
  inspectConfig(root);
  git(root, ["check-ref-format", ref]);
  if (git(root, ["rev-parse", "--show-toplevel"]).trimEnd() !== root) throw refusal(unsafe);
  if (git(root, ["for-each-ref", "--format=%(symref)", ref]).trim()) throw refusal(unsafe);
  const tip = () => git(root, ["rev-parse", "--verify", ref]).trim();
  const tree = () => {
    const worktrees = git(root, ["worktree", "list", "--porcelain", "-z"]).split("\0\0").map(split);
    // Rebasing detaches HEAD, so worktree list alone can make a busy branch look unused.
    for (const entry of worktrees) {
      if (!entry.includes("detached")) continue;
      const cwd = entry[0]?.slice("worktree ".length);
      if (!cwd || !NodeFS.existsSync(cwd)) throw refusal(unsafe);
      const gitDir = git(cwd, ["rev-parse", "--absolute-git-dir"]).trimEnd();
      for (const operation of ["rebase-merge", "rebase-apply"]) {
        const file = NodePath.join(gitDir, operation, "head-name");
        if (NodeFS.existsSync(file) && NodeFS.readFileSync(file, "utf8").trim() === ref)
          throw refusal("Finish the current Git operation and try again.");
      }
    }
    const rows = worktrees.filter((r) => r.includes("branch " + ref));
    if (rows.length > 1 || rows[0]?.some((line) => line.startsWith("prunable")))
      throw refusal(unsafe);
    const dir = rows[0]?.[0]?.slice("worktree ".length);
    if (
      dir &&
      (NodeFS.realpathSync(dir) !== dir ||
        git(dir, ["symbolic-ref", "HEAD"]).trim() !== ref ||
        git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trimEnd() !==
          git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trimEnd())
    )
      throw refusal(unsafe);
    return dir;
  };
  const current = tip();
  if (current !== baseSha && !(recover && current === headSha)) throw refusal(moved);
  git(root, ["merge-base", "--is-ancestor", baseSha, headSha]);
  const paths = split(
    git(root, [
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
  if (new Set(paths.map(fold)).size !== paths.length)
    throw refusal("Rename files that differ only by letter case before trying again.");
  for (const sha of [baseSha, headSha])
    if (split(git(root, ["ls-tree", "-rz", sha])).some((row) => row.startsWith("160000 ")))
      throw refusal("This project uses submodules. Ask the owner to apply this build manually.");
  const dir = tree();
  const partial =
    "Your files may hold part of the change. Nothing was deleted by recovery. Check these files before continuing: " +
    paths.join(", ");
  const check = () => {
    if (tree() !== dir) throw refusal(unsafe);
    if (!dir) return [];
    inspectConfig(dir);
    const gitDir = git(dir, ["rev-parse", "--absolute-git-dir"]).trimEnd();
    if (!NodeFS.lstatSync(NodePath.join(gitDir, "index")).isFile()) throw refusal(unsafe);
    for (const marker of [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-merge",
      "rebase-apply",
      "sequencer",
      "index.lock",
    ]) {
      if (NodeFS.existsSync(NodePath.join(gitDir, marker)))
        throw refusal(
          recover
            ? partial + ". Ask the owner to check the unfinished Git operation or lock."
            : "Finish the current Git operation and try again.",
        );
    }
    return inspectFiles(dir, paths, headSha);
  };
  const verify = () => {
    if (tip() !== headSha || check().length) throw refusal(partial, true);
  };
  if (current === headSha) {
    verify();
    return "landed";
  }
  const dirty = check();
  if (recover && !dirty.length) return "cancelled";
  if (!recover && dirty.length)
    throw refusal("Save or move these files before trying again: " + dirty.join(", "));
  await advance(root, ref, baseSha, headSha, () => {
    const changed = check();
    if (!dir) return;
    if (recover) {
      if (
        git(dir, ["write-tree"]).trim() !== git(dir, ["rev-parse", headSha + "^{tree}"]).trim() ||
        git(dir, ["diff-files", "--name-only", "--no-ext-diff", "--no-textconv", "-z"]) ||
        git(dir, ["ls-files", "--others", "-z"])
      )
        throw refusal(partial, true);
    } else {
      if (changed.length)
        throw refusal("Save or move these files before trying again: " + changed.join(", "));
      try {
        checkout(dir, baseSha, headSha, inspectConfig(dir));
      } catch (error) {
        if (isCheckoutRefusal(error)) throw error;
        throw refusal("Check these files before retrying the update: " + paths.join(", "), true);
      }
    }
  });
  verify();
  return "landed";
}
