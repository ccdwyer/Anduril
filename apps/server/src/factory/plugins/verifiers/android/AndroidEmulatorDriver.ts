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

import type { ScreenFrame, ScreenText } from "../VerifierAssertions.ts";
import { pngSize } from "../web/InkCheck.ts";
import { MINIMAL_PNG_BYTES } from "../web/WebBrowserDriver.ts";
import { parseUiAutomatorDump } from "./AndroidUiDump.ts";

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
  /** Device pixels on the screenshot, from the dump's bounds. */
  readonly frame?: ScreenFrame;
  /** Visible in the dump, but a later view drawn on top may cover it, so it is not judged shown. */
  readonly underLayer?: boolean;
  /** On screen but drawn by another package (system UI, a dialog, another app); never the app's text. */
  readonly foreign?: boolean;
  /** The root of a window in the dump. */
  readonly topLevel?: boolean;
  /** Draws content the dump cannot read: a surface, texture or canvas, or a web view with no text. */
  readonly unreadable?: boolean;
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
  /** Innermost visible texts placed on the screenshot, when the dump and its size were read. */
  readonly screenText?: ScreenText;
  readonly backNavigation: AndroidBackNavigationResult | null;
  /** null: the driver did not read this source, so nothing that depends on it was checked. */
  readonly crashReports: ReadonlyArray<string> | null;
  readonly logcatErrors: ReadonlyArray<string> | null;
  readonly layoutIssues: ReadonlyArray<string> | null;
  readonly screenshotPng: Uint8Array;
  readonly assertionsExecuted?: number;
  /** Whether the app's process was running when checked; absent or null when not read. */
  readonly appProcessAlive?: boolean | null;
  /** The focused window's title before and after the dump; null where it was not read. */
  readonly focus?: { readonly before: string | null; readonly after: string | null };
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

/** The app's pid from `ps -A -o PID,NAME` output: null when unreadable, undefined when not running. */
export const parseAppPid = (psOutput: string, packageName: string): string | null | undefined => {
  const lines = psOutput.split("\n").map((line) => line.trim());
  if (!lines.some((line) => /^PID\s+NAME$/.test(line))) return null;
  return lines.map((line) => /^(\d+)\s+(\S+)$/.exec(line)).find((m) => m?.[2] === packageName)?.[1];
};

/** Crash-buffer reports (Java and native) that name the app, from `logcat -d -b crash`. */
export const parseCrashBuffer = (output: string, packageName: string): ReadonlyArray<string> => {
  const reports: Array<string> = [];
  let current: Array<string> = [];
  const flush = () => {
    const report = current.join("\n").trim();
    if (
      report.includes(`Process: ${packageName},`) ||
      report.includes(`>>> ${packageName} <<<`) ||
      report.includes(`Cmd line: ${packageName}`)
    )
      reports.push(report);
    current = [];
  };
  for (const line of output.split("\n")) {
    if (line.startsWith("--------- beginning of")) continue;
    if (/FATAL EXCEPTION|\*\*\* \*\*\* \*\*\*/.test(line)) flush();
    current.push(line);
  }
  flush();
  return reports;
};

/** Error-level lines from `logcat -d *:E`, without logcat's buffer headers. */
export const parseLogcatErrors = (output: string): ReadonlyArray<string> =>
  output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0 && !line.startsWith("--------- beginning of"));

/**
 * The focused window's title in `dumpsys window`: "mCurrentFocus=Window{<id> u0 <title>}", where
 * the title is "<package>/<activity>" for an app, or a system window's name such as
 * "Application Not Responding: <package>". Null when nothing has focus or the line is missing.
 */
export const parseFocusedWindow = (output: string): string | null =>
  /mCurrentFocus=Window\{[0-9a-f]+ u\d+ ([^}]+)\}/.exec(output)?.[1]?.trim() || null;

/**
 * Real local `adb` / `agent-device` Android Emulator driver.
 * Uses `preset.toolPaths?.adb ?? "adb"` on the preset's own emulatorSerial; there is no default
 * device, since the session uninstalls and clears the app on it.
 */
export const makeAdbAndroidEmulatorDriver = (): AndroidEmulatorDriver["Service"] => ({
  openSession: Effect.fn("AndroidEmulatorDriver.adb.openSession")(function* ({
    preset,
    timeoutMs,
  }) {
    yield* validateAndroidPackageName(preset.packageName);
    yield* validateAndroidLaunchUrl(preset.launchUrl, preset.appLinkSchemes);
    const adbBin = preset.toolPaths?.["adb"] ?? "adb";
    // agent-device cannot yet read the screen, and every read here is adb's on this serial.
    if (preset.emulatorDriver === "agent_device")
      return yield* new AndroidEmulatorDriverError({
        reason: "inspect_failed",
        message:
          "The agent_device Android driver cannot read the screen yet, so nothing was checked. Use the adb driver.",
      });
    const driverKind = "adb" as const;
    const serial = preset.emulatorSerial ?? preset.deviceId;
    if (serial === undefined)
      return yield* new AndroidEmulatorDriverError({
        reason: "boot_failed",
        message:
          "No device configured: the preset names no emulatorSerial, so no emulator was touched.",
      });
    const serialArgs = ["-s", serial];

    yield* Effect.tryPromise({
      try: () => execTool(adbBin, [...serialArgs, "wait-for-device"], timeoutMs),
      catch: (cause) =>
        new AndroidEmulatorDriverError({
          reason: "boot_failed",
          message: `Failed to connect to Android emulator (${serial}): ${String(cause)}`,
        }),
    });
    // The serial names a port, which any emulator may hold; the AVD name says which one it is.
    if (preset.emulatorAvdName !== undefined) {
      const avd = yield* Effect.promise(() =>
        execTool(adbBin, [...serialArgs, "emu", "avd", "name"], timeoutMs).then(
          (out) => out.split(/\r?\n/)[0]?.trim() || null,
          () => null,
        ),
      );
      if (avd !== preset.emulatorAvdName)
        return yield* new AndroidEmulatorDriverError({
          reason: "boot_failed",
          message:
            avd === null
              ? `The name of ${serial} could not be read, so it may not be the preset's ${preset.emulatorAvdName}; nothing was uninstalled or cleared.`
              : `${serial} is ${avd}, not the preset's ${preset.emulatorAvdName}, so nothing was uninstalled or cleared.`,
        });
    }

    // A command that fails reads as "not observed" (null), never as an empty, clean result.
    const tryAdb = (shellArgs: ReadonlyArray<string>) =>
      Effect.promise(() =>
        execTool(adbBin, buildAdbShellArgs(serialArgs, shellArgs), timeoutMs).then(
          (out) => out,
          () => null,
        ),
      );
    const readPid = Effect.fn("AndroidEmulatorDriver.adb.readPid")(function* () {
      const ps = yield* tryAdb(["ps", "-A", "-o", "PID,NAME"]);
      return ps === null ? null : parseAppPid(ps, preset.packageName);
    });
    let launchedAt: string | null = null;
    let launchPid: string | null | undefined = null;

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
      const fromActivity = beforeStack[0] ?? "";

      yield* Effect.tryPromise({
        try: async () => {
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
      const toActivity = afterStack[0] ?? "";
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
        const deviceSeconds = (yield* tryAdb(["date", "+%s"]))?.trim();
        launchedAt = deviceSeconds && /^\d+$/.test(deviceSeconds) ? `${deviceSeconds}.000` : null;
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
        launchPid = yield* readPid();
      }),

      navigateBack,
      inspectActivityStack,

      inspect: Effect.fn("AndroidEmulatorDriver.adb.inspect")(function* (inspectInput) {
        const backNavigation = inspectInput.requiresBackNavigationCheck
          ? yield* navigateBack({ mode: inspectInput.backNavigationMode ?? "hardware_key" })
          : null;
        const activityStack = yield* inspectActivityStack();
        const readFocus = Effect.map(tryAdb(["dumpsys", "window"]), (out) =>
          out === null ? null : parseFocusedWindow(out),
        );
        const focusBefore = yield* readFocus;
        const screenshotPng = yield* Effect.tryPromise({
          try: () =>
            execToolBuffer(adbBin, [...serialArgs, "exec-out", "screencap", "-p"], timeoutMs),
          catch: (cause) =>
            new AndroidEmulatorDriverError({
              reason: "inspect_failed",
              message: `Failed to capture Android screenshot on ${serial}: ${String(cause)}`,
            }),
        });
        // An unreadable dump leaves the hierarchy empty, so text checks report "not checked".
        const dump = yield* Effect.promise(() =>
          execTool(
            adbBin,
            [...serialArgs, "exec-out", "uiautomator", "dump", "/dev/tty"],
            timeoutMs,
          ).catch(() => ""),
        );
        const parsed = parseUiAutomatorDump(dump, pngSize(screenshotPng), inspectInput.packageName);
        const focusAfter = yield* readFocus;
        const pid = yield* readPid();
        const crashLog =
          launchedAt === null
            ? null
            : yield* tryAdb(["logcat", "-d", "-b", "crash", "-T", launchedAt]);
        const errorLog =
          launchedAt === null || !launchPid
            ? null
            : yield* tryAdb(["logcat", "-d", "-T", launchedAt, `--pid=${launchPid}`, "*:E"]);
        return {
          emulatorSerial: serial,
          driverKind,
          packageName: inspectInput.packageName,
          launchUrl: inspectInput.launchUrl,
          resumedActivity: activityStack[0] ?? "",
          activityStack,
          visibleTexts: parsed.nodes.flatMap((node) =>
            node.visible && !node.underLayer && (node.text || node.contentDesc)
              ? [`${node.text} ${node.contentDesc ?? ""}`.trim()]
              : [],
          ),
          uiHierarchy: parsed.nodes,
          ...(parsed.screenText ? { screenText: parsed.screenText } : {}),
          backNavigation,
          crashReports:
            crashLog === null ? null : parseCrashBuffer(crashLog, inspectInput.packageName),
          logcatErrors: errorLog === null ? null : parseLogcatErrors(errorLog),
          layoutIssues: null,
          appProcessAlive: pid === null ? null : pid !== undefined,
          focus: { before: focusBefore, after: focusAfter },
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
          const fromActivity = stack[0] ?? "";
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
            resumedActivity: stack[0] ?? "",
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
            appProcessAlive: true,
            focus: { before: stack[0] ?? null, after: stack[0] ?? null },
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
