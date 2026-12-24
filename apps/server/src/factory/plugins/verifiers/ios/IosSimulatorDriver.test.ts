// oxlint-disable effecttsgo/node-builtin-import -- Creates temp DiagnosticReports fixtures for deterministic crash-log scanning tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import { CriterionId, type CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import type { IosVerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import * as Effect from "effect/Effect";

import { evaluateIosCriterionObservation } from "./IosVerifierPlugin.ts";
import { MINIMAL_PNG_BYTES } from "../web/WebBrowserDriver.ts";
import {
  makeSimctlIosSimulatorDriver,
  parseAxSnapshotJson,
  parseWdaSourceTree,
  scanIosCrashReports,
  type IosCommandExecutor,
  type IosSimulatorSession,
  type SimctlIosSimulatorDriverOptions,
} from "./IosSimulatorDriver.ts";

const SIM_UDID = "11111111-2222-3333-4444-555555555555";
const BUNDLE_ID = "com.example.factoryapp";

// Every session first confirms its simulator in `simctl list devices -j` (real output, fixtures/).
const DEVICE_LIST = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "fixtures", "simctl-list-devices.json"),
  "utf8",
);
const withDeviceList =
  (
    exec: IosCommandExecutor = async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  ): IosCommandExecutor =>
  async (binary, args, options) =>
    args[0] === "simctl" && args[1] === "list"
      ? { exitCode: 0, stdout: DEVICE_LIST, stderr: "" }
      : exec(binary, args, options);
const makeDriver = (options: SimctlIosSimulatorDriverOptions) =>
  makeSimctlIosSimulatorDriver({ ...options, execCommand: withDeviceList(options.execCommand) });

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
    assert.strictEqual(recent?.length, 1);
    assert.include(recent?.[0] ?? "", "FactoryApp-2026.ips");
    assert.include(recent?.[0] ?? "", "EXC_CRASH (SIGABRT)");

    const all = scanIosCrashReports({
      diagnosticReportsDir: tmpDir,
      bundleId: BUNDLE_ID,
    });
    assert.strictEqual(all?.length, 2);
    // A folder that cannot be read is not a folder with no crashes.
    assert.isNull(
      scanIosCrashReports({
        diagnosticReportsDir: NodePath.join(tmpDir, "missing"),
        bundleId: BUNDLE_ID,
      }),
    );
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
});

it.effect(
  "runs DC simulator.py clean_app sequence, escalates to erase on failure, and inspects via agent-device AX bridge + crash logs",
  () => {
    const calls: Array<{ readonly binary: string; readonly args: ReadonlyArray<string> }> = [];
    const tmpReportsDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ios-sim-reports-"));
    let pngBase64 = Buffer.from(MINIMAL_PNG_BYTES).toString("base64");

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

    const driver = makeDriver({
      execCommand,
      crashSettleMs: 0,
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

      const inspect = session.inspect({
        criterion: makeCriterion(),
        bundleId: BUNDLE_ID,
        launchUrl: "factoryapp://home",
        login: { mode: "none" },
      });

      const obs = yield* inspect;
      assert.strictEqual(obs.activeScreen, "HomeScreen");
      assert.deepStrictEqual([...obs.visibleTexts], ["Ready"]);
      assert.strictEqual(obs.accessibilityTree.length, 1);
      assert.strictEqual(obs.accessibilityTree[0]?.testId, "home-status");
      assert.strictEqual(obs.crashReports?.length, 1);
      assert.include(obs.crashReports?.[0] ?? "", "EXC_BREAKPOINT");
      assert.isAbove(obs.screenshotPng.byteLength, 0);

      pngBase64 = "";
      // The fallback command reports success without producing an image file.
      assert.strictEqual((yield* Effect.result(inspect))._tag, "Failure");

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

it.effect("blocks setup steps it cannot run without WebDriverAgent, saying so (#74)", () => {
  const driver = makeDriver({
    execCommand: async (binary) =>
      binary === "agent-device"
        ? {
            exitCode: 0,
            stdout: JSON.stringify({
              activeScreen: "HomeScreen",
              nodes: [{ role: "staticText", label: "Ready", enabled: true, visible: true }],
              consoleErrors: [],
              layoutIssues: [],
              screenshotBase64: Buffer.from(MINIMAL_PNG_BYTES).toString("base64"),
            }),
            stderr: "",
          }
        : { exitCode: 0, stdout: "", stderr: "" },
    crashSettleMs: 0,
    scanCrashReports: () => [],
    axBridge: { kind: "agent_device", binary: "agent-device" },
  });
  const readAfterLaunch = (setup: Partial<Parameters<IosSimulatorSession["launch"]>[0]>) =>
    Effect.gen(function* () {
      const session = yield* driver.openSession({ preset: makePreset(), timeoutMs: 5_000 });
      yield* session.launch({ bundleId: BUNDLE_ID, launchUrl: null, ...setup });
      return yield* session.inspect({
        criterion: makeCriterion(),
        bundleId: BUNDLE_ID,
        launchUrl: null,
        login: { mode: "none" },
      });
    });
  return Effect.gen(function* () {
    const closeModal = { setupSteps: [{ tap: { text: "Close modal" } }] };
    const skipped = yield* readAfterLaunch(closeModal);
    assert.strictEqual(
      skipped.setupBlocked,
      "Setup steps need WebDriverAgent on iOS (the preset's wdaPort), so they did not run and nothing was checked.",
    );
    assert.isUndefined((yield* readAfterLaunch({ setupSteps: [] })).setupBlocked);
    assert.isUndefined((yield* readAfterLaunch({})).setupBlocked);
  });
});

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
      const noBridgeDriver = makeDriver({
        execCommand,
        crashSettleMs: 0,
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

      const missingBinaryDriver = makeDriver({
        execCommand,
        crashSettleMs: 0,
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
    let captureAvailable = true;
    const execCommand: IosCommandExecutor = async (_binary, args) => {
      const sub = args[1] ?? "";
      simctlOps.push(sub);
      if (sub === "io") return { exitCode: 1, stdout: "", stderr: "No screenshot" };
      if (sub === "keychain") {
        return { exitCode: 1, stdout: "", stderr: "keychain reset error" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const wdaDriver = makeDriver({
      execCommand,
      crashSettleMs: 0,
      fallbackToEraseOnCleanFailure: true,
      axBridge: { kind: "wda", wdaUrl: "http://127.0.0.1:8100" },
      scanCrashReports: () => [],
      fetchHttp: async (url) => {
        if (url.endsWith("/screenshot")) {
          if (!captureAvailable) return { status: 503, body: "" };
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

      const inspect = session.inspect({
        criterion: makeCriterion(),
        bundleId: BUNDLE_ID,
        launchUrl: null,
        login: { mode: "none" },
      });
      const obs = yield* inspect;
      assert.strictEqual(obs.activeScreen, "Checkout");
      assert.include(obs.visibleTexts, "Ready");
      assert.isAbove(obs.screenshotPng.byteLength, 0);

      captureAvailable = false;
      assert.strictEqual((yield* Effect.result(inspect))._tag, "Failure");

      // Direct parser unit checks.
      const parsedAx = parseAxSnapshotJson(
        JSON.stringify({
          screen: "Profile",
          tree: {
            role: "button",
            label: "Save",
            children: [
              { role: "staticText", label: "Done" },
              { role: "staticText", label: "Saved", visible: "false" },
              { visible: false, children: [{ role: "staticText", label: "Paid" }] },
            ],
          },
        }),
      );
      assert.strictEqual(parsedAx.activeScreen, "Profile");
      assert.deepStrictEqual([...parsedAx.visibleTexts], ["Save", "Done"]);

      const parsedWda = parseWdaSourceTree(
        JSON.stringify({
          value: {
            type: "XCUIElementTypeWindow",
            name: "Main",
            children: [
              { type: "XCUIElementTypeStaticText", label: "Saved", visible: 0 },
              { type: "XCUIElementTypeStaticText", label: "Welcome", visible: "true" },
            ],
          },
        }),
      );
      assert.strictEqual(parsedWda.activeScreen, "Main");
      // The window's `name` is an identifier, not displayed text.
      assert.deepStrictEqual(parsedWda.visibleTexts, ["Welcome"]);
    });
  },
);

// Production builds the driver with no bridge option, so the preset alone must reach WebDriverAgent.
it.effect("reaches WebDriverAgent from the preset's wdaPort, on this host only", () =>
  Effect.gen(function* () {
    const fetched: Array<string> = [];
    const listeners: Array<string> = [];
    const driver = makeDriver({
      execCommand: async (_binary, args) => ({
        exitCode: 0,
        stdout: args.includes("-sTCP:LISTEN") ? (listeners.shift() ?? "") : "",
        stderr: "",
      }),
      crashSettleMs: 0,
      scanCrashReports: () => [],
      fetchHttp: async (url) => {
        fetched.push(url);
        if (url.endsWith("/wda/activeAppInfo"))
          return { status: 200, body: JSON.stringify({ value: { bundleId: BUNDLE_ID } }) };
        if (url.endsWith("/screenshot"))
          return {
            status: 200,
            body: JSON.stringify({ value: Buffer.from(MINIMAL_PNG_BYTES).toString("base64") }),
          };
        return {
          status: 200,
          body: JSON.stringify({ value: { type: "XCUIElementTypeStaticText", label: "Ready" } }),
        };
      },
    });
    const inspectWith = (preset: IosVerifierPresetConfig, wdaListenerPid?: number) =>
      Effect.gen(function* () {
        const session = yield* driver.openSession({ preset, timeoutMs: 5_000, wdaListenerPid });
        return yield* session.inspect({
          criterion: makeCriterion(),
          bundleId: BUNDLE_ID,
          launchUrl: null,
          login: { mode: "none" },
        });
      });

    const obs = yield* inspectWith(makePreset({ wdaPort: 8100 as never }));
    // WebDriverAgent's version is read once; which app is in front, on both sides of the screen read.
    assert.deepStrictEqual(fetched, [
      "http://127.0.0.1:8100/status",
      "http://127.0.0.1:8100/wda/activeAppInfo",
      "http://127.0.0.1:8100/source?format=json",
      "http://127.0.0.1:8100/screenshot",
      "http://127.0.0.1:8100/wda/activeAppInfo",
    ]);
    assert.strictEqual(obs.foregroundBundleId, BUNDLE_ID);
    assert.include(obs.visibleTexts, "Ready");

    for (const port of [80, 65536, 1.5]) {
      const refused = yield* Effect.flip(inspectWith(makePreset({ wdaPort: port as never })));
      assert.strictEqual(refused.reason, "driver_unavailable", String(port));
      assert.include(refused.message, "wdaPort");
    }
    const none = yield* Effect.flip(inspectWith(makePreset()));
    assert.strictEqual(none.reason, "driver_unavailable");
    assert.strictEqual(fetched.length, 5);

    // The screen is read only from the process that held the port before the build (G2, G3).
    assert.include(
      obs.unboundScreen,
      "WebDriverAgent was not running on port 8100 before the build",
    );
    for (const [seen, said] of [
      [["900", "900"], undefined],
      [["900", "901\n"], "process 900 held port 8100 before it, 901 when the screen was read"],
      [
        ["", "900"],
        "process 900 held port 8100 before it, none or several when the screen was read",
      ],
      [["900\n902", "900"], "process 900 held port 8100 before it, none or several"],
    ] as const) {
      listeners.splice(0, listeners.length, ...seen);
      const read = yield* inspectWith(makePreset({ wdaPort: 8100 as never }), 900);
      if (said === undefined)
        assert.notInclude(read.unboundScreen ?? "", "WebDriverAgent's listener");
      else
        assert.include(
          read.unboundScreen,
          `WebDriverAgent's listener changed during the build: ${said}`,
        );
    }
  }),
);

// Contract-shaped: WDA `/wda/activeAppInfo` and `launchctl list` as simctl spawn prints it.
it.effect(
  "reads the app in front, its process, and crashes after the screen from the device (MB-4, MB-5)",
  () =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      let front: { status: number; body: string } = {
        status: 200,
        body: JSON.stringify({ value: { bundleId: "com.apple.springboard", pid: 99, name: "" } }),
      };
      let launchctl: { exitCode: number; stdout: string } = {
        exitCode: 0,
        stdout: `PID\tStatus\tLabel\n4321\t0\tUIKitApplication:${BUNDLE_ID}[a1b2][rb-legacy]\n-\t0\tcom.apple.other\n`,
      };
      let scans: Array<ReadonlyArray<string> | null> = [[], ["App-crash.ips: EXC_CRASH (SIGABRT)"]];
      const driver = makeDriver({
        execCommand: async (_binary, args) => {
          if (args.includes("launchctl")) {
            order.push(`launchctl ${args.slice(1, 3).join(" ")}`);
            return { ...launchctl, stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        axBridge: { kind: "wda", wdaUrl: "http://127.0.0.1:8100" },
        crashSettleMs: 0,
        scanCrashReports: () => {
          order.push("crashes");
          return scans.length > 0 ? scans.shift()! : [];
        },
        fetchHttp: async (url) => {
          order.push(url.replace("http://127.0.0.1:8100", ""));
          if (url.endsWith("/wda/activeAppInfo")) return front;
          if (url.endsWith("/screenshot"))
            return {
              status: 200,
              body: JSON.stringify({ value: Buffer.from(MINIMAL_PNG_BYTES).toString("base64") }),
            };
          return {
            status: 200,
            body: JSON.stringify({ value: { type: "XCUIElementTypeStaticText", label: "Ready" } }),
          };
        },
      });
      const session = yield* driver.openSession({ preset: makePreset(), timeoutMs: 5_000 });
      const inspect = session.inspect({
        criterion: makeCriterion(),
        bundleId: BUNDLE_ID,
        launchUrl: null,
        login: { mode: "none" },
      });

      const springboard = yield* inspect;
      assert.strictEqual(springboard.foregroundBundleId, "com.apple.springboard");
      assert.isTrue(springboard.appProcessAlive);
      assert.deepStrictEqual(springboard.crashReports, ["App-crash.ips: EXC_CRASH (SIGABRT)"]);
      assert.isNull(springboard.consoleErrors);
      assert.isNull(springboard.layoutIssues);
      // The crash scan after the screen read catches a crash written while the screen was read.
      assert.strictEqual(order.at(-1), "crashes");
      assert.isBelow(order.indexOf("/source?format=json"), order.lastIndexOf("crashes"));
      assert.include(order, `launchctl spawn ${SIM_UDID}`);

      front = { status: 404, body: "" };
      launchctl = { exitCode: 0, stdout: "PID\tStatus\tLabel\n-\t0\tcom.apple.other\n" };
      scans = [null, null];
      const unread = yield* inspect;
      assert.isNull(unread.foregroundBundleId);
      assert.isFalse(unread.appProcessAlive);
      assert.isNull(unread.crashReports);

      launchctl = { exitCode: 1, stdout: "" };
      assert.isNull((yield* inspect).appProcessAlive);
      launchctl = { exitCode: 0, stdout: "unexpected output" };
      assert.isNull((yield* inspect).appProcessAlive);
    }),
);

// MB-9: no default simulator, and a configured name that must match before anything is erased.
it.effect("refuses a simulator the preset does not name, or another device behind its UDID", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    let listing = JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
          { udid: SIM_UDID, name: "iPhone 17 Pro", state: "Booted" },
        ],
      },
    });
    const driver = makeSimctlIosSimulatorDriver({
      execCommand: async (_binary, args) => {
        calls.push(args.join(" "));
        return args.includes("list")
          ? { exitCode: 0, stdout: listing, stderr: "" }
          : { exitCode: 0, stdout: "", stderr: "" };
      },
      crashSettleMs: 0,
      scanCrashReports: () => [],
    });
    const open = (preset: IosVerifierPresetConfig) =>
      Effect.flip(driver.openSession({ preset, timeoutMs: 5_000 }));

    const none = yield* open(makePreset({ simulatorUdid: undefined }));
    assert.include(none.message, "No device configured");

    const named = (name: string) =>
      makePreset({ simulatorDeviceName: TrimmedNonEmptyString.make(name) });
    const other = yield* open(named("iPhone 16e"));
    assert.include(
      other.message,
      `Simulator ${SIM_UDID} is iPhone 17 Pro, not the preset's iPhone 16e`,
    );
    listing = JSON.stringify({ devices: {} });
    const missing = yield* open(named("iPhone 17 Pro"));
    assert.include(missing.message, `Simulator ${SIM_UDID} was not found`);
    assert.isTrue(
      calls.every((call) => call === "simctl list devices -j"),
      calls.join(" | "),
    );

    listing = JSON.stringify({
      devices: { "iOS-26-0": [{ udid: SIM_UDID, name: "iPhone 17 Pro", state: "Booted" }] },
    });
    yield* driver.openSession({ preset: named("iPhone 17 Pro"), timeoutMs: 5_000 });
  }),
);

// WDA on a shared port may be attached to any simulator; only the app's pid ties it to this one.
it.effect("ties WebDriverAgent's screen to the preset's simulator by the app's process", () =>
  Effect.gen(function* () {
    let wdaPid: unknown = 4321;
    let pidAfterScreen: unknown;
    let reads = 0;
    let launchctl = {
      exitCode: 0,
      stdout: `PID\tStatus\tLabel\n4321\t0\tUIKitApplication:${BUNDLE_ID}[a1b2][rb-legacy]\n`,
    };
    const driver = makeDriver({
      execCommand: async (_binary, args) =>
        args.includes("launchctl")
          ? { ...launchctl, stderr: "" }
          : { exitCode: 0, stdout: "", stderr: "" },
      axBridge: { kind: "wda", wdaUrl: "http://127.0.0.1:8100" },
      crashSettleMs: 0,
      scanCrashReports: () => [],
      fetchHttp: async (url) => {
        if (url.endsWith("/wda/activeAppInfo")) {
          const pid = reads++ % 2 === 1 && pidAfterScreen !== undefined ? pidAfterScreen : wdaPid;
          return {
            status: 200,
            body: JSON.stringify({ value: { bundleId: BUNDLE_ID, pid, name: "App" } }),
          };
        }
        if (url.endsWith("/screenshot"))
          return {
            status: 200,
            body: JSON.stringify({ value: Buffer.from(MINIMAL_PNG_BYTES).toString("base64") }),
          };
        return {
          status: 200,
          body: JSON.stringify({ value: { type: "XCUIElementTypeStaticText", label: "Ready" } }),
        };
      },
    });
    const session = yield* driver.openSession({ preset: makePreset(), timeoutMs: 5_000 });
    const inspect = session.inspect({
      criterion: makeCriterion(),
      bundleId: BUNDLE_ID,
      launchUrl: null,
      login: { mode: "none" },
    });

    const bound = yield* inspect;
    assert.isUndefined(bound.unboundScreen);
    assert.strictEqual(bound.foregroundBundleId, BUNDLE_ID);

    // A developer's own WDA on the same port, attached to another simulator running the same app.
    wdaPid = 777;
    assert.include(
      (yield* inspect).unboundScreen ?? "",
      `WebDriverAgent showed process 777, but the app on simulator ${SIM_UDID} is process 4321`,
    );
    for (const missing of [undefined, "4321", 0]) {
      wdaPid = missing;
      assert.include(
        (yield* inspect).unboundScreen ?? "",
        "WebDriverAgent did not report the process of the app in front",
        String(missing),
      );
    }
    wdaPid = 4321;
    // The app relaunched, or another took over, while the screen was read.
    pidAfterScreen = 4400;
    assert.include(
      (yield* inspect).unboundScreen ?? "",
      "The app in front changed while WebDriverAgent read the screen (process 4321, then 4400)",
    );
    pidAfterScreen = undefined;

    // An old launch's "-" row before the live one is not this launch (W7).
    const row = (pid: string, tag: string) =>
      `${pid}\t0\tUIKitApplication:${BUNDLE_ID}[${tag}][rb-legacy]`;
    launchctl = {
      exitCode: 0,
      stdout: `PID\tStatus\tLabel\n${row("-", "0001")}\n${row("4321", "a1b2")}\n`,
    };
    const stale = yield* inspect;
    assert.isUndefined(stale.unboundScreen);
    assert.isTrue(stale.appProcessAlive);
    // Two live launches of the app: which one WebDriverAgent read is unknown.
    launchctl = {
      exitCode: 0,
      stdout: `PID\tStatus\tLabel\n${row("4300", "0001")}\n${row("4321", "a1b2")}\n`,
    };
    const twice = yield* inspect;
    assert.include(
      twice.unboundScreen ?? "",
      `The app's process on simulator ${SIM_UDID} could not be read`,
    );
    assert.isNull(twice.appProcessAlive);

    launchctl = { exitCode: 1, stdout: "" };
    assert.include(
      (yield* inspect).unboundScreen ?? "",
      `The app's process on simulator ${SIM_UDID} could not be read`,
    );
  }),
);

// Contract-shaped, not live captures: agent-device 0.21 `snapshot --json` (flat nodes naming a
// parentIndex, rects and viewport in points) and WebDriverAgent `/source?format=json` (nested,
// "1"/"0" flags). A device session should replace these with a replayed real capture.
it("places each visible text on screen from both accessibility bridges", () => {
  const agentDevice = parseAxSnapshotJson(
    JSON.stringify({
      viewport: { width: 402, height: 874 },
      nodes: [
        {
          index: 0,
          type: "Application",
          label: "Shop",
          rect: { x: 0, y: 0, width: 402, height: 874 },
        },
        {
          index: 1,
          parentIndex: 0,
          type: "Other",
          label: "Payment failed Retry",
          rect: { x: 0, y: 100, width: 402, height: 200 },
        },
        {
          index: 2,
          parentIndex: 1,
          type: "StaticText",
          label: "Payment failed",
          rect: { x: 16, y: 110, width: 200, height: 22 },
        },
        {
          index: 3,
          parentIndex: 1,
          type: "Button",
          label: "Retry",
          rect: { x: 16, y: 150, width: 80, height: 44 },
          enabled: false,
        },
        {
          index: 4,
          parentIndex: 0,
          type: "StaticText",
          label: "Terms",
          rect: { x: 16, y: 1400, width: 60, height: 20 },
        },
      ],
    }),
  );
  assert.deepStrictEqual(agentDevice.screenText, {
    width: 402,
    height: 874,
    boxes: [
      { text: "Payment failed", x: 16, y: 110, width: 200, height: 22 },
      { text: "Retry", x: 16, y: 150, width: 80, height: 44, button: "Retry" },
    ],
  });
  assert.notInclude(agentDevice.visibleTexts, "Terms");

  const wda = parseWdaSourceTree(
    JSON.stringify({
      value: {
        type: "XCUIElementTypeApplication",
        name: "Shop",
        isVisible: "1",
        rect: { x: 0, y: 0, width: 390, height: 844 },
        children: [
          {
            type: "XCUIElementTypeStaticText",
            label: "Order confirmed",
            isVisible: "1",
            isEnabled: "1",
            frame: "{{20, 300}, {180, 24}}",
          },
          {
            type: "XCUIElementTypeStaticText",
            label: "Saving",
            isVisible: "0",
            rect: { x: 20, y: 340, width: 100, height: 24 },
          },
          {
            type: "XCUIElementTypeButton",
            label: "Pay",
            isVisible: "1",
            isEnabled: "0",
            rect: { x: 20, y: 400, width: 120, height: 44 },
          },
        ],
      },
    }),
  );
  // The application's `name` is not displayed text.
  assert.deepStrictEqual(wda.visibleTexts, ["Order confirmed", "Pay"]);
  assert.isFalse(wda.accessibilityTree.find((node) => node.label === "Pay")?.enabled);
  assert.deepStrictEqual(wda.screenText, {
    width: 390,
    height: 844,
    boxes: [
      { text: "Order confirmed", x: 20, y: 300, width: 180, height: 24 },
      { text: "Pay", x: 20, y: 400, width: 120, height: 44, button: "Pay" },
    ],
  });

  // Without a screen size a mark has nothing to be placed on.
  assert.isUndefined(
    parseAxSnapshotJson(
      JSON.stringify({
        nodes: [{ type: "StaticText", label: "Hi", rect: { x: 0, y: 0, width: 9, height: 9 } }],
      }),
    ).screenText,
  );
});

// Real WebDriverAgent `/source?format=json` trees from an iPhone 17 Pro simulator on iOS 27.0,
// with only the fields the parser reads kept (fixtures/).
const realTree = (name: string) =>
  parseWdaSourceTree(
    NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "fixtures", `wda-${name}.source.json`),
      "utf8",
    ),
  );
const nodeLabelled = (tree: ReturnType<typeof realTree>, label: string) =>
  tree.accessibilityTree.filter((node) => node.label === label);

it("reads list rows on a real screen past the scroll indicators drawn over them", () => {
  const home = realTree("home");
  for (const row of [1, 9, 17]) {
    const [shown] = nodeLabelled(home, `Item number ${row}`);
    assert.isTrue(shown?.visible, String(row));
    assert.isUndefined(shown?.underLayer, String(row));
  }
  // Half under the tab bar, then scrolled below the list's bottom edge.
  assert.isTrue(nodeLabelled(home, "Item number 18")[0]?.underLayer);
  assert.isFalse(nodeLabelled(home, "Item number 19")[0]?.visible);
  // "Vertical scroll bar, 3 pages" / "0%" are neither text on screen nor a layer over it.
  for (const text of home.visibleTexts) assert.notMatch(text, /scroll bar|^0%$/);
  assert.isFalse(home.accessibilityTree.some((node) => /scroll bar/.test(node.label)));
  assert.isFalse(home.screenText?.boxes.some((box) => /scroll bar/.test(box.text)));
  assert.isUndefined(home.unreadSurface);

  for (const name of ["form", "actions"]) {
    const screen = realTree(name);
    const covered = screen.accessibilityTree.filter((node) => node.visible && node.underLayer);
    assert.deepStrictEqual(covered, [], name);
    assert.isUndefined(screen.unreadSurface, name);
  }

  // A thin "scroll bar" that does not sit on its container's edge is an ordinary view.
  const lookalike = parseWdaSourceTree(
    JSON.stringify({
      value: {
        type: "XCUIElementTypeApplication",
        isVisible: "1",
        frame: "{{0, 0}, {402, 874}}",
        children: [
          {
            type: "XCUIElementTypeScrollView",
            isVisible: "1",
            frame: "{{0, 100}, {402, 600}}",
            children: [
              {
                type: "XCUIElementTypeStaticText",
                label: "Row",
                isVisible: "1",
                frame: "{{0, 100}, {402, 40}}",
              },
              {
                type: "XCUIElementTypeOther",
                label: "Vertical scroll bar, 2 pages",
                value: "0%",
                isVisible: "1",
                frame: "{{100, 100}, {30, 600}}",
              },
            ],
          },
        ],
      },
    }),
  );
  assert.isTrue(nodeLabelled(lookalike, "Row")[0]?.underLayer);
  assert.include(lookalike.visibleTexts, "Vertical scroll bar, 2 pages");
});

it("never judges text inside a real web view, and proves no absence on its screen", () => {
  const media = realTree("media");
  // WebDriverAgent calls a wrapper inside the WKWebView hidden while its page shows.
  for (const label of ["WebView heading", "WebView paragraph"]) {
    const nodes = nodeLabelled(media, label);
    assert.isAbove(nodes.length, 0, label);
    for (const node of nodes) {
      assert.isTrue(node.visible, label);
      assert.isTrue(node.underLayer, label);
    }
    assert.notInclude(media.visibleTexts, label);
  }
  assert.include(media.visibleTexts, "Media");
  assert.include(media.unreadSurface, "web view");
});

it("proves no absence under a real React Native modal or transparent overlay", () => {
  const modal = realTree("modal");
  assert.include(modal.visibleTexts, "Modal content");
  assert.include(modal.unreadSurface, "modal");

  const overlay = realTree("overlay");
  assert.include(overlay.visibleTexts, "Overlay card");
  // Dimmed under the overlay, yet listed only as hidden.
  assert.notInclude(overlay.visibleTexts, "Under the overlay");
  assert.include(overlay.unreadSurface, "modal");

  // An alert is presented the same way, over the screen it dims.
  const alert = realTree("inapp-alert");
  assert.include(alert.visibleTexts, "This is an in-app alert.");
  assert.notInclude(alert.visibleTexts, "Status: idle");
  assert.include(alert.unreadSurface, "alert");
});

// In WebDriverAgent's shape: an app that renders a full-screen "new version" view in place of its
// navigator, followed by two empty full-screen hosts (a portal and a toast host) (#51).
const updatePromptTree = (closeLabel = "close") => {
  const view = (type: string, label: string, y: number, height: number, x = 16, width = 370) => ({
    type: `XCUIElementType${type}`,
    label,
    name: label,
    isVisible: "1",
    frame: `{{${x}, ${y}}, {${width}, ${height}}}`,
  });
  const whole = (children: ReadonlyArray<unknown> = []) => ({
    ...view("Other", "", 0, 874, 0, 402),
    children,
  });
  return JSON.stringify({
    value: {
      ...view("Application", "Live Fixture", 0, 874, 0, 402),
      children: [
        {
          ...view("Window", "", 0, 874, 0, 402),
          children: [
            whole([
              whole([
                view("Button", closeLabel, 60, 44, 342, 44),
                view("StaticText", "A new version is available", 300, 40),
                view("StaticText", "Update to keep using every feature.", 350, 40),
                view("Button", "Update Now", 780, 50),
              ]),
              whole(),
              whole(),
            ]),
          ],
        },
      ],
    },
  });
};

it("reads a full-screen view past the empty hosts drawn after it (#51)", () => {
  const prompt = parseWdaSourceTree(updatePromptTree());
  for (const label of ["close", "A new version is available", "Update Now"]) {
    const [node] = nodeLabelled(prompt, label);
    assert.isTrue(node?.visible, label);
    assert.isUndefined(node?.underLayer, label);
    assert.include(prompt.visibleTexts, label);
  }
  assert.deepStrictEqual(
    prompt.screenText?.boxes.map((box) => box.text),
    ["close", "A new version is available", "Update to keep using every feature.", "Update Now"],
  );
  // A layer with content still covers what lies under it.
  const overlay = realTree("overlay");
  assert.notInclude(overlay.visibleTexts, "Under the overlay");
});

// A scripted simulator: real WebDriverAgent trees (fixtures/) and `simctl launch` output.
const fixture = (name: string) =>
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, "fixtures", name), "utf8");
const scriptedDevice = (script: {
  /** What WebDriverAgent shows on each read, given what the device has been sent so far. */
  readonly front: (state: {
    readonly urlSent: boolean;
    readonly tapped: boolean;
    readonly reads: number;
  }) => {
    readonly bundleId: string;
    readonly pid: number;
    readonly source: string;
  };
  readonly screenshot?: string;
  readonly scans?: Array<ReadonlyArray<string> | null>;
  readonly launchctl?: string;
  /** What a tap or typed keys do to the screen, by what WebDriverAgent was sent. */
  readonly sent?: (path: string, body: unknown) => void;
}) => {
  const calls: Array<string> = [];
  const state = { urlSent: false, tapped: false, reads: 0 };
  const taps: Array<unknown> = [];
  const driver = makeDriver({
    axBridge: { kind: "wda", wdaUrl: "http://127.0.0.1:8100" },
    crashSettleMs: 0,
    crashReportWaitMs: 5,
    launchSettleTimeoutMs: 20,
    pollMs: 0,
    scanCrashReports: () => (script.scans && script.scans.length > 0 ? script.scans.shift()! : []),
    execCommand: async (_binary, args) => {
      calls.push(args.slice(1, 2).join(" ") || args.join(" "));
      if (args[1] === "launch") return { exitCode: 0, stdout: `${BUNDLE_ID}: 4321\n`, stderr: "" };
      if (args[1] === "openurl") state.urlSent = true;
      if (args.includes("launchctl"))
        return {
          exitCode: 0,
          stdout:
            script.launchctl ??
            `PID\tStatus\tLabel\n4321\t0\tUIKitApplication:${BUNDLE_ID}[84c8][rb-legacy]\n`,
          stderr: "",
        };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    fetchHttp: async (url, _timeoutMs, request) => {
      const path = url.replace("http://127.0.0.1:8100", "");
      calls.push(`${request?.method ?? "GET"} ${path}`);
      if (request?.method === "POST" && path === "/session")
        return { status: 200, body: JSON.stringify({ value: { sessionId: "S-1" } }) };
      if (request?.method === "POST") script.sent?.(path, JSON.parse(request.body ?? "null"));
      if (request?.method === "POST" && path === "/session/S-1/wda/tap") {
        taps.push(JSON.parse(request.body ?? "null"));
        state.tapped = true;
        return { status: 200, body: JSON.stringify({ value: null }) };
      }
      if (request !== undefined) return { status: 200, body: "{}" };
      if (path === "/status") return { status: 200, body: fixture("wda-status.json") };
      if (path === "/screenshot")
        return {
          status: 200,
          body: JSON.stringify({
            value: script.screenshot ?? Buffer.from(MINIMAL_PNG_BYTES).toString("base64"),
          }),
        };
      const shown = script.front(state);
      if (path === "/wda/activeAppInfo")
        return {
          status: 200,
          body: JSON.stringify({ value: { bundleId: shown.bundleId, pid: shown.pid, name: "" } }),
        };
      state.reads++;
      return { status: 200, body: shown.source };
    },
  });
  const session = (
    launchUrl: string | null,
    setup: Omit<Parameters<IosSimulatorSession["launch"]>[0], "bundleId" | "launchUrl"> = {},
  ) =>
    Effect.gen(function* () {
      const opened = yield* driver.openSession({ preset: makePreset(), timeoutMs: 5_000 });
      yield* opened.launch({ bundleId: BUNDLE_ID, launchUrl, ...setup });
      return yield* opened.inspect({
        criterion: makeCriterion(),
        bundleId: BUNDLE_ID,
        launchUrl,
        login: { mode: "none" },
      });
    });
  return { calls, taps, session };
};
const APP = (source: string) => ({ bundleId: BUNDLE_ID, pid: 4321, source });
it.effect.each(["flat label", "busy page", "hoisted spinner", "clock"])(
  "judges readable text despite a partial cover (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const rect = { x: 0, y: 0, width: 40, height: 40 };
      const box = (y: number) => ({ x: 1, y, width: 38, height: 8 });
      const view = (children: unknown[]) => ({ type: "Other", rect, children });
      const prior = { type: "StaticText", label: "Previous", rect: box(29) };
      const spinner = { type: "ActivityIndicator", rect: box(31) };
      const device = scriptedDevice({
        screenshot:
          "iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAIAAAADnC86AAAALklEQVR4nO3NMQEAAAgDoIWwf1WNsUMoQKYkYrFYLBaLxY/iLRGLxWKxWCx+FB9mLxK34RnkogAAAABJRU5ErkJggg==",
        front: ({ reads }) => {
          const title = { type: "StaticText", label: "Item notes", rect: box(16) };
          const field = { type: "TextField", label: "Empty field", rect: box(3) };
          const details = {
            type: "StaticText",
            label: scenario === "clock" ? String(reads) : "Details",
            rect: box(3),
          };
          const page =
            scenario === "flat label"
              ? [view([title, field]), view([])]
              : scenario === "hoisted spinner"
                ? [view([]), spinner, title, details]
                : [view([spinner, title, details])];
          return APP(
            JSON.stringify({
              value: { type: "Application", label: "Fixture", rect, children: [prior, ...page] },
            }),
          );
        },
      });
      const observed = yield* device.session(null);
      const check = (text: string) =>
        evaluateIosCriterionObservation(
          { ...makeCriterion(), expectationText: TrimmedNonEmptyString.make(`Shows "${text}"`) },
          observed,
        );
      assert.isUndefined(observed.starting);
      if (scenario === "clock") assert.include(observed.unsettled ?? "", "still changing");
      else assert.isUndefined(observed.unsettled);
      assert.strictEqual(check("Item notes").verdict, "pass");
      assert.include(check("Previous").observedSummary, "under another view");
      if (scenario === "flat label") {
        assert.include(check("Empty field").observedSummary, "where the text should appear");
        assert.strictEqual(device.calls.filter((c) => c === "GET /screenshot").length, 2);
      }
    }),
);

it.effect("samples a steady empty host once while waiting for a marker", () =>
  Effect.gen(function* () {
    const device = scriptedDevice({ front: () => APP(updatePromptTree()) });
    const observation = yield* device.session(null, { readyMarker: { texts: ["Waiting"] } });
    assert.include(observation.starting, "never appeared");
    assert.strictEqual(device.calls.filter((call) => call === "GET /screenshot").length, 2);
  }),
);

const SPRINGBOARD_WITH = (source: string) => ({
  bundleId: "com.apple.springboard",
  pid: 99,
  source,
});

// A sign-in screen whose fields hold what was typed; the first `drops` typings of the username
// lose their second character, as a busy machine's WebDriverAgent does.
// With `notice`, a dev build's LogBox notice sits over the form until its close button is tapped.
const signInDevice = (drops: number, notice = false) => {
  const held = { username: "", secure: "" };
  // What was tapped and typed, in order.
  const events: Array<string> = [];
  let noticeShown = notice;
  const keys: Array<{ readonly value: ReadonlyArray<string>; readonly frequency?: number }> = [];
  let focused: keyof typeof held | undefined;
  let signedIn = false;
  let usernameTypings = 0;
  const node = (type: string, id: string, label: string, value: string | null, y: number) => ({
    type,
    label,
    value,
    name: id,
    rawIdentifier: id,
    isVisible: "1",
    isEnabled: "1",
    rect: { x: 20, y, width: 360, height: 44 },
  });
  const whole = { x: 0, y: 0, width: 402, height: 874 };
  const fields = () => [
    node("StaticText", "title", "Sign in to Live Fixture", null, 100),
    node("TextField", "sign-in-username", "Username", held.username || null, 200),
    node("SecureTextField", "sign-in-password", "Password", "•".repeat(held.secure.length), 300),
    node("Button", "sign-in-submit", "Sign in", null, 400),
    ...(noticeShown
      ? [
          {
            ...node(
              "Other",
              "logbox",
              "!, Fixture logged error: the price feed is unavailable",
              null,
              0,
            ),
            rect: { x: 10, y: 780, width: 382, height: 48 },
          },
        ]
      : []),
  ];
  const source = () =>
    JSON.stringify({
      value: {
        ...node("Application", "app", "Live Fixture", null, 0),
        rect: whole,
        children: [
          {
            ...node("Window", "window", "", null, 0),
            rect: whole,
            children: signedIn ? [node("StaticText", "home", "Signed in", null, 100)] : fields(),
          },
        ],
      },
    });
  const device = scriptedDevice({
    front: () => APP(source()),
    sent: (path, body) => {
      if (path.endsWith("/wda/tap")) {
        const { x, y } = body as { readonly x: number; readonly y: number };
        events.push(`tap ${x},${y}`);
        // The notice's close button is at its right end.
        if (noticeShown && y === 804 && x === 370) noticeShown = false;
        focused = y === 222 ? "username" : y === 322 ? "secure" : undefined;
        if (y === 422) signedIn = true;
      }
      if (path.endsWith("/wda/keys") && focused !== undefined) {
        const sent = body as (typeof keys)[number];
        keys.push(sent);
        events.push("keys");
        const [erase = "", text = ""] = sent.value;
        const landed =
          focused === "username" && usernameTypings++ < drops
            ? text.slice(0, 1) + text.slice(2)
            : text;
        held[focused] = held[focused].slice(0, held[focused].length - erase.length) + landed;
      }
    },
  });
  return { device, keys, events };
};

it.effect("types a sign-in field again, erased and slowly, when a key drops (issue 13)", () =>
  Effect.gen(function* () {
    const phrase = ["fixture", "phrase", "4711"].join("-");
    const signingIn = (drops: number) => {
      const { device, keys } = signInDevice(drops);
      return device
        .session(null, {
          signIn: {
            screen: {
              usernameField: { id: "sign-in-username" },
              secureField: { id: "sign-in-password" },
              submitButton: { id: "sign-in-submit" },
              signedIn: { texts: ["Signed in"] },
            },
            credentials: { username: "fixture-tester", password: phrase },
          },
        })
        .pipe(Effect.map((observation) => ({ observation, keys })));
    };

    const retried = yield* signingIn(1);
    assert.isUndefined(retried.observation.setupBlocked);
    assert.include(retried.observation.visibleTexts, "Signed in");
    // The retry deletes what landed, then types at 10 keys a second.
    assert.deepStrictEqual(
      retried.keys.map(({ value, frequency }) => [value[0], value[1], frequency]),
      [
        ["", "fixture-tester", undefined],
        ["\b".repeat("fxture-tester".length), "fixture-tester", 10],
        ["", phrase, undefined],
      ],
    );

    const dropped = yield* signingIn(2);
    assert.include(
      dropped.observation.setupBlocked,
      "Sign-in failed: the typed username didn't land in the username field id sign-in-username (WebDriverAgent dropped or changed characters), even when typed again more slowly",
    );
    assert.notInclude(dropped.observation.setupBlocked, "fxture-tester");
    assert.notInclude(dropped.observation.setupBlocked, "refused the account");
    assert.strictEqual(dropped.keys.length, 2);
  }),
);

it.effect(
  "closes a LogBox notice before it signs in, and keeps it as evidence (issue 13, #30)",
  () =>
    Effect.gen(function* () {
      const { device, events } = signInDevice(0, true);
      const observation = yield* device.session(null, {
        signIn: {
          screen: {
            usernameField: { id: "sign-in-username" },
            secureField: { id: "sign-in-password" },
            submitButton: { id: "sign-in-submit" },
            signedIn: { texts: ["Signed in"] },
          },
          credentials: {
            username: "fixture-tester",
            password: ["fixture", "phrase", "4711"].join("-"),
          },
        },
      });
      assert.isUndefined(observation.setupBlocked);
      assert.include(observation.visibleTexts, "Signed in");
      // The notice's close button is tapped before the first field is.
      assert.strictEqual(events[0], "tap 370,804");
      assert.strictEqual(events[1], "tap 200,222");
      assert.deepStrictEqual(observation.logBoxDismissed, [
        'notice "Fixture logged error: the price feed is unavailable"',
      ]);
    }),
);

it.effect("reads the screen only once the launched app is in front and settled (E6)", () =>
  Effect.gen(function* () {
    // SpringBoard first, as on every real launch, then the app's screen.
    const settles = scriptedDevice({
      front: ({ reads }) =>
        reads < 2
          ? SPRINGBOARD_WITH(fixture("wda-open-url-prompt.source.json"))
          : APP(fixture("wda-home.source.json")),
    });
    const settled = yield* settles.session(null);
    assert.isUndefined(settled.unboundScreen);
    assert.isUndefined(settled.unsettled);
    assert.strictEqual(settled.foregroundBundleId, BUNDLE_ID);
    assert.include(settled.visibleTexts, "Item number 3");
    // Two matching reads of the app's screen before launch returns.
    const launchEnds = settles.calls.indexOf("GET /screenshot");
    assert.isAtLeast(
      settles.calls.slice(0, launchEnds).filter((call) => call === "GET /source?format=json")
        .length,
      4,
    );

    // A system prompt that never goes: the screen is not checked, and the reason names it.
    const prompted = yield* scriptedDevice({
      front: () => SPRINGBOARD_WITH(fixture("wda-location-prompt.source.json")),
    }).session(null);
    assert.strictEqual(prompted.foregroundBundleId, "com.apple.springboard");
    assert.include(
      prompted.unsettled,
      'com.apple.springboard was in front, showing "Allow “Live Fixture” to use your location?"',
    );
    // Not the misleading "another simulator or another launch" (E6).
    assert.isUndefined(prompted.unboundScreen);

    // A screen that keeps changing is judged as last read, and says so.
    const moving = yield* scriptedDevice({
      front: ({ reads }) =>
        APP(reads % 2 === 0 ? fixture("wda-home.source.json") : fixture("wda-form.source.json")),
    }).session(null);
    assert.include(moving.unsettled, "still changing");
    assert.isUndefined(moving.unboundScreen);
  }),
);

it.effect(
  "opens the launch URL into the settled app and answers only its own prompt (E7, F1)",
  () =>
    Effect.gen(function* () {
      const home = fixture("wda-home.source.json");
      const media = fixture("wda-media.source.json");
      const prompt = fixture("wda-open-url-prompt.source.json");
      const opens = scriptedDevice({
        front: ({ urlSent, tapped }) =>
          !urlSent ? APP(home) : !tapped ? SPRINGBOARD_WITH(prompt) : APP(media),
      });
      const landed = yield* opens.session("factoryapp://media");
      assert.isUndefined(landed.unboundScreen);
      assert.isUndefined(landed.unsettled);
      assert.include(landed.visibleTexts, "Media");
      // The URL goes to the app only after its first screen settled.
      const sent = opens.calls.indexOf("openurl");
      assert.isAtLeast(
        opens.calls.slice(0, sent).filter((call) => call === "GET /source?format=json").length,
        2,
      );
      // "Open" sits at {{205, 450}, {140, 48}} on the real prompt.
      assert.deepStrictEqual(opens.taps, [{ x: 275, y: 474 }]);
      assert.include(opens.calls, "DELETE /session/S-1");

      // Any other system alert after the URL is never tapped, and nothing is checked.
      const other = scriptedDevice({
        front: ({ urlSent }) =>
          urlSent ? SPRINGBOARD_WITH(fixture("wda-location-prompt.source.json")) : APP(home),
      });
      const blocked = yield* other.session("factoryapp://media");
      assert.deepStrictEqual(other.taps, []);
      assert.include(
        blocked.unboundScreen,
        "The launch URL factoryapp://media did not open within 0.02 s",
      );
      assert.include(blocked.unboundScreen, 'showing "Allow');

      // An app that never came forward is not sent the URL at all.
      const never = scriptedDevice({
        front: () => SPRINGBOARD_WITH(fixture("wda-location-prompt.source.json")),
      });
      const unsent = yield* never.session("factoryapp://media");
      assert.notInclude(never.calls, "openurl");
      assert.include(unsent.unboundScreen, "was not sent, because the app never came to the front");
    }),
);

it.effect("judges a launch URL that opens the screen already shown, and says so", () =>
  Effect.gen(function* () {
    const home = fixture("wda-home.source.json");
    const form = fixture("wda-form.source.json");

    // livefixture://home on the home screen: the app stays in front and settled, unchanged.
    const same = scriptedDevice({ front: () => APP(home) });
    const unchanged = yield* same.session("livefixture://home");
    assert.include(same.calls, "openurl");
    assert.isUndefined(unchanged.unboundScreen);
    assert.strictEqual(
      unchanged.unsettled,
      "The launch URL did not change the screen within 0.02 s; the screen was judged as shown.",
    );
    assert.include(unchanged.visibleTexts, "Item list");

    // A screen that changes late but within the wait is judged as the new screen (E7).
    let sentAt: number | null = null;
    const late = yield* scriptedDevice({
      front: ({ urlSent, reads }) => {
        if (urlSent) sentAt ??= reads;
        return APP(sentAt !== null && reads - sentAt >= 12 ? form : home);
      },
    }).session("livefixture://form");
    assert.isUndefined(late.unboundScreen);
    assert.isUndefined(late.unsettled);
    assert.include(late.visibleTexts, "Save item");
    assert.notInclude(late.visibleTexts, "Item list");

    // SpringBoard in front when the wait ends: not judged.
    let sentAtSpring: number | null = null;
    const sprung = yield* scriptedDevice({
      front: ({ urlSent, reads }) => {
        if (urlSent) sentAtSpring ??= reads;
        return sentAtSpring !== null && reads - sentAtSpring >= 12
          ? SPRINGBOARD_WITH(fixture("wda-location-prompt.source.json"))
          : APP(home);
      },
    }).session("livefixture://home");
    assert.include(sprung.unboundScreen, "did not open within 0.02 s");
    assert.include(sprung.unboundScreen, 'showing "Allow');

    // An alert up in the unchanged app: not judged, and the reason names it.
    const alerted = yield* scriptedDevice({
      front: () => APP(fixture("wda-inapp-alert.source.json")),
    }).session("livefixture://actions");
    assert.include(alerted.unboundScreen, "did not open within 0.02 s");
    assert.include(alerted.unboundScreen, '"Fixture alert"');

    // An unchanged screen that never held for two reads in a row: not judged, though the app
    // is in front at the last read.
    let sentAtFlicker: number | null = null;
    const flicker = yield* scriptedDevice({
      front: ({ urlSent, reads }) => {
        if (urlSent) sentAtFlicker ??= reads;
        return sentAtFlicker !== null && (reads - sentAtFlicker) % 2 === 0
          ? SPRINGBOARD_WITH(home)
          : APP(home);
      },
    }).session("livefixture://home");
    assert.include(
      flicker.unboundScreen,
      "did not open within 0.02 s: the app's screen did not settle after it was sent",
    );
  }),
);

it.effect("waits for the crash report once the app is gone, so the verdict names it (F7)", () =>
  Effect.gen(function* () {
    const gone = `PID\tStatus\tLabel\n-\t0\tUIKitApplication:${BUNDLE_ID}[84c8][rb-legacy]\n`;
    const crashed = yield* scriptedDevice({
      front: () => APP(fixture("wda-home.source.json")),
      launchctl: gone,
      // Before the screen, then after it: the report lands on the third scan after.
      scans: [[], [], [], ["LiveFixture-2026-12-14-203330.ips: EXC_BAD_ACCESS (SIGSEGV)"]],
    }).session(null);
    assert.isFalse(crashed.appProcessAlive);
    assert.deepStrictEqual(crashed.crashReports, [
      "LiveFixture-2026-12-14-203330.ips: EXC_BAD_ACCESS (SIGSEGV)",
    ]);

    // A running app is not waited on.
    const scans: Array<ReadonlyArray<string> | null> = [[], [], ["late.ips: EXC_CRASH"]];
    const running = yield* scriptedDevice({
      front: () => APP(fixture("wda-home.source.json")),
      scans,
    }).session(null);
    assert.deepStrictEqual(running.crashReports, []);
    assert.strictEqual(scans.length, 1);
  }),
);

it.effect("waits past the launch splash, and never judges one that does not go (issue 4)", () =>
  Effect.gen(function* () {
    const splash = fixture("wda-splash.source.json");
    const home = fixture("wda-home.source.json");
    // A splash holds still for many reads; the app's own screen comes after it.
    const slow = yield* scriptedDevice({
      front: ({ reads }) => APP(reads < 6 ? splash : home),
    }).session(null);
    assert.isUndefined(slow.starting);
    assert.isUndefined(slow.unsettled);
    assert.include(slow.visibleTexts, "Item list");

    const stuck = yield* scriptedDevice({ front: () => APP(splash) }).session(null);
    assert.include(
      stuck.starting,
      'The app was still starting 0.02 s after launch: the screen showed only "Live Fixture"',
    );
    assert.isUndefined(stuck.unsettled);

    const rect = { x: 0, y: 0, width: 390, height: 844 };
    const loading = JSON.stringify({
      value: {
        type: "XCUIElementTypeApplication",
        rect,
        children: [
          {
            type: "XCUIElementTypeStaticText",
            label: "Item notes",
            rect: { x: 20, y: 150, width: 200, height: 50 },
          },
          {
            type: "XCUIElementTypeOther",
            rect,
            children: [
              {
                type: "XCUIElementTypeActivityIndicator",
                rect: { x: 180, y: 400, width: 30, height: 30 },
              },
            ],
          },
        ],
      },
    });
    const cleared = yield* scriptedDevice({
      front: ({ reads }) => APP(reads < 5 ? loading : home),
    }).session(null);
    assert.include(cleared.visibleTexts, "Item list");

    // A readiness marker: a steady screen without it is still starting.
    const form = fixture("wda-form.source.json");
    const marked = yield* scriptedDevice({
      front: ({ reads }) => APP(reads < 6 ? form : home),
    }).session(null, { readyMarker: { texts: ["Item list"] } });
    assert.isUndefined(marked.starting);
    assert.include(marked.visibleTexts, "Item list");
    const unmarked = yield* scriptedDevice({ front: () => APP(form) }).session(null, {
      readyMarker: { texts: ["Item list"] },
    });
    assert.include(
      unmarked.starting,
      'its readiness marker "Item list" never appeared; the app showed: "Add an item"',
    );
  }),
);

it.effect("taps a preset's setup step while its element shows, within its tries (issue 11)", () =>
  Effect.gen(function* () {
    const modal = fixture("wda-modal.source.json");
    const home = fixture("wda-home.source.json");
    const dismissed = scriptedDevice({ front: ({ tapped }) => APP(tapped ? home : modal) });
    const after = yield* dismissed.session(null, {
      setupSteps: [{ tap: { text: "Close modal" }, maxTries: 2 }],
    });
    assert.strictEqual(dismissed.taps.length, 1);
    assert.include(after.visibleTexts, "Item list");
    assert.isUndefined(after.unsettled);

    // Never goes: tapped as many times as allowed, and the read says so.
    const stubborn = scriptedDevice({ front: () => APP(modal) });
    const kept = yield* stubborn.session(null, {
      setupSteps: [{ tap: { text: "Close modal" }, maxTries: 2 }],
    });
    assert.strictEqual(stubborn.taps.length, 2);
    assert.include(
      kept.unsettled,
      'The setup step that taps "Close modal" still found it after 2 tries.',
    );

    // Not on screen: nothing is tapped, and the read says what the screen showed instead.
    const absent = scriptedDevice({ front: () => APP(home) });
    const missed = yield* absent.session(null, {
      setupSteps: [{ tap: { text: "Close modal" }, waitMs: 20 }],
    });
    assert.strictEqual(absent.taps.length, 0);
    assert.match(
      missed.unsettled ?? "",
      /The setup step that taps "Close modal" never saw it within 0\.02 s; the app showed: "[^"]+"/,
    );
  }),
);

it.effect("waits for a setup step's element that appears after launch (#51, #53)", () =>
  Effect.gen(function* () {
    // The update prompt appears a moment after the launch screen has settled.
    const late = () =>
      scriptedDevice({
        front: ({ reads, tapped }) =>
          APP(tapped || reads < 12 ? updatePromptTree("Later") : updatePromptTree()),
      });
    const waited = late();
    const after = yield* waited.session(null, {
      setupSteps: [{ tap: { text: "close" }, waitMs: 200 }],
    });
    assert.strictEqual(waited.taps.length, 1);
    assert.deepStrictEqual(waited.taps[0], { x: 364, y: 82 });
    assert.notInclude(after.unsettled ?? "", "never saw it");

    // Without the wait, the same screen is read once and the step misses it, saying so.
    const hurried = late();
    const missed = yield* hurried.session(null, {
      setupSteps: [{ tap: { text: "close" }, waitMs: 0 }],
    });
    assert.strictEqual(hurried.taps.length, 0);
    assert.include(
      missed.unsettled,
      'The setup step that taps "close" never saw it within 0 s; the app showed: "Later", "A new version is available", "Update to keep using every feature.", "Update Now".',
    );
  }),
);

it.effect("never reads a system notification banner over the app as the app's screen (I4)", () =>
  Effect.gen(function* () {
    // Hand-made in WebDriverAgent's shape: a banner is SpringBoard's, never in the app's tree.
    const banner = JSON.stringify({
      value: {
        type: "Application",
        label: " ",
        isVisible: "1",
        rect: { x: 0, y: 0, width: 402, height: 874 },
        children: [
          {
            type: "Window",
            isVisible: "1",
            rect: { x: 0, y: 0, width: 402, height: 874 },
            children: [
              {
                type: "Other",
                label: "Messages, now, Your order has shipped",
                isVisible: "1",
                rect: { x: 8, y: 54, width: 386, height: 72 },
              },
            ],
          },
        ],
      },
    });
    const read = yield* scriptedDevice({
      front: ({ reads }) =>
        reads < 2 ? APP(fixture("wda-home.source.json")) : SPRINGBOARD_WITH(banner),
    }).session(null);
    // SpringBoard in front is reported as such, so the plugin judges nothing on this read.
    assert.strictEqual(read.foregroundBundleId, "com.apple.springboard");
  }),
);

const inspectOnce = (driver: ReturnType<typeof makeDriver>, preset = makePreset()) =>
  Effect.gen(function* () {
    const session = yield* driver.openSession({ preset, timeoutMs: 5_000 });
    return yield* session.inspect({
      criterion: makeCriterion(),
      bundleId: BUNDLE_ID,
      launchUrl: null,
      login: { mode: "none" },
    });
  });

it.effect("gives a slow first boot its own budget, and one more try, before it blocks", () =>
  Effect.gen(function* () {
    const boots: Array<number> = [];
    let timeouts = 1;
    const driver = makeDriver({
      execCommand: async (_binary, args, options) => {
        if (args[1] !== "bootstatus") return { exitCode: 0, stdout: "", stderr: "" };
        boots.push(options.timeoutMs);
        return timeouts-- > 0
          ? { exitCode: 1, stdout: "", stderr: "Command failed: killed", timedOut: true }
          : { exitCode: 0, stdout: "", stderr: "" };
      },
      scanCrashReports: () => [],
    });

    // The general command timeout is not the boot budget, which defaults to 10 minutes.
    yield* driver.openSession({ preset: makePreset(), timeoutMs: 5_000 });
    assert.deepStrictEqual(boots, [600_000, 600_000]);

    boots.length = 0;
    timeouts = 2;
    const slow = yield* Effect.flip(
      driver.openSession({ preset: makePreset({ bootTimeoutMs: 120_000 }), timeoutMs: 5_000 }),
    );
    assert.deepStrictEqual(boots, [120_000, 120_000]);
    assert.include(slow.message, "did not finish booting in two tries of 120 s each");
    assert.include(slow.message, "bootTimeoutMs");

    // A boot that fails outright is not retried.
    boots.length = 0;
    const broken = makeDriver({
      execCommand: async (_binary, args, options) => {
        if (args[1] === "bootstatus") boots.push(options.timeoutMs);
        return args[1] === "bootstatus"
          ? { exitCode: 149, stdout: "", stderr: "Unable to boot device in current state" }
          : { exitCode: 0, stdout: "", stderr: "" };
      },
      scanCrashReports: () => [],
    });
    const refused = yield* Effect.flip(
      broken.openSession({ preset: makePreset(), timeoutMs: 5_000 }),
    );
    assert.strictEqual(boots.length, 1);
    assert.include(refused.message, "Unable to boot device in current state");
  }),
);

it.effect("confirms the simulator exists, through the driver's own simctl, before any boot", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    let listing = { exitCode: 0, stdout: DEVICE_LIST, stderr: "" };
    const driver = makeSimctlIosSimulatorDriver({
      execCommand: async (binary, args) => {
        calls.push(`${binary} ${args.slice(0, 2).join(" ")}`);
        return args[1] === "list" ? listing : { exitCode: 0, stdout: "", stderr: "" };
      },
      scanCrashReports: () => [],
    });
    const xcrun = TrimmedNonEmptyString.make("/usr/bin/xcrun");
    const preset = makePreset({ toolPaths: { xcrun } });

    yield* driver.openSession({ preset, timeoutMs: 5_000 });
    assert.deepStrictEqual(calls.slice(0, 2), [
      "/usr/bin/xcrun simctl list",
      "/usr/bin/xcrun simctl bootstatus",
    ]);

    calls.length = 0;
    const other = makePreset({
      toolPaths: { xcrun },
      simulatorUdid: TrimmedNonEmptyString.make("99999999-8888-7777-6666-555555555555"),
    });
    const missing = yield* Effect.flip(driver.openSession({ preset: other, timeoutMs: 5_000 }));
    assert.include(missing.message, "99999999-8888-7777-6666-555555555555 was not found");
    assert.include(missing.message, "simctl list devices");
    assert.deepStrictEqual(calls, ["/usr/bin/xcrun simctl list"]);

    listing = { exitCode: 1, stdout: "", stderr: "CoreSimulatorService connection became invalid" };
    const unlisted = yield* Effect.flip(driver.openSession({ preset, timeoutMs: 5_000 }));
    assert.include(unlisted.message, "CoreSimulatorService connection became invalid");

    listing = { exitCode: 0, stdout: "== Devices ==", stderr: "" };
    const unreadable = yield* Effect.flip(driver.openSession({ preset, timeoutMs: 5_000 }));
    assert.include(unreadable.message, "could not be read");
  }),
);

it.effect("reads agent-device JSON after notes the inspector prints before it", () =>
  Effect.gen(function* () {
    const tree = JSON.stringify({
      nodes: [{ role: "StaticText", label: "Ready" }],
      screenshotBase64: Buffer.from(MINIMAL_PNG_BYTES).toString("base64"),
    });
    // argent 0.33 prints this note while a recording runs; 0.31 said "176s ago" (fixtures/).
    const note = fixture("argent-0.33.0-recording-note.txt").replace("5s ago", "2m 56s ago");
    for (const stdout of [
      `${note}\n${tree}`,
      `${note.replace("2m 56s ago", "176s ago")}\n${tree}`,
      `[agent-device] warning: something new\n\n${tree}\n`,
    ]) {
      const driver = makeDriver({
        execCommand: async (binary, args) =>
          binary === "agent-device" && args.includes("snapshot")
            ? { exitCode: 0, stdout, stderr: "" }
            : { exitCode: 0, stdout: "", stderr: "" },
        axBridge: { kind: "agent_device" },
        crashSettleMs: 0,
        scanCrashReports: () => [],
      });
      const observed = yield* inspectOnce(driver);
      assert.deepStrictEqual([...observed.visibleTexts], ["Ready"]);
    }
  }),
);

it.effect("blocks, never judges, a tree with no readable shape or no text", () =>
  Effect.gen(function* () {
    const unreadable = [
      // argent 0.33 `run describe --json`: a text description, no node list (fixtures/).
      ["argent", fixture("argent-0.33.0-describe-springboard.json"), "text description"],
      ["argent", fixture("argent-0.33.0-describe-settings.json"), "text description"],
      [
        "agent-device",
        JSON.stringify({ screen: "Home", elements: [{ text: "Ready" }] }),
        "no node list",
      ],
      [
        "agent-device",
        JSON.stringify({ nodes: [{ role: "Other" }, { kind: "Group", children: [{}] }] }),
        "no element has any text",
      ],
    ] as const;
    for (const [kind, stdout, why] of unreadable) {
      const driver = makeDriver({
        execCommand: async (binary, args) =>
          args.includes("--version")
            ? { exitCode: 0, stdout: kind === "argent" ? "0.33.0\n" : "", stderr: "" }
            : args[0] === "simctl"
              ? { exitCode: 0, stdout: "", stderr: "" }
              : { exitCode: 0, stdout, stderr: "" },
        ...(kind === "agent-device" ? { axBridge: { kind: "agent_device" as const } } : {}),
        crashSettleMs: 0,
        scanCrashReports: () => [],
      });
      const preset =
        kind === "argent"
          ? makePreset({ toolPaths: { argent: TrimmedNonEmptyString.make("argent") } })
          : makePreset();
      const error = yield* Effect.flip(inspectOnce(driver, preset));
      assert.strictEqual(error.reason, "driver_unavailable", stdout);
      assert.include(error.message, why);
      assert.include(error.message, "nothing on it was judged");
      if (kind === "argent") assert.include(error.message, "argent 0.33.0");
    }

    // WebDriverAgent answering valid JSON in a shape it never uses.
    for (const source of [{ value: "ok" }, { value: { type: "XCUIElementTypeOther" } }]) {
      const driver = makeDriver({
        axBridge: { kind: "wda", wdaUrl: "http://127.0.0.1:8100" },
        crashSettleMs: 0,
        scanCrashReports: () => [],
        fetchHttp: async (url) =>
          url.endsWith("/status")
            ? { status: 200, body: fixture("wda-status.json") }
            : url.endsWith("/wda/activeAppInfo")
              ? { status: 200, body: JSON.stringify({ value: { bundleId: BUNDLE_ID } }) }
              : url.endsWith("/screenshot")
                ? {
                    status: 200,
                    body: JSON.stringify({
                      value: Buffer.from(MINIMAL_PNG_BYTES).toString("base64"),
                    }),
                  }
                : { status: 200, body: JSON.stringify(source) },
      });
      const error = yield* Effect.flip(inspectOnce(driver));
      assert.strictEqual(error.reason, "driver_unavailable");
      assert.include(error.message, "WebDriverAgent 16.15.3");
      assert.include(error.message, "nothing on it was judged");
    }
  }),
);

it.effect("records the inspector and its version, and warns outside the tested range", () =>
  Effect.gen(function* () {
    const status = (version: string) => {
      const real = JSON.parse(fixture("wda-status.json"));
      return JSON.stringify({
        ...real,
        value: { ...real.value, build: { ...real.value.build, version } },
      });
    };
    const read = (statusBody: string) =>
      inspectOnce(
        makeDriver({
          axBridge: { kind: "wda", wdaUrl: "http://127.0.0.1:8100" },
          crashSettleMs: 0,
          scanCrashReports: () => [],
          fetchHttp: async (url) =>
            url.endsWith("/status")
              ? { status: 200, body: statusBody }
              : url.endsWith("/screenshot")
                ? {
                    status: 200,
                    body: JSON.stringify({
                      value: Buffer.from(MINIMAL_PNG_BYTES).toString("base64"),
                    }),
                  }
                : url.endsWith("/wda/activeAppInfo")
                  ? { status: 200, body: JSON.stringify({ value: { bundleId: BUNDLE_ID } }) }
                  : { status: 200, body: fixture("wda-home.source.json") },
        }),
      );

    const tested = yield* read(fixture("wda-status.json"));
    assert.deepStrictEqual(tested.inspector, { name: "WebDriverAgent", version: "16.15.3" });

    const newer = yield* read(status("17.0.0"));
    assert.strictEqual(newer.inspector?.version, "17.0.0");
    assert.include(newer.inspector?.warning, "outside the tested range (16.x)");
    // A warning, never a refusal: the screen is still read.
    assert.isAbove(newer.visibleTexts.length, 0);

    const silent = yield* read("{}");
    assert.isNull(silent.inspector?.version);
    assert.include(silent.inspector?.warning, "did not report its version");

    const agentDevice = yield* inspectOnce(
      makeDriver({
        execCommand: async (binary, args) =>
          binary !== "agent-device"
            ? { exitCode: 0, stdout: "", stderr: "" }
            : args.includes("--version")
              ? { exitCode: 0, stdout: "agent-device 1.4.2\n", stderr: "" }
              : {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    nodes: [{ role: "StaticText", label: "Ready" }],
                    screenshotBase64: Buffer.from(MINIMAL_PNG_BYTES).toString("base64"),
                  }),
                  stderr: "",
                },
        axBridge: { kind: "agent_device" },
        crashSettleMs: 0,
        scanCrashReports: () => [],
      }),
    );
    assert.strictEqual(agentDevice.inspector?.name, "agent-device");
    assert.strictEqual(agentDevice.inspector?.version, "1.4.2");
    assert.include(agentDevice.inspector?.warning, "no captured output");
  }),
);
