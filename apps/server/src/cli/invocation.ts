import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ServerInstallation } from "@t3tools/contracts/environment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";

import packageJson from "../../package.json" with { type: "json" };
import {
  findPosixLauncher,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "../cloud/pinnedRuntime.ts";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";

const PINNED_RUNTIME_ENTRY = new RegExp(`^(.*)/runtime/versions/[^/]+/${APP_CLI_NAME}$`);
const MAX_SYMLINK_HOPS = 40;

/** Follows a chain of links to the one that points into a runtime/versions dir, like the kernel would. */
export const followLauncherSymlinks = Effect.fn("invocation.followLauncherSymlinks")(function* (
  launchedAs: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = launchedAs;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    const link = yield* fs.readLink(current).pipe(Effect.option);
    if (Option.isNone(link)) return undefined;
    // A relative target resolves from the link's real directory, not the spelling that reached it.
    const realDir = yield* fs.realPath(path.dirname(current)).pipe(Effect.option);
    if (Option.isNone(realDir)) return undefined;
    const target = path.resolve(realDir.value, link.value);
    if (PINNED_RUNTIME_ENTRY.test(target)) {
      return { launcher: path.join(realDir.value, path.basename(current)), target };
    }
    current = target;
  }
  return undefined;
});

/** A launcher script execs the runtime itself, so look for the script that runs it. */
const findLauncherScript = Effect.fn("invocation.findLauncherScript")(function* (
  launchedAs: string,
  versionsDir: string,
) {
  const launcher = yield* findPosixLauncher({ launchedAs, versionsDir });
  // None for a runtime started directly, as SSH launches do, or through a copy.
  if (launcher === undefined) return undefined;
  const target = yield* readPosixLauncherTarget(launcher);
  return target === undefined ? undefined : { launcher, target };
});

export type CliRunner = "npx" | "pnpm dlx" | "bunx";

/** Recognize legacy runner installs without recommending a package download. */
export function detectCliRunner(entryPath: string): CliRunner | null {
  const path = entryPath.replaceAll("\\", "/");
  if (path.includes("/_npx/")) {
    return "npx";
  }
  if (
    path.includes("/pnpm/dlx/") ||
    path.includes("/.pnpm/dlx/") ||
    path.includes("/pnpm-cache/dlx/")
  ) {
    return "pnpm dlx";
  }
  if (path.includes("/.bun/install/cache/") || path.includes("/bunx-")) {
    return "bunx";
  }
  return null;
}

const InstallManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  bin: Schema.optionalKey(Schema.Struct({ t3: Schema.String })),
});
const decodeInstallManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(InstallManifest));

/**
 * `T3CODE_NPM_LAUNCHER_PATH` is inherited by child shells, so accept it only for this package
 * version to avoid claiming another `t3` invocation is the npm install.
 */
export const resolveEntryPath = Effect.gen(function* () {
  const npmLauncher = (yield* HostProcess.Environment).T3CODE_NPM_LAUNCHER_PATH?.trim();
  if (npmLauncher) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const manifest = yield* fs
      .readFileString(path.join(path.dirname(npmLauncher), "../package.json"))
      .pipe(Effect.flatMap(decodeInstallManifest), Effect.option);
    if (
      Option.isSome(manifest) &&
      manifest.value.name === "t3" &&
      manifest.value.version === packageJson.version
    ) {
      return npmLauncher;
    }
  }
  if (yield* HostProcess.IsExecutable) return yield* HostProcess.ExecutablePath;
  return (yield* HostProcess.Arguments)[1] ?? "";
});

export const resolveServerInstallation = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const entry = yield* fs.realPath(yield* resolveEntryPath);
  const runtime = PINNED_RUNTIME_ENTRY.exec(entry);
  if (runtime) {
    const launchedAs = yield* resolveLauncherPath;
    if (launchedAs === undefined) return null;
    const isLink = yield* fs.readLink(launchedAs).pipe(Effect.isSuccess);
    const found = isLink
      ? yield* followLauncherSymlinks(launchedAs)
      : yield* findLauncherScript(launchedAs, path.join(runtime[1] || "/", "runtime/versions"));
    if (found === undefined) return null;
    const { launcher, target } = found;
    // Keep the home as the launcher spells it; `t3 update` only repoints launchers into that spelling.
    const linked = PINNED_RUNTIME_ENTRY.exec(target);
    if (!linked || (yield* fs.realPath(linked[1] || "/")) !== (runtime[1] || "/")) return null;
    return {
      kind: "t3-launcher",
      launcher,
      baseDir: linked[1] || "/",
    } satisfies ServerInstallation;
  }
  const match = /^(.*)\/lib\/node_modules\/t3\/(?:dist\/bin\.mjs|bin\/t3\.mjs)$/.exec(entry);
  if (!match) {
    const runner = detectCliRunner(entry);
    return runner === null
      ? null
      : ({ kind: runner === "pnpm dlx" ? "pnpm-dlx" : runner } satisfies ServerInstallation);
  }
  if (platform === "win32") return null;
  const prefix = match[1] || "/";
  if (
    prefix.includes("/node_modules/") ||
    /\/(?:Cellar|Caskroom)\//i.test(prefix) ||
    /\/mise\/installs\/(?!node\/)[^/]+\//.test(prefix)
  )
    return null;

  const packageRoot = path.join(prefix, "lib/node_modules/t3");
  const manifest = yield* fs
    .readFileString(path.join(packageRoot, "package.json"))
    .pipe(Effect.flatMap(decodeInstallManifest));
  if (manifest.name !== "t3" || !manifest.bin) return null;
  const bin = yield* fs.realPath(path.join(packageRoot, manifest.bin.t3));
  const globalBin = yield* fs.realPath(path.join(prefix, "bin/t3"));
  if (globalBin !== bin || bin !== entry) return null;
  return { kind: "npm-global", prefix } satisfies ServerInstallation;
}).pipe(Effect.orElseSucceed(() => null));

const shellWord = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;

/** PowerShell also treats typographic quotes as delimiters; escape them and suppress expansion. */
const powershellWord = (value: string) =>
  `"${value
    .replaceAll("`", "``")
    .replaceAll("$", "`$")
    .replace(/["\u201C\u201D\u201E]/g, "$&$&")}"`;

export const hostShellWord = (platform: NodeJS.Platform, value: string) =>
  platform === "win32" ? powershellWord(value) : shellWord(value);

/** Script installs have no single launcher; desktop shims and standalone binaries do. */
const resolveInstallLauncher = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const shim = (yield* HostProcess.Environment).T3CODE_CLI_PATH?.trim();
  if (shim && (yield* fs.exists(shim).pipe(Effect.orElseSucceed(() => false)))) {
    return Option.some((yield* Path.Path).resolve(shim));
  }
  return (yield* HostProcess.IsExecutable)
    ? Option.some(yield* HostProcess.ExecutablePath)
    : Option.none<string>();
});

/** Use the running entry point, even when a package runner started it or sudo resets PATH. */
export const resolveHostCliCommand = Effect.fn("invocation.resolveHostCliCommand")(function* (
  subcommand: string,
  args: ReadonlyArray<string> = [],
  absolute = false,
) {
  const platform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const quote = (value: string) => hostShellWord(platform, value);
  const format = (prefix: string) => ({
    command: [prefix, subcommand, ...args.map(quote)].filter(Boolean).join(" "),
  });
  const call = (file: string) => (platform === "win32" ? "& " : "") + quote(file);
  const launcher = yield* resolveInstallLauncher;
  if (Option.isNone(launcher)) {
    const entry = (yield* HostProcess.Arguments)[1];
    const normalized = entry?.replaceAll("\\", "/");
    if (
      entry &&
      normalized &&
      !normalized.includes(".asar/") &&
      /(?:^|\/)(src\/bin\.ts|dist\/bin\.mjs)$/.test(normalized)
    ) {
      return format(call(yield* HostProcess.ExecutablePath) + " " + quote(path.resolve(entry)));
    }
  }
  const onPath = yield* resolveCommandPath(APP_CLI_NAME);
  if (onPath !== null) {
    const fs = yield* FileSystem.FileSystem;
    const real = (file: string) => fs.realPath(file).pipe(Effect.orElseSucceed(() => null));
    const own = Option.isSome(launcher) ? yield* real(launcher.value) : null;
    const realOnPath = own === null ? null : yield* real(onPath);
    const launcherTarget =
      platform === "win32" || realOnPath === null || realOnPath === own
        ? undefined
        : yield* readPosixLauncherTarget(realOnPath);
    const matchesLauncher =
      launcherTarget !== undefined &&
      path.isAbsolute(launcherTarget) &&
      (yield* real(launcherTarget)) === own;
    if (Option.isNone(launcher) || (own !== null && (realOnPath === own || matchesLauncher))) {
      const searchPath = (yield* HostProcess.Environment).PATH ?? "";
      const cwdDependent =
        platform !== "win32" &&
        searchPath.length > 0 &&
        searchPath.split(":").some((entry) => !path.isAbsolute(entry));
      return absolute || cwdDependent ? format(call(path.resolve(onPath))) : format(APP_CLI_NAME);
    }
  }
  return Option.isSome(launcher) ? format(call(launcher.value)) : format(APP_CLI_NAME);
});

/** A hint's command, run against the caller's `--base-dir` when one was given. */
export const resolveHostCliHint = (
  subcommand: string,
  baseDir: Option.Option<string>,
  args: ReadonlyArray<string> = [],
) =>
  resolveHostCliCommand(subcommand, [
    ...Option.match(baseDir, { onNone: () => [], onSome: (dir) => ["--base-dir", dir] }),
    ...args,
  ]).pipe(Effect.map(({ command }) => command));

export const resolveRootCliCommand = Effect.fn("invocation.resolveRootCliCommand")(function* (
  subcommand: string,
  args: ReadonlyArray<string> = [],
) {
  const { command } = yield* resolveHostCliCommand(subcommand, args, true);
  return `sudo ${command}`;
});
