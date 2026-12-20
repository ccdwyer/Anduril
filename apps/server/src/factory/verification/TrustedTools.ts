// oxlint-disable effecttsgo/node-builtin-import -- Resolve installed executables before handing control to project code.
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
    return NodeFS.realpathSync(path);
  } catch {
    return undefined;
  }
}

function pointer(path: string) {
  const info = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size > 8192) return undefined;
  return NodeFS.readFileSync(path, "utf8").trim();
}

// Read worktree pointers without invoking the Git executable we are still selecting.
function repositoryRoots(root: string) {
  for (let dir = root; ; dir = NodePath.dirname(dir)) {
    const dot = NodePath.join(dir, ".git");
    if (NodeFS.existsSync(dot)) {
      const gitdir = pointer(dot)?.match(/^gitdir: (.+)$/)?.[1];
      if (!gitdir && !NodeFS.statSync(dot).isDirectory()) return [dir];
      const admin = gitdir ? NodePath.resolve(dir, gitdir) : dot;
      const common = NodePath.resolve(admin, pointer(NodePath.join(admin, "commondir")) ?? ".");
      const roots = [dir, common];
      if (NodePath.basename(common) === ".git") roots.push(NodePath.dirname(common));
      const linked = NodePath.join(common, "worktrees");
      if (NodeFS.existsSync(linked)) {
        for (const name of NodeFS.readdirSync(linked)) {
          const entry = NodePath.join(linked, name);
          const target = pointer(NodePath.join(entry, "gitdir"));
          if (target) roots.push(NodePath.dirname(NodePath.resolve(entry, target)));
        }
      }
      return roots;
    }
    if (NodePath.dirname(dir) === dir) return [];
  }
}

// A packaged server may itself be installed under a Git-managed tool prefix.
const factoryRoots = NodeFS.existsSync(NodePath.join(import.meta.dirname, "TrustedTools.ts"))
  ? repositoryRoots(import.meta.dirname)
  : [];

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

export function toolPolicy(roots: readonly string[]) {
  const blocked = new Set<string>();
  for (const root of [
    ...factoryRoots,
    ...stateRoots(),
    ...roots,
    ...roots.flatMap((dir) => repositoryRoots(real(dir) ?? NodePath.resolve(dir))),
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

export const gitProblem = "Install Git outside the project to run this check.";
let fallback: { path: string; file: string; target: string } | undefined;

export function resolveGit(
  roots: readonly string[],
  preferred = systemGit,
  path = process.env.PATH ?? "",
) {
  const { allowed, directories } = toolPolicy(roots);
  if (allowed(preferred) && executable(preferred)) return NodeFS.realpathSync(preferred);
  if (
    fallback?.path === path &&
    allowed(fallback.file) &&
    allowed(fallback.target) &&
    executable(fallback.target)
  ) {
    return fallback.target;
  }
  for (const dir of directories(path)) {
    const file = NodePath.join(dir, NodePath.basename(systemGit));
    if (allowed(file) && executable(file)) {
      fallback = { path, file, target: NodeFS.realpathSync(file) };
      return fallback.target;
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
    if (allowed(path) && executable(path)) return NodeFS.realpathSync(path);
  }
  throw new Error(`Install ${NodePath.basename(binary)} outside the project to run this check.`);
}
