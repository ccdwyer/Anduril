export type MobilePlatform = "ios" | "android";

export interface MobileCandidateRuntime {
  readonly revision: string;
  readonly runtimeVersion: string | null;
  readonly nativeFingerprint: string | null;
}

export interface MobileDeviceFacts {
  readonly platform: MobilePlatform;
  readonly kind: "physical" | "simulator";
  /** iOS internal builds install only on devices registered in the provisioning profile. */
  readonly registered: boolean;
}

/** What the device itself last reported as installed; never what we assume we sent. */
export interface MobileInstalledClient {
  readonly buildId: string;
  readonly platform: MobilePlatform;
  readonly runtimeVersion: string | null;
  readonly nativeFingerprint: string | null;
  readonly developmentClient: boolean;
  readonly simulator: boolean;
  readonly expiresAtMs: number | null;
}

export interface MobileBuildProfile {
  readonly name: string;
  readonly developmentClient: boolean;
  readonly distribution: string;
  readonly simulator: boolean;
}

export interface MobileRuntimePreflightInput {
  readonly platform: MobilePlatform;
  readonly candidate: MobileCandidateRuntime;
  readonly device: MobileDeviceFacts;
  readonly installedClient: MobileInstalledClient | null;
  readonly buildProfile: MobileBuildProfile | null;
  readonly nowMs: number;
}

export type MobileBuildCause =
  | "no_client"
  | "client_unusable"
  | "client_expired"
  | "runtime_unknown"
  | "runtime_changed"
  | "native_fingerprint_unknown"
  | "native_changed";

export type MobileBlockCause =
  | "wrong_device_platform"
  | "not_a_physical_device"
  | "device_not_registered"
  | "no_device_build_profile";

export type MobileRuntimePreflight =
  | {
      readonly _tag: "CompatibleUpdate";
      readonly platform: MobilePlatform;
      readonly clientBuildId: string;
      readonly runtimeVersion: string;
      readonly reason: string;
    }
  | {
      readonly _tag: "NeedsBuild";
      readonly platform: MobilePlatform;
      readonly cause: MobileBuildCause;
      readonly profile: string;
      readonly runtimeVersion: string | null;
      readonly reason: string;
    }
  | {
      readonly _tag: "Blocked";
      readonly platform: MobilePlatform;
      readonly cause: MobileBlockCause;
      readonly reason: string;
      readonly fix: string;
    };

const PLATFORM_NAME: Record<MobilePlatform, string> = { ios: "iOS", android: "Android" };

const known = (value: string | null): value is string => value !== null && value.trim() !== "";

function buildCause(
  input: MobileRuntimePreflightInput,
): { readonly cause: MobileBuildCause; readonly detail: string } | null {
  const { candidate, installedClient: client, platform, nowMs } = input;
  const name = PLATFORM_NAME[platform];
  if (client === null) {
    return {
      cause: "no_client",
      detail: `No ${name} development client is reported on the device.`,
    };
  }
  if (client.platform !== platform || client.simulator || !client.developmentClient) {
    return {
      cause: "client_unusable",
      detail: `The installed app (build ${client.buildId}) is not a ${name} device development client, so it cannot open an update.`,
    };
  }
  if (client.expiresAtMs !== null && !(client.expiresAtMs > nowMs)) {
    return {
      cause: "client_expired",
      detail: `The installed development client (build ${client.buildId}) has expired.`,
    };
  }
  if (!known(candidate.runtimeVersion) || !known(client.runtimeVersion)) {
    return {
      cause: "runtime_unknown",
      detail: !known(candidate.runtimeVersion)
        ? "This revision's runtime version is unknown, so no installed client can be matched to it."
        : `The installed client's runtime version (build ${client.buildId}) is unknown.`,
    };
  }
  if (candidate.runtimeVersion !== client.runtimeVersion) {
    return {
      cause: "runtime_changed",
      detail: `This revision needs runtime ${candidate.runtimeVersion}, but the installed client runs ${client.runtimeVersion}.`,
    };
  }
  if (!known(candidate.nativeFingerprint) || !known(client.nativeFingerprint)) {
    return {
      cause: "native_fingerprint_unknown",
      detail: `The native code of this revision or of the installed client is unknown, so the runtime ${candidate.runtimeVersion} match cannot be trusted.`,
    };
  }
  if (candidate.nativeFingerprint !== client.nativeFingerprint) {
    return {
      cause: "native_changed",
      detail: `Native code changed since the installed client was built, although both report runtime ${candidate.runtimeVersion}.`,
    };
  }
  return null;
}

const usableProfile = (profile: MobileBuildProfile | null): profile is MobileBuildProfile =>
  profile !== null &&
  profile.developmentClient &&
  profile.distribution === "internal" &&
  !profile.simulator;

/**
 * Decides how a mobile revision reaches a device: an update onto the installed client, a new
 * matching development client, or a block with a fix. An unknown runtime or native fingerprint is
 * never treated as compatible.
 */
export function preflightMobileRuntime(input: MobileRuntimePreflightInput): MobileRuntimePreflight {
  const { platform, device, candidate } = input;
  const name = PLATFORM_NAME[platform];

  if (device.platform !== platform) {
    return {
      _tag: "Blocked",
      platform,
      cause: "wrong_device_platform",
      reason: `This delivery is for ${name}, but the selected device runs ${PLATFORM_NAME[device.platform]}.`,
      fix: `Choose a registered ${name} device, or deliver the ${PLATFORM_NAME[device.platform]} build instead.`,
    };
  }
  if (device.kind !== "physical") {
    return {
      _tag: "Blocked",
      platform,
      cause: "not_a_physical_device",
      reason:
        "The selected device is a simulator; device builds and install links need a physical device.",
      fix: `Choose a physical ${name} device. Simulator checks belong to verification, not delivery.`,
    };
  }

  const needed = buildCause(input);
  if (needed === null && input.installedClient !== null && known(candidate.runtimeVersion)) {
    return {
      _tag: "CompatibleUpdate",
      platform,
      clientBuildId: input.installedClient.buildId,
      runtimeVersion: candidate.runtimeVersion,
      reason: `The installed development client (build ${input.installedClient.buildId}) runs runtime ${candidate.runtimeVersion} with the same native code as this revision, so an update is enough.`,
    };
  }
  const detail = needed?.detail ?? `No compatible ${name} development client is installed.`;
  const runtimeVersion = known(candidate.runtimeVersion) ? candidate.runtimeVersion : null;

  if (platform === "ios" && !device.registered) {
    return {
      _tag: "Blocked",
      platform,
      cause: "device_not_registered",
      reason: `${detail} A new iOS build cannot install on this iPhone because it is not registered for internal builds.`,
      fix: "Register this iPhone with the Expo account, then build a new iOS development client.",
    };
  }
  if (!usableProfile(input.buildProfile)) {
    return {
      _tag: "Blocked",
      platform,
      cause: "no_device_build_profile",
      reason: `${detail} No internal ${name} development-client build profile is available to build a matching client.`,
      fix: `Add an eas.json build profile for ${name} with developmentClient enabled, internal distribution and simulator off, then retry.`,
    };
  }
  return {
    _tag: "NeedsBuild",
    platform,
    cause: needed?.cause ?? "no_client",
    profile: input.buildProfile.name,
    runtimeVersion,
    reason: `${detail} Build a matching ${name} development client with profile ${input.buildProfile.name}.`,
  };
}
