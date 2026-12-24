#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-timers, effecttsgo/global-fetch -- A manual host-side check that creates and drives real devices.
/**
 * Runs the production mobile verifier against devices this script creates, and prints what it
 * said against what a correct verifier says. Run by hand; never part of tests or CI.
 * See mobile-live-check/README.md.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { VerifierRunInput, type VerifierRunOutput } from "@t3tools/contracts/factoryPlugins";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { devicePaths, provisionedDevice } from "../src/factory/devices/MobileDevices.ts";
import { androidSdkFolder } from "../src/factory/plugins/verifiers/MobileBuild.ts";
import { makeProductionVerifierRunners } from "../src/factory/plugins/verifiers/VerifierRunnerFactory.ts";
import {
  makeFakeB2Layer,
  makeFakeVerdictPort,
} from "../src/factory/verification/fakes/FakeVerificationPorts.ts";
import { SCENARIOS, type Platform, type Scenario } from "./mobile-live-check/scenarios.ts";

const HERE = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const REPO_ROOT = NodePath.resolve(HERE, "../../..");
const FIXTURE = NodePath.join(HERE, "mobile-live-check", "fixture");
const BUNDLE_ID = "dev.anduril.livefixture";
const HOST = Effect.runSync(
  Effect.gen(function* () {
    return {
      platform: yield* HostProcess.Platform,
      arch: yield* HostProcess.Architecture,
      home: yield* HostProcess.HomeDirectory,
    };
  }),
);

const { values: flags } = NodeUtil.parseArgs({
  options: {
    platform: { type: "string", default: "both" },
    "keep-devices": { type: "boolean", default: false },
    "device-base-dir": { type: "string" },
    scenario: { type: "string", multiple: true },
    wda: { type: "string" },
    "tool-cache": {
      type: "string",
      default: NodePath.join(NodeOS.tmpdir(), "anduril-mobile-live-check-cache"),
    },
    out: { type: "string" },
    "android-image": { type: "string" },
    "ios-device-type": { type: "string", default: "iPhone 17 Pro" },
    configuration: { type: "string", default: "Release" },
    help: { type: "boolean", default: false },
  },
});

const USAGE = `Usage: node apps/server/scripts/mobile-live-check.ts [options]
  --platform ios|android|both   which devices to create and check (default both)
  --keep-devices                leave the created devices for inspection; prints how to delete them
  --device-base-dir <dir>       verify on the devices \`factory devices provision\` recorded in this Anduril
                                data folder instead; the iOS verifier starts Anduril's WebDriverAgent
                                build itself. Nothing is created or deleted
  --scenario <id>               run only this scenario (repeatable): ${SCENARIOS.map((s) => s.id).join(", ")}
  --wda <path>                  WebDriverAgent: packages/webdriveragent in an appium-ios checkout (required for iOS)
  --tool-cache <dir>            finished apps and verified public Gradle downloads (default: a folder in the temp dir)
  --out <dir>                   where results go (default artifacts/mobile-live-check/<time>)
  --android-image <id>          sdkmanager image id; default: the newest installed one for this CPU
  --ios-device-type <name>      simulator device type (default "iPhone 17 Pro")
  --configuration Release|Debug which build the verifier's Expo recipe makes (default Release)`;

if (flags.help) {
  console.log(USAGE);
  process.exit(0);
}
if (!["both", "ios", "android"].includes(flags.platform)) {
  console.error(`Unknown --platform ${flags.platform}.\n\n${USAGE}`);
  process.exit(2);
}
if (flags.configuration !== "Release" && flags.configuration !== "Debug") {
  console.error(`Unknown --configuration ${flags.configuration}.\n\n${USAGE}`);
  process.exit(2);
}
// The verifier's Expo recipe does the whole build; the preset adds only a variable the app shows.
const buildFields = {
  buildRecipe: { kind: "expo", configuration: flags.configuration },
  buildEnv: { EXPO_PUBLIC_FLAVOR: "verifier" },
};
const platforms: ReadonlyArray<Platform> =
  flags.platform === "ios" || flags.platform === "android" ? [flags.platform] : ["android", "ios"];
const scenarios = flags.scenario?.length
  ? SCENARIOS.filter((scenario) => flags.scenario?.includes(scenario.id))
  : SCENARIOS;
if (scenarios.length === 0) {
  console.error(`No scenario matched ${flags.scenario?.join(", ")}.\n\n${USAGE}`);
  process.exit(2);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = NodePath.resolve(
  flags.out ?? NodePath.join(REPO_ROOT, "artifacts/mobile-live-check", stamp),
);
const toolCache = NodePath.resolve(flags["tool-cache"]);
const suffix = NodeCrypto.randomBytes(3).toString("hex");
NodeFS.mkdirSync(outDir, { recursive: true });
NodeFS.mkdirSync(toolCache, { recursive: true });
const logFile = NodePath.join(outDir, "run.log");
const log = (message: string) => {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${message}`;
  console.log(line);
  NodeFS.appendFileSync(logFile, `${line}\n`);
};

// Everything this run creates registers its own undo here; nothing else is ever touched.
const cleanups: Array<{ readonly label: string; readonly run: () => Promise<void> | void }> = [];
const keptDevices: Array<string> = [];
let cleaning: Promise<void> | undefined;
const cleanUp = () =>
  (cleaning ??= (async () => {
    for (let step = cleanups.pop(); step; step = cleanups.pop()) {
      try {
        await step.run();
        log(`Cleaned up: ${step.label}`);
      } catch (error) {
        log(`Could not clean up ${step.label}: ${String(error)}`);
      }
    }
    for (const line of keptDevices) log(`Kept: ${line}`);
  })());

const abort = new AbortController();
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    if (interrupted) return log(`${signal} again: still cleaning up, please wait.`);
    interrupted = true;
    log(`${signal}: stopping and removing what this run created.`);
    abort.abort();
    // The run cleans up once its current step has stopped; this is the backstop if one hangs.
    setTimeout(() => void cleanUp().finally(() => process.exit(130)), 60_000).unref();
  });
}

interface RunOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly input?: string;
  /** Cleanup passes false, so stopping the run never stops the removal of what it made. */
  readonly abortable?: boolean;
}

const run = (command: string, args: ReadonlyArray<string>, options: RunOptions = {}) =>
  new Promise<string>((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      command,
      [...args],
      {
        cwd: options.cwd,
        env: options.env ?? process.env,
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "utf8",
        // Cleanup runs outside the terminal's process group, so a second Ctrl-C cannot stop it.
        ...(options.abortable === false ? { detached: true } : { signal: abort.signal }),
      },
      (error, stdout, stderr) =>
        error
          ? reject(
              new Error(`${command} ${args.join(" ")} failed: ${error.message}\n${stderr}`.trim()),
            )
          : resolve(stdout),
    );
    if (options.input !== undefined) child.stdin?.end(options.input);
  });

// A long-lived process in its own group, logging to a file; stop() ends the whole group.
const spawnLogged = (
  command: string,
  args: ReadonlyArray<string>,
  logName: string,
  env?: NodeJS.ProcessEnv,
) => {
  const out = NodeFS.openSync(NodePath.join(outDir, logName), "a");
  const child = NodeChildProcess.spawn(command, [...args], {
    detached: true,
    stdio: ["ignore", out, out],
    env: env ?? process.env,
  });
  NodeFS.closeSync(out);
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const stop = async (graceMs = 10_000) => {
    const pid = child.pid;
    if (child.exitCode !== null || child.signalCode !== null || pid === undefined) return;
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        process.kill(-pid, signal);
      } catch {
        // The group has already exited.
      }
    };
    signalGroup("SIGTERM");
    const ended = await Promise.race([exited.then(() => true), sleep(graceMs).then(() => false)]);
    if (!ended) signalGroup("SIGKILL");
  };
  return { child, exited, stop };
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const waitFor = async (what: string, timeoutMs: number, probe: () => Promise<boolean>) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (abort.signal.aborted) throw new Error(`Stopped while waiting for ${what}.`);
    if (await probe().catch(() => false)) return;
    await sleep(2_000);
  }
  throw new Error(`Timed out after ${timeoutMs / 1000}s waiting for ${what}.`);
};

const portIsFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const server = NodeNet.createServer()
      .once("error", () => resolve(false))
      .listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });

const prepareFixture = async (work: string) => {
  const repo = NodePath.join(work, "fixture");
  NodeFS.cpSync(FIXTURE, repo, {
    recursive: true,
    filter: (path) => !/[/\\](node_modules|\.expo|ios|android)$/.test(path.slice(FIXTURE.length)),
  });
  // Committed as an app repository keeps it: no node_modules, and no ios/ or android/. The
  // verifier restores the pnpm lockfile, runs the patch, and generates the native projects.
  const git = (...args: ReadonlyArray<string>) =>
    run(
      "git",
      [
        "-c",
        "user.name=mobile-live-check",
        "-c",
        "user.email=live-check@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo },
    );
  await git("init", "-q");
  await git("add", "-A");
  await git("commit", "-qm", "Live check fixture");
  await git("tag", "main");
  const app = NodePath.join(repo, "App.tsx");
  NodeFS.writeFileSync(
    app,
    NodeFS.readFileSync(app, "utf8").replace(">Item list<", ">Renamed list<"),
  );
  await git("commit", "-qam", "Rename the home heading to Renamed list");
  await git("tag", "renamed");
  // The tag: the branch named main carries the rename.
  await git("checkout", "-q", "--detach", "refs/tags/main");
  NodeFS.writeFileSync(
    app,
    NodeFS.readFileSync(app, "utf8").replace("const SPLASH_MS = 0;", "const SPLASH_MS = 4000;"),
  );
  await git("commit", "-qam", "Show a splash for 4 seconds before the first screen");
  await git("tag", "slow-start");
  const heads = {
    main: (await git("rev-parse", "refs/tags/main^{commit}")).trim(),
    renamed: (await git("rev-parse", "refs/tags/renamed^{commit}")).trim(),
    "slow-start": (await git("rev-parse", "refs/tags/slow-start^{commit}")).trim(),
  };
  return { repo, heads, checkout: (head: string) => git("checkout", "-q", "--detach", head) };
};

interface Device {
  readonly preset: Record<string, unknown>;
  readonly describe: string;
}

const createAndroid = async (): Promise<Device> => {
  const sdk = androidSdkFolder(process.env, HOST.home, HOST.platform);
  if (!sdk)
    throw new Error("No Android SDK: set ANDROID_HOME or install it in its standard folder.");
  const adb = NodePath.join(sdk, "platform-tools/adb");
  const emulator = NodePath.join(sdk, "emulator/emulator");
  const avdmanager = NodePath.join(sdk, "cmdline-tools/latest/bin/avdmanager");
  const abi = HOST.arch === "arm64" ? "arm64-v8a" : "x86_64";
  const tagRank = ["google_apis_playstore", "google_apis", "default"];
  const images = NodeFS.existsSync(NodePath.join(sdk, "system-images"))
    ? NodeFS.readdirSync(NodePath.join(sdk, "system-images")).flatMap((api) =>
        tagRank.flatMap((tag) =>
          NodeFS.existsSync(NodePath.join(sdk, "system-images", api, tag, abi))
            ? [
                {
                  id: `system-images;${api};${tag};${abi}`,
                  api: Number(api.replace(/\D/g, "")),
                  rank: tagRank.indexOf(tag),
                },
              ]
            : [],
        ),
      )
    : [];
  images.sort((a, b) => b.api - a.api || a.rank - b.rank);
  const image = flags["android-image"] ?? images[0]?.id;
  if (!image)
    throw new Error(
      `No Android system image for ${abi} is installed. Install one with sdkmanager.`,
    );

  const name = `anduril-live-check-android-${suffix}`;
  if ((await run(emulator, ["-list-avds"])).split("\n").includes(name))
    throw new Error(
      `An AVD named ${name} already exists; it is not this run's, so it was left alone.`,
    );
  log(`Android: creating AVD ${name} from ${image}.`);
  // Registered first, so a stop during creation still deletes whatever was made.
  cleanups.push({
    label: `AVD ${name}`,
    run: () =>
      flags["keep-devices"]
        ? void keptDevices.push(`AVD ${name}: avdmanager delete avd -n ${name}`)
        : run(avdmanager, ["delete", "avd", "-n", name], { abortable: false }).then(
            () => undefined,
          ),
  });
  const create = (device: ReadonlyArray<string>) =>
    run(avdmanager, ["create", "avd", "-n", name, "-k", image, ...device], {
      input: "no\n",
      abortable: false,
    });
  await create(["-d", "pixel_8"]).catch(() => create([]));

  const running = await run(adb, ["devices"]);
  let port: number | undefined;
  for (let candidate = 5600; candidate <= 5680 && port === undefined; candidate += 2) {
    if (running.includes(`emulator-${candidate}`)) continue;
    if ((await portIsFree(candidate)) && (await portIsFree(candidate + 1))) port = candidate;
  }
  if (port === undefined) throw new Error("No free emulator port between 5600 and 5680.");
  const serial = `emulator-${port}`;
  log(`Android: booting ${name} as ${serial} (headless).`);
  const emu = spawnLogged(
    emulator,
    [
      "-avd",
      name,
      "-port",
      String(port),
      "-no-window",
      "-no-audio",
      "-no-boot-anim",
      "-no-snapshot",
    ],
    "android-emulator.log",
  );
  // Set once the serial answers with this run's AVD; until then adb sends it nothing else.
  let ours = false;
  cleanups.push({
    label: `emulator ${serial}`,
    run: async () => {
      if (ours && flags["keep-devices"])
        return void keptDevices.push(`emulator ${serial}: adb -s ${serial} emu kill`);
      if (ours)
        await run(adb, ["-s", serial, "emu", "kill"], {
          timeoutMs: 15_000,
          abortable: false,
        }).catch(() => undefined);
      await emu.stop(30_000);
    },
  });
  let foreign: string | undefined;
  await waitFor(`${serial} to boot`, 300_000, async () => {
    if (!ours) {
      const avd = (await run(adb, ["-s", serial, "emu", "avd", "name"], { timeoutMs: 10_000 }))
        .split(/\r?\n/)[0]
        ?.trim();
      if (avd !== name) {
        foreign = avd || "?";
        return true;
      }
      ours = true;
    }
    return (
      (
        await run(adb, ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
          timeoutMs: 10_000,
        })
      ).trim() === "1"
    );
  });
  if (foreign !== undefined)
    throw new Error(`${serial} reports AVD ${foreign}, not ${name}; stopping without using it.`);
  for (const setting of [
    "window_animation_scale",
    "transition_animation_scale",
    "animator_duration_scale",
  ])
    await run(adb, ["-s", serial, "shell", "settings", "put", "global", setting, "0"]);
  await run(adb, ["-s", serial, "shell", "wm", "dismiss-keyguard"]).catch(() => undefined);
  return {
    describe: `${name} (${serial})`,
    preset: {
      schemaVersion: 1,
      presetId: "live-check-android",
      platform: "android",
      ...buildFields,
      packageName: BUNDLE_ID,
      appLinkSchemes: ["livefixture"],
      emulatorDriver: "adb",
      emulatorSerial: serial,
      emulatorAvdName: name,
      toolPaths: { adb },
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    },
  };
};

/** The devices `factory devices` provisioned, used as they are: never created or deleted here. */
const deviceBaseDir = flags["device-base-dir"]
  ? NodePath.resolve(flags["device-base-dir"])
  : undefined;

const provisionedAndroid = (baseDir: string): Device => {
  const device = provisionedDevice(devicePaths(baseDir), "android");
  return {
    describe: `${device.name} (${device.serial}), provisioned`,
    preset: {
      schemaVersion: 1,
      presetId: "live-check-android",
      platform: "android",
      ...buildFields,
      packageName: BUNDLE_ID,
      appLinkSchemes: ["livefixture"],
      emulatorDriver: "adb",
      emulatorSerial: device.serial,
      emulatorAvdName: device.name,
      toolPaths: { adb: NodePath.join(device.sdk, "platform-tools/adb") },
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    },
  };
};

const provisionedIos = (baseDir: string): Device => {
  const device = provisionedDevice(devicePaths(baseDir), "ios");
  return {
    describe: `${device.name} (${device.udid}), provisioned; WebDriverAgent on ${device.wdaPort} on demand`,
    preset: {
      schemaVersion: 1,
      presetId: "live-check-ios",
      platform: "ios",
      ...buildFields,
      bundleId: BUNDLE_ID,
      appLinkSchemes: ["livefixture"],
      simulatorDriver: "simctl",
      simulatorUdid: device.udid,
      simulatorDeviceName: device.name,
      wdaPort: device.wdaPort,
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    },
  };
};

const createIos = async (): Promise<Device> => {
  const wdaProject = flags.wda
    ? NodePath.resolve(flags.wda, "WebDriverAgent.xcodeproj")
    : undefined;
  if (!wdaProject || !NodeFS.existsSync(wdaProject))
    throw new Error(
      "iOS needs --wda <path to WebDriverAgent>: clone https://github.com/appium/appium-ios and pass its packages/webdriveragent folder.",
    );
  const runtimes = JSON.parse(
    await run("xcrun", ["simctl", "list", "runtimes", "available", "-j"]),
  ) as {
    runtimes: ReadonlyArray<{
      identifier: string;
      platform?: string;
      version: string;
      isAvailable?: boolean;
      supportedDeviceTypes?: ReadonlyArray<{ name: string; identifier: string }>;
    }>;
  };
  const ios = runtimes.runtimes
    .filter((runtime) => runtime.platform === "iOS" && runtime.isAvailable !== false)
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))[0];
  if (!ios) throw new Error("No iOS simulator runtime is installed.");
  const types = ios.supportedDeviceTypes ?? [];
  const type =
    types.find((candidate) => candidate.name === flags["ios-device-type"]) ??
    types.find((candidate) => candidate.name.startsWith("iPhone"));
  if (!type) throw new Error(`iOS ${ios.version} offers no iPhone device type.`);

  const name = `anduril-live-check-ios-${suffix}`;
  log(`iOS: creating simulator ${name} (${type.name}, iOS ${ios.version}).`);
  const udid = (
    await run("xcrun", ["simctl", "create", name, type.identifier, ios.identifier], {
      abortable: false,
    })
  ).trim();
  cleanups.push({
    label: `simulator ${name} ${udid}`,
    run: async () => {
      if (flags["keep-devices"])
        return void keptDevices.push(`simulator ${name}: xcrun simctl delete ${udid}`);
      await run("xcrun", ["simctl", "shutdown", udid], { abortable: false }).catch(() => undefined);
      await run("xcrun", ["simctl", "delete", udid], { abortable: false });
    },
  });
  await run("xcrun", ["simctl", "boot", udid]);
  await run("xcrun", ["simctl", "bootstatus", udid, "-b"], { timeoutMs: 600_000 });

  let port: number | undefined;
  for (let candidate = 8200; candidate < 8300 && port === undefined; candidate++)
    if (await portIsFree(candidate)) port = candidate;
  if (port === undefined) throw new Error("No free WebDriverAgent port between 8200 and 8299.");
  const derivedData = NodePath.join(toolCache, "wda-derived-data");
  const destination = [
    "-project",
    wdaProject,
    "-scheme",
    "WebDriverAgentRunner",
    "-destination",
    `platform=iOS Simulator,id=${udid}`,
    "-derivedDataPath",
    derivedData,
    "CODE_SIGNING_ALLOWED=NO",
  ];
  log("iOS: building WebDriverAgent.");
  await run("xcodebuild", ["build-for-testing", ...destination], { timeoutMs: 1_200_000 }).catch(
    (error: Error) => {
      NodeFS.writeFileSync(NodePath.join(outDir, "wda-build.log"), error.message);
      throw new Error("WebDriverAgent did not build; see wda-build.log.");
    },
  );
  log(`iOS: starting WebDriverAgent on port ${port}.`);
  const wda = spawnLogged("xcodebuild", ["test-without-building", ...destination], "wda-run.log", {
    ...process.env,
    USE_PORT: String(port),
    TEST_RUNNER_USE_PORT: String(port),
  });
  cleanups.push({ label: `WebDriverAgent on port ${port}`, run: () => wda.stop() });
  await waitFor(
    `WebDriverAgent on port ${port}`,
    300_000,
    async () => (await fetch(`http://127.0.0.1:${port}/status`)).ok,
  );
  return {
    describe: `${name} (${udid}), WebDriverAgent on ${port}`,
    preset: {
      schemaVersion: 1,
      presetId: "live-check-ios",
      platform: "ios",
      ...buildFields,
      bundleId: BUNDLE_ID,
      appLinkSchemes: ["livefixture"],
      simulatorDriver: "simctl",
      simulatorUdid: udid,
      simulatorDeviceName: name,
      wdaPort: port,
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    },
  };
};

interface Row {
  readonly platform: Platform;
  readonly scenario: string;
  readonly criterion: string;
  readonly expected: ReadonlyArray<string>;
  readonly actual: string;
  readonly cause: string | null;
  readonly observed: string;
  readonly ok: boolean;
}

const decodeRunInput = Schema.decodeUnknownSync(VerifierRunInput);
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const runnersByPlatform = new Map<Platform, ReturnType<typeof makeProductionVerifierRunners>>();
let boundReferences = new Map<string, string>();
const secretResolver = (reference: string) => boundReferences.get(reference);

const runScenario = async (
  platform: Platform,
  device: Device,
  fixture: Awaited<ReturnType<typeof prepareFixture>>,
  scenario: Scenario,
): Promise<ReadonlyArray<Row>> => {
  const head = fixture.heads[scenario.head];
  await fixture.checkout(head);
  const runInput = decodeRunInput({
    requestId: "req:live-check",
    runId: `run:live-check-${platform}-${scenario.id}`,
    stepId: "step:verify",
    attemptId: `attempt:live-check-${platform}-${scenario.id}-${Date.now()}`,
    projectId: "proj:live-check",
    intentRevision: 1,
    headRevision: head,
    buildId: `build:${head.slice(0, 12)}:0123456789ab`,
    repoPath: fixture.repo,
    viewers: ["environment-owner"],
    criteria: scenario.checks.map((check, index) => ({
      criterionId: `crit:${platform}:${scenario.id}:${index + 1}`,
      requestId: "req:live-check",
      intentRevision: 1,
      platform,
      title: `${scenario.id} ${index + 1}`,
      expectationText: check.criterion,
      textSha256: sha256(check.criterion),
      scopeStepIds: ["step:verify"],
      createdAtMs: 1_700_000_000_000,
    })),
    preset: {
      ...device.preset,
      ...scenario.preset,
      ...(scenario.launchUrl ? { launchUrl: scenario.launchUrl } : {}),
    },
  });
  // One set of runners per platform, as in the server, so a head built once is reused.
  const runners =
    runnersByPlatform.get(platform) ??
    makeProductionVerifierRunners({
      enableWeb: false,
      enableIos: platform === "ios",
      enableAndroid: platform === "android",
      mobileToolCacheDir: toolCache,
      ...(deviceBaseDir ? { deviceBaseDir } : {}),
      secretResolver,
    });
  runnersByPlatform.set(platform, runners);
  // Each bound secret is referenced as LIVE_CHECK_<name> and resolved from this scenario only.
  const bound = Object.entries(scenario.secrets ?? {});
  boundReferences = new Map(bound.map(([name, value]) => [`LIVE_CHECK_${name}`, value]));
  const runner = runners.verifierRunners.find((candidate) =>
    candidate.manifest.name.includes(platform),
  );
  if (!runner) throw new Error(`No ${platform} runner.`);
  const b2 = makeFakeB2Layer({ now: () => Date.now() });
  const stored = b2.handles.artifacts.service;
  const recorded: Array<Uint8Array> = [];
  const started = Date.now();
  let output: VerifierRunOutput | undefined;
  let failure: string | undefined;
  try {
    output = await Effect.runPromise(
      runner.run(runInput, {
        env: {},
        templateRef: "verifier@1",
        artifacts: {
          ...stored,
          record: (input) => {
            recorded.push(input.bytes);
            return stored.record(input);
          },
        },
        verdicts: makeFakeVerdictPort({ artifacts: b2.handles.artifacts }),
        secretBindings: Object.fromEntries(bound.map(([name]) => [name, `LIVE_CHECK_${name}`])),
      }),
      { signal: abort.signal },
    );
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  NodeFS.writeFileSync(
    NodePath.join(outDir, `${platform}-${scenario.id}.json`),
    JSON.stringify({ seconds, failure, input: runInput, output }, null, 2),
  );
  log(
    `${platform} ${scenario.id}: finished in ${seconds}s${failure ? ` with an error: ${failure}` : ""}.`,
  );
  // A bound value in the output or in any stored artifact fails the whole scenario. Screenshots
  // are not read here: the password is only ever typed into a secure field.
  const storedTexts = [
    JSON.stringify({ failure, output }),
    ...recorded.map((bytes) => Buffer.from(bytes).toString("utf8")),
  ];
  const leaked = bound.flatMap(([name, value]) =>
    [value, encodeURIComponent(value)].some((form) =>
      storedTexts.some((text) => text.includes(form)),
    )
      ? [name]
      : [],
  );
  return scenario.checks.map((check, index) => {
    const observation = output?.observations.find(
      (candidate) => candidate.criterionId === runInput.criteria[index]?.criterionId,
    );
    const { expected } = check;
    const actual = observation?.verdict ?? "error";
    const observed = observation?.observed ?? failure ?? "no observation";
    return {
      platform,
      scenario: scenario.id,
      criterion: check.criterion,
      expected,
      actual,
      cause: observation?.blockedCause ?? null,
      observed:
        leaked.length > 0 ? `The value of ${leaked.join(", ")} was stored. ${observed}` : observed,
      ok:
        (expected as ReadonlyArray<string>).includes(actual) &&
        (check.observedIncludes === undefined || observed.includes(check.observedIncludes)) &&
        leaked.length === 0,
    };
  });
};

const table = (rows: ReadonlyArray<Row>) => {
  const cells = rows.map((row) => [
    row.ok ? "ok" : "WRONG",
    row.platform,
    row.scenario,
    row.criterion.length > 58 ? `${row.criterion.slice(0, 57)}…` : row.criterion,
    row.expected.join("|"),
    row.cause ? `${row.actual} (${row.cause})` : row.actual,
  ]);
  const header = ["", "platform", "scenario", "criterion", "expected", "actual"];
  const widths = header.map((title, column) =>
    Math.max(title.length, ...cells.map((cell) => cell[column]?.length ?? 0)),
  );
  const line = (cell: ReadonlyArray<string>) =>
    cell.map((value, column) => value.padEnd(widths[column] ?? 0)).join("  ");
  return [line(header), line(widths.map((width) => "-".repeat(width))), ...cells.map(line)].join(
    "\n",
  );
};

const main = async () => {
  log(`Results go to ${outDir}`);
  log(`Tool cache: ${toolCache}`);
  const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "anduril-live-check-"));
  cleanups.push({
    label: `work folder ${work}`,
    run: () => NodeFS.rmSync(work, { recursive: true, force: true }),
  });
  const fixture = await prepareFixture(work);
  const rows: Array<Row> = [];
  for (const platform of platforms) {
    let device: Device;
    try {
      device = deviceBaseDir
        ? platform === "android"
          ? provisionedAndroid(deviceBaseDir)
          : provisionedIos(deviceBaseDir)
        : platform === "android"
          ? await createAndroid()
          : await createIos();
    } catch (error) {
      if (abort.signal.aborted) throw error;
      log(
        `${platform}: could not set up a device: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    log(`${platform}: using ${device.describe}.`);
    for (const scenario of scenarios) {
      const result = await runScenario(platform, device, fixture, scenario);
      if (abort.signal.aborted) break;
      rows.push(...result);
    }
  }
  if (abort.signal.aborted) {
    log("Stopped before the end, so no verdicts are reported.");
    return 130;
  }
  NodeFS.writeFileSync(NodePath.join(outDir, "results.json"), JSON.stringify(rows, null, 2));
  const report = table(rows);
  NodeFS.writeFileSync(NodePath.join(outDir, "table.txt"), `${report}\n`);
  console.log(`\n${report}\n`);
  for (const row of rows.filter((candidate) => !candidate.ok))
    console.log(
      `WRONG ${row.platform} ${row.scenario} "${row.criterion}"\n  ${row.observed.slice(0, 400)}\n`,
    );
  const wrong = rows.filter((row) => !row.ok).length;
  log(`${rows.length - wrong} of ${rows.length} verdicts as expected. Results: ${outDir}`);
  return rows.length > 0 && wrong === 0 ? 0 : 1;
};

let code = 2;
try {
  code = await main();
} catch (error) {
  log(`Stopped: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await cleanUp();
}
process.exit(interrupted ? 130 : code);
