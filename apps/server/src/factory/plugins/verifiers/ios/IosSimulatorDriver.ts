// @effect-diagnostics nodeBuiltinImport:off -- Runs configurable xcrun simctl / AX bridge commands and scans local DiagnosticReports for iOS Simulator verification.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  CriterionSpec,
  IosVerifierPresetConfig,
  VerifierLoginConfig,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { isAllowedToolPath } from "../presets/PresetLoader.ts";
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

export interface IosAccessibilityNode {
  readonly role: string;
  readonly label: string;
  readonly value?: string;
  readonly enabled: boolean;
  readonly visible: boolean;
  readonly testId?: string;
}

export interface IosSimulatorObservation {
  readonly simulatorUdid: string;
  readonly bundleId: string;
  readonly launchUrl: string | null;
  readonly activeScreen: string;
  readonly visibleTexts: ReadonlyArray<string>;
  readonly accessibilityTree: ReadonlyArray<IosAccessibilityNode>;
  readonly crashReports: ReadonlyArray<string>;
  readonly consoleErrors: ReadonlyArray<string>;
  readonly layoutIssues: ReadonlyArray<string>;
  readonly screenshotPng: Uint8Array;
  readonly assertionsExecuted?: number;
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
  }) => Effect.Effect<void, IosSimulatorDriverError>;
  readonly inspect: (
    input: IosSimulatorInspectInput,
  ) => Effect.Effect<IosSimulatorObservation, IosSimulatorDriverError>;
  readonly close: () => Effect.Effect<void>;
}

export interface OpenIosSimulatorSessionInput {
  readonly preset: IosVerifierPresetConfig;
  readonly timeoutMs: number;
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
}

export type IosCommandExecutor = (
  binary: string,
  args: ReadonlyArray<string>,
  options: IosCommandExecOptions,
) => Promise<IosCommandExecResult>;

export type IosHttpJsonFetcher = (
  url: string,
  timeoutMs: number,
) => Promise<{ readonly status: number; readonly body: string }>;

const defaultExecCommand: IosCommandExecutor = (binary, args, options) =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      binary,
      [...args],
      {
        timeout: options.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        ...(options.env !== undefined ? { env: { ...process.env, ...options.env } } : {}),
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

const defaultFetchHttpText: IosHttpJsonFetcher = (rawUrl, timeoutMs) =>
  new Promise((resolve, reject) => {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      reject(new Error(`Unsupported WDA protocol "${parsed.protocol}".`));
      return;
    }
    const client = parsed.protocol === "https:" ? NodeHttps : NodeHttp;
    const req = client.request(parsed, { method: "GET", timeout: timeoutMs }, (res) => {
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
    });
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP request to ${rawUrl} timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.end();
  });

export interface ScanIosCrashReportsInput {
  /** Defaults to `path.join(os.homedir(), "Library", "Logs", "DiagnosticReports")`. */
  readonly diagnosticReportsDir?: string;
  readonly bundleId: string;
  readonly processName?: string;
  readonly sinceMs?: number;
}

const extractCrashSummary = (fileName: string, content: string): string => {
  // Handle Apple JSON `.ips` (line 1 header JSON + line 2 payload JSON) or legacy `.crash` text.
  const lines = content.split(/\r?\n/);
  for (const line of lines.slice(0, 6)) {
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
 */
export const scanIosCrashReports = (input: ScanIosCrashReportsInput): ReadonlyArray<string> => {
  const dir =
    input.diagnosticReportsDir ??
    NodePath.join(NodeOS.homedir(), "Library", "Logs", "DiagnosticReports");
  if (!NodeFS.existsSync(dir)) {
    return [];
  }
  let entries: ReadonlyArray<NodeFS.Dirent>;
  try {
    entries = NodeFS.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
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
  readonly consoleErrors: ReadonlyArray<string>;
  readonly layoutIssues: ReadonlyArray<string>;
  readonly screenshotPng: Uint8Array | null;
}

const toAccessibilityNode = (raw: unknown): IosAccessibilityNode | null => {
  if (raw === null || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const role =
    typeof obj["role"] === "string"
      ? obj["role"]
      : typeof obj["type"] === "string"
        ? obj["type"]
        : "unknown";
  const label =
    typeof obj["label"] === "string"
      ? obj["label"]
      : typeof obj["name"] === "string"
        ? obj["name"]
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
    typeof obj["testId"] === "string" && obj["testId"].length > 0
      ? obj["testId"]
      : typeof obj["identifier"] === "string" && obj["identifier"].length > 0
        ? obj["identifier"]
        : undefined;
  const enabled = typeof obj["enabled"] === "boolean" ? obj["enabled"] : true;
  const visible = typeof obj["visible"] === "boolean" ? obj["visible"] : true;
  return {
    role,
    label,
    ...(value !== undefined ? { value } : {}),
    enabled,
    visible,
    ...(testId !== undefined ? { testId } : {}),
  };
};

const flattenAccessibilityNodes = (raw: unknown, out: Array<IosAccessibilityNode>): void => {
  if (Array.isArray(raw)) {
    for (const item of raw) flattenAccessibilityNodes(item, out);
    return;
  }
  if (raw === null || typeof raw !== "object") return;
  const obj = raw as Record<string, unknown>;
  const node = toAccessibilityNode(obj);
  if (
    node !== null &&
    (node.label.length > 0 || node.value !== undefined || node.role !== "unknown")
  ) {
    out.push(node);
  }
  const children = obj["children"];
  if (Array.isArray(children)) {
    for (const child of children) flattenAccessibilityNodes(child, out);
  }
};

/**
 * Parses JSON accessibility output from `agent-device` or an AX CLI into structured nodes,
 * visible texts, active screen, errors, and optional PNG screenshot bytes.
 */
export const parseAxSnapshotJson = (rawJson: string): ParsedAxSnapshot => {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  const nodes: Array<IosAccessibilityNode> = [];
  if (Array.isArray(parsed["nodes"])) {
    flattenAccessibilityNodes(parsed["nodes"], nodes);
  } else if (Array.isArray(parsed["accessibilityTree"])) {
    flattenAccessibilityNodes(parsed["accessibilityTree"], nodes);
  } else if (parsed["tree"] !== undefined) {
    flattenAccessibilityNodes(parsed["tree"], nodes);
  } else if (parsed["value"] !== undefined && typeof parsed["value"] === "object") {
    flattenAccessibilityNodes(parsed["value"], nodes);
  }

  const explicitTexts = Array.isArray(parsed["visibleTexts"])
    ? parsed["visibleTexts"].filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  const derivedTexts = nodes
    .flatMap((node) =>
      node.visible ? [node.label, ...(node.value !== undefined ? [node.value] : [])] : [],
    )
    .filter((text) => text.trim().length > 0);
  const visibleTexts = Array.from(new Set([...explicitTexts, ...derivedTexts]));

  const activeScreen =
    typeof parsed["activeScreen"] === "string" && parsed["activeScreen"].trim().length > 0
      ? parsed["activeScreen"].trim()
      : typeof parsed["screen"] === "string" && parsed["screen"].trim().length > 0
        ? parsed["screen"].trim()
        : "Unknown";

  const consoleErrors = Array.isArray(parsed["consoleErrors"])
    ? parsed["consoleErrors"].filter((item): item is string => typeof item === "string")
    : [];
  const layoutIssues = Array.isArray(parsed["layoutIssues"])
    ? parsed["layoutIssues"].filter((item): item is string => typeof item === "string")
    : [];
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
  };
};

/** Parses WebDriverAgent `/source?format=json` output into a flat accessibility tree + visible texts. */
export const parseWdaSourceTree = (rawJson: string): ParsedAxSnapshot => {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  const root = parsed["value"] ?? parsed;
  const nodes: Array<IosAccessibilityNode> = [];
  flattenAccessibilityNodes(root, nodes);
  const visibleTexts = Array.from(
    new Set(
      nodes
        .flatMap((node) =>
          node.visible ? [node.label, ...(node.value !== undefined ? [node.value] : [])] : [],
        )
        .filter((text) => text.trim().length > 0),
    ),
  );
  const navNode = nodes.find(
    (node) =>
      node.role.toLowerCase().includes("navigationbar") ||
      node.role.toLowerCase().includes("window"),
  );
  return {
    activeScreen: navNode?.label || "Application",
    visibleTexts,
    accessibilityTree: nodes,
    consoleErrors: [],
    layoutIssues: [],
    screenshotPng: null,
  };
};

export interface IosAxBridgeConfig {
  /** Accessibility bridge kind: "agent_device", "ax_cli", or "wda" (WebDriverAgent HTTP). */
  readonly kind: "agent_device" | "ax_cli" | "wda";
  /** Executable name or absolute path for CLI-based AX bridges ("agent_device" or "ax_cli"). */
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
  readonly scanCrashReports?: (input: ScanIosCrashReportsInput) => ReadonlyArray<string>;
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
export const makeSimctlIosSimulatorDriver = (
  options?: SimctlIosSimulatorDriverOptions,
): IosSimulatorDriver["Service"] => {
  const execCommand = options?.execCommand ?? defaultExecCommand;
  const fetchHttp = options?.fetchHttp ?? defaultFetchHttpText;
  const crashScanner = options?.scanCrashReports ?? scanIosCrashReports;
  // @effect-diagnostics-next-line globalDate:off -- Synchronous timestamp provider injected for diagnostic crash-report cutoff.
  const nowMs = options?.nowMs ?? (() => Date.now());

  return {
    openSession: Effect.fn("IosSimulatorDriver.simctl.openSession")(function* ({
      preset,
      timeoutMs,
    }) {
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
            'iOS Simulator driver requires an explicit preset.simulatorUdid (implicit "booted" target is refused by default).',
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

      yield* Effect.tryPromise({
        try: () => runSimctl(["bootstatus", udid, "-b"]),
        catch: (cause) =>
          new IosSimulatorDriverError({
            reason: "boot_failed",
            message: `Failed to boot iOS Simulator (${udid}): ${String(cause)}`,
          }),
      });

      const resolvedAxBridge: IosAxBridgeConfig | null = (() => {
        if (options?.axBridge !== undefined) {
          return options.axBridge;
        }
        const argentPath = preset.toolPaths?.["argent"];
        if (argentPath !== undefined && isAllowedToolPath("argent", argentPath)) {
          return { kind: "agent_device", binary: argentPath };
        }
        return null;
      })();

      let launchedAtMs = nowMs();

      const eraseSimulator: IosSimulatorSession["eraseSimulator"] = Effect.fn(
        "IosSimulatorDriver.simctl.eraseSimulator",
      )(function* () {
        yield* Effect.tryPromise({
          try: async () => {
            await runSimctl(["shutdown", udid], { okIf: ALREADY_SHUT_DOWN });
            await runSimctl(["erase", udid]);
            await runSimctl(["bootstatus", udid, "-b"]);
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
          if (NodeFS.existsSync(tmpFile)) {
            return new Uint8Array(NodeFS.readFileSync(tmpFile));
          }
          return MINIMAL_PNG_BYTES;
        } finally {
          try {
            NodeFS.rmSync(tmpFile, { force: true });
          } catch {
            // Best-effort cleanup of temp screenshot file.
          }
        }
      };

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
        }) {
          if (!isSafeBundleId(bundleId)) {
            return yield* new IosSimulatorDriverError({
              reason: "launch_failed",
              message: `Invalid iOS bundle identifier "${bundleId}".`,
            });
          }
          launchedAtMs = nowMs();
          yield* Effect.tryPromise({
            try: async () => {
              const simEnv: Record<string, string> = {};
              if (launchEnv !== undefined) {
                for (const [k, v] of Object.entries(launchEnv)) {
                  simEnv[`SIMCTL_CHILD_${k}`] = v;
                }
              }
              await runSimctl(
                ["launch", udid, bundleId],
                Object.keys(simEnv).length > 0 ? { env: simEnv } : undefined,
              );
              if (launchUrl !== null) {
                await runSimctl(["openurl", udid, launchUrl]);
              }
            },
            catch: (cause) =>
              new IosSimulatorDriverError({
                reason: "launch_failed",
                message: `Failed to launch ${bundleId} on simulator ${udid}: ${String(cause)}`,
              }),
          });
        }),

        inspect: Effect.fn("IosSimulatorDriver.simctl.inspect")(function* (inspectInput) {
          const detectedCrashes = crashScanner({
            ...(options?.diagnosticReportsDir !== undefined
              ? { diagnosticReportsDir: options.diagnosticReportsDir }
              : {}),
            bundleId: inspectInput.bundleId,
            sinceMs: launchedAtMs,
          });

          if (resolvedAxBridge === null) {
            const crashSuffix =
              detectedCrashes.length > 0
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
            const parsed = yield* Effect.tryPromise({
              try: async () => {
                const sourceRes = await fetchHttp(`${baseUrl}/source?format=json`, timeoutMs);
                if (sourceRes.status < 200 || sourceRes.status >= 300) {
                  throw new Error(`WDA /source returned HTTP ${sourceRes.status}`);
                }
                const snapshot = parseWdaSourceTree(sourceRes.body);
                let screenshotPng = snapshot.screenshotPng;
                if (screenshotPng === null) {
                  try {
                    const shotRes = await fetchHttp(`${baseUrl}/screenshot`, timeoutMs);
                    if (shotRes.status >= 200 && shotRes.status < 300) {
                      const shotJson = decodeShotJsonBody(shotRes.body) as Record<string, unknown>;
                      if (typeof shotJson["value"] === "string" && shotJson["value"].length > 0) {
                        screenshotPng = new Uint8Array(Buffer.from(shotJson["value"], "base64"));
                      }
                    }
                  } catch {
                    // Fall back to simctl io screenshot below.
                  }
                }
                if (screenshotPng === null) {
                  screenshotPng = await captureScreenshotPng().catch(() => MINIMAL_PNG_BYTES);
                }
                return { ...snapshot, screenshotPng };
              },
              catch: (cause) =>
                new IosSimulatorDriverError({
                  reason: "driver_unavailable",
                  message: `WebDriverAgent inspection failed on ${baseUrl} for ${inspectInput.bundleId}: ${String(cause)}`,
                }),
            });

            return {
              simulatorUdid: udid,
              bundleId: inspectInput.bundleId,
              launchUrl: inspectInput.launchUrl,
              activeScreen: parsed.activeScreen,
              visibleTexts: parsed.visibleTexts,
              accessibilityTree: parsed.accessibilityTree,
              crashReports: detectedCrashes,
              consoleErrors: parsed.consoleErrors,
              layoutIssues: parsed.layoutIssues,
              screenshotPng: parsed.screenshotPng,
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

          const cliArgs: ReadonlyArray<string> =
            resolvedAxBridge.kind === "agent_device"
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
              message: `iOS AX bridge "${bridgeBinary}" failed (exit ${cliResult.exitCode}): ${tail(cliResult.stderr || cliResult.stdout)}`,
            });
          }

          const parsed = yield* Effect.try({
            try: () => parseAxSnapshotJson(cliResult.stdout),
            catch: (cause) =>
              new IosSimulatorDriverError({
                reason: "inspect_failed",
                message: `Failed to parse iOS AX bridge JSON output from "${bridgeBinary}": ${String(cause)}`,
              }),
          });

          const screenshotPng =
            parsed.screenshotPng ??
            (yield* Effect.tryPromise({
              try: () => captureScreenshotPng(),
              catch: () => MINIMAL_PNG_BYTES,
            }).pipe(Effect.orElseSucceed(() => MINIMAL_PNG_BYTES)));

          const postInspectCrashes = crashScanner({
            ...(options?.diagnosticReportsDir !== undefined
              ? { diagnosticReportsDir: options.diagnosticReportsDir }
              : {}),
            bundleId: inspectInput.bundleId,
            sinceMs: launchedAtMs,
          });
          const mergedCrashes = Array.from(new Set([...detectedCrashes, ...postInspectCrashes]));

          return {
            simulatorUdid: udid,
            bundleId: inspectInput.bundleId,
            launchUrl: inspectInput.launchUrl,
            activeScreen: parsed.activeScreen,
            visibleTexts: parsed.visibleTexts,
            accessibilityTree: parsed.accessibilityTree,
            crashReports: mergedCrashes,
            consoleErrors: parsed.consoleErrors,
            layoutIssues: parsed.layoutIssues,
            screenshotPng,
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
            launches.push({ bundleId: input.bundleId, launchUrl: input.launchUrl });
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
