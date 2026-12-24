// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs optional Windows session/Chromium diagnostics via PowerShell/process queries on win32 hosts.
import * as NodeChildProcess from "node:child_process";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkerCapability,
  WorkerDescriptor,
  WorkerId,
  WorkerIsolationMode,
} from "@t3tools/contracts/factoryFleet";
import type { VerifierRunOutput } from "@t3tools/contracts/factoryPlugins";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { workerMatchesRequirements } from "../registry/WorkerRegistryPort.ts";
import {
  WebVerifierPlugin,
  type VerifyWebRunInput,
  type WebVerifierError,
} from "../../plugins/verifiers/web/WebVerifierPlugin.ts";
import {
  WorkerAgent,
  type WorkerAgentCheckInOutput,
  type WorkerAgentError,
  type WorkerHealthReport,
  type WorkerHealthSignal,
} from "../worker/WorkerAgent.ts";

/** Strict capability profile advertised by interactive Windows Browser Workers (E-3). */
export const WINDOWS_BROWSER_WORKER_CAPABILITIES: ReadonlyArray<WorkerCapability> = [
  "os.windows",
  "browser.chromium",
  "node.build",
];

const FORBIDDEN_WINDOWS_CAPABILITIES = new Set<string>([
  "ios.simulator",
  "os.macos",
  "xcode.build",
  "os.linux",
]);

export type WindowsPowerState = "awake" | "sleep" | "hibernating";

export interface WindowsSessionDiagnostics {
  readonly sessionId: number;
  readonly sessionName: string;
  readonly isInteractiveDesktop: boolean;
  readonly desktopLocked: boolean;
  readonly powerState: WindowsPowerState;
  readonly captureAvailable: boolean;
  readonly chromiumExecutable: string | null;
  readonly chromiumVersion: string | null;
  readonly checkedAtMs: number;
  readonly warnings: ReadonlyArray<string>;
}

export class WindowsBrowserWorkerError extends Schema.TaggedError<WindowsBrowserWorkerError>()(
  "WindowsBrowserWorkerError",
  {
    reason: Schema.Literals([
      "invalid_capability_profile",
      "session_0_noninteractive",
      "desktop_locked",
      "host_asleep",
      "capture_unavailable",
      "chromium_missing",
      "probe_failed",
      "worker_error",
      "verifier_error",
    ]),
    message: Schema.String,
  },
) {}

/**
 * Pluggable Windows interactive desktop session probe (`E-3`).
 * Detects Session 0 (Windows Service), locked desktop, sleep/power state, capture availability,
 * and Chromium installation without assuming hardcoded machine paths.
 */
export class WindowsSessionProbe extends Context.Service<
  WindowsSessionProbe,
  {
    readonly inspectSession: () => Effect.Effect<
      WindowsSessionDiagnostics,
      WindowsBrowserWorkerError
    >;
  }
>()("t3/factory/fleet/worker-windows/WindowsBrowserWorker/WindowsSessionProbe") {}

const execCommand = (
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
        resolve(stdout.trim());
      },
    );
  });

const LiveProbeOutputSchema = Schema.Struct({
  sessionId: Schema.Number,
  sessionName: Schema.String,
  isInteractiveDesktop: Schema.Boolean,
  desktopLocked: Schema.Boolean,
  powerState: Schema.Literals(["awake", "sleep", "hibernating"]),
  captureAvailable: Schema.Boolean,
  chromiumExecutable: Schema.NullOr(Schema.String),
  chromiumVersion: Schema.NullOr(Schema.String),
});
const decodeLiveProbeOutput = Schema.decodeUnknownSync(
  Schema.fromJsonString(LiveProbeOutputSchema),
);

/** Live Windows PowerShell session/display/Chromium probe (runs on real win32 hosts). */
export const makeLiveWindowsSessionProbe = (): WindowsSessionProbe["Service"] => ({
  inspectSession: Effect.fn("WindowsSessionProbe.live.inspectSession")(function* () {
    const checkedAtMs = yield* Clock.currentTimeMillis;
    const platform = yield* HostProcess.Platform;
    if (platform !== "win32") {
      return yield* new WindowsBrowserWorkerError({
        reason: "probe_failed",
        message: `Live WindowsSessionProbe requires a win32 host (current platform: ${platform}).`,
      });
    }
    const env = yield* HostProcess.Environment;
    const script = [
      "$proc = Get-Process -Id $PID;",
      "$sid = $proc.SessionId;",
      "$interactive = [Environment]::UserInteractive -and ($sid -gt 0);",
      "$locked = [bool](Get-Process -Name LogonUI -ErrorAction SilentlyContinue);",
      "$chrome = (Get-Command chrome,msedge,chromium -ErrorAction SilentlyContinue | Select-Object -First 1).Source;",
      "@{ sessionId = $sid; sessionName = ($env:SESSIONNAME ?? 'Unknown'); isInteractiveDesktop = $interactive; desktopLocked = $locked; powerState = 'awake'; captureAvailable = ($interactive -and (-not $locked)); chromiumExecutable = $chrome; chromiumVersion = $null } | ConvertTo-Json -Compress",
    ].join(" ");
    const raw = yield* Effect.tryPromise({
      try: () =>
        execCommand(
          (env.SystemRoot || "C:\\Windows") + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
          ["-NoProfile", "-Command", script],
          10_000,
        ),
      catch: (cause) =>
        new WindowsBrowserWorkerError({
          reason: "probe_failed",
          message: `Failed to inspect Windows desktop session: ${String(cause)}`,
        }),
    });
    const parsed = yield* Effect.try({
      try: () => decodeLiveProbeOutput(raw),
      catch: (cause) =>
        new WindowsBrowserWorkerError({
          reason: "probe_failed",
          message: `Invalid Windows session probe JSON output: ${String(cause)}`,
        }),
    });
    const warnings: Array<string> = [];
    if (!parsed.isInteractiveDesktop) {
      warnings.push("Process is running in non-interactive Session 0 (Windows Service).");
    }
    if (parsed.desktopLocked) {
      warnings.push("Windows interactive desktop is locked (LogonUI active).");
    }
    if (parsed.chromiumExecutable === null) {
      warnings.push("No Chromium/Chrome/Edge executable detected in PATH.");
    }
    return {
      ...parsed,
      checkedAtMs,
      warnings,
    };
  }),
});

export const layerLiveWindowsSessionProbe: Layer.Layer<WindowsSessionProbe> = Layer.succeed(
  WindowsSessionProbe,
  makeLiveWindowsSessionProbe(),
);

/** Deterministic fake Windows session probe for autonomous unit and qualification tests. */
export const makeFakeWindowsSessionProbe = (
  inspect: () =>
    | WindowsSessionDiagnostics
    | Effect.Effect<WindowsSessionDiagnostics, WindowsBrowserWorkerError>,
): Layer.Layer<WindowsSessionProbe> =>
  Layer.succeed(WindowsSessionProbe, {
    inspectSession: Effect.fn("WindowsSessionProbe.fake.inspectSession")(function* () {
      const res = inspect();
      if (Effect.isEffect(res)) {
        return yield* res;
      }
      return res;
    }),
  });

/**
 * Validates that requested Windows worker capabilities stay strictly within the E-3 web profile:
 * `["os.windows", "browser.chromium", "node.build"]` (never `ios.simulator`, `os.macos`, `xcode.build`, or `os.linux`).
 */
export const validateWindowsWorkerCapabilities = (
  requested?: ReadonlyArray<WorkerCapability>,
): Effect.Effect<ReadonlyArray<WorkerCapability>, WindowsBrowserWorkerError> => {
  const caps = requested ?? WINDOWS_BROWSER_WORKER_CAPABILITIES;
  const forbidden = caps.filter((cap) => FORBIDDEN_WINDOWS_CAPABILITIES.has(cap));
  if (forbidden.length > 0) {
    return Effect.fail(
      new WindowsBrowserWorkerError({
        reason: "invalid_capability_profile",
        message: `Windows browser workers (E-3) must never advertise [${forbidden.join(", ")}]; allowed profile is [${WINDOWS_BROWSER_WORKER_CAPABILITIES.join(", ")}].`,
      }),
    );
  }
  const extra = caps.filter((cap) => !WINDOWS_BROWSER_WORKER_CAPABILITIES.includes(cap));
  if (extra.length > 0) {
    return Effect.fail(
      new WindowsBrowserWorkerError({
        reason: "invalid_capability_profile",
        message: `Windows browser workers (E-3) advertise strictly [${WINDOWS_BROWSER_WORKER_CAPABILITIES.join(", ")}]; unexpected capabilities: [${extra.join(", ")}].`,
      }),
    );
  }
  return Effect.succeed([...WINDOWS_BROWSER_WORKER_CAPABILITIES]);
};

const missingChromium = (diagnostics: WindowsSessionDiagnostics) =>
  !diagnostics.chromiumExecutable?.trim();
const missingChromiumMessage =
  "No Chromium/Chrome executable found on Windows browser worker host.";

/** Maps Windows desktop session diagnostics to a fleet `WorkerHealthSignal`. */
export const deriveHealthSignalFromWindowsDiagnostics = (
  diagnostics: WindowsSessionDiagnostics,
): { readonly signal: WorkerHealthSignal; readonly detail: string | null } => {
  if (diagnostics.powerState !== "awake") {
    return {
      signal: "sleep",
      detail: `Windows worker power state is "${diagnostics.powerState}"; pausing browser leases.`,
    };
  }
  if (!diagnostics.isInteractiveDesktop || diagnostics.sessionId === 0) {
    return {
      signal: "lost_capture_permission",
      detail: `Windows session ${diagnostics.sessionId} (${diagnostics.sessionName}) is non-interactive (Session 0); headed Chromium requires an interactive user desktop session.`,
    };
  }
  if (diagnostics.desktopLocked) {
    return {
      signal: "screen_lock",
      detail: `Windows desktop session ${diagnostics.sessionId} (${diagnostics.sessionName}) is locked; headed Chromium capture is unavailable.`,
    };
  }
  if (!diagnostics.captureAvailable) {
    return {
      signal: "lost_capture_permission",
      detail: `Windows desktop capture is unavailable in session ${diagnostics.sessionId} (${diagnostics.sessionName}).`,
    };
  }
  if (missingChromium(diagnostics)) {
    return { signal: "chromium_missing", detail: missingChromiumMessage };
  }
  return { signal: "healthy", detail: null };
};

export interface EnrollWindowsBrowserWorkerInput {
  readonly workerId?: WorkerId;
  readonly hostName: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly allowedProjectIds?: ReadonlyArray<ProjectId> | null;
  readonly capabilities?: ReadonlyArray<WorkerCapability>;
  readonly interactiveSlotsTotal: number;
  readonly headlessSlotsTotal: number;
  readonly isolationMode?: WorkerIsolationMode;
}

export interface EnrollWindowsBrowserWorkerOutput {
  readonly worker: WorkerDescriptor;
  readonly advertisedCapabilities: ReadonlyArray<WorkerCapability>;
  readonly diagnostics: WindowsSessionDiagnostics;
}

export interface RunWindowsWebPackInput {
  readonly verification: VerifyWebRunInput;
  /** Enforce headed Chromium (`headless: false`) in interactive Windows session (default: `true`). */
  readonly requireHeaded?: boolean;
}

export interface RunWindowsWebPackOutput {
  readonly output: VerifierRunOutput;
  readonly diagnostics: WindowsSessionDiagnostics;
  readonly effectiveHeadless: boolean;
}

export interface WindowsBrowserWorkerService {
  readonly enroll: (
    input: EnrollWindowsBrowserWorkerInput,
  ) => Effect.Effect<EnrollWindowsBrowserWorkerOutput, WindowsBrowserWorkerError>;
  readonly diagnoseAndCheckIn: () => Effect.Effect<
    {
      readonly diagnostics: WindowsSessionDiagnostics;
      readonly healthReport: WorkerHealthReport;
      readonly checkIn: WorkerAgentCheckInOutput;
    },
    WindowsBrowserWorkerError
  >;
  readonly runWebVerificationPack: (
    input: RunWindowsWebPackInput,
  ) => Effect.Effect<RunWindowsWebPackOutput, WindowsBrowserWorkerError>;
}

/**
 * Milestone E (`E-3`) Interactive User-Session Windows Browser Worker wrapper.
 * Enforces strict `["os.windows", "browser.chromium", "node.build"]` capabilities, rejects
 * Session 0, maps lock/sleep/capture health signals, and runs the B2 React Web pack headed.
 */
export class WindowsBrowserWorker extends Context.Service<
  WindowsBrowserWorker,
  WindowsBrowserWorkerService
>()("t3/factory/fleet/worker-windows/WindowsBrowserWorker") {}

const mapWorkerError = (err: WorkerAgentError): WindowsBrowserWorkerError =>
  new WindowsBrowserWorkerError({
    reason:
      err.reason === "invalid_capability_profile" ? "invalid_capability_profile" : "worker_error",
    message: err.message,
  });

const mapVerifierError = (err: WebVerifierError): WindowsBrowserWorkerError =>
  new WindowsBrowserWorkerError({
    reason: "verifier_error",
    message: err.message,
  });

const assertInteractiveSessionReady = (
  diagnostics: WindowsSessionDiagnostics,
): Effect.Effect<void, WindowsBrowserWorkerError> => {
  if (!diagnostics.isInteractiveDesktop || diagnostics.sessionId === 0) {
    return Effect.fail(
      new WindowsBrowserWorkerError({
        reason: "session_0_noninteractive",
        message: `Windows browser worker requires an interactive desktop user session (observed session ${diagnostics.sessionId} / ${diagnostics.sessionName}). Do not run as a Session 0 Windows Service.`,
      }),
    );
  }
  if (diagnostics.powerState !== "awake") {
    return Effect.fail(
      new WindowsBrowserWorkerError({
        reason: "host_asleep",
        message: `Windows browser worker host is in "${diagnostics.powerState}" power state.`,
      }),
    );
  }
  if (diagnostics.desktopLocked) {
    return Effect.fail(
      new WindowsBrowserWorkerError({
        reason: "desktop_locked",
        message: `Windows desktop session ${diagnostics.sessionId} (${diagnostics.sessionName}) is locked; unlock session before running headed browser verification.`,
      }),
    );
  }
  if (!diagnostics.captureAvailable) {
    return Effect.fail(
      new WindowsBrowserWorkerError({
        reason: "capture_unavailable",
        message: `Windows desktop capture is unavailable in session ${diagnostics.sessionId}.`,
      }),
    );
  }
  if (missingChromium(diagnostics)) {
    return Effect.fail(
      new WindowsBrowserWorkerError({
        reason: "chromium_missing",
        message: missingChromiumMessage,
      }),
    );
  }
  return Effect.void;
};

export const makeWindowsBrowserWorker = Effect.fn("WindowsBrowserWorker.make")(function* () {
  const workerAgent = yield* WorkerAgent;
  const sessionProbe = yield* WindowsSessionProbe;
  const webVerifier = yield* WebVerifierPlugin;

  let probeSequence = 0;
  let appliedProbe = 0;
  const superseded = () =>
    new WindowsBrowserWorkerError({
      reason: "probe_failed",
      message: "A newer desktop inspection superseded this result.",
    });
  const diagnoseAndCheckIn = Effect.fn("WindowsBrowserWorker.diagnoseAndCheckIn")(function* () {
    const sequence = ++probeSequence;
    const result = yield* Effect.result(sessionProbe.inspectSession());
    if (sequence < appliedProbe) return yield* superseded();
    appliedProbe = sequence;
    if (result._tag === "Failure") {
      yield* workerAgent.reportHealthSignal("session_probe_failed");
      yield* workerAgent.checkIn().pipe(Effect.mapError(mapWorkerError));
      return yield* result.failure;
    }
    const diagnostics = result.success;
    const mapped = deriveHealthSignalFromWindowsDiagnostics(diagnostics);
    const healthReport = yield* workerAgent.reportHealthSignal(
      mapped.signal,
      mapped.detail ?? undefined,
    );
    const checkIn = yield* workerAgent.checkIn().pipe(Effect.mapError(mapWorkerError));
    if (sequence < appliedProbe) return yield* superseded();
    return {
      diagnostics,
      healthReport,
      checkIn,
    };
  });

  return WindowsBrowserWorker.of({
    enroll: Effect.fn("WindowsBrowserWorker.enroll")(function* (
      input: EnrollWindowsBrowserWorkerInput,
    ) {
      const capabilities = yield* validateWindowsWorkerCapabilities(input.capabilities);
      const diagnostics = yield* sessionProbe.inspectSession();
      yield* assertInteractiveSessionReady(diagnostics);

      const enrolled = yield* workerAgent
        .enroll({
          ...(input.workerId !== undefined ? { workerId: input.workerId } : {}),
          hostName: input.hostName,
          os: "windows",
          labels: {
            "windows.session": diagnostics.sessionName,
            "windows.browser_mode": "interactive_user_session",
            ...input.labels,
          },
          ...(input.allowedProjectIds !== undefined
            ? { allowedProjectIds: input.allowedProjectIds }
            : {}),
          capabilities,
          interactiveSlotsTotal: input.interactiveSlotsTotal,
          headlessSlotsTotal: input.headlessSlotsTotal,
          ...(input.isolationMode !== undefined ? { isolationMode: input.isolationMode } : {}),
        })
        .pipe(Effect.mapError(mapWorkerError));

      // Inspections started under the previous identity cannot check in for its replacement.
      appliedProbe = ++probeSequence;
      yield* workerAgent.reportHealthSignal("healthy");
      return {
        worker: enrolled.worker,
        advertisedCapabilities: enrolled.advertisedCapabilities,
        diagnostics,
      } satisfies EnrollWindowsBrowserWorkerOutput;
    }),

    diagnoseAndCheckIn,

    runWebVerificationPack: Effect.fn("WindowsBrowserWorker.runWebVerificationPack")(function* (
      input: RunWindowsWebPackInput,
    ) {
      const { diagnostics, checkIn } = yield* diagnoseAndCheckIn();
      if (checkIn.revoked || checkIn.checkIn?.worker.status !== "active") {
        return yield* new WindowsBrowserWorkerError({
          reason: "worker_error",
          message: `Windows browser worker is ${checkIn.checkIn?.worker.status ?? "revoked"}.`,
        });
      }
      yield* assertInteractiveSessionReady(diagnostics);

      const requireHeaded = input.requireHeaded ?? true;
      const preset = input.verification.preset;
      if (preset.platform !== "web") {
        return yield* new WindowsBrowserWorkerError({
          reason: "verifier_error",
          message: `WindowsBrowserWorker only executes React Web verification packs (received platform "${preset.platform}").`,
        });
      }
      const effectiveHeadless = requireHeaded ? false : (preset.headless ?? false);
      if (
        !workerMatchesRequirements(
          checkIn.checkIn.worker,
          input.verification.projectId,
          effectiveHeadless ? "headless" : "interactive",
          ["browser.chromium"],
        )
      ) {
        return yield* new WindowsBrowserWorkerError({
          reason: "worker_error",
          message: "Windows worker is unavailable for this project's browser verification.",
        });
      }
      const output = yield* webVerifier
        .verify({
          ...input.verification,
          preset: {
            ...preset,
            browserDriver: preset.browserDriver ?? "chromium",
            headless: effectiveHeadless,
          },
        })
        .pipe(Effect.mapError(mapVerifierError));

      return {
        output,
        diagnostics,
        effectiveHeadless,
      } satisfies RunWindowsWebPackOutput;
    }),
  });
});

/** Creates a `WindowsBrowserWorker` Effect Layer. */
export const makeLayer = (): Layer.Layer<
  WindowsBrowserWorker,
  never,
  WorkerAgent | WindowsSessionProbe | WebVerifierPlugin
> => Layer.effect(WindowsBrowserWorker, makeWindowsBrowserWorker());

/** Live `WindowsBrowserWorker` Effect Layer for Milestone E Wave 2 wiring. */
export const layer: Layer.Layer<
  WindowsBrowserWorker,
  never,
  WorkerAgent | WindowsSessionProbe | WebVerifierPlugin
> = makeLayer();
