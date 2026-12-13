import { assert, it } from "@effect/vitest";

import {
  preflightMobileRuntime,
  type MobileBuildProfile,
  type MobileInstalledClient,
  type MobileRuntimePreflightInput,
} from "./MobileRuntimePreflight.ts";

const NOW = 1_800_000_000_000;
const REVISION = "a".repeat(40);

const iosProfile: MobileBuildProfile = {
  name: "factory-preview",
  developmentClient: true,
  distribution: "internal",
  simulator: false,
};

const iosClient: MobileInstalledClient = {
  buildId: "build-ios-1",
  platform: "ios",
  runtimeVersion: "1.3.0",
  nativeFingerprint: "fp-native-1",
  developmentClient: true,
  simulator: false,
  expiresAtMs: NOW + 60_000,
};

const base: MobileRuntimePreflightInput = {
  platform: "ios",
  candidate: { revision: REVISION, runtimeVersion: "1.3.0", nativeFingerprint: "fp-native-1" },
  device: { platform: "ios", kind: "physical", registered: true },
  installedClient: iosClient,
  buildProfile: iosProfile,
  nowMs: NOW,
};

it("allows an update when the installed client has the same runtime and native code", () => {
  const result = preflightMobileRuntime(base);
  assert.strictEqual(result._tag, "CompatibleUpdate");
  if (result._tag !== "CompatibleUpdate") return;
  assert.strictEqual(result.clientBuildId, "build-ios-1");
  assert.strictEqual(result.runtimeVersion, "1.3.0");
  assert.match(result.reason, /update is enough/);
});

it("needs a matching build when the candidate runtime differs from the installed client", () => {
  const result = preflightMobileRuntime({
    ...base,
    candidate: { ...base.candidate, runtimeVersion: "1.4.0" },
  });
  assert.strictEqual(result._tag, "NeedsBuild");
  if (result._tag !== "NeedsBuild") return;
  assert.strictEqual(result.cause, "runtime_changed");
  assert.strictEqual(result.runtimeVersion, "1.4.0");
  assert.strictEqual(result.profile, "factory-preview");
  assert.strictEqual(result.platform, "ios");
  assert.include(result.reason, "1.4.0");
  assert.include(result.reason, "1.3.0");
});

it("needs a build when native code changed even though the runtime version is unchanged", () => {
  const result = preflightMobileRuntime({
    ...base,
    candidate: { ...base.candidate, nativeFingerprint: "fp-native-2" },
  });
  assert.strictEqual(result._tag, "NeedsBuild");
  if (result._tag !== "NeedsBuild") return;
  assert.strictEqual(result.cause, "native_changed");
  assert.match(result.reason, /native code changed/i);
});

it("needs a build when either native fingerprint is unknown, never a compatible update", () => {
  for (const input of [
    { ...base, candidate: { ...base.candidate, nativeFingerprint: null } },
    { ...base, installedClient: { ...iosClient, nativeFingerprint: null } },
  ]) {
    const result = preflightMobileRuntime(input);
    assert.strictEqual(result._tag, "NeedsBuild");
    if (result._tag !== "NeedsBuild") return;
    assert.strictEqual(result.cause, "native_fingerprint_unknown");
  }
});

it("needs a build when the candidate or client runtime version is unknown", () => {
  const candidateUnknown = preflightMobileRuntime({
    ...base,
    candidate: { ...base.candidate, runtimeVersion: null },
  });
  assert.strictEqual(candidateUnknown._tag, "NeedsBuild");
  if (candidateUnknown._tag !== "NeedsBuild") return;
  assert.strictEqual(candidateUnknown.cause, "runtime_unknown");
  assert.isNull(candidateUnknown.runtimeVersion);

  const clientUnknown = preflightMobileRuntime({
    ...base,
    installedClient: { ...iosClient, runtimeVersion: null },
  });
  assert.strictEqual(clientUnknown._tag, "NeedsBuild");
  if (clientUnknown._tag !== "NeedsBuild") return;
  assert.strictEqual(clientUnknown.cause, "runtime_unknown");
});

it("needs a build when no client is reported installed on the device", () => {
  const result = preflightMobileRuntime({ ...base, installedClient: null });
  assert.strictEqual(result._tag, "NeedsBuild");
  if (result._tag !== "NeedsBuild") return;
  assert.strictEqual(result.cause, "no_client");
});

it("needs a build when the installed client expired or cannot load updates", () => {
  const cases: ReadonlyArray<readonly [MobileInstalledClient, string]> = [
    [{ ...iosClient, expiresAtMs: NOW }, "client_expired"],
    [{ ...iosClient, simulator: true }, "client_unusable"],
    [{ ...iosClient, developmentClient: false }, "client_unusable"],
  ];
  for (const [installedClient, cause] of cases) {
    const result = preflightMobileRuntime({ ...base, installedClient });
    assert.strictEqual(result._tag, "NeedsBuild");
    if (result._tag !== "NeedsBuild") return;
    assert.strictEqual(result.cause, cause);
  }
});

it("keeps platforms separate: an iOS client never satisfies an Android delivery", () => {
  const result = preflightMobileRuntime({
    ...base,
    platform: "android",
    device: { platform: "android", kind: "physical", registered: false },
    buildProfile: { ...iosProfile, name: "factory-preview-android" },
  });
  assert.strictEqual(result._tag, "NeedsBuild");
  if (result._tag !== "NeedsBuild") return;
  assert.strictEqual(result.platform, "android");
  assert.strictEqual(result.cause, "client_unusable");
  assert.strictEqual(result.profile, "factory-preview-android");
});

it("blocks with a fix when a build is needed but no device development profile exists", () => {
  const profiles: ReadonlyArray<MobileBuildProfile | null> = [
    null,
    { ...iosProfile, simulator: true },
    { ...iosProfile, developmentClient: false },
    { ...iosProfile, distribution: "store" },
  ];
  for (const buildProfile of profiles) {
    const result = preflightMobileRuntime({
      ...base,
      candidate: { ...base.candidate, runtimeVersion: "1.4.0" },
      buildProfile,
    });
    assert.strictEqual(result._tag, "Blocked");
    if (result._tag !== "Blocked") return;
    assert.strictEqual(result.cause, "no_device_build_profile");
    assert.include(result.reason, "1.4.0");
    assert.isAbove(result.fix.length, 0);
  }
});

it("a missing build profile does not block a compatible update", () => {
  const result = preflightMobileRuntime({ ...base, buildProfile: null });
  assert.strictEqual(result._tag, "CompatibleUpdate");
});

it("blocks when the device is the wrong platform or not a physical device", () => {
  const wrongPlatform = preflightMobileRuntime({
    ...base,
    device: { platform: "android", kind: "physical", registered: true },
  });
  assert.strictEqual(wrongPlatform._tag, "Blocked");
  if (wrongPlatform._tag !== "Blocked") return;
  assert.strictEqual(wrongPlatform.cause, "wrong_device_platform");

  const simulator = preflightMobileRuntime({
    ...base,
    device: { platform: "ios", kind: "simulator", registered: true },
  });
  assert.strictEqual(simulator._tag, "Blocked");
  if (simulator._tag !== "Blocked") return;
  assert.strictEqual(simulator.cause, "not_a_physical_device");
});

it("blocks a new iOS build for an unregistered iPhone but still allows a compatible update", () => {
  const needsBuild = preflightMobileRuntime({
    ...base,
    candidate: { ...base.candidate, runtimeVersion: "1.4.0" },
    device: { platform: "ios", kind: "physical", registered: false },
  });
  assert.strictEqual(needsBuild._tag, "Blocked");
  if (needsBuild._tag !== "Blocked") return;
  assert.strictEqual(needsBuild.cause, "device_not_registered");
  assert.match(needsBuild.fix, /register/i);

  const update = preflightMobileRuntime({
    ...base,
    device: { platform: "ios", kind: "physical", registered: false },
  });
  assert.strictEqual(update._tag, "CompatibleUpdate");
});

it("does not require registration for Android device builds", () => {
  const result = preflightMobileRuntime({
    ...base,
    platform: "android",
    candidate: { ...base.candidate, runtimeVersion: "1.4.0" },
    device: { platform: "android", kind: "physical", registered: false },
    installedClient: { ...iosClient, platform: "android" },
  });
  assert.strictEqual(result._tag, "NeedsBuild");
  if (result._tag !== "NeedsBuild") return;
  assert.strictEqual(result.cause, "runtime_changed");
});
