import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryTurnEpoch,
} from "./factory.ts";
import { SteeringEffectKey } from "./factorySteering.ts";

/**
 * B2-9 / B2-10: preview cards, binary provenance separation (simulator vs installable device),
 * named preview edge states, and dispatcher-backed publish / reconcile RPCs.
 */

export const PreviewCardId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryPreviewCardId"));
export type PreviewCardId = typeof PreviewCardId.Type;

export const PreviewArtifactKind = Schema.Literals([
  "web_preview",
  "ios_simulator_build",
  "ios_device_build",
  "eas_compatible_update",
]);
export type PreviewArtifactKind = typeof PreviewArtifactKind.Type;

export const PreviewEdgeState = Schema.Literals([
  "ready",
  "needs_fresh_binary",
  "link_expired",
  "submission_ambiguous",
  "blocked",
]);
export type PreviewEdgeState = typeof PreviewEdgeState.Type;

export const PreviewBinaryEnvironment = Schema.Literals(["web", "simulator", "device"]);
export type PreviewBinaryEnvironment = typeof PreviewBinaryEnvironment.Type;

/** Explicitly separates the binary evidence ran on from any installable device binary. */
export const PreviewBinaryProvenance = Schema.Struct({
  environment: PreviewBinaryEnvironment,
  runtimeVersion: Schema.NullOr(TrimmedNonEmptyString),
  nativeFingerprint: Schema.NullOr(TrimmedNonEmptyString),
  verifiedOnBinaryId: TrimmedNonEmptyString,
  installableBinaryId: Schema.optional(TrimmedNonEmptyString),
});
export type PreviewBinaryProvenance = typeof PreviewBinaryProvenance.Type;

export const PreviewCard = Schema.Struct({
  cardId: PreviewCardId,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  stepId: FactoryStepId,
  intentRevision: FactoryIntentRevision,
  artifactKind: PreviewArtifactKind,
  artifactIdentity: TrimmedNonEmptyString,
  testedHead: TrimmedNonEmptyString,
  buildId: TrimmedNonEmptyString,
  binaryProvenance: PreviewBinaryProvenance,
  effectKey: SteeringEffectKey,
  state: PreviewEdgeState,
  blockedReason: Schema.optional(Schema.Literal("proof_unavailable")),
  remoteRef: Schema.NullOr(TrimmedNonEmptyString),
  previewUrl: Schema.NullOr(TrimmedNonEmptyString),
  expiresAtMs: Schema.NullOr(NonNegativeInt),
  edgeDetail: Schema.NullOr(Schema.String),
  createdAtMs: NonNegativeInt,
  updatedAtMs: NonNegativeInt,
});
export type PreviewCard = typeof PreviewCard.Type;

export const PreviewOutboundFence = Schema.Struct({
  leaseFence: FactoryLeaseFence,
  emitterId: FactoryEmitterId,
  emitterEpoch: FactoryEmitterEpoch,
  turnEpoch: FactoryTurnEpoch,
});
export type PreviewOutboundFence = typeof PreviewOutboundFence.Type;

export const PreviewPublishInput = Schema.Struct({
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  stepId: FactoryStepId,
  attemptId: FactoryAttemptId,
  fence: PreviewOutboundFence,
  targetKind: PreviewArtifactKind,
  testedHead: TrimmedNonEmptyString,
  buildId: TrimmedNonEmptyString,
  binaryProvenance: PreviewBinaryProvenance,
});
export type PreviewPublishInput = typeof PreviewPublishInput.Type;

/** Operators can publish a verified candidate without assuming a worker identity. */
export const PreviewPublishCommand = Schema.Union([
  PreviewPublishInput,
  Schema.Struct({ requestId: FactoryRequestId, verifiedCandidateId: TrimmedNonEmptyString }),
]);
export type PreviewPublishCommand = typeof PreviewPublishCommand.Type;

export const OpenVerifiedBuild = Schema.Struct({
  platform: Schema.optionalKey(Schema.Literals(["ios", "android"])),
  requestId: FactoryRequestId,
  candidateId: TrimmedNonEmptyString,
  reproduce: Schema.optionalKey(Schema.Literal(true)),
});
export type OpenVerifiedBuild = typeof OpenVerifiedBuild.Type;
export const OpenBuildResult = Schema.Union([
  Schema.Struct({ localhostPort: PositiveInt.check(Schema.isLessThanOrEqualTo(65535)) }),
  Schema.Literals([
    "revealed",
    "app_missing",
    "file_manager",
    "app_large",
    "too_large",
    "opened",
    "remote",
    "stale",
    "missing",
    "different",
    "browser",
    "busy",
    "unavailable",
  ]),
]);
export type OpenBuildResult = typeof OpenBuildResult.Type;

export const FACTORY_PREVIEW_WS_METHODS = {
  openBuild: "factory.preview.openBuild",
  listByRequest: "factory.preview.listByRequest",
  publish: "factory.preview.publish",
  reconcile: "factory.preview.reconcile",
} as const;

export const FactoryPreviewListByRequestInput = Schema.Struct({
  requestId: FactoryRequestId,
});
export type FactoryPreviewListByRequestInput = typeof FactoryPreviewListByRequestInput.Type;

export const FactoryPreviewListByRequestResult = Schema.Struct({
  cards: Schema.Array(PreviewCard),
  localViewer: Schema.optionalKey(Schema.Boolean),
});
export type FactoryPreviewListByRequestResult = typeof FactoryPreviewListByRequestResult.Type;

export const FactoryPreviewPublishResult = Schema.Struct({
  card: PreviewCard,
});
export type FactoryPreviewPublishResult = typeof FactoryPreviewPublishResult.Type;

export const FactoryPreviewReconcileInput = Schema.Struct({
  cardId: PreviewCardId,
});
export type FactoryPreviewReconcileInput = typeof FactoryPreviewReconcileInput.Type;

export const FactoryPreviewReconcileResult = Schema.Struct({
  card: PreviewCard,
  reconciled: Schema.Boolean,
});
export type FactoryPreviewReconcileResult = typeof FactoryPreviewReconcileResult.Type;

export class FactoryPreviewError extends Schema.TaggedError<FactoryPreviewError>()(
  "FactoryPreviewError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "not_accepted",
      "needs_fresh_binary",
      "hold_active",
      "stale_intent",
      "stale_fence",
      "frozen",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
  },
) {}
