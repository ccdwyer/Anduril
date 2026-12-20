// oxlint-disable effecttsgo/node-builtin-import -- Resolve installed executables before handing control to project code.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Git also uses PATH for helpers. Keep local proof reads independent of the server's launch directory.
export const systemGit =
  NodePath.sep === "\\" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git";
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

export function outsideProject(path: string, roots: readonly string[]) {
  if (!NodePath.isAbsolute(path)) return false;
  try {
    for (const candidate of [NodePath.resolve(path), NodeFS.realpathSync(path)]) {
      if (candidate.split(NodePath.sep).includes(".bin")) return false;
      if (
        roots.some((root) => {
          const relative = NodePath.relative(root, candidate);
          return (
            relative !== ".." &&
            !relative.startsWith(".." + NodePath.sep) &&
            !NodePath.isAbsolute(relative)
          );
        })
      )
        return false;
      // A verifier may run in a disposable copy while PATH still points into the original repository.
      for (let dir = candidate; ; dir = NodePath.dirname(dir)) {
        if (NodeFS.existsSync(NodePath.join(dir, ".git"))) return false;
        if (dir === NodePath.dirname(dir)) break;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export const toolDirectories = (path: string, roots: readonly string[]) =>
  path.split(NodePath.delimiter).filter((dir) => outsideProject(dir, roots));

export const scriptPath = (root: string) =>
  toolDirectories(process.env.PATH ?? "/usr/bin:/bin", [root]).join(NodePath.delimiter) ||
  gitEnvironment.PATH;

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
    "ANDROID_HOME",
    "ANDROID_SDK_ROOT",
    "ADB_SERVER_SOCKET",
    "DEVELOPER_DIR",
  ]) {
    const value = source[name];
    if (value) env[name] = value;
  }
  env.PATH =
    toolDirectories(source.PATH ?? "", roots).join(NodePath.delimiter) || gitEnvironment.PATH;
  return env;
}

export function installedTool(binary: string, roots: readonly string[] = []) {
  const candidates = NodePath.isAbsolute(binary)
    ? [binary]
    : toolDirectories(process.env.PATH ?? "/usr/bin:/bin", []).map((dir) =>
        NodePath.join(dir, binary),
      );
  for (const path of candidates) {
    if (!outsideProject(path, roots)) continue;
    try {
      NodeFS.accessSync(path, NodeFS.constants.X_OK);
      if (NodeFS.statSync(path).isFile()) return NodeFS.realpathSync(path);
    } catch {
      continue;
    }
  }
  throw new Error(`Install ${NodePath.basename(binary)} outside the project to run this check.`);
}
