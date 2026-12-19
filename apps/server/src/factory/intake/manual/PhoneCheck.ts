// oxlint-disable effecttsgo/node-builtin-import -- Run only fixed, read-only host tool commands.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import type { AndroidVerifierPresetConfig, IosVerifierPresetConfig } from "@t3tools/contracts";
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

const read = (file: string, args: string[]) =>
  Effect.tryPromise({
    try: async (signal) =>
      (
        await NodeUtil.promisify(NodeChildProcess.execFile)(file, args, {
          signal,
          timeout: 2500,
          killSignal: "SIGKILL",
          maxBuffer: 1024 * 1024,
          encoding: "utf8",
        })
      ).stdout.trim(),
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));

const probe = Effect.fn("PhoneCheck.probe")(function* (preset: Phone) {
  if (
    (preset.buildCommand === undefined) === (preset.buildRecipe === undefined) ||
    (preset.buildCommand && "refusal" in parseMobileBuildCommand(preset.buildCommand))
  )
    return "Choose a supported build command in the phone settings and check again.";
  if (!(yield* Effect.promise(probeIsolation))) return isolationProblem;
  if (preset.platform === "android") {
    const serial = preset.emulatorSerial ?? preset.deviceId;
    const adb = preset.toolPaths?.["adb"] ?? "adb";
    if (!serial || preset.emulatorDriver === "agent_device" || !isAllowedToolPath("adb", adb))
      return "Choose an Android emulator and use adb in Android settings.";
    const state = yield* read(adb, ["-s", serial, "get-state"]);
    if (state !== "device")
      return "Check that adb is installed and start the selected Android emulator. Then check again.";
    if (
      preset.emulatorAvdName &&
      (yield* read(adb, ["-s", serial, "emu", "avd", "name"]))?.split(/\r?\n/)[0] !==
        preset.emulatorAvdName
    )
      return "Start the Android emulator named in Android settings and check again.";
    return null;
  }
  const udid = preset.simulatorUdid?.trim();
  const xcrun = preset.toolPaths?.["xcrun"] ?? "xcrun";
  if (!udid || udid === "booted" || !isAllowedToolPath("xcrun", xcrun))
    return "Choose a specific simulator in iOS settings and check the Xcode installation.";
  if (preset.wdaPort !== undefined) {
    const port = preset.wdaPort;
    if (port < 1024 || port > 65535) return "Choose a valid WebDriverAgent port in iOS settings.";
    const listener = yield* read(LSOF_BIN, lsofListenerArgs(port));
    const config = yield* Effect.serviceOption(ServerConfig);
    const managed =
      !listener &&
      Option.isSome(config) &&
      (yield* Effect.try({
        try: () => provisionedWdaProblem(devicePaths(config.value.baseDir), udid) === null,
        catch: () => "unreadable device registry",
      }).pipe(Effect.orElseSucceed(() => false)));
    if (!singleListenerPid(listener ?? "") && !managed)
      return "Start WebDriverAgent for the selected iOS simulator and check again.";
  } else {
    const argent = preset.toolPaths?.["argent"];
    if (!argent || !isAllowedToolPath("argent", argent) || !(yield* read(argent, ["--version"])))
      return "Set up WebDriverAgent or Argent to read the iOS screen and check again.";
  }
  if (
    (preset.buildRecipe || preset.buildCommand?.includes("xcodebuild")) &&
    !(yield* read(xcrun, ["--find", "xcodebuild"]))
  )
    return "Install Xcode and select it as the active developer directory before checking the iOS app.";
  const listing = yield* read(xcrun, ["simctl", "list", "devices", "-j"]);
  const device = listing && listedDevice(listing, udid);
  if (
    !device ||
    !device.found ||
    !device.available ||
    (preset.simulatorDeviceName && device.name !== preset.simulatorDeviceName)
  )
    return "Check that Xcode is installed and choose an available simulator in iOS settings.";
  return null;
});

export class PhoneCheck extends Context.Reference<(preset: Phone) => Effect.Effect<string | null>>(
  "factory/PhoneCheck",
  {
    defaultValue: () => (preset) =>
      probe(preset).pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(
          () =>
            "The phone check timed out. Check the tools and device on this computer and try again.",
        ),
      ),
  },
) {}
