// oxlint-disable effecttsgo/node-builtin-import -- Builds a fake SDK and fake device tools on disk, and runs them as child processes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, it } from "@effect/vitest";

import * as Devices from "./MobileDevices.ts";

const FAKE_TOOL = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "fixtures",
  "fake-device-tool.mjs",
);
const IMAGE = "system-images;android-36;google_apis;arm64-v8a";
// Other people's devices; nothing Anduril does may change them.
const FOREIGN_SIM = {
  udid: "1111BBBB-0000-4000-8000-000000000001",
  name: "iPhone 18 Pro",
  state: "Booted",
};

const runtimes = [
  {
    identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
    name: "iOS 26.5",
    platform: "iOS",
    version: "26.5",
    isAvailable: true,
    supportedDeviceTypes: [{ name: "iPhone 16", identifier: "iphone-16", productFamily: "iPhone" }],
  },
  {
    identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-0",
    name: "iOS 27.0",
    platform: "iOS",
    version: "27.0",
    isAvailable: true,
    supportedDeviceTypes: [
      { name: "iPhone 16", identifier: "iphone-16", productFamily: "iPhone" },
      { name: "iPhone 17 Pro", identifier: "iphone-17-pro", productFamily: "iPhone" },
      { name: "iPad Pro", identifier: "ipad-pro", productFamily: "iPad" },
    ],
  },
];

const makeMachine = (
  options: { readonly platform?: NodeJS.Platform; readonly images?: ReadonlyArray<string> } = {},
) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "anduril-devices-"));
  const bin = NodePath.join(root, "bin");
  const sdk = NodePath.join(root, "sdk");
  const state = NodePath.join(root, "state.json");
  const tools: Record<string, string> = {
    xcrun: bin,
    xcodebuild: bin,
    java: bin,
    adb: NodePath.join(sdk, "platform-tools"),
    emulator: NodePath.join(sdk, "emulator"),
    avdmanager: NodePath.join(sdk, "cmdline-tools", "latest", "bin"),
    sdkmanager: NodePath.join(sdk, "cmdline-tools", "latest", "bin"),
  };
  for (const [tool, folder] of Object.entries(tools)) {
    NodeFS.mkdirSync(folder, { recursive: true });
    const path = NodePath.join(folder, tool);
    NodeFS.writeFileSync(
      path,
      // The state file is baked in too: WebDriverAgent starts with a narrowed environment.
      `#!/bin/sh\n: "\${FAKE_DEVICE_STATE:=${state}}"\nexport FAKE_DEVICE_STATE\nexec "${process.execPath}" "${FAKE_TOOL}" ${tool} "$@"\n`,
    );
    NodeFS.chmodSync(path, 0o755);
  }
  for (const image of options.images ?? []) {
    const [, api = "", tag = "", abi = ""] = image.split(";");
    NodeFS.mkdirSync(NodePath.join(sdk, "system-images", api, tag, abi), { recursive: true });
  }
  NodeFS.writeFileSync(
    state,
    JSON.stringify({
      sims: [FOREIGN_SIM],
      runtimes,
      avds: ["mb_grok"],
      images: options.images ?? [],
    }),
  );
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    ANDROID_HOME: sdk,
    FAKE_DEVICE_STATE: state,
    FAKE_SERVER_SECRET: "not-for-wda",
  };
  let up = true;
  const base = Devices.nodeDeviceHost({
    platform: options.platform ?? "darwin",
    arch: "arm64",
    home: root,
    env,
  });
  const host: Devices.DeviceHost = {
    ...base,
    httpOk: async () => up && NodeFS.existsSync(`${state}.run/wda`),
  };
  const paths = Devices.devicePaths(NodePath.join(root, "anduril"));
  const lines: Array<string> = [];
  const context: Devices.ProvisionContext = {
    host,
    paths,
    actor: "operator:test",
    cli: "anduril",
    progress: (line) => lines.push(line),
  };
  return {
    root,
    sdk,
    host,
    paths,
    context,
    lines,
    setWdaAnswers: (answers: boolean) => (up = answers),
    state: () =>
      JSON.parse(NodeFS.readFileSync(state, "utf8")) as {
        sims: ReadonlyArray<{ udid: string; name: string; state: string }>;
        avds: ReadonlyArray<string>;
        images: ReadonlyArray<string>;
      },
    calls: () =>
      NodeFS.existsSync(`${state}.calls`)
        ? NodeFS.readFileSync(`${state}.calls`, "utf8").trim().split("\n")
        : [],
    running: () => (NodeFS.existsSync(`${state}.run`) ? NodeFS.readdirSync(`${state}.run`) : []),
    audit: () =>
      NodeFS.readFileSync(paths.audit, "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { action: string }).action),
    cleanup: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
};

it("provisions one iOS simulator, reuses it, and removes only it", async () => {
  const machine = makeMachine();
  try {
    const first = await Devices.provisionIos(machine.context, {});
    assert.strictEqual(first.created, true);
    assert.strictEqual(first.device.name, Devices.IOS_SIMULATOR_NAME);
    assert.strictEqual(first.device.deviceType, "iPhone 17 Pro");
    assert.strictEqual(first.device.runtime, "iOS 27.0");
    assert.isTrue(first.device.wdaPort >= 8100 && first.device.wdaPort <= 8199);

    const again = await Devices.provisionIos(machine.context, {});
    assert.strictEqual(again.created, false);
    assert.strictEqual(again.device.udid, first.device.udid);
    assert.strictEqual(machine.calls().filter((call) => call.includes("simctl create")).length, 1);

    const outcomes = await Devices.removeDevices(machine.context, "all");
    assert.deepStrictEqual(
      outcomes.map((outcome) => [outcome.id, outcome.detail]),
      [[first.device.udid, "deleted"]],
    );
    assert.deepStrictEqual(machine.state().sims, [FOREIGN_SIM]);
    assert.deepStrictEqual(Devices.readRegistry(machine.paths).devices, []);
    assert.deepStrictEqual(machine.audit(), ["create_simulator", "delete_simulator"]);
    assert.deepStrictEqual(await Devices.removeDevices(machine.context, "all"), []);
  } finally {
    machine.cleanup();
  }
});

it("refuses a same-named simulator Anduril did not create, and never changes it", async () => {
  const machine = makeMachine();
  try {
    const made = await Devices.provisionIos(machine.context, {
      deviceType: "iPhone 16",
      runtime: "26.5",
    });
    assert.strictEqual(made.device.deviceType, "iPhone 16");
    // Anduril forgets it, as after a reinstall: the simulator is no longer provably its own.
    NodeFS.rmSync(machine.paths.registry);
    const refused = await Devices.provisionIos(machine.context, {}).catch((error: Error) => error);
    assert.instanceOf(refused, Devices.DeviceError);
    assert.include((refused as Error).message, "Anduril did not create it");
    assert.deepStrictEqual(await Devices.removeDevices(machine.context, "all"), []);
    assert.strictEqual(machine.state().sims.length, 2);
    assert.isFalse(machine.calls().some((call) => call.includes("simctl delete")));
  } finally {
    machine.cleanup();
  }
});

it("says plainly that iOS needs macOS on Linux, and checks KVM there", async () => {
  const machine = makeMachine({ platform: "linux", images: [IMAGE] });
  try {
    const refused = await Devices.provisionIos(machine.context, {}).catch((error: Error) => error);
    assert.include((refused as Error).message, "iOS verification needs macOS");
    const built = await Devices.buildWda(machine.context, {}).catch((error: Error) => error);
    assert.include((built as Error).message, "iOS verification needs macOS");
    const status = await Devices.deviceStatus(machine.host, machine.paths, "anduril");
    const ios = status.checks.filter((check) => check.platform === "ios");
    assert.deepStrictEqual(
      ios.map((check) => check.state),
      ["not_applicable"],
    );
    assert.isTrue(status.checks.some((check) => check.id === "kvm"));
    assert.isFalse(
      machine.calls().some((call) => call.startsWith("xcrun") || call.startsWith("xcodebuild")),
    );
  } finally {
    machine.cleanup();
  }
});

it("installs a system image only when asked, then provisions, reuses and removes the emulator", async () => {
  const machine = makeMachine();
  try {
    const refused = await Devices.provisionAndroid(machine.context, {}).catch(
      (error: Error) => error,
    );
    assert.include((refused as Error).message, `sdkmanager "${IMAGE}"`);
    assert.isFalse(machine.calls().some((call) => call.startsWith("sdkmanager")));

    const first = await Devices.provisionAndroid(machine.context, { installImage: IMAGE });
    assert.deepStrictEqual([first.created, first.started], [true, true]);
    assert.strictEqual(first.device.image, IMAGE);
    assert.match(first.device.serial, /^emulator-56\d\d$/);
    assert.include(machine.running(), first.device.serial);

    const again = await Devices.provisionAndroid(machine.context, {});
    assert.deepStrictEqual([again.created, again.started], [false, false]);
    assert.strictEqual(again.device.serial, first.device.serial);

    await Devices.removeDevices(machine.context, "android");
    assert.deepStrictEqual(machine.state().avds, ["mb_grok"]);
    assert.notInclude(machine.running(), first.device.serial);
    assert.deepStrictEqual(machine.audit(), [
      "install_system_image",
      "create_avd",
      "start_emulator",
      "delete_avd",
    ]);
  } finally {
    machine.cleanup();
  }
});

it("builds WebDriverAgent once, starts it only on Anduril's simulator, and stops it on remove", async () => {
  const machine = makeMachine();
  try {
    const source = NodePath.join(machine.root, "appium-ios", "packages", "webdriveragent");
    NodeFS.mkdirSync(NodePath.join(source, "WebDriverAgent.xcodeproj"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(source, "package.json"),
      JSON.stringify({ version: "16.15.3" }),
    );
    const built = await Devices.buildWda(machine.context, {
      source: NodePath.join(machine.root, "appium-ios"),
    });
    assert.strictEqual(built.reused, false);
    assert.strictEqual(built.build.version, "16.15.3");
    assert.isTrue(built.build.xctestrun.startsWith(machine.paths.wdaCache));
    const again = await Devices.buildWda(machine.context, { source });
    assert.strictEqual(again.reused, true);
    assert.strictEqual(
      machine.calls().filter((call) => call.includes("build-for-testing")).length,
      1,
    );

    let probed = 0;
    const counting = { ...machine.host, httpOk: async () => (probed++, false) };
    const notOurs = await Devices.startWdaOnDemand(counting, machine.paths, {
      udid: FOREIGN_SIM.udid,
      port: 8100,
    });
    assert.include(notOurs, "not the one Anduril created");
    assert.strictEqual(probed, 0, "a simulator Anduril did not create gets no request at all");

    const { device } = await Devices.provisionIos(machine.context, {});
    const recorded = NodeFS.readFileSync(machine.paths.registry, "utf8");
    const planted = NodePath.join(machine.root, "planted.xctestrun");
    NodeFS.writeFileSync(planted, "<plist/>");
    NodeFS.writeFileSync(machine.paths.registry, recorded.replace(built.build.xctestrun, planted));
    const outside = await Devices.startWdaOnDemand(machine.host, machine.paths, {
      udid: device.udid,
      port: device.wdaPort,
    });
    assert.include(outside, "outside Anduril's cache");
    assert.notInclude(machine.running(), "wda");
    NodeFS.writeFileSync(machine.paths.registry, recorded);

    const started = await Devices.startWdaOnDemand(machine.host, machine.paths, {
      udid: device.udid,
      port: device.wdaPort,
    });
    assert.isNull(started);
    assert.include(machine.running(), "wda");
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(machine.root, "state.json.run", "wda"), "utf8"),
      String(device.wdaPort),
      "WebDriverAgent gets the port, and none of the server's other variables",
    );
    assert.strictEqual(Devices.readRegistry(machine.paths).wdaProcesses.length, 1);

    await Devices.removeDevices(machine.context, "ios");
    assert.deepStrictEqual(Devices.readRegistry(machine.paths).wdaProcesses, []);
    assert.include(machine.audit(), "stop_wda");
  } finally {
    machine.cleanup();
  }
});

it("leaves no partial WebDriverAgent build when the build is stopped", async () => {
  const machine = makeMachine();
  try {
    const source = NodePath.join(machine.root, "wda");
    NodeFS.mkdirSync(NodePath.join(source, "WebDriverAgent.xcodeproj"), { recursive: true });
    const abort = new AbortController();
    const host = { ...machine.host, env: { ...machine.host.env, FAKE_BUILD_HANG: "1" } };
    const context = {
      ...machine.context,
      host: { ...host, exec: Devices.nodeDeviceHost(host).exec },
      signal: abort.signal,
      progress: (line: string) => {
        if (line.includes("press Ctrl-C")) queueMicrotask(() => abort.abort());
      },
    };
    const stopped = await Devices.buildWda(context, { source }).catch((error: Error) => error);
    assert.include((stopped as Error).message, "Stopped while building WebDriverAgent");
    const builds = NodePath.join(machine.paths.wdaCache, "builds");
    assert.deepStrictEqual(NodeFS.existsSync(builds) ? NodeFS.readdirSync(builds) : [], []);
    assert.isNull(Devices.readRegistry(machine.paths).wda);
  } finally {
    machine.cleanup();
  }
});
