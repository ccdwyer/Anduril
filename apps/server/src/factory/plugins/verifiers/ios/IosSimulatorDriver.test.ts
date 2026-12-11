// @effect-diagnostics nodeBuiltinImport:off -- Creates temp DiagnosticReports fixtures for deterministic crash-log scanning tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  CriterionId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  TrimmedNonEmptyString,
  type CriterionSpec,
  type IosVerifierPresetConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { MINIMAL_PNG_BYTES } from "../web/WebBrowserDriver.ts";
import {
  makeSimctlIosSimulatorDriver,
  parseAxSnapshotJson,
  parseWdaSourceTree,
  scanIosCrashReports,
  type IosCommandExecutor,
} from "./IosSimulatorDriver.ts";

const SIM_UDID = "11111111-2222-3333-4444-555555555555";
const BUNDLE_ID = "com.example.factoryapp";

const makePreset = (overrides?: Partial<IosVerifierPresetConfig>): IosVerifierPresetConfig => ({
  schemaVersion: 1,
  presetId: TrimmedNonEmptyString.make("expo-ios-sim"),
  platform: "ios",
  buildCommand: TrimmedNonEmptyString.make("npx expo prebuild --platform ios"),
  bundleId: TrimmedNonEmptyString.make(BUNDLE_ID),
  appLinkSchemes: [TrimmedNonEmptyString.make("factoryapp")],
  launchUrl: TrimmedNonEmptyString.make("factoryapp://home"),
  simulatorUdid: TrimmedNonEmptyString.make(SIM_UDID),
  resetMode: "uninstall_reinstall",
  accountProvider: { mode: "none" },
  login: { mode: "none" },
  timeoutMs: 15_000,
  ...overrides,
});

const makeCriterion = (): CriterionSpec => {
  const expectationText = TrimmedNonEmptyString.make("Home screen shows 'Ready'");
  return {
    criterionId: CriterionId.make("crit:ios:ready"),
    requestId: FactoryRequestId.make("req:ios-driver"),
    intentRevision: FactoryIntentRevision.make(1),
    platform: "ios",
    title: TrimmedNonEmptyString.make("Home ready"),
    expectationText,
    textSha256: NodeCrypto.createHash("sha256").update(expectationText).digest("hex"),
    scopeStepIds: [FactoryStepId.make("step:ios-verify")],
    createdAtMs: 1_700_000_000_000,
  };
};

it("scans .ips and .crash files under DiagnosticReports filtered by bundleId and sinceMs", () => {
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ios-crash-scan-"));
  try {
    const oldCrash = NodePath.join(tmpDir, "FactoryApp-old.crash");
    const newIps = NodePath.join(tmpDir, "FactoryApp-2026.ips");
    const otherAppIps = NodePath.join(tmpDir, "OtherApp-2026.ips");

    NodeFS.writeFileSync(
      oldCrash,
      `Process: FactoryApp\nIdentifier: ${BUNDLE_ID}\nException Type: EXC_BAD_ACCESS\n`,
    );
    const oldTimeSec = 1_700_000_000;
    NodeFS.utimesSync(oldCrash, oldTimeSec, oldTimeSec);

    NodeFS.writeFileSync(
      newIps,
      `${JSON.stringify({ app_name: "FactoryApp", bundleID: BUNDLE_ID })}\n${JSON.stringify({
        exception: { type: "EXC_CRASH", signal: "SIGABRT" },
      })}\n`,
    );
    const newTimeSec = 1_700_000_100;
    NodeFS.utimesSync(newIps, newTimeSec, newTimeSec);

    NodeFS.writeFileSync(
      otherAppIps,
      `${JSON.stringify({ app_name: "OtherApp", bundleID: "com.other.app" })}\n`,
    );
    NodeFS.utimesSync(otherAppIps, newTimeSec, newTimeSec);

    const recent = scanIosCrashReports({
      diagnosticReportsDir: tmpDir,
      bundleId: BUNDLE_ID,
      sinceMs: 1_700_000_050_000,
    });
    assert.strictEqual(recent.length, 1);
    assert.include(recent[0] ?? "", "FactoryApp-2026.ips");
    assert.include(recent[0] ?? "", "EXC_CRASH (SIGABRT)");

    const all = scanIosCrashReports({
      diagnosticReportsDir: tmpDir,
      bundleId: BUNDLE_ID,
    });
    assert.strictEqual(all.length, 2);
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
});

it.effect(
  "runs DC simulator.py clean_app sequence, escalates to erase on failure, and inspects via agent-device AX bridge + crash logs",
  () => {
    const calls: Array<{ readonly binary: string; readonly args: ReadonlyArray<string> }> = [];
    const tmpReportsDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ios-sim-reports-"));
    const pngBase64 = Buffer.from(MINIMAL_PNG_BYTES).toString("base64");

    const execCommand: IosCommandExecutor = async (binary, args) => {
      calls.push({ binary, args });
      if (binary === "agent-device") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            activeScreen: "HomeScreen",
            nodes: [
              {
                role: "staticText",
                label: "Ready",
                enabled: true,
                visible: true,
                testId: "home-status",
              },
            ],
            consoleErrors: [],
            layoutIssues: [],
            screenshotBase64: pngBase64,
          }),
          stderr: "",
        };
      }
      if (args[0] === "simctl" && args[1] === "terminate") {
        return { exitCode: 1, stdout: "", stderr: "found nothing to terminate" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const driver = makeSimctlIosSimulatorDriver({
      execCommand,
      diagnosticReportsDir: tmpReportsDir,
      axBridge: { kind: "agent_device", binary: "agent-device" },
      nowMs: () => 1_700_000_000_000,
    });

    return Effect.gen(function* () {
      const session = yield* driver.openSession({ preset: makePreset(), timeoutMs: 10_000 });
      yield* session.resetAndInstall({
        appPath: "/workspace/build/App.app",
        bundleId: BUNDLE_ID,
        resetMode: "uninstall_reinstall",
      });
      yield* session.launch({
        bundleId: BUNDLE_ID,
        launchUrl: "factoryapp://home",
        launchEnv: { TEST_MODE: "1" },
      });

      // Drop a crash log created after launch to verify crash-log merging.
      const crashFile = NodePath.join(tmpReportsDir, "FactoryApp-crash.ips");
      NodeFS.writeFileSync(
        crashFile,
        `${JSON.stringify({ bundleID: BUNDLE_ID })}\n${JSON.stringify({
          exception: { type: "EXC_BREAKPOINT", signal: "SIGTRAP" },
        })}\n`,
      );

      const obs = yield* session.inspect({
        criterion: makeCriterion(),
        bundleId: BUNDLE_ID,
        launchUrl: "factoryapp://home",
        login: { mode: "none" },
      });

      assert.strictEqual(obs.activeScreen, "HomeScreen");
      assert.deepStrictEqual([...obs.visibleTexts], ["Ready"]);
      assert.strictEqual(obs.accessibilityTree.length, 1);
      assert.strictEqual(obs.accessibilityTree[0]?.testId, "home-status");
      assert.strictEqual(obs.crashReports.length, 1);
      assert.include(obs.crashReports[0] ?? "", "EXC_BREAKPOINT");
      assert.isAbove(obs.screenshotPng.byteLength, 0);

      // Verify DC clean_app sequence ran before install.
      const simctlSubcommands = calls
        .filter((call) => call.binary === "xcrun")
        .map((call) => call.args.slice(1, 3).join(" "));
      assert.include(simctlSubcommands, `bootstatus ${SIM_UDID}`);
      assert.include(simctlSubcommands, `terminate ${SIM_UDID}`);
      assert.include(simctlSubcommands, `privacy ${SIM_UDID}`);
      assert.include(simctlSubcommands, `uninstall ${SIM_UDID}`);
      assert.include(simctlSubcommands, `keychain ${SIM_UDID}`);
      assert.include(simctlSubcommands, `pbcopy ${SIM_UDID}`);
      assert.include(simctlSubcommands, `install ${SIM_UDID}`);
      assert.include(simctlSubcommands, `launch ${SIM_UDID}`);
      assert.include(simctlSubcommands, `openurl ${SIM_UDID}`);

      yield* session.close();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tmpReportsDir, { recursive: true, force: true });
        }),
      ),
    );
  },
);

it.effect(
  "fails cleanly with driver_unavailable when no AX bridge is configured or binary is missing",
  () => {
    const execCommand: IosCommandExecutor = async (binary) => {
      if (binary === "missing-ax") {
        return { exitCode: 127, stdout: "", stderr: "command not found" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    return Effect.gen(function* () {
      const noBridgeDriver = makeSimctlIosSimulatorDriver({
        execCommand,
        scanCrashReports: () => [],
      });
      const sessionA = yield* noBridgeDriver.openSession({
        preset: makePreset(),
        timeoutMs: 5_000,
      });
      const errA = yield* Effect.flip(
        sessionA.inspect({
          criterion: makeCriterion(),
          bundleId: BUNDLE_ID,
          launchUrl: null,
          login: { mode: "none" },
        }),
      );
      assert.strictEqual(errA.reason, "driver_unavailable");
      assert.include(errA.message, "accessibility bridge");

      const missingBinaryDriver = makeSimctlIosSimulatorDriver({
        execCommand,
        axBridge: { kind: "ax_cli", binary: "missing-ax" },
        scanCrashReports: () => [],
      });
      const sessionB = yield* missingBinaryDriver.openSession({
        preset: makePreset(),
        timeoutMs: 5_000,
      });
      const errB = yield* Effect.flip(
        sessionB.inspect({
          criterion: makeCriterion(),
          bundleId: BUNDLE_ID,
          launchUrl: null,
          login: { mode: "none" },
        }),
      );
      assert.strictEqual(errB.reason, "driver_unavailable");
      assert.include(errB.message, "not installed");
    });
  },
);

it.effect(
  "escalates to eraseSimulator on clean reset failure when configured and supports WDA bridge",
  () => {
    const simctlOps: Array<string> = [];
    const execCommand: IosCommandExecutor = async (_binary, args) => {
      const sub = args[1] ?? "";
      simctlOps.push(sub);
      if (sub === "keychain") {
        return { exitCode: 1, stdout: "", stderr: "keychain reset error" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const wdaDriver = makeSimctlIosSimulatorDriver({
      execCommand,
      fallbackToEraseOnCleanFailure: true,
      axBridge: { kind: "wda", wdaUrl: "http://127.0.0.1:8100" },
      scanCrashReports: () => [],
      fetchHttp: async (url) => {
        if (url.endsWith("/screenshot")) {
          return {
            status: 200,
            body: JSON.stringify({ value: Buffer.from(MINIMAL_PNG_BYTES).toString("base64") }),
          };
        }
        return {
          status: 200,
          body: JSON.stringify({
            value: {
              type: "XCUIElementTypeNavigationBar",
              name: "Checkout",
              children: [
                {
                  type: "XCUIElementTypeStaticText",
                  label: "Ready",
                  visible: true,
                  enabled: true,
                },
              ],
            },
          }),
        };
      },
    });

    return Effect.gen(function* () {
      const session = yield* wdaDriver.openSession({ preset: makePreset(), timeoutMs: 5_000 });
      yield* session.resetAndInstall({
        appPath: "/workspace/build/App.app",
        bundleId: BUNDLE_ID,
        resetMode: "uninstall_reinstall",
      });
      assert.include(simctlOps, "erase");
      assert.include(simctlOps, "install");

      const obs = yield* session.inspect({
        criterion: makeCriterion(),
        bundleId: BUNDLE_ID,
        launchUrl: null,
        login: { mode: "none" },
      });
      assert.strictEqual(obs.activeScreen, "Checkout");
      assert.include(obs.visibleTexts, "Ready");
      assert.isAbove(obs.screenshotPng.byteLength, 0);

      // Direct parser unit checks.
      const parsedAx = parseAxSnapshotJson(
        JSON.stringify({
          screen: "Profile",
          tree: {
            role: "button",
            label: "Save",
            children: [{ role: "staticText", label: "Done" }],
          },
        }),
      );
      assert.strictEqual(parsedAx.activeScreen, "Profile");
      assert.deepStrictEqual([...parsedAx.visibleTexts], ["Save", "Done"]);

      const parsedWda = parseWdaSourceTree(
        JSON.stringify({ value: { type: "XCUIElementTypeWindow", name: "Main", children: [] } }),
      );
      assert.strictEqual(parsedWda.activeScreen, "Main");
    });
  },
);
