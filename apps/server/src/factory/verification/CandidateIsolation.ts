// oxlint-disable effecttsgo/node-builtin-import -- The verifier launches OS sandbox tools and supervises their process groups.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { stateRoots, toolPolicy, metadataProblem } from "./TrustedTools.ts";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";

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

const probes = new Map<string | undefined, { promise: Promise<boolean>; retryAt: number }>();

export function isolationAvailable(repo?: string | AbortSignal) {
  const project = typeof repo === "string" ? repo : undefined;
  const current = probes.get(project);
  if (current && performance.now() < current.retryAt) return current.promise;
  if (!current && probes.size >= 64) probes.delete(probes.keys().next().value);
  const entry = {
    retryAt: Infinity,
    promise: probeIsolation(project)
      .catch(() => false)
      .then((ok) => {
        entry.retryAt = performance.now() + (ok ? 300_000 : 30_000);
        return ok;
      }),
  };
  probes.set(project, entry);
  return entry.promise;
}

export async function probeIsolation(original?: string) {
  let root: string | undefined;
  try {
    root = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "candidate-probe-"));
    const cwd = await NodeFS.promises.realpath(root);
    const result = await runIsolated(
      {
        checkout: cwd,
        original,
        cwd,
        env: { HOME: cwd, TMPDIR: cwd, PATH: process.env.PATH },
        binary: "/usr/bin/true",
        args: [],
      },
      3000,
      4096,
      new AbortController().signal,
    );
    return result.code === 0 && !result.limited;
  } catch {
    return false;
  } finally {
    if (root)
      await NodeFS.promises.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

const toolProblem = (binary: string) =>
  `${NodePath.basename(binary)} could not start in isolation, so install it on PATH or add its tool folder to ANDURIL_VERIFIER_READ_ONLY_PATHS.`;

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
  original?: string | undefined;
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
  // Only the host resolver reads pins. Never add this directory to the child’s mounts or environment.
  pinSource?: { root: string; missing: (tool: string, version: string) => void };
}

class IsolationError extends Schema.TaggedError<IsolationError>()("IsolationError", {
  message: Schema.String,
}) {}

const isIsolationError = Schema.is(IsolationError);
const isolationError = (message: string) => new IsolationError({ message });

export const isolationFailure = (error: unknown) =>
  isIsolationError(error) || (error instanceof Error && error.message === metadataProblem)
    ? error.message
    : isolationProblem;

export function isolatedCommand(input: CandidateCommand) {
  try {
    return prepareCommand(input);
  } catch (error) {
    return { problem: isolationFailure(error) };
  }
}

// Only the trusted launcher inherits fd 3. The command gets stdin/out/err and cannot
// impersonate a launch failure through its output or exit code.
const launcher = `
  const fs = require("node:fs");
  const missing = () => { fs.writeSync(3, "missing"); process.exitCode = 1; };
  let child;
  try { child = require("node:child_process").spawn(process.argv[1], process.argv.slice(2), {stdio:"inherit"}); }
  catch { missing(); }
  if (child) {
    child.once("spawn", () => { fs.writeSync(3, "started"); fs.closeSync(3); });
    child.once("error", missing);
    child.once("exit", (code, signal) => {
      if (signal) process.kill(process.pid, signal);
      else process.exitCode = code;
    });
  }
`;

export function launchStatus(child: NodeChildProcess.ChildProcess, binary: string) {
  let status = "";
  child.stdio[3]?.on("data", (chunk: Buffer) => {
    status += chunk.toString();
  });
  return () =>
    status === "started" ? null : status === "missing" ? toolProblem(binary) : isolationProblem;
}

// Homebrew Node reads this single file during OpenSSL startup, before the launcher can report a result.
export function homebrewNodeAccess(node: string, prefixes = ["/opt/homebrew", "/usr/local"]) {
  const real = NodeFS.realpathSync(node);
  for (const prefix of prefixes) {
    const relative = NodePath.relative(prefix, real);
    if (!/^Cellar\/node(?:@\d+)?\/[^/]+\/bin\/node$/.test(relative)) continue;
    const config = NodePath.join(prefix, "etc/openssl@3/openssl.cnf");
    if (
      NodeFS.existsSync(config) &&
      NodeFS.realpathSync(config) === config &&
      NodeFS.statSync(config).isFile()
    )
      return {
        parameter: "OPENSSL_CONFIG=" + config,
        profile:
          macBase + '\n(allow file-test-existence file-read* (literal (param "OPENSSL_CONFIG")))',
      };
  }
  return undefined;
}

const versionedPrefix =
  /^(?:\.nvm\/versions\/node|\.fnm\/node-versions|\.local\/share\/fnm\/node-versions|Library\/Application Support\/fnm\/node-versions|\.volta\/tools\/image\/[^/]+|\.local\/share\/mise\/installs\/[^/]+|\.asdf\/installs\/[^/]+|\.rustup\/toolchains)\/[^/]+(?:\/installation)?$/;

function readPinFile(dir: string, name: string) {
  const path = NodePath.join(dir, name);
  if (!NodeFS.existsSync(path)) return "";
  const fd = NodeFS.openSync(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024)
      throw isolationError(
        `Cannot read the tool version from ${name}. Use a regular file smaller than 1 MiB.`,
      );
    return NodeFS.readFileSync(fd, "utf8");
  } finally {
    NodeFS.closeSync(fd);
  }
}

function toolPin(checkout: string, cwd: string, tool: string) {
  for (let dir = NodeFS.realpathSync(cwd); ; dir = NodePath.dirname(dir)) {
    for (const name of ["mise.toml", ".mise.toml"]) {
      const text = readPinFile(dir, name);
      if (!text) continue;
      const { tools } = parseToml(text);
      if (tools && typeof tools === "object" && tool in tools) {
        const pin = (tools as Record<string, unknown>)[tool];
        if (typeof pin === "string") return pin;
        if (pin && typeof pin === "object" && "version" in pin && typeof pin.version === "string")
          return pin.version;
        throw isolationError(
          `Cannot resolve the ${tool} version in ${name}. Specify a single installed version.`,
        );
      }
    }
    for (const line of readPinFile(dir, ".tool-versions").split("\n")) {
      const [key, pin] = line.trim().split(/\s+/);
      if (pin && (key === tool || (tool === "node" && key === "nodejs"))) return pin;
    }
    const manifest = readPinFile(dir, "package.json");
    if (manifest) {
      const { volta } = JSON.parse(manifest) as { volta?: Record<string, unknown> };
      const pin = volta?.[tool];
      if (typeof pin === "string") return pin;
    }
    if (tool === "node") {
      const pin = readPinFile(dir, ".node-version").trim() || readPinFile(dir, ".nvmrc").trim();
      if (pin) return pin;
    }
    if (dir === checkout || checkout === cwd || NodePath.dirname(dir) === dir) break;
  }
  return undefined;
}

const nodeLtsMajors = new Map([
  ["argon", "4"],
  ["boron", "6"],
  ["carbon", "8"],
  ["dubnium", "10"],
  ["erbium", "12"],
  ["fermium", "14"],
  ["gallium", "16"],
  ["hydrogen", "18"],
  ["iron", "20"],
  ["jod", "22"],
  ["krypton", "24"],
  ["lithium", "26"],
]);

function managedTool(
  owner: string,
  checkout: string,
  cwd: string,
  name: string,
  shim: string,
  source?: CandidateCommand["pinSource"],
) {
  const manager = shim.includes("/.volta/")
    ? ".volta/tools/image"
    : shim.includes("/.asdf/")
      ? ".asdf/installs"
      : ".local/share/mise/installs";
  const tools =
    name === "node" || name === "npx" || name === "npm"
      ? ["node", "nodejs"]
      : name === "pytest" || name === "python3"
        ? ["python"]
        : name === "bundle"
          ? ["ruby"]
          : name === "go"
            ? ["go", "golang"]
            : [name];
  let pin: string | undefined;
  try {
    pin = toolPin(source?.root ?? checkout, source?.root ?? cwd, tools[0]!);
  } catch (error) {
    if (isIsolationError(error)) throw error;
    throw isolationError(
      `Cannot read the project’s version pin for ${name}. Check the tool configuration files in the checkout.`,
    );
  }
  if (pin === "latest" || pin === "system") pin = undefined;
  const evenNode = tools[0] === "node" && (pin === "lts" || pin === "lts/*");
  const namedLts =
    tools[0] === "node" && pin?.startsWith("lts/")
      ? nodeLtsMajors.get(pin.slice(4).toLowerCase())
      : undefined;
  const version = namedLts ?? pin?.replace(/^v(?=\d)/, "");
  const match = tools
    .flatMap((tool) => NodeFS.globSync(manager + "/" + tool + "/*/bin/" + name, { cwd: owner }))
    .map((file) => ({
      file,
      installed: NodePath.basename(NodePath.dirname(NodePath.dirname(file))).replace(
        /^v(?=\d)/,
        "",
      ),
    }))
    .filter(({ installed }) => {
      if (evenNode) return Number(installed.split(".")[0]) % 2 === 0;
      return !version || installed === version || installed.startsWith(version + ".");
    })
    .sort((a, b) => b.installed.localeCompare(a.installed, undefined, { numeric: true }))[0];
  if (match) return NodePath.join(owner, match.file);
  if (pin) {
    if (pin.length <= 64 && /^(?:v?\d+(?:\.\d+){0,3}|lts(?:\/(?:[a-z]+|\*))?)$/.test(pin))
      source?.missing(tools[0]!, pin);
    throw isolationError(
      `Install ${tools[0]} ${pin.slice(0, 64)} on the verification worker to run ${name}. The project's pinned version is unavailable.`,
    );
  }
  return undefined;
}

function prepareCommand({
  original,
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
  pinSource,
}: CandidateCommand) {
  if (!isolationName) throw isolationError(isolationProblem);
  const home = env.HOME!;
  const writable = [...new Set([checkout, home, env.TMPDIR!, ...(cache ? [cache] : [])])];
  // These roots are created by the verifier. Never follow a replacement link between steps.
  if (
    writable.some((dir) => !NodeFS.existsSync(dir) || NodeFS.realpathSync(dir) !== dir) ||
    !NodeFS.existsSync(cwd) ||
    !(NodeFS.realpathSync(cwd) + "/").startsWith(checkout + "/")
  )
    throw isolationError(
      "Verification blocked. The checkout, home or cache path is missing or unsafe. Recreate the verification workspace.",
    );
  // Native pnpm uses /tmp for store locks even with a private TMPDIR. Linux already mounts a private /tmp.
  if (isolationName === "sandbox-exec" && binary === "pnpm") {
    const runtime = NodePath.join(home, ".pnpm-runtime");
    if (!NodeFS.existsSync(runtime)) NodeFS.mkdirSync(runtime, { mode: 0o700 });
    if (!NodeFS.lstatSync(runtime).isDirectory()) throw isolationError(isolationProblem);
    env = { ...env, XDG_RUNTIME_DIR: runtime };
  }
  const policy = toolPolicy([checkout, original ?? pinSource?.root ?? checkout], writable);
  const paths = policy.directories(env.PATH ?? "");
  const files = new Set<string>();
  const trees = new Set<string>();
  const owner = NodeOS.homedir();
  const privateRoots = stateRoots().map((dir) =>
    NodeFS.existsSync(dir) ? NodeFS.realpathSync(dir) : dir,
  );
  const contains = (a: string, b: string) => a === "/" || b === a || b.startsWith(a + "/");
  const addToolFolder = (dir: string, canonical = false) => {
    const real = NodeFS.realpathSync(dir);
    if (
      (canonical && real !== dir) ||
      contains(real, owner) ||
      privateRoots.some((root) => contains(real, root) || contains(root, real)) ||
      !NodeFS.statSync(real).isDirectory()
    )
      return false;
    trees.add(real);
    return true;
  };
  const executable = (file: string) => {
    try {
      NodeFS.accessSync(file, NodeFS.constants.X_OK);
      return NodeFS.statSync(file).isFile() && policy.allowed(file);
    } catch {
      return false;
    }
  };
  const lookup = (name: string) => {
    if (NodePath.isAbsolute(name)) return executable(name) ? name : undefined;
    if (name.includes("/")) return undefined;
    const matches = paths.map((dir) => NodePath.join(dir, name)).filter(executable);
    const first = matches[0];
    if (!first) return undefined;
    if (
      (first.includes("/shims/") || first.includes("/.volta/bin/")) &&
      /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name)
    ) {
      const installed = managedTool(owner, checkout, cwd, name, first, pinSource);
      if (installed) return installed;
    }
    return (
      matches.find(
        (file) =>
          !file.includes("/shims/") &&
          !["vp", "volta", "mise", "asdf"].includes(NodePath.basename(NodeFS.realpathSync(file))),
      ) ?? first
    );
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
    if (!name.includes("/") && file?.startsWith(NodePath.join(owner, ".cargo/bin/"))) {
      const toolchain = NodeFS.globSync(".rustup/toolchains/*/bin/" + name, { cwd: owner })
        .sort()
        .find((path) => path.includes("/stable-"));
      if (toolchain) file = NodePath.join(owner, toolchain);
    }
    if (!file || !executable(file)) {
      if (name === binary && !binary.startsWith("./")) throw isolationError(toolProblem(binary));
      continue;
    }
    const real = NodeFS.realpathSync(file);
    files.add(file);
    files.add(real);
    const pkg = real.match(/^(.+\/node_modules\/(?:npm|pnpm|corepack|yarn|vite))\//)?.[1];
    // The resolved package root must still name the same package when mounted.
    if (pkg) addToolFolder(pkg, true);
    const bin = NodePath.dirname(real);
    if (NodePath.basename(bin) === "bin" && !bin.startsWith("/usr/") && bin !== "/bin") {
      const prefix = NodePath.dirname(bin);
      const personal = contains(owner, real);
      if (!personal) addToolFolder(bin);
      if (!personal || versionedPrefix.test(NodePath.relative(owner, prefix))) {
        for (const sub of ["lib", "libexec", "share", "include", "pkg"]) {
          const dir = NodePath.join(prefix, sub);
          if (NodeFS.existsSync(dir) && (!personal || contains(prefix, NodeFS.realpathSync(dir))))
            addToolFolder(dir);
        }
      }
    }
    // Native pnpm probes for global shim metadata beside argv[0] when launched via a link.
    if (name === binary) binary = real.endsWith("/node_modules/pnpm/pnpm") ? real : file;
  }
  for (const dir of (process.env.ANDURIL_VERIFIER_READ_ONLY_PATHS ?? "").split(
    NodePath.delimiter,
  )) {
    if (dir && (!NodePath.isAbsolute(dir) || !NodeFS.existsSync(dir) || !addToolFolder(dir)))
      throw isolationError(
        "Verification blocked. Remove the missing or unsafe folder from ANDURIL_VERIFIER_READ_ONLY_PATHS.",
      );
  }
  if (["cargo", "rustc", "rustup"].includes(NodePath.basename(binary))) {
    const rustup = NodePath.join(NodeOS.homedir(), ".rustup", "toolchains");
    if (NodeFS.existsSync(rustup) && NodeFS.realpathSync(rustup) === rustup) addToolFolder(rustup);
  }
  for (const name of ["ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME", "DEVELOPER_DIR"]) {
    const dir = env[name];
    if (dir && NodeFS.existsSync(dir) && !addToolFolder(dir))
      throw isolationError(
        `Verification blocked. ${name} points to an unsafe folder. Set it to a dedicated tool directory.`,
      );
  }
  if (install && registryFile) {
    const file = NodeFS.realpathSync(registryFile);
    files.add(file);
    env = { ...env, npm_config_userconfig: file, pnpm_config_userconfig: file };
  }
  if (!node) throw isolationError(toolProblem("node"));
  const nodeBin = NodePath.dirname(node);
  const runtime = NodePath.basename(process.execPath) === "node" ? process.execPath : node;
  if (!executable(runtime)) throw isolationError(toolProblem("node"));
  files.add(NodeFS.realpathSync(runtime));
  const launch = [
    NodeFS.realpathSync(runtime),
    "--input-type=commonjs",
    "-e",
    launcher,
    "--",
    binary,
    ...args,
  ];
  const childEnv: NodeJS.ProcessEnv = {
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
      ...(isolationName === "sandbox-exec"
        ? [
            "/Applications/Xcode.app/Contents/Developer/usr/bin",
            "/Library/Developer/CommandLineTools/usr/bin",
            "/bin",
            "/usr/bin",
          ]
        : []),
      nodeBin,
      ...(NodePath.isAbsolute(binary) ? [NodePath.dirname(binary)] : []),
      ...paths,
    ].join(":"),
  };
  for (const key of Object.keys(childEnv)) {
    if (/^(NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*|BASH_ENV|ENV)$/i.test(key)) delete childEnv[key];
  }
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
    const config = homebrewNodeAccess(node);
    if (config) params.push("-D", config.parameter);
    const profile = [
      config?.profile ?? macBase,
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
      args: [...params, "-p", profile, ...launch],
      env: childEnv,
    };
  }
  const mounts = [...linuxBase];
  if (install) {
    mounts.push("--share-net");
    for (const path of [
      "/etc/resolv.conf",
      "/etc/hosts",
      "/etc/ssl",
      "/etc/pki",
      "/etc/ca-certificates",
      "/etc/nsswitch.conf",
    ])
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
    args: [...mounts, "--chdir", cwd, "--", ...launch],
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
  if ("problem" in command) throw isolationError(command.problem);
  if (signal.aborted)
    throw isolationError("Verification was cancelled before the command started.");
  return new Promise<{ code: number | null; output: string; limited: boolean }>(
    (resolve, reject) => {
      const child = NodeChildProcess.spawn(command.file, command.args, {
        cwd: input.cwd,
        env: command.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      });
      const problem = launchStatus(child, input.binary);
      let limited = false;
      const stop = () => {
        limited = true;
        killCandidate(child);
        child.stdout!.destroy();
        child.stderr!.destroy();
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
      child.stdout!.on("data", keep);
      child.stderr!.on("data", keep);
      child.once("error", reject);
      child.once("exit", () => killCandidate(child));
      child.once("close", (code) => {
        deadline.removeEventListener("abort", stop);
        signal.removeEventListener("abort", stop);
        const output = Buffer.concat(chunks).toString();
        const detail = problem();
        if (!limited && detail) return reject(isolationError(detail));
        resolve({ code, output, limited });
      });
    },
  );
}
