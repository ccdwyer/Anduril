// oxlint-disable effecttsgo/node-builtin-import -- The verifier launches OS sandbox tools and supervises their process groups.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

// oxlint-disable-next-line t3code/no-global-process-runtime -- The sandbox must match the kernel spawning the child, even when a device adapter supplies another platform.
const host = process.platform;
export const isolationName = host === "darwin" ? "sandbox-exec" : host === "linux" ? "bwrap" : null;
export const isolationProblem =
  "Builds and tests are blocked because this computer cannot isolate code. Use a Mac with sandbox-exec or install bubblewrap and enable user namespaces on Linux.";

const macBase = `(version 1)
(deny default)
(deny file-test-existence)
(allow file-test-existence (literal "/var" "/tmp" "/etc") (regex #"/package[.]json$"))
(allow process-exec process-fork sysctl-read)
(allow signal (target same-sandbox))
(allow file-test-existence file-read* file-map-executable
  (literal "/" "/dev/null" "/dev/random" "/dev/urandom" "/private/var/select/sh" "/private/etc/localtime")
  (subpath "/usr/bin" "/usr/lib" "/usr/share" "/bin" "/System/Library" "/Library/Apple" "/Library/Developer/CommandLineTools" "/Applications/Xcode.app" "/opt/homebrew/Cellar"))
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
  "--dir",
  "/tmp",
];

export async function isolationAvailable() {
  if (!isolationName) return false;
  try {
    const mac = isolationName === "sandbox-exec";
    await NodeUtil.promisify(NodeChildProcess.execFile)(
      mac ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap",
      [...(mac ? ["-p", macBase] : linuxBase), "/usr/bin/true"],
      { cwd: "/", env: {}, timeout: 3000 },
    );
    return true;
  } catch {
    return false;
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
}: CandidateCommand) {
  if (!isolationName) return null;
  const home = env.HOME!;
  const writable = [...new Set([checkout, home, env.TMPDIR!])];
  // These roots are created by the verifier. Never follow a replacement link between steps.
  if (
    writable.some((dir) => NodeFS.realpathSync(dir) !== dir) ||
    !(NodeFS.realpathSync(cwd) + "/").startsWith(checkout + "/")
  )
    return null;
  const paths = (env.PATH ?? "").split(":").filter((dir) => NodePath.isAbsolute(dir));
  const files = new Set([process.execPath]);
  const trees = new Set<string>();
  for (const name of ["npm", "npx", "pnpm", "yarn", "bun", "pod", "gradle", "vite"]) {
    let file = paths.map((dir) => NodePath.join(dir, name)).find((p) => NodeFS.existsSync(p));
    if (!file) continue;
    // A version-manager shim needs access to the user's settings. Prefer Node's bundled npm.
    if (
      (name === "npm" || name === "npx") &&
      NodePath.basename(NodeFS.realpathSync(file)) === "vp"
    ) {
      file = NodePath.join(NodePath.dirname(process.execPath), name);
      if (!NodeFS.existsSync(file)) continue;
    }
    const real = NodeFS.realpathSync(file);
    files.add(file);
    files.add(real);
    const pkg = real.match(/^(.+\/node_modules\/(?:npm|pnpm|corepack|yarn))\//)?.[1];
    if (pkg) trees.add(pkg);
    if (binary === name) binary = file;
  }
  for (const dir of [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, env.JAVA_HOME, env.DEVELOPER_DIR]) {
    if (dir && NodeFS.existsSync(dir)) trees.add(NodeFS.realpathSync(dir));
  }
  if (install && registryFile) {
    const file = NodeFS.realpathSync(registryFile);
    files.add(file);
    env = { ...env, npm_config_userconfig: file, pnpm_config_userconfig: file };
  }
  if (binary === "node") binary = process.execPath;
  const childEnv = {
    ...env,
    // npm prepends ancestor node_modules folders that sandboxed PATH searches cannot traverse.
    npm_config_script_shell: "/bin/sh",
    PATH: [
      NodePath.dirname(process.execPath),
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
    const params: string[] = ["-D", "NODEBIN=" + NodePath.dirname(process.execPath)];
    const rule = (dir: string, kind: string, write = false) => {
      const key = "P" + params.length;
      params.push("-D", key + "=" + dir);
      return `(allow file-test-existence file-read-metadata (path-ancestors (param "${key}")))
(allow file-test-existence file-read* file-map-executable ${write ? "file-write*" : ""} (${kind} (param "${key}")))`;
    };
    const profile = [
      macBase,
      '(allow file-test-existence (subpath (param "NODEBIN")))',
      ...writable.map((dir) => rule(dir, "subpath", true)),
      ...[...files].map((file) => rule(file, "literal")),
      ...[...trees].map((dir) => rule(dir, "subpath")),
      install
        ? '(allow network-outbound) (allow mach-lookup (global-name "com.apple.mDNSResponder") (global-name "com.apple.trustd.agent")) (allow file-read* (literal "/private/etc/resolv.conf" "/private/etc/hosts") (subpath "/private/etc/ssl"))'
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
    if (files.has(path) && [...trees].some((dir) => path.startsWith(dir + "/"))) continue;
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
        resolve({ code, output: Buffer.concat(chunks).toString(), limited });
      });
    },
  );
}
