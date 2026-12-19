import * as HostProcess from "@t3tools/shared/HostProcess";
import { mergePathValues, SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { refreshWindowsPath } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";

export const computerExecutable = Effect.fn("ComputerTools.executable")(function* (name: string) {
  const resolve = yield* SpawnExecutableResolution;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  // A relative PATH entry can select an executable from the checkout that started the server.
  const delimiter = platform === "win32" ? ";" : ":";
  const path = mergePathValues(env.PATH ?? env.Path ?? env.path, undefined, platform) ?? "";
  const PATH = path
    .split(delimiter)
    .filter((entry) => (platform === "win32" ? /^[a-z]:[\\/]/i.test(entry) : entry.startsWith("/")))
    .join(delimiter);
  return yield* Effect.tryPromise({
    try: async () => resolve(name, platform, { ...env, PATH }),
    catch: () => "unavailable" as const,
  }).pipe(
    Effect.timeout("3 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
});

const versions = {
  git: /^git version (\d+\.\d+\.\d+)\b/,
  node: /^v(\d+\.\d+\.\d+)\b/,
  npm: /^(\d+\.\d+\.\d+)\b/,
};

const checkVersion = Effect.fn("ComputerTools.checkVersion")(function* (
  tool: keyof typeof versions,
) {
  const command = yield* computerExecutable(tool);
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

export const checkGit = () => checkVersion("git");

export const checkComputerTools = Effect.fn("ComputerTools.checkComputerTools")(function* () {
  const host = yield* HostProcess.Platform;
  if (host === "win32") yield* refreshWindowsPath();
  const platform =
    host === "win32" ? "windows" : host === "linux" || host === "darwin" ? host : "unknown";
  const tools = yield* Effect.all(
    { git: checkGit(), node: checkVersion("node"), npm: checkVersion("npm") },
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
  const runner = yield* ProcessRunner.ProcessRunner;
  // WinGet and the software store may stay open while the user reviews the installer.
  let spawned = false;
  const launch = yield* runner
    .run({
      command: installer.command,
      args: installer.args,
      cwd: yield* HostProcess.HomeDirectory,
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
      Effect.forkDetach,
    );
  const result = yield* Fiber.join(launch).pipe(Effect.timeoutOption("2 seconds"));
  if (Option.isNone(result) && !spawned) yield* Fiber.interrupt(launch);
  return Option.getOrElse(result, () => spawned) ? ("started" as const) : ("manual" as const);
});
