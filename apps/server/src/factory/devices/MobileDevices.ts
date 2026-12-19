// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/global-fetch -- Drives host device tools (simctl, avdmanager, emulator, adb, xcodebuild) as child processes from the CLI and the verifier.
/**
 * Verification devices Anduril makes and owns on this machine: one iOS simulator, one Android
 * emulator, and a WebDriverAgent build. Every device it creates is recorded in a registry file,
 * and nothing that file does not name is ever changed or removed.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

import { androidSdkFolder } from "../plugins/verifiers/MobileBuild.ts";

export const IOS_SIMULATOR_NAME = "anduril-verify-ios";
const ANDROID_AVD_NAME = "anduril-verify-android";
export const WDA_REPOSITORY = "https://github.com/appium/appium-ios";
const WDA_PORTS = { first: 8100, last: 8199 };
const EMULATOR_PORTS = { first: 5600, last: 5680 };
const BOOT_TIMEOUT_MS = 300_000;
const WDA_START_TIMEOUT_MS = 180_000;
/** Where device tools are looked up: never the caller's PATH, which could put other programs first. */
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
/** A stopped tool that ignores SIGTERM gets SIGKILL after this long. */
const KILL_AFTER_MS = 10_000;

// ── Host ────────────────────────────────────────────────────────────────────

export interface ExecOptions {
  readonly timeoutMs?: number;
  readonly input?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  /** Receives each output line as it arrives, for progress on long steps. */
  readonly onLine?: (line: string) => void;
}

export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  /** null when the command could not start or was stopped. */
  readonly code: number | null;
}

/** Everything that touches the machine, so tests can stand in fake tools and clocks. */
export interface DeviceHost {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  /** The PATH every device tool runs with. */
  readonly systemPath: string;
  readonly exec: (
    command: string,
    args: ReadonlyArray<string>,
    options?: ExecOptions,
  ) => Promise<ExecResult>;
  /** Starts a process that outlives this one, in its own process group, logging to a file. */
  readonly spawnDetached: (
    command: string,
    args: ReadonlyArray<string>,
    options: { readonly logFile: string; readonly env?: NodeJS.ProcessEnv },
  ) => number;
  readonly isAlive: (pid: number) => boolean;
  readonly stopGroup: (pid: number) => void;
  readonly httpOk: (url: string) => Promise<boolean>;
  readonly portFree: (port: number) => Promise<boolean>;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now: () => number;
}

/**
 * The environment device tools run with. It names only the user and a fixed PATH, so variables
 * such as GIT_CONFIG_*, DEVELOPER_DIR or a server's secrets never reach git, Xcode or WebDriverAgent.
 */
const toolEnvironment = (
  host: Pick<DeviceHost, "env" | "home" | "systemPath">,
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    ["USER", "LOGNAME", "TMPDIR", "LANG"].flatMap((name) => {
      const value = host.env[name];
      return value ? [[name, value]] : [];
    }),
  ),
  HOME: host.home,
  PATH: host.systemPath,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  ...extra,
});

/** Stops a process group: SIGTERM, then SIGKILL if it is still there. */
const stopProcessGroup = (pid: number) => {
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    return;
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }, KILL_AFTER_MS).unref();
};

export const nodeDeviceHost = (input: {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly systemPath?: string;
}): DeviceHost => {
  const host = { ...input, systemPath: input.systemPath ?? SYSTEM_PATH };
  return {
    ...host,
    exec: (command, args, options = {}) =>
      new Promise((resolve) => {
        if (options.signal?.aborted) {
          resolve({ stdout: "", stderr: "Stopped before it started.", code: null });
          return;
        }
        let stdout = "";
        let stderr = "";
        let settled = false;
        // Its own process group, so stopping it stops whatever it started too.
        const child = NodeChildProcess.spawn(command, [...args], {
          env: options.env ?? toolEnvironment(host),
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        });
        const stop = () => {
          if (child.pid !== undefined) stopProcessGroup(child.pid);
        };
        options.signal?.addEventListener("abort", stop, { once: true });
        const finish = (code: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", stop);
          resolve({ stdout, stderr, code });
        };
        const timer = setTimeout(() => {
          stop();
          finish(null);
        }, options.timeoutMs ?? 120_000);
        let pending = "";
        const lines = (chunk: string) => {
          if (!options.onLine) return;
          pending += chunk;
          const parts = pending.split(/\r?\n|\r/);
          pending = parts.pop() ?? "";
          for (const line of parts) if (line.trim()) options.onLine(line);
        };
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
          lines(chunk);
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
          lines(chunk);
        });
        child.on("error", (error) => {
          stderr += String(error.message);
          finish(null);
        });
        child.on("close", (code) => finish(code));
        child.stdin.on("error", () => undefined);
        child.stdin.end(options.input ?? "");
      }),
    spawnDetached: (command, args, { logFile, env }) => {
      NodeFS.mkdirSync(NodePath.dirname(logFile), { recursive: true });
      const out = NodeFS.openSync(logFile, "a");
      const child = NodeChildProcess.spawn(command, [...args], {
        detached: true,
        stdio: ["ignore", out, out],
        env: env ?? toolEnvironment(host),
      });
      NodeFS.closeSync(out);
      child.on("error", () => undefined);
      child.unref();
      return child.pid ?? -1;
    },
    isAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    stopGroup: stopProcessGroup,
    httpOk: (url) =>
      fetch(url, { signal: AbortSignal.timeout(3_000) }).then(
        (response) => response.ok,
        () => false,
      ),
    portFree: (port) =>
      new Promise((resolve) => {
        const server = NodeNet.createServer()
          .once("error", () => resolve(false))
          .listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
      }),
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        });
      }),
    now: () => Date.now(),
  };
};

/** A refusal or failure a person can act on; its message is the whole explanation. */
export class DeviceError extends Schema.TaggedError<DeviceError>()("DeviceError", {
  message: Schema.String,
}) {}

const stopped = (signal: AbortSignal | undefined, what: string) => {
  if (signal?.aborted) throw new DeviceError({ message: `Stopped while ${what}.` });
};

const tail = (text: string, lines = 8) => text.trim().split("\n").slice(-lines).join("\n");

// ── Registry ────────────────────────────────────────────────────────────────

const IosDevice = Schema.Struct({
  platform: Schema.Literal("ios"),
  name: Schema.String,
  udid: Schema.String,
  deviceType: Schema.String,
  runtime: Schema.String,
  wdaPort: Schema.Number,
  createdAtMs: Schema.Number,
});
export type IosDevice = typeof IosDevice.Type;

const AndroidDevice = Schema.Struct({
  platform: Schema.Literal("android"),
  name: Schema.String,
  image: Schema.String,
  port: Schema.Number,
  serial: Schema.String,
  emulatorPid: Schema.NullOr(Schema.Number),
  /** The SDK it was made with; its own tools stop and delete it, whatever ANDROID_HOME says later. */
  sdk: Schema.String,
  /** Its .avd folder, which holds a file with `owner`, so a same-named AVD is never taken for it. */
  avdPath: Schema.String,
  owner: Schema.String,
  createdAtMs: Schema.Number,
});
export type AndroidDevice = typeof AndroidDevice.Type;

const WdaBuild = Schema.Struct({
  version: Schema.String,
  commit: Schema.NullOr(Schema.String),
  xcode: Schema.String,
  source: Schema.String,
  xctestrun: Schema.String,
  builtAtMs: Schema.Number,
});
export type WdaBuild = typeof WdaBuild.Type;

const WdaProcess = Schema.Struct({
  udid: Schema.String,
  port: Schema.Number,
  pid: Schema.Number,
  startedAtMs: Schema.Number,
});

const Registry = Schema.Struct({
  version: Schema.Literal(1),
  devices: Schema.Array(Schema.Union([IosDevice, AndroidDevice])),
  wda: Schema.NullOr(WdaBuild),
  /** The commit Anduril's appium-ios clone was at when it was downloaded. */
  wdaCloneCommit: Schema.NullOr(Schema.String),
  wdaProcesses: Schema.Array(WdaProcess),
});
export type Registry = typeof Registry.Type;

const EMPTY: Registry = {
  version: 1,
  devices: [],
  wda: null,
  wdaCloneCommit: null,
  wdaProcesses: [],
};
const decodeRegistry = Schema.decodeUnknownSync(Schema.fromJsonString(Registry));

/** Where Anduril keeps its device registry, audit log, logs and WebDriverAgent build. */
export const devicePaths = (baseDir: string) => {
  const folder = NodePath.join(baseDir, "factory", "devices");
  return {
    folder,
    registry: NodePath.join(folder, "devices.json"),
    audit: NodePath.join(folder, "audit.jsonl"),
    logs: NodePath.join(folder, "logs"),
    lock: NodePath.join(folder, "devices.lock"),
    wdaCache: NodePath.join(baseDir, "caches", "webdriveragent"),
  };
};
export type DevicePaths = ReturnType<typeof devicePaths>;

export const readRegistry = (paths: DevicePaths): Registry => {
  let text: string;
  try {
    text = NodeFS.readFileSync(paths.registry, "utf8");
  } catch {
    return EMPTY;
  }
  try {
    return decodeRegistry(text);
  } catch {
    throw new DeviceError({
      message: `${paths.registry} is not a device registry Anduril can read, so no device was changed. Move it aside and provision again.`,
    });
  }
};

const writeRegistry = (paths: DevicePaths, registry: Registry) => {
  NodeFS.mkdirSync(paths.folder, { recursive: true });
  const temp = `${paths.registry}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temp, `${JSON.stringify(registry, null, 2)}\n`);
  NodeFS.renameSync(temp, paths.registry);
};

const updateRegistry = (paths: DevicePaths, change: (registry: Registry) => Registry) =>
  writeRegistry(paths, change(readRegistry(paths)));

/** One line per change to the machine, so a person can see what Anduril created or removed. */
const audit = (
  host: DeviceHost,
  paths: DevicePaths,
  actor: string,
  action: string,
  detail: Record<string, unknown>,
) => {
  NodeFS.mkdirSync(paths.folder, { recursive: true });
  NodeFS.appendFileSync(
    paths.audit,
    `${JSON.stringify({ atMs: host.now(), actor, action, ...detail })}\n`,
  );
};

const withoutDevice = (registry: Registry, platform: "ios" | "android"): Registry => ({
  ...registry,
  devices: registry.devices.filter((device) => device.platform !== platform),
});

/**
 * Runs one change to Anduril's devices at a time on this machine, so two provisions cannot both
 * create a device and record only one. A lock whose process is gone is taken over.
 */
const withDeviceLock = async <A>(
  context: { readonly host: DeviceHost; readonly paths: DevicePaths },
  work: () => Promise<A>,
): Promise<A> => {
  const { host, paths } = context;
  NodeFS.mkdirSync(paths.folder, { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      NodeFS.writeFileSync(paths.lock, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) throw error;
      const holder = Number(NodeFS.readFileSync(paths.lock, "utf8").trim());
      if (Number.isInteger(holder) && holder > 0 && host.isAlive(holder))
        throw new DeviceError({
          message: `Another device command (process ${holder}) is changing Anduril's devices. Wait for it to finish, then run this again.`,
        });
      NodeFS.rmSync(paths.lock, { force: true });
    }
  }
  try {
    return await work();
  } finally {
    NodeFS.rmSync(paths.lock, { force: true });
  }
};

const iosRecord = (registry: Registry) =>
  registry.devices.find((device): device is IosDevice => device.platform === "ios");
const androidRecord = (registry: Registry) =>
  registry.devices.find((device): device is AndroidDevice => device.platform === "android");

/**
 * The device Anduril recorded for a platform, for a tool that verifies on it without creating
 * one. iOS also needs the WebDriverAgent build the verifier starts on demand.
 */
export function provisionedDevice(paths: DevicePaths, platform: "ios"): IosDevice;
export function provisionedDevice(paths: DevicePaths, platform: "android"): AndroidDevice;
export function provisionedDevice(paths: DevicePaths, platform: "ios" | "android") {
  const registry = readRegistry(paths);
  const device = platform === "ios" ? iosRecord(registry) : androidRecord(registry);
  if (!device)
    throw new DeviceError({
      message: `${paths.registry} records no ${platform} device. Run \`factory devices provision --platform ${platform}\` first.`,
    });
  if (platform === "ios" && !(registry.wda && exists(registry.wda.xctestrun)))
    throw new DeviceError({
      message: `${paths.registry} records no WebDriverAgent build. Run \`factory devices wda build\` first.`,
    });
  return device;
}

// ── Tools ───────────────────────────────────────────────────────────────────

const exists = (path: string) => NodeFS.existsSync(path);

const androidTools = (
  host: DeviceHost,
  sdk = androidSdkFolder(host.env, host.home, host.platform),
) => {
  if (!sdk) return null;
  return {
    sdk,
    // The SDK named here, not one the caller's variables pick.
    env: toolEnvironment(host, {
      ANDROID_HOME: sdk,
      ANDROID_SDK_ROOT: sdk,
      ...(host.env.JAVA_HOME ? { JAVA_HOME: host.env.JAVA_HOME } : {}),
    }),
    adb: NodePath.join(sdk, "platform-tools", "adb"),
    emulator: NodePath.join(sdk, "emulator", "emulator"),
    avdmanager: NodePath.join(sdk, "cmdline-tools", "latest", "bin", "avdmanager"),
    sdkmanager: NodePath.join(sdk, "cmdline-tools", "latest", "bin", "sdkmanager"),
  };
};
type AndroidTools = NonNullable<ReturnType<typeof androidTools>>;

const androidExec = (
  host: DeviceHost,
  tools: AndroidTools,
  command: string,
  args: ReadonlyArray<string>,
  options: ExecOptions = {},
) => host.exec(command, args, { env: tools.env, ...options });

const AVD_OWNER_FILE = "anduril-owner";

/** The .avd folder that `<name>.ini` in the AVD home points to, or null when there is none. */
const avdFolder = (host: DeviceHost, name: string) => {
  try {
    const ini = NodeFS.readFileSync(
      NodePath.join(host.home, ".android", "avd", `${name}.ini`),
      "utf8",
    );
    return /^path=(.+)$/m.exec(ini)?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
};

const samePath = (a: string, b: string) => {
  try {
    return NodeFS.realpathSync(a) === NodeFS.realpathSync(b);
  } catch {
    return false;
  }
};

/** Whether the AVD with this name is still the one Anduril created and recorded. */
const ownsAvd = (host: DeviceHost, device: AndroidDevice) => {
  const folder = avdFolder(host, device.name);
  if (folder === null || !samePath(folder, device.avdPath)) return false;
  try {
    return (
      NodeFS.readFileSync(NodePath.join(folder, AVD_OWNER_FILE), "utf8").trim() === device.owner
    );
  } catch {
    return false;
  }
};

const INSTALL_IMAGE = /^system-images;android-[\w.-]+;[a-z_]+;(arm64-v8a|x86_64)$/;

const androidAbi = (host: DeviceHost) => (host.arch === "arm64" ? "arm64-v8a" : "x86_64");
const IMAGE_TAGS = ["google_apis_playstore", "google_apis", "default"];

/** Installed system images for this CPU, newest API first. */
const installedImages = (host: DeviceHost, sdk: string): ReadonlyArray<string> => {
  const root = NodePath.join(sdk, "system-images");
  if (!exists(root)) return [];
  const abi = androidAbi(host);
  const images = NodeFS.readdirSync(root).flatMap((api) =>
    IMAGE_TAGS.flatMap((tag) =>
      exists(NodePath.join(root, api, tag, abi))
        ? [{ id: `system-images;${api};${tag};${abi}`, api: Number(api.replace(/\D/g, "")), tag }]
        : [],
    ),
  );
  images.sort((a, b) => b.api - a.api || IMAGE_TAGS.indexOf(a.tag) - IMAGE_TAGS.indexOf(b.tag));
  return images.map((image) => image.id);
};

const suggestedImage = (host: DeviceHost) =>
  `system-images;android-36;google_apis;${androidAbi(host)}`;

/** Linux emulators need KVM; without it they refuse to start or crawl. */
const kvmState = (host: DeviceHost): "ok" | "missing" | "no_access" | "not_applicable" => {
  if (host.platform !== "linux") return "not_applicable";
  if (!exists("/dev/kvm")) return "missing";
  try {
    NodeFS.accessSync("/dev/kvm", NodeFS.constants.R_OK | NodeFS.constants.W_OK);
    return "ok";
  } catch {
    return "no_access";
  }
};

const IOS_NEEDS_MAC =
  "iOS verification needs macOS: Xcode and its simulators run only on a Mac. On this machine, set up Android only.";

// ── simctl ──────────────────────────────────────────────────────────────────

interface SimDevice {
  readonly udid: string;
  readonly name: string;
  readonly state: string;
}

const simctlJson = async <T>(host: DeviceHost, args: ReadonlyArray<string>): Promise<T> => {
  const result = await host.exec("xcrun", ["simctl", ...args, "-j"]);
  if (result.code !== 0)
    throw new DeviceError({
      message: `xcrun simctl ${args.join(" ")} failed: ${tail(result.stderr)}`,
    });
  return JSON.parse(result.stdout) as T;
};

const simDevices = async (host: DeviceHost): Promise<ReadonlyArray<SimDevice>> => {
  const listed = await simctlJson<{ devices: Record<string, ReadonlyArray<SimDevice>> }>(host, [
    "list",
    "devices",
  ]);
  return Object.values(listed.devices).flat();
};

interface SimRuntime {
  readonly identifier: string;
  readonly name?: string;
  readonly platform?: string;
  readonly version: string;
  readonly isAvailable?: boolean;
  readonly supportedDeviceTypes?: ReadonlyArray<{
    readonly name: string;
    readonly identifier: string;
    readonly productFamily?: string;
  }>;
}

interface SimDeviceType {
  readonly identifier: string;
  readonly modelIdentifier?: string;
}

const modelNumber = (modelIdentifier: string | undefined) => {
  const match = /^iPhone(\d+),(\d+)$/.exec(modelIdentifier ?? "");
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : undefined;
};

/**
 * The newest iPhone by hardware model id ("iPhone19,2"): highest major, then lowest minor,
 * which is the flagship of that year. simctl's list order is not stable across Xcode versions.
 * Without model ids, the first iPhone offered.
 */
export const defaultIphone = <T extends { readonly identifier: string }>(
  iphones: ReadonlyArray<T>,
  deviceTypes: ReadonlyArray<SimDeviceType>,
): T | undefined => {
  const models = new Map(deviceTypes.map((type) => [type.identifier, type.modelIdentifier]));
  let best: { readonly type: T; readonly major: number; readonly minor: number } | undefined;
  for (const type of iphones) {
    const model = modelNumber(models.get(type.identifier));
    if (
      model &&
      (!best ||
        model.major > best.major ||
        (model.major === best.major && model.minor < best.minor))
    )
      best = { type, ...model };
  }
  return best?.type ?? iphones[0];
};

const iosDeviceTypes = async (host: DeviceHost): Promise<ReadonlyArray<SimDeviceType>> =>
  (
    await simctlJson<{ devicetypes?: ReadonlyArray<SimDeviceType> }>(host, [
      "list",
      "devicetypes",
    ]).catch(() => ({ devicetypes: [] }))
  ).devicetypes ?? [];

const iosRuntimes = async (host: DeviceHost) =>
  (
    await simctlJson<{ runtimes: ReadonlyArray<SimRuntime> }>(host, [
      "list",
      "runtimes",
      "available",
    ])
  ).runtimes
    .filter((runtime) => runtime.platform === "iOS" && runtime.isAvailable !== false)
    .toSorted((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));

// ── adb ─────────────────────────────────────────────────────────────────────

const avdNameOn = async (host: DeviceHost, tools: AndroidTools, serial: string) => {
  const result = await androidExec(host, tools, tools.adb, ["-s", serial, "emu", "avd", "name"], {
    timeoutMs: 10_000,
  });
  return result.code === 0 ? (result.stdout.split(/\r?\n/)[0]?.trim() ?? "") : null;
};

const listedSerials = async (host: DeviceHost, tools: AndroidTools) => {
  const result = await androidExec(host, tools, tools.adb, ["devices"], { timeoutMs: 15_000 });
  return result.stdout
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.split(/\s+/)[0] ?? "")
    .filter(Boolean);
};

const listedAvds = async (host: DeviceHost, tools: AndroidTools) => {
  const result = await androidExec(host, tools, tools.emulator, ["-list-avds"], {
    timeoutMs: 30_000,
  });
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
};

/** Our emulator is up when its serial answers with our AVD's name. */
const emulatorRunning = async (host: DeviceHost, tools: AndroidTools, device: AndroidDevice) =>
  (await listedSerials(host, tools)).includes(device.serial) &&
  (await avdNameOn(host, tools, device.serial)) === device.name;

// ── Status ──────────────────────────────────────────────────────────────────

export interface DeviceCheck {
  readonly id: string;
  readonly platform: "ios" | "android";
  readonly label: string;
  readonly state: "ok" | "missing" | "warning" | "not_applicable";
  readonly detail: string;
  /** What to run or do when the state is not ok. */
  readonly fix?: string;
}

export interface DeviceStatus {
  readonly host: { readonly platform: string; readonly arch: string };
  readonly checks: ReadonlyArray<DeviceCheck>;
  readonly registry: Registry;
  readonly ready: { readonly ios: boolean; readonly android: boolean };
}

const firstLine = (text: string) => text.trim().split("\n")[0]?.trim() ?? "";

export const deviceStatus = async (
  host: DeviceHost,
  paths: DevicePaths,
  cli: string,
): Promise<DeviceStatus> => {
  const registry = readRegistry(paths);
  const checks: Array<DeviceCheck> = [];
  const add = (check: DeviceCheck) => checks.push(check);

  if (host.platform !== "darwin") {
    add({
      id: "ios",
      platform: "ios",
      label: "iOS",
      state: "not_applicable",
      detail: IOS_NEEDS_MAC,
    });
  } else {
    const xcode = await host.exec("xcodebuild", ["-version"], { timeoutMs: 30_000 });
    add(
      xcode.code === 0
        ? {
            id: "xcode",
            platform: "ios",
            label: "Xcode",
            state: "ok",
            detail: xcode.stdout.trim().replace(/\n/g, ", "),
          }
        : {
            id: "xcode",
            platform: "ios",
            label: "Xcode",
            state: "missing",
            detail: firstLine(xcode.stderr) || "xcodebuild did not run.",
            fix: "Install Xcode from the App Store, open it once, then run `sudo xcode-select -s /Applications/Xcode.app`.",
          },
    );
    const runtimes = xcode.code === 0 ? await iosRuntimes(host).catch(() => null) : null;
    add(
      runtimes === null
        ? {
            id: "simctl",
            platform: "ios",
            label: "simctl",
            state: "missing",
            detail: "`xcrun simctl` did not answer.",
            fix: "Install Xcode, then run `sudo xcode-select -s /Applications/Xcode.app`.",
          }
        : runtimes.length === 0
          ? {
              id: "simctl",
              platform: "ios",
              label: "iOS runtime",
              state: "missing",
              detail: "No iOS simulator runtime is installed.",
              fix: "Run `xcodebuild -downloadPlatform iOS`.",
            }
          : {
              id: "simctl",
              platform: "ios",
              label: "iOS runtime",
              state: "ok",
              detail: runtimes.map((runtime) => runtime.name ?? runtime.version).join(", "),
            },
    );
    const sim = iosRecord(registry);
    const listed = runtimes === null ? null : await simDevices(host).catch(() => null);
    const live = sim && listed?.find((device) => device.udid === sim.udid);
    add(
      live && sim
        ? {
            id: "ios_simulator",
            platform: "ios",
            label: "Simulator",
            state: "ok",
            detail: `${sim.name} ${sim.udid} (${sim.deviceType}, ${sim.runtime}), ${live.state.toLowerCase()}, WebDriverAgent port ${sim.wdaPort}`,
          }
        : {
            id: "ios_simulator",
            platform: "ios",
            label: "Simulator",
            state: "missing",
            detail: sim
              ? `The recorded simulator ${sim.udid} is gone.`
              : "Anduril has not created a verification simulator.",
            fix: `${cli} factory devices provision --platform ios`,
          },
    );
    const wda = registry.wda;
    add(
      wda && exists(wda.xctestrun)
        ? {
            id: "wda",
            platform: "ios",
            label: "WebDriverAgent",
            state: "ok",
            detail: `${wda.version}${wda.commit ? ` (${wda.commit.slice(0, 12)})` : ""}, built with ${wda.xcode}`,
          }
        : {
            id: "wda",
            platform: "ios",
            label: "WebDriverAgent",
            state: "missing",
            detail: wda
              ? `The recorded build ${wda.xctestrun} is gone.`
              : "No WebDriverAgent build.",
            fix: `${cli} factory devices wda build`,
          },
    );
  }

  const tools = androidTools(host, androidRecord(registry)?.sdk);
  if (!tools) {
    add({
      id: "android_sdk",
      platform: "android",
      label: "Android SDK",
      state: "missing",
      detail: "No Android SDK: ANDROID_HOME is not set and the standard folder does not exist.",
      fix: "Install the Android command-line tools (https://developer.android.com/studio#command-tools) into ~/Android/Sdk on Linux or ~/Library/Android/sdk on macOS, or set ANDROID_HOME.",
    });
  } else {
    add({
      id: "android_sdk",
      platform: "android",
      label: "Android SDK",
      state: "ok",
      detail: tools.sdk,
    });
    const tool = (id: string, label: string, path: string, pkg: string) =>
      add(
        exists(path)
          ? { id, platform: "android", label, state: "ok", detail: path }
          : {
              id,
              platform: "android",
              label,
              state: "missing",
              detail: `${path} does not exist.`,
              fix: `sdkmanager "${pkg}"`,
            },
      );
    tool("adb", "adb", tools.adb, "platform-tools");
    tool("emulator", "Emulator", tools.emulator, "emulator");
    tool("avdmanager", "avdmanager", tools.avdmanager, "cmdline-tools;latest");
    const java = await host.exec("java", ["-version"], { timeoutMs: 15_000 });
    add(
      java.code === 0
        ? {
            id: "java",
            platform: "android",
            label: "Java",
            state: "ok",
            detail: firstLine(java.stderr || java.stdout),
          }
        : {
            id: "java",
            platform: "android",
            label: "Java",
            state: "missing",
            detail: "`java -version` did not run; avdmanager and sdkmanager need Java 17 or newer.",
            fix:
              host.platform === "darwin"
                ? "brew install openjdk@17"
                : "sudo apt install openjdk-17-jdk-headless",
          },
    );
    const images = installedImages(host, tools.sdk);
    add(
      images.length > 0
        ? {
            id: "system_image",
            platform: "android",
            label: "System image",
            state: "ok",
            detail: images.join(", "),
          }
        : {
            id: "system_image",
            platform: "android",
            label: "System image",
            state: "missing",
            detail: `No system image for ${androidAbi(host)} is installed.`,
            fix: `${cli} factory devices provision --platform android --install-image "${suggestedImage(host)}"`,
          },
    );
    const kvm = kvmState(host);
    if (kvm !== "not_applicable")
      add(
        kvm === "ok"
          ? {
              id: "kvm",
              platform: "android",
              label: "KVM",
              state: "ok",
              detail: "/dev/kvm is usable.",
            }
          : {
              id: "kvm",
              platform: "android",
              label: "KVM",
              state: "missing",
              detail:
                kvm === "missing"
                  ? "/dev/kvm does not exist, so the emulator has no hardware acceleration."
                  : "/dev/kvm exists but this user cannot open it.",
              fix:
                kvm === "missing"
                  ? "Turn on virtualization (VT-x or AMD-V) in the firmware, or use a VM type with nested virtualization, then `sudo modprobe kvm`."
                  : "sudo usermod -aG kvm $USER, then log out and back in.",
            },
      );
    const avd = androidRecord(registry);
    const avdListed = avd ? ownsAvd(host, avd) : false;
    const running =
      avd && avdListed && exists(tools.adb) ? await emulatorRunning(host, tools, avd) : false;
    add(
      avd && avdListed
        ? {
            id: "android_emulator",
            platform: "android",
            label: "Emulator",
            state: running ? "ok" : "warning",
            detail: `${avd.name} (${avd.image}) ${running ? `running as ${avd.serial}` : "is not running"}`,
            ...(running ? {} : { fix: `${cli} factory devices provision --platform android` }),
          }
        : {
            id: "android_emulator",
            platform: "android",
            label: "Emulator",
            state: "missing",
            detail: avd
              ? `The recorded AVD ${avd.name} is gone or no longer the one Anduril created.`
              : "Anduril has not created a verification emulator.",
            fix: `${cli} factory devices provision --platform android`,
          },
    );
  }

  const readyFor = (platform: "ios" | "android") => {
    const own = checks.filter((check) => check.platform === platform);
    return own.length > 0 && own.every((check) => check.state === "ok");
  };
  return {
    host: { platform: host.platform, arch: host.arch },
    checks,
    registry,
    ready: { ios: readyFor("ios"), android: readyFor("android") },
  };
};

// ── Provision ───────────────────────────────────────────────────────────────

export interface ProvisionContext {
  readonly host: DeviceHost;
  readonly paths: DevicePaths;
  /** Who asked, for the audit log. */
  readonly actor: string;
  readonly cli: string;
  readonly signal?: AbortSignal;
  readonly progress: (line: string) => void;
}

export interface ProvisionResult<D> {
  readonly device: D;
  readonly created: boolean;
  readonly started: boolean;
}

const freePort = async (
  host: DeviceHost,
  range: { readonly first: number; readonly last: number },
  step: number,
  taken: ReadonlySet<number>,
  preferred?: number,
) => {
  if (preferred !== undefined && !taken.has(preferred) && (await host.portFree(preferred)))
    return preferred;
  for (let port = range.first; port <= range.last; port += step)
    if (
      !taken.has(port) &&
      (await host.portFree(port)) &&
      (step === 1 || (await host.portFree(port + 1)))
    )
      return port;
  return null;
};

const provisionIosNow = async (
  context: ProvisionContext,
  options: { readonly deviceType?: string; readonly runtime?: string },
): Promise<ProvisionResult<IosDevice>> => {
  const { host, paths, signal, progress } = context;
  if (host.platform !== "darwin") throw new DeviceError({ message: IOS_NEEDS_MAC });
  const listed = await simDevices(host);
  const recorded = iosRecord(readRegistry(paths));
  const found = recorded && listed.find((device) => device.udid === recorded.udid);
  // A simulator renamed since Anduril made it is no longer provably its own, as remove agrees.
  const live = found && found.name === recorded.name ? found : undefined;
  let device: IosDevice;
  let created = false;
  if (recorded && live) {
    device = recorded;
    progress(`Reusing simulator ${device.name} ${device.udid}.`);
  } else {
    if (recorded) {
      progress(
        found
          ? `The recorded simulator ${recorded.udid} is now named ${found.name}, so Anduril leaves it alone and creates a new one.`
          : `The recorded simulator ${recorded.udid} is gone; creating a new one.`,
      );
      updateRegistry(paths, (registry) => withoutDevice(registry, "ios"));
    }
    const foreign = listed.find((candidate) => candidate.name === IOS_SIMULATOR_NAME);
    if (foreign)
      throw new DeviceError({
        message: `A simulator named ${IOS_SIMULATOR_NAME} (${foreign.udid}) exists, but Anduril did not create it, so it was left alone. Delete or rename it yourself, then provision again.`,
      });
    const runtimes = await iosRuntimes(host);
    const runtime = options.runtime
      ? runtimes.find(
          (candidate) =>
            candidate.identifier === options.runtime ||
            candidate.version === options.runtime ||
            candidate.name === options.runtime,
        )
      : runtimes[0];
    if (!runtime)
      throw new DeviceError({
        message: options.runtime
          ? `No available iOS runtime matches ${options.runtime}. Installed: ${runtimes.map((candidate) => candidate.version).join(", ") || "none"}.`
          : "No iOS simulator runtime is installed. Run `xcodebuild -downloadPlatform iOS`.",
      });
    const iphones = (runtime.supportedDeviceTypes ?? []).filter((type) =>
      type.productFamily ? type.productFamily === "iPhone" : type.name.startsWith("iPhone"),
    );
    const type = options.deviceType
      ? (runtime.supportedDeviceTypes ?? []).find(
          (candidate) =>
            candidate.name === options.deviceType || candidate.identifier === options.deviceType,
        )
      : defaultIphone(iphones, await iosDeviceTypes(host));
    if (!type)
      throw new DeviceError({
        message: options.deviceType
          ? `iOS ${runtime.version} has no device type ${options.deviceType}. iPhones it offers: ${iphones.map((candidate) => candidate.name).join(", ")}.`
          : `iOS ${runtime.version} offers no iPhone device type.`,
      });
    const taken = new Set(readRegistry(paths).wdaProcesses.map((process) => process.port));
    const wdaPort = await freePort(host, WDA_PORTS, 1, taken);
    if (wdaPort === null)
      throw new DeviceError({
        message: `No free port between ${WDA_PORTS.first} and ${WDA_PORTS.last} for WebDriverAgent.`,
      });
    stopped(signal, "creating the simulator");
    progress(`Creating simulator ${IOS_SIMULATOR_NAME} (${type.name}, iOS ${runtime.version}).`);
    // Not stopped part way: CoreSimulator may finish creating it anyway, so it is recorded first.
    const made = await host.exec("xcrun", [
      "simctl",
      "create",
      IOS_SIMULATOR_NAME,
      type.identifier,
      runtime.identifier,
    ]);
    const udid = made.stdout.trim();
    if (made.code !== 0 || !/^[0-9A-F-]{36}$/i.test(udid))
      throw new DeviceError({
        message: `xcrun simctl create failed: ${tail(made.stderr || made.stdout)}`,
      });
    device = {
      platform: "ios",
      name: IOS_SIMULATOR_NAME,
      udid,
      deviceType: type.name,
      runtime: runtime.name ?? `iOS ${runtime.version}`,
      wdaPort,
      createdAtMs: host.now(),
    };
    updateRegistry(paths, (registry) => ({
      ...withoutDevice(registry, "ios"),
      devices: [...withoutDevice(registry, "ios").devices, device],
    }));
    audit(host, paths, context.actor, "create_simulator", {
      udid,
      deviceType: type.name,
      runtime: device.runtime,
    });
    created = true;
    stopped(signal, "creating the simulator; it is recorded, so `devices remove` deletes it");
  }
  const state = live?.state ?? "Shutdown";
  if (state !== "Booted") {
    progress(`Booting ${device.udid}.`);
    await host.exec("xcrun", ["simctl", "boot", device.udid]);
    stopped(signal, "booting the simulator");
    const booted = await host.exec("xcrun", ["simctl", "bootstatus", device.udid, "-b"], {
      timeoutMs: BOOT_TIMEOUT_MS * 2,
      ...(signal ? { signal } : {}),
    });
    if (signal?.aborted) await host.exec("xcrun", ["simctl", "shutdown", device.udid]);
    stopped(signal, "booting the simulator; it was shut down");
    if (booted.code !== 0)
      throw new DeviceError({
        message: `Simulator ${device.udid} did not boot: ${tail(booted.stderr || booted.stdout)}`,
      });
  }
  return { device, created, started: state !== "Booted" };
};

const provisionAndroidNow = async (
  context: ProvisionContext,
  options: { readonly image?: string; readonly installImage?: string },
): Promise<ProvisionResult<AndroidDevice>> => {
  const { host, paths, signal, progress, cli } = context;
  if (options.installImage !== undefined && !INSTALL_IMAGE.test(options.installImage))
    throw new DeviceError({
      message: `--install-image takes a system image id like "${suggestedImage(host)}", not ${JSON.stringify(options.installImage)}.`,
    });
  const recordedAtStart = androidRecord(readRegistry(paths));
  // A device Anduril made is handled with the SDK it was made with.
  const tools = androidTools(host, recordedAtStart?.sdk);
  if (!tools)
    throw new DeviceError({
      message: `No Android SDK: set ANDROID_HOME or install the command-line tools. \`${cli} factory devices status\` says what to install.`,
    });
  for (const [label, path] of [
    ["adb", tools.adb],
    ["the emulator", tools.emulator],
    ["avdmanager", tools.avdmanager],
  ] as const)
    if (!exists(path))
      throw new DeviceError({
        message: `${path} does not exist, so ${label} cannot run. Run \`${cli} factory devices status\` for what to install.`,
      });
  const kvm = kvmState(host);
  if (kvm === "missing" || kvm === "no_access")
    progress(
      kvm === "missing"
        ? "Warning: /dev/kvm does not exist, so the emulator may refuse to start or run very slowly."
        : "Warning: this user cannot open /dev/kvm; add it to the kvm group.",
    );

  if (options.installImage) {
    if (!exists(tools.sdkmanager))
      throw new DeviceError({
        message: `${tools.sdkmanager} does not exist; install "cmdline-tools;latest" first.`,
      });
    if (!installedImages(host, tools.sdk).includes(options.installImage)) {
      progress(`Installing ${options.installImage} with sdkmanager. Press Ctrl-C to stop.`);
      let last = "";
      const installed = await androidExec(
        host,
        tools,
        tools.sdkmanager,
        ["--install", options.installImage],
        {
          timeoutMs: 3_600_000,
          input: "y\n".repeat(20),
          ...(signal ? { signal } : {}),
          onLine: (line) => {
            const percent = /(\d+)%/.exec(line)?.[1];
            const shown = percent ? `${percent}%` : line.trim();
            if (shown !== last && (!percent || Number(percent) % 10 === 0)) progress(`  ${shown}`);
            last = shown;
          },
        },
      );
      stopped(signal, "installing the system image");
      if (installed.code !== 0)
        throw new DeviceError({
          message: `sdkmanager could not install ${options.installImage}: ${tail(installed.stderr || installed.stdout)}`,
        });
      audit(host, paths, context.actor, "install_system_image", { image: options.installImage });
    }
  }

  const avds = await listedAvds(host, tools);
  const recorded = androidRecord(readRegistry(paths));
  let device: AndroidDevice;
  let created = false;
  if (recorded && ownsAvd(host, recorded)) {
    device = recorded;
    progress(`Reusing AVD ${device.name}.`);
  } else {
    if (recorded) {
      progress(
        avdFolder(host, recorded.name) === null
          ? `The recorded AVD ${recorded.name} is gone; creating a new one.`
          : `The AVD named ${recorded.name} is no longer the one Anduril created, so Anduril forgets it and leaves it alone.`,
      );
      updateRegistry(paths, (registry) => withoutDevice(registry, "android"));
    }
    if (avds.includes(ANDROID_AVD_NAME) || avdFolder(host, ANDROID_AVD_NAME) !== null)
      throw new DeviceError({
        message: `An AVD named ${ANDROID_AVD_NAME} exists, but Anduril did not create it, so it was left alone. Delete or rename it yourself, then provision again.`,
      });
    const images = installedImages(host, tools.sdk);
    const image = options.image ?? options.installImage ?? images[0];
    if (!image || !images.includes(image))
      throw new DeviceError({
        message: image
          ? `System image ${image} is not installed. Install it with \`sdkmanager "${image}"\`, or rerun with --install-image "${image}".`
          : `No Android system image for ${androidAbi(host)} is installed. Install one with \`sdkmanager "${suggestedImage(host)}"\`, or rerun with --install-image "${suggestedImage(host)}".`,
      });
    stopped(signal, "creating the AVD");
    progress(`Creating AVD ${ANDROID_AVD_NAME} from ${image}.`);
    const create = (extra: ReadonlyArray<string>) =>
      androidExec(
        host,
        tools,
        tools.avdmanager,
        ["create", "avd", "-n", ANDROID_AVD_NAME, "-k", image, ...extra],
        {
          input: "no\n",
        },
      );
    // Not stopped part way, so the AVD it makes is always marked and recorded.
    let made = await create(["-d", "pixel_8"]);
    if (made.code !== 0) made = await create([]);
    const avdPath = made.code === 0 ? avdFolder(host, ANDROID_AVD_NAME) : null;
    if (avdPath === null)
      throw new DeviceError({
        message: `avdmanager could not create the AVD: ${tail(made.stderr || made.stdout)}`,
      });
    const owner = NodeCrypto.randomUUID();
    NodeFS.writeFileSync(NodePath.join(avdPath, AVD_OWNER_FILE), `${owner}\n`);
    device = {
      platform: "android",
      name: ANDROID_AVD_NAME,
      image,
      port: 0,
      serial: "",
      emulatorPid: null,
      sdk: tools.sdk,
      avdPath,
      owner,
      createdAtMs: host.now(),
    };
    const next = device;
    updateRegistry(paths, (registry) => ({
      ...withoutDevice(registry, "android"),
      devices: [...withoutDevice(registry, "android").devices, next],
    }));
    audit(host, paths, context.actor, "create_avd", { name: ANDROID_AVD_NAME, image, avdPath });
    created = true;
    stopped(signal, "creating the AVD; it is recorded, so `devices remove` deletes it");
  }

  if (device.serial && (await emulatorRunning(host, tools, device)))
    return { device, created, started: false };

  const running = new Set(await listedSerials(host, tools));
  const taken = new Set(
    [...running].flatMap((serial) => {
      const port = Number(/^emulator-(\d+)$/.exec(serial)?.[1]);
      return Number.isInteger(port) ? [port] : [];
    }),
  );
  const port = await freePort(host, EMULATOR_PORTS, 2, taken, device.port || undefined);
  if (port === null)
    throw new DeviceError({
      message: `No free emulator port between ${EMULATOR_PORTS.first} and ${EMULATOR_PORTS.last}.`,
    });
  const serial = `emulator-${port}`;
  stopped(signal, "starting the emulator");
  progress(`Starting ${device.name} as ${serial}, with no window.`);
  const pid = host.spawnDetached(
    tools.emulator,
    [
      "-avd",
      device.name,
      "-port",
      String(port),
      "-no-window",
      "-no-audio",
      "-no-boot-anim",
      "-no-snapshot-save",
    ],
    { logFile: NodePath.join(paths.logs, `${device.name}.log`), env: tools.env },
  );
  device = { ...device, port, serial, emulatorPid: pid };
  const started = device;
  updateRegistry(paths, (registry) => ({
    ...withoutDevice(registry, "android"),
    devices: [...withoutDevice(registry, "android").devices, started],
  }));
  audit(host, paths, context.actor, "start_emulator", { name: device.name, serial, pid });

  const deadline = host.now() + BOOT_TIMEOUT_MS;
  let ours = false;
  let shown = 0;
  for (;;) {
    if (signal?.aborted) {
      host.stopGroup(pid);
      throw new DeviceError({
        message: `Stopped while ${serial} booted; the emulator was stopped.`,
      });
    }
    if (!host.isAlive(pid))
      throw new DeviceError({
        message: `The emulator exited while booting. See ${NodePath.join(paths.logs, `${device.name}.log`)}.`,
      });
    if (!ours) {
      const name = await avdNameOn(host, tools, serial);
      if (name !== null && name !== "" && name !== device.name) {
        host.stopGroup(pid);
        throw new DeviceError({
          message: `${serial} answers as ${name}, not ${device.name}, so it was not used.`,
        });
      }
      ours = name === device.name;
    }
    if (ours) {
      const booted = await androidExec(
        host,
        tools,
        tools.adb,
        ["-s", serial, "shell", "getprop", "sys.boot_completed"],
        {
          timeoutMs: 10_000,
        },
      );
      if (booted.stdout.trim() === "1") break;
    }
    if (host.now() > deadline) {
      host.stopGroup(pid);
      throw new DeviceError({
        message: `${serial} did not finish booting in ${BOOT_TIMEOUT_MS / 1000} s; the emulator was stopped.`,
      });
    }
    const waited = Math.floor((host.now() - (deadline - BOOT_TIMEOUT_MS)) / 30_000);
    if (waited > shown) {
      shown = waited;
      progress(`  still booting (${waited * 30} s)`);
    }
    await host.sleep(2_000, signal);
  }
  for (const setting of [
    "window_animation_scale",
    "transition_animation_scale",
    "animator_duration_scale",
  ])
    await androidExec(host, tools, tools.adb, [
      "-s",
      serial,
      "shell",
      "settings",
      "put",
      "global",
      setting,
      "0",
    ]);
  await androidExec(host, tools, tools.adb, ["-s", serial, "shell", "wm", "dismiss-keyguard"]);
  return { device, created, started: true };
};

// ── Remove ──────────────────────────────────────────────────────────────────

export interface RemoveOutcome {
  readonly platform: "ios" | "android";
  readonly name: string;
  readonly id: string;
  readonly removed: boolean;
  readonly detail: string;
}

/** Whether the process Anduril recorded for a WebDriverAgent is still that xcodebuild run. */
const isOurWda = async (host: DeviceHost, run: { readonly pid: number; readonly udid: string }) => {
  if (!host.isAlive(run.pid)) return false;
  const command = await host.exec("ps", ["-o", "command=", "-p", String(run.pid)], {
    timeoutMs: 5_000,
  });
  return (
    command.code === 0 &&
    command.stdout.includes("test-without-building") &&
    command.stdout.includes(run.udid)
  );
};

/** Stops each WebDriverAgent Anduril started, but only while it is still that xcodebuild run. */
const stopWdaProcesses = async (context: ProvisionContext, udid: string | null) => {
  const { host, paths } = context;
  const registry = readRegistry(paths);
  for (const run of registry.wdaProcesses.filter(
    (process) => udid === null || process.udid === udid,
  )) {
    if (await isOurWda(host, run)) {
      host.stopGroup(run.pid);
      audit(host, paths, context.actor, "stop_wda", { udid: run.udid, pid: run.pid });
    }
  }
  updateRegistry(paths, (current) => ({
    ...current,
    wdaProcesses: current.wdaProcesses.filter((process) => udid !== null && process.udid !== udid),
  }));
};

const removeDevicesNow = async (
  context: ProvisionContext,
  platform: "ios" | "android" | "all",
): Promise<ReadonlyArray<RemoveOutcome>> => {
  const { host, paths, progress } = context;
  const outcomes: Array<RemoveOutcome> = [];
  const registry = readRegistry(paths);
  const sim = platform === "android" ? undefined : iosRecord(registry);
  if (sim) {
    if (host.platform !== "darwin") throw new DeviceError({ message: IOS_NEEDS_MAC });
    await stopWdaProcesses(context, sim.udid);
    const live = (await simDevices(host)).find((device) => device.udid === sim.udid);
    if (!live) {
      outcomes.push({
        platform: "ios",
        name: sim.name,
        id: sim.udid,
        removed: true,
        detail: "was already gone",
      });
    } else if (live.name !== sim.name) {
      outcomes.push({
        platform: "ios",
        name: sim.name,
        id: sim.udid,
        removed: false,
        detail: `is now named ${live.name}, so it was left alone and forgotten`,
      });
    } else {
      progress(`Deleting simulator ${sim.name} ${sim.udid}.`);
      if (live.state !== "Shutdown") await host.exec("xcrun", ["simctl", "shutdown", sim.udid]);
      const deleted = await host.exec("xcrun", ["simctl", "delete", sim.udid]);
      if (deleted.code !== 0)
        throw new DeviceError({
          message: `xcrun simctl delete ${sim.udid} failed: ${tail(deleted.stderr)}`,
        });
      audit(host, paths, context.actor, "delete_simulator", { udid: sim.udid });
      outcomes.push({
        platform: "ios",
        name: sim.name,
        id: sim.udid,
        removed: true,
        detail: "deleted",
      });
    }
    updateRegistry(paths, (current) => withoutDevice(current, "ios"));
  }
  const avd = platform === "ios" ? undefined : androidRecord(registry);
  if (avd && !ownsAvd(host, avd)) {
    const gone = avdFolder(host, avd.name) === null;
    outcomes.push({
      platform: "android",
      name: avd.name,
      id: avd.serial || avd.name,
      removed: gone,
      detail: gone
        ? "was already gone"
        : "is no longer the AVD Anduril created, so it was left alone and forgotten",
    });
    updateRegistry(paths, (current) => withoutDevice(current, "android"));
  } else if (avd) {
    const tools = androidTools(host, avd.sdk);
    if (!tools)
      throw new DeviceError({ message: "No Android SDK, so the recorded AVD cannot be removed." });
    if (avd.serial && (await emulatorRunning(host, tools, avd))) {
      progress(`Stopping ${avd.serial}.`);
      await androidExec(host, tools, tools.adb, ["-s", avd.serial, "emu", "kill"], {
        timeoutMs: 15_000,
      });
      for (
        let tries = 0;
        tries < 30 && (await listedSerials(host, tools)).includes(avd.serial);
        tries++
      )
        await host.sleep(1_000);
    }
    if (avd.emulatorPid !== null && host.isAlive(avd.emulatorPid)) {
      const command = await host.exec("ps", ["-o", "command=", "-p", String(avd.emulatorPid)], {
        timeoutMs: 5_000,
      });
      if (command.stdout.includes(`-avd ${avd.name}`)) host.stopGroup(avd.emulatorPid);
    }
    progress(`Deleting AVD ${avd.name}.`);
    const deleted = await androidExec(host, tools, tools.avdmanager, [
      "delete",
      "avd",
      "-n",
      avd.name,
    ]);
    if (deleted.code !== 0)
      throw new DeviceError({
        message: `avdmanager delete avd -n ${avd.name} failed: ${tail(deleted.stderr || deleted.stdout)}`,
      });
    audit(host, paths, context.actor, "delete_avd", { name: avd.name });
    outcomes.push({
      platform: "android",
      name: avd.name,
      id: avd.serial || avd.name,
      removed: true,
      detail: "deleted",
    });
    updateRegistry(paths, (current) => withoutDevice(current, "android"));
  }
  return outcomes;
};

// ── WebDriverAgent ──────────────────────────────────────────────────────────

/** The WebDriverAgent project folder in an appium-ios checkout, or the folder itself. */
const wdaProjectFolder = (source: string) =>
  [source, NodePath.join(source, "packages", "webdriveragent")].find((folder) =>
    exists(NodePath.join(folder, "WebDriverAgent.xcodeproj")),
  ) ?? null;

const readVersion = (folder: string) => {
  try {
    const parsed = JSON.parse(
      NodeFS.readFileSync(NodePath.join(folder, "package.json"), "utf8"),
    ) as {
      version?: unknown;
    };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
};

/** git with no hooks, no fsmonitor and no file:// remotes; its environment has no GIT_CONFIG_*. */
const git = (host: DeviceHost, args: ReadonlyArray<string>, options: ExecOptions = {}) =>
  host.exec(
    "git",
    [
      "-c",
      "protocol.file.allow=never",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { timeoutMs: 30_000, ...options },
  );

const headCommit = async (host: DeviceHost, folder: string) => {
  const head = await git(host, ["-C", folder, "rev-parse", "HEAD"]);
  return head.code === 0 ? head.stdout.trim() : null;
};

/** Why Anduril's clone is not the copy of appium-ios it downloaded, or null when it is. */
const cloneProblem = async (host: DeviceHost, clone: string, downloaded: string | null) => {
  const head = await headCommit(host, clone);
  if (downloaded === null) return "Anduril has no record of downloading it";
  if (head !== downloaded) return `it is at commit ${head ?? "unknown"}, not ${downloaded}`;
  const origin = await git(host, ["-C", clone, "remote", "get-url", "origin"]);
  const url = origin.stdout.trim();
  if (origin.code !== 0 || url !== WDA_REPOSITORY)
    return `its origin is ${url || "missing"}, not ${WDA_REPOSITORY}`;
  const status = await git(host, [
    "-C",
    clone,
    "status",
    "--porcelain",
    "--ignored",
    "--untracked-files=all",
  ]);
  if (status.code !== 0) return `git status failed: ${tail(status.stderr)}`;
  if (status.stdout.trim() !== "") return "it has files that differ from the download";
  return null;
};

const findXctestrun = (products: string) => {
  if (!exists(products)) return null;
  const name = NodeFS.readdirSync(products).find((entry) => entry.endsWith(".xctestrun"));
  return name ? NodePath.join(products, name) : null;
};

export interface WdaBuildResult {
  readonly build: WdaBuild;
  readonly reused: boolean;
}

const buildWdaNow = async (
  context: ProvisionContext,
  options: { readonly source?: string },
): Promise<WdaBuildResult> => {
  const { host, paths, signal, progress } = context;
  if (host.platform !== "darwin") throw new DeviceError({ message: IOS_NEEDS_MAC });
  let source = options.source
    ? NodePath.resolve(options.source)
    : NodePath.join(paths.wdaCache, "appium-ios");
  if (!options.source && !exists(source)) {
    progress(`Downloading ${WDA_REPOSITORY}. Press Ctrl-C to stop.`);
    const partial = `${source}.partial`;
    NodeFS.rmSync(partial, { recursive: true, force: true });
    NodeFS.mkdirSync(paths.wdaCache, { recursive: true });
    let last = "";
    const cloned = await git(
      host,
      ["clone", "--depth", "1", "--progress", WDA_REPOSITORY, partial],
      {
        timeoutMs: 1_800_000,
        ...(signal ? { signal } : {}),
        onLine: (line) => {
          const step = /^(Receiving objects|Resolving deltas):\s+(\d+)%/.exec(line);
          const shown = step ? `${step[1]} ${Math.floor(Number(step[2]) / 25) * 25}%` : "";
          if (shown && shown !== last) progress(`  ${shown}`);
          last = shown || last;
        },
      },
    );
    if (signal?.aborted || cloned.code !== 0) {
      NodeFS.rmSync(partial, { recursive: true, force: true });
      stopped(signal, "downloading WebDriverAgent");
      throw new DeviceError({
        message: `git clone ${WDA_REPOSITORY} failed: ${tail(cloned.stderr)}`,
      });
    }
    NodeFS.renameSync(partial, source);
    const downloaded = await headCommit(host, source);
    updateRegistry(paths, (registry) => ({ ...registry, wdaCloneCommit: downloaded }));
    audit(host, paths, context.actor, "download_wda", {
      repository: WDA_REPOSITORY,
      commit: downloaded,
    });
  }
  if (!options.source) {
    const problem = await cloneProblem(host, source, readRegistry(paths).wdaCloneCommit);
    if (problem)
      throw new DeviceError({
        message: `Anduril's clone in ${source} was changed: ${problem}. Nothing was built. Delete that folder and run \`${context.cli} factory devices wda build\` again to download a fresh copy.`,
      });
  }
  if (host.env.DEVELOPER_DIR)
    progress(
      "DEVELOPER_DIR is set, but Anduril builds with the Xcode `xcode-select -p` names, as the iOS verifier runs it.",
    );
  const folder = wdaProjectFolder(source);
  if (!folder)
    throw new DeviceError({
      message: `${source} has no WebDriverAgent.xcodeproj, in it or in packages/webdriveragent. Pass an appium-ios checkout or its packages/webdriveragent folder.`,
    });
  source = folder;
  const version = readVersion(folder) ?? "unknown";
  const commit = await headCommit(host, folder);
  const xcodeVersion = await host.exec("xcodebuild", ["-version"], { timeoutMs: 30_000 });
  if (xcodeVersion.code !== 0)
    throw new DeviceError({ message: "xcodebuild did not run; install Xcode first." });
  const xcode = xcodeVersion.stdout.trim().replace(/\n/g, " ");
  const key = `${version}-${(commit ?? "nogit").slice(0, 12)}-${xcode.replace(/[^A-Za-z0-9.]+/g, "_")}`;
  const target = NodePath.join(paths.wdaCache, "builds", key);
  const recorded = readRegistry(paths).wda;
  const cached = findXctestrun(NodePath.join(target, "Build", "Products"));
  if (cached && recorded?.xctestrun === cached) {
    progress(`Reusing WebDriverAgent ${version} built with ${xcode}.`);
    return { build: recorded, reused: true };
  }
  if (!cached) {
    const partial = `${target}.partial`;
    NodeFS.rmSync(partial, { recursive: true, force: true });
    progress(
      `Building WebDriverAgent ${version} with ${xcode}. This takes a few minutes; press Ctrl-C to stop.`,
    );
    let compiled = 0;
    const built = await host.exec(
      "xcodebuild",
      [
        "build-for-testing",
        "-project",
        NodePath.join(folder, "WebDriverAgent.xcodeproj"),
        "-scheme",
        "WebDriverAgentRunner",
        "-destination",
        "generic/platform=iOS Simulator",
        "-derivedDataPath",
        partial,
        `ARCHS=${host.arch === "arm64" ? "arm64" : "x86_64"}`,
        "CODE_SIGNING_ALLOWED=NO",
      ],
      {
        timeoutMs: 3_600_000,
        ...(signal ? { signal } : {}),
        onLine: (line) => {
          if (/^(CompileC|SwiftCompile|CompileSwift) /.test(line) && ++compiled % 50 === 0)
            progress(`  compiled ${compiled} files`);
          else if (/^\*\* /.test(line)) progress(`  ${line.trim()}`);
        },
      },
    );
    if (signal?.aborted || built.code !== 0) {
      const log = NodePath.join(paths.logs, "wda-build.log");
      NodeFS.mkdirSync(paths.logs, { recursive: true });
      NodeFS.writeFileSync(log, `${built.stdout}\n${built.stderr}`);
      NodeFS.rmSync(partial, { recursive: true, force: true });
      stopped(signal, "building WebDriverAgent");
      throw new DeviceError({
        message: `WebDriverAgent did not build. The full output is in ${log}.`,
      });
    }
    NodeFS.rmSync(target, { recursive: true, force: true });
    NodeFS.renameSync(partial, target);
  }
  const xctestrun = findXctestrun(NodePath.join(target, "Build", "Products"));
  if (!xctestrun)
    throw new DeviceError({
      message: `The WebDriverAgent build in ${target} has no .xctestrun file.`,
    });
  const build: WdaBuild = { version, commit, xcode, source, xctestrun, builtAtMs: host.now() };
  updateRegistry(paths, (registry) => ({ ...registry, wda: build }));
  audit(host, paths, context.actor, "build_wda", { version, commit, xcode });
  return { build, reused: cached !== null };
};

/** Whether `path`, with links resolved, lies inside `folder`. */
const insideFolder = (folder: string, path: string) => {
  try {
    const root = NodeFS.realpathSync(folder);
    return NodeFS.realpathSync(path).startsWith(root + NodePath.sep);
  } catch {
    return false;
  }
};

export function provisionedWdaProblem(
  paths: DevicePaths,
  udid: string,
  registry = readRegistry(paths),
) {
  if (iosRecord(registry)?.udid !== udid)
    return `Simulator ${udid} is not the one Anduril created, so WebDriverAgent was not started on it.`;
  const wda = registry.wda;
  if (!wda || !exists(wda.xctestrun)) return "Anduril has no WebDriverAgent build to start.";
  if (!insideFolder(NodePath.join(paths.wdaCache, "builds"), wda.xctestrun))
    return "The recorded WebDriverAgent build is outside Anduril's cache, so it was not started. Run `devices wda build` again.";
  return null;
}

/**
 * Starts WebDriverAgent from Anduril's own build on a simulator Anduril created, when nothing
 * answers on the port yet. Returns null when Anduril's WebDriverAgent answers there, or why not.
 */
export const startWdaOnDemand = async (
  host: DeviceHost,
  paths: DevicePaths,
  target: { readonly udid: string; readonly port: number },
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
): Promise<string | null> => {
  // Nothing is contacted, not even the port, unless the simulator and the build are Anduril's.
  const registry = readRegistry(paths);
  const problem = provisionedWdaProblem(paths, target.udid, registry);
  if (problem) return problem;
  const wda = registry.wda;
  if (!wda) return "Anduril has no WebDriverAgent build to start.";
  const url = `http://127.0.0.1:${target.port}/status`;
  if (await host.httpOk(url)) {
    const run = registry.wdaProcesses.find(
      (process) => process.udid === target.udid && process.port === target.port,
    );
    return run && (await isOurWda(host, run))
      ? null
      : `Something already answers on port ${target.port}, but it is not the WebDriverAgent Anduril started, so Anduril started none.`;
  }
  const pid = host.spawnDetached(
    "xcodebuild",
    [
      "test-without-building",
      "-xctestrun",
      wda.xctestrun,
      "-destination",
      `platform=iOS Simulator,id=${target.udid}`,
    ],
    {
      logFile: NodePath.join(paths.logs, `wda-${target.udid}.log`),
      env: toolEnvironment(host, {
        USE_PORT: String(target.port),
        TEST_RUNNER_USE_PORT: String(target.port),
      }),
    },
  );
  updateRegistry(paths, (current) => ({
    ...current,
    wdaProcesses: [
      ...current.wdaProcesses.filter((process) => process.udid !== target.udid),
      { udid: target.udid, port: target.port, pid, startedAtMs: host.now() },
    ],
  }));
  audit(host, paths, "verifier", "start_wda", { udid: target.udid, port: target.port, pid });
  const deadline = host.now() + (options.timeoutMs ?? WDA_START_TIMEOUT_MS);
  while (host.now() < deadline) {
    if (options.signal?.aborted) break;
    if (!host.isAlive(pid))
      return `WebDriverAgent exited while starting. See ${NodePath.join(paths.logs, `wda-${target.udid}.log`)}.`;
    if (await host.httpOk(url)) return null;
    await host.sleep(2_000, options.signal);
  }
  host.stopGroup(pid);
  return `WebDriverAgent did not answer on port ${target.port} in time, so it was stopped. See ${NodePath.join(paths.logs, `wda-${target.udid}.log`)}.`;
};

// Each change to the machine runs under the device lock.

export const provisionIos = (
  context: ProvisionContext,
  options: Parameters<typeof provisionIosNow>[1],
) => withDeviceLock(context, () => provisionIosNow(context, options));

export const provisionAndroid = (
  context: ProvisionContext,
  options: Parameters<typeof provisionAndroidNow>[1],
) => withDeviceLock(context, () => provisionAndroidNow(context, options));

export const removeDevices = (context: ProvisionContext, platform: "ios" | "android" | "all") =>
  withDeviceLock(context, () => removeDevicesNow(context, platform));

export const buildWda = (context: ProvisionContext, options: { readonly source?: string }) =>
  withDeviceLock(context, () => buildWdaNow(context, options));
