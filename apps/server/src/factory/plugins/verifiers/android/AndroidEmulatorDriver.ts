import { installedTool, hostToolEnvironment } from "../../../verification/TrustedTools.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs configurable adb / emulator / agent-device commands for local Android Emulator verification.
import * as NodeChildProcess from "node:child_process";

import type { CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import type {
  AndroidVerifierPresetConfig,
  MobileScreenMarker,
  MobileSetupStep,
  VerifierLoginConfig,
} from "@t3tools/contracts/factoryPlugins";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  awaitSignedIn,
  REDACTED_FIELD_VALUE,
  refusedTap,
  runSignIn,
  type MobileSignInPlan,
  type SignInDevice,
  type SignInScreen,
} from "../MobileSignIn.ts";
import {
  SETUP_STEP_WAIT_MS,
  showsMarker,
  type MobileLayer,
  mobileCoverReason,
  topTexts,
  type ScreenFrame,
  type ScreenText,
} from "../VerifierAssertions.ts";
import { pngSize } from "../web/InkCheck.ts";
import { MINIMAL_PNG_BYTES } from "../web/WebBrowserDriver.ts";
import { parseUiAutomatorDump } from "./AndroidUiDump.ts";
import {
  LOGBOX_DISMISS_LIMIT,
  androidLogBoxNodes,
  nextLogBoxDismissal,
  readLogBox,
} from "../LogBox.ts";

export class AndroidEmulatorDriverError extends Schema.TaggedError<AndroidEmulatorDriverError>()(
  "AndroidEmulatorDriverError",
  {
    reason: Schema.Literals([
      "invalid_scheme",
      "invalid_package_name",
      "device_in_use",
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

export interface AndroidUiNode extends MobileLayer {
  readonly className: string;
  readonly text: string;
  readonly contentDesc?: string;
  readonly resourceId?: string;
  readonly clickable: boolean;
  readonly enabled: boolean;
  readonly visible: boolean;
  /** Device pixels on the screenshot, from the dump's bounds. */
  readonly frame?: ScreenFrame;
  /** On screen but drawn by another package (system UI, a dialog, another app); never the app's text. */
  readonly foreign?: boolean;
  /** The root of a window in the dump. */
  readonly topLevel?: boolean;
  /** Draws content the dump cannot read: a surface, texture or canvas, or a web view with no text. */
  readonly unreadable?: boolean;
  /** A password field, whose text is never stored. */
  readonly password?: boolean;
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
  /** Crash lines from the app's own process in logcat; any one fails the run. */
  readonly logcatErrors: ReadonlyArray<string> | null;
  /** The app process's other error lines: evidence only, never a failure. */
  readonly logcatOtherErrors?: ReadonlyArray<string> | null;
  readonly layoutIssues: ReadonlyArray<string> | null;
  readonly screenshotPng: Uint8Array;
  readonly assertionsExecuted?: number;
  /** Whether the app's process was running when checked; absent or null when not read. */
  readonly appProcessAlive?: boolean | null;
  /** The focused window's title before and after the dump; null where it was not read. */
  readonly focus?: { readonly before: string | null; readonly after: string | null };
  /**
   * The focused window's type after the dump (BASE_APPLICATION for the activity's own window);
   * null when it was not read. Under any other window of the app, such as a dialog or an RN
   * Modal, the dump does not hold what it covers.
   */
  readonly focusedWindowType?: string | null;
  /** Set when the screen had not settled after launch: what the read could not wait for. */
  readonly unsettled?: string;
  /** Why the app had not finished starting when the screen was read; nothing on it is judged. */
  readonly starting?: string;
  /** React Native LogBox notices and panels closed before the screen was read; evidence only. */
  readonly logBoxDismissed?: ReadonlyArray<string>;
  /** Why sign-in or a setup step did not finish before the screen was read; nothing is judged. */
  readonly setupBlocked?: string;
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
    readonly readyMarker?: MobileScreenMarker;
    readonly setupSteps?: ReadonlyArray<MobileSetupStep>;
    /** Intent string extras the app is started with, such as an injected session token. */
    readonly extras?: Readonly<Record<string, string>>;
    readonly signIn?: MobileSignInPlan["signIn"];
    /** On screen once an injected session took. */
    readonly signedIn?: MobileScreenMarker;
    readonly allowDataChangingTaps?: boolean;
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
  readonly projectRoots?: readonly string[];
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

// A screenshot of a launcher with a photo wallpaper passes 1 MB, execFile's default limit.
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const runTool = (
  roots: readonly string[],
  binary: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<string> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      installedTool(binary, roots),
      [...args],
      {
        env: hostToolEnvironment(process.env, roots),
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`${error.message}${stderr ? ` (${stderr.trim()})` : ""}`));
          return;
        }
        resolve(stdout);
      },
    );
  });

const runToolBuffer = (
  roots: readonly string[],
  binary: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      installedTool(binary, roots),
      [...args],
      {
        env: hostToolEnvironment(process.env, roots),
        timeout: timeoutMs,
        encoding: "buffer",
        maxBuffer: MAX_OUTPUT_BYTES,
      },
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

/**
 * The resumed activity first, then the activity stack, from `dumpsys activity activities`.
 * Older releases print "mResumedActivity: ActivityRecord{…}" and "* Hist #0: …"; API 36 prints
 * "topResumedActivity=ActivityRecord{…}" and "* Hist  #1: …".
 */
export const parseResumedActivities = (dumpsysOutput: string): ReadonlyArray<string> => {
  const activities: Array<string> = [];
  const regex =
    /(?:mResumedActivity|topResumedActivity|Hist\s+#\d+)\s*[:=]\s*ActivityRecord\{\S+\s+\S+\s+([^\s}]+)/g;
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

// threadtime format: "12-14 22:35:22.980  7236  7236 E AndroidRuntime: FATAL EXCEPTION: main".
const LOGCAT_LINE = /^\d\d-\d\d\s+[\d:.]+\s+(\d+)\s+\d+\s+([VDIWEF])\s+(.*?)\s*:\s(.*)$/;

/**
 * Splits `logcat -d --pid=<app> *:E` into crash lines and other errors. Every release build logs
 * errors that are not crashes ("cannot load the jdwp agent", ashmem deprecation), so only a crash
 * sign from the app's own process fails a run: an AndroidRuntime error (an uncaught exception),
 * or a native crash ("Fatal signal", a "*** *** ***" dump). The rest is kept as evidence.
 */
export const parseLogcatErrors = (
  output: string,
  appPid?: string,
): { readonly crashes: ReadonlyArray<string>; readonly other: ReadonlyArray<string> } => {
  const crashes: Array<string> = [];
  const other: Array<string> = [];
  for (const raw of output.split("\n")) {
    const line = raw.trimEnd();
    if (line.length === 0 || line.startsWith("--------- beginning of")) continue;
    const [, pid, level, tag, message = ""] = LOGCAT_LINE.exec(line) ?? [];
    const own = pid === undefined || appPid === undefined || pid === appPid;
    const crash =
      own &&
      (((level === "E" || level === "F") && tag === "AndroidRuntime") ||
        /FATAL EXCEPTION|Fatal signal \d+|\*\*\* \*\*\* \*\*\*/.test(message || line));
    (crash ? crashes : other).push(line);
  }
  return { crashes, other };
};

/**
 * The focused window's title in `dumpsys window`: "mCurrentFocus=Window{<id> u0 <title>}", where
 * the title is "<package>/<activity>" for an app, or a system window's name such as
 * "Application Not Responding: <package>". Null when nothing has focus or the line is missing.
 */
export const parseFocusedWindow = (output: string): string | null =>
  /mCurrentFocus=Window\{[0-9a-f]+ u\d+ ([^}]+)\}/.exec(output)?.[1]?.trim() || null;

/**
 * The focused window's type from the windows list of `dumpsys window`, such as BASE_APPLICATION
 * for an activity's own window or APPLICATION for a dialog or RN Modal over it. An RN Modal has
 * the activity's title, so the type is what tells them apart. Null when it cannot be read.
 */
export const parseFocusedWindowType = (output: string): string | null => {
  const id = /mCurrentFocus=Window\{([0-9a-f]+) u\d+ /.exec(output)?.[1];
  if (id === undefined) return null;
  const entry = output
    .split(/^\s*Window #\d+ /m)
    .find((block) => block.startsWith(`Window{${id} `));
  return entry === undefined ? null : (/\bty=(\w+)/.exec(entry)?.[1] ?? null);
};

/** The component `cmd package resolve-activity --brief` names on its last line, or null. */
const parseLauncherActivity = (output: string): string | null => {
  const last = output.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
  return /^[\w.]+\/[\w.$]+$/.test(last) ? last : null;
};

const AGENT_DEVICE_HELPER = /com\.callstack\.agentdevice\.snapshothelper|SnapshotInstrumentation/;

/**
 * The line of `ps -A -o PID,ARGS` showing the T3 Device panel's agent-device snapshot helper: its
 * process, or the long-lived `am instrument … SnapshotInstrumentation` session. While it runs it
 * holds Android's UiAutomation, so any `uiautomator dump` here may be killed.
 */
const findDevicePanelHelper = (psOutput: string): string | null =>
  psOutput
    .split("\n")
    .map((line) => line.trim())
    .find((line) => AGENT_DEVICE_HELPER.test(line)) ?? null;

// What a person sees of a dump: system bars are left out, so the clock ticking is no change.
const screenSignature = (xml: string, packageName: string) => {
  const { nodes } = parseUiAutomatorDump(xml, undefined, packageName);
  return {
    nodes,
    signature: nodes
      .map((node) =>
        [
          node.className,
          node.text,
          node.contentDesc ?? "",
          node.resourceId,
          node.visible,
          node.underLayer,
          node.cover,
          node.frame
            ? `${node.frame.x},${node.frame.y},${node.frame.width},${node.frame.height}`
            : "",
        ].join("|"),
      )
      .join("\n"),
    text: nodes.map((node) => `${node.text}${node.contentDesc ?? ""}`.trim()).join(""),
  };
};

// The app's own shown nodes: what a readiness marker or a person reads.
const shownAppNodes = (xml: string, packageName: string) =>
  parseUiAutomatorDump(xml, undefined, packageName).nodes.filter(
    (node) => node.visible && !node.underLayer && !node.foreign,
  );

const resourceIds = (nodes: ReadonlyArray<AndroidUiNode>) =>
  nodes.flatMap((node) =>
    node.resourceId ? [node.resourceId, node.resourceId.replace(/^[\w.]+:id\//, "")] : [],
  );

const launchCover = (tree: ReadonlyArray<AndroidUiNode>) =>
  tree.some(
    (node) =>
      node.visible &&
      !node.foreign &&
      !node.underLayer &&
      (node.text.trim() || node.contentDesc?.trim()) &&
      !/ProgressBar$/.test(node.className),
  )
    ? undefined
    : mobileCoverReason(tree.filter((node) => !node.foreign));

/** Why a dump is not yet the app's started screen by its readiness marker, or undefined. */
const markerMissing = (
  tree: ReadonlyArray<AndroidUiNode>,
  marker: MobileScreenMarker | undefined,
) => {
  if (marker === undefined) return undefined;
  const nodes = tree.filter((node) => node.visible && !node.underLayer && !node.foreign);
  const texts = nodes.flatMap((node) => [node.text, node.contentDesc ?? ""]);
  if (showsMarker(marker, texts.join(" "), resourceIds(nodes))) return undefined;
  const wanted = [
    ...(marker.texts ?? []).map((text) => `"${text}"`),
    ...(marker.ids ?? []).map((id) => `id ${id}`),
  ].join(" or ");
  return `its readiness marker ${wanted} never appeared; the app showed: ${topTexts(texts)}`;
};

const centre = (frame: ScreenFrame) => ({
  x: Math.round(frame.x + frame.width / 2),
  y: Math.round(frame.y + frame.height / 2),
});

/**
 * The app's texts a screenshot of this dump shows, covered or not, so a reason names what a person
 * sees. A secure field's text shows how long the password is.
 */
const screenshotTexts = (xml: string, packageName: string) =>
  parseUiAutomatorDump(xml, undefined, packageName).nodes.flatMap((node) =>
    node.visible && !node.foreign
      ? [node.password && node.text ? REDACTED_FIELD_VALUE : node.text, node.contentDesc ?? ""]
      : [],
  );

/** The app's shown, uncovered elements of a dump, as sign-in reads them. */
const androidSignInScreen = (xml: string, packageName: string): SignInScreen => {
  const nodes = shownAppNodes(xml, packageName).filter(
    (node) => node.frame !== undefined && node.frame.width > 0 && node.frame.height > 0,
  );
  return {
    nodes: nodes.map((node) => ({
      texts: [node.text, node.contentDesc ?? ""].filter((text) => text.trim().length > 0),
      ids: resourceIds([node]),
      textInput: /EditText$/.test(node.className),
      secure: node.password === true,
      value: node.text,
      point: centre(node.frame!),
    })),
    texts: screenshotTexts(xml, packageName),
  };
};

/** Where a setup step taps, in pixels, and that element's label; null when none is on screen. */
const setupTapTarget = (xml: string, packageName: string, tap: MobileSetupStep["tap"]) => {
  const node = parseUiAutomatorDump(xml, undefined, packageName).nodes.find(
    (candidate) =>
      candidate.visible &&
      !candidate.underLayer &&
      candidate.frame !== undefined &&
      candidate.frame.width > 0 &&
      candidate.frame.height > 0 &&
      ((tap.text !== undefined &&
        (candidate.text.trim() === tap.text || candidate.contentDesc?.trim() === tap.text)) ||
        (tap.id !== undefined && resourceIds([candidate]).includes(tap.id))),
  );
  return node?.frame ? { ...centre(node.frame), label: node.text || node.contentDesc } : null;
};

// `input text` reads "%s" as a space and cannot take a literal space.
const inputText = (text: string) => text.replaceAll(" ", "%s");

const devicePanelAttached = (serial: string) =>
  `The T3 Device panel (agent-device) is attached to ${serial} and holds Android's screen reader; close the panel or give the verifier its own emulator.`;

/**
 * Reads `uiautomator dump` output. A dump killed by another UiAutomation client still exits 0 and
 * prints "Killed", so success is the XML, never the exit code alone.
 */
const readUiAutomatorOutput = (
  output: string,
): { readonly xml: string } | { readonly failure: string } =>
  /<hierarchy[\s>]|<displays[\s>]/.test(output)
    ? { xml: output }
    : {
        failure: output.trim()
          ? `it printed "${output.trim().slice(0, 200)}"`
          : "it printed nothing",
      };

export interface AdbAndroidEmulatorDriverOptions {
  /** How often the screen is read while it settles after launch (default 500 ms). */
  readonly settleIntervalMs?: number;
  /** The longest the first read waits for the app's focus and a still screen (default 10 s). */
  readonly settleTimeoutMs?: number;
  /** The longest sign-in waits for the signed-in marker (default 20 s). */
  readonly signInTimeoutMs?: number;
}

/**
 * Real local `adb` / `agent-device` Android Emulator driver.
 * Uses `preset.toolPaths?.adb ?? "adb"` on the preset's own emulatorSerial; there is no default
 * device, since the session uninstalls and clears the app on it.
 */
export const makeAdbAndroidEmulatorDriver = (
  options?: AdbAndroidEmulatorDriverOptions,
): AndroidEmulatorDriver["Service"] => ({
  openSession: Effect.fn("AndroidEmulatorDriver.adb.openSession")(function* ({
    preset,
    timeoutMs,
    projectRoots = [],
  }) {
    const execTool = runTool.bind(null, projectRoots);
    const execToolBuffer = runToolBuffer.bind(null, projectRoots);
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
    // Once LogBox was closed the app is known to be a React Native dev build for the session.
    let reactNativeDev = false;
    let unsettled: string | undefined;
    let starting: { readonly reason: string; readonly marker: MobileScreenMarker } | undefined;
    // Why sign-in or a setup step did not finish, so nothing on screen is judged.
    let setupBlocked: string | undefined;
    // LogBox notices closed before sign-in, which they can cover; evidence for the observations.
    let signInLogBox: ReadonlyArray<string> = [];

    // The verifier never shares a device with the panel, and never stops its helper: that would
    // break the user's panel.
    const refuseDevicePanel = Effect.fn("AndroidEmulatorDriver.adb.refuseDevicePanel")(
      function* () {
        const ps = yield* tryAdb(["ps", "-A", "-o", "PID,ARGS"]);
        if (ps !== null && findDevicePanelHelper(ps) !== null)
          return yield* new AndroidEmulatorDriverError({
            reason: "device_in_use",
            message: devicePanelAttached(serial),
          });
      },
    );
    yield* refuseDevicePanel();

    let windowsDump = true;
    const dumpOnce = Effect.fn("AndroidEmulatorDriver.adb.dumpOnce")(function* () {
      const run = (flags: ReadonlyArray<string>) =>
        Effect.promise(() =>
          execTool(
            adbBin,
            [...serialArgs, "exec-out", "uiautomator", "dump", ...flags, "/dev/tty"],
            timeoutMs,
          ).then(readUiAutomatorOutput, (cause) => ({ failure: `it failed: ${String(cause)}` })),
        );
      const read = yield* run(windowsDump ? ["--windows"] : []);
      // Only a rejected option means the release lacks `--windows`; any other failure is retried
      // with it, so one bad read never drops the other windows for the rest of the session.
      if (
        !("failure" in read) ||
        !windowsDump ||
        !/unknown|unrecognized|invalid|usage/i.test(read.failure)
      )
        return read;
      const plain = yield* run([]);
      if (!("failure" in plain)) windowsDump = false;
      return plain;
    });
    // A dump killed while no panel session exists is a one-off race, so it is read once more.
    const readScreen = Effect.fn("AndroidEmulatorDriver.adb.readScreen")(function* () {
      const first = yield* dumpOnce();
      if (!("failure" in first)) return first.xml;
      yield* refuseDevicePanel();
      const second = yield* dumpOnce();
      if (!("failure" in second)) return second.xml;
      return yield* new AndroidEmulatorDriverError({
        reason: "inspect_failed",
        message: `The screen read failed on ${serial}: uiautomator dump ${second.failure}, twice. Another UiAutomation client may hold Android's screen reader, so nothing on the screen was checked.`,
      });
    });

    const screenshot = Effect.tryPromise({
      try: () => execToolBuffer(adbBin, [...serialArgs, "exec-out", "screencap", "-p"], timeoutMs),
      catch: (cause) =>
        new AndroidEmulatorDriverError({
          reason: "inspect_failed",
          message: `Failed to capture Android screenshot on ${serial}: ${String(cause)}`,
        }),
    });

    // Waits until the app has focus and two reads in a row show the same screen. A screen that
    // never settles is judged on its last read; one the app never reached is left to the read,
    // which names the window that had focus.
    const settleAfterLaunch = Effect.fn("AndroidEmulatorDriver.adb.settleAfterLaunch")(function* (
      packageName: string,
      readyMarker?: MobileScreenMarker,
    ) {
      const intervalMs = options?.settleIntervalMs ?? 500;
      const deadline = (yield* Clock.currentTimeMillis) + (options?.settleTimeoutMs ?? 10_000);
      let previous: string | null = null;
      let focus: string | null = null;
      let failure: string | null = null;
      let blank = false;
      let notReady: string | undefined;
      let checked: ReadonlyArray<AndroidUiNode> | undefined;
      for (;;) {
        const window = yield* tryAdb(["dumpsys", "window"]);
        focus = window === null ? null : parseFocusedWindow(window);
        const read = yield* dumpOnce();
        failure = "failure" in read ? read.failure : null;
        const screen = "failure" in read ? null : screenSignature(read.xml, packageName);
        // A tree without any text or description is an app that has not drawn yet.
        blank = screen !== null && screen.text === "";
        const steady = screen !== null && !blank && screen.signature === previous;
        if (!steady) checked = undefined;
        let nodes = checked ?? screen?.nodes;
        if (
          steady &&
          !checked &&
          !("failure" in read) &&
          nodes?.some((node) => node.cover === "empty")
        ) {
          const png = yield* screenshot.pipe(Effect.option);
          if (png._tag === "Some")
            nodes = parseUiAutomatorDump(read.xml, pngSize(png.value), packageName, {
              reactNativeDev,
              screenshotPng: png.value,
            }).nodes;
          checked = nodes;
        }
        notReady = nodes && markerMissing(nodes, readyMarker);
        if (
          focus?.startsWith(`${packageName}/`) &&
          steady &&
          notReady === undefined &&
          nodes &&
          !launchCover(nodes)
        )
          return {};
        previous =
          focus?.startsWith(`${packageName}/`) && screen !== null ? screen.signature : null;
        if ((yield* Clock.currentTimeMillis) >= deadline) break;
        yield* Effect.sleep(intervalMs);
      }
      const seconds = (options?.settleTimeoutMs ?? 10_000) / 1000;
      if (!focus?.startsWith(`${packageName}/`))
        return {
          unsettled: `${focus ?? "No window"} had focus ${seconds} s after launch instead of ${packageName}.`,
        };
      if (failure !== null)
        return {
          unsettled: `The screen could not be read while waiting for it to settle: uiautomator dump ${failure}.`,
        };
      if (blank)
        return {
          unsettled: `The screen showed no text ${seconds} s after launch, so it was judged on its last read.`,
        };
      if (notReady !== undefined)
        return {
          starting: `The app was still starting ${seconds} s after launch: ${notReady}, so the screen was not checked.`,
        };
      return {
        unsettled: `The screen did not settle: it was still changing ${seconds} s after launch, so it was judged on its last read.`,
      };
    });

    // Taps what each setup step names while it is on screen, up to its tries, settling after
    // each tap; waits up to the step's waitMs for it to appear first. Returns a note when an
    // element never appeared, or was still there after its last try.
    const runSetupSteps = Effect.fn("AndroidEmulatorDriver.adb.runSetupSteps")(function* (
      packageName: string,
      steps: ReadonlyArray<MobileSetupStep>,
      allowDataChangingTaps: boolean,
    ) {
      const notes: Array<string> = [];
      let tapped = false;
      for (const step of steps) {
        const tries = step.maxTries ?? 1;
        const name = step.tap.text !== undefined ? `"${step.tap.text}"` : `id ${step.tap.id ?? ""}`;
        const waitMs = step.waitMs ?? SETUP_STEP_WAIT_MS;
        const intervalMs = options?.settleIntervalMs ?? 500;
        const polls = Math.max(1, Math.ceil(waitMs / Math.max(1, intervalMs)));
        for (let attempt = 0; attempt <= tries; attempt++) {
          // Prompts often appear after a network call, once the launch has settled.
          let target: ReturnType<typeof setupTapTarget> = null;
          let shown: ReadonlyArray<string> | null = null;
          for (let poll = 0; poll < (attempt === 0 ? polls : 1); poll++) {
            if (poll > 0 && intervalMs > 0) yield* Effect.sleep(intervalMs);
            const read = yield* dumpOnce();
            if ("failure" in read) continue;
            target = setupTapTarget(read.xml, packageName, step.tap);
            if (target !== null) break;
            shown = screenshotTexts(read.xml, packageName);
          }
          if (target === null) {
            if (attempt === 0)
              notes.push(
                `The setup step that taps ${name} never saw it within ${waitMs / 1000} s; the app showed: ${shown === null ? "nothing readable (the screen could not be read)" : topTexts(shown)}.`,
              );
            break;
          }
          if (attempt === tries) {
            notes.push(
              `The setup step that taps ${name} still found it after ${tries} ${tries === 1 ? "try" : "tries"}.`,
            );
            break;
          }
          const refused = refusedTap(
            `The setup step that taps ${name}`,
            target.label,
            allowDataChangingTaps,
          );
          if (refused !== undefined) return { tapped, note: undefined, refused };
          yield* tryAdb(["input", "tap", String(target.x), String(target.y)]);
          tapped = true;
          yield* settleAfterLaunch(packageName);
        }
      }
      return { tapped, note: notes.length > 0 ? notes.join(" ") : undefined, refused: undefined };
    });

    // Closes a dev build's non-fatal LogBox notices and panels, one tap per log, so the screen
    // under them is read; a fatal one stays for the judge. Returns what it closed.
    const dismissLogBox = Effect.fn("AndroidEmulatorDriver.adb.dismissLogBox")(function* (
      packageName: string,
      shown: string,
    ) {
      const dismissed: Array<string> = [];
      for (let tap = 0; tap < LOGBOX_DISMISS_LIMIT; tap++) {
        const read = tap === 0 ? { xml: shown } : yield* dumpOnce();
        if ("failure" in read) break;
        const next = nextLogBoxDismissal(
          readLogBox(
            androidLogBoxNodes(parseUiAutomatorDump(read.xml, undefined, packageName).nodes),
          ),
        );
        // Still there after its tap: LogBox merges repeats, so the tap did not close it.
        if (next === undefined || next.what === dismissed.at(-1)) break;
        const tapped = yield* tryAdb(["input", "tap", String(next.point.x), String(next.point.y)]);
        if (tapped === null) break;
        dismissed.push(next.what);
        yield* settleAfterLaunch(packageName);
      }
      return dismissed;
    });

    // Reads and drives the screen for sign-in. A failed command is never reported, since its
    // command line holds what was typed.
    const signInDevice = (packageName: string): SignInDevice => {
      const intervalMs = options?.settleIntervalMs ?? 500;
      const waitMs = options?.signInTimeoutMs ?? 20_000;
      return {
        read: () =>
          dumpOnce().pipe(
            Effect.map((read) =>
              "failure" in read ? null : androidSignInScreen(read.xml, packageName),
            ),
          ),
        tap: (point) =>
          tryAdb(["input", "tap", String(point.x), String(point.y)]).pipe(Effect.asVoid),
        type: Effect.fn("AndroidEmulatorDriver.adb.type")(function* (point, text, erase) {
          yield* tryAdb(["input", "tap", String(point.x), String(point.y)]);
          let typed: string | null = "";
          if (erase === undefined) typed = yield* tryAdb(["input", "text", inputText(text)]);
          else {
            // A tap puts the cursor where it lands; delete from the end.
            yield* tryAdb(["input", "keyevent", "KEYCODE_MOVE_END"]);
            if (erase > 0)
              yield* tryAdb(["input", "keyevent", ...Array.from({ length: erase }, () => "67")]);
            // Short pieces, for a retry after characters went missing.
            for (const piece of text.match(/[\s\S]{1,4}/gu) ?? [])
              if (typed !== null) typed = yield* tryAdb(["input", "text", inputText(piece)]);
          }
          // The keyboard can cover the button; Back closes it, and only while it is up.
          const ime = yield* tryAdb(["dumpsys", "input_method"]);
          if (ime !== null && /\bmInputShown=true\b/.test(ime))
            yield* tryAdb(["input", "keyevent", "KEYCODE_BACK"]);
          return typed !== null;
        }),
        typist: "adb input text",
        pause: () => (intervalMs > 0 ? Effect.sleep(intervalMs) : Effect.void),
        polls: Math.max(1, Math.ceil(waitMs / Math.max(1, intervalMs))),
        waited: `${waitMs / 1000} s`,
      };
    };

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

      launch: Effect.fn("AndroidEmulatorDriver.adb.launch")(function* ({
        packageName,
        launchUrl,
        readyMarker,
        setupSteps,
        extras,
        signIn,
        signedIn,
        allowDataChangingTaps,
      }) {
        setupBlocked = undefined;
        signInLogBox = [];
        yield* validateAndroidPackageName(packageName);
        if (launchUrl !== null) {
          yield* validateAndroidLaunchUrl(launchUrl, preset.appLinkSchemes);
        }
        const deviceSeconds = (yield* tryAdb(["date", "+%s"]))?.trim();
        launchedAt = deviceSeconds && /^\d+$/.test(deviceSeconds) ? `${deviceSeconds}.000` : null;
        const launchFailed = (message: string) =>
          new AndroidEmulatorDriverError({
            reason: "launch_failed",
            message: `Failed to launch Android package ${packageName} on ${serial}: ${message}`,
          });
        // `monkey` needs physical keys some emulators lack, so the launcher activity is resolved
        // and started by name.
        const launcherTarget = Effect.fn("AndroidEmulatorDriver.adb.launcherTarget")(function* () {
          const resolved = yield* Effect.tryPromise({
            try: () =>
              execTool(
                adbBin,
                buildAdbShellArgs(serialArgs, [
                  "cmd",
                  "package",
                  "resolve-activity",
                  "--brief",
                  "-c",
                  "android.intent.category.LAUNCHER",
                  packageName,
                ]),
                timeoutMs,
              ),
            catch: (cause) => launchFailed(String(cause)),
          });
          const component = parseLauncherActivity(resolved);
          if (component === null)
            return yield* launchFailed(
              `it has no launcher activity (Android answered "${resolved.trim() || "nothing"}"), so it cannot be opened without a launchUrl.`,
            );
          return ["-n", component];
        });
        const target =
          launchUrl === null
            ? yield* launcherTarget()
            : ["-a", "android.intent.action.VIEW", "-d", launchUrl, packageName];
        const extraArgs = Object.entries(extras ?? {}).flatMap(([key, value]) => [
          "--es",
          key,
          value,
        ]);
        const started = yield* Effect.tryPromise({
          try: () =>
            execTool(
              adbBin,
              buildAdbShellArgs(serialArgs, ["am", "start", "-W", ...extraArgs, ...target]),
              timeoutMs,
            ),
          catch: (cause) => launchFailed(String(cause)),
        });
        // Some releases report a failed start on stdout with exit status 0.
        const error = /^Error.*$/m.exec(started)?.[0];
        if (error !== undefined) return yield* launchFailed(error);
        launchPid = yield* readPid();
        // A launch URL opens its own screen, where the launch screen's marker is not expected.
        const marker = launchUrl === null ? readyMarker : undefined;
        const settled = yield* settleAfterLaunch(packageName, marker);
        unsettled = settled.unsettled;
        starting =
          settled.starting !== undefined && marker !== undefined
            ? { reason: settled.starting, marker }
            : undefined;
        if (setupSteps?.length) {
          const setup = yield* runSetupSteps(
            packageName,
            setupSteps,
            allowDataChangingTaps === true,
          );
          if (setup.refused !== undefined) {
            setupBlocked = setup.refused;
            return;
          }
          // A prompt a step dismissed may have hidden the marker: wait for it again.
          if (setup.tapped && marker !== undefined) {
            const again = yield* settleAfterLaunch(packageName, marker);
            unsettled = again.unsettled;
            starting =
              again.starting !== undefined ? { reason: again.starting, marker } : undefined;
          }
          if (setup.note !== undefined)
            unsettled = unsettled === undefined ? setup.note : `${unsettled} ${setup.note}`;
        }
        if (signIn === undefined && signedIn === undefined) return;
        const before = yield* dumpOnce();
        if (!("failure" in before)) signInLogBox = yield* dismissLogBox(packageName, before.xml);
        const device = signInDevice(packageName);
        const failed =
          signIn !== undefined
            ? yield* runSignIn(device, signIn, allowDataChangingTaps === true)
            : yield* awaitSignedIn(device, signedIn!);
        if (failed !== undefined) {
          setupBlocked = failed;
          return;
        }
        // Signed in: the app has started, and the screen sign-in led to is the one judged.
        starting = undefined;
        const after = yield* settleAfterLaunch(packageName, undefined);
        unsettled = after.unsettled;
      }),

      navigateBack,
      inspectActivityStack,

      inspect: Effect.fn("AndroidEmulatorDriver.adb.inspect")(function* (inspectInput) {
        const backNavigation = inspectInput.requiresBackNavigationCheck
          ? yield* navigateBack({ mode: inspectInput.backNavigationMode ?? "hardware_key" })
          : null;
        yield* refuseDevicePanel();
        const activityStack = yield* inspectActivityStack();
        const windowBefore = yield* tryAdb(["dumpsys", "window"]);
        const focusBefore = windowBefore === null ? null : parseFocusedWindow(windowBefore);
        let screenshotPng = yield* screenshot;
        let dump = yield* readScreen();
        const closedNow = yield* dismissLogBox(inspectInput.packageName, dump);
        if (closedNow.length > 0) {
          screenshotPng = yield* screenshot;
          dump = yield* readScreen();
        }
        const logBoxDismissed = [...signInLogBox, ...closedNow];
        if (logBoxDismissed.length > 0) reactNativeDev = true;
        const parsed = parseUiAutomatorDump(
          dump,
          pngSize(screenshotPng),
          inspectInput.packageName,
          {
            reactNativeDev,
            screenshotPng,
          },
        );
        const windowAfter = yield* tryAdb(["dumpsys", "window"]);
        const focusAfter = windowAfter === null ? null : parseFocusedWindow(windowAfter);
        const pid = yield* readPid();
        const crashLog =
          launchedAt === null
            ? null
            : yield* tryAdb(["logcat", "-d", "-b", "crash", "-T", launchedAt]);
        const errorLog =
          launchedAt === null || !launchPid
            ? null
            : yield* tryAdb(["logcat", "-d", "-T", launchedAt, `--pid=${launchPid}`, "*:E"]);
        const logcat =
          errorLog === null ? null : parseLogcatErrors(errorLog, launchPid ?? undefined);
        // An app modal keeps the activity's title, so only its window type shows it opened or
        // closed during the read; any modal type on either side counts.
        const [typeBefore, typeAfter] = [windowBefore, windowAfter].map((window) =>
          window === null ? null : parseFocusedWindowType(window),
        );
        const focusedWindowType =
          typeBefore === typeAfter
            ? (typeAfter ?? null)
            : ([typeBefore, typeAfter].find((type) => type && type !== "BASE_APPLICATION") ?? null);
        // The focus line answers which app is in front even where the stack cannot be read.
        const focusedActivity = focusAfter?.includes("/") ? focusAfter : undefined;
        return {
          emulatorSerial: serial,
          driverKind,
          packageName: inspectInput.packageName,
          launchUrl: inspectInput.launchUrl,
          resumedActivity: activityStack[0] ?? focusedActivity ?? "",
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
          logcatErrors: logcat && logcat.crashes,
          logcatOtherErrors: logcat && logcat.other,
          layoutIssues: null,
          appProcessAlive: pid === null ? null : pid !== undefined,
          focus: { before: focusBefore, after: focusAfter },
          focusedWindowType,
          ...(unsettled !== undefined ? { unsettled } : {}),
          ...(starting !== undefined && markerMissing(parsed.nodes, starting.marker) !== undefined
            ? { starting: launchCover(parsed.nodes) ?? starting.reason }
            : {}),
          ...(logBoxDismissed.length > 0 ? { logBoxDismissed } : {}),
          ...(setupBlocked !== undefined ? { setupBlocked } : {}),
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
