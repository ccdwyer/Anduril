import { receiptBuildFields } from "@t3tools/client-runtime/state/factory-delivery-receipt";
import { describe, expect, it } from "vite-plus/test";

import { expoRunningBuild } from "./expoRunningBuild";

const REVISION = "0123456789abcdef0123456789abcdef01234567";

const base = {
  os: "ios",
  nativeBuildVersion: "42",
  runtimeVersion: "1.4.0",
  updatesEnabled: true,
  isEmbeddedLaunch: false,
  updateId: "update-7",
  factoryRevision: REVISION,
  applicationId: "codes.t3.preview",
};

describe("expo running build", () => {
  it("reports the revision only when an update the app is running carries it", () => {
    expect(receiptBuildFields(expoRunningBuild(base))).toEqual({
      platform: "ios",
      runningRevision: REVISION,
      nativeBuildVersion: "42",
      runtimeVersion: "1.4.0",
      updateId: "update-7",
      appIdentifier: "codes.t3.preview",
    });
  });

  it("never reports a revision or update on the bundle inside the binary", () => {
    expect(receiptBuildFields(expoRunningBuild({ ...base, isEmbeddedLaunch: true }))).toMatchObject(
      {
        runningRevision: null,
        updateId: null,
      },
    );
  });

  it("never reports a revision or update when no downloaded update is running", () => {
    // Updates off (dev client, Metro, or disabled in the build): expo-updates reports
    // isEmbeddedLaunch false with no embedded update, and Metro inlines the shell's value.
    for (const facts of [
      { ...base, updatesEnabled: false },
      { ...base, updatesEnabled: false, updateId: null },
      { ...base, updateId: null },
    ])
      expect(receiptBuildFields(expoRunningBuild(facts))).toMatchObject({
        runningRevision: null,
        updateId: null,
      });
  });

  it("reports no revision for an update that carries none or a malformed one", () => {
    for (const factoryRevision of [
      undefined,
      "",
      "main",
      REVISION.slice(1),
      REVISION.toUpperCase(),
    ])
      expect(
        receiptBuildFields(expoRunningBuild({ ...base, factoryRevision })).runningRevision,
      ).toBeNull();
  });

  it("names the running app, on every kind of launch, and nothing when it cannot be read", () => {
    for (const facts of [
      base,
      { ...base, isEmbeddedLaunch: true },
      { ...base, updatesEnabled: false },
    ])
      expect(receiptBuildFields(expoRunningBuild(facts)).appIdentifier).toBe("codes.t3.preview");
    expect(
      receiptBuildFields(expoRunningBuild({ ...base, applicationId: null })).appIdentifier,
    ).toBeNull();
  });

  it("names the platform and the installed binary's build", () => {
    expect(expoRunningBuild({ ...base, os: "android", nativeBuildVersion: null })).toMatchObject({
      platform: "android",
      nativeBuildVersion: "unknown",
    });
  });
});
