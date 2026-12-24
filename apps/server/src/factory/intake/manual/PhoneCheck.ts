// oxlint-disable effecttsgo/node-builtin-import -- Run only fixed, read-only host tool commands.
import { installedTool, hostToolEnvironment } from "../../verification/TrustedTools.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import type {
  AndroidVerifierPresetConfig,
  IosVerifierPresetConfig,
} from "@t3tools/contracts/factoryPlugins";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ServerConfig } from "../../../config.ts";
import { devicePaths, provisionedWdaProblem } from "../../devices/MobileDevices.ts";
import { listedDevice } from "../../plugins/verifiers/ios/IosSimulatorDriver.ts";
import {
  LSOF_BIN,
  lsofListenerArgs,
  singleListenerPid,
  parseMobileBuildCommand,
} from "../../plugins/verifiers/MobileBuild.ts";
import { isAllowedToolPath } from "../../plugins/verifiers/presets/PresetLoader.ts";
import { probeIsolation, isolationProblem } from "../../verification/CandidateIsolation.ts";

type Phone = AndroidVerifierPresetConfig | IosVerifierPresetConfig;

const readTool = (repo: string | undefined, file: string, args: string[]) =>
  Effect.tryPromise({
    try: async (signal) =>
      (
        await NodeUtil.promisify(NodeChildProcess.execFile)(
          installedTool(file, repo ? [repo] : []),
          args,
          {
            env: hostToolEnvironment(process.env, repo ? [repo] : []),
            signal,
            timeout: 2500,
            killSignal: "SIGKILL",
            maxBuffer: 1024 * 1024,
            encoding: "utf8",
          },
        )
      ).stdout.trim(),
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));

export const phoneProblems = {
  isolation: isolationProblem,
  command: "Choose a supported build command in the phone settings and check again.",
  android: "Choose an Android emulator and use adb in Android settings.",
  adb: "Check that adb is installed and start the selected Android emulator. Then check again.",
  avd: "Start the Android emulator named in Android settings and check again.",
  ios: "Choose a specific simulator in iOS settings and check the Xcode installation.",
  port: "Choose a valid WebDriverAgent port in iOS settings.",
  wda: "Start WebDriverAgent for the selected iOS simulator and check again.",
  reader: "Set up WebDriverAgent or Argent to read the iOS screen and check again.",
  xcode:
    "Install Xcode and select it as the active developer directory before checking the iOS app.",
  simulator: "Check that Xcode is installed and choose an available simulator in iOS settings.",
  timeout: "The phone check timed out. Check the tools and device on this computer and try again.",
} as const;
type PhoneProblem = keyof typeof phoneProblems;

// Use only the settings read by the probe as a structural key. Never cache account or sign-in details.
export function phoneInput(preset: Phone, repo?: string) {
  const build = {
    repo,
    buildCommand: preset.buildCommand,
    buildRecipe: preset.buildRecipe !== undefined,
  };
  return preset.platform === "android"
    ? ({
        ...build,
        platform: preset.platform,
        emulatorSerial: preset.emulatorSerial ?? preset.deviceId,
        emulatorDriver: preset.emulatorDriver,
        emulatorAvdName: preset.emulatorAvdName,
        adb: preset.toolPaths?.["adb"] ?? "adb",
      } as const)
    : ({
        ...build,
        platform: preset.platform,
        simulatorUdid: preset.simulatorUdid,
        simulatorDeviceName: preset.simulatorDeviceName,
        wdaPort: preset.wdaPort,
        argent: preset.toolPaths?.["argent"],
        xcrun: preset.toolPaths?.["xcrun"] ?? "xcrun",
      } as const);
}
type PhoneInput = ReturnType<typeof phoneInput>;

const probe = Effect.fn("PhoneCheck.probe")(function* (
  preset: PhoneInput,
): Effect.fn.Return<PhoneProblem | null> {
  if (
    (preset.buildCommand !== undefined) === preset.buildRecipe ||
    (preset.buildCommand && "refusal" in parseMobileBuildCommand(preset.buildCommand))
  )
    return "command";
  const read = readTool.bind(null, preset.repo);
  if (!(yield* Effect.promise(() => probeIsolation(preset.repo)))) return "isolation";
  if (preset.platform === "android") {
    const serial = preset.emulatorSerial;
    const adb = preset.adb;
    if (!serial || preset.emulatorDriver === "agent_device" || !isAllowedToolPath("adb", adb))
      return "android";
    const state = yield* read(adb, ["-s", serial, "get-state"]);
    if (state !== "device") return "adb";
    if (
      preset.emulatorAvdName &&
      (yield* read(adb, ["-s", serial, "emu", "avd", "name"]))?.split(/\r?\n/)[0] !==
        preset.emulatorAvdName
    )
      return "avd";
    return null;
  }
  const udid = preset.simulatorUdid?.trim();
  const xcrun = preset.xcrun;
  if (!udid || udid === "booted" || !isAllowedToolPath("xcrun", xcrun)) return "ios";
  if (preset.wdaPort !== undefined) {
    const port = preset.wdaPort;
    if (port < 1024 || port > 65535) return "port";
    const listener = yield* read(LSOF_BIN, lsofListenerArgs(port));
    const config = yield* Effect.serviceOption(ServerConfig);
    const managed =
      !listener &&
      Option.isSome(config) &&
      (yield* Effect.try({
        try: () => provisionedWdaProblem(devicePaths(config.value.baseDir), udid) === null,
        catch: () => "unreadable device registry",
      }).pipe(Effect.orElseSucceed(() => false)));
    if (!singleListenerPid(listener ?? "") && !managed) return "wda";
  } else {
    const argent = preset.argent;
    if (!argent || !isAllowedToolPath("argent", argent) || !(yield* read(argent, ["--version"])))
      return "reader";
  }
  if (
    (preset.buildRecipe || preset.buildCommand?.includes("xcodebuild")) &&
    !(yield* read(xcrun, ["--find", "xcodebuild"]))
  )
    return "xcode";
  const listing = yield* read(xcrun, ["simctl", "list", "devices", "-j"]);
  const device = listing && listedDevice(listing, udid);
  if (
    !device ||
    !device.found ||
    !device.available ||
    (preset.simulatorDeviceName && device.name !== preset.simulatorDeviceName)
  )
    return "simulator";
  return null;
});

export class PhoneCheck extends Context.Reference<
  (preset: PhoneInput) => Effect.Effect<PhoneProblem | null>
>("factory/PhoneCheck", {
  defaultValue: () => (preset) =>
    probe(preset).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => "timeout" as const),
    ),
}) {}

export const makeBoardPhoneCheck = Effect.gen(function* () {
  const check = yield* PhoneCheck;
  const results = yield* Cache.make({
    capacity: 64,
    timeToLive: "5 seconds",
    // Cache starts the lookup before publishing the pending entry. Let concurrent readers join it.
    lookup: (input: PhoneInput) => Effect.andThen(Effect.yieldNow, check(input)),
  });
  return (input: PhoneInput) => Cache.get(results, input);
});

export const listPhoneDevices = (platform: "android" | "ios", repo?: string) =>
  platform === "android"
    ? readTool(repo, "adb", ["devices"])
    : readTool(repo, "xcrun", ["simctl", "list", "devices", "available", "-j"]);
