import type { RunningBuild } from "@t3tools/client-runtime/state/factory-delivery-receipt";

/** What expo-updates, expo-application and the update bundle say this app is running. */
export interface ExpoBuildFacts {
  readonly os: string;
  /** `Application.nativeBuildVersion`: CFBundleVersion or versionCode. */
  readonly nativeBuildVersion: string | null;
  readonly runtimeVersion: string | null;
  /** `Updates.isEnabled`: false in a dev client, under Metro, or when the build turns updates off. */
  readonly updatesEnabled: boolean;
  readonly isEmbeddedLaunch: boolean;
  readonly updateId: string | null;
  /** `EXPO_PUBLIC_FACTORY_REVISION`, set only when an update is published. */
  readonly factoryRevision: string | undefined;
  /** `Application.applicationId`: the bundle id (iOS) or application id (Android). */
  readonly applicationId: string | null;
}

/**
 * Only a downloaded update that expo-updates launched counts as one. With updates off,
 * isEmbeddedLaunch is false (no embedded update is registered) while the bundle is the binary's
 * or Metro's, so it is reported as embedded: no revision, no update id.
 */
export function expoRunningBuild(facts: ExpoBuildFacts): RunningBuild {
  const fromUpdate = facts.updatesEnabled && !facts.isEmbeddedLaunch && facts.updateId !== null;
  return {
    platform: facts.os === "android" ? "android" : "ios",
    nativeBuildVersion: facts.nativeBuildVersion?.trim() || "unknown",
    runtimeVersion: facts.runtimeVersion,
    isEmbeddedLaunch: !fromUpdate,
    updateRevision: fromUpdate ? facts.factoryRevision : null,
    updateId: fromUpdate ? facts.updateId : null,
    appIdentifier: facts.applicationId,
  };
}
