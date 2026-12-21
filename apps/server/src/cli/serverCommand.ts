import { choosesChecks, terminalChecks } from "./savedChecks.ts";
import { turnOnChecksInNewHome } from "./service.ts";
import { webChecksSetup } from "./webChecks.ts";
import { phoneCheckFlags } from "./serverFlags.ts";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import {
  awaitServiceLauncherStop,
  resolveServiceLauncherMode,
} from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import { isolateFactoryEnvironment } from "../factory/ServerEnvironment.ts";
import { stopOnLauncherLoss } from "../launcherWatch.ts";
import { resolveBaseDir } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AutomaticPort from "./automaticPort.ts";
import {
  type CliServerFlags,
  normalizeServerCwdArgument,
  resolveServerConfig,
  sharedServerCommandFlags,
} from "./config.ts";
import { markServerRunning } from "./serverStop.ts";

import { hostShellWord, resolveHostCliCommand } from "./invocation.ts";

export const checksCommand = (
  managed: boolean,
  platform: NodeJS.Platform,
  baseDir?: string,
  target: "web" | "android" | "ios" = "web",
  keep: readonly ("web" | "android" | "ios")[] = [],
  flags?: Pick<
    CliServerFlags,
    "host" | "port" | "lan" | "tailscaleServeEnabled" | "tailscaleServePort"
  >,
  launcher: string = APP_CLI_NAME,
) =>
  `${launcher} ${managed ? "up" : "serve"} --${target}-checks` +
  (managed
    ? ""
    : keep
        .filter((name) => name !== target)
        .map((name) => " --" + name + "-checks")
        .join("")) +
  (baseDir ? " --base-dir " + hostShellWord(platform, baseDir) : "") +
  (!managed && flags
    ? [
        Option.isSome(flags.host) ? " --host " + hostShellWord(platform, flags.host.value) : "",
        Option.isSome(flags.port) ? " --port " + flags.port.value : "",
        Option.isSome(flags.lan) ? (flags.lan.value ? " --lan" : " --no-lan") : "",
        Option.isSome(flags.tailscaleServeEnabled)
          ? flags.tailscaleServeEnabled.value
            ? " --tailscale-serve"
            : " --no-tailscale-serve"
          : "",
        Option.isSome(flags.tailscaleServePort)
          ? " --tailscale-serve-port " + flags.tailscaleServePort.value
          : "",
      ].join("")
    : "");

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

class IncompatibleDatabaseError extends Schema.TaggedError<IncompatibleDatabaseError>()(
  "IncompatibleDatabaseError",
  { cause: Schema.Defect() },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE;
  override get message() {
    return "This build cannot use the database's migration history.";
  }
}

// Untraced: a span that lasts the whole process would parent everything the server does.
const runServerCommand = Effect.fnUntraced(function* (
  flags: CliServerFlags,
  options?: {
    readonly webChecks?: boolean | undefined;
    readonly androidChecks?: boolean | undefined;
    readonly iosChecks?: boolean | undefined;
    readonly startupPresentation?: ServerConfig.StartupPresentation;
    readonly forceAutoBootstrapProjectFromCwd?: boolean;
    readonly rejectRunningServer?: boolean;
  },
) {
  // Before config resolution, which claims a port and creates directories.
  // A service upgrade can swap only the child. Older launchers already pass service.env.
  const { managed } = yield* resolveServiceLauncherMode();
  const env = yield* HostProcess.Environment;
  const chosen =
    choosesChecks(env) ||
    [options?.webChecks, options?.androidChecks, options?.iosChecks].some(
      (choice) => choice !== undefined,
    );
  // Config resolution can launch helpers. Strip private values before they inherit the environment.
  isolateFactoryEnvironment();
  const logLevel = yield* GlobalFlag.LogLevel;
  const selectAutomaticPort = yield* AutomaticPort.make.pipe(Effect.provide(ProcessRunner.layer));
  const resolved = yield* resolveServerConfig(flags, logLevel, { ...options, selectAutomaticPort });
  if (!managed && !chosen) yield* turnOnChecksInNewHome(resolved);
  const terminal = !managed
    ? yield* (yield* terminalChecks(resolved.baseDir, resolved.mode)).read
    : undefined;
  const savedWeb = managed ? env.T3CODE_SERVICE_WEB_CHECKS === "true" : terminal === "web";
  const savedBuilding = managed ? env.T3CODE_SERVICE_BUILDING === "true" : terminal === "building";
  const permits = (key: string) => env[key] === undefined || env[key] === "1";
  const optIn = permits("T3CODE_FACTORY") && permits("T3CODE_FACTORY_VERIFIERS_ENABLED");
  const configurable =
    options?.webChecks === undefined &&
    optIn &&
    env.T3CODE_FACTORY_VERIFIERS_ENABLED === undefined &&
    permits("T3CODE_FACTORY_WEB_VERIFIER") &&
    (!managed || env.T3CODE_SERVICE_WEB_CHECKS === undefined || savedWeb);
  const enabled = (["web", "android", "ios"] as const).filter(
    (name) =>
      options?.[`${name}Checks`] ??
      (name === "web"
        ? savedWeb && (configurable || managed)
        : managed && env["T3CODE_SERVICE_" + name.toUpperCase() + "_CHECKS"] === "true"),
  );
  const provider = isolateFactoryEnvironment(
    enabled.includes("web"),
    enabled.includes("android"),
    enabled.includes("ios"),
    savedBuilding,
  );
  const [{ runServer }, DatabaseMaintenance] = yield* Effect.promise(() =>
    Promise.all([import("../server.ts"), import("../persistence/DatabaseMaintenance.ts")]),
  );
  const platform = yield* HostProcess.Platform;
  const home =
    resolved.baseDir === (yield* resolveBaseDir(undefined)) ? undefined : resolved.baseDir;
  const { command: cliLauncher } = yield* resolveHostCliCommand("");
  const command = (name: "web" | "android" | "ios") =>
    checksCommand(managed, platform, home, name, enabled, flags, cliLauncher);
  const config = {
    ...resolved,
    cliLauncher,
    ...(configurable
      ? {
          webChecksSetup: yield* webChecksSetup(
            resolved,
            managed,
            savedWeb,
            savedBuilding || enabled.length > 0 || env.T3CODE_FACTORY === "1",
          ),
        }
      : {}),
    phoneChecksCommands:
      resolved.mode === "desktop"
        ? {}
        : {
            ...(optIn && permits("T3CODE_FACTORY_ANDROID_VERIFIER")
              ? { android: command("android") }
              : {}),
            ...(optIn && permits("T3CODE_FACTORY_IOS_VERIFIER") ? { ios: command("ios") } : {}),
          },
  };
  // Stored project roots are trimmed, so bootstrapping here could open a sibling instead.
  if (config.autoBootstrapProjectFromCwd && config.cwd !== config.cwd.trimEnd()) {
    return yield* new CliError.UserError({
      cause:
        "Project paths cannot end in whitespace. Rename the folder or start Anduril from another directory.",
    });
  }
  yield* markServerRunning;
  const run = Effect.raceFirst(
    DatabaseMaintenance.withReclaimOnExit(
      config,
      runServer.pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
        Effect.provideService(ConfigProvider.ConfigProvider, provider),
      ),
    ),
    awaitServiceLauncherStop().pipe(Effect.andThen(Effect.interrupt)),
  );
  if (config.mode !== "desktop" || config.desktopBootstrapToken === undefined) return yield* run;
  return yield* stopOnLauncherLoss(run).pipe(
    Effect.catchTags({
      MigrationError: (cause) =>
        Effect.fail(cause.kind === "BadState" ? new IncompatibleDatabaseError({ cause }) : cause),
    }),
  );
});

export const runDefaultServerCommand = Effect.fnUntraced(function* (flags: CliServerFlags) {
  if (Option.isSome(flags.cwd)) {
    const cwd = yield* normalizeServerCwdArgument(flags.cwd.value);
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const explicitPath =
      cwd === "." ||
      cwd === ".." ||
      cwd === "~" ||
      /[/\\]/.test(cwd) ||
      (platform === "win32" && /^[a-z]:/i.test(cwd));
    if (!explicitPath && (!(yield* fs.exists(cwd)) || (yield* fs.stat(cwd)).type !== "Directory")) {
      return yield* new CliError.UserError({
        cause: cwd,
        userMessage: `Unknown command ${yield* encodeCommand(cwd)}. Use "${APP_CLI_NAME} --help" for commands or an explicit path such as "${APP_CLI_NAME} ./my-project" for a new directory.`,
      });
    }
  }
  return yield* runServerCommand(flags, { rejectRunningServer: true });
});

export const startCommand = Command.make("start", { ...sharedServerCommandFlags }).pipe(
  Command.withDescription(`Same as \`${APP_CLI_NAME}\`.`),
  Command.unlisted,
  Command.withHandler((flags) => runServerCommand(flags, { rejectRunningServer: true })),
);

// Serve never bootstraps a project, so it does not offer the flag that asks for one.
const { autoBootstrapProjectFromCwd: _, ...serveCommandFlags } = sharedServerCommandFlags;

export const serveCommand = Command.make("serve", {
  ...serveCommandFlags,
  ...phoneCheckFlags,
  webChecks: Flag.Boolean("web-checks").pipe(
    Flag.optional,
    Flag.withDescription("Allow project owners to set up browser checks for web builds."),
  ),
}).pipe(
  Command.withShortDescription("Run Anduril in this terminal, with no browser."),
  Command.withDescription(
    `Run Anduril in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with \`${APP_CLI_NAME} pair\`. To set up access from your other devices, run \`${APP_CLI_NAME} up\`.`,
  ),
  Command.withHandler(({ webChecks, androidChecks, iosChecks, ...flags }) =>
    runServerCommand(
      { ...flags, autoBootstrapProjectFromCwd: Option.none() },
      {
        webChecks: Option.getOrUndefined(webChecks),
        androidChecks: Option.getOrUndefined(androidChecks),
        iosChecks: Option.getOrUndefined(iosChecks),
        startupPresentation: "headless",
        forceAutoBootstrapProjectFromCwd: false,
      },
    ),
  ),
);
