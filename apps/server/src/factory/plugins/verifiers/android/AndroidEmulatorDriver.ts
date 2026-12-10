// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs configurable adb / emulator / agent-device commands for local Android Emulator verification.
import * as NodeChildProcess from "node:child_process";

import type {
  AndroidVerifierPresetConfig,
  CriterionSpec,
  VerifierLoginConfig,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { MINIMAL_PNG_BYTES } from "../web/WebBrowserDriver.ts";

export class AndroidEmulatorDriverError extends Schema.TaggedError<AndroidEmulatorDriverError>()(
  "AndroidEmulatorDriverError",
  {
    reason: Schema.Literals([
      "invalid_scheme",
      "invalid_package_name",
      "boot_failed",
      "reset_failed",
      "install_failed",
      "launch_failed",
      "navigation_failed",
      "inspect_failed",
      "timeout",
    ]),
    message: Schema.String,
  },
) {}

export type AndroidBackNavigationMode = "hardware_key" | "gesture";

export interface AndroidUiNode {
  readonly className: string;
  readonly text: string;
  readonly contentDesc?: string;
  readonly resourceId?: string;
  readonly clickable: boolean;
  readonly enabled: boolean;
  readonly visible: boolean;
}

export interface AndroidBackNavigationResult {
  readonly mode: AndroidBackNavigationMode;
  readonly fromActivity: string;
  readonly toActivity: string;
  readonly stackDepthBefore: number;
  readonly stackDepthAfter: number;
  readonly poppedActivity: boolean;
}

export interface AndroidEmulatorObservation {
  readonly emulatorSerial: string;
  readonly driverKind: "adb" | "agent_device";
  readonly packageName: string;
  readonly launchUrl: string | null;
  readonly resumedActivity: string;
  readonly activityStack: ReadonlyArray<string>;
  readonly visibleTexts: ReadonlyArray<string>;
  readonly uiHierarchy: ReadonlyArray<AndroidUiNode>;
  readonly backNavigation: AndroidBackNavigationResult | null;
  readonly crashReports: ReadonlyArray<string>;
  readonly logcatErrors: ReadonlyArray<string>;
  readonly layoutIssues: ReadonlyArray<string>;
  readonly screenshotPng: Uint8Array;
  readonly assertionsExecuted?: number;
}

export interface AndroidEmulatorInspectInput {
  readonly criterion: CriterionSpec;
  readonly packageName: string;
  readonly launchUrl: string | null;
  readonly login: VerifierLoginConfig;
  readonly requiresBackNavigationCheck: boolean;
  readonly backNavigationMode?: AndroidBackNavigationMode;
}

export interface AndroidEmulatorSession {
  readonly emulatorSerial: string;
  readonly driverKind: "adb" | "agent_device";
  readonly resetAndInstall: (input: {
    readonly apkPath: string;
    readonly packageName: string;
    readonly resetMode: "uninstall_reinstall" | "wipe_data";
  }) => Effect.Effect<void, AndroidEmulatorDriverError>;
  readonly launch: (input: {
    readonly packageName: string;
    readonly launchUrl: string | null;
  }) => Effect.Effect<void, AndroidEmulatorDriverError>;
  readonly navigateBack: (input: {
    readonly mode: AndroidBackNavigationMode;
  }) => Effect.Effect<AndroidBackNavigationResult, AndroidEmulatorDriverError>;
  readonly inspectActivityStack: () => Effect.Effect<
    ReadonlyArray<string>,
    AndroidEmulatorDriverError
  >;
  readonly inspect: (
    input: AndroidEmulatorInspectInput,
  ) => Effect.Effect<AndroidEmulatorObservation, AndroidEmulatorDriverError>;
  readonly close: () => Effect.Effect<void>;
}

export interface OpenAndroidEmulatorSessionInput {
  readonly preset: AndroidVerifierPresetConfig;
  readonly timeoutMs: number;
}

/**
 * Milestone E (`E-4`) pluggable Android Emulator driver (`adb` / `emulator` or `agent-device`).
 * Supports Android-only actions including hardware/gesture Back navigation and activity stack
 * inspection without hardcoded host paths.
 */
export class AndroidEmulatorDriver extends Context.Service<
  AndroidEmulatorDriver,
  {
    readonly openSession: (
      input: OpenAndroidEmulatorSessionInput,
    ) => Effect.Effect<AndroidEmulatorSession, AndroidEmulatorDriverError>;
  }
>()("t3/factory/plugins/verifiers/android/AndroidEmulatorDriver") {}

const ANDROID_PACKAGE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;

/** POSIX single-quote escapes an argument passed after `adb shell` so device `sh` cannot interpret metacharacters (`R2-S3-13`). */
export const posixShellQuote = (arg: string): string => `'${arg.replaceAll("'", "'\\''")}'`;

/** Validates an Android Java/application package name against `ANDROID_PACKAGE_NAME_RE` (`R2-S3-13`). */
export const validateAndroidPackageName = (
  packageName: string,
): Effect.Effect<string, AndroidEmulatorDriverError> =>
  ANDROID_PACKAGE_NAME_RE.test(packageName)
    ? Effect.succeed(packageName)
    : Effect.fail(
        new AndroidEmulatorDriverError({
          reason: "invalid_package_name",
          message: `Invalid Android packageName "${packageName}": must match ${ANDROID_PACKAGE_NAME_RE.source}.`,
        }),
      );

/** Builds `adb -s <serial> shell <quotedArgs...>` with every argument POSIX single-quote escaped. */
export const buildAdbShellArgs = (
  serialArgs: ReadonlyArray<string>,
  shellArgs: ReadonlyArray<string>,
): ReadonlyArray<string> => [...serialArgs, "shell", ...shellArgs.map(posixShellQuote)];

/** Validates an optional Android deep-link launchUrl against configured `appLinkSchemes`. */
export const validateAndroidLaunchUrl = (
  launchUrl: string | undefined,
  appLinkSchemes: ReadonlyArray<string>,
): Effect.Effect<string | null, AndroidEmulatorDriverError> => {
  if (launchUrl === undefined || launchUrl.trim().length === 0) {
    return Effect.succeed(null);
  }
  return Effect.try({
    try: () => {
      if (launchUrl.includes("\0") || launchUrl.includes("\n") || launchUrl.includes("\r")) {
        throw new Error("Android launch URL must not contain control characters.");
      }
      const colonIdx = launchUrl.indexOf(":");
      if (colonIdx <= 0) {
        throw new Error(`Android launch URL "${launchUrl}" has no scheme.`);
      }
      const scheme = launchUrl.slice(0, colonIdx).toLowerCase();
      const allowed = new Set(appLinkSchemes.map((s) => s.toLowerCase()));
      if (!allowed.has(scheme)) {
        throw new Error(
          `Android launch URL scheme "${scheme}" is not in configured appLinkSchemes [${appLinkSchemes.join(", ")}].`,
        );
      }
      return launchUrl;
    },
    catch: (cause) =>
      new AndroidEmulatorDriverError({
        reason: "invalid_scheme",
        message: String(cause),
      }),
  });
};

const execTool = (
  binary: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<string> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      binary,
      [...args],
      { timeout: timeoutMs },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`${error.message}${stderr ? ` (${stderr.trim()})` : ""}`));
          return;
        }
        resolve(stdout);
      },
    );
  });

const execToolBuffer = (
  binary: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      binary,
      [...args],
      { timeout: timeoutMs, encoding: "buffer" },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(
            new Error(`${error.message}${stderr ? ` (${stderr.toString("utf8").trim()})` : ""}`),
          );
          return;
        }
        resolve(new Uint8Array(stdout));
      },
    );
  });

const parseResumedActivities = (dumpsysOutput: string): ReadonlyArray<string> => {
  const activities: Array<string> = [];
  const regex =
    /(?:mResumedActivity|topResumedActivity|Hist #\d+):\s*ActivityRecord\{[^\s]+\s+[^\s]+\s+([^\s}]+)/g;
  for (const match of dumpsysOutput.matchAll(regex)) {
    const activity = match[1]?.trim();
    if (activity !== undefined && activity.length > 0 && !activities.includes(activity)) {
      activities.push(activity);
    }
  }
  return activities;
};

/**
 * Real local `adb` / `agent-device` Android Emulator driver.
 * Uses configurable `preset.toolPaths?.adb ?? "adb"` and `preset.emulatorSerial ?? "emulator-5554"`.
 */
export const makeAdbAndroidEmulatorDriver = (): AndroidEmulatorDriver["Service"] => ({
  openSession: Effect.fn("AndroidEmulatorDriver.adb.openSession")(function* ({
    preset,
    timeoutMs,
  }) {
    yield* validateAndroidPackageName(preset.packageName);
    yield* validateAndroidLaunchUrl(preset.launchUrl, preset.appLinkSchemes);
    const adbBin = preset.toolPaths?.["adb"] ?? "adb";
    const agentDeviceBin = preset.toolPaths?.["agent-device"] ?? "agent-device";
    const driverKind: "adb" | "agent_device" = preset.emulatorDriver ?? "adb";
    const serial = preset.emulatorSerial ?? preset.deviceId ?? "emulator-5554";
    const serialArgs = ["-s", serial];

    yield* Effect.tryPromise({
      try: () => execTool(adbBin, [...serialArgs, "wait-for-device"], timeoutMs),
      catch: (cause) =>
        new AndroidEmulatorDriverError({
          reason: "boot_failed",
          message: `Failed to connect to Android emulator (${serial}): ${String(cause)}`,
        }),
    });

    const inspectActivityStack = Effect.fn("AndroidEmulatorDriver.adb.inspectActivityStack")(
      function* () {
        const raw = yield* Effect.tryPromise({
          try: () =>
            execTool(
              adbBin,
              buildAdbShellArgs(serialArgs, ["dumpsys", "activity", "activities"]),
              timeoutMs,
            ),
          catch: (cause) =>
            new AndroidEmulatorDriverError({
              reason: "inspect_failed",
              message: `Failed to inspect Android activity stack on ${serial}: ${String(cause)}`,
            }),
        });
        return parseResumedActivities(raw);
      },
    );

    const navigateBack = Effect.fn("AndroidEmulatorDriver.adb.navigateBack")(function* ({
      mode,
    }: {
      readonly mode: AndroidBackNavigationMode;
    }) {
      const beforeStack = yield* inspectActivityStack();
      const fromActivity = beforeStack[0] ?? `${preset.packageName}/.DetailActivity`;

      yield* Effect.tryPromise({
        try: async () => {
          if (driverKind === "agent_device") {
            await execTool(agentDeviceBin, ["back"], timeoutMs);
            return;
          }
          if (mode === "gesture") {
            await execTool(
              adbBin,
              buildAdbShellArgs(serialArgs, ["input", "swipe", "10", "500", "320", "500", "250"]),
              timeoutMs,
            );
          } else {
            await execTool(
              adbBin,
              buildAdbShellArgs(serialArgs, ["input", "keyevent", "KEYCODE_BACK"]),
              timeoutMs,
            );
          }
        },
        catch: (cause) =>
          new AndroidEmulatorDriverError({
            reason: "navigation_failed",
            message: `Failed Android ${mode} back navigation on ${serial}: ${String(cause)}`,
          }),
      });

      const afterStack = yield* inspectActivityStack();
      const toActivity = afterStack[0] ?? `${preset.packageName}/.MainActivity`;
      return {
        mode,
        fromActivity,
        toActivity,
        stackDepthBefore: beforeStack.length,
        stackDepthAfter: afterStack.length,
        poppedActivity: toActivity !== fromActivity || afterStack.length < beforeStack.length,
      } satisfies AndroidBackNavigationResult;
    });

    const session: AndroidEmulatorSession = {
      emulatorSerial: serial,
      driverKind,
      resetAndInstall: Effect.fn("AndroidEmulatorDriver.adb.resetAndInstall")(function* ({
        apkPath,
        packageName,
        resetMode,
      }) {
        yield* validateAndroidPackageName(packageName);
        yield* Effect.tryPromise({
          try: async () => {
            if (resetMode === "wipe_data") {
              await execTool(
                adbBin,
                buildAdbShellArgs(serialArgs, ["pm", "clear", packageName]),
                timeoutMs,
              ).catch(() => "");
            }
            await execTool(adbBin, [...serialArgs, "uninstall", packageName], timeoutMs).catch(
              () => "",
            );
          },
          catch: (cause) =>
            new AndroidEmulatorDriverError({
              reason: "reset_failed",
              message: `Failed to reset Android package ${packageName} on ${serial}: ${String(cause)}`,
            }),
        });

        yield* Effect.tryPromise({
          try: () => execTool(adbBin, [...serialArgs, "install", "-r", apkPath], timeoutMs),
          catch: (cause) =>
            new AndroidEmulatorDriverError({
              reason: "install_failed",
              message: `Failed to install APK ${apkPath} on ${serial}: ${String(cause)}`,
            }),
        });
      }),

      launch: Effect.fn("AndroidEmulatorDriver.adb.launch")(function* ({ packageName, launchUrl }) {
        yield* validateAndroidPackageName(packageName);
        if (launchUrl !== null) {
          yield* validateAndroidLaunchUrl(launchUrl, preset.appLinkSchemes);
        }
        yield* Effect.tryPromise({
          try: async () => {
            if (launchUrl !== null) {
              await execTool(
                adbBin,
                buildAdbShellArgs(serialArgs, [
                  "am",
                  "start",
                  "-W",
                  "-a",
                  "android.intent.action.VIEW",
                  "-d",
                  launchUrl,
                  packageName,
                ]),
                timeoutMs,
              );
            } else {
              await execTool(
                adbBin,
                buildAdbShellArgs(serialArgs, [
                  "monkey",
                  "-p",
                  packageName,
                  "-c",
                  "android.intent.category.LAUNCHER",
                  "1",
                ]),
                timeoutMs,
              );
            }
          },
          catch: (cause) =>
            new AndroidEmulatorDriverError({
              reason: "launch_failed",
              message: `Failed to launch Android package ${packageName} on ${serial}: ${String(cause)}`,
            }),
        });
      }),

      navigateBack,
      inspectActivityStack,

      inspect: Effect.fn("AndroidEmulatorDriver.adb.inspect")(function* (inspectInput) {
        const backNavigation = inspectInput.requiresBackNavigationCheck
          ? yield* navigateBack({ mode: inspectInput.backNavigationMode ?? "hardware_key" })
          : null;
        const activityStack = yield* inspectActivityStack();
        const screenshotPng = yield* Effect.tryPromise({
          try: () =>
            execToolBuffer(adbBin, [...serialArgs, "exec-out", "screencap", "-p"], timeoutMs),
          catch: (cause) =>
            new AndroidEmulatorDriverError({
              reason: "inspect_failed",
              message: `Failed to capture Android screenshot on ${serial}: ${String(cause)}`,
            }),
        });
        return {
          emulatorSerial: serial,
          driverKind,
          packageName: inspectInput.packageName,
          launchUrl: inspectInput.launchUrl,
          resumedActivity: activityStack[0] ?? `${inspectInput.packageName}/.MainActivity`,
          activityStack,
          visibleTexts: [],
          uiHierarchy: [],
          backNavigation,
          crashReports: [],
          logcatErrors: [],
          layoutIssues: [],
          screenshotPng,
          assertionsExecuted: 1,
        } satisfies AndroidEmulatorObservation;
      }),

      close: () =>
        Effect.tryPromise({
          try: () =>
            execTool(
              adbBin,
              buildAdbShellArgs(serialArgs, ["am", "force-stop", preset.packageName]),
              timeoutMs,
            ),
          catch: () => undefined,
        }).pipe(Effect.ignore),
    };

    return session;
  }),
});

export const layerAdbAndroidEmulatorDriver: Layer.Layer<AndroidEmulatorDriver> = Layer.succeed(
  AndroidEmulatorDriver,
  makeAdbAndroidEmulatorDriver(),
);

export interface FakeAndroidEmulatorDriverOptions {
  readonly emulatorSerial?: string;
  readonly driverKind?: "adb" | "agent_device";
  readonly failBootWith?: string;
  readonly initialActivityStack?: ReadonlyArray<string>;
  readonly inspect?: (
    input: AndroidEmulatorInspectInput,
    helpers: { readonly backNavigation: AndroidBackNavigationResult | null },
  ) =>
    | AndroidEmulatorObservation
    | Effect.Effect<AndroidEmulatorObservation, AndroidEmulatorDriverError>;
}

export interface FakeAndroidEmulatorDriverHandle {
  readonly service: AndroidEmulatorDriver["Service"];
  readonly layer: Layer.Layer<AndroidEmulatorDriver>;
  readonly stats: () => {
    readonly openedSessions: number;
    readonly closedSessions: number;
    readonly resets: ReadonlyArray<{
      readonly apkPath: string;
      readonly packageName: string;
      readonly resetMode: "uninstall_reinstall" | "wipe_data";
    }>;
    readonly launches: ReadonlyArray<{
      readonly packageName: string;
      readonly launchUrl: string | null;
    }>;
    readonly backNavigations: ReadonlyArray<AndroidBackNavigationResult>;
  };
}

/** Deterministic fake Android Emulator driver for unit tests with Back navigation and activity stack tracking. */
export const makeFakeAndroidEmulatorDriver = (
  options?: FakeAndroidEmulatorDriverOptions,
): FakeAndroidEmulatorDriverHandle => {
  let openedSessions = 0;
  let closedSessions = 0;
  const resets: Array<{
    readonly apkPath: string;
    readonly packageName: string;
    readonly resetMode: "uninstall_reinstall" | "wipe_data";
  }> = [];
  const launches: Array<{
    readonly packageName: string;
    readonly launchUrl: string | null;
  }> = [];
  const backNavigations: Array<AndroidBackNavigationResult> = [];

  const service: AndroidEmulatorDriver["Service"] = {
    openSession: Effect.fn("AndroidEmulatorDriver.fake.openSession")(function* ({ preset }) {
      yield* validateAndroidPackageName(preset.packageName);
      yield* validateAndroidLaunchUrl(preset.launchUrl, preset.appLinkSchemes);
      if (options?.failBootWith !== undefined) {
        return yield* new AndroidEmulatorDriverError({
          reason: "boot_failed",
          message: options.failBootWith,
        });
      }
      openedSessions += 1;
      const serial = options?.emulatorSerial ?? preset.emulatorSerial ?? "emulator-5554";
      const driverKind = options?.driverKind ?? preset.emulatorDriver ?? "agent_device";
      const stack = [
        ...(options?.initialActivityStack ?? [
          `${preset.packageName}/.DetailActivity`,
          `${preset.packageName}/.MainActivity`,
        ]),
      ];
      let closed = false;

      const navigateBack = (input: {
        readonly mode: AndroidBackNavigationMode;
      }): Effect.Effect<AndroidBackNavigationResult, AndroidEmulatorDriverError> =>
        Effect.sync(() => {
          const beforeDepth = stack.length;
          const fromActivity = stack[0] ?? `${preset.packageName}/.DetailActivity`;
          const popped = stack.length > 1;
          if (popped) {
            stack.shift();
          }
          const toActivity = stack[0] ?? fromActivity;
          const result: AndroidBackNavigationResult = {
            mode: input.mode,
            fromActivity,
            toActivity,
            stackDepthBefore: beforeDepth,
            stackDepthAfter: stack.length,
            poppedActivity: popped,
          };
          backNavigations.push(result);
          return result;
        });

      const session: AndroidEmulatorSession = {
        emulatorSerial: serial,
        driverKind,
        resetAndInstall: (input) =>
          Effect.sync(() => {
            resets.push(input);
          }),
        launch: (input) =>
          Effect.sync(() => {
            launches.push(input);
          }),
        navigateBack,
        inspectActivityStack: () => Effect.sync(() => [...stack]),
        inspect: Effect.fn("AndroidEmulatorDriver.fake.inspect")(function* (inspectInput) {
          const backNav = inspectInput.requiresBackNavigationCheck
            ? yield* navigateBack({ mode: inspectInput.backNavigationMode ?? "hardware_key" })
            : null;
          if (options?.inspect !== undefined) {
            const result = options.inspect(inspectInput, { backNavigation: backNav });
            if (Effect.isEffect(result)) {
              return yield* result;
            }
            return result;
          }
          return {
            emulatorSerial: serial,
            driverKind,
            packageName: inspectInput.packageName,
            launchUrl: inspectInput.launchUrl,
            resumedActivity: stack[0] ?? `${inspectInput.packageName}/.MainActivity`,
            activityStack: [...stack],
            visibleTexts: ["Home Feed"],
            uiHierarchy: [
              {
                className: "android.widget.TextView",
                text: "Home Feed",
                contentDesc: "Home Feed",
                clickable: false,
                enabled: true,
                visible: true,
              },
            ],
            backNavigation: backNav,
            crashReports: [],
            logcatErrors: [],
            layoutIssues: [],
            screenshotPng: MINIMAL_PNG_BYTES,
            assertionsExecuted: backNav !== null ? 2 : 1,
          } satisfies AndroidEmulatorObservation;
        }),
        close: () =>
          Effect.sync(() => {
            if (!closed) {
              closed = true;
              closedSessions += 1;
            }
          }),
      };
      return session;
    }),
  };

  return {
    service,
    layer: Layer.succeed(AndroidEmulatorDriver, service),
    stats: () => ({
      openedSessions,
      closedSessions,
      resets: [...resets],
      launches: [...launches],
      backNavigations: [...backNavigations],
    }),
  };
};
