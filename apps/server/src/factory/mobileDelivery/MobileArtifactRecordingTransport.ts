import * as Effect from "effect/Effect";

import {
  EAS_SUBMIT_EFFECT_TYPE,
  type EasEffectPayload,
  type EasSubmissionRecord,
  type EasTransport,
} from "../preview/EasPreviewSender.ts";
import type { MobileArtifactStore } from "./MobileArtifactStore.ts";
import type { MobilePlatform } from "./MobileRuntimePreflight.ts";

/**
 * Records each device build EAS accepts as `building`, bound to the tested revision.
 * A ledger failure never fails the send: the build then never becomes an artifact, so it can
 * never read installed.
 */
export const recordingSubmittedMobileBuilds = (
  transport: EasTransport,
  artifacts: MobileArtifactStore["Service"],
  defaults: { readonly platform: MobilePlatform; readonly profile: string },
): EasTransport => {
  const record = (payload: EasEffectPayload, submitted: EasSubmissionRecord) =>
    submitted.kind !== "ios_device_build"
      ? Effect.void
      : artifacts
          .recordSubmittedBuild({
            platform: payload.platform ?? defaults.platform,
            candidateBuildId: payload.buildId,
            revision: payload.testedHead,
            easBuildId: submitted.easId,
            profile: payload.profile ?? defaults.profile,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Mobile build not recorded; it cannot count as installed", {
                easBuildId: submitted.easId,
                reason: error.reason,
              }),
            ),
          );

  return {
    ...transport,
    submitBuild: (input) =>
      transport
        .submitBuild(input)
        .pipe(
          Effect.tap((result) =>
            result._tag === "Confirmed" ? record(input.payload, result.record) : Effect.void,
          ),
        ),
    lookupByReadbackKey: (input) =>
      transport
        .lookupByReadbackKey(input)
        .pipe(
          Effect.tap((result) =>
            result._tag === "Found" && input.effectType === EAS_SUBMIT_EFFECT_TYPE
              ? record(input.payload, result.record)
              : Effect.void,
          ),
        ),
  };
};
