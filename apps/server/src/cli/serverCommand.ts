import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE } from "@t3tools/contracts/desktopBootstrap";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";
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
import { runServer } from "../serverStartup.ts";
import * as AutomaticPort from "./automaticPort.ts";
import {
  type CliServerFlags,
  normalizeServerCwdArgument,
  resolveServerConfig,
  sharedServerCommandFlags,
} from "./config.ts";
import { canReplaceProcess, replaceProcess, takeRestartNote } from "./serverRestart.ts";
import { isServerReady, markServerRunning } from "./serverStop.ts";

import { hostShellWord, resolveHostCliCommand } from "./invocation.ts";
import { type ChecksChoice, terminalChecks } from "./savedChecks.ts";
import { webChecksSetup } from "./webChecks.ts";
import { phoneCheckFlags } from "./serverFlags.ts";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import * as Flag from "effect/cli/Flag";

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

interface ServerCommandOptions {
  readonly webChecks?: boolean | undefined;
  readonly androidChecks?: boolean | undefined;
  readonly iosChecks?: boolean | undefined;
  readonly startupPresentation?: ServerConfig.StartupPresentation;
  readonly forceAutoBootstrapProjectFromCwd?: boolean;
  readonly rejectRunningServer?: boolean;
}

/** What a restart hands on: this start's own environment, without what the server adds to it. */
interface HandedOn {
  environment: NodeJS.ProcessEnv;
}

const startAgain = (
  home: string,
  { environment }: HandedOn,
  note: Parameters<typeof replaceProcess>[2],
) =>
  Effect.try({
    try: () => replaceProcess(home, environment, note),
    catch: (cause) =>
      new CliError.UserError({
        cause,
        userMessage:
          `${APP_CLI_NAME} could not restart by itself. ` +
          (note.failed
            ? "The old setting was put back. Start it again the way you did before."
            : "Your change is saved. It applies when you start it again the way you did before."),
      }),
  });

/** Whether the button can start this server again: the service has its own way, and Windows none. */
export const restartsItself = (
  { mode, devUrl }: Pick<ServerConfig.ServerConfig["Service"], "mode" | "devUrl">,
  managed: boolean,
  replaceable: boolean,
) => !managed && replaceable && mode === "web" && devUrl === undefined;

/** Only a request starts the server again. One that ends by itself stays ended. */
export const runUntilAsked = <A, E, R, E2, R2>(
  run: Effect.Effect<A, E, R>,
  asked: Deferred.Deferred<void> | undefined,
  again: Effect.Effect<void, E2, R2>,
) =>
  asked === undefined
    ? Effect.asVoid(run)
    : Effect.raceFirst(
        run.pipe(Effect.as(false)),
        // The browser gets its reply before the server stops.
        Deferred.await(asked).pipe(Effect.andThen(Effect.sleep("500 millis")), Effect.as(true)),
      ).pipe(Effect.flatMap((restart) => (restart ? again : Effect.void)));

// Untraced: a span that lasts the whole process would parent everything the server does.
const runServerCommand = Effect.fnUntraced(
  function* (flags: CliServerFlags, options?: ServerCommandOptions) {
    const restarted = takeRestartNote();
    if (restarted === "unreadable")
      return yield* new CliError.UserError({
        cause: "The restart notes could not be read.",
        userMessage: `${APP_CLI_NAME} could not read its restart notes. Your setting is saved. Start it again the way you did before.`,
      });
    const handedOn: HandedOn = { environment: { ...process.env } };
    const start = startServer(flags, options, restarted, handedOn);
    const undo = restarted?.undo;
    if (restarted === undefined || undo === undefined) return yield* start;
    return yield* start.pipe(
      Effect.catchCause(
        Effect.fnUntraced(function* (cause) {
          if (isServerReady() || Cause.hasInterruptsOnly(cause))
            return yield* Effect.failCause(cause);
          yield* Effect.logError("The server did not start with the new setting", cause);
          yield* (yield* terminalChecks(restarted.home)).save(undo ?? undefined);
          yield* Console.log("The new setting was put back. Starting again without it.");
          return yield* startAgain(restarted.home, handedOn, {
            port: restarted.port,
            failed: true,
          });
        }),
      ),
    );
  },
  Effect.provideService(References.LogToStderr, false),
);

const startServer = Effect.fnUntraced(function* (
  flags: CliServerFlags,
  options: ServerCommandOptions | undefined,
  restarted: Exclude<ReturnType<typeof takeRestartNote>, "unreadable">,
  handedOn: HandedOn,
) {
  // First: a supervisor can also stop the server while it is still starting.
  yield* markServerRunning;
  // Before config resolution, which claims a port and creates directories.
  // A service upgrade can swap only the child. Older launchers already pass service.env.
  const { managed } = yield* resolveServiceLauncherMode();
  const env = yield* HostProcess.Environment;
  // Config resolution can launch helpers. Strip private values before they inherit the environment.
  const isolated = isolateFactoryEnvironment();
  handedOn.environment = { ...process.env };
  const logLevel = yield* GlobalFlag.LogLevel;
  const selectAutomaticPort = yield* AutomaticPort.make.pipe(Effect.provide(ProcessRunner.layer));
  const resolved = yield* resolveServerConfig(flags, logLevel, {
    ...options,
    selectAutomaticPort,
    preferredPort: restarted?.port,
  }).pipe(
    Effect.updateService(ConfigProvider.ConfigProvider, (current) =>
      ConfigProvider.orElse(current, isolated),
    ),
  );
  const terminal = yield* terminalChecks(resolved.baseDir, resolved.mode);
  const started: ChecksChoice = !managed
    ? yield* terminal.read
    : env.T3CODE_SERVICE_WEB_CHECKS === "true"
      ? "web"
      : env.T3CODE_SERVICE_BUILDING === "true"
        ? "building"
        : undefined;
  const savedWeb = started === "web";
  const savedBuilding = started === "building";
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
  const platform = yield* HostProcess.Platform;
  // serverStartup.ts loads the application later, while the login shell runs. Windows has no login
  // shell to wait for, and loading modules beside its registry PATH read can use up that read's timeout.
  const [DatabaseMaintenance] = yield* Effect.promise(() =>
    Promise.all([
      import("../persistence/DatabaseMaintenance.ts"),
      platform === "win32" ? import("../server.ts") : undefined,
    ]),
  );
  const home =
    resolved.baseDir === (yield* resolveBaseDir(undefined)) ? undefined : resolved.baseDir;
  const { command: cliLauncher } = yield* resolveHostCliCommand("");
  const command = (name: "web" | "android" | "ios") =>
    checksCommand(managed, platform, home, name, enabled, flags, cliLauncher);
  const restart = yield* Deferred.make<void>();
  const canRestart = configurable && restartsItself(resolved, managed, canReplaceProcess(platform));
  const config = {
    ...resolved,
    cliLauncher,
    // The page that asked for the restart is still open and comes back by itself.
    ...(restarted?.port === resolved.port ? { noBrowser: true } : {}),
    ...(configurable
      ? {
          webChecksSetup: yield* webChecksSetup(resolved, {
            managed,
            started,
            service: {
              T3CODE_SERVICE_WEB_CHECKS: env.T3CODE_SERVICE_WEB_CHECKS,
              T3CODE_SERVICE_BUILDING: env.T3CODE_SERVICE_BUILDING,
            },
            building: started !== undefined || enabled.length > 0 || env.T3CODE_FACTORY === "1",
            canTurnOff:
              started !== undefined &&
              env.T3CODE_FACTORY === undefined &&
              enabled.every((name) => name === "web"),
            failed: restarted?.failed === true,
            restart: canRestart
              ? Deferred.succeed(restart, undefined).pipe(Effect.asVoid)
              : undefined,
          }),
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
  if (config.mode !== "desktop" || config.desktopBootstrapToken === undefined) {
    return yield* runUntilAsked(
      run,
      canRestart ? restart : undefined,
      Effect.gen(function* () {
        const next = yield* terminal.read;
        yield* Console.log(
          next === undefined
            ? "Restarting to turn off building."
            : started === undefined
              ? "Restarting to turn on building."
              : `Restarting to turn ${next === "web" ? "on" : "off"} web checks.`,
        );
        return yield* startAgain(config.baseDir, handedOn, { port: config.port, undo: started });
      }),
    );
  }
  if (platform === "win32") {
    // Only the desktop parent owns the write end of this otherwise unused pipe.
    const shutdown = () => {
      process.emit("SIGTERM");
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.stdin.once("data", shutdown);
      }),
      () =>
        Effect.sync(() => {
          process.stdin.off("data", shutdown);
          process.stdin.pause();
        }),
    );
  }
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
