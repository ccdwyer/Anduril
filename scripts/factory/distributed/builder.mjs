import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const limit = 256 * 1024;
const protectedName =
  /^(?:\.git.*|\.env.*|\.ssh|\.gnupg|\.aws|\.config|\.codex|\.claude|\.npmrc|\.netrc|\.pypirc|\.docker|\.devcontainer|\.kube|\.yarnrc.*|\.vscode|\.idea|\.t3|\.cursor|\.mcp\.json|credentials.*|secrets.*|id_(?:rsa|dsa|ecdsa|ed25519).*|.*\.(?:pem|key|p12|pfx))$/i;
function check(condition) {
  if (!condition) throw new Error("Unsafe or unsupported candidate");
}

async function validateTree(root, signal, dir = root) {
  for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true, encoding: "buffer" })) {
    signal.throwIfAborted();
    const name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(entry.name);
    const file = NodePath.join(dir, name);
    if (dir === root && name === ".git") {
      check(entry.isFile() && (await NodeFSP.lstat(file)).size < 4096);
      continue;
    }
    check(name.toLowerCase() !== ".git");
    if (entry.isDirectory()) await validateTree(root, signal, file);
    else check(entry.isFile() && (await NodeFSP.lstat(file)).nlink === 1);
  }
}

// Detect changes to Git configuration, refs or objects before invoking Git again.
// Reading metadata leaves ctime unchanged, including when a tool runs git status.
async function metadataStamp(metadata, signal) {
  const digest = NodeCrypto.createHash("sha256");
  async function walk(path) {
    signal.throwIfAborted();
    const stat = await NodeFSP.lstat(path, { bigint: true });
    check(stat.isDirectory() || stat.isFile());
    digest.update(
      JSON.stringify([path, String(stat.ino), String(stat.ctimeNs), String(stat.size)]),
    );
    if (stat.isDirectory()) {
      for (const name of (await NodeFSP.readdir(path)).sort())
        await walk(NodePath.join(path, name));
    }
  }
  await walk(metadata);
  return digest.digest("hex");
}

// The agent sees the pinned revision, but only the worktree is inside its write sandbox.
// A separate, pinned index captures all edits including new, non-ignored files.
export async function prepareBuilder(repo, scratch, env, revision, signal, gitPath) {
  const metadata = NodePath.join(scratch, "metadata");
  const pointer = NodePath.join(repo, ".git");
  await NodeFSP.rename(pointer, metadata);
  const gitfile = "gitdir: " + metadata + "\n";
  await NodeFSP.writeFile(pointer, gitfile, { mode: 0o400, flag: "wx" });
  const git = async (...args) => {
    signal.throwIfAborted();
    const { stdout } = await execFile(
      gitPath,
      [
        "--no-replace-objects",
        "--git-dir=" + metadata,
        "--work-tree=" + repo,
        "-c",
        "core.hooksPath=" + NodeOS.devNull,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.quotePath=true",
        ...args,
      ],
      {
        cwd: repo,
        env: { ...env, GIT_INDEX_FILE: NodePath.join(metadata, "candidate.index") },
        signal,
        encoding: "buffer",
        maxBuffer: limit,
        timeout: 30000,
        killSignal: "SIGKILL",
      },
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(stdout);
  };
  await validateTree(repo, signal);
  await git("read-tree", revision);
  const original = await metadataStamp(metadata, signal);
  return async () => {
    check((await metadataStamp(metadata, signal)) === original);
    await validateTree(repo, signal);
    check((await NodeFSP.readFile(pointer, "utf8")) === gitfile);
    check((await git("rev-parse", "HEAD")).trim() === revision);
    await git("add", "-A", "--", ".");
    const diff = ["diff", "--cached", "--no-renames", "--no-ext-diff", "--no-textconv"];
    const files = (await git(...diff, "--raw", "-z", revision, "--")).split("\0");
    check(files.pop() === "" && files.length > 0 && files.length % 2 === 0);
    for (let i = 0; i < files.length; i += 2) {
      const [original, updated] = files[i].slice(1).split(" ");
      check([original, updated].every((mode) => ["000000", "100644", "100755"].includes(mode)));
      for (const part of files[i + 1].split("/")) {
        check(
          part !== "" &&
            part !== "." &&
            part !== ".." &&
            !protectedName.test(part) &&
            !/[\p{Cc}\\:]/u.test(part),
        );
      }
    }
    const patch = await git(
      ...diff,
      "--binary",
      "--full-index",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      revision,
      "--",
    );
    check(patch.startsWith("diff --git ") && !patch.includes("\0"));
    return patch;
  };
}
