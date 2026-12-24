import type { FactoryRolesListProjectMembersResult } from "@t3tools/contracts/factoryRoles";
import type { useGT } from "gt-react";

export function projectChecks(roster: FactoryRolesListProjectMembersResult) {
  const saved = roster.projectProducts;
  const setup = roster.readiness;
  const defaultWeb =
    setup?.webBuild === "configured" ||
    setup?.suggestedProducts === "web" ||
    setup?.suggestedProducts === undefined;
  const choice = saved?.choice ?? (defaultWeb ? "web" : undefined);
  const web = choice === "web" || choice === "both";
  const phone = choice === "phone" || choice === "both";
  const phones = saved?.phones ?? [];
  const phoneConfigured =
    phones.length > 0 && phones.every((p) => roster.mobileVerifiers?.[p] === null);
  const phoneReady = phoneConfigured && phones.every((p) => roster.phoneChecks?.[p] === null);
  return {
    choice,
    web,
    phone,
    other: choice === "other",
    commandsReady: setup?.projectCommandsReady === true,
    phoneConfigured,
    phoneReady,
    phones,
  };
}

export function phoneCheckMessage(code: string, gt: ReturnType<typeof useGT>) {
  switch (code) {
    case "isolation":
      return gt`Ask the server administrator to enable isolated builds.`;
    case "command":
      return gt`Choose a supported build command in the phone settings.`;
    case "android":
      return gt`Select an Android emulator and use adb.`;
    case "adb":
      return gt`Check that adb is installed and start the selected Android emulator.`;
    case "avd":
      return gt`Start the emulator named in Android settings.`;
    case "ios":
      return gt`Select a simulator in iOS settings and check the Xcode installation.`;
    case "port":
      return gt`Use a WebDriverAgent port from 1024 to 65535.`;
    case "wda":
      return gt`Start WebDriverAgent for the selected iOS simulator and check again.`;
    case "reader":
      return gt`Set up WebDriverAgent or Argent to read the iOS screen.`;
    case "xcode":
      return gt`Install Xcode and select it as the active developer directory.`;
    case "simulator":
      return gt`Check that Xcode is installed and select an available iOS simulator.`;
    case "timeout":
      return gt`The phone check timed out. Check the device and try again.`;
    default:
      return gt`Check the phone settings on this computer and try again.`;
  }
}
