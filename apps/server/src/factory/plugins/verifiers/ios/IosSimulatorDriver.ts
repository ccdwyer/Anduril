// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs configurable xcrun simctl commands for local iOS Simulator verification.
import * as NodeChildProcess from "node:child_process";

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
 * B2-6 pluggable iOS Simulator driver (`simctl` or Argent adapter).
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

const execTool = (
  binary: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<string> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      binary,
      [...args],
      {
        timeout: timeoutMs,
        ...(extraEnv !== undefined ? { env: { ...extraEnv } } : {}),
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

export interface SimctlIosSimulatorDriverOptions {
  /**
   * S1-11: Implicit `"booted"` fallback is disabled by default so verifiers never erase or
   * uninstall apps from a developer's open simulator. Require an explicit `simulatorUdid`
   * unless opted in here.
   */
  readonly allowBootedFallback?: boolean;
}

/**
 * Real local `xcrun simctl` simulator driver.
 * Enforces allowlisted `toolPaths.xcrun` and explicit `preset.simulatorUdid` (S1-11), and fails
 * closed with `inspect_failed` when live accessibility/crash inspection is unavailable (S1-05).
 */
export const makeSimctlIosSimulatorDriver = (
  options?: SimctlIosSimulatorDriverOptions,
): IosSimulatorDriver["Service"] => ({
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

    yield* Effect.tryPromise({
      try: () => execTool(xcrunBin, ["simctl", "bootstatus", udid, "-b"], timeoutMs),
      catch: (cause) =>
        new IosSimulatorDriverError({
          reason: "boot_failed",
          message: `Failed to boot iOS Simulator (${udid}): ${String(cause)}`,
        }),
    });

    const session: IosSimulatorSession = {
      simulatorUdid: udid,
      resetAndInstall: Effect.fn("IosSimulatorDriver.simctl.resetAndInstall")(function* ({
        appPath,
        bundleId,
        resetMode,
      }) {
        if (resetMode === "erase_boot") {
          yield* Effect.tryPromise({
            try: async () => {
              await execTool(xcrunBin, ["simctl", "shutdown", udid], timeoutMs).catch(
                () => undefined,
              );
              await execTool(xcrunBin, ["simctl", "erase", udid], timeoutMs);
              await execTool(xcrunBin, ["simctl", "bootstatus", udid, "-b"], timeoutMs);
            },
            catch: (cause) =>
              new IosSimulatorDriverError({
                reason: "reset_failed",
                message: `Failed erase_boot reset on simulator ${udid}: ${String(cause)}`,
              }),
          });
        } else {
          yield* Effect.tryPromise({
            try: () =>
              execTool(xcrunBin, ["simctl", "uninstall", udid, bundleId], timeoutMs).catch(
                () => "",
              ),
            catch: (cause) =>
              new IosSimulatorDriverError({
                reason: "reset_failed",
                message: `Failed uninstall reset for ${bundleId}: ${String(cause)}`,
              }),
          });
        }

        yield* Effect.tryPromise({
          try: () => execTool(xcrunBin, ["simctl", "install", udid, appPath], timeoutMs),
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
        yield* Effect.tryPromise({
          try: async () => {
            const simEnv: Record<string, string> = {};
            if (launchEnv !== undefined) {
              for (const [k, v] of Object.entries(launchEnv)) {
                simEnv[`SIMCTL_CHILD_${k}`] = v;
              }
            }
            await execTool(
              xcrunBin,
              ["simctl", "launch", udid, bundleId],
              timeoutMs,
              Object.keys(simEnv).length > 0 ? simEnv : undefined,
            );
            if (launchUrl !== null) {
              await execTool(xcrunBin, ["simctl", "openurl", udid, launchUrl], timeoutMs);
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
        // S1-05: Raw `xcrun simctl` cannot read the live accessibility tree or crash logs;
        // fail closed rather than fabricating activeScreen="Home" / assertionsExecuted=1.
        return yield* new IosSimulatorDriverError({
          reason: "inspect_failed",
          message: `simctl driver on ${udid} cannot inspect accessibility tree or crash logs for ${inspectInput.bundleId}; configure an accessibility-capable iOS driver.`,
        });
      }),

      close: () =>
        Effect.tryPromise({
          try: () => execTool(xcrunBin, ["simctl", "terminate", udid, preset.bundleId], timeoutMs),
          catch: () => undefined,
        }).pipe(Effect.ignore),
    };
    return session;
  }),
});

export const layerSimctlIosSimulatorDriver = Layer.succeed(
  IosSimulatorDriver,
  makeSimctlIosSimulatorDriver(),
);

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
        resetAndInstall: (input) =>
          Effect.sync(() => {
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
      resets: [...resets],
      launches: [...launches],
    }),
  };
};
