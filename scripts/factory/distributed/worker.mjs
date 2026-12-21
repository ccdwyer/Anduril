// Outbound-only trusted checks, reviews and isolated builders. Run under a dedicated OS account on an isolated worker.
// No bearer, lease token, coordinator-supplied command, arguments or environment reach the check.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";

import { prepareBuilder } from "./builder.mjs";
import { runCodexReview, supervisedTool, ToolNotStarted } from "./codex-review.mjs";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node CLI has no Effect runtime.
const platform = process.platform;
// The installer passes the Node.js it found by its stable path (a Homebrew link, not the versioned
// file it points to), so a saved command or service keeps working after Node.js is upgraded.
const installedNode = process.env.FACTORY_WORKER_NODE;
const nodeBinary =
  installedNode && NodePath.isAbsolute(installedNode) && NodeFS.existsSync(installedNode)
    ? installedNode
    : process.execPath;
const windows = platform === "win32";
const hash = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const validText = (value) =>
  typeof value === "string" &&
  value.trim() !== "" &&
  value === value.trim() &&
  value.length <= 1024;
const validId = (value) =>
  validText(value) && value.length <= 512 && value.isWellFormed() && !/[\p{Cc}\s]/u.test(value);
function requireValid(test) {
  if (!test) throw new Error("Invalid worker configuration or response");
}
function descriptor({ projectId, actionId, version, contentSha256 }) {
  requireValid(
    validId(projectId) &&
      validId(actionId) &&
      Number.isSafeInteger(version) &&
      version > 0 &&
      typeof contentSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(contentSha256),
  );
  return { projectId, actionId, version, contentSha256 };
}
const builderAction = "build.codex";
const isAgent = (action) => action.actionId === "review.codex" || action.actionId === builderAction;
function pin(action, model) {
  const base = descriptor(action);
  if (!isAgent(base)) {
    requireValid(model === undefined);
    return base;
  }
  requireValid(
    !windows &&
      base.version === 1 &&
      validText(model) &&
      /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model),
  );
  return { ...base, model };
}

function outside(root, file) {
  const relative = NodePath.relative(root, file);
  return relative.startsWith(".." + NodePath.sep) || NodePath.isAbsolute(relative);
}

async function requirePrivateHome(path) {
  const home = await NodeFSP.lstat(path);
  requireValid(
    home.isDirectory() && (home.mode & 0o077) === 0 && (await NodeFSP.realpath(path)) === path,
  );
}

// Only locally administered manifests can select a mirror. No URLs from a claim.
async function sourceFor(value, repository) {
  if (value === undefined) return { directory: repository };
  if (value === "coordinator") return { snapshot: true };
  requireValid(validText(value) && !/[\x00-\x1f\x7f]/.test(value));
  if (NodePath.isAbsolute(value)) {
    const directory = await NodeFSP.realpath(value);
    requireValid((await NodeFSP.stat(directory)).isDirectory());
    return { directory };
  }
  const url = new URL(value);
  requireValid(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !value.includes("\\") &&
      url.pathname !== "/",
  );
  return { https: url.href };
}

function connection(env) {
  const { FACTORY_COORDINATOR_URL, FACTORY_WORKER_ID: id, FACTORY_WORKER_TOKEN: token } = env;
  const url = new URL(FACTORY_COORDINATOR_URL);
  requireValid(
    url.pathname === "/" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))),
  );
  requireValid(
    validId(id) &&
      !/[\\/]/.test(id) &&
      id !== "." &&
      id !== ".." &&
      // Enrollment tokens include the base64url-encoded UTF-8 worker ID.
      typeof token === "string" &&
      /^[!-~]{1,4096}$/.test(token),
  );
  return {
    base: url.origin + "/api/factory/workers/" + encodeURIComponent(id) + "/jobs/",
    workerId: id,
    token,
  };
}

export async function configuration(env, projectId, signal, managedBuilder = false) {
  const coordinator = connection(env);
  const manifest = env.FACTORY_WORKER_MANIFEST;
  requireValid(NodePath.isAbsolute(manifest));
  const { actions } = JSON.parse(await NodeFSP.readFile(manifest, "utf8"));
  requireValid(Array.isArray(actions) && actions.length > 0 && actions.length <= 256);
  if (projectId !== undefined && !actions.every((action) => action?.projectId === projectId))
    throw new SetupFailure(
      "The local manifest must contain only actions for the selected project.",
    );
  // A process that can read provider credentials must never execute ordinary checks
  // or receive prompts for a second project.
  if (actions.some(isAgent)) {
    requireValid(actions.length === 1);
  }
  const installed = new Map();
  for (const action of actions) {
    const name = JSON.stringify(pin(action, action.model));
    requireValid(
      !installed.has(name) &&
        NodePath.isAbsolute(action.repository) &&
        NodePath.isAbsolute(action.executable),
    );
    const repository = await NodeFSP.realpath(action.repository);
    // Managed builders check the pin on pull so an update during a restart can still be reported.
    const managed = action.actionId === builderAction && managedBuilder;
    const executable = managed
      ? action.executable
      : await NodeFSP.realpath(action.executable).catch((cause) => {
          throw new SetupFailure(
            "The approved executable is missing. Check its path in the worker manifest.",
            { cause },
          );
        });
    requireValid((await NodeFSP.stat(repository)).isDirectory() && outside(repository, executable));
    const source = await sourceFor(action.syncFrom, repository);
    if (source.directory) requireValid(outside(source.directory, executable));
    const entry = { repository, executable, source, contentSha256: action.contentSha256 };
    if (isAgent(action)) {
      requireValid(NodePath.isAbsolute(action.codexHome));
      const codexHome = managed ? action.codexHome : await NodeFSP.realpath(action.codexHome);
      if (!managed) await requirePrivateHome(codexHome);
      for (const dir of [repository, source.directory]) {
        if (dir) requireValid(outside(dir, codexHome) && outside(codexHome, dir));
      }
      installed.set(name, { ...entry, model: action.model, codexHome });
    } else {
      requireValid(action.codexHome === undefined);
      installed.set(name, entry);
    }
  }
  if (projectId !== undefined && !(managedBuilder && actions[0]?.actionId === builderAction)) {
    for (const action of installed.values()) {
      await stageExecutable(action, null, signal).catch(() => {
        throw new SetupFailure(
          "Check the executable permission and SHA-256 of the installed tool against the approved manifest. No jobs were requested.",
        );
      });
    }
  }
  return {
    ...coordinator,
    actions: actions.map((action) => pin(action, action.model)),
    installed,
  };
}

class Revoked extends Error {
  constructor() {
    super("Worker removed. Access revoked.");
  }
}
class Unavailable extends Error {}
class TransientDeliveryError extends Unavailable {
  constructor(retryAfterMs = 0) {
    super();
    this.retryAfterMs = retryAfterMs;
  }
}
class LeaseExpired extends Unavailable {}
class SnapshotUnavailable extends Unavailable {}
const snapshotAdvice = {
  snapshot_integrity: "The project snapshot failed its integrity check.",
  snapshot_too_large: "The project snapshot would check out more than 256 MiB.",
  snapshot_missing: "The coordinator has no snapshot for this job.",
};
// A snapshot this worker refused. It is reported to the coordinator and never run.
class SnapshotRejected extends SnapshotUnavailable {
  constructor(reason, detail = "") {
    super(
      snapshotAdvice[reason] +
        detail +
        " Nothing ran. The coordinator marks the job indeterminate for the server owner.",
    );
    this.reason = reason;
  }
}
const checkAdvice = {
  check_changed: "Its file on this computer is missing, changed or cannot be read.",
  source_unavailable:
    "This computer could not get that version of the project. Check Git, access to the repository and free disk space.",
  source_refused:
    "That version of the project contains a special file, or a link that does not lead to something inside it. A worker does not run those.",
  worker_problem:
    "This computer could not prepare it. Check free disk space and permissions. It may also have taken too long.",
  check_not_started:
    "This computer could not start it. The program its first line names may be missing, or the file is for another kind of computer.",
  check_tool_missing:
    "It stopped because a program it needs was not found or could not be run, on this computer or in the project.",
};
// Says nothing about the code under check, so the coordinator gets no verdict.
class CheckNotRun extends Unavailable {
  constructor(reason, actionId, program) {
    super(
      "Check " +
        JSON.stringify(actionId) +
        " did not run. " +
        checkAdvice[reason] +
        (program ? " Program: " + program + "." : ""),
    );
    this.report = { reason, ...(program ? { program } : {}) };
  }
}

const programName = (path) => /(?:^|\/)([a-zA-Z0-9][a-zA-Z0-9._+@-]{0,63})$/.exec(path ?? "")?.[1];
async function interpreterOf(file) {
  const handle = await NodeFSP.open(file).catch(() => null);
  if (!handle) return;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(256), 0, 256, 0);
    return programName(/^#!\s*(\S+)/.exec(buffer.toString("latin1", 0, bytesRead))?.[1]);
  } finally {
    await handle.close();
  }
}
// How sh, bash, dash, zsh and env name the program behind exit code 126 or 127. Tools print
// similar lines about files, so only a shell's own last line counts. On Linux, env names itself by
// the path it was started with, and the env of newer Ubuntu versions adds a hint after its error.
export function missingProgram(stderr) {
  const lines = stderr.toString("utf8").trimEnd().split("\n");
  if (/^(?:\/[^\s:]+\/)?env: use -\[v\]S to pass options in shebang lines$/.test(lines.at(-1)))
    lines.pop();
  const line = lines.at(-1) ?? "";
  if (line.length > 300) return;
  return programName(
    (
      /command not found: (\S+)$/.exec(line) ??
      /^.+:\d+: (?:permission denied|no such file or directory): (\S+)$/.exec(line) ??
      /: ([^\s:]+): command not found$/.exec(line) ??
      /^(?:(?:\/[^\s:]+\/)?env|.+: (?:line )?\d+): [‘'"]?([^\s:‘’'"]+)[’'"]?: (?:not found|No such file or directory|Permission denied|cannot execute.*)$/.exec(
        line,
      )
    )?.[1],
  );
}
const maxPackBytes = 16 * 1024 * 1024;
// 16x the transfer cap: room for ordinary source compression at the 16 MiB limit,
// far below what a deflate bomb of that size expands to (about 1000x).
const maxCheckoutBytes = 256 * 1024 * 1024;

async function post(config, operation, body, signal, headers = {}) {
  const response = await fetch(config.base + operation, {
    method: "POST",
    // Surface redirects as denials, never as retryable network failures.
    redirect: "manual",
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(operation === "snapshot" || operation === "script" ? 60000 : 5000),
    ]),
    headers: {
      ...headers,
      authorization: "Bearer " + config.token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  }).catch(() => {
    throw new TransientDeliveryError();
  });
  if (operation === "pull" && response.status === 204) return null;
  if (operation === "setup" && response.status === 409)
    throw new NotReady(
      await response.json().then(
        (refusal) => refusal?.reason,
        () => undefined,
      ),
    );
  if (response.status !== 200) {
    // A disconnected error body cannot change the status we already received.
    await response.body?.cancel().catch(() => {});
    if (operation === "snapshot" && response.status === 404)
      throw new SnapshotRejected("snapshot_missing");
    if (response.status === 401 && response.headers.get("x-factory-worker-wipe") === "requested")
      throw new Revoked();
    if (response.status === 401) throw new Rejected();
    if ([502, 503, 504].includes(response.status)) {
      const after = response.headers.get("retry-after");
      if (after === null) throw new TransientDeliveryError();
      // Startup asks for one second. Respect longer throttles outside our normal retry window.
      if (/^\d+$/.test(after) && Number(after) <= 3)
        throw new TransientDeliveryError(Number(after) * 1000);
      throw new Unavailable("The coordinator asked the worker to wait. Delivery stopped.");
    }
    if (response.status === 409 || response.status === 429 || response.status >= 500)
      throw new Unavailable(
        "The coordinator refused " + operation + " (HTTP " + response.status + ").",
      );
    throw Object.assign(new Error("Coordinator denied worker operation"), {
      status: response.status,
    });
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      // JSON escaping can expand a 32,000-character prompt sixfold.
      requireValid(
        size <=
          (operation === "snapshot" || operation === "script"
            ? 23 * 1024 * 1024
            : operation === "pull"
              ? 256 * 1024
              : 65536),
      );
      chunks.push(chunk);
    }
  } catch (error) {
    // A fetch can fail after headers have arrived. Keep size and format
    // violations fatal even when the coordinator is otherwise reachable.
    if (error instanceof TypeError || error instanceof DOMException)
      throw new TransientDeliveryError();
    throw error;
  }
  const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  requireValid(result && typeof result === "object");
  return result;
}

// Never replay a pull. Lease-fenced requests replay the same body until the lease
// would expire, so the coordinator records each outcome at most once.
async function deliver(config, operation, body, signal, remaining = () => Infinity) {
  requireValid(["finish", "snapshot", "renew", "abandon"].includes(operation));
  let reportedDelay = false;
  const patient = remaining() !== Infinity;
  const delays = patient ? [250, 750, 1500, 3000] : [250, 750];
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    if (remaining() <= 0) throw new LeaseExpired();
    try {
      const sentAt = performance.now();
      const reply = await post(config, operation, body, signal);
      return operation === "renew" ? { reply, sentAt } : reply;
    } catch (error) {
      const backoff = patient ? delays[Math.min(attempt, delays.length - 1)] : delays[attempt];
      if (!(error instanceof TransientDeliveryError) || backoff === undefined) throw error;
      const delay = Math.max(backoff, error.retryAfterMs);
      // Only snapshot transfers have a concurrent heartbeat. Its expiry signal
      // follows renewals, so keep the full server delay across a lease change.
      const wait = operation === "snapshot" ? delay : Math.min(delay, remaining());
      if (!reportedDelay && error.retryAfterMs > 0) {
        reportedDelay = true;
        console.error(
          "The coordinator is temporarily unavailable. The worker will keep trying until the lease expires.",
        );
      }
      await NodeTimersPromises.setTimeout(wait, undefined, { signal });
      if (wait < delay || remaining() <= 0) throw new LeaseExpired();
    }
  }
}

// The pack must be canonical, index with every object hash verified, contain the pinned
// revision's whole tree, and stay under the checkout cap before anything is written out.
async function receiveSnapshot(pack, repo, revision, scratch, env, signal, gitPath) {
  if (typeof pack !== "string") throw new SnapshotRejected("snapshot_integrity");
  if (pack.length > 4 * Math.ceil(maxPackBytes / 3))
    throw new SnapshotRejected("snapshot_too_large");
  const bytes = Buffer.from(pack, "base64");
  if (bytes.toString("base64") !== pack || bytes.subarray(0, 4).toString("ascii") !== "PACK")
    throw new SnapshotRejected("snapshot_integrity");
  const indexed = await execute(
    gitPath,
    ["-C", repo, "index-pack", "--stdin", "--fsck-objects"],
    scratch,
    env,
    signal,
    bytes,
  );
  if (!indexed.ok) throw new SnapshotRejected("snapshot_integrity");
  await NodeFSP.writeFile(NodePath.join(repo, ".git", "shallow"), revision + "\n", {
    flag: "wx",
  });
  // On a disk that ignores case, paths differing only in case check out as one file.
  const fold = await NodeFSP.access(NodePath.join(repo, ".git", "CONFIG")).then(
    () => true,
    () => false,
  );
  const tree = await checkoutBytes(repo, revision, env, signal, fold, gitPath);
  if (tree === null) throw new SnapshotRejected("snapshot_integrity");
  if (tree.size > maxCheckoutBytes) throw new SnapshotRejected("snapshot_too_large");
  if (tree.collision)
    throw new SnapshotRejected(
      "snapshot_integrity",
      ` The paths ${tree.collision.map((path) => JSON.stringify(path)).join(" and ")} differ only in letter case, and this worker's disk ignores case.`,
    );
}

// Sums the blob sizes a checkout would write, stopping once past the cap. Null if the tree
// is incomplete or holds anything but files, which the coordinator never packs.
function checkoutBytes(repo, revision, env, signal, fold, gitPath) {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      gitPath,
      ["-C", repo, "ls-tree", "-r", "-l", "-z", revision],
      {
        env,
        signal,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        shell: false,
      },
    );
    let total = 0;
    let invalid = false;
    let pending = Buffer.alloc(0);
    let collision;
    const seen = new Map();
    child.stdout.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (let end; !invalid && total <= maxCheckoutBytes && (end = pending.indexOf(0)) !== -1;) {
        const record = pending.subarray(0, end);
        pending = pending.subarray(end + 1);
        const tab = record.indexOf(9);
        const [, type, , size] = record.subarray(0, tab).toString("latin1").split(/ +/);
        if (type !== "blob" || !/^\d+$/.test(size)) invalid = true;
        else total += Number(size);
        if (fold && !invalid && !collision) {
          const path = record.subarray(tab + 1).toString("utf8");
          const key = path.normalize("NFC").toLowerCase();
          const other = seen.get(key);
          if (other === undefined) seen.set(key, path);
          else collision = [other, path];
        }
      }
      if (invalid || total > maxCheckoutBytes || pending.length > 65536) child.kill();
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (invalid || pending.length > 65536) resolve(null);
      else if (total > maxCheckoutBytes || code === 0) resolve({ size: total, collision });
      else resolve(null);
    });
  });
}

// Checks have no write access to the source tree by default. Their scratch area is separate.
class SourceRefused extends Error {}
const deadLink = ["ENOENT", "ENOTDIR", "ELOOP"];
async function readOnlyTree(dir, root, signal) {
  for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true })) {
    signal.throwIfAborted();
    const file = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) await readOnlyTree(file, root, signal);
    else if (entry.isSymbolicLink()) {
      const target = await NodeFSP.realpath(file).catch((error) => {
        if (deadLink.includes(error.code)) throw new SourceRefused();
        throw error;
      });
      if (!target.startsWith(root + NodePath.sep)) throw new SourceRefused();
    } else {
      if (!entry.isFile()) throw new SourceRefused();
      await NodeFSP.chmod(file, (await NodeFSP.stat(file)).mode & 0o111 ? 0o500 : 0o400);
    }
  }
  await NodeFSP.chmod(dir, 0o500);
}

async function restoreDirectories(dir) {
  await NodeFSP.chmod(dir, 0o700);
  for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await restoreDirectories(NodePath.join(dir, entry.name));
  }
}

function execute(file, args, cwd, env, signal, input) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(file, args, {
      cwd,
      env,
      stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
      detached: !windows,
      windowsHide: true,
      shell: false,
    });
    const digest = NodeCrypto.createHash("sha256");
    let size = 0;
    let stopped = false;
    const stop = () => {
      if (stopped || !child.pid) return;
      stopped = true;
      if (windows) {
        NodeChildProcess.spawnSync(
          NodePath.join(env.SystemRoot, "System32", "taskkill.exe"),
          ["/PID", String(child.pid), "/T", "/F"],
          { env, stdio: "ignore", timeout: 3000 },
        );
        child.kill("SIGKILL");
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") child.kill("SIGKILL");
        }
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    if (input) {
      child.stdin.on("error", stop);
      child.stdin.end(input);
    }
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (bytes) => {
        size += bytes.length;
        if (size > 65536) stop();
        else if (stream === child.stdout) digest.update(bytes);
      });
      stream.on("error", stop);
    }
    child.once("error", reject);
    if (!windows)
      child.once("exit", () => {
        // Reap any background processes the trusted check forgot to wait for.
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          /* group exited */
        }
      });
    child.once("close", (code) => {
      signal.removeEventListener("abort", stop);
      if (stopped || signal.aborted) reject(new Error("Check interrupted"));
      else resolve({ ok: code === 0, exitCode: code, outputSha256: digest.digest("hex") });
    });
  });
}

function workerGit(env) {
  for (const dir of env.PATH.split(NodePath.delimiter)) {
    if (!NodePath.isAbsolute(dir)) continue;
    const file = NodePath.join(dir, windows ? "git.exe" : "git");
    try {
      NodeFS.accessSync(file, NodeFS.constants.X_OK);
      if (NodeFS.statSync(file).isFile()) return NodeFS.realpathSync(file);
    } catch {
      continue;
    }
  }
  throw new Error("Git is not installed in a worker tool folder.");
}

function environment(home) {
  const base = windows
    ? [
        NodePath.join(process.env.SystemRoot, "System32"),
        NodePath.join(process.env.ProgramFiles, "Git", "cmd"),
      ]
    : ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/opt/homebrew/bin", "/usr/local/bin"];
  return {
    PATH: [...base, NodePath.dirname(process.execPath)].join(NodePath.delimiter),
    HOME: home,
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    ...(windows ? { SystemRoot: process.env.SystemRoot, USERPROFILE: home } : {}),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NodeOS.devNull,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_OPTIONAL_LOCKS: "0",
    LANG: "C",
    CI: "1",
  };
}

class InvalidPin extends Error {}

// Hash exactly the staged bytes. Native Codex distributions can exceed 250 MiB.
async function stageExecutable(action, file, signal) {
  const limit = (action.codexHome ? 512 : 16) * 1024 * 1024;
  const stats = await NodeFSP.lstat(action.executable);
  requireValid(stats.isFile() && stats.size <= limit);
  await NodeFSP.access(action.executable, NodeFSP.constants.X_OK);
  const digest = NodeCrypto.createHash("sha256");
  let size = 0;
  await NodeStreamPromises.pipeline(
    NodeFS.createReadStream(action.executable),
    async function* (chunks) {
      for await (const bytes of chunks) {
        size += bytes.length;
        requireValid(size <= limit);
        digest.update(bytes);
        yield bytes;
      }
    },
    file === null
      ? NodeFS.createWriteStream(NodeOS.devNull)
      : NodeFS.createWriteStream(file, { flags: "wx", mode: 0o500 }),
    { signal },
  );
  if (digest.digest("hex") !== action.contentSha256)
    throw new InvalidPin("Invalid worker configuration or response");
}

async function verifyAbsent(path) {
  requireValid(
    !(await NodeFSP.lstat(path).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    })),
  );
}

async function wipeScratch(scratch) {
  await restoreDirectories(scratch);
  await NodeFSP.rm(scratch, { recursive: true, force: true, maxRetries: 2 });
  await verifyAbsent(scratch);
}

export async function runCheck(config, job, signal, review, owner, remaining) {
  if (config.scratchDirectory) {
    await NodeFSP.mkdir(config.scratchDirectory, { recursive: true, mode: 0o700 });
    await privatePath(config.scratchDirectory, true);
  }
  const scratch = await NodeFSP.mkdtemp(
    NodePath.join(
      await NodeFSP.realpath(config.scratchDirectory ?? NodeOS.tmpdir()),
      "factory-check-",
    ),
  ).catch((error) => {
    throw isAgent(job) ? error : new CheckNotRun("worker_problem", job.actionId);
  });
  // Why a check has no verdict, until it is running. Agents always report a failure instead:
  // the coordinator would take a missing verdict to mean that nothing was charged.
  let notRun = "worker_problem";
  let deadline;
  try {
    if (isAgent(job)) {
      requireValid(
        typeof review?.prompt === "string" &&
          review.prompt.length <= 32_000 &&
          review.prompt.isWellFormed() &&
          review.prompt.trim().length > 0,
      );
    } else requireValid(review === undefined);
    const action = config.installed.get(JSON.stringify(pin(job, review?.model)));
    if (!action) notRun = "check_changed";
    requireValid(
      action &&
        typeof job.revision === "string" &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(job.revision),
    );
    requireValid(Number.isSafeInteger(job.timeoutMs) && job.timeoutMs > 0);
    deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.min(job.timeoutMs, 900000))]);
    const home = NodePath.join(scratch, "home");
    const repo = NodePath.join(scratch, "checkout");
    const check = NodePath.join(
      scratch,
      action.codexHome ? "codex" : windows ? "check.exe" : "check",
    );
    await NodeFSP.mkdir(home, { mode: 0o700 });
    await stageExecutable(action, check, deadline).catch((error) => {
      // Any other system error is about the copy, such as a full disk.
      if (!error.syscall || error.path === action.executable) notRun = "check_changed";
      throw error;
    });
    notRun = "source_unavailable";
    const env = environment(home);
    const gitPath = workerGit(env);
    const git = async (...args) => {
      const result = await execute(
        gitPath,
        ["-c", "core.hooksPath=" + NodeOS.devNull, "-c", "core.autocrlf=false", ...args],
        scratch,
        env,
        deadline,
      );
      requireValid(result.ok);
      return result.outputSha256;
    };
    await git(
      "init",
      "-q",
      "--template=",
      "--object-format=" + (job.revision.length === 40 ? "sha1" : "sha256"),
      repo,
    );
    const { source } = action;
    if (source.snapshot) {
      requireValid(owner?.jobId === job.jobId && validText(owner.leaseToken));
      // A snapshot that never arrives says nothing about the check, so it must not become a verdict.
      const { pack } = await deliver(config, "snapshot", owner, deadline, remaining).catch(
        (error) => {
          throw error instanceof Revoked || error instanceof SnapshotUnavailable
            ? error
            : new SnapshotUnavailable();
        },
      );
      await receiveSnapshot(pack, repo, job.revision, scratch, env, deadline, gitPath);
    } else {
      const fetched = await execute(
        gitPath,
        [
          "-C",
          repo,
          "-c",
          "core.hooksPath=" + NodeOS.devNull,
          "-c",
          "http.followRedirects=false",
          "-c",
          "fetch.fsckObjects=true",
          "-c",
          "credential.helper=",
          "fetch",
          "--quiet",
          "--no-tags",
          "--depth=1",
          "--no-recurse-submodules",
          "--no-write-fetch-head",
          source.https ?? NodeURL.pathToFileURL(source.directory).href,
          job.revision,
        ],
        scratch,
        source.https ? { ...env, GIT_ALLOW_PROTOCOL: "https" } : env,
        deadline,
      );
      requireValid(fetched.ok);
    }
    const checkout = async () => {
      await git("-C", repo, "checkout", "--quiet", "--detach", job.revision);
      requireValid((await git("-C", repo, "rev-parse", "HEAD")) === hash(job.revision + "\n"));
    };
    await (source.snapshot
      ? checkout().catch((error) => {
          throw deadline.aborted ? error : new SnapshotRejected("snapshot_integrity");
        })
      : checkout());
    const builder = job.actionId === builderAction;
    const collect = builder
      ? await prepareBuilder(repo, scratch, env, job.revision, deadline, gitPath)
      : null;
    notRun = "worker_problem";
    if (!builder) await readOnlyTree(repo, repo, deadline);
    if (remaining?.() <= 0) throw new LeaseExpired();
    if (action.codexHome) {
      await requirePrivateHome(action.codexHome);
      const receipt = await runCodexReview({
        builder,
        guard: config.guard,
        executable: check,
        model: action.model,
        codexHome: action.codexHome,
        prompt: review.prompt,
        repo,
        env,
        signal: deadline,
      });
      if (!receipt.ok || !collect) return receipt;
      return { ...receipt, review: { ...receipt.review, patch: await collect() } };
    }
    deadline.throwIfAborted();
    notRun = undefined;
    const run = windows
      ? execute(check, [], repo, env, deadline)
      : supervisedTool({
          file: check,
          args: [],
          cwd: repo,
          env,
          signal: deadline,
          limit: 65536,
          guard: config.guard,
        }).then(({ code, stdout, stderr }) => ({
          ok: code === 0,
          exitCode: code,
          outputSha256: hash(stdout),
          program: code === 126 || code === 127 ? missingProgram(stderr) : undefined,
        }));
    const { program, ...receipt } = await run.catch(async (error) => {
      if (error instanceof ToolNotStarted || error.syscall?.startsWith("spawn"))
        throw new CheckNotRun("check_not_started", job.actionId, await interpreterOf(check));
      throw error;
    });
    if (receipt.exitCode === 126 || receipt.exitCode === 127)
      throw new CheckNotRun("check_tool_missing", job.actionId, program);
    return receipt;
  } catch (error) {
    if (
      error instanceof Revoked ||
      error instanceof SnapshotUnavailable ||
      error instanceof CheckNotRun
    )
      throw error;
    if (notRun && !isAgent(job)) {
      if (error instanceof SourceRefused) notRun = "source_refused";
      else if (deadline?.aborted) notRun = "worker_problem";
      throw new CheckNotRun(notRun, job.actionId);
    }
    return { ok: false, exitCode: null, outputSha256: hash("") };
  } finally {
    // A failed wipe must never produce a successful receipt or reuse this worker.
    await wipeScratch(scratch);
  }
}

const loginChecks = new WeakMap();
const identity = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
const statOf = (file) => NodeFSP.lstat(file, { bigint: true });

function requiredPath(error) {
  if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) throw new InvalidPin();
  throw error;
}

async function authIdentity(home) {
  const stat = await statOf(home).catch(requiredPath);
  if (!stat.isDirectory() || (stat.mode & 0o077n) !== 0n || (await NodeFSP.realpath(home)) !== home)
    throw new InvalidPin();
  const auth = await statOf(NodePath.join(home, "auth.json")).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  return identity(stat) + "/" + (auth ? identity(auth) : "");
}

export async function closeBuilderCheck(config) {
  const cached = loginChecks.get(config);
  loginChecks.delete(config);
  if (cached?.scratch) await NodeFSP.rm(cached.scratch, { recursive: true, force: true });
}

async function builderHeaders(config, signal) {
  const [pin] = config.actions;
  if (pin?.actionId !== builderAction || config.actions.length !== 1) return {};
  const action = config.installed.get(JSON.stringify(pin));
  const cache = loginChecks.get(config) ?? { status: "retry", until: 0 };
  loginChecks.set(config, cache);
  const now = performance.now();
  try {
    const rejected = cache.rejected;
    cache.rejected = undefined;
    const source = await statOf(action.executable).catch(requiredPath);
    if (!source.isFile() || source.size > 512n * 1024n * 1024n || !(source.mode & 0o111n))
      throw new InvalidPin();
    const binary = identity(source);
    if (rejected === binary) {
      cache.rejected = binary;
      return { "x-factory-builder": "setup" };
    }
    const auth = await authIdentity(action.codexHome);
    if (cache.retryBinary === binary && now < cache.until)
      return { "x-factory-builder": cache.status };
    cache.retryBinary = undefined;
    if (cache.binary !== binary || cache.auth !== auth || now >= cache.until) {
      const staged =
        cache.file &&
        (await statOf(cache.file)
          .then(identity)
          .catch((error) => {
            if (error.code !== "ENOENT") throw error;
          }));
      if (cache.binary !== binary || !staged || staged !== cache.staged) {
        cache.scratch ??= await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "factory-login-"));
        const file = NodePath.join(cache.scratch, "codex");
        cache.file = undefined;
        await NodeFSP.rm(file, { force: true });
        await stageExecutable(action, file, signal).catch(async (error) => {
          if (error instanceof InvalidPin) cache.rejected = binary;
          else cache.retryBinary = binary;
          await NodeFSP.rm(file, { force: true });
          if (error.code === "ENOENT") cache.scratch = undefined;
          throw error;
        });
        cache.staged = identity(await statOf(file));
        cache.binary = binary;
        cache.file = file;
      }
      cache.auth = auth;
      const result = await supervisedTool({
        file: cache.file,
        args: ["login", "status"],
        cwd: cache.scratch,
        env: { ...environment(cache.scratch), CODEX_HOME: action.codexHome },
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        limit: 16384,
        guard: config.guard,
      });
      cache.status = result.code !== 0 ? "login" : action.source.snapshot ? "snapshot" : "local";
      cache.auth = await authIdentity(action.codexHome);
      cache.until = now + 15 * 60_000;
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof InvalidPin) {
      cache.status = "setup";
      cache.until = 0;
    } else {
      cache.until = now + 30_000;
    }
  }
  return { "x-factory-builder": cache.status };
}

export async function once(config, signal, onCheckIn) {
  const headers = await builderHeaders(config, signal);
  if (config.repairProfile && ["login", "setup"].includes(headers["x-factory-builder"])) {
    headers["x-factory-builder-profile"] = config.repairProfile;
    if (headers["x-factory-builder"] === "setup" && loginChecks.get(config)?.rejected)
      headers["x-factory-builder-updated"] = "1";
  }
  const started = performance.now();
  const claim = await post(config, "pull", { actions: config.actions }, signal, headers);
  onCheckIn?.();
  if (!claim) return false;
  const { job, leaseToken } = claim;
  requireValid(validText(job?.jobId) && validText(leaseToken));
  const owner = { jobId: job.jobId, leaseToken };
  const lost = new AbortController();
  const life = AbortSignal.any([signal, lost.signal]);
  let remaining = () => Infinity;
  let expiryTimer;
  function extend(message, sentAt) {
    requireValid(Number.isSafeInteger(message.leaseUntilMs));
    if (remaining() <= 0) throw new LeaseExpired();
    // Charge the whole round trip against the database lease, independent of host clock skew.
    if (message.leaseDurationMs === undefined) {
      remaining = () => message.leaseUntilMs - Date.now();
    } else {
      requireValid(
        Number.isSafeInteger(message.leaseDurationMs) && message.leaseDurationMs <= 30_000,
      );
      const deadline = sentAt + message.leaseDurationMs;
      remaining = () => deadline - performance.now();
    }
    const delay = remaining();
    if (delay <= 0) throw new LeaseExpired();
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(() => lost.abort(new LeaseExpired()), Math.min(delay, 30000));
  }
  const done = new AbortController();
  try {
    extend(claim, started);
    const renew = async () => {
      const { reply: renewal, sentAt } = await deliver(config, "renew", owner, life, remaining);
      life.throwIfAborted();
      extend(renewal, sentAt);
    };
    await renew();
    const heartbeat = (async () => {
      while (!done.signal.aborted) {
        await NodeTimersPromises.setTimeout(
          Math.max(25, Math.min(5000, Math.floor(remaining() / 3))),
          undefined,
          { signal: done.signal },
        ).catch(() => {});
        if (!done.signal.aborted) await renew();
      }
    })().catch((error) => {
      lost.abort(error);
    });
    let receipt;
    let rejected;
    try {
      receipt = await runCheck(config, job, life, claim.review, owner, () => remaining()).catch(
        (error) => {
          if (!(error instanceof SnapshotRejected || error instanceof CheckNotRun)) throw error;
          rejected = error;
        },
      );
    } finally {
      if (!receipt?.ok && loginChecks.has(config)) loginChecks.get(config).until = 0;
      done.abort();
      await heartbeat;
    }
    if (rejected) {
      const report = rejected.report ?? { reason: rejected.reason };
      const result = await deliver(
        config,
        "abandon",
        { ...owner, ...report },
        life,
        remaining,
      ).catch((error) => {
        // A coordinator from before these reasons refuses the message and keeps the lease.
        if (!(rejected instanceof CheckNotRun) || error.status !== 400) throw error;
        const receipt = { ok: false, exitCode: null, outputSha256: hash("") };
        return deliver(config, "finish", { ...owner, receipt }, life, remaining);
      });
      requireValid(result.accepted === true);
      console.error(rejected.message);
      return true;
    }
    const result = await deliver(config, "finish", { ...owner, receipt }, life, remaining);
    requireValid(result.accepted === true);
    return true;
  } catch (error) {
    const cause = lost.signal.reason ?? error;
    if (cause instanceof LeaseExpired)
      throw new Unavailable(
        "The lease for job " +
          job.jobId +
          " ended before the worker could confirm a result. Check the job on the coordinator.",
      );
    throw cause;
  } finally {
    clearTimeout(expiryTimer);
  }
}

class SetupFailure extends Error {}

export function requireNode(version = process.versions.node) {
  if (Number(version.split(".")[0]) < 20)
    throw new SetupFailure(
      "Node.js 20 or later is required; this machine has " +
        version +
        ". Install a current Node.js LTS, then run the same command again.",
    );
}

// Jobs run Git from the fixed PATH in environment(), not the caller's shell PATH.
export async function requireGit(env = environment(NodeOS.tmpdir())) {
  const result = await Promise.resolve()
    .then(() =>
      execute(workerGit(env), ["--version"], NodeOS.tmpdir(), env, AbortSignal.timeout(15_000)),
    )
    .catch(() => null);
  if (result?.ok) return;
  throw new SetupFailure(
    (windows
      ? "Git is not installed. Install Git for Windows in its default location"
      : platform === "darwin"
        ? "Git is not ready. Run xcode-select --install, or install Git with Homebrew"
        : "Git is not installed. Install it with the system package manager") +
      ", then run the same command again.",
  );
}
const notReady = {
  no_routes:
    "This server has no remote check for this project yet. In Connections → Workers, ask the server owner to choose Add a check, then run this command again.",
  invalid_routes:
    "The server’s ANDURIL_FACTORY_REMOTE_CHECKS setting is invalid. Correct it and restart the server.",
  not_registered:
    "This project’s check is not registered yet. Register it in Connections → Workers.",
  missing_capability:
    "This worker has none of the capabilities this project’s checks need. Remove this worker in Connections → Workers and add it again with a capability the checks need.",
};
class NotReady extends SetupFailure {
  constructor(reason) {
    super(
      reason === "missing_capability"
        ? notReady.missing_capability + " Your setup code was not used."
        : (notReady[reason] ??
            "This server cannot use this worker yet. Check the project’s remote check in Connections → Workers.") +
            " Your setup code was not used. Run this same command again before it expires, or get a new one in Connections → Workers.",
    );
  }
}
class Rejected extends SetupFailure {
  constructor() {
    super(
      "The coordinator no longer accepts this worker's credential. It expires after 30 days without a check-in. Add the worker again in Connections → Workers.",
    );
  }
}

async function privatePath(path, directory) {
  const info = await NodeFSP.lstat(path);
  if (
    !(directory ? info.isDirectory() : info.isFile()) ||
    (!windows && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid()))
  ) {
    throw new SetupFailure(
      "Keep the worker profile private to this account. Check ~/.anduril-workers permissions.",
    );
  }
}

function workerIdentity(id, hostName) {
  return validText(hostName) ? id + " (" + JSON.stringify(hostName) + ")" : id;
}

const needsCheckout =
  "This check runs on the worker’s own copy of the project, and this command does not say where that copy is. The easiest fix: the server owner turns on Send this server’s snapshot of each revision for this check in Connections → Workers. Then run this same command again. Or add --checkout followed by the project folder on this computer to the end of the command.";

// The owner registered and pinned each offered check, and pasting the owner's command is the
// approval. Snapshot checks install the registered bytes; others the same bytes from a checkout.
async function installChecks(settings, target, signal) {
  const { projectId } = settings;
  console.log("Setting up worker " + workerIdentity(settings.FACTORY_WORKER_ID, settings.hostName));
  const config = connection(settings);
  const { checks, reason } = await post(config, "manifest", { projectId }, signal);
  requireValid(Array.isArray(checks) && checks.length <= 256);
  if (!checks.length) {
    throw new SetupFailure(
      reason === "missing_capability"
        ? notReady.missing_capability
        : (notReady[reason] ?? notReady.no_routes) + " Then run this same command again.",
    );
  }
  const repository =
    settings.repository === undefined
      ? undefined
      : await NodeFSP.realpath(settings.repository).catch(() => {
          throw new SetupFailure(
            "Could not open the project folder " +
              JSON.stringify(settings.repository) +
              ". Check the folder after --checkout, then run the same command again.",
          );
        });
  if (repository) requireValid(outside(repository, target));
  const staging = await NodeFSP.mkdtemp(target + "-");
  try {
    const actions = [];
    const problems = new Set();
    for (const check of checks) {
      const action = descriptor(check);
      requireValid(
        action.projectId === projectId &&
          !isAgent(action) &&
          validText(check.scriptRelPath) &&
          !NodePath.isAbsolute(check.scriptRelPath),
      );
      const name = actions.length ? "check-" + (actions.length + 1) : "check";
      const staged = NodePath.join(staging, name);
      const executable = NodePath.join(target, name);
      if (check.syncFromCoordinator === true) {
        const reply = await post(config, "script", action, signal).catch((error) => {
          if (error instanceof Revoked || error instanceof Rejected) throw error;
          return null;
        });
        const bytes =
          typeof reply?.script === "string" ? Buffer.from(reply.script, "base64") : null;
        if (!bytes || hash(bytes) !== action.contentSha256) {
          problems.add(
            "The server could not send the registered script for " +
              JSON.stringify(action.actionId) +
              ". Register the check again in Connections → Workers, then run this same command again.",
          );
          continue;
        }
        await NodeFSP.writeFile(staged, bytes, { flag: "wx", mode: 0o500 });
        await NodeFSP.mkdir(NodePath.join(staging, "checkout"), { recursive: true, mode: 0o700 });
        actions.push({
          ...action,
          repository: NodePath.join(target, "checkout"),
          executable,
          syncFrom: "coordinator",
        });
        continue;
      }
      if (!repository) {
        problems.add(needsCheckout);
        continue;
      }
      const source = NodePath.resolve(repository, check.scriptRelPath);
      requireValid(!outside(repository, source) && source !== repository);
      const regular =
        (await NodeFSP.realpath(source).catch(() => null)) === source &&
        (await NodeFSP.lstat(source).catch(() => null))?.isFile();
      const installed =
        regular &&
        (await stageExecutable({ ...action, executable: source }, staged, signal).then(
          () => true,
          () => {
            signal.throwIfAborted();
            return false;
          },
        ));
      if (!installed) {
        problems.add(
          "The project folder on this computer does not have the registered version of " +
            JSON.stringify(check.scriptRelPath) +
            ". Update the folder to the latest commit, then run this same command again.",
        );
        continue;
      }
      actions.push({ ...action, repository, executable });
    }
    for (const problem of problems) console.error(problem);
    if (!actions.length)
      throw new SetupFailure("No check was installed, so this worker cannot take jobs yet.");
    // A partial install is marked, so running the same setup command again installs the rest.
    const incomplete = problems.size > 0 ? { incomplete: true } : {};
    await NodeFSP.writeFile(
      NodePath.join(staging, "actions.json"),
      JSON.stringify({ actions, ...incomplete }),
      { mode: 0o600 },
    );
    const previous = NodeFS.existsSync(target) ? target + ".previous" : null;
    if (previous) await removeOwnedTree(previous);
    if (previous) await NodeFSP.rename(target, previous);
    await NodeFSP.rename(staging, target);
    if (previous) await removeOwnedTree(previous);
    // Each line matches a row in Registered checks, so the person can compare what was installed.
    console.log("Installed " + actions.length + (actions.length === 1 ? " check:" : " checks:"));
    for (const action of actions)
      console.log(
        "  " +
          action.actionId +
          " v" +
          action.version +
          " · sha256 " +
          action.contentSha256.slice(0, 12),
      );
    if (problems.size)
      console.error(
        "Some checks were not installed. Fix the problem above, then run the same setup command again to add them.",
      );
  } finally {
    await NodeFSP.rm(staging, { recursive: true, force: true });
  }
}

async function removePrivateDirectory(path, removeContents) {
  try {
    await privatePath(path, true);
    requireValid((await NodeFSP.realpath(path)) === path);
    await removeContents();
    await NodeFSP.rmdir(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await verifyAbsent(path);
}

async function wipeAbandonedCheckouts({ scratchDirectory, profile }) {
  requireValid(
    scratchDirectory &&
      NodePath.basename(scratchDirectory) ===
        "factory-worker-" + NodePath.basename(profile, ".json"),
  );
  await removePrivateDirectory(scratchDirectory, async () => {
    for (const name of await NodeFSP.readdir(scratchDirectory)) {
      if (!/^factory-check-[A-Za-z0-9]{6}$/.test(name)) continue;
      const scratch = NodePath.join(scratchDirectory, name);
      await privatePath(scratch, true);
      await wipeScratch(scratch);
    }
  });
}

async function removeInstalledChecks(target) {
  for (const name of await NodeFSP.readdir(target)) {
    if (name === "checkout") await removeOwnedTree(NodePath.join(target, name));
    else if (name === "actions.json" || /^check(-[0-9]+)?$/.test(name))
      await NodeFSP.rm(NodePath.join(target, name), { force: true });
  }
}

async function retireWorker(config) {
  console.error("Worker removed. Access revoked. No further jobs will run.");
  const base =
    new URL(config.base).origin +
    "/api/factory/fleet/workers/" +
    encodeURIComponent(config.workerId) +
    "/";
  const confirm = (verifiedClean) =>
    post({ ...config, base }, "wipe-confirm", { verifiedClean }, AbortSignal.timeout(5000)).catch(
      () => null,
    );
  if (!config.profile) {
    // Its credential is in the service settings, which this worker cannot change.
    await confirm(false);
    throw new SetupFailure(
      "Remove FACTORY_WORKER_TOKEN from this worker's service settings and stop the service. Each check deletes its temporary checkout when it ends. If the worker was stopped during a check, delete any factory-check-* folder left in its temporary directory.",
    );
  }

  // A killed worker can leave scratch behind before runCheck reaches its finally block.
  const file = config.profile;
  const removals = [
    NodeFSP.rm(file, { force: true }).then(() => verifyAbsent(file)),
    NodeFSP.rm(file + ".repair", { force: true }),
    NodeFSP.rm(file + ".running", { force: true }),
    wipeAbandonedCheckouts(config),
  ];
  if (config.generated) {
    const target = file + ".actions";
    removals.push(removePrivateDirectory(target, () => removeInstalledChecks(target)));
  }
  const results = await Promise.allSettled(removals);
  const verifiedClean = results.every((result) => result.status === "fulfilled");

  const result = await confirm(verifiedClean);
  // Stopping the service can end this process, so the result is printed first.
  const stopService = () =>
    removeService(NodePath.basename(file, ".json"), { fromService: true }).catch((error) => {
      console.error(error instanceof SetupFailure ? error.message : "Could not stop the worker.");
      process.exitCode = 1;
    });
  if (
    !verifiedClean ||
    result?.wipe?.workerId !== config.workerId ||
    result.wipe.verifiedClean !== true
  ) {
    console.error(
      "Cleanup could not be confirmed. Check the worker profile and temporary checkout on this machine, then verify removal in Connections → Workers.",
    );
    process.exitCode = 1;
  } else
    console.log(
      "Cleanup confirmed. The source repository and operator-provided files are unchanged.",
    );
  await stopService();
}

async function startProfile(settings, file, signal, { retry = false } = {}) {
  const generated = !settings.FACTORY_WORKER_MANIFEST;
  const { scratchDirectory } = settings;
  const target = file + ".actions";
  const manifest = settings.FACTORY_WORKER_MANIFEST ?? NodePath.join(target, "actions.json");
  // A replacement of the installed checks cut short between its two renames keeps the previous set.
  if (generated && !NodeFS.existsSync(target) && NodeFS.existsSync(target + ".previous"))
    await NodeFSP.rename(target + ".previous", target);
  try {
    const partial =
      retry &&
      generated &&
      (await NodeFSP.readFile(manifest, "utf8").then(
        (text) => JSON.parse(text).incomplete === true,
        () => false,
      ));
    if (generated && (partial || !NodeFS.existsSync(manifest)))
      await installChecks(settings, target, signal);
    const config = await configuration(
      { ...settings, FACTORY_WORKER_MANIFEST: manifest },
      settings.projectId,
      signal,
      !!settings.builderModel,
    );
    return {
      ...config,
      profile: file,
      generated: generated || !!settings.builderModel,
      repairProfile: settings.builderModel ? NodePath.basename(file, ".json") : undefined,
      scratchDirectory,
      hostName: settings.hostName,
    };
  } catch (error) {
    if (!(error instanceof Revoked)) {
      const missing = error.cause ?? error;
      if (missing.code !== "ENOENT") throw error;
      // A stopped worker may lose its checkout before removal. Check for a wipe without pulling work.
      const revoked = await post(
        connection(settings),
        "manifest",
        { projectId: settings.projectId },
        signal,
      ).then(
        () => false,
        (failure) => {
          if (failure instanceof Rejected) throw failure;
          return failure instanceof Revoked;
        },
      );
      if (!revoked)
        throw new SetupFailure(
          "Missing worker file or directory " +
            JSON.stringify(missing.path) +
            ". Restore it and run the saved restart command.",
        );
    }
    await retireWorker({ ...connection(settings), profile: file, generated, scratchDirectory });
    return null;
  }
}

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
// The installer's download moves to a versioned folder once setup succeeds; commands name that copy.
let workerScript = NodeURL.fileURLToPath(import.meta.url);
// Names this Node.js by its full path, so the command works where node is not on PATH.
function localWorkerCommand(profile, mode = profile ? "--start" : "--list") {
  const script = workerScript;
  const plain = windows || /\p{Cc}/u.test(script + nodeBinary);
  const node = plain ? "node" : quote(nodeBinary);
  const launcher = plain ? "scripts/factory/distributed/worker.mjs" : quote(script);
  return node + " " + launcher + " " + mode + (profile ? " " + profile : "");
}

/** The background service that keeps a worker running after the terminal closes and after login. */
export function serviceDefinition(
  profile,
  {
    os = platform,
    home = NodeOS.homedir(),
    node = nodeBinary,
    script = workerScript,
    uid = process.getuid?.(),
  } = {},
) {
  requireValid(/^[a-f0-9]{24}$/.test(profile));
  const args = [node, script, "--start", profile];
  // A line break in a path would end the value early and add lines of its own to the service file.
  if ([...args, home].some((value) => /\p{Cc}/u.test(value)))
    throw new SetupFailure(
      "The worker can't run in the background because a folder in its path has a line break or another control character in its name. Rename that folder and run the same command again.",
    );
  if (os === "darwin") {
    const label = "dev.anduril.worker." + profile;
    const xml = (value) =>
      value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const log = NodePath.join(home, ".anduril-workers", profile + ".log");
    const strings = args.map((arg) => "    <string>" + xml(arg) + "</string>").join("\n");
    const domain = "gui/" + uid;
    return {
      file: NodePath.join(home, "Library", "LaunchAgents", label + ".plist"),
      contents: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${strings}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${xml(home)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`,
      start: [
        [
          "launchctl",
          ["bootstrap", domain, NodePath.join(home, "Library", "LaunchAgents", label + ".plist")],
        ],
      ],
      stop: [["launchctl", ["bootout", domain + "/" + label]]],
      running: ["launchctl", ["print", domain + "/" + label]],
      // launchctl print exits 113 once the job is gone.
      stopped: ({ code }) => code === 113,
      retire: { before: [], after: [["launchctl", ["bootout", domain + "/" + label]]] },
      stopCommand: "launchctl bootout " + domain + "/" + label,
      log,
    };
  }
  if (os === "linux") {
    const unit = "anduril-worker-" + profile + ".service";
    const exec = args
      .map(
        (arg) =>
          '"' + arg.replace(/[\\"]/g, "\\$&").replaceAll("%", "%%").replaceAll("$", "$$$$") + '"',
      )
      .join(" ");
    return {
      file: NodePath.join(home, ".config", "systemd", "user", unit),
      contents: `[Unit]
Description=Anduril Factory worker
After=network-online.target

[Service]
ExecStart=${exec}
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`,
      start: [
        ["systemctl", ["--user", "daemon-reload"]],
        ["systemctl", ["--user", "enable", "--now", unit]],
      ],
      stop: [["systemctl", ["--user", "disable", "--now", unit]]],
      running: ["systemctl", ["--user", "is-active", unit]],
      // is-active also exits 3 while the unit is activating or deactivating, so its words decide.
      // Exit 4 means systemd does not know the unit.
      stopped: ({ code, stdout }) => ["inactive", "failed"].includes(stdout.trim()) || code === 4,
      retire: {
        before: [["systemctl", ["--user", "disable", unit]]],
        after: [
          ["systemctl", ["--user", "daemon-reload"]],
          ["systemctl", ["--user", "stop", "--no-block", unit]],
        ],
      },
      stopCommand: "systemctl --user stop " + unit,
      log: "journalctl --user -u " + unit,
    };
  }
  return null;
}

// Null when the command succeeded; otherwise its message and exit code (a string such as ENOENT
// when the tool is missing).
const runService = (file, args) =>
  new Promise((resolve) => {
    NodeChildProcess.execFile(file, args, { timeout: 15_000 }, (error, _stdout, stderr) =>
      resolve(error ? { message: stderr.trim() || error.message, code: error.code } : null),
    );
  });

// The status command's exit code and output; a missing tool or a timeout gives a non-numeric code.
const serviceStatus = ([file, args]) =>
  new Promise((resolve) => {
    NodeChildProcess.execFile(file, args, { timeout: 15_000 }, (error, stdout) =>
      resolve({ code: error ? error.code : 0, stdout: String(stdout ?? "") }),
    );
  });

// Stopping can return before the process has ended, so the status is read until it says stopped.
async function confirmStopped(service) {
  for (let tries = 0; tries < 40; tries++) {
    if (service.stopped(await serviceStatus(service.running))) return true;
    await NodeTimersPromises.setTimeout(250);
  }
  return false;
}

async function installService(profile) {
  const service = serviceDefinition(profile);
  if (!service) return false;
  await NodeFSP.mkdir(NodePath.dirname(service.file), { recursive: true });
  // A changed Node.js path or worker file replaces the previous definition.
  for (const [file, args] of service.stop) await runService(file, args);
  await NodeFSP.writeFile(service.file, service.contents, { mode: 0o600 });
  for (const [file, args] of service.start) {
    const failure = await runService(file, args);
    if (failure) {
      await NodeFSP.rm(service.file, { force: true });
      throw new SetupFailure(
        "The worker is set up, but it could not start in the background (" +
          failure.message +
          "). Start it in this terminal instead with:\n" +
          localWorkerCommand(profile),
      );
    }
  }
  console.log(
    "The worker runs in the background and starts again when this computer restarts. See it in Connections → Workers.",
  );
  if (platform === "linux")
    console.log(
      "To keep it running while nobody is signed in to this computer, run: loginctl enable-linger",
    );
  console.log(
    "To stop it and remove it from this computer, run:\n" +
      localWorkerCommand(profile, "--uninstall"),
  );
  return true;
}

const stopRefusal = (failure) =>
  new SetupFailure(
    "Could not stop the background worker (" +
      failure.message +
      "), so nothing was removed. Run the same command again. If it still fails, restart this computer and try once more.",
  );

// Removes the background service only once it is known to be stopped. A status that can't be read
// counts as still running.
async function removeService(profile, { fromService = false } = {}) {
  const service = serviceDefinition(profile);
  if (!service || !NodeFS.existsSync(service.file)) return false;
  if (fromService) {
    // Stopping the service ends this process, so it is disabled and removed first, then stopped last.
    for (const [file, args] of service.retire.before) {
      const failure = await runService(file, args);
      if (failure) throw stopRefusal(failure);
    }
    await NodeFSP.rm(service.file, { force: true });
    for (const [file, args] of service.retire.after) {
      const failure = await runService(file, args);
      if (failure)
        throw new SetupFailure(
          "The background service was removed, but the worker may still be running (" +
            failure.message +
            "). To stop it, run:\n" +
            service.stopCommand,
        );
    }
    return true;
  }
  for (const [file, args] of service.stop) {
    const failure = await runService(file, args);
    // A failed stop is fine only if the service already reads as stopped.
    if (failure && !service.stopped(await serviceStatus(service.running)))
      throw stopRefusal(failure);
  }
  if (!(await confirmStopped(service))) throw stopRefusal({ message: "it still reads as running" });
  await NodeFSP.rm(service.file, { force: true });
  return true;
}

// A worker runs code from every revision it checks, so it does not belong next to the server's secrets.
// IPv6 is written one way through URL, so an IPv4-mapped address in any spelling becomes a.b.c.d.
const normalAddress = (address) => {
  const plain = String(address ?? "")
    .toLowerCase()
    .replace(/%.*$/, "");
  if (!NodeNet.isIPv6(plain)) return plain;
  const canonical = new URL("http://[" + plain + "]").hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
};
export async function runsOnCoordinator(origin, lookup = NodeDnsPromises.lookup) {
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, "");
  const local = new Set(
    Object.values(NodeOS.networkInterfaces())
      .flat()
      .map((entry) => normalAddress(entry?.address)),
  );
  const resolved = await lookup(host, { all: true })
    .then(
      (answers) => (answers.length ? answers : Promise.reject(new Error("no answer"))),
      (error) => Promise.reject(error),
    )
    .catch((error) => {
      throw new SetupFailure(
        "Could not look up the server address " +
          JSON.stringify(host) +
          " (" +
          (error.code ?? "no answer") +
          "), so the worker can't tell whether this is the server's own computer, and it stops to be safe. Check that this computer's network works and that the server address in the command is right, then run the same command again.",
      );
    });
  return resolved.some(({ address }) => {
    const normal = normalAddress(address);
    return local.has(normal) || normal === "::1" || normal.startsWith("127.");
  });
}
const onCoordinatorRefusal =
  "This is the computer that runs the Anduril server. A worker runs project code from every revision it checks, so it belongs on a separate computer: run this same command there. Your setup code was not used. To run a worker on this computer anyway, add --on-coordinator to the end of the command.";
const rootRefusal =
  "Run this command as your usual account, not as root or with sudo. A worker runs project code, so it must not have administrator rights.";
export function refuseRoot(uid = process.getuid?.()) {
  if (uid === 0) throw new SetupFailure(rootRefusal);
}

// The only temporary folder a profile may use, so uninstall can tell it from an edited path.
const scratchFor = async (profile) =>
  NodePath.join(await NodeFSP.realpath(NodeOS.tmpdir()), "factory-worker-" + profile);

// Saves a private profile in one step, so an interrupted write never leaves half a file.
function savePrivate(file, settings) {
  return writePrivate(file, JSON.stringify(settings));
}

async function writePrivate(file, contents) {
  const temporary = file + "." + NodeCrypto.randomBytes(6).toString("hex") + ".tmp";
  await NodeFSP.writeFile(temporary, contents, { mode: 0o600, flag: "wx" })
    .then(() => NodeFSP.rename(temporary, file))
    .catch(async (error) => {
      await NodeFSP.rm(temporary, { force: true });
      throw error;
    });
}

// Deletes a folder this worker made, only after checking it is a private folder of this account.
async function removeOwnedTree(path) {
  try {
    await privatePath(path, true);
    requireValid((await NodeFSP.realpath(path)) === path);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  await wipeScratch(path);
}

const releaseFiles = ["worker.mjs", "builder.mjs", "codex-review.mjs"];
// The installer downloads into a fresh folder. Only after setup succeeds does it become the
// versioned copy that the service runs, so workers already running keep their own files.
async function releaseFilesIn(folder) {
  const contents = [];
  for (const name of releaseFiles)
    contents.push(await NodeFSP.readFile(NodePath.join(folder, name)).catch(() => null));
  return contents;
}
async function adoptRelease(directory) {
  const given = process.env.FACTORY_WORKER_RELEASE;
  if (!given) return;
  // Paths are compared after resolving links, since HOME or the temp folder may be one (/var on macOS).
  const release = await NodeFSP.realpath(given).catch(() => null);
  const running = await NodeFSP.realpath(NodePath.dirname(workerScript)).catch(() => null);
  if (
    !release ||
    release !== running ||
    NodePath.dirname(release) !== (await NodeFSP.realpath(directory).catch(() => null)) ||
    !/^download\.[A-Za-z0-9]+$/.test(NodePath.basename(release))
  )
    throw new SetupFailure(
      "The worker could not move its downloaded files into place. Run the same command again.",
    );
  await privatePath(release, true);
  const contents = await releaseFilesIn(release);
  requireValid(contents.every(Boolean));
  const digest = NodeCrypto.createHash("sha256");
  for (const bytes of contents) digest.update(String(bytes.length) + ":").update(bytes);
  const versions = NodePath.join(directory, "versions");
  await NodeFSP.mkdir(versions, { recursive: true, mode: 0o700 });
  await privatePath(versions, true);
  const target = NodePath.join(versions, digest.digest("hex"));
  const existing = NodeFS.existsSync(target) ? await releaseFilesIn(target) : null;
  if (existing?.every((bytes, index) => bytes?.equals(contents[index]))) {
    await removeOwnedTree(release);
  } else {
    // A copy that differs from its name is replaced rather than trusted.
    if (existing) await removeOwnedTree(target);
    await NodeFSP.rename(release, target);
  }
  workerScript = NodePath.join(target, "worker.mjs");
}

// Leaves no worker program behind once the last saved worker is removed.
async function removeUnusedPrograms(directory) {
  const names = await NodeFSP.readdir(directory);
  if (names.some((name) => /^[a-f0-9]{24}\.json$/.test(name))) return;
  for (const name of ["bin", "versions"]) await removeOwnedTree(NodePath.join(directory, name));
}

async function workerDirectory() {
  const directory = NodePath.join(await NodeFSP.realpath(NodeOS.homedir()), ".anduril-workers");
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  await privatePath(directory, true);
  return directory;
}

// Only the local operator chooses the executable. Never use the server's PATH or login.
async function installBuilder(file, projectId, model, signal) {
  requireValid(!windows && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model));
  const target = file + ".actions";
  const codexHome = file + ".codex";
  const repository = NodePath.join(target, "checkout");
  const manifest = NodePath.join(target, "actions.json");
  if (NodeFS.existsSync(file)) {
    await privatePath(file, false);
    const stored = JSON.parse(await NodeFSP.readFile(file, "utf8"));
    if (stored.builderModel !== model) throw new SetupFailure("Add a separate worker for builds.");
  }
  let executable;
  for (const dir of (process.env.PATH ?? "").split(NodePath.delimiter)) {
    if (!NodePath.isAbsolute(dir)) continue;
    executable = await NodeFSP.realpath(NodePath.join(dir, "codex")).catch(() => undefined);
    if (executable) break;
  }
  if (
    !executable ||
    /\.[cm]?js$/.test(executable) ||
    !(await NodeFSP.stat(executable)).isFile() ||
    !(await NodeFSP.access(executable, NodeFSP.constants.X_OK).then(
      () => true,
      () => false,
    ))
  )
    throw new SetupFailure(
      "Install the native Codex CLI for macOS or Linux. The npm launcher is a script and cannot run on its own here.\n" +
        "Run: curl -fsSL https://chatgpt.com/codex/install.sh | sh\n" +
        "Open a new terminal. If npm still supplies codex, put the installer's bin directory first on PATH. Then run the worker command again. See https://developers.openai.com/codex/cli/",
    );
  for (const dir of [target, repository, codexHome]) {
    await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
    await privatePath(dir, true);
  }
  const digest = NodeCrypto.createHash("sha256");
  requireValid((await NodeFSP.stat(executable)).size <= 512 * 1024 * 1024);
  for await (const bytes of NodeFS.createReadStream(executable)) digest.update(bytes);
  const action = {
    projectId,
    actionId: builderAction,
    version: 1,
    model,
    executable,
    codexHome,
    repository,
    syncFrom: "coordinator",
    contentSha256: digest.digest("hex"),
  };
  await savePrivate(manifest, { actions: [action] });
  await stageExecutable(action, null, signal);
  return manifest;
}

async function signInBuilder(config, signal) {
  const [action] = config.installed.values();
  if ((await builderHeaders(config, signal))["x-factory-builder"] !== "login") return;
  const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "factory-sign-in-"));
  try {
    const file = NodePath.join(scratch, "codex");
    await stageExecutable(action, file, signal);
    const login = NodeChildProcess.spawn(file, ["login", "--device-auth"], {
      cwd: scratch,
      signal,
      stdio: ["ignore", "inherit", "inherit"],
      env: { ...environment(scratch), CODEX_HOME: action.codexHome },
    });
    await new Promise((resolve, reject) => {
      login.once("error", reject);
      login.once("close", resolve);
    });
    loginChecks.get(config).until = 0;
  } finally {
    await wipeScratch(scratch);
  }
}

async function workerProfile(args, env, signal, options = {}) {
  if (!args.length) return configuration(env);
  const [mode] = args;
  // The installer hands over the setup code in the environment, so it is not in the process list.
  const value = mode === "--setup" && args.length === 1 ? env.FACTORY_WORKER_SETUP : args[1];
  delete process.env.FACTORY_WORKER_SETUP;
  requireValid(
    mode === "--list"
      ? args.length === 1
      : ["--setup", "--start", "--repair-builder", "--uninstall"].includes(mode) &&
          typeof value === "string" &&
          (args.length === 2 || (mode === "--setup" && args.length === 1)),
  );
  const directory = await workerDirectory();
  if (mode === "--list") {
    let found = false;
    for (const name of await NodeFSP.readdir(directory)) {
      if (!/^[a-f0-9]{24}\.json$/.test(name)) continue;
      const file = NodePath.join(directory, name);
      try {
        await privatePath(file, false);
        const settings = JSON.parse(await NodeFSP.readFile(file, "utf8"));
        if (!settings.scratchDirectory && !settings.FACTORY_WORKER_MANIFEST) continue;
        const { workerId, base } = connection(settings);
        const host = validText(settings.hostName) ? JSON.stringify(settings.hostName) : "";
        console.log("Saved worker", host, workerId, new URL(base).origin);
        console.log(localWorkerCommand(NodePath.basename(name, ".json")));
        found = true;
      } catch {
        console.error("Could not read private worker profile", name);
      }
    }
    if (!found) console.log("No saved distributed workers for this account.");
    return null;
  }
  if (mode === "--uninstall") {
    requireValid(/^[a-f0-9]{24}$/.test(value));
    const file = NodePath.join(directory, value + ".json");
    const settings = await NodeFSP.readFile(file, "utf8").then(JSON.parse, () => null);
    const scratch = settings?.scratchDirectory;
    // Only the temporary folder setup made for this profile is deleted, never a path edited in.
    if (scratch !== undefined && scratch !== (await scratchFor(value)))
      throw new SetupFailure(
        "The saved worker settings name an unexpected temporary folder, " +
          JSON.stringify(String(scratch)) +
          ", so nothing was removed. Delete " +
          file +
          " yourself if you no longer need this worker.",
      );
    await removeService(value);
    await removeOwnedTree(file + ".actions");
    await removeOwnedTree(file + ".actions.previous");
    if (scratch) await removeOwnedTree(scratch);
    await NodeFSP.rm(file, { force: true });
    await NodeFSP.rm(file + ".repair", { force: true });
    await NodeFSP.rm(file + ".running", { force: true });
    await NodeFSP.rm(NodePath.join(directory, value + ".log"), { force: true });
    await removeUnusedPrograms(directory);
    console.log(
      "Stopped the worker and removed it from this computer. Also remove it in Connections → Workers, so the server stops waiting for it.",
    );
    return null;
  }
  if (mode === "--start" || mode === "--repair-builder") {
    requireValid(/^[a-f0-9]{24}$/.test(value));
    await requireGit();
    const file = NodePath.join(directory, value + ".json");
    const missing = await privatePath(file, false).then(
      () => false,
      (error) => {
        if (error.code !== "ENOENT") throw error;
        return true;
      },
    );
    if (missing) {
      if (mode === "--repair-builder")
        throw new SetupFailure(
          "Run this on the original computer under the account that set up the builder.",
        );
      const message =
        "No saved worker profile for this account matches the restart command. If the worker was removed, add it again in Connections → Workers. To find saved workers, run this under the original account:\n" +
        localWorkerCommand();
      // A service left behind by a removed worker removes itself and ends without an error, so it
      // is not started again.
      if (!(await removeService(value, { fromService: true }))) throw new SetupFailure(message);
      console.error(message);
      return null;
    }
    const settings = JSON.parse(await NodeFSP.readFile(file, "utf8"));
    // The service starts here too, so a worker moved onto the server's computer stops as well.
    // Only an explicit flag changes the saved choice.
    if (
      options.onCoordinator !== undefined &&
      (settings.onCoordinator === true) !== options.onCoordinator
    ) {
      if (options.onCoordinator) settings.onCoordinator = true;
      else delete settings.onCoordinator;
      await savePrivate(file, settings);
    }
    // Agent profiles hold only credentials and were never checked at setup.
    if (
      settings.scratchDirectory &&
      settings.onCoordinator !== true &&
      (await runsOnCoordinator(settings.FACTORY_COORDINATOR_URL))
    )
      throw new SetupFailure(
        onCoordinatorRefusal.replace(
          "run this same command there. Your setup code was not used. To run a worker on this computer anyway, add --on-coordinator to the end of the command.",
          "add it again there. To keep this worker on this computer anyway, run once:\n" +
            localWorkerCommand(value) +
            " --on-coordinator",
        ),
      );
    if (mode === "--repair-builder") {
      const model = settings.builderModel;
      requireValid(
        validText(model) &&
          settings.FACTORY_WORKER_MANIFEST === NodePath.join(file + ".actions", "actions.json") &&
          hash(
            JSON.stringify([settings.FACTORY_COORDINATOR_URL, settings.FACTORY_WORKER_ID]),
          ).slice(0, 24) === value,
      );
      if (options.foreground) requireStoppedBuilder(file);
      await installBuilder(file, settings.projectId, model, signal);
      return finishSetup(await startProfile(settings, file, signal), {
        ...options,
        builder: model,
      });
    }
    if (
      !settings.FACTORY_WORKER_MANIFEST &&
      env.FACTORY_WORKER_MANIFEST &&
      !NodeFS.existsSync(file + ".actions")
    )
      settings.FACTORY_WORKER_MANIFEST = env.FACTORY_WORKER_MANIFEST;
    return startProfile(settings, file, signal);
  }

  requireValid(/^[A-Za-z0-9_-]{1,8192}$/.test(value));
  const {
    origin,
    workerId,
    projectId,
    repository,
    code,
    agent = false,
  } = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  requireValid(
    typeof agent === "boolean" &&
      validId(projectId) &&
      typeof code === "string" &&
      /^fws1_[A-Za-z0-9_-]{43}$/.test(code),
  );
  if (!agent && options.onCoordinator !== true && (await runsOnCoordinator(origin)))
    throw new SetupFailure(onCoordinatorRefusal);
  const setupCodeSha256 = hash(code);
  if (!agent) await requireGit();
  const profile = hash(JSON.stringify([origin, workerId])).slice(0, 24);
  const file = NodePath.join(directory, profile + ".json");
  const defaultManifest = NodePath.join(directory, "actions.json");
  if (options.builder && agent)
    throw new SetupFailure("Use a separate distributed worker for builds.");
  const manifest = options.builder
    ? await installBuilder(file, projectId, options.builder, signal)
    : (env.FACTORY_WORKER_MANIFEST ??
      (NodeFS.existsSync(defaultManifest) ? defaultManifest : undefined));
  const settings = {
    FACTORY_COORDINATOR_URL: origin,
    FACTORY_WORKER_ID: workerId,
    projectId,
    ...(!agent
      ? {
          scratchDirectory: await scratchFor(profile),
        }
      : {}),
    ...(options.builder ? { builderModel: options.builder } : {}),
    ...(!agent && manifest ? { FACTORY_WORKER_MANIFEST: manifest } : {}),
    ...(!agent && ["127.0.0.1", "[::1]"].includes(new URL(origin).hostname) && repository
      ? { repository }
      : {}),
    ...(!agent && options.checkout ? { repository: NodePath.resolve(options.checkout) } : {}),
    ...(!agent && options.onCoordinator === true ? { onCoordinator: true } : {}),
    ...(!agent ? { setupCodeSha256 } : {}),
  };
  const setup = { ...settings, FACTORY_WORKER_TOKEN: code };
  const config = connection(setup);
  if (!agent && manifest) {
    await configuration(setup, projectId, signal).catch((error) => {
      const advice =
        error instanceof SetupFailure
          ? error.message
          : "Check that the worker manifest is readable, contains valid JSON and lists approved actions with absolute paths.";
      throw new SetupFailure(
        advice +
          " No setup code was sent. Correct the problem and run the same command before it expires.",
      );
    });
  }

  // Reserve a private file before spending the single-use code. Never replace another worker.
  const handle = await NodeFSP.open(file, "wx", 0o600).catch((error) => {
    if (error.code === "EEXIST" && agent)
      throw new SetupFailure("Agent credentials already stored in " + file);
    if (error.code !== "EEXIST") throw error;
    return null;
  });
  // Without its own manifest the worker needs a suggested check, so the server keeps the code until it has one.
  const exchange = async () => {
    const needs = !agent && !manifest ? { "x-factory-worker-setup": "checks" } : {};
    const reply = await post(config, "setup", { projectId }, signal, needs).catch((error) => {
      if (error instanceof NotReady) throw error;
      throw new SetupFailure(
        "Setup was not confirmed. Check the coordinator address and get a fresh command from Connections → Workers.",
      );
    });
    requireValid(
      typeof reply.token === "string" &&
        /^fwt1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(reply.token) &&
        reply.token.length <= 4096,
    );
    return reply;
  };
  // Running the same command again finishes an interrupted setup or restarts a finished one.
  // A new command for the same worker replaces the saved credential with the one its code buys.
  if (!handle) {
    await privatePath(file, false);
    // An empty or damaged profile, such as one cut short by a crash, is replaced by a new command.
    const stored = await NodeFSP.readFile(file, "utf8")
      .then(
        (text) => {
          const parsed = JSON.parse(text);
          return parsed && typeof parsed === "object" && parsed.FACTORY_WORKER_TOKEN
            ? parsed
            : null;
        },
        () => null,
      )
      .catch(() => null);
    const saved = stored ?? { ...settings };
    if (settings.repository) saved.repository = settings.repository;
    if (settings.onCoordinator === true) saved.onCoordinator = true;
    else delete saved.onCoordinator;
    if (!stored || (saved.setupCodeSha256 && saved.setupCodeSha256 !== setupCodeSha256)) {
      const { token, hostName } = await exchange().catch((error) => {
        if (stored || error instanceof NotReady) throw error;
        throw new SetupFailure(
          "The saved settings for this worker are damaged, and this setup command was already used. Get a new command in Connections → Workers and run it; it replaces them.",
        );
      });
      saved.FACTORY_WORKER_TOKEN = token;
      saved.setupCodeSha256 = setupCodeSha256;
      if (validText(hostName)) saved.hostName = hostName;
      if (stored) console.log("Worker enrolled again with the new command.");
    } else if (!saved.setupCodeSha256)
      // Set up before commands could replace the credential: its code may be spent, so it is not sent.
      console.log(
        "This worker was set up by an older version, so it keeps its saved credential. To give it a new one, remove it with --uninstall, then run a new command from Connections → Workers.",
      );
    await savePrivate(file, saved);
    return finishSetup(await startProfile(saved, file, signal, { retry: true }), options);
  }
  try {
    const { token, hostName } = await exchange();
    settings.FACTORY_WORKER_TOKEN = token;
    if (!agent && validText(hostName)) settings.hostName = hostName;
    // The reserved file stays empty until the whole profile replaces it in one step.
    await savePrivate(file, settings);
    if (agent) {
      console.log("Start your interactive agent with the private settings in " + file);
      return null;
    }
  } catch (error) {
    await NodeFSP.unlink(file);
    throw error;
  } finally {
    await handle.close();
  }
  console.log("Worker enrolled.");
  return finishSetup(await startProfile(settings, file, signal), options);
}

async function finishSetup(config, { foreground, builder, signal, single }) {
  if (!config) return null;
  if (builder) {
    try {
      await signInBuilder(config, signal);
    } finally {
      await closeBuilderCheck(config);
    }
  }
  await adoptRelease(NodePath.dirname(config.profile));
  const profile = NodePath.basename(config.profile, ".json");
  if (builder) {
    const command =
      localWorkerCommand(profile, "--repair-builder") +
      (single ? " --once" : foreground ? " --foreground" : "");
    await writePrivate(config.profile + ".repair", "exec " + command + "\n");
  }
  if (!foreground && (await installService(profile))) return null;
  console.log("Restart with " + localWorkerCommand(profile));
  return config;
}

// Compares each check's snapshot setting with the server's route before any job is pulled.
// A server that does not report the setting, or cannot be asked, keeps the earlier behaviour.
export async function checkRouteSettings(config, signal) {
  const checks = config.actions.filter((action) => !isAgent(action));
  if (!checks.length) return;
  const reply = await post(config, "manifest", { projectId: checks[0].projectId }, signal).catch(
    (error) => {
      if (error instanceof Revoked || error instanceof Rejected) throw error;
      return null;
    },
  );
  const routes = Array.isArray(reply?.checks) ? reply.checks : [];
  for (const action of checks) {
    const route = routes.find(
      (check) =>
        check?.projectId === action.projectId &&
        check.actionId === action.actionId &&
        check.version === action.version &&
        check.contentSha256 === action.contentSha256,
    );
    if (typeof route?.syncFromCoordinator !== "boolean") continue;
    const snapshot = config.installed.get(JSON.stringify(action))?.source.snapshot === true;
    if (route.syncFromCoordinator === snapshot) continue;
    const name = JSON.stringify(action.actionId) + " version " + action.version;
    if (snapshot)
      throw new SetupFailure(
        "Check " +
          name +
          ' expects this server’s snapshot (syncFrom is "coordinator" in the worker manifest), but the server’s route for it does not send one, so every job would stop with snapshot_missing. The server owner can turn on Send this server’s snapshot of each revision for this check in Connections → Workers, or remove syncFrom from the worker manifest. No jobs were requested.',
      );
    console.error(
      "The server sends its snapshot of each revision for check " +
        name +
        ', but this worker runs it on its own checkout. To use the snapshot, set syncFrom to "coordinator" in the worker manifest. Otherwise the server owner can turn off Send this server’s snapshot of each revision in Connections → Workers.',
    );
  }
}

function bootIdentity() {
  const id =
    platform === "linux"
      ? NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
      : NodeChildProcess.execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
          encoding: "utf8",
          timeout: 2000,
          env: { LC_ALL: "C" },
        });
  requireValid(id.trim().length > 0);
  return hash(id.trim()).slice(0, 24);
}

function leaderIdentity(pid) {
  if (platform === "linux") {
    // The command field can itself contain spaces and closing parentheses.
    const stat = NodeFS.readFileSync("/proc/" + pid + "/stat", "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    requireValid(/^\d+$/.test(start));
    return hash(start).slice(0, 24);
  }
  const start = NodeChildProcess.execFileSync(
    "/bin/ps",
    ["-p", String(pid), "-o", "uid=,lstart="],
    {
      encoding: "utf8",
      timeout: 2000,
      env: { LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
    },
  ).trim();
  requireValid(start.length > 0);
  return hash(start).slice(0, 24);
}

function readBuilderMarker(file) {
  try {
    const path = file + ".running";
    const stat = NodeFS.lstatSync(path);
    if (!stat.isFile() || stat.size > 1024) return;
    const { pid, identity } = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    if (
      Number.isSafeInteger(pid) &&
      pid > 1 &&
      pid <= 2147483647 &&
      typeof identity === "string" &&
      /^[a-f0-9]{24}$/.test(identity)
    )
      return { pid, identity };
  } catch {
    // A missing or damaged marker is not evidence of a running worker.
  }
}

// A foreground repair starts another poller. The old one would keep reporting the old pin.
export function requireStoppedBuilder(file, probe = process.kill, identify = leaderIdentity) {
  const marker = readBuilderMarker(file);
  if (!marker) return;
  const cannotVerify = () =>
    new SetupFailure(
      "Could not verify whether this worker is still running. Check the worker terminal and retry after it stops.",
    );
  const running = () => {
    try {
      probe(marker.pid, 0);
      return true;
    } catch (error) {
      if (error.code === "ESRCH" || error.code === "EPERM") return false;
      throw cannotVerify();
    }
  };
  if (!running()) return;
  let identity;
  try {
    identity = identify(marker.pid);
  } catch {
    // The process can exit between the signal probe and ps or /proc.
    if (!running()) return;
    throw cannotVerify();
  }
  if (identity === marker.identity)
    throw new SetupFailure(
      "Wait for any build to finish. Press Ctrl+C in the terminal running this worker, then run this repair command again.",
    );
}

function groupMayRemain(pid, identity) {
  try {
    process.kill(-pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return false;
    // macOS can report EPERM briefly even for our own exiting group.
    if (error.code !== "EPERM") throw error;
  }
  try {
    return leaderIdentity(pid) === identity;
  } catch {
    // A group can outlive its leader. In the same boot, wait for the last member.
    return true;
  }
}

// Publish the identity atomically in the filename before authorizing launch.
// A replacement only probes the group. It never signals a saved ID.
export async function groupGuard(config) {
  const directory = await workerDirectory();
  const prefix = ".anduril-group-" + hash(config.base).slice(0, 24) + "-";
  const boot = bootIdentity();
  return {
    module: NodePath.join(NodePath.dirname(workerScript), "codex-review.mjs"),
    record(pid) {
      const name = prefix + pid + "-" + boot + "-" + leaderIdentity(pid);
      NodeFS.writeFileSync(NodePath.join(directory, name), "", { flag: "wx", mode: 0o600 });
    },
    async drain(signal) {
      for (const name of await NodeFSP.readdir(directory)) {
        if (!name.startsWith(prefix)) continue;
        const match = /^(\d{1,10})-([a-f0-9]{24})-([a-f0-9]{24})$/.exec(name.slice(prefix.length));
        const pid = Number(match?.[1]);
        if (pid > 1 && pid <= 2147483647 && match[2] === boot) {
          let warned = false;
          while (groupMayRemain(pid, match[3])) {
            signal.throwIfAborted();
            if (!warned)
              console.error(
                "Waiting for the previous worker’s processes to stop before requesting work.",
              );
            warned = true;
            await NodeTimersPromises.setTimeout(100, undefined, { signal });
          }
        }
        await NodeFSP.unlink(NodePath.join(directory, name)).catch(() => {});
      }
    },
  };
}

async function main() {
  const args = process.argv.slice(2);
  const single = args.at(-1) === "--once";
  if (single) args.pop();
  const options = { single, foreground: single, onCoordinator: undefined };
  for (let i = args.length - 1; i >= 0; i--) {
    if (args[i] === "--foreground") options.foreground = true;
    else if (args[i] === "--on-coordinator") options.onCoordinator = true;
    else if (args[i] === "--not-on-coordinator") options.onCoordinator = false;
    else if (args[i] === "--builder" && validText(args[i + 1] ?? "")) {
      options.builder = args[i + 1];
      args.splice(i + 1, 1);
    } else if (args[i] === "--checkout" && validText(args[i + 1] ?? "")) {
      options.checkout = args[i + 1];
      args.splice(i + 1, 1);
    } else continue;
    args.splice(i, 1);
  }
  requireNode();
  if (!windows) refuseRoot();
  const controller = new AbortController();
  for (const event of ["SIGINT", "SIGTERM"]) process.once(event, () => controller.abort());
  const config = await workerProfile(args, process.env, controller.signal, {
    ...options,
    signal: controller.signal,
  });
  if (!config) return;
  if (!windows) config.guard = await groupGuard(config);
  const identity = config.repairProfile && !single ? leaderIdentity(process.pid) : undefined;
  if (identity) await savePrivate(config.profile + ".running", { pid: process.pid, identity });
  let confirmed = false;
  const onCheckIn = () => {
    if (confirmed || !config.profile) return;
    confirmed = true;
    console.log(
      "Check-in confirmed for " +
        workerIdentity(config.workerId, config.hostName) +
        "." +
        (single || !process.stdout.isTTY
          ? ""
          : " Keep this terminal open. Manage this worker in Connections → Workers."),
    );
  };
  try {
    await checkRouteSettings(config, controller.signal);
    let retry = 1000;
    do {
      try {
        await config.guard?.drain(controller.signal);
        const claimed = await once(config, controller.signal, onCheckIn);
        retry = 1000;
        if (!single && !claimed)
          await NodeTimersPromises.setTimeout(2000, undefined, { signal: controller.signal });
      } catch (error) {
        if (single || !(error instanceof Unavailable)) throw error;
        confirmed = false;
        console.error(
          error.message || "Factory coordinator unavailable or lease lost. Retrying pull.",
        );
        await NodeTimersPromises.setTimeout(retry, undefined, { signal: controller.signal });
        retry = Math.min(30000, retry * 2);
      }
      if (single) break;
    } while (!controller.signal.aborted);
  } catch (error) {
    if (error instanceof Revoked) return retireWorker(config);
    if (!controller.signal.aborted) throw error;
  } finally {
    if (identity) {
      const marker = readBuilderMarker(config.profile);
      if (marker?.pid === process.pid && marker.identity === identity)
        NodeFS.rmSync(config.profile + ".running", { force: true });
    }
    await closeBuilderCheck(config);
  }
}

if (import.meta.main ?? process.argv[1] === NodeURL.fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(
      error instanceof SetupFailure || (error instanceof Unavailable && error.message)
        ? error.message
        : "Factory worker stopped. Check the local manifest, connection and lease status.",
    );
    process.exitCode = 1;
  });
