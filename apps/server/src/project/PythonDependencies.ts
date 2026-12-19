import * as HostProcess from "@t3tools/shared/HostProcess";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { resolveCommandPaths } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Hex from "effect/encoding/Hex";

import * as ProcessRunner from "../processRunner.ts";

type Kind =
  | "none"
  | "ready"
  | "missing"
  | "manager-missing"
  | "ambiguous"
  | "unsupported"
  | "failed";
const status = (kind: Kind, fingerprint: string | null = null) => ({
  kind,
  manager: kind === "none" ? null : "Python",
  fingerprint,
});

const name = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/iu;
const version = /^(?:==|!=|~=|>=|<=|<|>)\s*\d[0-9a-z.+!_-]*(?:\.\*)?$/iu;

// Pass individual validated names to pip. A requirements file itself can redirect
// package sources, include other files or run installers from arbitrary URLs.
function requirements(text: string) {
  const packages: string[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.length > 512 || packages.length >= 128) return null;
    const match = /^([a-z0-9._-]+)(?:\[([a-z0-9._, -]+)\])?\s*([^#]*?)(?:\s+#.*)?$/iu.exec(line);
    if (!match) return null;
    const [, project = "", extras, constraints] = match;
    if (!name.test(project) || /\.(?:whl|zip|gz|tar|bz2|xz)$/iu.test(project)) return null;
    if (extras && !extras.split(",").every((extra) => name.test(extra.trim()))) return null;
    if (constraints && !constraints.split(",").every((part) => version.test(part.trim())))
      return null;
    packages.push(line.split(/\s+#/u)[0]!.replaceAll(/\s/gu, ""));
  }
  return packages;
}

const python = Effect.fn("PythonDependencies.python")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  for (const name of platform === "win32" ? ["py.exe", "python.exe"] : ["python3", "python"]) {
    const candidate = yield* resolveCommandPaths(name, { until: path.isAbsolute }).pipe(
      Effect.map((matches) => matches.find(path.isAbsolute)),
      Effect.timeout("3 seconds"),
      Effect.orElseSucceed(() => undefined),
    );
    if (!candidate || !path.isAbsolute(candidate)) continue;
    const command = yield* fs.realPath(candidate).pipe(Effect.orElseSucceed(() => null));
    if (!command || workspaceRelativeFilePath(command, root) !== null) continue;
    if (platform === "win32" && !command.toLowerCase().endsWith(".exe")) continue;
    return { command, args: name === "py.exe" ? ["-3"] : [] };
  }
  return null;
});

const stat = Effect.fn("PythonDependencies.stat")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );
});

const read = Effect.fn("PythonDependencies.read")(function* (file: string, limit: number) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* stat(file);
  if (info?.type !== "File" || info.size > limit) return null;
  const handle = yield* fs.open(file, { noFollow: (yield* HostProcess.Platform) !== "win32" });
  const bytes = Option.getOrElse(yield* handle.readAlloc(limit + 1), () => new Uint8Array());
  return bytes.length === Number(info.size) ? new TextDecoder().decode(bytes) : null;
}, Effect.scoped);

// Use only the host interpreter and its libraries. Running the project's Python, importing
// its packages or adding site-packages to sys.path would let a checkout run code during a check.
const checkEnvironment = `
import filecmp, os, pathlib, re, sys, sysconfig
from importlib import metadata
try:
    from packaging.requirements import Requirement
    from packaging.utils import canonicalize_name
except ImportError:
    try:
        from pip._vendor.packaging.requirements import Requirement
        from pip._vendor.packaging.utils import canonicalize_name
    except ImportError:
        Requirement = None
        def canonicalize_name(name):
            return re.sub(r"[-_.]+", "-", name).lower()
exe = pathlib.Path(sys.argv[1])
base = pathlib.Path(sys.executable)
if os.name == "nt":
    launchers = pathlib.Path(sysconfig.get_path("stdlib")) / "venv" / "scripts" / "nt"
    base = launchers / ("venvlauncher.exe" if (launchers / "venvlauncher.exe").exists() else "python.exe")
if not os.access(exe, os.X_OK) or not filecmp.cmp(base, exe, shallow=False):
    sys.exit(1)
prefix = str(exe.parent.parent)
scheme = "venv" if "venv" in sysconfig.get_scheme_names() else ("nt" if os.name == "nt" else "posix_prefix")
site = sysconfig.get_path("purelib", scheme=scheme, vars={"base":prefix, "platbase":prefix})
if exe.parent.parent not in pathlib.Path(site).resolve().parents:
    sys.exit(1)
installed = {canonicalize_name(pkg.metadata["Name"]):pkg.version for pkg in metadata.distributions(path=[site])}
for spec in sys.argv[2:]:
    if Requirement is None:
        if not installed.get(canonicalize_name(re.match(r"[a-zA-Z0-9._-]+", spec).group())):
            sys.exit(1)
        continue
    req = Requirement(spec)
    if installed[canonicalize_name(req.name)] not in req.specifier:
        sys.exit(1)
print("verified")
`;

const inspect = Effect.fn("PythonDependencies.inspect")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* stat(folder))?.type !== "Directory") return { status: status("unsupported") };
  const root = yield* fs.realPath(folder);
  const manifest = path.join(root, "requirements.txt");
  if (!(yield* stat(manifest))) return { status: status("none") };
  const text = yield* read(manifest, 16 * 1024);
  if (text === null) return { status: status("unsupported") };
  const packages = requirements(text);
  if (!packages) return { status: status("unsupported") };
  if (!packages.length) return { status: status("ready") };
  const digest = yield* Effect.promise(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode("requirements.txt\0" + text)),
  );
  const fingerprint = Hex.encode(new Uint8Array(digest));
  const windows = (yield* HostProcess.Platform) === "win32";
  const directory = path.join(root, ".venv");
  const bin = path.join(directory, windows ? "Scripts" : "bin");
  const executable = path.join(bin, windows ? "python.exe" : "python");
  const receipt = path.join(directory, ".anduril-requirements");
  const valid = Effect.gen(function* () {
    return (
      (yield* stat(directory))?.type === "Directory" &&
      (yield* stat(bin))?.type === "Directory" &&
      (yield* stat(executable))?.type === "File" &&
      (yield* stat(path.join(directory, "pyvenv.cfg")))?.type === "File"
    );
  });
  const host = yield* python(root);
  const existing = yield* stat(directory);
  if (existing) {
    // An existing environment may contain arbitrary startup scripts. Never run it
    // for detection, overwrite it or assume it satisfies a changed manifest.
    if (existing.type !== "Directory") return { status: status("unsupported") };
    if (host && (yield* valid) && (yield* read(receipt, 64)) === fingerprint) {
      const runner = yield* ProcessRunner.ProcessRunner;
      const result = yield* runner
        .run({
          command: host.command,
          args: [...host.args, "-I", "-B", "-c", checkEnvironment, executable, ...packages],
          cwd: yield* HostProcess.HomeDirectory,
          shell: false,
          timeout: "5 seconds",
          maxOutputBytes: 4096,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (
        result &&
        result.code === 0 &&
        !result.timedOut &&
        !result.stdoutTruncated &&
        result.stdout.trim() === "verified"
      )
        return { status: status("ready", fingerprint) };
    }
    return { status: status("ambiguous") };
  }
  if (!host) return { status: status("manager-missing") };
  return {
    status: status("missing", fingerprint),
    install: { directory, executable, receipt, valid, windows, packages, host, fingerprint },
  };
});

export const inspectPythonDependencies = Effect.fn("PythonDependencies.inspectPythonDependencies")(
  function* (root: string) {
    return (yield* inspect(root)).status;
  },
  Effect.orElseSucceed(() => status("failed")),
);

/**
 * Console scripts and activation files hold absolute paths, so in a copied environment they would
 * still run, and change, the one they came from. Point them at the copy, and leave out any that
 * cannot be rewritten: `python -m` does the same job.
 */
export const relocatePythonEnvironment = Effect.fn("PythonDependencies.relocatePythonEnvironment")(
  function* (sources: readonly string[], target: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const windows = (yield* HostProcess.Platform) === "win32";
    const directory = path.join(target, ".venv");
    const bin = path.join(directory, windows ? "Scripts" : "bin");
    const spellings = [...new Set(sources)].toSorted((a, b) => b.length - a.length);
    const from = new RegExp(
      `(?<![\\p{L}\\p{N}_.-])(?:${spellings
        .map((root) => root.replaceAll(/[\\^$.*+?()[\]{}|]/gu, "\\$&"))
        .join("|")})(?![\\p{L}\\p{N}_.-])`,
      windows ? "giu" : "gu",
    );
    const rewrite = (text: string) => text.replaceAll(from, () => target);
    const config = path.join(directory, "pyvenv.cfg");
    yield* fs.writeFileString(config, rewrite(yield* fs.readFileString(config)));

    // These are escaped differently by each shell, so a path with them cannot be swapped as text.
    const special = windows ? /["'`$!%\n]/u : /["'`$!%\n\\]/u;
    const swappable = ![...sources, target].some((root) => special.test(root));
    // venv quotes a path only if it needs it, so a bare one cannot become one with spaces.
    const bare = /^[\p{L}\p{N}_@+=:,./-]+$/u;
    const quoted = windows || bare.test(target) || !sources.some((root) => bare.test(root));
    const relocated = Effect.fnUntraced(function* (file: string) {
      const bytes = yield* fs.readFile(file);
      const original = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        catch: () => "binary" as const,
      }).pipe(Effect.orElseSucceed(() => null));
      if (original === null || original.includes("\0")) {
        const contents = Buffer.from(bytes);
        return spellings.some((root) => contents.includes(root)) ? null : undefined;
      }
      if (!swappable) return null;
      const text = rewrite(original);
      if (text === original) return undefined;
      const end = text.indexOf("\n");
      const shebang = text.slice(0, end);
      if (windows || end < 0 || !shebang.startsWith("#!" + directory + "/"))
        return quoted ? text : null;
      if (bare.test(target) && shebang.length <= 127) return text;
      // The kernel splits a shebang at spaces and cuts long ones. This is pip's own way around it.
      const [python, ...args] = shebang.slice(2 + target.length).split(" ");
      const command = [`"${target}${python}"`, ...args, '"$0"', '"$@"'].join(" ");
      return `#!/bin/sh\n'''exec' ${command}\n' '''\n${text.slice(end + 1)}`;
    });
    for (const entry of yield* fs.readDirectory(bin)) {
      const file = path.join(bin, entry);
      const { type } = yield* fs.lstat(file);
      if (type === "SymbolicLink") continue;
      // A Windows launcher has its interpreter's path embedded in the executable.
      const launcher = /\.exe$/iu.test(entry) && !/^pythonw?[\d.]*\.exe$/iu.test(entry);
      const text = type !== "File" || launcher ? null : yield* relocated(file);
      if (text === null) yield* fs.remove(file, { recursive: true });
      else if (text !== undefined) yield* fs.writeFileString(file, text);
    }
  },
);

export const installPythonDependencies = Effect.fn("PythonDependencies.installPythonDependencies")(
  function* (root: string, expectedFingerprint: string) {
    const current = yield* inspect(root);
    if (current.status.fingerprint !== expectedFingerprint) return status("failed");
    if (!current.install) return current.status;
    const { directory, executable, receipt, valid, windows, packages, host, fingerprint } =
      current.install;
    const fs = yield* FileSystem.FileSystem;
    const runner = yield* ProcessRunner.ProcessRunner;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "anduril-python-" });
    const run = (command: string, args: string[]) =>
      runner
        .run({
          command,
          args,
          cwd,
          shell: false,
          stdin: "",
          timeout: "3 minutes",
          maxOutputBytes: 32 * 1024,
          outputMode: "truncate",
          env: { PIP_CONFIG_FILE: windows ? "nul" : "/dev/null" },
        })
        .pipe(Effect.map(({ code, timedOut }) => code === 0 && !timedOut));

    yield* fs.makeDirectory(directory, { mode: 0o700 });
    const created = yield* fs.lstat(directory);
    if (created.type !== "Directory") return status("failed");
    return yield* Effect.gen(function* () {
      if (
        !(yield* run(host.command, [
          ...host.args,
          "-I",
          "-B",
          "-m",
          "venv",
          "--copies",
          directory,
        ])) ||
        !(yield* valid)
      )
        return status("failed");
      const installed = yield* run(executable, [
        "-I",
        "-B",
        "-m",
        "pip",
        "--isolated",
        "--require-virtualenv",
        "--disable-pip-version-check",
        "--no-input",
        "--no-cache-dir",
        "install",
        "--only-binary=:all:",
        "--index-url",
        "https://pypi.org/simple",
        "--",
        ...packages,
      ]);
      if (!installed || !(yield* valid)) return status("failed");
      yield* fs.writeFileString(receipt, fingerprint, { flag: "wx", mode: 0o600 });
      const after = yield* inspectPythonDependencies(root);
      return after.kind === "ready" && after.fingerprint === fingerprint ? after : status("failed");
    }).pipe(
      Effect.onExit((exit) => {
        if (exit._tag === "Success" && exit.value.kind === "ready") return Effect.void;
        return Effect.gen(function* () {
          const now = yield* fs.lstat(directory);
          if (
            now.type === "Directory" &&
            now.dev === created.dev &&
            Option.isSome(created.ino) &&
            Option.contains(now.ino, created.ino.value)
          )
            yield* fs.remove(directory, { recursive: true });
        }).pipe(Effect.ignore);
      }),
    );
  },
  Effect.scoped,
  Effect.orElseSucceed(() => status("failed")),
);
