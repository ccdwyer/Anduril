// oxlint-disable effecttsgo/node-builtin-import -- Isolated Git index and atomic branch compare-and-swap for leased worktrees.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import { AgentTurnTransportError } from "../execution/ProviderMeteredDispatcher.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const maxBytes = 256 * 1024;
const protectedComponent =
  /^(?:\.git.*|\.env.*|\.ssh|\.gnupg|\.aws|\.config|\.codex|\.claude|\.npmrc|\.netrc|\.pypirc|\.docker|\.devcontainer|\.kube|\.yarnrc.*|\.vscode|\.idea|\.t3|\.cursor|\.mcp\.json|credentials.*|secrets.*|id_(?:rsa|dsa|ecdsa|ed25519).*|.*\.(?:pem|key|p12|pfx))$/i;
function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unverifiable builder patch");
}
const absent = (error: unknown) => {
  if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
  throw error;
};

async function validatePaths(root: string, raw: string) {
  // Refuse undecodable filenames rather than validating a lossy UTF-8 alias.
  requireSafe(!raw.includes("\uFFFD"));
  const entries = raw.split("\0");
  requireSafe(entries.pop() === "" && entries.length > 0 && entries.length % 2 === 0);
  const paths = new Set<string>();
  const added: string[] = [];
  const deleted: string[] = [];
  for (let i = 0; i < entries.length; i += 2) {
    const descriptor = entries[i]!;
    const file = entries[i + 1]!;
    requireSafe(
      /^:(?:000000|100644|100755) (?:000000|100644|100755) [a-f0-9]+ [a-f0-9]+ [ADM]$/.test(
        descriptor,
      ),
    );
    const key = file.normalize("NFKC").toLowerCase();
    requireSafe(!paths.has(key));
    paths.add(key);
    const parts = file.split("/");
    let path = root;
    for (const [index, part] of parts.entries()) {
      const normalized = part.normalize("NFKC");
      requireSafe(
        normalized &&
          !/[. ]$|[\\/:\p{Cc}\p{Cf}]/u.test(normalized) &&
          !protectedComponent.test(normalized),
      );
      path = NodePath.join(path, part);
      const stat = await NodeFSP.lstat(path).catch(absent);
      if (stat)
        requireSafe(
          index === parts.length - 1 ? stat.isFile() && stat.nlink === 1 : stat.isDirectory(),
        );
    }
    if (descriptor.endsWith(" A")) added.push(file);
    if (descriptor.endsWith(" D")) deleted.push(file);
  }
  return { added, deleted };
}

// A disposable index materializes the exact Git tree before any worktree changes.
// On replay the tree, parent, dispatch identity and working files must all agree.
export const applyBuilderPatch = (
  workspacePath: string,
  revision: string,
  patch: string,
  dispatchId?: string,
): Effect.Effect<void, AgentTurnTransportError> =>
  Effect.tryPromise({
    try: async (signal) => {
      requireSafe(
        NodePath.isAbsolute(workspacePath) && (await NodeFSP.lstat(workspacePath)).isDirectory(),
      );
      requireSafe(
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision) &&
          patch &&
          patch.length <= maxBytes &&
          Buffer.byteLength(patch) <= maxBytes &&
          Buffer.from(patch).toString() === patch,
      );
      const cwd = await NodeFSP.realpath(workspacePath);
      const run =
        (extra: NodeJS.ProcessEnv) =>
        (...args: string[]) =>
          exec(
            "git",
            [
              "--no-replace-objects",
              "-c",
              "core.hooksPath=" + NodeOS.devNull,
              "-c",
              "core.fsmonitor=false",
              "-c",
              "core.quotePath=true",
              ...args,
            ],
            {
              cwd,
              signal,
              timeout: 15000,
              maxBuffer: 1024 * 1024,
              env: {
                PATH: process.env.PATH,
                GIT_CONFIG_GLOBAL: NodeOS.devNull,
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_OPTIONAL_LOCKS: "0",
                GIT_TERMINAL_PROMPT: "0",
                GIT_ALLOW_PROTOCOL: "",
                GIT_NO_LAZY_FETCH: "1",
                GIT_AUTHOR_NAME: "Factory builder",
                GIT_AUTHOR_EMAIL: "builder@factory.invalid",
                GIT_COMMITTER_NAME: "Factory builder",
                GIT_COMMITTER_EMAIL: "builder@factory.invalid",
                ...extra,
              },
            },
          ).then(({ stdout }) => stdout);
      const git = run({});
      const head = async () => (await git("rev-parse", "--verify", "HEAD^{commit}")).trim();
      requireSafe((await git("rev-parse", "--show-toplevel")).trim() === cwd);
      const admin = (await git("rev-parse", "--absolute-git-dir")).trim();
      const common = (await git("rev-parse", "--path-format=absolute", "--git-common-dir")).trim();
      const branch = dispatchId === undefined ? null : (await git("symbolic-ref", "HEAD")).trim();
      if (branch !== null) {
        requireSafe(
          dispatchId &&
            branch.startsWith("refs/heads/factory/") &&
            branch !== "refs/heads/factory/integration",
        );
        requireSafe(
          NodePath.dirname(admin) === NodePath.join(common, "worktrees") &&
            (await NodeFSP.realpath(admin)) === admin,
        );
        const dotGit = NodePath.join(cwd, ".git");
        const owner = (await NodeFSP.readFile(NodePath.join(admin, "gitdir"), "utf8")).trimEnd();
        requireSafe(
          (await NodeFSP.lstat(dotGit)).isFile() &&
            (await NodeFSP.realpath(NodePath.resolve(admin, owner))) === dotGit,
        );
        const worktrees = (await git("worktree", "list", "--porcelain", "-z")).split("\0");
        requireSafe(worktrees.filter((line) => line === "branch " + branch).length === 1);
      }
      const current = await head();
      requireSafe(current === revision || branch !== null);
      const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "factory-patch-"));
      const index = NodePath.join(admin, "index");
      const lock = index + ".lock";
      let locked = false;
      try {
        await NodeFSP.writeFile(lock, "", { flag: "wx", mode: 0o600 });
        locked = true;
        const patchFile = NodePath.join(scratch, "change.diff");
        await NodeFSP.writeFile(patchFile, patch);
        const dir = NodePath.join(scratch, "index.git");
        await git(
          "init",
          "--quiet",
          "--bare",
          "--template=",
          "--object-format=" + (revision.length === 40 ? "sha1" : "sha256"),
          dir,
        );
        const isolated = run({
          GIT_DIR: dir,
          GIT_WORK_TREE: cwd,
          GIT_OBJECT_DIRECTORY: NodePath.join(common, "objects"),
        });
        await isolated("read-tree", revision);
        await isolated("apply", "--cached", "--whitespace=nowarn", patchFile);
        const tree = (await isolated("write-tree")).trim();
        const diff = (...options: string[]) =>
          isolated(
            "diff",
            "--cached",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            ...options,
            revision,
            "--",
          );
        const { added, deleted } = await validatePaths(
          cwd,
          await diff("--raw", "--no-abbrev", "-z"),
        );
        requireSafe(
          (await diff("--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/")) === patch,
        );
        if (added.length) {
          const ignored = await git("check-ignore", "--no-index", "--", ...added).catch(
            (error: unknown) => {
              if (error && typeof error === "object" && "code" in error && error.code === 1)
                return "";
              throw error;
            },
          );
          requireSafe(!ignored);
        }
        const identity = NodeCrypto.createHash("sha256")
          .update(dispatchId ?? "")
          .digest("hex");
        const message =
          "Record the verified builder result for this isolated attempt\n\nFactory-Dispatch: " +
          identity +
          "\nConstraint: Leased checkout at the requested revision\nConfidence: medium\nScope-risk: moderate\nTested: Git tree and patch integrity\nNot-tested: Candidate qualification runs separately";
        if (current !== revision) {
          requireSafe(
            (await isolated("show", "-s", "--format=%P%n%T%n%B", current)).trim() ===
              revision + "\n" + tree + "\n" + message,
          );
        }
        const original = NodePath.join(scratch, "original");
        await NodeFSP.copyFile(index, original);
        const indexTree = (await run({ GIT_INDEX_FILE: original })("write-tree")).trim();
        const baseTree = (await isolated("rev-parse", revision + "^{tree}")).trim();
        requireSafe(indexTree === baseTree || (current !== revision && indexTree === tree));
        const verifyFiles = async (expected: string) => {
          await isolated("read-tree", expected);
          await isolated("update-index", "--really-refresh");
          await isolated(
            "diff-files",
            "--quiet",
            "--ignore-submodules=none",
            "--no-ext-diff",
            "--no-textconv",
          );
          requireSafe(!(await isolated("ls-files", "--others", "--exclude-standard", "-z")));
        };
        // A crash between writing files and the ref CAS can leave an exact
        // candidate on top of the old HEAD. Only resume that dispatch's own
        // intent, never silently adopt matching local changes as a new commit.
        const pending = NodePath.join(admin, "factory-builder-pending");
        const intent = [revision, tree, identity].join("\n");
        const previous =
          branch === null ? null : await NodeFSP.readFile(pending, "utf8").catch(absent);
        requireSafe(previous === null || previous === intent);
        const clean = await verifyFiles(revision).then(
          () => true,
          () => false,
        );
        if (clean) {
          requireSafe(current === revision && (await head()) === revision);
          for (const file of added)
            requireSafe(!(await NodeFSP.lstat(NodePath.join(cwd, file)).catch(absent)));
          if (branch !== null && previous === null)
            await NodeFSP.writeFile(pending, intent, { flag: "wx", mode: 0o600 });
          await isolated("read-tree", "-m", "-u", revision, tree);
        } else if (branch !== null && current === revision) {
          requireSafe(previous === intent);
        }
        await verifyFiles(tree);
        for (const file of deleted)
          requireSafe(!(await NodeFSP.lstat(NodePath.join(cwd, file)).catch(absent)));
        requireSafe((await head()) === current);
        if (branch !== null) {
          requireSafe((await git("symbolic-ref", "HEAD")).trim() === branch);
          if (current === revision) {
            const commit = (
              await isolated("commit-tree", tree, "-p", revision, "-m", message)
            ).trim();
            await git("update-ref", branch, commit, revision);
          }
          await NodeFSP.copyFile(NodePath.join(dir, "index"), lock);
          await NodeFSP.rename(lock, index);
          locked = false;
          if (current === revision || previous !== null) await NodeFSP.unlink(pending);
        }
      } finally {
        if (locked) await NodeFSP.unlink(lock);
        await NodeFSP.rm(scratch, { recursive: true, force: true });
      }
    },
    catch: () =>
      new AgentTurnTransportError({
        reason: "invalid_input",
        message:
          "Cannot verify this builder patch against its original leased checkout. Reconcile the workspace before retrying.",
      }),
  });
