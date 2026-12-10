import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FactoryRunId } from "./factory.ts";
import { Sha256Hex } from "./factoryEvidence.ts";
import { SteeringAuthorId } from "./factorySteering.ts";

/**
 * Optional Release · Live Viewing (`LV-1`..`LV-5`): viewer-only ambient live viewing, off by
 * default per project (`LV-5`). Frames are strictly ambient and are NEVER B2 verification artifacts.
 */

export const LiveViewingSessionId = TrimmedNonEmptyString.pipe(
  Schema.brand("LiveViewingSessionId"),
);
export type LiveViewingSessionId = typeof LiveViewingSessionId.Type;

export const MediaGrantId = TrimmedNonEmptyString.pipe(Schema.brand("MediaGrantId"));
export type MediaGrantId = typeof MediaGrantId.Type;

export const CaptureSourceId = TrimmedNonEmptyString.pipe(Schema.brand("CaptureSourceId"));
export type CaptureSourceId = typeof CaptureSourceId.Type;

/** HTTP route prefix delegated to `LiveViewingHttpGateway`. */
export const FACTORY_LIVE_VIEWING_HTTP_PREFIX = "/api/factory/live-viewing" as const;

/** `LV-2`: p95 glass-to-glass latency target across independent local and relayed paths. */
export const LIVE_VIEWING_TRIAL_TARGET_P95_MS = 3000 as const;

/** `LV-2`: Independent delivery paths measured separately. */
export const LiveViewingNetworkPath = Schema.Literals(["local", "relayed"]);
export type LiveViewingNetworkPath = typeof LiveViewingNetworkPath.Type;

/** `LV-3` / `LV-4` / `LV-5`: Explicit stream lifecycle and failure states. */
export const LiveViewingStreamState = Schema.Literals([
  "active",
  "lost_capture_permission",
  "source_asleep",
  "reconnecting",
  "source_change_stopped",
  "frozen_not_updating",
  "disconnected_fallback",
  "revoked",
  "disabled_by_project",
]);
export type LiveViewingStreamState = typeof LiveViewingStreamState.Type;

/** `LV-3`: Explicit stream failure and recovery event kinds. */
export const LiveViewingFailureEventKind = Schema.Literals([
  "lost_capture_permission",
  "sleep",
  "disconnect",
  "reconnected",
  "capture_source_changed",
  "static_frame_detected",
  "frame_resumed",
]);
export type LiveViewingFailureEventKind = typeof LiveViewingFailureEventKind.Type;

/**
 * Ambient live-viewing frame metadata (`LV-2`, `LV-3`, `LV-4`).
 * Explicitly NOT a B2 verification artifact; ambient live viewing only.
 */
export const LiveViewingFrameMeta = Schema.Struct({
  frameSeq: NonNegativeInt,
  contentSha256: Sha256Hex,
  capturedAtMs: NonNegativeInt,
  receivedAtMs: NonNegativeInt,
  captureSourceId: CaptureSourceId,
  mimeType: TrimmedNonEmptyString,
  byteLength: NonNegativeInt,
  width: PositiveInt,
  height: PositiveInt,
  isFallbackFrame: Schema.Boolean,
  label: Schema.NullOr(TrimmedNonEmptyString),
});
export type LiveViewingFrameMeta = typeof LiveViewingFrameMeta.Type;

/** `LV-5`: Per-project opt-in setting (defaults to `enabled: false`). */
export const LiveViewingProjectSetting = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.Boolean,
  updatedBy: Schema.NullOr(SteeringAuthorId),
  updatedAtMs: NonNegativeInt,
});
export type LiveViewingProjectSetting = typeof LiveViewingProjectSetting.Type;

/**
 * `LV-1`: Short-lived, single-use, viewer-only media grant bound to `(projectId, runId, viewerId, networkPath)`.
 */
export const LiveViewingGrant = Schema.Struct({
  grantId: MediaGrantId,
  projectId: ProjectId,
  runId: FactoryRunId,
  viewerId: SteeringAuthorId,
  networkPath: LiveViewingNetworkPath,
  accessToken: TrimmedNonEmptyString,
  viewerOnly: Schema.Literal(true),
  issuedAtMs: NonNegativeInt,
  expiresAtMs: NonNegativeInt,
  revokedAtMs: Schema.NullOr(NonNegativeInt),
  usedAtMs: Schema.NullOr(NonNegativeInt),
});
export type LiveViewingGrant = typeof LiveViewingGrant.Type;

/**
 * `LV-1`..`LV-5`: Live viewing session snapshot.
 * Enforces `viewerOnly: true` and `activityPanelPreserved: true` across every state.
 */
export const LiveViewingSessionView = Schema.Struct({
  sessionId: LiveViewingSessionId,
  projectId: ProjectId,
  runId: FactoryRunId,
  viewerId: SteeringAuthorId,
  grantId: MediaGrantId,
  networkPath: LiveViewingNetworkPath,
  viewerOnly: Schema.Literal(true),
  state: LiveViewingStreamState,
  stateLabel: TrimmedNonEmptyString,
  authorizedCaptureSourceId: CaptureSourceId,
  pendingCaptureSourceId: Schema.NullOr(CaptureSourceId),
  isFrozen: Schema.Boolean,
  repeatedFrameCount: NonNegativeInt,
  lastFrame: Schema.NullOr(LiveViewingFrameMeta),
  lastChangedFrameAtMs: Schema.NullOr(NonNegativeInt),
  activityPanelPreserved: Schema.Literal(true),
  startedAtMs: NonNegativeInt,
  updatedAtMs: NonNegativeInt,
  endedAtMs: Schema.NullOr(NonNegativeInt),
  endReason: Schema.NullOr(TrimmedNonEmptyString),
});
export type LiveViewingSessionView = typeof LiveViewingSessionView.Type;

/** `LV-2`: Single latency trial observation for glass-to-glass measurement. */
export const LiveViewingLatencySample = Schema.Struct({
  sampleIndex: NonNegativeInt,
  networkPath: LiveViewingNetworkPath,
  visibleActionAtMs: NonNegativeInt,
  displayedFrameAtMs: NonNegativeInt,
  clockOffsetMs: Schema.Number,
  latencyMs: Schema.Number,
  excluded: Schema.Boolean,
  exclusionReason: Schema.NullOr(TrimmedNonEmptyString),
  traceId: TrimmedNonEmptyString,
});
export type LiveViewingLatencySample = typeof LiveViewingLatencySample.Type;

/** `LV-2`: Aggregated latency trial summary for a single network path (`local` or `relayed`). */
export const LiveViewingPathMeasurement = Schema.Struct({
  networkPath: LiveViewingNetworkPath,
  targetP95Ms: PositiveInt,
  totalTrials: NonNegativeInt,
  includedSamples: NonNegativeInt,
  excludedCount: NonNegativeInt,
  exclusionsByReason: Schema.Record(Schema.String, NonNegativeInt),
  p95Ms: Schema.Number,
  maxMs: Schema.Number,
  missCount: NonNegativeInt,
  misses: Schema.Array(LiveViewingLatencySample),
  passed: Schema.Boolean,
});
export type LiveViewingPathMeasurement = typeof LiveViewingPathMeasurement.Type;

export const FactoryLiveViewingErrorReason = Schema.Literals([
  "disabled_by_project",
  "unauthorized",
  "viewer_not_authorized_for_run",
  "viewer_input_forbidden",
  "grant_expired",
  "grant_revoked",
  "grant_already_used",
  "grant_invalid",
  "source_change_requires_authorization",
  "session_not_found",
  "session_ended",
  "invalid_input",
  "relay_unavailable",
  "storage_error",
  "unimplemented",
]);
export type FactoryLiveViewingErrorReason = typeof FactoryLiveViewingErrorReason.Type;

export class FactoryLiveViewingError extends Schema.TaggedError<FactoryLiveViewingError>()(
  "FactoryLiveViewingError",
  {
    reason: FactoryLiveViewingErrorReason,
    message: Schema.String,
    projectId: Schema.optional(ProjectId),
    sessionId: Schema.optional(LiveViewingSessionId),
  },
) {}

export const FACTORY_LIVE_VIEWING_WS_METHODS = {
  getProjectSetting: "factory.liveViewing.getProjectSetting",
  setProjectEnabled: "factory.liveViewing.setProjectEnabled",
  grantRunViewer: "factory.liveViewing.grantRunViewer",
  issueViewerGrant: "factory.liveViewing.issueViewerGrant",
  revokeViewer: "factory.liveViewing.revokeViewer",
  startSession: "factory.liveViewing.startSession",
  authorizeCaptureSource: "factory.liveViewing.authorizeCaptureSource",
  reportStreamEvent: "factory.liveViewing.reportStreamEvent",
  getSessionState: "factory.liveViewing.getSessionState",
} as const;

export const FactoryLiveViewingGetProjectSettingInput = Schema.Struct({
  projectId: ProjectId,
});
export type FactoryLiveViewingGetProjectSettingInput =
  typeof FactoryLiveViewingGetProjectSettingInput.Type;

export const FactoryLiveViewingGetProjectSettingResult = Schema.Struct({
  setting: LiveViewingProjectSetting,
});
export type FactoryLiveViewingGetProjectSettingResult =
  typeof FactoryLiveViewingGetProjectSettingResult.Type;

export const FactoryLiveViewingSetProjectEnabledInput = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.Boolean,
});
export type FactoryLiveViewingSetProjectEnabledInput =
  typeof FactoryLiveViewingSetProjectEnabledInput.Type;

export const FactoryLiveViewingSetProjectEnabledResult = Schema.Struct({
  setting: LiveViewingProjectSetting,
  terminatedSessionCount: NonNegativeInt,
});
export type FactoryLiveViewingSetProjectEnabledResult =
  typeof FactoryLiveViewingSetProjectEnabledResult.Type;

export const FactoryLiveViewingGrantRunViewerInput = Schema.Struct({
  projectId: ProjectId,
  runId: FactoryRunId,
  viewerId: SteeringAuthorId,
});
export type FactoryLiveViewingGrantRunViewerInput =
  typeof FactoryLiveViewingGrantRunViewerInput.Type;

export const FactoryLiveViewingGrantRunViewerResult = Schema.Struct({
  projectId: ProjectId,
  runId: FactoryRunId,
  viewerId: SteeringAuthorId,
  grantedBy: SteeringAuthorId,
  grantedAtMs: NonNegativeInt,
});
export type FactoryLiveViewingGrantRunViewerResult =
  typeof FactoryLiveViewingGrantRunViewerResult.Type;

export const FactoryLiveViewingIssueViewerGrantInput = Schema.Struct({
  projectId: ProjectId,
  runId: FactoryRunId,
  viewerId: Schema.optional(SteeringAuthorId),
  networkPath: LiveViewingNetworkPath,
  ttlMs: Schema.optional(PositiveInt),
});
export type FactoryLiveViewingIssueViewerGrantInput =
  typeof FactoryLiveViewingIssueViewerGrantInput.Type;

export const FactoryLiveViewingIssueViewerGrantResult = Schema.Struct({
  grant: LiveViewingGrant,
});
export type FactoryLiveViewingIssueViewerGrantResult =
  typeof FactoryLiveViewingIssueViewerGrantResult.Type;

export const FactoryLiveViewingRevokeViewerInput = Schema.Struct({
  projectId: ProjectId,
  runId: Schema.optional(FactoryRunId),
  viewerId: SteeringAuthorId,
  reason: Schema.optional(TrimmedNonEmptyString),
});
export type FactoryLiveViewingRevokeViewerInput = typeof FactoryLiveViewingRevokeViewerInput.Type;

export const FactoryLiveViewingRevokeViewerResult = Schema.Struct({
  projectId: ProjectId,
  viewerId: SteeringAuthorId,
  revokedGrantCount: NonNegativeInt,
  terminatedSessionCount: NonNegativeInt,
  revokedAtMs: NonNegativeInt,
});
export type FactoryLiveViewingRevokeViewerResult = typeof FactoryLiveViewingRevokeViewerResult.Type;

export const FactoryLiveViewingStartSessionInput = Schema.Struct({
  grantId: MediaGrantId,
  accessToken: TrimmedNonEmptyString,
  captureSourceId: CaptureSourceId,
});
export type FactoryLiveViewingStartSessionInput = typeof FactoryLiveViewingStartSessionInput.Type;

export const FactoryLiveViewingStartSessionResult = Schema.Struct({
  session: LiveViewingSessionView,
});
export type FactoryLiveViewingStartSessionResult = typeof FactoryLiveViewingStartSessionResult.Type;

export const FactoryLiveViewingAuthorizeCaptureSourceInput = Schema.Struct({
  sessionId: LiveViewingSessionId,
  captureSourceId: CaptureSourceId,
});
export type FactoryLiveViewingAuthorizeCaptureSourceInput =
  typeof FactoryLiveViewingAuthorizeCaptureSourceInput.Type;

export const FactoryLiveViewingAuthorizeCaptureSourceResult = Schema.Struct({
  session: LiveViewingSessionView,
});
export type FactoryLiveViewingAuthorizeCaptureSourceResult =
  typeof FactoryLiveViewingAuthorizeCaptureSourceResult.Type;

export const FactoryLiveViewingReportStreamEventInput = Schema.Struct({
  sessionId: LiveViewingSessionId,
  kind: LiveViewingFailureEventKind,
  captureSourceId: Schema.optional(CaptureSourceId),
  detail: Schema.optional(TrimmedNonEmptyString),
});
export type FactoryLiveViewingReportStreamEventInput =
  typeof FactoryLiveViewingReportStreamEventInput.Type;

export const FactoryLiveViewingReportStreamEventResult = Schema.Struct({
  session: LiveViewingSessionView,
});
export type FactoryLiveViewingReportStreamEventResult =
  typeof FactoryLiveViewingReportStreamEventResult.Type;

export const FactoryLiveViewingGetSessionStateInput = Schema.Struct({
  sessionId: LiveViewingSessionId,
});
export type FactoryLiveViewingGetSessionStateInput =
  typeof FactoryLiveViewingGetSessionStateInput.Type;

export const FactoryLiveViewingGetSessionStateResult = Schema.Struct({
  session: LiveViewingSessionView,
});
export type FactoryLiveViewingGetSessionStateResult =
  typeof FactoryLiveViewingGetSessionStateResult.Type;
