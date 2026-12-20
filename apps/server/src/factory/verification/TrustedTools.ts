// oxlint-disable effecttsgo/node-builtin-import -- Resolve installed executables before handing control to project code.
import * as Effect from "effect/Effect";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// Git also uses PATH for helpers. Keep local proof reads independent of the server's launch directory.
const systemGit = NodePath.sep === "\\" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git";
export const gitEnvironment = {
  PATH:
    NodePath.dirname(systemGit) +
    NodePath.delimiter +
    (NodePath.sep === "\\" ? "C:\\Windows\\System32" : "/bin"),
  GIT_CONFIG_GLOBAL: NodePath.sep === "\\" ? "NUL" : "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
};

function real(path: string) {
  try {
    return NodeFS.realpathSync.native(path);
  } catch {
    return undefined;
  }
}

const gitProblem = "Install Git outside the project to run this check.";
export const metadataProblem = "Check the Git worktree metadata and try again.";
const maxWorktrees = 1024;

function pointer(path: string, allowEmpty = false) {
  const info = NodeFS.lstatSync(path);
  if (!info.isFile() || info.size > 8192) throw new Error(metadataProblem);
  const bytes = NodeFS.readFileSync(path);
  if (bytes.length > 8192) throw new Error(metadataProblem);
  const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trimEnd();
  if ((!allowEmpty && !value.trim()) || /[\r\n\0]/.test(value)) throw new Error(metadataProblem);
  return value;
}

// Git creates the entry before writing gitdir and removes worktrees/ with its last entry.
function ifPresent<A>(read: () => A) {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function linkedWorktrees(common: string) {
  const linked = NodePath.join(common, "worktrees");
  const info = NodeFS.lstatSync(linked, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isDirectory()) throw new Error(metadataProblem);
  const folder = ifPresent(() => NodeFS.opendirSync(linked));
  if (!folder) return [];
  const roots: string[] = [];
  try {
    for (;;) {
      const entry = ifPresent(() => folder.readSync());
      if (!entry) return roots;
      if (!entry.isDirectory()) continue;
      const path = NodePath.join(linked, entry.name);
      const target = ifPresent(() => pointer(NodePath.join(path, "gitdir"), true));
      if (!target) continue;
      if (roots.length >= maxWorktrees) throw new Error(metadataProblem);
      const resolved = NodePath.resolve(path, target);
      roots.push(
        target.endsWith("/.git") || target.endsWith(NodePath.sep + ".git")
          ? NodePath.dirname(resolved)
          : resolved,
      );
    }
  } finally {
    folder.closeSync();
  }
}

// Read worktree pointers without invoking the Git executable we are still selecting.
function repositoryRoots(root: string) {
  try {
    for (let dir = real(root) ?? NodePath.resolve(root); ; dir = NodePath.dirname(dir)) {
      const dot = NodePath.join(dir, ".git");
      const info = NodeFS.lstatSync(dot, { throwIfNoEntry: false });
      if (!info) {
        if (NodePath.dirname(dir) === dir) return [];
        continue;
      }
      let admin = dot;
      if (info.isSymbolicLink()) {
        admin = NodeFS.realpathSync.native(dot);
        if (!NodeFS.statSync(admin).isDirectory()) throw new Error(metadataProblem);
      } else if (!info.isDirectory()) {
        const gitdir = pointer(dot).match(/^gitdir: (.+)$/)?.[1];
        if (!gitdir?.trim()) throw new Error(metadataProblem);
        admin = NodePath.resolve(dir, gitdir);
      }
      const commonFile = NodePath.join(admin, "commondir");
      const common = NodeFS.lstatSync(commonFile, { throwIfNoEntry: false })
        ? NodePath.resolve(admin, pointer(commonFile))
        : admin;
      if (!NodeFS.statSync(common).isDirectory()) throw new Error(metadataProblem);
      const roots = [dir, admin, common];
      if (NodePath.basename(common) === ".git") roots.push(NodePath.dirname(common));
      return [...roots, ...linkedWorktrees(common)];
    }
  } catch {
    throw new Error(metadataProblem);
  }
}

// A packaged server may itself be installed under a Git-managed tool prefix.
let factoryRoots: string[] | undefined;

export const toolLookup = <A>(lookup: () => A) =>
  Effect.try({
    try: lookup,
    catch: (cause) =>
      cause instanceof Error && cause.message === metadataProblem ? metadataProblem : gitProblem,
  });

export function stateRoots() {
  const owner = NodeOS.homedir();
  return [
    NodePath.join(owner, ".t3"),
    NodePath.join(owner, ".anduril"),
    NodePath.join(owner, ".local/state/software-factory"),
    process.env.T3CODE_HOME,
    process.env.ANDURIL_HOME,
    process.env.FACTORY_STATE_DIR,
  ].flatMap((dir) => (dir ? [NodePath.resolve(dir)] : []));
}

export function toolPolicy(roots: readonly string[], writable: readonly string[] = []) {
  factoryRoots ??= NodeFS.existsSync(NodePath.join(import.meta.dirname, "TrustedTools.ts"))
    ? repositoryRoots(import.meta.dirname)
    : [];
  const blocked = new Set<string>();
  for (const root of [
    ...factoryRoots,
    ...stateRoots(),
    ...roots,
    ...writable,
    ...[...new Set(roots)].flatMap(repositoryRoots),
  ]) {
    blocked.add(NodePath.resolve(root));
    blocked.add(real(root) ?? NodePath.resolve(root));
  }
  const outside = (candidate: string) => {
    for (const root of blocked) {
      const relative = NodePath.relative(root, candidate);
      if (
        relative !== ".." &&
        !relative.startsWith(".." + NodePath.sep) &&
        !NodePath.isAbsolute(relative)
      )
        return false;
    }
    return true;
  };
  const allowed = (path: string) => {
    if (!NodePath.isAbsolute(path) || !outside(NodePath.resolve(path))) return false;
    const target = real(path);
    return !!target && outside(target);
  };
  const directories = (path: string) => path.split(NodePath.delimiter).filter(allowed);
  return { allowed, directories };
}

export const outsideProject = (path: string, roots: readonly string[]) =>
  toolPolicy(roots).allowed(path);

export const scriptPath = (root: string, original = root) =>
  toolPolicy([root, original])
    .directories(process.env.PATH ?? "")
    .join(NodePath.delimiter) || gitEnvironment.PATH;

export const fetchEnvironment = (repo: string, source = process.env) => ({
  ...source,
  PATH:
    toolPolicy([repo])
      .directories(source.PATH ?? "")
      .join(NodePath.delimiter) || gitEnvironment.PATH,
  GIT_TERMINAL_PROMPT: "0",
});

function executable(path: string) {
  try {
    NodeFS.accessSync(path, NodeFS.constants.X_OK);
    return NodeFS.statSync(path).isFile();
  } catch {
    return false;
  }
}

export function resolveGit(
  roots: readonly string[],
  {
    preferred = systemGit,
    path = process.env.PATH ?? "",
    writable = [],
  }: {
    preferred?: string;
    path?: string;
    writable?: readonly string[];
  } = {},
) {
  const { allowed, directories } = toolPolicy(roots, writable);
  if (allowed(preferred) && executable(preferred)) return NodeFS.realpathSync.native(preferred);
  for (const dir of directories(path)) {
    const file = NodePath.join(dir, NodePath.basename(systemGit));
    if (allowed(file) && executable(file)) {
      return NodeFS.realpathSync.native(file);
    }
  }
  throw new Error(gitProblem);
}

export function hostToolEnvironment(source: NodeJS.ProcessEnv, roots: readonly string[] = []) {
  const env: Record<string, string> = {};
  for (const name of [
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "USERPROFILE",
    "SystemRoot",
    "LOCALAPPDATA",
    "APPDATA",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "ANDROID_AVD_HOME",
    "ANDROID_USER_HOME",
    "ANDROID_EMULATOR_HOME",
    "JAVA_HOME",
    "ANDROID_HOME",
    "ANDROID_SDK_ROOT",
    "ADB_SERVER_SOCKET",
    "DEVELOPER_DIR",
  ]) {
    const value = source[name];
    if (value) env[name] = value;
  }
  env.PATH =
    toolPolicy(roots)
      .directories(source.PATH ?? "")
      .join(NodePath.delimiter) || gitEnvironment.PATH;
  return env;
}

export function installedTool(binary: string, roots: readonly string[] = []) {
  const { allowed, directories } = toolPolicy(roots);
  const candidates = NodePath.isAbsolute(binary)
    ? [binary]
    : directories(process.env.PATH ?? "/usr/bin:/bin").map((dir) => NodePath.join(dir, binary));
  for (const path of candidates) {
    if (allowed(path) && executable(path)) return NodeFS.realpathSync.native(path);
  }
  throw new Error(`Install ${NodePath.basename(binary)} outside the project to run this check.`);
}
