import * as HostProcess from "@t3tools/shared/HostProcess";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { mergePathValues, SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Clock from "effect/Clock";
import { lock } from "proper-lockfile";
import * as Option from "effect/Option";

import { refreshWindowsPath } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";

export const computerExecutable = Effect.fn("ComputerTools.executable")(function* (
  name: string,
  excluded: readonly string[] = [],
) {
  const resolve = yield* SpawnExecutableResolution;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  // A relative PATH entry can select an executable from the checkout that started the server.
  const delimiter = platform === "win32" ? ";" : ":";
  const path = mergePathValues(env.PATH ?? env.Path ?? env.path, undefined, platform) ?? "";
  const PATH = path
    .split(delimiter)
    .filter((entry) => (platform === "win32" ? /^[a-z]:[\\/]/i.test(entry) : entry.startsWith("/")))
    .filter((entry) => excluded.every((root) => workspaceRelativeFilePath(entry, root) === null))
    .join(delimiter);
  return yield* Effect.tryPromise({
    try: async () => resolve(name, platform, { ...env, PATH }),
    catch: () => "unavailable" as const,
  }).pipe(
    Effect.timeout("3 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
});

/** A tool for use on a project, which must not come from the project's own folder. */
export const projectExecutable = Effect.fn("ComputerTools.projectExecutable")(
  function* (name: string, root: string) {
    const fs = yield* FileSystem.FileSystem;
    const realRoot = yield* fs.realPath(root);
    const file = yield* computerExecutable(name, [root, realRoot]);
    return file && workspaceRelativeFilePath(yield* fs.realPath(file), realRoot) === null
      ? file
      : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

const versions = {
  git: /^git version (\d+\.\d+\.\d+)\b/,
  node: /^v(\d+\.\d+\.\d+)\b/,
  npm: /^(\d+\.\d+\.\d+)\b/,
};

const checkVersion = Effect.fn("ComputerTools.checkVersion")(function* (
  tool: keyof typeof versions,
  command: string | undefined,
) {
  if (!command) return null;
  const runner = yield* ProcessRunner.ProcessRunner;
  const cwd = yield* HostProcess.HomeDirectory;
  const probe = (command: string, argument: string) =>
    runner.run({ command, args: [argument], cwd, timeout: "5 seconds", maxOutputBytes: 4096 }).pipe(
      Effect.map((result) =>
        result.code === 0 &&
        !result.timedOut &&
        !result.stdoutTruncated &&
        !result.stdoutInvalidUtf8
          ? result.stdout.trim()
          : null,
      ),
      Effect.orElseSucceed(() => null),
    );
  // On a fresh Mac, even --version on Apple's Git shim opens the install dialog.
  if (command === "/usr/bin/git" && (yield* HostProcess.Platform) === "darwin") {
    if (!(yield* probe("/usr/bin/xcode-select", "--print-path"))) return null;
  }
  const output = yield* probe(command, "--version");
  return output ? (versions[tool].exec(output)?.[1] ?? null) : null;
});

const checkTool = (tool: keyof typeof versions) =>
  computerExecutable(tool).pipe(Effect.flatMap((command) => checkVersion(tool, command)));
export const checkGit = () => checkTool("git");
export const checkProjectGit = (root: string) =>
  projectExecutable("git", root).pipe(Effect.flatMap((command) => checkVersion("git", command)));

export const checkComputerTools = Effect.fn("ComputerTools.checkComputerTools")(function* () {
  const host = yield* HostProcess.Platform;
  if (host === "win32") yield* refreshWindowsPath();
  const platform =
    host === "win32" ? "windows" : host === "linux" || host === "darwin" ? host : "unknown";
  const tools = yield* Effect.all(
    { git: checkGit(), node: checkTool("node"), npm: checkTool("npm") },
    { concurrency: "unbounded" },
  );
  return { platform, ...tools } as const;
});

const gitInstaller = Effect.fn("ComputerTools.gitInstaller")(function* () {
  switch (yield* HostProcess.Platform) {
    case "darwin":
      return { command: "/usr/bin/xcode-select", args: ["--install"] };
    case "win32":
      return {
        command: yield* computerExecutable("winget.exe"),
        args: ["install", "--id", "Git.Git", "--exact", "--source", "winget", "--interactive"],
      };
    case "linux": {
      const env = yield* HostProcess.Environment;
      if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return undefined;
      return { command: yield* computerExecutable("gnome-software"), args: ["--details-pkg=git"] };
    }
    default:
      return undefined;
  }
});

export const installGit = Effect.fn("ComputerTools.installGit")(function* () {
  const installer = yield* gitInstaller();
  if (!installer?.command) return "manual" as const;
  const command = installer.command;
  const runner = yield* ProcessRunner.ProcessRunner;
  // WinGet and the software store may stay open while the user reviews the installer.
  let spawned = false;
  const home = yield* HostProcess.HomeDirectory;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const stamp = path.join(home, ".anduril-git-installer");
  const launch = yield* Effect.gen(function* () {
    // The launcher can hand off to a separate app. Keep a bounded reservation across restarts.
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => lock(stamp, { realpath: false, stale: 60_000, onCompromised: () => {} }),
        catch: (error) =>
          error instanceof Error && "code" in error && error.code === "ELOCKED"
            ? ("busy" as const)
            : ("manual" as const),
      }),
      (release) => Effect.promise(() => release().catch(() => undefined)),
    );
    const now = yield* Clock.currentTimeMillis;
    if (yield* fs.exists(stamp)) {
      const info = yield* fs.lstat(stamp);
      if (info.type !== "File" || info.size !== 0n || Option.isNone(info.mtime))
        return "manual" as const;
      const age = now - info.mtime.value.getTime();
      if (age >= 0 && age < 15 * 60_000) return "busy" as const;
      yield* fs.remove(stamp);
    }
    yield* fs.writeFileString(stamp, "", { flag: "wx", mode: 0o600 });
    const success = yield* runner
      .run({
        command,
        args: installer.args,
        cwd: home,
        timeout: "15 minutes",
        maxOutputBytes: 4096,
        outputMode: "truncate",
        onSpawn: () => {
          spawned = true;
        },
      })
      .pipe(
        Effect.map((result) => result.code === 0 && !result.timedOut),
        Effect.orElseSucceed(() => false),
      );
    if (!success) yield* fs.remove(stamp);
    return success ? ("started" as const) : ("manual" as const);
  }).pipe(
    Effect.scoped,
    Effect.catch((error) =>
      Effect.succeed(error === "busy" ? ("busy" as const) : ("manual" as const)),
    ),
    Effect.forkDetach,
  );
  const result = yield* Fiber.join(launch).pipe(Effect.timeoutOption("2 seconds"));
  if (Option.isNone(result) && !spawned) yield* Fiber.interrupt(launch);
  return Option.getOrElse(result, () => (spawned ? ("started" as const) : ("manual" as const)));
});
