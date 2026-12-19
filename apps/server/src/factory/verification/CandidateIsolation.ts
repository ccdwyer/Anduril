// oxlint-disable effecttsgo/node-builtin-import -- The verifier launches OS sandbox tools and supervises their process groups.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

// oxlint-disable-next-line t3code/no-global-process-runtime -- The sandbox must match the kernel spawning the child, even when a device adapter supplies another platform.
const host = process.platform;
export const isolationName = host === "darwin" ? "sandbox-exec" : host === "linux" ? "bwrap" : null;
export const isolationProblem =
  "Builds and tests are blocked because the verifier could not start in isolation. Use a Mac with sandbox-exec or install bubblewrap and enable user namespaces on Linux.";

const macBase = `(version 1)
(deny default)
(deny file-test-existence)
(allow file-test-existence (literal "/var" "/tmp" "/etc"))
(allow process-exec process-fork sysctl-read)
(allow signal (target same-sandbox))
(allow file-test-existence file-read* file-map-executable
  (literal "/" "/dev/null" "/dev/random" "/dev/urandom" "/private/var/select/sh" "/private/etc/localtime")
  (subpath "/usr/bin" "/usr/lib" "/usr/share" "/bin" "/System/Library" "/Library/Apple" "/Library/Developer/CommandLineTools" "/Applications/Xcode.app" "/opt/homebrew/Cellar" "/opt/homebrew/bin" "/opt/homebrew/opt" "/opt/homebrew/lib" "/usr/local/bin" "/usr/local/opt" "/usr/local/lib" "/usr/local/Cellar" "/Library/Java/JavaVirtualMachines"))
(allow file-write* (literal "/dev/null"))`;

const linuxBase = [
  "--die-with-parent",
  "--unshare-all",
  "--cap-drop",
  "ALL",
  "--ro-bind",
  "/usr",
  "/usr",
  "--ro-bind-try",
  "/bin",
  "/bin",
  "--ro-bind-try",
  "/lib",
  "/lib",
  "--ro-bind-try",
  "/lib64",
  "/lib64",
  "--ro-bind-try",
  "/etc/ld.so.cache",
  "/etc/ld.so.cache",
  "--proc",
  "/proc",
  "--dev",
  "/dev",
  "--tmpfs",
  "/tmp",
];

let probe: Promise<boolean> | undefined;
let retryAt = 0;

export function isolationAvailable() {
  if (!probe || performance.now() >= retryAt) {
    retryAt = Infinity;
    probe = probeIsolation().then((ok) => {
      if (!ok) retryAt = performance.now() + 30_000;
      return ok;
    });
  }
  return probe;
}

async function probeIsolation() {
  let root: string | undefined;
  try {
    root = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "candidate-probe-"));
    const cwd = await NodeFS.promises.realpath(root);
    const command = isolatedCommand({
      checkout: cwd,
      cwd,
      env: { HOME: cwd, TMPDIR: cwd, PATH: process.env.PATH },
      binary: "/usr/bin/true",
      args: [],
    });
    if (!command) return false;
    await NodeUtil.promisify(NodeChildProcess.execFile)(command.file, command.args, {
      cwd,
      env: command.env,
      timeout: 3000,
    });
    return true;
  } catch {
    return false;
  } finally {
    if (root)
      await NodeFS.promises.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const toolProblem = (binary: string) =>
  `${NodePath.basename(binary)} could not start in isolation. Install it on PATH or add its tool folder to ANDURIL_VERIFIER_READ_ONLY_PATHS.`;

export async function ensureCandidateDirectory(root: string, path: string) {
  const relative = NodePath.relative(root, path);
  if (relative === ".." || relative.startsWith("../") || NodePath.isAbsolute(relative))
    throw new Error("Unsafe candidate directory");
  if ((await NodeFS.promises.realpath(root)) !== root) throw new Error("Unsafe candidate root");
  let current = root;
  for (const part of relative.split(NodePath.sep).filter(Boolean)) {
    current = NodePath.join(current, part);
    try {
      await NodeFS.promises.mkdir(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!(await NodeFS.promises.lstat(current)).isDirectory())
      throw new Error("Unsafe candidate directory");
  }
}

interface CandidateCommand {
  checkout: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  binary: string;
  args: readonly string[];
  install?: boolean;
  registryFile?: string;
  cache?: string;
  localConnections?: boolean;
  native?: boolean;
}

export function isolatedCommand(input: CandidateCommand) {
  try {
    return prepareCommand(input);
  } catch {
    return null;
  }
}

function prepareCommand({
  checkout,
  cwd,
  env,
  binary,
  args,
  install,
  registryFile,
  cache,
  localConnections,
  native,
}: CandidateCommand) {
  if (!isolationName) return null;
  const home = env.HOME!;
  const writable = [...new Set([checkout, home, env.TMPDIR!, ...(cache ? [cache] : [])])];
  // These roots are created by the verifier. Never follow a replacement link between steps.
  if (
    writable.some((dir) => NodeFS.realpathSync(dir) !== dir) ||
    !(NodeFS.realpathSync(cwd) + "/").startsWith(checkout + "/")
  )
    return null;
  const paths = (env.PATH ?? "").split(":").filter((dir) => NodePath.isAbsolute(dir));
  const files = new Set<string>();
  const trees = new Set<string>();
  const owner = NodeOS.homedir();
  const privateRoots = [
    NodePath.join(owner, ".t3"),
    NodePath.join(owner, ".anduril"),
    NodePath.join(owner, ".local/state/software-factory"),
    process.env.T3CODE_HOME,
    process.env.ANDURIL_HOME,
    process.env.FACTORY_STATE_DIR,
  ].flatMap((dir) =>
    dir ? [NodeFS.existsSync(dir) ? NodeFS.realpathSync(dir) : NodePath.resolve(dir)] : [],
  );
  const contains = (a: string, b: string) => a === "/" || b === a || b.startsWith(a + "/");
  const addToolFolder = (dir: string) => {
    const real = NodeFS.realpathSync(dir);
    if (
      contains(real, owner) ||
      privateRoots.some((root) => contains(real, root) || contains(root, real)) ||
      !NodeFS.statSync(real).isDirectory()
    )
      return false;
    trees.add(real);
    return true;
  };
  const lookup = (name: string) => {
    if (name.includes("/")) return undefined;
    const matches = paths
      .map((dir) => NodePath.join(dir, name))
      .filter((file) => {
        try {
          NodeFS.accessSync(file, NodeFS.constants.X_OK);
          return NodeFS.statSync(file).isFile();
        } catch {
          return false;
        }
      });
    const direct = matches.find(
      (file) =>
        !file.includes("/shims/") &&
        !["vp", "volta", "mise", "asdf"].includes(NodePath.basename(NodeFS.realpathSync(file))),
    );
    if (direct || !matches[0]) return direct;
    // Resolve managed installations without executing a shim in the candidate checkout.
    if (/^[a-zA-Z0-9_.-]+$/.test(name)) {
      for (const pattern of [
        ".volta/tools/image/node/*/bin",
        ".local/share/mise/installs/*/*/bin",
        ".asdf/installs/*/*/bin",
      ]) {
        const installed = NodeFS.globSync(pattern + "/" + name, { cwd: owner }).sort((a, b) =>
          b.localeCompare(a, undefined, { numeric: true }),
        )[0];
        if (installed) return NodePath.join(owner, installed);
      }
    }
    return matches[0];
  };
  const node =
    lookup("node") ??
    (NodePath.basename(process.execPath) === "node" ? process.execPath : undefined);
  for (const name of new Set([
    "node",
    "npm",
    "npx",
    "pnpm",
    "yarn",
    "bun",
    "pod",
    "gradle",
    "vite",
    binary,
  ])) {
    let file = name === "node" ? node : lookup(name);
    if (file?.startsWith(NodePath.join(owner, ".cargo/bin/"))) {
      const toolchain = NodeFS.globSync(".rustup/toolchains/*/bin/" + name, { cwd: owner })
        .sort()
        .find((path) => path.includes("/stable-"));
      if (toolchain) file = NodePath.join(owner, toolchain);
    }
    if (!file) continue;
    const real = NodeFS.realpathSync(file);
    files.add(file);
    files.add(real);
    const pkg = real.match(/^(.+\/node_modules\/(?:npm|pnpm|corepack|yarn|vite))\//)?.[1];
    if (pkg) trees.add(pkg);
    const bin = NodePath.dirname(real);
    if (NodePath.basename(bin) === "bin" && !bin.startsWith("/usr/") && bin !== "/bin") {
      addToolFolder(bin);
      const prefix = NodePath.dirname(bin);
      for (const sub of ["lib", "libexec", "share", "include", "pkg"]) {
        const dir = NodePath.join(prefix, sub);
        if (
          NodeFS.existsSync(dir) &&
          prefix !== owner &&
          ![".cargo", ".bun", ".volta"].includes(NodePath.basename(prefix))
        )
          addToolFolder(dir);
      }
    }
    if (name === binary) binary = file;
  }
  for (const dir of (process.env.ANDURIL_VERIFIER_READ_ONLY_PATHS ?? "").split(
    NodePath.delimiter,
  )) {
    if (dir && (!NodePath.isAbsolute(dir) || !addToolFolder(dir))) return null;
  }
  if (["cargo", "rustc", "rustup"].includes(NodePath.basename(binary))) {
    const rustup = NodePath.join(NodeOS.homedir(), ".rustup", "toolchains");
    if (NodeFS.existsSync(rustup)) trees.add(rustup);
  }
  for (const dir of [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, env.JAVA_HOME, env.DEVELOPER_DIR]) {
    if (dir && NodeFS.existsSync(dir) && !addToolFolder(dir)) return null;
  }
  if (install && registryFile) {
    const file = NodeFS.realpathSync(registryFile);
    files.add(file);
    env = { ...env, npm_config_userconfig: file, pnpm_config_userconfig: file };
  }
  const nodeBin = node ? NodePath.dirname(node) : "/usr/bin";
  const childEnv = {
    ...env,
    // npm prepends ancestor node_modules folders that sandboxed PATH searches cannot traverse.
    npm_config_script_shell: "/bin/sh",
    ...(install && host === "darwin"
      ? {
          SSL_CERT_FILE: "/private/etc/ssl/cert.pem",
          GIT_SSL_CAINFO: "/private/etc/ssl/cert.pem",
          CURL_CA_BUNDLE: "/private/etc/ssl/cert.pem",
        }
      : {}),
    PATH: [
      nodeBin,
      ...(NodePath.isAbsolute(binary) ? [NodePath.dirname(binary)] : []),
      ...(isolationName === "sandbox-exec"
        ? [
            "/Applications/Xcode.app/Contents/Developer/usr/bin",
            "/Library/Developer/CommandLineTools/usr/bin",
            "/bin",
            "/usr/bin",
          ]
        : []),
      ...paths,
    ].join(":"),
  };
  if (isolationName === "sandbox-exec") {
    const params: string[] = [];
    const rule = (dir: string, kind: string, write = false) => {
      const key = "P" + params.length;
      params.push("-D", key + "=" + dir);
      return `(allow file-test-existence file-read-metadata (path-ancestors (param "${key}")))
(allow file-test-existence file-read* file-map-executable ${write ? "file-write*" : ""} (${kind} (param "${key}")))`;
    };
    // Workspace discovery walks up from the clone. Only these ancestor probes may see ENOENT.
    const ancestors: string[] = [];
    const parents = new Set<string>();
    for (const root of [checkout, ...files, ...trees]) {
      for (let dir = NodePath.dirname(root); !parents.has(dir); dir = NodePath.dirname(dir))
        parents.add(dir);
    }
    for (const dir of parents) {
      for (const file of ["package.json", "pnpm-workspace.yaml"]) {
        const key = "A" + params.length;
        params.push("-D", key + "=" + NodePath.join(dir, file));
        ancestors.push('(allow file-test-existence (literal (param "' + key + '")))');
      }
    }
    const profile = [
      macBase,
      ...ancestors,
      ...writable.map((dir) => rule(dir, "subpath", true)),
      ...[...files].map((file) => rule(file, "literal")),
      ...[...trees].map((dir) => rule(dir, "subpath")),
      native
        ? '(allow file-read* file-test-existence (subpath "/dev/fd")) (allow file-read-metadata file-test-existence (literal "/Applications" "/Library" "/private" "/private/var")) (allow file-read* file-test-existence (literal "/var/select/developer_dir" "/Library/Preferences/com.apple.dt.Xcode.plist")) (allow mach-lookup (global-name "com.apple.cfprefsd.daemon"))'
        : "",
      localConnections || native
        ? '(allow network-bind (local ip "localhost:*")) (allow network-inbound (local ip "localhost:*") (remote ip "localhost:*")) (allow network-outbound (remote ip "localhost:*"))'
        : "",
      install
        ? '(allow file-read-metadata file-test-existence (literal "/var") (subpath "/var/run")) (allow network-outbound) (allow mach-lookup (global-name "com.apple.mDNSResponder" "com.apple.system.opendirectoryd.libinfo" "com.apple.dnssd.service" "com.apple.networkd" "com.apple.SystemConfiguration.configd") (global-name "com.apple.trustd.agent")) (allow file-read* file-test-existence (literal "/etc" "/etc/ssl/cert.pem" "/private/etc/resolv.conf" "/private/etc/hosts" "/private/var/run/mDNSResponder" "/private/var/run/resolv.conf" "/private/var/select/developer_dir") (literal "/opt/homebrew/etc/openssl@3/cert.pem" "/opt/homebrew/etc/ca-certificates/cert.pem") (subpath "/private/etc/ssl"))'
        : "",
    ].join("\n");
    return {
      file: "/usr/bin/sandbox-exec",
      args: [...params, "-p", profile, binary, ...args],
      env: childEnv,
    };
  }
  const mounts = [...linuxBase];
  if (install) {
    mounts.push("--share-net");
    for (const path of ["/etc/resolv.conf", "/etc/hosts", "/etc/ssl", "/etc/nsswitch.conf"])
      mounts.push("--ro-bind-try", path, path);
  }
  for (const path of [...trees, ...files]) {
    if (path.startsWith("/usr/") || path.startsWith("/bin/")) continue;
    if ([...trees].some((dir) => path.startsWith(dir + "/"))) continue;
    const target = NodeFS.realpathSync(path);
    if (target !== path && files.has(target)) mounts.push("--symlink", target, path);
    else mounts.push("--ro-bind", path, path);
  }
  for (const dir of writable) mounts.push("--bind", dir, dir);
  mounts.push("--remount-ro", "/");
  return {
    file: "/usr/bin/bwrap",
    args: [...mounts, "--chdir", cwd, "--", binary, ...args],
    env: childEnv,
  };
}

export function killCandidate(child: NodeChildProcess.ChildProcess) {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* The group has exited. */
    }
  }
}

export async function runIsolated(
  input: CandidateCommand,
  timeout: number,
  maxBuffer: number,
  signal: AbortSignal,
) {
  const command = isolatedCommand(input);
  if (!command || signal.aborted) throw new Error(isolationProblem);
  return new Promise<{ code: number | null; output: string; limited: boolean }>(
    (resolve, reject) => {
      const child = NodeChildProcess.spawn(command.file, command.args, {
        cwd: input.cwd,
        env: command.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let limited = false;
      const stop = () => {
        limited = true;
        killCandidate(child);
        child.stdout.destroy();
        child.stderr.destroy();
      };
      const deadline = AbortSignal.timeout(timeout);
      deadline.addEventListener("abort", stop, { once: true });
      signal.addEventListener("abort", stop, { once: true });
      const chunks: Buffer[] = [];
      let bytes = 0;
      const keep = (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBuffer) stop();
        else chunks.push(chunk);
      };
      child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      child.once("error", reject);
      child.once("exit", () => killCandidate(child));
      child.once("close", (code) => {
        deadline.removeEventListener("abort", stop);
        signal.removeEventListener("abort", stop);
        const output = Buffer.concat(chunks).toString();
        if (
          !limited &&
          code !== 0 &&
          (/^(?:bwrap|sandbox-exec):/m.test(output) || code === 126 || code === 127)
        )
          return reject(new Error(toolProblem(input.binary)));
        resolve({ code, output, limited });
      });
    },
  );
}
