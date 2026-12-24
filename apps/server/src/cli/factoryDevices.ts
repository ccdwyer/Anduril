import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import * as Devices from "../factory/devices/MobileDevices.ts";
import { resolveBaseDir } from "../os-jank.ts";
import { projectLocationFlags } from "./config.ts";
import { jsonFlag, printJson, reportThreadErrors, ThreadUsageError } from "./thread.ts";

export type DeviceSetupFlags = {
  readonly baseDir: Option.Option<string>;
  readonly project: string;
  readonly json: boolean;
};

/** The owner's setup grant a device command runs under in an agent's shell. */
export interface DeviceGrant {
  readonly grantId: string;
  readonly threadId: string | null;
  readonly expiresAtMs: number;
}

/** What device commands need from the running server, which `factory.ts` provides. */
export interface DeviceSetup<E = never, R = never> {
  /**
   * In an agent's shell, has the server check and record that the owner's setup grant covers
   * device commands, and fails if it does not. Elsewhere it needs no server and returns undefined.
   */
  readonly authorize: (
    flags: DeviceSetupFlags,
    command: string,
    /** Also check, before anything runs, that the grant lets this platform's preset change. */
    presetPlatform?: "ios" | "android",
  ) => Effect.Effect<DeviceGrant | undefined, E, R>;
  /** Saves device fields into the project's preset for a platform, as `verifier update` does. */
  readonly updatePreset: (
    flags: DeviceSetupFlags,
    platform: "ios" | "android",
    fields: Readonly<Record<string, string | number>>,
  ) => Effect.Effect<void, E, R>;
}

/** Variables that pick which SDK or Java runs; an agent's shell does not get to choose them. */
const TOOL_CHOOSERS = ["ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME"];

/**
 * WebDriverAgent is what the iOS verifier reads the screen with, and the devices are what it
 * judges on, so an agent's own shell may change them only under a grant with the devices scope.
 */
const deviceContext = Effect.fn("cli.factory.devices.context")(function* <E, R>(
  setup: DeviceSetup<E, R>,
  flags: DeviceSetupFlags,
  command: string,
  presetPlatform?: "ios" | "android",
) {
  const env = yield* HostProcess.Environment;
  const grant =
    command === "status" ? undefined : yield* setup.authorize(flags, command, presetPlatform);
  const host = Devices.nodeDeviceHost({
    platform: yield* HostProcess.Platform,
    arch: yield* HostProcess.Architecture,
    home: yield* HostProcess.HomeDirectory,
    // Under a grant the SDK is the recorded or standard one, and Java the system's.
    env: grant
      ? Object.fromEntries(Object.entries(env).filter(([name]) => !TOOL_CHOOSERS.includes(name)))
      : env,
  });
  const paths = Devices.devicePaths(yield* resolveBaseDir(Option.getOrUndefined(flags.baseDir)));
  const who = grant
    ? `grant:${grant.grantId} thread:${grant.threadId ?? "outside Anduril threads"} `
    : "operator:";
  return {
    grant,
    host,
    paths,
    actor: `${who}${APP_CLI_NAME} factory devices ${command}`,
    cli: APP_CLI_NAME,
    // With --json, progress goes to stderr so stdout stays one JSON document.
    progress: (line: string) => (flags.json ? process.stderr : process.stdout).write(`${line}\n`),
  } satisfies Omit<Devices.ProvisionContext, "signal"> & { grant: DeviceGrant | undefined };
});

/** Stops device work, as Ctrl-C does, when the setup grant it runs under expires. */
export const untilGrantExpires = <A, E, R>(
  grant: DeviceGrant | undefined,
  command: string,
  work: Effect.Effect<A, E, R>,
) =>
  grant === undefined
    ? work
    : Effect.flatMap(Clock.currentTimeMillis, (now) =>
        work.pipe(
          Effect.timeoutOrElse({
            duration: Math.max(0, grant.expiresAtMs - now),
            orElse: () =>
              Effect.fail(
                new ThreadUsageError({
                  detail: `The setup grant expired, so ${APP_CLI_NAME} factory devices ${command} was stopped. A partial download or build was deleted and a booting device was stopped; a device it had already created is recorded, so \`${APP_CLI_NAME} factory devices remove\` deletes it.`,
                }),
              ),
          }),
        ),
      );

const usageError = (cause: unknown) =>
  new ThreadUsageError({ detail: cause instanceof Error ? cause.message : String(cause), cause });

/**
 * Runs host work that an interrupt (Ctrl-C, or the grant expiring) stops. The interrupt aborts the
 * work and then waits for it to finish its own cleanup, so the CLI never exits half-way through it.
 */
export const hostWork = <A>(work: (signal: AbortSignal) => Promise<A>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.suspend(() => {
      const controller = new AbortController();
      const running = work(controller.signal);
      return restore(Effect.tryPromise({ try: () => running, catch: usageError })).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => controller.abort()).pipe(
            Effect.andThen(Effect.promise(() => running.then(Boolean, Boolean))),
          ),
        ),
      );
    }),
  );

const STATE_LABELS: Record<Devices.DeviceCheck["state"], string> = {
  ok: "ok",
  missing: "MISSING",
  warning: "check",
  not_applicable: "n/a",
};

const baseDirFlags = { ...projectLocationFlags, json: jsonFlag };

const projectFlag = Flag.String("project").pipe(
  Flag.withDescription(
    "The project id or a path inside it, for --update-preset and for a setup grant. Defaults to this directory.",
  ),
  Flag.withDefault("."),
);
const changeFlags = { ...baseDirFlags, project: projectFlag };

const makeStatusCommand = <E, R>(setup: DeviceSetup<E, R>) =>
  Command.make("status", baseDirFlags).pipe(
    Command.withDescription(
      "Show what this machine has for iOS and Android verification, what is missing, and what to run.",
    ),
    Command.withHandler((flags) =>
      Effect.gen(function* () {
        const context = yield* deviceContext(setup, { ...flags, project: "." }, "status");
        const status = yield* hostWork(() =>
          Devices.deviceStatus(context.host, context.paths, context.cli),
        );
        if (flags.json) return yield* printJson(status);
        for (const platform of ["ios", "android"] as const) {
          yield* Console.log(
            `${platform === "ios" ? "iOS" : "Android"}: ${status.ready[platform] ? "ready" : "not ready"}`,
          );
          for (const check of status.checks.filter(
            (candidate) => candidate.platform === platform,
          )) {
            yield* Console.log(
              `  ${STATE_LABELS[check.state].padEnd(8)} ${check.label.padEnd(15)} ${check.detail}`,
            );
            if (check.fix && check.state !== "ok")
              yield* Console.log(`           run: ${check.fix}`);
          }
        }
      }).pipe(reportThreadErrors),
    ),
  );

/** The fields as they would appear in a preset's JSON, for messages. */
export const presetFieldsText = (fields: Readonly<Record<string, string | number>>) =>
  Object.entries(fields)
    .map(([name, value]) => `"${name}": ${typeof value === "number" ? value : `"${value}"`}`)
    .join(", ");

const presetFieldsFor = (device: Devices.IosDevice | Devices.AndroidDevice) =>
  device.platform === "ios"
    ? {
        simulatorUdid: device.udid,
        simulatorDeviceName: device.name,
        wdaPort: device.wdaPort,
      }
    : { emulatorSerial: device.serial, emulatorAvdName: device.name };

const makeProvisionCommand = <E, R>(setup: DeviceSetup<E, R>) =>
  Command.make("provision", {
    ...changeFlags,
    platform: Flag.Literals("platform", ["ios", "android"] as const).pipe(
      Flag.withDescription(
        "Which device to make: an iOS simulator (macOS only) or an Android emulator.",
      ),
    ),
    deviceType: Flag.String("device-type").pipe(
      Flag.withDescription(
        'iOS: a simulator device type name or identifier, like "iPhone 17 Pro". Defaults to the newest iPhone the runtime offers.',
      ),
      Flag.optional,
    ),
    runtime: Flag.String("runtime").pipe(
      Flag.withDescription(
        "iOS: a runtime version or identifier, like 27.0. Defaults to the newest installed.",
      ),
      Flag.optional,
    ),
    image: Flag.String("image").pipe(
      Flag.withDescription(
        'Android: an installed system image id, like "system-images;android-36;google_apis;arm64-v8a". Defaults to the newest installed for this CPU.',
      ),
      Flag.optional,
    ),
    installImage: Flag.String("install-image").pipe(
      Flag.withDescription(
        "Android: install this system image with sdkmanager first, accepting its licenses. Without it nothing is downloaded.",
      ),
      Flag.optional,
    ),
    updatePreset: Flag.Boolean("update-preset").pipe(
      Flag.withDescription(
        "Write the device into the project's existing preset for the platform, as `verifier update` does. Needs the running server; under a setup grant it needs the verifier scope too.",
      ),
      Flag.withDefault(false),
    ),
  }).pipe(
    Command.withDescription(
      "Create, or reuse, the iOS simulator or Android emulator Anduril verifies on, and start it. Never changes a device Anduril did not create.",
    ),
    Command.withHandler((flags) =>
      Effect.gen(function* () {
        const context = yield* deviceContext(
          setup,
          flags,
          "provision",
          flags.updatePreset ? flags.platform : undefined,
        );
        const options = {
          ...Option.match(flags.deviceType, {
            onNone: () => ({}),
            onSome: (deviceType) => ({ deviceType }),
          }),
          ...Option.match(flags.runtime, {
            onNone: () => ({}),
            onSome: (runtime) => ({ runtime }),
          }),
          ...Option.match(flags.image, { onNone: () => ({}), onSome: (image) => ({ image }) }),
          ...Option.match(flags.installImage, {
            onNone: () => ({}),
            onSome: (installImage) => ({ installImage }),
          }),
        };
        const result = yield* untilGrantExpires(
          context.grant,
          "provision",
          hostWork(
            (signal): Promise<Devices.ProvisionResult<Devices.IosDevice | Devices.AndroidDevice>> =>
              flags.platform === "ios"
                ? Devices.provisionIos({ ...context, signal }, options)
                : Devices.provisionAndroid({ ...context, signal }, options),
          ),
        );
        const fields = presetFieldsFor(result.device);
        if (flags.json && !flags.updatePreset)
          return yield* printJson({ ...result, presetFields: fields });
        const { device } = result;
        if (!flags.json)
          yield* Console.log(
            device.platform === "ios"
              ? `${result.created ? "Created" : "Ready"}: simulator ${device.name}, UDID ${device.udid} (${device.deviceType}, ${device.runtime}). WebDriverAgent port ${device.wdaPort}.`
              : `${result.created ? "Created" : "Ready"}: emulator ${device.name}, serial ${device.serial} (${device.image}).`,
          );
        if (flags.updatePreset) return yield* setup.updatePreset(flags, flags.platform, fields);
        yield* Console.log(
          `\nTo verify on it, put these fields in the project's ${flags.platform} preset and run \`${APP_CLI_NAME} factory verifier update --preset <file>\`, or rerun with --update-preset:\n  ${presetFieldsText(fields)}`,
        );
        if (device.platform === "ios" && context.host.platform === "darwin")
          yield* Console.log(
            `\nThe iOS verifier starts WebDriverAgent on that port when it needs it, once \`${APP_CLI_NAME} factory devices wda build\` has built it.`,
          );
      }).pipe(reportThreadErrors),
    ),
  );

const makeRemoveCommand = <E, R>(setup: DeviceSetup<E, R>) =>
  Command.make("remove", {
    ...changeFlags,
    platform: Flag.Literals("platform", ["ios", "android"] as const).pipe(
      Flag.withDescription("Remove only this platform's device. Defaults to both."),
      Flag.optional,
    ),
  }).pipe(
    Command.withDescription(
      "Stop and delete the devices Anduril created, and the WebDriverAgent it started. Nothing else is touched.",
    ),
    Command.withHandler((flags) =>
      Effect.gen(function* () {
        const context = yield* deviceContext(setup, flags, "remove");
        const platform = Option.getOrElse(flags.platform, () => "all" as const);
        // Removal is not stopped part way: it would leave a device Anduril no longer records.
        const outcomes = yield* hostWork(() => Devices.removeDevices(context, platform)).pipe(
          Effect.uninterruptible,
        );
        if (flags.json) return yield* printJson(outcomes);
        if (outcomes.length === 0) return yield* Console.log("Anduril has no devices to remove.");
        for (const outcome of outcomes)
          yield* Console.log(
            `${outcome.platform.padEnd(8)} ${outcome.name} ${outcome.id}: ${outcome.detail}`,
          );
      }).pipe(reportThreadErrors),
    ),
  );

const makeWdaCommand = <E, R>(setup: DeviceSetup<E, R>) =>
  Command.make("wda").pipe(
    Command.withDescription("Build the WebDriverAgent the iOS verifier reads the screen with."),
    Command.withSubcommands([makeWdaBuildCommand(setup)]),
  );

const makeWdaBuildCommand = <E, R>(setup: DeviceSetup<E, R>) =>
  Command.make("build", {
    ...changeFlags,
    source: Flag.String("source").pipe(
      Flag.withDescription(
        `An appium-ios checkout, or its packages/webdriveragent folder. Defaults to a shallow clone of ${Devices.WDA_REPOSITORY} in Anduril's cache.`,
      ),
      Flag.optional,
    ),
  }).pipe(
    Command.withDescription(
      "Build WebDriverAgent for the iOS simulator into Anduril's cache, or reuse the build of the same version and Xcode.",
    ),
    Command.withHandler((flags) =>
      Effect.gen(function* () {
        const context = yield* deviceContext(setup, flags, "wda build");
        // The build is what the iOS verifier reads the screen with, so an agent builds only Anduril's clone.
        if (context.grant && Option.isSome(flags.source))
          return yield* new ThreadUsageError({
            detail: `Under a setup grant, ${APP_CLI_NAME} factory devices wda build builds only Anduril's own clone of ${Devices.WDA_REPOSITORY}. Leave out --source, or run it in your own terminal.`,
          });
        const result = yield* untilGrantExpires(
          context.grant,
          "wda build",
          hostWork((signal) =>
            Devices.buildWda(
              { ...context, signal },
              Option.match(flags.source, { onNone: () => ({}), onSome: (source) => ({ source }) }),
            ),
          ),
        );
        if (flags.json) return yield* printJson(result);
        yield* Console.log(
          `WebDriverAgent ${result.build.version} ${result.reused ? "was already built" : "built"}: ${result.build.xctestrun}`,
        );
      }).pipe(reportThreadErrors),
    ),
  );

export const makeDevicesCommand = <E, R>(setup: DeviceSetup<E, R>) =>
  Command.make("devices").pipe(
    Command.withDescription(
      "Make this machine ready for mobile verification: check its tools, create the simulator and emulator, and build WebDriverAgent.",
    ),
    Command.withSubcommands([
      makeStatusCommand(setup),
      makeProvisionCommand(setup),
      makeRemoveCommand(setup),
      makeWdaCommand(setup),
    ]),
  );
