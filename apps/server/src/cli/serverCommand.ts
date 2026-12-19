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

import { hostShellWord } from "./invocation.ts";

export const webChecksCommand = (managed: boolean, platform: NodeJS.Platform, baseDir?: string) =>
  `${APP_CLI_NAME} ${managed ? "up" : "serve"} --web-checks` +
  (baseDir ? " --base-dir " + hostShellWord(platform, baseDir) : "");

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
    readonly startupPresentation?: ServerConfig.StartupPresentation;
    readonly forceAutoBootstrapProjectFromCwd?: boolean;
    readonly rejectRunningServer?: boolean;
  },
) {
  // Before config resolution, which claims a port and creates directories.
  // A service upgrade can swap only the child. Older launchers already pass service.env.
  const { managed } = yield* resolveServiceLauncherMode();
  const serviceChecks =
    managed && (yield* HostProcess.Environment).T3CODE_SERVICE_WEB_CHECKS === "true";
  const provider = isolateFactoryEnvironment(options?.webChecks ?? serviceChecks);
  const [{ runServer }, DatabaseMaintenance] = yield* Effect.promise(() =>
    Promise.all([import("../server.ts"), import("../persistence/DatabaseMaintenance.ts")]),
  );
  const logLevel = yield* GlobalFlag.LogLevel;
  const selectAutomaticPort = yield* AutomaticPort.make.pipe(Effect.provide(ProcessRunner.layer));
  const resolved = yield* resolveServerConfig(flags, logLevel, { ...options, selectAutomaticPort });
  const config = {
    ...resolved,
    webChecksCommand: webChecksCommand(
      managed,
      yield* HostProcess.Platform,
      resolved.baseDir === (yield* resolveBaseDir(undefined)) ? undefined : resolved.baseDir,
    ),
  };
  // Stored project roots are trimmed, so bootstrapping here could open a sibling instead.
  if (config.autoBootstrapProjectFromCwd && config.cwd !== config.cwd.trimEnd()) {
    return yield* new CliError.UserError({
      cause:
        "Project paths cannot end in whitespace. Rename the folder or start Anduril from another directory.",
    });
  }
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
  webChecks: Flag.Boolean("web-checks").pipe(
    Flag.optional,
    Flag.withDescription("Allow project owners to set up browser checks for web builds."),
  ),
}).pipe(
  Command.withShortDescription("Run Anduril in this terminal, with no browser."),
  Command.withDescription(
    `Run Anduril in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with \`${APP_CLI_NAME} pair\`. To set up access from your other devices, run \`${APP_CLI_NAME} up\`.`,
  ),
  Command.withHandler(({ webChecks, ...flags }) =>
    runServerCommand(
      { ...flags, autoBootstrapProjectFromCwd: Option.none() },
      {
        webChecks: Option.getOrUndefined(webChecks),
        startupPresentation: "headless",
        forceAutoBootstrapProjectFromCwd: false,
      },
    ),
  ),
);
