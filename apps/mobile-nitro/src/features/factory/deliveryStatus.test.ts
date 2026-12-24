import type { FactoryMobileDeliveryStatus } from "@t3tools/contracts/factoryMobileDelivery";
import { describe, expect, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { nativeBuildNumber, presentDeliveryStatus } from "./deliveryStatus.ts";

const receipt = {
  receiptId: "receipt-1",
  platform: "ios" as const,
  runningRevision: null,
  nativeBuildVersion: "42",
  runtimeVersion: "1.4.0",
  updateId: null,
  reportedAtMs: 1,
  receivedAtMs: 2,
};

describe("delivery status", () => {
  it("keeps the computer's explanation on an unfamiliar delivery", () => {
    const unknown = {
      state: "not_installed_yet" as const,
      reason: "Waiting on another step",
      factoryUpdateRequired: "",
    };
    expect(presentDeliveryStatus(unknown, mSource)).toEqual({
      tone: "problem",
      headline: "Update required",
      detail: unknown.reason,
    });
  });
  it("says in plain words that the build is not on this phone yet", () => {
    const status: FactoryMobileDeliveryStatus = {
      state: "not_installed_yet",
      reason: "No receipt from the intended device yet.",
    };
    expect(presentDeliveryStatus(status, mSource)).toEqual({
      tone: "waiting",
      headline: "Not installed on this phone yet",
      detail: "No receipt from the intended device yet.",
    });
  });

  it("says in its own words what to do for each kind of wrong build", () => {
    const wrong = (reasonCode: "other_native_build" | "embedded_bundle" | "other_revision") =>
      presentDeliveryStatus(
        {
          state: "wrong_revision",
          reason: "English sentence from the computer.",
          reasonCode,
          receipt,
        },
        mSource,
      );
    // The computer's sentence carries the detail; the code picks the headline and the next step.
    expect(wrong("other_native_build")).toEqual({
      tone: "problem",
      headline: "This phone has a different app build installed",
      action: "Install the delivered build on this phone, then open it.",
      detail: "English sentence from the computer.",
    });
    expect(wrong("embedded_bundle")).toEqual({
      tone: "problem",
      headline: "This phone is running the app's built-in version",
      action:
        "Close the app completely and open it again. The delivered update downloads, then applies the next time the app opens.",
      detail: "English sentence from the computer.",
    });
    expect(wrong("other_revision")).toEqual({
      tone: "problem",
      headline: "This phone is running a different update",
      action:
        "Close the app completely and open it again. The delivered update downloads, then applies the next time the app opens.",
      detail: "English sentence from the computer.",
    });
  });

  it("falls back to the computer's sentence for a reason it does not know", () => {
    expect(
      presentDeliveryStatus(
        {
          state: "wrong_revision",
          reason: "Running the embedded build.",
          reasonCode: "newer_code" as "other_revision",
          receipt,
        },
        mSource,
      ),
    ).toEqual({
      tone: "problem",
      headline: "This phone is running a different build",
      detail: "Running the embedded build.",
    });
  });

  it("confirms an installed build and keeps the computer's reason beneath it", () => {
    expect(
      presentDeliveryStatus({ state: "installed", reason: "Revision matches.", receipt }, mSource),
    ).toEqual({ tone: "done", headline: "Installed on this phone", detail: "Revision matches." });
  });
});

describe("native build number", () => {
  it("reports the installed binary's build, not its marketing version", () => {
    expect(nativeBuildNumber("1.4 (42)")).toBe("42");
    expect(nativeBuildNumber("1.4")).toBe("unknown");
    expect(nativeBuildNumber("1.4 ()")).toBe("unknown");
  });
});
