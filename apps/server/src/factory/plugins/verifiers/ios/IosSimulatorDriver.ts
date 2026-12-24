// oxlint-disable effecttsgo/node-builtin-import -- Runs configurable xcrun simctl / AX bridge commands and scans local DiagnosticReports for iOS Simulator verification.
import { installedTool, hostToolEnvironment } from "../../../verification/TrustedTools.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import type {
  IosVerifierPresetConfig,
  MobileScreenMarker,
  MobileSetupStep,
  VerifierLoginConfig,
} from "@t3tools/contracts/factoryPlugins";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { LSOF_BIN, lsofListenerArgs, singleListenerPid } from "../MobileBuild.ts";
import {
  awaitSignedIn,
  REDACTED_FIELD_VALUE,
  refusedTap,
  runSignIn,
  type MobileSignInPlan,
  type SignInDevice,
  type SignInScreen,
} from "../MobileSignIn.ts";
import { isAllowedToolPath } from "../presets/PresetLoader.ts";
import {
  framesOverlap,
  innermostScreenText,
  SETUP_STEP_WAIT_MS,
  showsMarker,
  type MobileLayer,
  mobileCoverReason,
  topTexts,
  underLaterLayers,
  type ScreenText,
} from "../VerifierAssertions.ts";
import {
  LOGBOX_DISMISS_LIMIT,
  nextLogBoxDismissal,
  reactNativeDevOverlays,
  readLogBox,
} from "../LogBox.ts";
import { MINIMAL_PNG_BYTES } from "../web/WebBrowserDriver.ts";

export class IosSimulatorDriverError extends Schema.TaggedError<IosSimulatorDriverError>()(
  "IosSimulatorDriverError",
  {
    reason: Schema.Literals([
      "invalid_scheme",
      "boot_failed",
      "reset_failed",
      "install_failed",
      "launch_failed",
      "inspect_failed",
      "driver_unavailable",
      "timeout",
    ]),
    message: Schema.String,
  },
) {}

export interface IosAccessibilityNode extends MobileLayer {
  readonly role: string;
  readonly label: string;
  readonly value?: string;
  readonly enabled: boolean;
  readonly visible: boolean;
  readonly testId?: string;
  /** Screen position in points, as the accessibility bridge reported it. */
  readonly frame?: IosFrame;
}

export interface IosFrame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface IosSimulatorObservation {
  readonly simulatorUdid: string;
  readonly bundleId: string;
  readonly launchUrl: string | null;
  readonly activeScreen: string;
  readonly visibleTexts: ReadonlyArray<string>;
  readonly accessibilityTree: ReadonlyArray<IosAccessibilityNode>;
  /** Each list is null when it could not be read on this run, never an empty "clean" list. */
  readonly crashReports: ReadonlyArray<string> | null;
  readonly consoleErrors: ReadonlyArray<string> | null;
  readonly layoutIssues: ReadonlyArray<string> | null;
  readonly screenshotPng: Uint8Array;
  readonly assertionsExecuted?: number;
  /** The bundle id of the app in front, as the device reported it; null or absent when not read. */
  readonly foregroundBundleId?: string | null;
  /** Whether the app's process was running when checked; null or absent when not read. */
  readonly appProcessAlive?: boolean | null;
  /** How long after the screen was read crash reports were scanned again; absent when not rescanned. */
  readonly crashSettleMs?: number;
  /** Why the screen read cannot be tied to this simulator's launch of the app; absent when it can. */
  readonly unboundScreen?: string;
  /** Where each visible text sits on screen, for review marks; absent when the bridge gave no frames. */
  readonly screenText?: ScreenText;
  /** What on screen may show text the tree lacks, such as a web view; absent when nothing does. */
  readonly unreadSurface?: string;
  /** A note on how the launch settled before the screen was read; absent when it settled as expected. */
  readonly unsettled?: string;
  /** Why the app had not finished starting when the screen was read; nothing on it is judged. */
  readonly starting?: string;
  /** React Native LogBox notices and panels closed before the screen was read; evidence only. */
  readonly logBoxDismissed?: ReadonlyArray<string>;
  /** The tool that read the screen, and its version. */
  readonly inspector?: IosInspector;
  /** Why sign-in or a setup step did not finish before the screen was read; nothing is judged. */
  readonly setupBlocked?: string;
}

export interface IosInspector {
  readonly name: string;
  /** Null when the tool did not report one. */
  readonly version: string | null;
  /** Why its output may differ from what the verifier was tested with; absent when tested. */
  readonly warning?: string;
}

export interface IosSimulatorInspectInput {
  readonly criterion: CriterionSpec;
  readonly bundleId: string;
  readonly launchUrl: string | null;
  readonly login: VerifierLoginConfig;
  readonly launchEnv?: Readonly<Record<string, string>>;
  readonly credentials?: { readonly username: string; readonly password: string };
}

export interface IosSimulatorSession {
  readonly simulatorUdid: string;
  readonly resetAppState: (bundleId: string) => Effect.Effect<void, IosSimulatorDriverError>;
  readonly eraseSimulator: () => Effect.Effect<void, IosSimulatorDriverError>;
  readonly resetAndInstall: (input: {
    readonly appPath: string;
    readonly bundleId: string;
    readonly resetMode: "uninstall_reinstall" | "erase_boot";
  }) => Effect.Effect<void, IosSimulatorDriverError>;
  readonly launch: (input: {
    readonly bundleId: string;
    readonly launchUrl: string | null;
    readonly launchEnv?: Readonly<Record<string, string>>;
    readonly readyMarker?: MobileScreenMarker;
    readonly setupSteps?: ReadonlyArray<MobileSetupStep>;
    readonly signIn?: MobileSignInPlan["signIn"];
    /** On screen once an injected session took. */
    readonly signedIn?: MobileScreenMarker;
    readonly allowDataChangingTaps?: boolean;
  }) => Effect.Effect<void, IosSimulatorDriverError>;
  readonly inspect: (
    input: IosSimulatorInspectInput,
  ) => Effect.Effect<IosSimulatorObservation, IosSimulatorDriverError>;
  readonly close: () => Effect.Effect<void>;
}

export interface OpenIosSimulatorSessionInput {
  readonly projectRoots?: readonly string[];
  readonly preset: IosVerifierPresetConfig;
  readonly timeoutMs: number;
  /** The process that held the preset's wdaPort when the build began. */
  readonly wdaListenerPid?: number | undefined;
}

/**
 * B2-6 pluggable iOS Simulator driver (`simctl` + AX bridge adapter).
 * Zero hardcoded host paths: all tool paths, derivedDataDir, agentHome, and UDID come from
 * preset configuration or macOS toolchain discovery.
 */
export class IosSimulatorDriver extends Context.Service<
  IosSimulatorDriver,
  {
    readonly openSession: (
      input: OpenIosSimulatorSessionInput,
    ) => Effect.Effect<IosSimulatorSession, IosSimulatorDriverError>;
  }
>()("t3/factory/plugins/verifiers/ios/IosSimulatorDriver") {}

const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;
const ALREADY_SHUT_DOWN = "current state: shutdown";
const NOT_RUNNING = "found nothing to terminate";
const STDERR_TAIL = 500;
const MAX_CRASH_FILES_SCANNED = 50;
const MAX_CRASH_FILE_BYTES = 65_536;

/** Validates that an optional deep-link launchUrl uses one of the configured appLinkSchemes (A-10 X3). */
export const validateIosLaunchUrl = (
  launchUrl: string | undefined,
  appLinkSchemes: ReadonlyArray<string>,
): Effect.Effect<string | null, IosSimulatorDriverError> => {
  if (launchUrl === undefined || launchUrl.trim().length === 0) {
    return Effect.succeed(null);
  }
  return Effect.try({
    try: () => {
      if (launchUrl.startsWith("-") || /[\0\r\n]/.test(launchUrl)) {
        throw new Error(`Launch URL "${launchUrl}" contains disallowed control characters.`);
      }
      const colonIdx = launchUrl.indexOf(":");
      if (colonIdx <= 0) {
        throw new Error(`Launch URL "${launchUrl}" has no scheme.`);
      }
      const scheme = launchUrl.slice(0, colonIdx).toLowerCase();
      const allowed = new Set(appLinkSchemes.map((s) => s.toLowerCase()));
      if (!allowed.has(scheme)) {
        throw new Error(
          `Launch URL scheme "${scheme}" is not in configured appLinkSchemes [${appLinkSchemes.join(", ")}].`,
        );
      }
      return launchUrl;
    },
    catch: (cause) =>
      new IosSimulatorDriverError({
        reason: "invalid_scheme",
        message: String(cause),
      }),
  });
};

export interface IosCommandExecOptions {
  readonly timeoutMs: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string | Uint8Array;
}

export interface IosCommandExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The command was killed for running past its timeout. */
  readonly timedOut?: boolean;
}

export type IosCommandExecutor = (
  binary: string,
  args: ReadonlyArray<string>,
  options: IosCommandExecOptions,
) => Promise<IosCommandExecResult>;

export type IosHttpJsonFetcher = (
  url: string,
  timeoutMs: number,
  /** Absent for a GET. */
  request?: { readonly method: "POST" | "DELETE"; readonly body?: string },
) => Promise<{ readonly status: number; readonly body: string }>;

const defaultExecCommand =
  (roots: readonly string[]): IosCommandExecutor =>
  (binary, args, options) =>
    new Promise((resolve, reject) => {
      const child = NodeChildProcess.execFile(
        installedTool(binary, roots),
        [...args],
        {
          timeout: options.timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          env: { ...hostToolEnvironment(process.env, roots), ...options.env },
        },
        (error, stdout, stderr) => {
          if (error !== null) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOENT" || code === "EACCES") {
              reject(error);
              return;
            }
            const numericCode = typeof error.code === "number" ? error.code : 1;
            resolve({
              exitCode: numericCode,
              stdout: stdout ?? "",
              stderr: stderr || error.message,
              ...(error.killed === true ? { timedOut: true } : {}),
            });
            return;
          }
          resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
        },
      );
      if (options.input !== undefined && child.stdin !== null) {
        child.stdin.end(options.input);
      }
    });

const defaultFetchHttpText: IosHttpJsonFetcher = (rawUrl, timeoutMs, request) =>
  new Promise((resolve, reject) => {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      reject(new Error(`Unsupported WDA protocol "${parsed.protocol}".`));
      return;
    }
    const client = parsed.protocol === "https:" ? NodeHttps : NodeHttp;
    const body = request?.body;
    const headers =
      body === undefined
        ? undefined
        : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) };
    const req = client.request(
      parsed,
      { method: request?.method ?? "GET", timeout: timeoutMs, ...(headers ? { headers } : {}) },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP request to ${rawUrl} timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.end(body);
  });

export interface ScanIosCrashReportsInput {
  /** Defaults to `path.join(os.homedir(), "Library", "Logs", "DiagnosticReports")`. */
  readonly diagnosticReportsDir?: string;
  readonly bundleId: string;
  readonly processName?: string;
  readonly sinceMs?: number;
}

const extractCrashSummary = (fileName: string, content: string): string => {
  // Handle Apple JSON `.ips` (line 1 header JSON, then the payload JSON, which iOS pretty-prints
  // over many lines) or legacy `.crash` text.
  const lines = content.split(/\r?\n/);
  for (const line of [content.slice(content.indexOf("\n") + 1), ...lines.slice(0, 6)]) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const exception = parsed["exception"] as Record<string, unknown> | undefined;
      const excType =
        typeof exception?.["type"] === "string"
          ? exception["type"]
          : typeof parsed["termination"] === "object" && parsed["termination"] !== null
            ? String((parsed["termination"] as Record<string, unknown>)["indicator"] ?? "")
            : "";
      const excSignal =
        typeof exception?.["signal"] === "string" ? ` (${exception["signal"]})` : "";
      if (excType.length > 0) {
        return `${fileName}: ${excType}${excSignal}`;
      }
    } catch {
      // Fall through to plain text extraction.
    }
  }
  const excLine = lines.find((line) => /^Exception Type:|^Termination Reason:/i.test(line.trim()));
  if (excLine !== undefined) {
    return `${fileName}: ${excLine.trim().slice(0, 200)}`;
  }
  return fileName;
};

/**
 * Scans macOS DiagnosticReports (`~/Library/Logs/DiagnosticReports` by default) for `.ips` and
 * `.crash` crash logs matching the target app bundle/process modified on or after `sinceMs`.
 * Null when the folder cannot be read, so a missed crash never reads as none.
 */
export const scanIosCrashReports = (
  input: ScanIosCrashReportsInput,
): ReadonlyArray<string> | null => {
  const dir =
    input.diagnosticReportsDir ??
    NodePath.join(NodeOS.homedir(), "Library", "Logs", "DiagnosticReports");
  let entries: ReadonlyArray<NodeFS.Dirent>;
  try {
    entries = NodeFS.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates: Array<{
    readonly fileName: string;
    readonly fullPath: string;
    readonly mtimeMs: number;
  }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith(".ips") && !lower.endsWith(".crash")) continue;
    const fullPath = NodePath.join(dir, entry.name);
    try {
      const stat = NodeFS.statSync(fullPath);
      if (input.sinceMs !== undefined && stat.mtimeMs < input.sinceMs) {
        continue;
      }
      candidates.push({ fileName: entry.name, fullPath, mtimeMs: stat.mtimeMs });
    } catch {
      // Ignore transient files deleted between readdir and stat.
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const needles = [
    input.bundleId.toLowerCase(),
    ...(input.processName !== undefined && input.processName.trim().length > 0
      ? [input.processName.trim().toLowerCase()]
      : []),
  ];

  const reports: Array<string> = [];
  for (const item of candidates.slice(0, MAX_CRASH_FILES_SCANNED)) {
    let text = "";
    try {
      const fd = NodeFS.openSync(item.fullPath, "r");
      try {
        const buffer = Buffer.allocUnsafe(MAX_CRASH_FILE_BYTES);
        const bytesRead = NodeFS.readSync(fd, buffer, 0, MAX_CRASH_FILE_BYTES, 0);
        text = buffer.subarray(0, bytesRead).toString("utf8");
      } finally {
        NodeFS.closeSync(fd);
      }
    } catch {
      continue;
    }
    const lowerName = item.fileName.toLowerCase();
    const lowerText = text.toLowerCase();
    const matched = needles.some(
      (needle) => lowerName.includes(needle) || lowerText.includes(needle),
    );
    if (matched) {
      reports.push(extractCrashSummary(item.fileName, text));
    }
  }
  return reports;
};

export interface ParsedAxSnapshot {
  readonly activeScreen: string;
  readonly visibleTexts: ReadonlyArray<string>;
  readonly accessibilityTree: ReadonlyArray<IosAccessibilityNode>;
  readonly consoleErrors: ReadonlyArray<string> | null;
  readonly layoutIssues: ReadonlyArray<string> | null;
  readonly screenshotPng: Uint8Array | null;
  readonly screenText?: ScreenText;
  readonly unreadSurface?: string;
  /** Why the output holds no screen the verifier can read; nothing on it may be judged. */
  readonly unreadable?: string;
}

// Bridges spell flags as booleans, 1/0 or "1"/"0" (WebDriverAgent's isVisible and isEnabled).
const flagOf = (value: unknown) =>
  value === undefined
    ? undefined
    : value === true || value === 1 || value === "true" || value === "1";

// agent-device and WebDriverAgent give `rect` as an object; WebDriverAgent's `frame` is "{{x, y}, {w, h}}".
const frameOf = (obj: Record<string, unknown>): IosFrame | undefined => {
  const raw = obj["rect"] ?? obj["frame"];
  const parts =
    typeof raw === "string"
      ? /^\{\{(-?[\d.]+), (-?[\d.]+)\}, \{([\d.]+), ([\d.]+)\}\}$/.exec(raw)?.slice(1).map(Number)
      : raw !== null && typeof raw === "object"
        ? ["x", "y", "width", "height"].map((key) => (raw as Record<string, unknown>)[key])
        : undefined;
  if (!parts?.every((part) => typeof part === "number" && Number.isFinite(part))) return undefined;
  const [x, y, width, height] = parts as Array<number>;
  return width! >= 0 && height! >= 0 ? { x: x!, y: y!, width: width!, height: height! } : undefined;
};

const toAccessibilityNode = (
  obj: Record<string, unknown>,
  parentVisible: boolean,
  screen?: IosFrame,
): IosAccessibilityNode => {
  const role =
    typeof obj["role"] === "string"
      ? obj["role"]
      : typeof obj["type"] === "string"
        ? obj["type"]
        : "unknown";
  // WebDriverAgent's `name` is the accessibility identifier when one is set (an RN testID), so it
  // is never read as displayed text.
  const label =
    typeof obj["label"] === "string"
      ? obj["label"]
      : typeof obj["title"] === "string"
        ? obj["title"]
        : "";
  const value =
    typeof obj["value"] === "string" && obj["value"].length > 0
      ? obj["value"]
      : typeof obj["value"] === "number"
        ? String(obj["value"])
        : undefined;
  const testId =
    [obj["testId"], obj["identifier"], obj["rawIdentifier"]].find(
      (id): id is string => typeof id === "string" && id.length > 0,
    ) ??
    (typeof obj["name"] === "string" && obj["name"].length > 0 && obj["name"] !== label
      ? obj["name"]
      : undefined);
  const enabled = flagOf(obj["enabled"] ?? obj["isEnabled"]) ?? true;
  const frame = frameOf(obj);
  // Text laid out off screen (scrolled away) is in the tree but not in front of the user.
  // Text another view covers, or that a tap cannot reach, is not in front of the user either.
  const covered =
    obj["coveredBy"] !== undefined && obj["coveredBy"] !== null && obj["coveredBy"] !== "";
  const visible =
    parentVisible &&
    (flagOf(obj["visible"] ?? obj["isVisible"]) ?? true) &&
    flagOf(obj["hittable"] ?? obj["isHittable"]) !== false &&
    !covered &&
    (!frame || !screen || framesOverlap(frame, screen));
  return {
    role,
    label,
    ...(value !== undefined ? { value } : {}),
    enabled,
    visible,
    ...(testId !== undefined ? { testId } : {}),
    ...(frame !== undefined ? { frame } : {}),
  };
};

const BUTTON_ROLE = /^(?:XCUIElementType|AX)?Button$/i;

const screenTextOf = (
  nodes: ReadonlyArray<{ readonly node: IosAccessibilityNode; readonly parent: number }>,
  screen: IosFrame | undefined,
) =>
  innermostScreenText(
    nodes.map(({ node, parent }) => ({
      text: [...new Set([node.label.trim(), node.value?.trim() ?? ""])].filter(Boolean).join(" "),
      visible: node.visible,
      parent,
      frame: node.frame,
      button: BUTTON_ROLE.test(node.role) ? node.label.trim() : undefined,
    })),
    screen,
  );

// The screen is the bridge's measured viewport, or the frame of the root application or window.
const screenOf = (parsed: Record<string, unknown>, roots: unknown): IosFrame | undefined => {
  const viewport = frameOf({ rect: { x: 0, y: 0, ...(parsed["viewport"] as object) } });
  if (viewport && viewport.width > 0 && viewport.height > 0) return viewport;
  const first = Array.isArray(roots) ? roots[0] : roots;
  if (first === null || typeof first !== "object") return undefined;
  const root = first as Record<string, unknown>;
  const role = String(root["role"] ?? root["type"] ?? "");
  return /Application|Window/i.test(role) ? frameOf(root) : undefined;
};

interface FlattenState {
  readonly placed: Array<{ node: IosAccessibilityNode; parent: number }>;
  readonly byIndex: Map<number, number>;
  readonly screen: IosFrame | undefined;
}

const flattenAccessibilityNodes = (
  raw: unknown,
  state: FlattenState,
  parentVisible = true,
  parent = -1,
): void => {
  if (Array.isArray(raw)) {
    for (const item of raw) flattenAccessibilityNodes(item, state, parentVisible, parent);
    return;
  }
  if (raw === null || typeof raw !== "object") return;
  const obj = raw as Record<string, unknown>;
  const node = toAccessibilityNode(obj, parentVisible, state.screen);
  // agent-device lists nodes flat, naming each one's parent by index.
  const listedParent =
    typeof obj["parentIndex"] === "number" ? state.byIndex.get(obj["parentIndex"]) : undefined;
  const at = state.placed.push({ node, parent: listedParent ?? parent }) - 1;
  if (typeof obj["index"] === "number") state.byIndex.set(obj["index"], at);
  const children = obj["children"];
  if (Array.isArray(children)) {
    for (const child of children) flattenAccessibilityNodes(child, state, node.visible, at);
  }
};

const ancestors = function* (placed: FlattenState["placed"], index: number) {
  for (let at = placed[index]!.parent; at >= 0; at = placed[at]!.parent) yield at;
};

const WEB_VIEW_ROLE = /^(?:XCUIElementType|AX)?WebView$/i;

const clip = (frame: IosFrame, bounds: IosFrame): IosFrame | undefined => {
  const x = Math.max(frame.x, bounds.x);
  const y = Math.max(frame.y, bounds.y);
  const width = Math.min(frame.x + frame.width, bounds.x + bounds.width) - x;
  const height = Math.min(frame.y + frame.height, bounds.y + bounds.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
};

// WebDriverAgent wraps a web page in a view it calls hidden while the page shows, and gives that
// wrapper a frame in the web view's own coordinates. So flags and frames inside a web view prove
// nothing: its text counts as on screen, within the web view, and is never judged either way.
const markWebViewText = (placed: FlattenState["placed"], screen: IosFrame | undefined) => {
  const webViews = new Set(
    placed.flatMap(({ node }, index) =>
      node.visible && WEB_VIEW_ROLE.test(node.role) ? [index] : [],
    ),
  );
  if (webViews.size === 0) return false;
  placed.forEach((entry, index) => {
    const webView = [...ancestors(placed, index)].find((at) => webViews.has(at));
    if (webView === undefined) return;
    const bounds = placed[webView]!.node.frame;
    const { frame: raw, ...node } = entry.node;
    const frame = raw && bounds ? clip(raw, bounds) : raw;
    entry.node = {
      ...node,
      ...(frame ? { frame } : {}),
      visible: !frame || !screen || framesOverlap(frame, screen),
      underLayer: true,
    };
  });
  return true;
};

const SCROLL_BAR_LABEL = /^(Vertical|Horizontal) scroll bar, \d+ pages?$/;
// The value is a percentage in the simulator's language: "0%", "0 %", "%0", "٠٪".
const SCROLL_BAR_VALUE = /^(?:\p{Nd}+(?:[.,]\p{Nd}+)?\s?[%٪％]|[%٪％]\s?\p{Nd}+)$/u;
// UIKit insets its scroll indicators a few points inside the scroll view they belong to.
const SCROLL_BAR_MAX_THICKNESS = 40;
const SCROLL_BAR_EDGE_SLACK = 8;

// UIKit lists a scroll view's indicators after its content, across every row, labelled in the
// simulator's language ("Vertical scroll bar, 3 pages", "Vertikale Bildlaufleiste, 3 Seiten") with
// a percentage value. They draw nothing a person reads. Outside English they are told apart by
// shape: a thin strip on the scroll view's edge whose label counts pages and whose value is a percentage.
const scrollIndicators = (placed: FlattenState["placed"]) =>
  new Set(
    placed.flatMap(({ node, parent }, index) => {
      const frame = node.frame;
      const owner = parent >= 0 ? placed[parent]!.node.frame : undefined;
      if (!frame || !owner) return [];
      const english = SCROLL_BAR_LABEL.exec(node.label)?.[1];
      if (english !== undefined && node.value !== undefined && !/^\d+%$/.test(node.value))
        return [];
      if (
        english === undefined &&
        !(/\p{Nd}/u.test(node.label) && SCROLL_BAR_VALUE.test(node.value ?? ""))
      )
        return [];
      const vertical =
        frame.width <= SCROLL_BAR_MAX_THICKNESS &&
        frame.height >= frame.width &&
        Math.abs(frame.x + frame.width - (owner.x + owner.width)) <= SCROLL_BAR_EDGE_SLACK;
      const horizontal =
        frame.height <= SCROLL_BAR_MAX_THICKNESS &&
        frame.width >= frame.height &&
        Math.abs(frame.y + frame.height - (owner.y + owner.height)) <= SCROLL_BAR_EDGE_SLACK;
      const hugs =
        english === "Vertical"
          ? vertical
          : english === "Horizontal"
            ? horizontal
            : vertical || horizontal;
      return hugs ? [index] : [];
    }),
  );

const WINDOW_ROLE = /^(?:XCUIElementType|AX)?Window$/i;

/**
 * A React Native modal or an alert is presented as a second full-screen view in the window, after
 * the screen it covers. WebDriverAgent then lists only what is presented: the screen under it,
 * still drawn dimmed, is hidden or missing, so it cannot prove an absence.
 */
const presentsModal = (placed: FlattenState["placed"], screen: IosFrame | undefined) => {
  if (!screen) return false;
  const fullScreen = (frame: IosFrame | undefined) =>
    !!frame && frame.width >= 0.9 * screen.width && frame.height >= 0.9 * screen.height;
  return placed.some(({ node }, window) => {
    if (!node.visible || !WINDOW_ROLE.test(node.role)) return false;
    const layers = placed.filter(
      (child) => child.parent === window && fullScreen(child.node.frame),
    );
    const top = layers.findLastIndex((child) => child.node.visible);
    return top > 0 && layers.slice(0, top).some((child) => !child.node.visible);
  });
};

const MODAL_ROLE = /^(?:XCUIElementType|AX)?(?:Alert|Sheet)$/i;

// An alert or sheet covers whatever lies under it outside its own subtree.
const coverUnderModals = (placed: FlattenState["placed"]) => {
  const within = (index: number, ancestor: number) => {
    for (let at = index; at >= 0; at = placed[at]!.parent) if (at === ancestor) return true;
    return false;
  };
  const modals = placed.flatMap(({ node }, index) =>
    node.visible && node.frame && MODAL_ROLE.test(node.role) ? [{ index, frame: node.frame }] : [],
  );
  const covered = new Set<number>();
  // Parents come first, so a node with no position follows its parent's fate.
  placed.forEach((entry, index) => {
    const { node } = entry;
    if (!node.visible) return;
    const outside = modals.filter(
      (modal) => !within(index, modal.index) && !within(modal.index, index),
    );
    if (outside.length === 0) return;
    if (
      node.frame
        ? outside.some((modal) => framesOverlap(node.frame!, modal.frame))
        : covered.has(entry.parent)
    ) {
      entry.node = { ...node, visible: false };
      covered.add(index);
    } else if (!node.frame) entry.node = { ...node, underLayer: true };
  });
};

const CONTENT_ROLE = /(?:Image|Icon|ActivityIndicator|ProgressIndicator)$/i;

const markUnderLaterLayers = (
  placed: FlattenState["placed"],
  screen: IosFrame | undefined,
  indicators: ReadonlySet<number>,
  reactNativeDev: boolean,
  screenshotPng?: Uint8Array,
) => {
  // Where LogBox shows a dev build, React Native's empty debugging overlays cover nothing.
  const devOverlays = reactNativeDev
    ? reactNativeDevOverlays(
        placed.map(({ node, parent }) => ({
          text: node.label || (node.value ?? ""),
          parent,
          ...(node.frame ? { frame: node.frame } : {}),
        })),
        screen,
      )
    : new Set<number>();
  const layered = underLaterLayers(
    placed.map(({ node, parent }, index) => {
      const text = indicators.has(index) ? "" : `${node.label} ${node.value ?? ""}`.trim();
      return {
        parent,
        visible: node.visible,
        devOverlay: devOverlays.has(index),
        frame: node.frame,
        text,
        spinner: /(?:ActivityIndicator|ProgressIndicator)$/i.test(node.role),
        content: text !== "" || CONTENT_ROLE.test(node.role),
      };
    }),
    screen,
    screenshotPng,
  );
  for (const [index, layer] of layered) placed[index]!.node = { ...placed[index]!.node, ...layer };
};

const flattenTree = (
  parsed: Record<string, unknown>,
  roots: unknown,
  reactNativeDev = false,
  screenshotPng?: Uint8Array,
) => {
  const screen = screenOf(parsed, roots);
  const state: FlattenState = { placed: [], byIndex: new Map(), screen };
  flattenAccessibilityNodes(roots, state);
  const webView = markWebViewText(state.placed, screen);
  const modal = presentsModal(state.placed, screen);
  coverUnderModals(state.placed);
  const indicators = scrollIndicators(state.placed);
  markUnderLaterLayers(
    state.placed,
    screen,
    indicators,
    reactNativeDev || readLogBox(state.placed.map(({ node }) => node)) !== undefined,
    screenshotPng,
  );
  const kept = state.placed.filter((_, index) => !indicators.has(index));
  const nodes = kept
    .map(({ node }) => node)
    .filter((node) => node.label.length > 0 || node.value !== undefined || node.role !== "unknown");
  const screenText = screenTextOf(
    state.placed.map((entry, index) =>
      indicators.has(index) ? { ...entry, node: { ...entry.node, visible: false } } : entry,
    ),
    screen,
  );
  return {
    nodes,
    ...(screenText ? { screenText } : {}),
    ...(webView || modal
      ? {
          unreadSurface: [
            ...(webView ? ["a web view, whose page the verifier cannot read reliably"] : []),
            ...(modal
              ? [
                  "a modal view or alert over the app's screen, and what lies under it cannot be read",
                ]
              : []),
          ].join(", and "),
        }
      : {}),
  };
};

const APPLICATION_ROLE = /^(?:XCUIElementType|AX)?Application$/i;

/**
 * Why a screen is still the launch screen, or undefined once the app has drawn its own: a splash
 * shows nothing but the app's name (often one element covering the screen), or nothing at all.
 */
export const launchScreenOnly = (tree: ReadonlyArray<IosAccessibilityNode>) => {
  const appName = tree.find((node) => APPLICATION_ROLE.test(node.role))?.label.trim() ?? "";
  const texts = tree.flatMap((node) =>
    node.visible && !APPLICATION_ROLE.test(node.role)
      ? [node.label.trim(), node.value?.trim() ?? ""].filter(Boolean)
      : [],
  );
  if (texts.some((text) => text !== appName)) return undefined;
  return texts.length > 0 ? `the screen showed only "${appName}"` : "the screen showed no text";
};

// Text a later view may cover was not seen, so it is never listed as visible.
const shownTexts = (nodes: ReadonlyArray<IosAccessibilityNode>) =>
  nodes
    .flatMap((node) =>
      node.visible && !node.underLayer
        ? [node.label, ...(node.value !== undefined ? [node.value] : [])]
        : [],
    )
    .filter((text) => text.trim().length > 0);

// Inspectors print notes before their JSON, worded differently from one version to the next
// ("screen recording started 2m 56s ago", then "176s ago"), so the JSON may start on a later line.
const MAX_NOTE_SKIPS = 5;
const parseJsonAfterNotes = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch (error) {
    const lines = raw.split(/\r?\n/);
    let tries = 0;
    for (let at = 1; at < lines.length && tries < MAX_NOTE_SKIPS; at += 1) {
      if (!/^[{[]/.test(lines[at]!)) continue;
      tries += 1;
      try {
        return JSON.parse(lines.slice(at).join("\n"));
      } catch {
        // A note can itself start with a bracket; the JSON may start further down.
      }
    }
    throw error;
  }
};

// A tree with no text at all was not read, whatever the screen showed; judging it could only
// report text missing that was never looked for.
const textless = (nodes: ReadonlyArray<IosAccessibilityNode>) =>
  nodes.every((node) => node.label.trim().length === 0 && (node.value?.trim() ?? "") === "");

/**
 * Parses JSON accessibility output from `agent-device` or an AX CLI into structured nodes,
 * visible texts, active screen, errors, and optional PNG screenshot bytes.
 */
export const parseAxSnapshotJson = (rawJson: string): ParsedAxSnapshot => {
  const output = parseJsonAfterNotes(rawJson);
  const parsed = (
    output !== null && typeof output === "object" && !Array.isArray(output) ? output : {}
  ) as Record<string, unknown>;
  const roots = Array.isArray(parsed["nodes"])
    ? parsed["nodes"]
    : Array.isArray(parsed["accessibilityTree"])
      ? parsed["accessibilityTree"]
      : parsed["tree"] !== undefined
        ? parsed["tree"]
        : parsed["value"] !== undefined && typeof parsed["value"] === "object"
          ? parsed["value"]
          : undefined;
  const { nodes, screenText, unreadSurface } = flattenTree(parsed, roots ?? []);

  const explicitTexts = Array.isArray(parsed["visibleTexts"])
    ? parsed["visibleTexts"].filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  const derivedTexts = shownTexts(nodes);
  const visibleTexts = Array.from(new Set([...explicitTexts, ...derivedTexts]));
  const unreadable =
    roots !== undefined
      ? textless(nodes) && explicitTexts.length === 0
        ? "a tree in which no element has any text"
        : undefined
      : typeof parsed["description"] === "string"
        ? "a text description of the screen instead of a node tree"
        : `no node list (its fields: ${Object.keys(parsed).slice(0, 8).join(", ") || "none"})`;

  const activeScreen =
    typeof parsed["activeScreen"] === "string" && parsed["activeScreen"].trim().length > 0
      ? parsed["activeScreen"].trim()
      : typeof parsed["screen"] === "string" && parsed["screen"].trim().length > 0
        ? parsed["screen"].trim()
        : "Unknown";

  // A bridge that sends no console or layout list did not read one.
  const consoleErrors = Array.isArray(parsed["consoleErrors"])
    ? parsed["consoleErrors"].filter((item): item is string => typeof item === "string")
    : null;
  const layoutIssues = Array.isArray(parsed["layoutIssues"])
    ? parsed["layoutIssues"].filter((item): item is string => typeof item === "string")
    : null;
  const screenshotPng =
    typeof parsed["screenshotBase64"] === "string" && parsed["screenshotBase64"].trim().length > 0
      ? new Uint8Array(Buffer.from(parsed["screenshotBase64"], "base64"))
      : null;

  return {
    activeScreen,
    visibleTexts,
    accessibilityTree: nodes,
    consoleErrors,
    layoutIssues,
    screenshotPng,
    ...(screenText ? { screenText } : {}),
    ...(unreadSurface ? { unreadSurface } : {}),
    ...(unreadable ? { unreadable } : {}),
  };
};

/**
 * Parses WebDriverAgent `/source?format=json` output into a flat accessibility tree + visible texts.
 * `reactNativeDev`: the driver closed LogBox on this screen, so the app is a React Native dev build.
 */
export const parseWdaSourceTree = (
  rawJson: string,
  options?: { readonly reactNativeDev?: boolean; readonly screenshotPng?: Uint8Array | undefined },
): ParsedAxSnapshot => {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  const root = parsed["value"] ?? parsed;
  const { nodes, screenText, unreadSurface } = flattenTree(
    parsed,
    root,
    options?.reactNativeDev,
    options?.screenshotPng,
  );
  const visibleTexts = Array.from(new Set(shownTexts(nodes)));
  const unreadable =
    root === null || typeof root !== "object"
      ? "no element tree"
      : textless(nodes)
        ? "a tree in which no element has any text"
        : undefined;
  const navNode = nodes.find(
    (node) =>
      node.role.toLowerCase().includes("navigationbar") ||
      node.role.toLowerCase().includes("window"),
  );
  // WebDriverAgent never reads console output or layout problems.
  return {
    activeScreen: navNode?.label || navNode?.testId || "Application",
    visibleTexts,
    accessibilityTree: nodes,
    consoleErrors: null,
    layoutIssues: null,
    screenshotPng: null,
    ...(screenText ? { screenText } : {}),
    ...(unreadSurface ? { unreadSurface } : {}),
    ...(unreadable ? { unreadable } : {}),
  };
};

// Versions whose real output is captured in this verifier's test fixtures.
const TESTED_INSPECTORS = new Map([
  ["argent", { range: "0.33.x", pattern: /^0\.33\./ }],
  ["WebDriverAgent", { range: "16.x", pattern: /^16\./ }],
]);
const VERSION = /\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?/;

// Warns, never refuses: an untested version may read the screen correctly.
const inspectorOf = (name: string, version: string | null): IosInspector => {
  const tested = TESTED_INSPECTORS.get(name);
  const warning =
    version === null
      ? `${name} did not report its version, so its output may differ from what this verifier was tested with.`
      : tested === undefined
        ? `${name} ${version} has no captured output in this verifier's tests, so its output may differ from what the verifier reads.`
        : tested.pattern.test(version)
          ? undefined
          : `${name} ${version} is outside the tested range (${tested.range}), so its output may differ from what the verifier reads.`;
  return { name, version, ...(warning ? { warning } : {}) };
};

const inspectorLabel = (inspector: IosInspector) =>
  inspector.version === null ? inspector.name : `${inspector.name} ${inspector.version}`;

const unreadableScreen = (inspector: IosInspector, what: string, remedy: string) =>
  new IosSimulatorDriverError({
    reason: "driver_unavailable",
    message: `${inspectorLabel(inspector)} returned ${what}, so the screen was not read and nothing on it was judged. ${remedy}${inspector.warning ? ` ${inspector.warning}` : ""}`,
  });

// WebDriverAgent's /status names its build as `value.build.version`.
const wdaVersionOf = (body: string): string | null => {
  try {
    const version = (JSON.parse(body) as { value?: { build?: { version?: unknown } } }).value?.build
      ?.version;
    return typeof version === "string" && version.length > 0 ? version : null;
  } catch {
    return null;
  }
};

// The PID column of `launchctl list` rows naming the app; null when the output is not that table.
const launchctlAppPids = (output: string, bundleId: string): ReadonlyArray<string> | null => {
  const [header = "", ...rows] = output.split(/\r?\n/);
  if (!/^PID\s+Status\s+Label$/.test(header.trim())) return null;
  return rows
    .map((row) => row.trim().split(/\s+/))
    .filter((columns) => columns[2]?.startsWith(`UIKitApplication:${bundleId}[`))
    .map((columns) => columns[0] ?? "")
    .filter((pid) => /^\d+$/.test(pid));
};

/**
 * Whether `launchctl list` inside the simulator shows the app running. It prints
 * "PID\tStatus\tLabel" rows, one `UIKitApplication:<bundle id>[...]` per launch, with "-" for an
 * old launch with no process. Null when the output is not that table, or when two launches run.
 */
const parseLaunchctlAppAlive = (output: string, bundleId: string): boolean | null => {
  const pids = launchctlAppPids(output, bundleId);
  return pids === null || pids.length > 1 ? null : pids.length === 1;
};

/** The app's process id in `launchctl list` inside the simulator; null unless exactly one runs. */
const parseLaunchctlAppPid = (output: string, bundleId: string): number | null => {
  const pids = launchctlAppPids(output, bundleId);
  return pids?.length === 1 ? Number(pids[0]) : null;
};

// WebDriverAgent `/wda/activeAppInfo` answers `{ value: { bundleId, pid, name } }`.
const wdaActiveApp = (
  response: { readonly status: number; readonly body: string } | null,
): { readonly bundleId: string | null; readonly pid: number | null } => {
  if (response === null || response.status < 200 || response.status >= 300)
    return { bundleId: null, pid: null };
  try {
    const value = (JSON.parse(response.body) as { value?: { bundleId?: unknown; pid?: unknown } })
      .value;
    const pid = value?.pid;
    return {
      bundleId:
        typeof value?.bundleId === "string" && BUNDLE_ID_RE.test(value.bundleId)
          ? value.bundleId
          : null,
      pid: typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null,
    };
  } catch {
    return { bundleId: null, pid: null };
  }
};

type WdaActiveApp = ReturnType<typeof wdaActiveApp>;

const SPRINGBOARD = "com.apple.springboard";

// `simctl launch` prints "<bundle id>: <pid>".
const launchedPid = (stdout: string, bundleId: string) => {
  const pid = Number(
    new RegExp(`^${bundleId.replaceAll(".", "\\.")}: (\\d+)\\s*$`, "m").exec(stdout)?.[1],
  );
  return Number.isInteger(pid) && pid > 0 ? pid : null;
};

type WdaElement = Record<string, unknown> & { readonly children?: ReadonlyArray<WdaElement> };

const wdaRoot = (body: string): WdaElement | null => {
  try {
    const value = (JSON.parse(body) as { value?: unknown }).value;
    return value !== null && typeof value === "object" ? (value as WdaElement) : null;
  } catch {
    return null;
  }
};

const wdaElements = function* (element: WdaElement): Generator<WdaElement> {
  yield element;
  for (const child of element.children ?? []) yield* wdaElements(child);
};

const shownAlerts = (root: WdaElement) =>
  [...wdaElements(root)].filter(
    (element) =>
      MODAL_ROLE.test(String(element["type"] ?? "")) &&
      flagOf(element["isVisible"] ?? element["visible"]) !== false,
  );

/** The visible system alert SpringBoard shows, for a person to act on; null when none. */
const springboardAlert = (body: string) => {
  const root = wdaRoot(body);
  const label = root ? shownAlerts(root)[0]?.["label"] : undefined;
  return typeof label === "string" && label.trim() ? label.trim() : null;
};

/**
 * Where to tap "Open" on the prompt iOS shows when a custom-scheme URL is opened into a running
 * app: exactly one alert, asking to open in this app. Null for any other screen.
 */
const openUrlPromptButton = (body: string, appName: string) => {
  const root = wdaRoot(body);
  const alerts = root ? shownAlerts(root) : [];
  if (alerts.length !== 1 || alerts[0]!["label"] !== `Open in \u201c${appName}\u201d?`) return null;
  const buttons = [...wdaElements(alerts[0]!)].filter(
    (element) =>
      BUTTON_ROLE.test(String(element["type"] ?? "")) &&
      element["label"] === "Open" &&
      flagOf(element["isVisible"] ?? element["visible"]) !== false,
  );
  const frame = buttons.length === 1 ? frameOf(buttons[0]!) : undefined;
  return frame && frame.width > 0 && frame.height > 0
    ? { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 }
    : null;
};

const describeMarker = (marker: MobileScreenMarker) =>
  [
    ...(marker.texts ?? []).map((text) => `"${text}"`),
    ...(marker.ids ?? []).map((id) => `id ${id}`),
  ].join(" or ");

const shownIds = (tree: ReadonlyArray<IosAccessibilityNode>) =>
  tree.flatMap((node) => (node.visible && !node.underLayer && node.testId ? [node.testId] : []));

const launchCover = (tree: ReadonlyArray<IosAccessibilityNode>) =>
  tree.some(
    (node) =>
      node.visible &&
      !node.underLayer &&
      !APPLICATION_ROLE.test(node.role) &&
      (node.label.trim() || node.value?.trim()) &&
      !/(?:ActivityIndicator|ProgressIndicator)$/i.test(node.role),
  )
    ? undefined
    : mobileCoverReason(tree);

/** Why a screen read is not yet the app's started screen, or undefined once it is. */
const notStarted = (parsed: ParsedAxSnapshot, marker: MobileScreenMarker | undefined) => {
  const launchScreen = launchScreenOnly(parsed.accessibilityTree);
  if (launchScreen !== undefined) return launchScreen;
  if (
    marker === undefined ||
    showsMarker(marker, parsed.visibleTexts.join(" "), shownIds(parsed.accessibilityTree))
  )
    return undefined;
  const readable = parsed.accessibilityTree.flatMap((node) =>
    node.visible && !node.underLayer && !APPLICATION_ROLE.test(node.role)
      ? [node.label, node.value ?? ""]
      : [],
  );
  return `its readiness marker ${describeMarker(marker)} never appeared; the app showed: ${topTexts(readable)}`;
};

const TEXT_INPUT_ROLE =
  /^(?:XCUIElementType|AX)?(?:TextField|SecureTextField|TextView|SearchField)$/i;
const SECURE_ROLE = /^(?:XCUIElementType|AX)?SecureTextField$/i;
// WebDriverAgent types 60 keys a second by default, which drops characters on a busy machine.
const SLOW_TYPING_KEYS_PER_SECOND = 10;

/** Whether a node is a secure text field, whose value is never stored. */
export const isSecureIosNode = (node: IosAccessibilityNode) => SECURE_ROLE.test(node.role);

/**
 * What a screenshot of this read shows, covered or not, so a reason names what a person sees. Each
 * element's label and value apart, and a secure field's value redacted: it shows the password's length.
 */
const screenshotTexts = (parsed: ParsedAxSnapshot) =>
  parsed.accessibilityTree.flatMap((node) =>
    node.visible && !APPLICATION_ROLE.test(node.role)
      ? [
          ...new Set([
            node.label,
            SECURE_ROLE.test(node.role) && node.value ? REDACTED_FIELD_VALUE : (node.value ?? ""),
          ]),
        ]
      : [],
  );

/** The shown, uncovered elements of a WebDriverAgent screen read, as sign-in reads them. */
const iosSignInScreen = (body: string): SignInScreen => {
  const parsed = parseWdaSourceTree(body);
  const nodes = parsed.accessibilityTree.filter(
    (node) =>
      node.visible &&
      !node.underLayer &&
      !APPLICATION_ROLE.test(node.role) &&
      node.frame !== undefined &&
      node.frame.width > 0 &&
      node.frame.height > 0,
  );
  return {
    nodes: nodes.map((node) => ({
      texts: [node.label, node.value ?? ""].filter((text) => text.trim().length > 0),
      ids: node.testId === undefined ? [] : [node.testId],
      textInput: TEXT_INPUT_ROLE.test(node.role),
      secure: SECURE_ROLE.test(node.role),
      value: node.value ?? "",
      point: {
        x: node.frame!.x + node.frame!.width / 2,
        y: node.frame!.y + node.frame!.height / 2,
      },
    })),
    texts: screenshotTexts(parsed),
  };
};

/** Where a setup step taps, in points, and that element's label; null when none is on screen. */
const setupTapTarget = (parsed: ParsedAxSnapshot, tap: MobileSetupStep["tap"]) => {
  const node = parsed.accessibilityTree.find(
    (candidate) =>
      candidate.visible &&
      !candidate.underLayer &&
      candidate.frame !== undefined &&
      candidate.frame.width > 0 &&
      candidate.frame.height > 0 &&
      ((tap.text !== undefined &&
        (candidate.label.trim() === tap.text || candidate.value?.trim() === tap.text)) ||
        (tap.id !== undefined && candidate.testId === tap.id)),
  );
  return node?.frame
    ? {
        x: node.frame.x + node.frame.width / 2,
        y: node.frame.y + node.frame.height / 2,
        label: node.label || node.value,
      }
    : null;
};

// Simulator apps are host processes, so a pid names one launch on one simulator. WebDriverAgent
// listens on a shared port and may be attached to any simulator; the app it reads before and
// after the screen must be the same process, and this simulator's.
const wdaBinding = (
  udid: string,
  before: WdaActiveApp,
  after: WdaActiveApp,
  simulatorPid: number | null,
) =>
  before.pid === null || after.pid === null
    ? `WebDriverAgent did not report the process of the app in front, so its screen could not be tied to simulator ${udid} and was not checked.`
    : before.pid !== after.pid || before.bundleId !== after.bundleId
      ? `The app in front changed while WebDriverAgent read the screen (process ${before.pid}, then ${after.pid}), so the screen was not checked.`
      : simulatorPid === null
        ? `The app's process on simulator ${udid} could not be read, so WebDriverAgent's screen could not be tied to it and was not checked.`
        : after.pid !== simulatorPid
          ? `WebDriverAgent showed process ${after.pid}, but the app on simulator ${udid} is process ${simulatorPid}, so the screen came from another simulator or another launch and was not checked.`
          : undefined;

// A WebDriverAgent the build could have started may report any screen.
const wdaListenerBinding = (
  port: number,
  recorded: number | undefined,
  seen: ReadonlyArray<number | null>,
) =>
  recorded === undefined
    ? `WebDriverAgent was not running on port ${port} before the build, so the screen it reports could come from the build and was not checked. Start WebDriverAgent before verification.`
    : seen.find((pid) => pid !== recorded) !== undefined
      ? `WebDriverAgent's listener changed during the build: process ${recorded} held port ${port} before it, ${seen.find((pid) => pid !== recorded) ?? "none or several"} when the screen was read, so the screen was not checked.`
      : undefined;

export interface IosAxBridgeConfig {
  /** Accessibility bridge kind: "agent_device", "argent", "ax_cli", or "wda" (WebDriverAgent HTTP). */
  readonly kind: "agent_device" | "argent" | "ax_cli" | "wda";
  /** Executable name or absolute path for CLI-based AX bridges. */
  readonly binary?: string;
  /** Optional fixed arguments passed before inspection flags. */
  readonly extraArgs?: ReadonlyArray<string>;
  /** Base URL for WebDriverAgent HTTP bridge when `kind === "wda"` (e.g. `http://127.0.0.1:8100`). */
  readonly wdaUrl?: string;
}

export interface SimctlIosSimulatorDriverOptions {
  /**
   * S1-11: Implicit `"booted"` fallback is disabled by default so verifiers never erase or
   * uninstall apps from a developer's open simulator. Require an explicit `simulatorUdid`
   * unless opted in here.
   */
  readonly allowBootedFallback?: boolean;
  /** Configured accessibility bridge for live UI tree inspection (`agent-device`, `ax_cli`, or `wda`). */
  readonly axBridge?: IosAxBridgeConfig;
  /** When `resetAppState` fails during `uninstall_reinstall`, escalate to `eraseSimulator` (DC simulator.py fail-closed discipline). */
  readonly fallbackToEraseOnCleanFailure?: boolean;
  /** Override DiagnosticReports directory for `.ips`/`.crash` scanning (defaults to `~/Library/Logs/DiagnosticReports`). */
  readonly diagnosticReportsDir?: string;
  /** Injectable command executor for deterministic tests (defaults to `execFile` without shell interpolation). */
  readonly execCommand?: IosCommandExecutor;
  /** Injectable HTTP fetcher for WebDriverAgent bridge tests. */
  readonly fetchHttp?: IosHttpJsonFetcher;
  /** Injectable crash report scanner for deterministic tests. */
  readonly scanCrashReports?: (input: ScanIosCrashReportsInput) => ReadonlyArray<string> | null;
  /** How long to wait after reading the screen before scanning for crashes again (default 2000). */
  readonly crashSettleMs?: number;
  /** Once the app is gone, how long to keep scanning for its crash report (default 6000). */
  readonly crashReportWaitMs?: number;
  /** How long a launch may take to show the app, settled, before the screen is read (default 10000). */
  readonly launchSettleTimeoutMs?: number;
  /** How long the signed-in marker may take to appear after sign-in (default 20000). */
  readonly signInTimeoutMs?: number;
  /** How often a launch, and a crash report, are polled (default 500). */
  readonly pollMs?: number;
  /** Injectable clock for crash-report timestamp filtering. */
  readonly nowMs?: () => number;
}

const isSafeBundleId = (bundleId: string): boolean => BUNDLE_ID_RE.test(bundleId);

const isSafeAppPath = (appPath: string): boolean =>
  appPath.trim().length > 0 &&
  appPath.replace(/\/+$/, "").endsWith(".app") &&
  !appPath.split("/").includes("..") &&
  !/[\0\r\n]/.test(appPath);

const tail = (text: string): string => text.trim().slice(-STDERR_TAIL);

const decodeShotJsonBody = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Real local `xcrun simctl` + AX bridge simulator driver with DC clean-state reset discipline,
 * `.ips`/`.crash` scanning, and fail-closed `driver_unavailable` when no AX bridge is configured.
 */
// `simctl list devices -j` answers `{ devices: { <runtime>: [{ udid, name, state }] } }`; null
// when it is not that. "booted" stands for whichever device is booted.
export const listedDevice = (json: string, udid: string) => {
  try {
    const { devices } = JSON.parse(json) as {
      devices?: Record<
        string,
        ReadonlyArray<{ udid?: unknown; name?: unknown; state?: unknown; isAvailable?: unknown }>
      >;
    };
    if (devices === null || typeof devices !== "object") return null;
    const device = Object.values(devices)
      .flat()
      .find((entry) => (udid === "booted" ? entry.state === "Booted" : entry.udid === udid));
    return {
      name: typeof device?.name === "string" ? device.name : undefined,
      found: !!device,
      available: device?.isAvailable !== false,
    };
  } catch {
    return null;
  }
};

const DEFAULT_BOOT_TIMEOUT_MS = 600_000;

export const makeSimctlIosSimulatorDriver = (
  options?: SimctlIosSimulatorDriverOptions,
): IosSimulatorDriver["Service"] => {
  const fetchHttp = options?.fetchHttp ?? defaultFetchHttpText;
  const crashScanner = options?.scanCrashReports ?? scanIosCrashReports;
  // oxlint-disable-next-line effecttsgo/global-date -- Synchronous timestamp provider injected for diagnostic crash-report cutoff.
  const nowMs = options?.nowMs ?? (() => Date.now());
  const crashSettleMs = options?.crashSettleMs ?? 2_000;
  const crashReportWaitMs = options?.crashReportWaitMs ?? 6_000;
  const launchSettleTimeoutMs = options?.launchSettleTimeoutMs ?? 10_000;
  const signInTimeoutMs = options?.signInTimeoutMs ?? 20_000;
  const pollMs = options?.pollMs ?? 500;
  const polls = (forMs: number) => Math.max(1, Math.ceil(forMs / Math.max(1, pollMs)));
  const seconds = (ms: number) => `${ms / 1000} s`;

  return {
    openSession: Effect.fn("IosSimulatorDriver.simctl.openSession")(function* ({
      preset,
      timeoutMs,
      wdaListenerPid,
      projectRoots = [],
    }) {
      const execCommand = options?.execCommand ?? defaultExecCommand(projectRoots);
      yield* validateIosLaunchUrl(preset.launchUrl, preset.appLinkSchemes);
      const xcrunBin = preset.toolPaths?.["xcrun"] ?? "xcrun";
      if (!isAllowedToolPath("xcrun", xcrunBin)) {
        return yield* new IosSimulatorDriverError({
          reason: "boot_failed",
          message: `Disallowed xcrun tool path "${xcrunBin}". Only allowlisted canonical xcrun paths are permitted.`,
        });
      }
      const rawUdid = preset.simulatorUdid?.trim();
      const udid =
        rawUdid !== undefined && rawUdid.length > 0
          ? rawUdid
          : options?.allowBootedFallback === true
            ? "booted"
            : null;
      if (udid === null || (udid === "booted" && options?.allowBootedFallback !== true)) {
        return yield* new IosSimulatorDriverError({
          reason: "boot_failed",
          message:
            'No device configured: the preset names no simulatorUdid (the implicit "booted" simulator is refused), so no simulator was touched.',
        });
      }
      const runSimctl = async (
        args: ReadonlyArray<string>,
        opts?: {
          readonly okIf?: string;
          readonly env?: Readonly<Record<string, string>>;
          readonly input?: string | Uint8Array;
        },
      ): Promise<string> => {
        const res = await execCommand(xcrunBin, ["simctl", ...args], {
          timeoutMs,
          ...(opts?.env !== undefined ? { env: opts.env } : {}),
          ...(opts?.input !== undefined ? { input: opts.input } : {}),
        });
        if (res.exitCode === 0) {
          return res.stdout;
        }
        const combinedLower = `${res.stderr}\n${res.stdout}`.toLowerCase();
        if (opts?.okIf !== undefined && combinedLower.includes(opts.okIf.toLowerCase())) {
          return res.stdout;
        }
        throw new Error(
          `simctl ${args[0] ?? ""} failed (exit ${res.exitCode}): ${tail(res.stderr || res.stdout)}`,
        );
      };

      // A device set belongs to the user that runs simctl, so the same runner that drives the device
      // confirms it exists. A UDID can also be pasted from another machine or a deleted device.
      const listing = yield* Effect.tryPromise({
        try: () => runSimctl(["list", "devices", "-j"]),
        catch: (cause) =>
          new IosSimulatorDriverError({
            reason: "boot_failed",
            message: `The simulator list could not be read, so simulator ${udid} was not touched: ${String(cause)}`,
          }),
      });
      const device = listedDevice(listing, udid);
      if (device === null)
        return yield* new IosSimulatorDriverError({
          reason: "boot_failed",
          message: `The simulator list from \`xcrun simctl list devices -j\` could not be read, so simulator ${udid} was not touched.`,
        });
      if (!device.found)
        return yield* new IosSimulatorDriverError({
          reason: "boot_failed",
          message: `Simulator ${udid} was not found in \`xcrun simctl list devices\` for the user that runs the verifier, so nothing was erased or uninstalled. Create the simulator as that user, or set the preset's simulatorUdid to a device that command lists.`,
        });
      if (preset.simulatorDeviceName !== undefined && device.name !== preset.simulatorDeviceName)
        return yield* new IosSimulatorDriverError({
          reason: "boot_failed",
          message: `Simulator ${udid} is ${device.name ?? "unnamed"}, not the preset's ${preset.simulatorDeviceName}, so nothing was erased or uninstalled.`,
        });

      // A simulator idle for days can take minutes to boot the first time; a second try is usually quick.
      const bootBudgetMs = preset.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
      const bootDevice = async () => {
        for (let attempt = 1; ; attempt += 1) {
          const res = await execCommand(xcrunBin, ["simctl", "bootstatus", udid, "-b"], {
            timeoutMs: bootBudgetMs,
          });
          if (res.exitCode === 0) return;
          if (res.timedOut !== true)
            throw new Error(
              `simctl bootstatus failed (exit ${res.exitCode}): ${tail(res.stderr || res.stdout)}`,
            );
          if (attempt === 2)
            throw new Error(
              `Simulator ${udid} did not finish booting in two tries of ${seconds(bootBudgetMs)} each. Boot it once by hand (\`xcrun simctl boot ${udid}\`), or raise the preset's bootTimeoutMs.`,
            );
        }
      };

      yield* Effect.tryPromise({
        try: bootDevice,
        catch: (cause) =>
          new IosSimulatorDriverError({
            reason: "boot_failed",
            message: `Failed to boot iOS Simulator (${udid}): ${String(cause)}`,
          }),
      });

      // WebDriverAgent comes from the preset as a port, so it is always on this host.
      const wdaPort = preset.wdaPort;
      const wdaPortRefusal =
        options?.axBridge === undefined &&
        wdaPort !== undefined &&
        !(Number.isInteger(wdaPort) && wdaPort >= 1024 && wdaPort <= 65535)
          ? `The preset's wdaPort ${wdaPort} is not a port from 1024 to 65535, so WebDriverAgent was not reached.`
          : null;
      // Only the preset's own port is tied to the WebDriverAgent that ran before the build.
      const wdaPortListened =
        options?.axBridge === undefined && wdaPort !== undefined && wdaPortRefusal === null
          ? wdaPort
          : undefined;
      const resolvedAxBridge: IosAxBridgeConfig | null = (() => {
        if (options?.axBridge !== undefined) {
          return options.axBridge;
        }
        if (wdaPort !== undefined && wdaPortRefusal === null)
          return { kind: "wda", wdaUrl: `http://127.0.0.1:${wdaPort}` };
        const argentPath = preset.toolPaths?.["argent"];
        if (argentPath !== undefined && isAllowedToolPath("argent", argentPath)) {
          return { kind: "argent", binary: argentPath };
        }
        return null;
      })();

      // Read once per session, the first time the screen is.
      let inspectorRead: Promise<IosInspector> | undefined;

      let launchedAtMs = nowMs();
      // Why the last launch did not settle on the app's own screen, for the observations.
      let unsettled: string | undefined;
      // Why no screen read can be the one the launch URL asked for.
      let urlUnopened: string | undefined;
      // Once LogBox was closed the app is known to be a React Native dev build for the session.
      let reactNativeDev = false;
      // Why the last launch never reached the app's started screen, with the marker it waited for.
      let starting:
        | { readonly reason: string; readonly marker?: MobileScreenMarker | undefined }
        | undefined;
      // Why sign-in or a setup step did not finish, so nothing on screen is judged.
      let setupBlocked: string | undefined;
      // LogBox notices closed before sign-in, which they can cover; evidence for the observations.
      let signInLogBox: ReadonlyArray<string> = [];

      const eraseSimulator: IosSimulatorSession["eraseSimulator"] = Effect.fn(
        "IosSimulatorDriver.simctl.eraseSimulator",
      )(function* () {
        yield* Effect.tryPromise({
          try: async () => {
            await runSimctl(["shutdown", udid], { okIf: ALREADY_SHUT_DOWN });
            await runSimctl(["erase", udid]);
            await bootDevice();
          },
          catch: (cause) =>
            new IosSimulatorDriverError({
              reason: "reset_failed",
              message: `Failed to erase and boot simulator ${udid}: ${String(cause)}`,
            }),
        });
      });

      const resetAppState: IosSimulatorSession["resetAppState"] = Effect.fn(
        "IosSimulatorDriver.simctl.resetAppState",
      )(function* (bundleId: string) {
        if (!isSafeBundleId(bundleId)) {
          return yield* new IosSimulatorDriverError({
            reason: "reset_failed",
            message: `Invalid iOS bundle identifier "${bundleId}".`,
          });
        }
        yield* Effect.tryPromise({
          try: async () => {
            await runSimctl(["terminate", udid, bundleId], { okIf: NOT_RUNNING });
            await runSimctl(["privacy", udid, "reset", "all", bundleId]).catch(() => undefined);
            await runSimctl(["uninstall", udid, bundleId]).catch(() => undefined);
            await runSimctl(["keychain", udid, "reset"]);
            await runSimctl(["pbcopy", udid], { input: "" });
          },
          catch: (cause) =>
            new IosSimulatorDriverError({
              reason: "reset_failed",
              message: `Failed clean app state reset for ${bundleId} on simulator ${udid}: ${String(cause)}`,
            }),
        });
      });

      const captureScreenshotPng = async (): Promise<Uint8Array> => {
        const tmpFile = NodePath.join(
          NodeOS.tmpdir(),
          `factory-ios-sim-${NodeCrypto.randomUUID()}.png`,
        );
        try {
          await runSimctl(["io", udid, "screenshot", "--type=png", tmpFile]);
          return new Uint8Array(NodeFS.readFileSync(tmpFile));
        } finally {
          try {
            NodeFS.rmSync(tmpFile, { force: true });
          } catch {
            // Best-effort cleanup of temp screenshot file.
          }
        }
      };

      const readScreenshot = async (baseUrl: string) => {
        try {
          const shot = await fetchHttp(`${baseUrl}/screenshot`, timeoutMs);
          if (shot.status >= 200 && shot.status < 300) {
            const value = (decodeShotJsonBody(shot.body) as Record<string, unknown>)["value"];
            if (typeof value === "string" && value.length > 0)
              return new Uint8Array(Buffer.from(value, "base64"));
          }
        } catch {
          // Fall back to simctl when the bridge cannot take a screenshot.
        }
        return captureScreenshotPng();
      };

      const scanCrashesSinceLaunch = (bundleId: string) =>
        crashScanner({
          ...(options?.diagnosticReportsDir !== undefined
            ? { diagnosticReportsDir: options.diagnosticReportsDir }
            : {}),
          bundleId,
          sinceMs: launchedAtMs,
        });

      // After the screen is read: settle so a crash report has time to land, then read whether
      // the app still runs and scan for crashes again.
      const readAfterScreen = Effect.fn("IosSimulatorDriver.simctl.readAfterScreen")(function* (
        bundleId: string,
        before: ReadonlyArray<string> | null,
      ) {
        if (crashSettleMs > 0) yield* Effect.sleep(crashSettleMs);
        const listed = yield* Effect.promise(() =>
          execCommand(xcrunBin, ["simctl", "spawn", udid, "launchctl", "list"], {
            timeoutMs,
          }).catch(() => null),
        );
        const readable = listed !== null && listed.exitCode === 0;
        const appProcessAlive = readable ? parseLaunchctlAppAlive(listed.stdout, bundleId) : null;
        let after = scanCrashesSinceLaunch(bundleId);
        // An exited app's report lands up to seconds later, so the verdict can say what crashed.
        const reportPolls =
          appProcessAlive === false && (before ?? []).length === 0 && crashReportWaitMs > 0
            ? polls(crashReportWaitMs)
            : 0;
        for (let poll = 0; poll < reportPolls && after?.length === 0; poll++) {
          if (pollMs > 0) yield* Effect.sleep(pollMs);
          after = scanCrashesSinceLaunch(bundleId);
        }
        return {
          appPid: readable ? parseLaunchctlAppPid(listed.stdout, bundleId) : null,
          appProcessAlive,
          crashReports: after === null ? null : Array.from(new Set([...(before ?? []), ...after])),
        };
      });

      const wdaBaseUrl =
        resolvedAxBridge?.kind === "wda" && wdaPortRefusal === null
          ? resolvedAxBridge.wdaUrl?.replace(/\/+$/, "") || undefined
          : undefined;

      // Taps, and types into what it tapped, through WebDriverAgent, which needs a session for it.
      // `erase` deletes that many characters first and types slowly, for a retry.
      const wdaTap = async (
        baseUrl: string,
        point: { readonly x: number; readonly y: number },
        text?: string,
        erase?: number,
      ) => {
        const opened = await fetchHttp(`${baseUrl}/session`, timeoutMs, {
          method: "POST",
          body: JSON.stringify({ capabilities: { alwaysMatch: {} } }),
        });
        const sessionId = (JSON.parse(opened.body) as { value?: { sessionId?: unknown } }).value
          ?.sessionId;
        if (typeof sessionId !== "string" || !/^[\w-]+$/.test(sessionId))
          throw new Error(`WebDriverAgent opened no session (HTTP ${opened.status}).`);
        try {
          const tapped = await fetchHttp(`${baseUrl}/session/${sessionId}/wda/tap`, timeoutMs, {
            method: "POST",
            body: JSON.stringify({ x: point.x, y: point.y }),
          });
          if (tapped.status < 200 || tapped.status >= 300)
            throw new Error(`WebDriverAgent refused the tap (HTTP ${tapped.status}).`);
          if (text === undefined) return;
          // A failure names only the status, never the text.
          const typed = await fetchHttp(`${baseUrl}/session/${sessionId}/wda/keys`, timeoutMs, {
            method: "POST",
            body: JSON.stringify({
              value: ["\b".repeat(erase ?? 0), text],
              ...(erase === undefined ? {} : { frequency: SLOW_TYPING_KEYS_PER_SECOND }),
            }),
          });
          if (typed.status < 200 || typed.status >= 300)
            throw new Error(`WebDriverAgent refused to type (HTTP ${typed.status}).`);
          // The keyboard's window is drawn over the app, so the screen under it reads as covered.
          // An iPhone keyboard hides only through one of its keys; return may submit the form, as
          // a person's would, and sign-in then finds the signed-in marker.
          await fetchHttp(`${baseUrl}/session/${sessionId}/wda/keyboard/dismiss`, timeoutMs, {
            method: "POST",
            body: JSON.stringify({
              keyNames: ["Hide keyboard", "Done", "done", "return", "Return"],
            }),
          }).catch(() => undefined);
        } finally {
          await fetchHttp(`${baseUrl}/session/${sessionId}`, timeoutMs, { method: "DELETE" }).catch(
            () => undefined,
          );
        }
      };

      /**
       * Waits until the launched app is in front, as the launched process, and two screen reads in
       * a row match. With `opened`, the screen must differ from the one before the URL was sent
       * (else it is `unchanged` if it held with no alert), and the prompt iOS shows for that URL
       * is answered "Open": our own openurl raised it.
       */
      const settleLaunch = Effect.fn("IosSimulatorDriver.simctl.settleLaunch")(function* (
        baseUrl: string,
        bundleId: string,
        pid: number | null,
        opened?: { readonly url: string; readonly before: string; readonly appName: string | null },
        readyMarker?: MobileScreenMarker,
      ) {
        let previous: string | null = null;
        let latest: string | null = null;
        let landed = opened === undefined;
        let steady = false;
        let checked: ParsedAxSnapshot | undefined;
        let front: WdaActiveApp = { bundleId: null, pid: null };
        let shown: string | null = null;
        const deadline = (yield* Clock.currentTimeMillis) + launchSettleTimeoutMs;
        for (let poll = 0; poll < polls(launchSettleTimeoutMs); poll++) {
          if (poll > 0 && (yield* Clock.currentTimeMillis) >= deadline) break;
          if (poll > 0 && pollMs > 0) yield* Effect.sleep(pollMs);
          front = wdaActiveApp(
            yield* Effect.promise(() =>
              fetchHttp(`${baseUrl}/wda/activeAppInfo`, timeoutMs).catch(() => null),
            ),
          );
          const ours = front.bundleId === bundleId && (pid === null || front.pid === pid);
          if (!ours && front.bundleId !== SPRINGBOARD) {
            previous = null;
            steady = false;
            continue;
          }
          const source = yield* Effect.promise(() =>
            fetchHttp(`${baseUrl}/source?format=json`, timeoutMs).catch(() => null),
          );
          const body = source && source.status >= 200 && source.status < 300 ? source.body : null;
          if (!ours) {
            previous = null;
            steady = false;
            shown = body === null ? null : springboardAlert(body);
            const open =
              body !== null && opened?.appName ? openUrlPromptButton(body, opened.appName) : null;
            if (open) yield* Effect.promise(() => wdaTap(baseUrl, open).catch(() => undefined));
            continue;
          }
          if (body === null) {
            previous = null;
            steady = false;
            continue;
          }
          steady = body === previous;
          if (!steady) checked = undefined;
          landed ||= body !== opened?.before;
          // A splash screen holds still too: the launch has settled once the app drew its own.
          if (landed && steady) {
            let parsed = checked ?? parseWdaSourceTree(body, { reactNativeDev });
            if (!checked && parsed.accessibilityTree.some((node) => node.cover === "empty")) {
              const screenshotPng = yield* Effect.promise(() =>
                readScreenshot(baseUrl).catch(() => undefined),
              );
              if (screenshotPng)
                parsed = parseWdaSourceTree(body, { reactNativeDev, screenshotPng });
            }
            checked = parsed;
            if (
              !launchCover(parsed.accessibilityTree) &&
              (opened !== undefined || notStarted(parsed, readyMarker) === undefined)
            )
              return { source: body, ours: true, landed };
          }
          previous = body;
          latest = body;
        }
        const waited = seconds(launchSettleTimeoutMs);
        const ours = front.bundleId === bundleId && (pid === null || front.pid === pid);
        const alert = ours && latest !== null ? springboardAlert(latest) : null;
        const stillStarting =
          ours && opened === undefined && latest !== null
            ? notStarted(parseWdaSourceTree(latest), readyMarker)
            : undefined;
        return {
          source: latest,
          ours,
          landed,
          starting:
            stillStarting === undefined
              ? undefined
              : `The app was still starting ${waited} after launch: ${stillStarting}, so the screen was not checked.`,
          unchanged: ours && !landed && steady && alert === null,
          alert,
          unsettled: !ours
            ? `For ${waited} after launch ${
                front.bundleId === null
                  ? "WebDriverAgent could not say which app was in front"
                  : front.bundleId === bundleId
                    ? `${bundleId} was in front as process ${front.pid}, not the launched process ${pid}`
                    : `${front.bundleId} was in front${shown === null ? "" : `, showing "${shown}"`}`
              }, not the launched app.`
            : stillStarting !== undefined
              ? undefined
              : `The screen was still changing ${waited} after launch, so the last read was judged.`,
        };
      });

      // Taps what each setup step names while it is on screen, up to its tries, settling after
      // each tap; waits up to the step's waitMs for it to appear first. Returns a note when an
      // element never appeared, or was still there after its last try.
      const runSetupSteps = Effect.fn("IosSimulatorDriver.simctl.runSetupSteps")(function* (
        baseUrl: string,
        bundleId: string,
        pid: number | null,
        steps: ReadonlyArray<MobileSetupStep>,
        allowDataChangingTaps: boolean,
      ) {
        const notes: Array<string> = [];
        let tapped = false;
        for (const step of steps) {
          const tries = step.maxTries ?? 1;
          const name =
            step.tap.text !== undefined ? `"${step.tap.text}"` : `id ${step.tap.id ?? ""}`;
          const waitMs = step.waitMs ?? SETUP_STEP_WAIT_MS;
          for (let attempt = 0; attempt <= tries; attempt++) {
            // Prompts often appear after a network call, once the launch has settled.
            let target: ReturnType<typeof setupTapTarget> = null;
            let shown: ReadonlyArray<string> | null = null;
            for (let poll = 0; poll < (attempt === 0 ? polls(waitMs) : 1); poll++) {
              if (poll > 0 && pollMs > 0) yield* Effect.sleep(pollMs);
              const source = yield* Effect.promise(() =>
                fetchHttp(`${baseUrl}/source?format=json`, timeoutMs).catch(() => null),
              );
              if (source === null || source.status < 200 || source.status >= 300) continue;
              const parsed = parseWdaSourceTree(source.body);
              target = setupTapTarget(parsed, step.tap);
              if (target !== null) break;
              shown = screenshotTexts(parsed);
            }
            if (target === null) {
              if (attempt === 0)
                notes.push(
                  `The setup step that taps ${name} never saw it within ${seconds(waitMs)}; the app showed: ${shown === null ? "nothing readable (the screen could not be read)" : topTexts(shown)}.`,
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
            yield* Effect.promise(() => wdaTap(baseUrl, target).catch(() => undefined));
            tapped = true;
            yield* settleLaunch(baseUrl, bundleId, pid);
          }
        }
        return { tapped, note: notes.length > 0 ? notes.join(" ") : undefined, refused: undefined };
      });

      // Reads and drives the screen for sign-in through WebDriverAgent.
      const signInDevice = (baseUrl: string): SignInDevice => ({
        read: () =>
          Effect.promise(() =>
            fetchHttp(`${baseUrl}/source?format=json`, timeoutMs).then(
              (res) => (res.status >= 200 && res.status < 300 ? iosSignInScreen(res.body) : null),
              () => null,
            ),
          ),
        tap: (point) => Effect.promise(() => wdaTap(baseUrl, point).catch(() => undefined)),
        type: (point, text, erase) =>
          Effect.promise(() =>
            wdaTap(baseUrl, point, text, erase).then(
              () => true,
              () => false,
            ),
          ),
        typist: "WebDriverAgent",
        pause: () => (pollMs > 0 ? Effect.sleep(pollMs) : Effect.void),
        polls: polls(signInTimeoutMs),
        waited: seconds(signInTimeoutMs),
      });

      // Closes a dev build's non-fatal LogBox notices and panels, one tap per log, so the screen
      // under them is read; a fatal one stays for the judge. Returns what it closed.
      const dismissLogBox = Effect.fn("IosSimulatorDriver.simctl.dismissLogBox")(function* (
        baseUrl: string,
      ) {
        const dismissed: Array<string> = [];
        for (let tap = 0; tap < LOGBOX_DISMISS_LIMIT; tap++) {
          const source = yield* Effect.promise(() =>
            fetchHttp(`${baseUrl}/source?format=json`, timeoutMs).catch(() => null),
          );
          if (source === null || source.status < 200 || source.status >= 300) break;
          const next = nextLogBoxDismissal(
            readLogBox(parseWdaSourceTree(source.body).accessibilityTree),
          );
          // Still there after its tap: LogBox merges repeats, so the tap did not close it.
          if (next === undefined || next.what === dismissed.at(-1)) break;
          const tapped = yield* Effect.promise(() =>
            wdaTap(baseUrl, next.point).then(
              () => true,
              () => false,
            ),
          );
          if (!tapped) break;
          dismissed.push(next.what);
          if (pollMs > 0) yield* Effect.sleep(pollMs);
        }
        return dismissed;
      });

      const session: IosSimulatorSession = {
        simulatorUdid: udid,
        resetAppState,
        eraseSimulator,
        resetAndInstall: Effect.fn("IosSimulatorDriver.simctl.resetAndInstall")(function* ({
          appPath,
          bundleId,
          resetMode,
        }) {
          if (!isSafeBundleId(bundleId)) {
            return yield* new IosSimulatorDriverError({
              reason: "reset_failed",
              message: `Invalid iOS bundle identifier "${bundleId}".`,
            });
          }
          if (!isSafeAppPath(appPath)) {
            return yield* new IosSimulatorDriverError({
              reason: "install_failed",
              message: `Invalid iOS simulator .app path "${appPath}".`,
            });
          }

          if (resetMode === "erase_boot") {
            yield* eraseSimulator();
          } else {
            const cleanExit = yield* Effect.result(resetAppState(bundleId));
            if (cleanExit._tag === "Failure") {
              if (options?.fallbackToEraseOnCleanFailure === true) {
                yield* eraseSimulator();
              } else {
                return yield* cleanExit.failure;
              }
            }
          }

          yield* Effect.tryPromise({
            try: () => runSimctl(["install", udid, appPath]),
            catch: (cause) =>
              new IosSimulatorDriverError({
                reason: "install_failed",
                message: `Failed to install ${appPath} on simulator ${udid}: ${String(cause)}`,
              }),
          });
        }),

        launch: Effect.fn("IosSimulatorDriver.simctl.launch")(function* ({
          bundleId,
          launchUrl,
          launchEnv,
          readyMarker,
          setupSteps,
          signIn,
          signedIn,
          allowDataChangingTaps = false,
        }) {
          if (!isSafeBundleId(bundleId)) {
            return yield* new IosSimulatorDriverError({
              reason: "launch_failed",
              message: `Invalid iOS bundle identifier "${bundleId}".`,
            });
          }
          launchedAtMs = nowMs();
          unsettled = undefined;
          urlUnopened = undefined;
          starting = undefined;
          setupBlocked = undefined;
          signInLogBox = [];
          const failed = (cause: unknown) =>
            new IosSimulatorDriverError({
              reason: "launch_failed",
              message: `Failed to launch ${bundleId} on simulator ${udid}: ${String(cause)}`,
            });
          const simEnv: Record<string, string> = {};
          if (launchEnv !== undefined) {
            for (const [k, v] of Object.entries(launchEnv)) {
              simEnv[`SIMCTL_CHILD_${k}`] = v;
            }
          }
          const launched = yield* Effect.tryPromise({
            try: () =>
              runSimctl(
                ["launch", udid, bundleId],
                Object.keys(simEnv).length > 0 ? { env: simEnv } : undefined,
              ),
            catch: failed,
          });
          const openUrl = (url: string) =>
            Effect.tryPromise({ try: () => runSimctl(["openurl", udid, url]), catch: failed });
          // Only WebDriverAgent says which app is in front; other bridges read whatever shows.
          if (wdaBaseUrl === undefined) {
            if (launchUrl !== null) yield* openUrl(launchUrl);
            if (setupSteps?.length)
              setupBlocked =
                "Setup steps need WebDriverAgent on iOS (the preset's wdaPort), so they did not run and nothing was checked.";
            else if (signIn !== undefined || signedIn !== undefined)
              setupBlocked =
                "Sign-in needs WebDriverAgent on iOS (the preset's wdaPort), so the app was not signed in and nothing was checked.";
            return;
          }
          // A URL sent while the app still launches can be lost or delivered seconds later, so it
          // goes to the app once its first screen has settled.
          const pid = launchedPid(launched, bundleId);
          const first = yield* settleLaunch(wdaBaseUrl, bundleId, pid, undefined, readyMarker);
          unsettled = first.unsettled;
          if (first.starting !== undefined)
            starting = { reason: first.starting, marker: readyMarker };
          const setUp = Effect.fn("IosSimulatorDriver.simctl.setUp")(function* () {
            if (!first.ours || urlUnopened !== undefined) return;
            if (setupSteps?.length) yield* runSteps(setupSteps);
            if (setupBlocked !== undefined || (signIn === undefined && signedIn === undefined))
              return;
            signInLogBox = yield* dismissLogBox(wdaBaseUrl);
            const device = signInDevice(wdaBaseUrl);
            setupBlocked =
              signIn !== undefined
                ? yield* runSignIn(device, signIn, allowDataChangingTaps)
                : signedIn !== undefined
                  ? yield* awaitSignedIn(device, signedIn)
                  : undefined;
            if (setupBlocked !== undefined) return;
            // Signed in, so the app has started whatever its launch screen's marker said.
            starting = undefined;
            const settled = yield* settleLaunch(wdaBaseUrl, bundleId, pid);
            unsettled = settled.unsettled;
          });
          const runSteps = Effect.fn("IosSimulatorDriver.simctl.runSteps")(function* (
            steps: ReadonlyArray<MobileSetupStep>,
          ) {
            const setup = yield* runSetupSteps(
              wdaBaseUrl,
              bundleId,
              pid,
              steps,
              allowDataChangingTaps,
            );
            if (setup.refused !== undefined) {
              setupBlocked = `${setup.refused} So nothing was checked.`;
              return;
            }
            // A prompt a step dismissed may have hidden the marker: wait for it again.
            if (setup.tapped && starting?.marker !== undefined) {
              const again = yield* settleLaunch(
                wdaBaseUrl,
                bundleId,
                pid,
                undefined,
                starting.marker,
              );
              unsettled = again.unsettled;
              starting =
                again.starting !== undefined
                  ? { reason: again.starting, marker: starting.marker }
                  : undefined;
            }
            if (setup.note !== undefined)
              unsettled = unsettled === undefined ? setup.note : `${unsettled} ${setup.note}`;
          });
          if (launchUrl === null) return yield* setUp();
          if (!first.ours || first.source === null) {
            urlUnopened = `The launch URL ${launchUrl} was not sent, because the app never came to the front: ${first.unsettled ?? ""} So the screen was not checked.`;
            return;
          }
          const appName = wdaRoot(first.source)?.["label"];
          yield* openUrl(launchUrl);
          const second = yield* settleLaunch(wdaBaseUrl, bundleId, pid, {
            url: launchUrl,
            before: first.source,
            appName: typeof appName === "string" && appName.trim() ? appName : null,
          });
          unsettled = second.unsettled;
          // The link opened its own screen: the launch screen's marker is not expected on it.
          if (second.landed && starting !== undefined) starting = { reason: starting.reason };
          // A late URL still changes the screen within the wait above, so it is never missed here.
          if (second.unchanged)
            unsettled = `The launch URL did not change the screen within ${seconds(launchSettleTimeoutMs)}; the screen was judged as shown.`;
          else if (!second.landed)
            urlUnopened = `The launch URL ${launchUrl} did not open within ${seconds(launchSettleTimeoutMs)}: ${
              !second.ours
                ? second.unsettled
                : second.alert !== null
                  ? `the app showed the alert "${second.alert}".`
                  : "the app's screen did not settle after it was sent."
            } So the screen was not checked.`;
          yield* setUp();
        }),

        inspect: Effect.fn("IosSimulatorDriver.simctl.inspect")(function* (inspectInput) {
          const detectedCrashes = scanCrashesSinceLaunch(inspectInput.bundleId);

          if (wdaPortRefusal !== null)
            return yield* new IosSimulatorDriverError({
              reason: "driver_unavailable",
              message: wdaPortRefusal,
            });
          if (resolvedAxBridge === null) {
            const crashSuffix =
              detectedCrashes !== null && detectedCrashes.length > 0
                ? ` Detected crash report(s): ${detectedCrashes.join("; ")}.`
                : "";
            return yield* new IosSimulatorDriverError({
              reason: "driver_unavailable",
              message: `No iOS accessibility bridge is installed or configured for simulator ${udid} (${inspectInput.bundleId}). Configure axBridge (agent-device, ax_cli, or WebDriverAgent) to inspect the live accessibility tree.${crashSuffix}`,
            });
          }

          if (resolvedAxBridge.kind === "wda") {
            const baseUrl = resolvedAxBridge.wdaUrl?.replace(/\/+$/, "");
            if (baseUrl === undefined || baseUrl.length === 0) {
              return yield* new IosSimulatorDriverError({
                reason: "driver_unavailable",
                message: `WebDriverAgent bridge selected for simulator ${udid} without a configured wdaUrl.`,
              });
            }
            const inspector = yield* Effect.promise(
              () =>
                (inspectorRead ??= fetchHttp(`${baseUrl}/status`, timeoutMs).then(
                  (res) => inspectorOf("WebDriverAgent", wdaVersionOf(res.body)),
                  () => inspectorOf("WebDriverAgent", null),
                )),
            );
            const readScreen = Effect.tryPromise({
              try: async () => {
                const activeApp = async () =>
                  wdaActiveApp(
                    await fetchHttp(`${baseUrl}/wda/activeAppInfo`, timeoutMs).catch(() => null),
                  );
                const listener = async () =>
                  wdaPortListened === undefined
                    ? null
                    : singleListenerPid(
                        (
                          await execCommand(LSOF_BIN, lsofListenerArgs(wdaPortListened), {
                            timeoutMs,
                          }).catch(() => null)
                        )?.stdout ?? "",
                      );
                const listenerBefore = await listener();
                const before = await activeApp();
                const sourceRes = await fetchHttp(`${baseUrl}/source?format=json`, timeoutMs);
                if (sourceRes.status < 200 || sourceRes.status >= 300) {
                  throw new Error(`WDA /source returned HTTP ${sourceRes.status}`);
                }
                const screenshotPng = await readScreenshot(baseUrl);
                const snapshot = parseWdaSourceTree(sourceRes.body, {
                  reactNativeDev,
                  screenshotPng,
                });
                const after = await activeApp();
                const listenerAfter = await listener();
                return {
                  ...snapshot,
                  screenshotPng,
                  foregroundBundleId: before.bundleId === after.bundleId ? after.bundleId : null,
                  before,
                  after,
                  listeners: [listenerBefore, listenerAfter],
                };
              },
              catch: (cause) =>
                new IosSimulatorDriverError({
                  reason: "driver_unavailable",
                  message: `WebDriverAgent inspection failed on ${baseUrl} for ${inspectInput.bundleId}: ${String(cause)}`,
                }),
            });
            let parsed = yield* readScreen;
            // A dev build's LogBox is closed and the screen under it read again.
            const closedNow =
              nextLogBoxDismissal(readLogBox(parsed.accessibilityTree)) === undefined
                ? []
                : yield* dismissLogBox(baseUrl);
            if (closedNow.length > 0) parsed = yield* readScreen;
            const logBoxDismissed = [...signInLogBox, ...closedNow];
            if (logBoxDismissed.length > 0) reactNativeDev = true;

            if (parsed.unreadable !== undefined)
              return yield* unreadableScreen(
                inspector,
                parsed.unreadable,
                `Check that WebDriverAgent on ${baseUrl} serves simulator ${udid}.`,
              );
            const afterScreen = yield* readAfterScreen(inspectInput.bundleId, detectedCrashes);
            // A launch that never started is not judged while its screen still shows that.
            const stillStarting =
              starting !== undefined &&
              (launchScreenOnly(parsed.accessibilityTree) !== undefined ||
                (starting.marker !== undefined &&
                  !showsMarker(
                    starting.marker,
                    parsed.visibleTexts.join(" "),
                    shownIds(parsed.accessibilityTree),
                  )))
                ? starting.reason
                : undefined;
            // Another app in front is reported as such; its process ties nothing to this launch.
            const unboundScreen =
              (wdaPortListened === undefined
                ? undefined
                : wdaListenerBinding(wdaPortListened, wdaListenerPid, parsed.listeners)) ??
              urlUnopened ??
              (parsed.foregroundBundleId !== null &&
              parsed.foregroundBundleId !== inspectInput.bundleId
                ? undefined
                : wdaBinding(udid, parsed.before, parsed.after, afterScreen.appPid));
            return {
              simulatorUdid: udid,
              bundleId: inspectInput.bundleId,
              launchUrl: inspectInput.launchUrl,
              activeScreen: parsed.activeScreen,
              visibleTexts: parsed.visibleTexts,
              accessibilityTree: parsed.accessibilityTree,
              crashReports: afterScreen.crashReports,
              consoleErrors: parsed.consoleErrors,
              layoutIssues: parsed.layoutIssues,
              screenshotPng: parsed.screenshotPng,
              ...(parsed.screenText ? { screenText: parsed.screenText } : {}),
              ...(parsed.unreadSurface ? { unreadSurface: parsed.unreadSurface } : {}),
              foregroundBundleId: parsed.foregroundBundleId,
              appProcessAlive: afterScreen.appProcessAlive,
              crashSettleMs,
              ...(unboundScreen === undefined ? {} : { unboundScreen }),
              ...(unsettled === undefined ? {} : { unsettled }),
              ...(stillStarting === undefined
                ? {}
                : { starting: launchCover(parsed.accessibilityTree) ?? stillStarting }),
              inspector,
              ...(logBoxDismissed.length > 0 ? { logBoxDismissed } : {}),
              ...(setupBlocked === undefined ? {} : { setupBlocked }),
            };
          }

          const bridgeBinary =
            resolvedAxBridge.binary ??
            (resolvedAxBridge.kind === "agent_device" ? "agent-device" : "");
          if (
            bridgeBinary.trim().length === 0 ||
            /\s/.test(bridgeBinary) ||
            bridgeBinary.includes("..")
          ) {
            return yield* new IosSimulatorDriverError({
              reason: "driver_unavailable",
              message: `Invalid AX bridge binary "${bridgeBinary}" for simulator ${udid}.`,
            });
          }

          const inspectorName =
            resolvedAxBridge.kind === "argent"
              ? "argent"
              : resolvedAxBridge.kind === "agent_device"
                ? "agent-device"
                : NodePath.basename(bridgeBinary);
          const inspector = yield* Effect.promise(
            () =>
              (inspectorRead ??= execCommand(bridgeBinary, ["--version"], {
                timeoutMs: Math.min(timeoutMs, 15_000),
              }).then(
                (res) =>
                  inspectorOf(
                    inspectorName,
                    res.exitCode === 0
                      ? (VERSION.exec(res.stdout)?.[0] ?? VERSION.exec(res.stderr)?.[0] ?? null)
                      : null,
                  ),
                () => inspectorOf(inspectorName, null),
              )),
          );

          // argent has no snapshot command; `run describe` is its screen read.
          const cliArgs: ReadonlyArray<string> =
            resolvedAxBridge.kind === "argent"
              ? [
                  ...(resolvedAxBridge.extraArgs ?? []),
                  "run",
                  "describe",
                  "--udid",
                  udid,
                  "--bundleId",
                  inspectInput.bundleId,
                  "--json",
                ]
              : resolvedAxBridge.kind === "agent_device"
                ? [
                    ...(resolvedAxBridge.extraArgs ?? []),
                    "snapshot",
                    "--udid",
                    udid,
                    "--bundle-id",
                    inspectInput.bundleId,
                    "--json",
                  ]
                : [
                    ...(resolvedAxBridge.extraArgs ?? []),
                    "--udid",
                    udid,
                    "--bundle-id",
                    inspectInput.bundleId,
                    "--json",
                  ];

          const cliResult = yield* Effect.tryPromise({
            try: () => execCommand(bridgeBinary, cliArgs, { timeoutMs }),
            catch: (cause) =>
              new IosSimulatorDriverError({
                reason: "driver_unavailable",
                message: `iOS AX bridge "${bridgeBinary}" is unavailable on this host: ${String(cause)}`,
              }),
          });

          if (cliResult.exitCode === 127) {
            return yield* new IosSimulatorDriverError({
              reason: "driver_unavailable",
              message: `iOS AX bridge "${bridgeBinary}" is not installed (exit 127): ${tail(cliResult.stderr)}`,
            });
          }
          if (cliResult.exitCode !== 0) {
            return yield* new IosSimulatorDriverError({
              reason: "inspect_failed",
              message: `iOS AX bridge "${bridgeBinary}" (${inspectorLabel(inspector)}) failed (exit ${cliResult.exitCode}): ${tail(cliResult.stderr || cliResult.stdout)}`,
            });
          }

          const parsed = yield* Effect.try({
            try: () => parseAxSnapshotJson(cliResult.stdout),
            catch: (cause) =>
              new IosSimulatorDriverError({
                reason: "inspect_failed",
                message: `Failed to parse iOS AX bridge JSON output from "${bridgeBinary}" (${inspectorLabel(inspector)}): ${String(cause)}`,
              }),
          });
          if (parsed.unreadable !== undefined)
            return yield* unreadableScreen(
              inspector,
              parsed.unreadable,
              "Set the preset's wdaPort to read the screen with WebDriverAgent, or use an inspector version this verifier was tested with.",
            );

          const screenshotPng =
            parsed.screenshotPng ??
            (yield* Effect.tryPromise({
              try: captureScreenshotPng,
              catch: (cause) =>
                new IosSimulatorDriverError({
                  reason: "inspect_failed",
                  message: `Failed to capture iOS screenshot on ${udid}: ${String(cause)}`,
                }),
            }));

          const afterScreen = yield* readAfterScreen(inspectInput.bundleId, detectedCrashes);

          return {
            simulatorUdid: udid,
            bundleId: inspectInput.bundleId,
            launchUrl: inspectInput.launchUrl,
            activeScreen: parsed.activeScreen,
            visibleTexts: parsed.visibleTexts,
            accessibilityTree: parsed.accessibilityTree,
            crashReports: afterScreen.crashReports,
            consoleErrors: parsed.consoleErrors,
            layoutIssues: parsed.layoutIssues,
            screenshotPng,
            ...(parsed.screenText ? { screenText: parsed.screenText } : {}),
            ...(parsed.unreadSurface ? { unreadSurface: parsed.unreadSurface } : {}),
            // This bridge does not report which app is in front, so the screen cannot be trusted
            // to be the app's.
            foregroundBundleId: null,
            appProcessAlive: afterScreen.appProcessAlive,
            crashSettleMs,
            inspector,
            ...(setupBlocked === undefined ? {} : { setupBlocked }),
          };
        }),

        close: () =>
          Effect.tryPromise({
            try: () => runSimctl(["terminate", udid, preset.bundleId], { okIf: NOT_RUNNING }),
            catch: () => undefined,
          }).pipe(Effect.ignore),
      };
      return session;
    }),
  };
};

export interface FakeIosSimulatorDriverOptions {
  readonly simulatorUdid?: string;
  readonly failBootWith?: string;
  readonly inspect?: (
    input: IosSimulatorInspectInput,
  ) => IosSimulatorObservation | Effect.Effect<IosSimulatorObservation, IosSimulatorDriverError>;
}

export interface FakeIosSimulatorDriverHandle {
  readonly service: IosSimulatorDriver["Service"];
  readonly layer: Layer.Layer<IosSimulatorDriver>;
  readonly stats: () => {
    readonly openedSessions: number;
    readonly closedSessions: number;
    readonly appStateResets: ReadonlyArray<string>;
    readonly simulatorErases: number;
    readonly resets: ReadonlyArray<{
      readonly appPath: string;
      readonly bundleId: string;
      readonly resetMode: "uninstall_reinstall" | "erase_boot";
    }>;
    readonly launches: ReadonlyArray<{
      readonly bundleId: string;
      readonly launchUrl: string | null;
    }>;
  };
}

/** Deterministic fake iOS Simulator driver for unit tests with reset/install/launch tracking. */
export const makeFakeIosSimulatorDriver = (
  options?: FakeIosSimulatorDriverOptions,
): FakeIosSimulatorDriverHandle => {
  let openedSessions = 0;
  let closedSessions = 0;
  let simulatorErases = 0;
  const appStateResets: Array<string> = [];
  const resets: Array<{
    readonly appPath: string;
    readonly bundleId: string;
    readonly resetMode: "uninstall_reinstall" | "erase_boot";
  }> = [];
  const launches: Array<{
    readonly bundleId: string;
    readonly launchUrl: string | null;
  }> = [];

  const service: IosSimulatorDriver["Service"] = {
    openSession: Effect.fn("IosSimulatorDriver.fake.openSession")(function* ({ preset }) {
      yield* validateIosLaunchUrl(preset.launchUrl, preset.appLinkSchemes);
      if (options?.failBootWith !== undefined) {
        return yield* new IosSimulatorDriverError({
          reason: "boot_failed",
          message: options.failBootWith,
        });
      }
      openedSessions += 1;
      const udid = options?.simulatorUdid ?? preset.simulatorUdid ?? "SIM-UDID-FAKE-0001";
      let closed = false;

      const session: IosSimulatorSession = {
        simulatorUdid: udid,
        resetAppState: (bundleId) =>
          Effect.sync(() => {
            appStateResets.push(bundleId);
          }),
        eraseSimulator: () =>
          Effect.sync(() => {
            simulatorErases += 1;
          }),
        resetAndInstall: (input) =>
          Effect.sync(() => {
            if (input.resetMode === "erase_boot") {
              simulatorErases += 1;
            } else {
              appStateResets.push(input.bundleId);
            }
            resets.push(input);
          }),
        launch: (input) =>
          Effect.sync(() => {
            launches.push(input);
          }),
        inspect: Effect.fn("IosSimulatorDriver.fake.inspect")(function* (inspectInput) {
          if (options?.inspect !== undefined) {
            const result = options.inspect(inspectInput);
            if (Effect.isEffect(result)) {
              return yield* result;
            }
            return result;
          }
          return {
            simulatorUdid: udid,
            bundleId: inspectInput.bundleId,
            launchUrl: inspectInput.launchUrl,
            activeScreen: "Home",
            visibleTexts: ["Open up App.tsx to start working on your app!"],
            accessibilityTree: [
              {
                role: "staticText",
                label: "Open up App.tsx to start working on your app!",
                enabled: true,
                visible: true,
              },
            ],
            crashReports: [],
            consoleErrors: [],
            layoutIssues: [],
            screenshotPng: MINIMAL_PNG_BYTES,
            assertionsExecuted: 1,
            foregroundBundleId: inspectInput.bundleId,
            appProcessAlive: true,
          };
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
    layer: Layer.succeed(IosSimulatorDriver, service),
    stats: () => ({
      openedSessions,
      closedSessions,
      appStateResets: [...appStateResets],
      simulatorErases,
      resets: [...resets],
      launches: [...launches],
    }),
  };
};
