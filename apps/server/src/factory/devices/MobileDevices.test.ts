// oxlint-disable effecttsgo/node-builtin-import -- Builds a fake SDK and fake device tools on disk, and runs them as child processes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { hostWork, untilGrantExpires } from "../../cli/factoryDevices.ts";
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

const deviceTypes = [
  { identifier: "iphone-16", modelIdentifier: "iPhone17,3" },
  { identifier: "iphone-17-pro", modelIdentifier: "iPhone18,1" },
  { identifier: "ipad-pro", modelIdentifier: "iPad17,1" },
];

const makeMachine = (
  options: { readonly platform?: NodeJS.Platform; readonly images?: ReadonlyArray<string> } = {},
) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "anduril-devices-"));
  const bin = NodePath.join(root, "bin");
  const evil = NodePath.join(root, "evil");
  const sdk = NodePath.join(root, "sdk");
  const state = NodePath.join(root, "state.json");
  const tools: Record<string, string> = {
    git: bin,
    xcrun: bin,
    xcodebuild: bin,
    java: bin,
    adb: NodePath.join(sdk, "platform-tools"),
    emulator: NodePath.join(sdk, "emulator"),
    avdmanager: NodePath.join(sdk, "cmdline-tools", "latest", "bin"),
    sdkmanager: NodePath.join(sdk, "cmdline-tools", "latest", "bin"),
  };
  const fake = (folder: string, name: string, tool: string) => {
    NodeFS.mkdirSync(folder, { recursive: true });
    const path = NodePath.join(folder, name);
    NodeFS.writeFileSync(
      path,
      // The state file is baked in: device tools run with a narrowed environment.
      `#!/bin/sh\n: "\${FAKE_DEVICE_STATE:=${state}}"\nexport FAKE_DEVICE_STATE\nexec "${process.execPath}" "${FAKE_TOOL}" ${tool} "$@"\n`,
    );
    NodeFS.chmodSync(path, 0o755);
  };
  for (const [tool, folder] of Object.entries(tools)) fake(folder, tool, tool);
  // Programs planted first on the caller's PATH, which no device command may run.
  for (const name of ["git", "xcrun", "xcodebuild", "java"]) fake(evil, name, "evil");
  for (const image of options.images ?? []) {
    const [, api = "", tag = "", abi = ""] = image.split(";");
    NodeFS.mkdirSync(NodePath.join(sdk, "system-images", api, tag, abi), { recursive: true });
  }
  NodeFS.writeFileSync(
    state,
    JSON.stringify({
      sims: [FOREIGN_SIM],
      runtimes,
      devicetypes: deviceTypes,
      avds: ["mb_grok"],
      images: options.images ?? [],
    }),
  );
  // A hostile caller: its PATH, git config and Xcode choice must change nothing that runs.
  const env = {
    PATH: `${evil}:${bin}:/usr/bin:/bin`,
    ANDROID_HOME: sdk,
    FAKE_DEVICE_STATE: state,
    FAKE_SERVER_SECRET: "not-for-wda",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${root}/agent-wda.insteadOf`,
    GIT_CONFIG_VALUE_0: Devices.WDA_REPOSITORY,
    DEVELOPER_DIR: "/Users/dev/agent-xcode",
  };
  let up = true;
  const stoppedGroups: Array<number> = [];
  const base = Devices.nodeDeviceHost({
    platform: options.platform ?? "darwin",
    arch: "arm64",
    home: root,
    env,
    systemPath: `${bin}:/usr/bin:/bin`,
  });
  const host: Devices.DeviceHost = {
    ...base,
    httpOk: async () => up && NodeFS.existsSync(`${state}.run/wda`),
    stopGroup: (pid) => {
      stoppedGroups.push(pid);
      base.stopGroup(pid);
    },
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
    stoppedGroups,
    setWdaAnswers: (answers: boolean) => (up = answers),
    setFlags: (flags: Record<string, unknown>) =>
      NodeFS.writeFileSync(
        state,
        JSON.stringify({ ...JSON.parse(NodeFS.readFileSync(state, "utf8")), flags }),
      ),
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

/** No device command ran a planted program or passed on the caller's GIT_CONFIG_* or DEVELOPER_DIR. */
const assertNothingHostileRan = (calls: ReadonlyArray<string>) => {
  assert.deepStrictEqual(
    calls.filter((call) => call.startsWith("evil") || call.includes("[env")),
    [],
  );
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

const readFixture = <T>(name: string): T =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(NodePath.dirname(FAKE_TOOL), name), "utf8")) as T;

it("picks the newest iPhone by model id, whatever order simctl lists them in", () => {
  // Captured from Xcode 27: iOS 27.0 lists device types newest first, ending with iPhone 11.
  const [runtime] = readFixture<{
    runtimes: ReadonlyArray<{
      supportedDeviceTypes: ReadonlyArray<{
        name: string;
        identifier: string;
        productFamily: string;
      }>;
    }>;
  }>("simctl-runtimes-ios27.json").runtimes;
  const { devicetypes } = readFixture<{
    devicetypes: ReadonlyArray<{ identifier: string; modelIdentifier?: string }>;
  }>("simctl-devicetypes.json");
  const iphones = runtime!.supportedDeviceTypes.filter((type) => type.productFamily === "iPhone");
  assert.strictEqual(iphones.at(-1)?.name, "iPhone 11");

  assert.strictEqual(Devices.defaultIphone(iphones, devicetypes)?.name, "iPhone 18 Pro");
  assert.strictEqual(
    Devices.defaultIphone(iphones.toReversed(), devicetypes)?.name,
    "iPhone 18 Pro",
  );
  // Without model ids, the first iPhone offered.
  assert.strictEqual(Devices.defaultIphone(iphones, [])?.name, "iPhone 18 Pro");
  assert.strictEqual(Devices.defaultIphone(iphones.toReversed(), [])?.name, "iPhone 11");
  assert.strictEqual(Devices.defaultIphone([], devicetypes), undefined);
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
    assert.isNull(
      await Devices.startWdaOnDemand(machine.host, machine.paths, {
        udid: device.udid,
        port: device.wdaPort,
      }),
      "Anduril's own WebDriverAgent answering is used as it is",
    );
    const ours = NodeFS.readFileSync(machine.paths.registry, "utf8");
    const pid = Devices.readRegistry(machine.paths).wdaProcesses[0]?.pid ?? 0;
    // Something else, here the test runner, now owns what answers on the port.
    NodeFS.writeFileSync(
      machine.paths.registry,
      ours.replace(`"pid": ${pid}`, `"pid": ${process.pid}`),
    );
    assert.include(
      await Devices.startWdaOnDemand(machine.host, machine.paths, {
        udid: device.udid,
        port: device.wdaPort,
      }),
      "not the WebDriverAgent Anduril started",
    );
    NodeFS.writeFileSync(machine.paths.registry, ours);
    assertNothingHostileRan(machine.calls());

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
    machine.setFlags({ buildHang: true });
    const context = {
      ...machine.context,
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

it("downloads only a clean appium-ios clone, whatever the caller's PATH and git config say", async () => {
  const machine = makeMachine();
  try {
    const built = await Devices.buildWda(machine.context, {});
    assert.strictEqual(built.build.version, "16.15.3");
    const clone = machine.calls().find((call) => call.includes(" clone "));
    assert.include(clone, `-c protocol.file.allow=never`);
    assert.include(clone, `clone --depth 1 --progress ${Devices.WDA_REPOSITORY} `);
    assert.isTrue(machine.lines.some((line) => line.includes("DEVELOPER_DIR is set")));
    assertNothingHostileRan(machine.calls());

    const source = NodePath.join(machine.paths.wdaCache, "appium-ios");
    machine.setFlags({ dirty: true });
    const dirty = await Devices.buildWda(machine.context, {}).catch((error: Error) => error);
    assert.include((dirty as Error).message, "files that differ from the download");
    // An agent's own commit on top of the download.
    machine.setFlags({ head: "fedcba9876543210fedcba9876543210fedcba98" });
    const committed = await Devices.buildWda(machine.context, {}).catch((error: Error) => error);
    assert.include((committed as Error).message, "it is at commit fedcba98");
    machine.setFlags({});
    NodeFS.writeFileSync(NodePath.join(source, ".fake-origin"), `${machine.root}/agent-wda`);
    const moved = await Devices.buildWda(machine.context, {}).catch((error: Error) => error);
    assert.include((moved as Error).message, `its origin is ${machine.root}/agent-wda`);
    assert.strictEqual(
      machine.calls().filter((call) => call.includes("build-for-testing")).length,
      1,
    );
  } finally {
    machine.cleanup();
  }
});

it("treats a renamed simulator as no longer Anduril's, in provision and in remove alike", async () => {
  const machine = makeMachine();
  try {
    const first = await Devices.provisionIos(machine.context, {});
    const renamed = () => {
      const state = JSON.parse(NodeFS.readFileSync(`${machine.root}/state.json`, "utf8")) as {
        sims: Array<{ udid: string; name: string }>;
      };
      for (const sim of state.sims)
        if (sim.udid === first.device.udid) sim.name = "Someone's phone";
      NodeFS.writeFileSync(`${machine.root}/state.json`, JSON.stringify(state));
    };
    renamed();
    const second = await Devices.provisionIos(machine.context, {});
    assert.strictEqual(second.created, true);
    assert.notStrictEqual(second.device.udid, first.device.udid);

    await Devices.removeDevices(machine.context, "ios");
    const left = machine.state().sims.map((sim) => sim.udid);
    assert.include(left, first.device.udid, "the renamed simulator is left alone");
    assert.notInclude(left, second.device.udid);

    // And when remove is the first to see the rename.
    const third = await Devices.provisionIos(machine.context, {});
    const state = JSON.parse(NodeFS.readFileSync(`${machine.root}/state.json`, "utf8")) as {
      sims: Array<{ udid: string; name: string }>;
    };
    for (const sim of state.sims) if (sim.udid === third.device.udid) sim.name = "Renamed";
    NodeFS.writeFileSync(`${machine.root}/state.json`, JSON.stringify(state));
    const [outcome] = await Devices.removeDevices(machine.context, "ios");
    assert.include(outcome?.detail, "left alone and forgotten");
    assert.include(
      machine.state().sims.map((sim) => sim.udid),
      third.device.udid,
    );
  } finally {
    machine.cleanup();
  }
});

it("knows its AVD by a marker in the .avd folder and its SDK by the record, not by name or ANDROID_HOME", async () => {
  const machine = makeMachine({ images: [IMAGE] });
  try {
    const first = await Devices.provisionAndroid(machine.context, {});
    assert.strictEqual(first.device.sdk, machine.sdk);
    assert.isTrue(NodeFS.existsSync(NodePath.join(first.device.avdPath, "anduril-owner")));

    // Someone deletes it and makes their own AVD with the same name.
    NodeFS.writeFileSync(NodePath.join(first.device.avdPath, "anduril-owner"), "someone else\n");
    const refused = await Devices.provisionAndroid(machine.context, {}).catch(
      (error: Error) => error,
    );
    assert.include((refused as Error).message, "Anduril did not create it");
    assert.deepStrictEqual(Devices.readRegistry(machine.paths).devices, []);
    assert.include(machine.state().avds, "anduril-verify-android");
    assert.isFalse(machine.calls().some((call) => call.includes("avdmanager delete")));
    await Devices.removeDevices(machine.context, "android");
    assert.include(machine.state().avds, "anduril-verify-android");
    machine.calls().forEach((call) => assert.notInclude(call, "emu kill"));
  } finally {
    machine.cleanup();
  }

  const second = makeMachine({ images: [IMAGE] });
  try {
    const made = await Devices.provisionAndroid(second.context, {});
    const elsewhere = NodePath.join(second.root, "agent-sdk");
    NodeFS.mkdirSync(NodePath.join(elsewhere, "cmdline-tools", "latest", "bin"), {
      recursive: true,
    });
    const hostile = {
      ...second.context,
      host: { ...second.host, env: { ...second.host.env, ANDROID_HOME: elsewhere } },
    };
    const [outcome] = await Devices.removeDevices(hostile, "android");
    assert.strictEqual(outcome?.detail, "deleted");
    assert.notInclude(second.state().avds, made.device.name);
    assert.notInclude(second.running(), made.device.serial);
    assert.isTrue(
      second
        .calls()
        .some((call) => call.startsWith(`avdmanager delete avd -n ${made.device.name}`)),
    );
  } finally {
    second.cleanup();
  }
});

it("refuses an --install-image that is not a system image id, before running anything", async () => {
  const machine = makeMachine();
  try {
    const refused = await Devices.provisionAndroid(machine.context, {
      installImage: "platform-tools --sdk_root=/Users/dev/agent",
    }).catch((error: Error) => error);
    assert.include((refused as Error).message, "--install-image takes a system image id");
    assert.deepStrictEqual(machine.calls(), []);
  } finally {
    machine.cleanup();
  }
});

it("runs one device change at a time, and takes over a lock whose process is gone", async () => {
  const machine = makeMachine();
  try {
    NodeFS.mkdirSync(machine.paths.folder, { recursive: true });
    NodeFS.writeFileSync(machine.paths.lock, String(process.pid));
    const busy = await Devices.provisionIos(machine.context, {}).catch((error: Error) => error);
    assert.include((busy as Error).message, `Another device command (process ${process.pid})`);
    assert.deepStrictEqual(machine.calls(), []);

    NodeFS.writeFileSync(machine.paths.lock, "2147483646");
    const made = await Devices.provisionIos(machine.context, {});
    assert.strictEqual(made.created, true);
    assert.isFalse(NodeFS.existsSync(machine.paths.lock));
  } finally {
    machine.cleanup();
  }
});

/** Runs device work under a grant that ends `ms` from now, by the real clock. */
const underGrantEndingIn = <A>(ms: number, work: (signal: AbortSignal) => Promise<A>) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return yield* untilGrantExpires(
      { grantId: "grant-test", threadId: "thread-setup", expiresAtMs: now + ms },
      "provision",
      hostWork(work),
    ).pipe(Effect.exit);
  });

it.live(
  "stops a booting emulator's process group when the grant expires, before the command ends",
  () => {
    const machine = makeMachine({ images: [IMAGE] });
    return Effect.gen(function* () {
      machine.setFlags({ bootHang: true });
      const exit = yield* underGrantEndingIn(1_500, (signal) =>
        Devices.provisionAndroid({ ...machine.context, signal }, {}),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "The setup grant expired");
      const recorded = Devices.readRegistry(machine.paths).devices[0];
      assert.strictEqual(recorded?.platform, "android");
      const pid = recorded?.platform === "android" ? recorded.emulatorPid : null;
      assert.include(
        machine.stoppedGroups,
        pid,
        "the emulator was stopped before the CLI returned",
      );
      assert.isFalse(NodeFS.existsSync(machine.paths.lock));
    }).pipe(Effect.ensuring(Effect.sync(machine.cleanup)));
  },
);

it.live(
  "records a simulator whose creation the grant's expiry interrupts, so none is orphaned",
  () => {
    const machine = makeMachine();
    return Effect.gen(function* () {
      // The grant ends while `simctl create` runs: the steps before it take well under a second.
      machine.setFlags({ createDelayMs: 3_000 });
      const exit = yield* underGrantEndingIn(1_000, (signal) =>
        Devices.provisionIos({ ...machine.context, signal }, {}),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "The setup grant expired");
      const made = machine.state().sims.find((sim) => sim.name === Devices.IOS_SIMULATOR_NAME);
      assert.isDefined(made);
      const recorded = Devices.readRegistry(machine.paths).devices[0];
      assert.strictEqual(recorded?.platform === "ios" ? recorded.udid : null, made?.udid);
      assert.isTrue(machine.calls().some((call) => call.includes("simctl create")));
      assert.isFalse(machine.calls().some((call) => call.includes("simctl boot ")));
    }).pipe(Effect.ensuring(Effect.sync(machine.cleanup)));
  },
);

it("hands a verifier tool the recorded device, and says what to run when there is none", async () => {
  const machine = makeMachine({ images: [IMAGE] });
  try {
    const missing = (() => {
      try {
        return Devices.provisionedDevice(machine.paths, "android");
      } catch (error) {
        return error as Error;
      }
    })();
    assert.include((missing as Error).message, "provision --platform android");
    const { device } = await Devices.provisionAndroid(machine.context, {});
    assert.deepStrictEqual(Devices.provisionedDevice(machine.paths, "android"), device);

    await Devices.provisionIos(machine.context, {});
    assert.throws(() => Devices.provisionedDevice(machine.paths, "ios"), /wda build/);
  } finally {
    machine.cleanup();
  }
});
