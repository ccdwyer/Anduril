import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ProjectId } from "./baseSchemas.ts";
import { FactoryRunId } from "./factory.ts";
import {
  CaptureSourceId,
  FACTORY_LIVE_VIEWING_HTTP_PREFIX,
  FACTORY_LIVE_VIEWING_WS_METHODS,
  FactoryLiveViewingAuthorizeCaptureSourceInput,
  FactoryLiveViewingAuthorizeCaptureSourceResult,
  FactoryLiveViewingError,
  FactoryLiveViewingErrorReason,
  FactoryLiveViewingGetProjectSettingInput,
  FactoryLiveViewingGetProjectSettingResult,
  FactoryLiveViewingGetSessionStateInput,
  FactoryLiveViewingGetSessionStateResult,
  FactoryLiveViewingIssueViewerGrantInput,
  FactoryLiveViewingIssueViewerGrantResult,
  FactoryLiveViewingReportStreamEventInput,
  FactoryLiveViewingReportStreamEventResult,
  FactoryLiveViewingRevokeViewerInput,
  FactoryLiveViewingRevokeViewerResult,
  FactoryLiveViewingSetProjectEnabledInput,
  FactoryLiveViewingSetProjectEnabledResult,
  FactoryLiveViewingStartSessionInput,
  FactoryLiveViewingStartSessionResult,
  LIVE_VIEWING_TRIAL_TARGET_P95_MS,
  LiveViewingFailureEventKind,
  LiveViewingFrameMeta,
  LiveViewingGrant,
  LiveViewingLatencySample,
  LiveViewingNetworkPath,
  LiveViewingPathMeasurement,
  LiveViewingProjectSetting,
  LiveViewingSessionId,
  LiveViewingSessionView,
  LiveViewingStreamState,
  MediaGrantId,
} from "./factoryLiveViewing.ts";
import { SteeringAuthorId } from "./factorySteering.ts";
import { WsRpcGroup } from "./rpc.ts";

const decodeSessionId = Schema.decodeUnknownExit(LiveViewingSessionId);
const decodeGrantId = Schema.decodeUnknownExit(MediaGrantId);
const decodeCaptureSourceId = Schema.decodeUnknownExit(CaptureSourceId);
const decodeFrameMeta = Schema.decodeUnknownExit(LiveViewingFrameMeta);
const encodeFrameMeta = Schema.encodeUnknownSync(LiveViewingFrameMeta);
const decodeProjectSetting = Schema.decodeUnknownExit(LiveViewingProjectSetting);
const decodeGrant = Schema.decodeUnknownExit(LiveViewingGrant);
const encodeGrant = Schema.encodeUnknownSync(LiveViewingGrant);
const decodeSessionView = Schema.decodeUnknownExit(LiveViewingSessionView);
const encodeSessionView = Schema.encodeUnknownSync(LiveViewingSessionView);
const decodeLatencySample = Schema.decodeUnknownExit(LiveViewingLatencySample);
const decodePathMeasurement = Schema.decodeUnknownExit(LiveViewingPathMeasurement);
const encodePathMeasurement = Schema.encodeUnknownSync(LiveViewingPathMeasurement);
const decodeLiveViewingError = Schema.decodeUnknownExit(FactoryLiveViewingError);

const decodeGetProjectSettingInput = Schema.decodeUnknownExit(
  FactoryLiveViewingGetProjectSettingInput,
);
const decodeGetProjectSettingResult = Schema.decodeUnknownExit(
  FactoryLiveViewingGetProjectSettingResult,
);
const decodeSetProjectEnabledInput = Schema.decodeUnknownExit(
  FactoryLiveViewingSetProjectEnabledInput,
);
const decodeSetProjectEnabledResult = Schema.decodeUnknownExit(
  FactoryLiveViewingSetProjectEnabledResult,
);
const decodeIssueViewerGrantInput = Schema.decodeUnknownExit(
  FactoryLiveViewingIssueViewerGrantInput,
);
const decodeIssueViewerGrantResult = Schema.decodeUnknownExit(
  FactoryLiveViewingIssueViewerGrantResult,
);
const decodeRevokeViewerInput = Schema.decodeUnknownExit(FactoryLiveViewingRevokeViewerInput);
const decodeRevokeViewerResult = Schema.decodeUnknownExit(FactoryLiveViewingRevokeViewerResult);
const decodeStartSessionInput = Schema.decodeUnknownExit(FactoryLiveViewingStartSessionInput);
const decodeStartSessionResult = Schema.decodeUnknownExit(FactoryLiveViewingStartSessionResult);
const decodeAuthorizeCaptureSourceInput = Schema.decodeUnknownExit(
  FactoryLiveViewingAuthorizeCaptureSourceInput,
);
const decodeAuthorizeCaptureSourceResult = Schema.decodeUnknownExit(
  FactoryLiveViewingAuthorizeCaptureSourceResult,
);
const decodeReportStreamEventInput = Schema.decodeUnknownExit(
  FactoryLiveViewingReportStreamEventInput,
);
const decodeReportStreamEventResult = Schema.decodeUnknownExit(
  FactoryLiveViewingReportStreamEventResult,
);
const decodeGetSessionStateInput = Schema.decodeUnknownExit(FactoryLiveViewingGetSessionStateInput);
const decodeGetSessionStateResult = Schema.decodeUnknownExit(
  FactoryLiveViewingGetSessionStateResult,
);

const isNetworkPath = Schema.is(LiveViewingNetworkPath);
const isStreamState = Schema.is(LiveViewingStreamState);
const isFailureEventKind = Schema.is(LiveViewingFailureEventKind);
const isErrorReason = Schema.is(FactoryLiveViewingErrorReason);

describe("Optional Release · Live Viewing contracts (LV-1..LV-5)", () => {
  it("exports constants and validates branded IDs and enum literals", () => {
    expect(FACTORY_LIVE_VIEWING_HTTP_PREFIX).toBe("/api/factory/live-viewing");
    expect(LIVE_VIEWING_TRIAL_TARGET_P95_MS).toBe(3000);

    expect(Exit.isSuccess(decodeSessionId("lv-session-1"))).toBe(true);
    expect(Exit.isFailure(decodeSessionId("   "))).toBe(true);
    expect(Exit.isSuccess(decodeGrantId("lv-grant-1"))).toBe(true);
    expect(Exit.isFailure(decodeGrantId(""))).toBe(true);
    expect(Exit.isSuccess(decodeCaptureSourceId("display:main"))).toBe(true);
    expect(Exit.isFailure(decodeCaptureSourceId("   "))).toBe(true);

    expect(isNetworkPath("local")).toBe(true);
    expect(isNetworkPath("relayed")).toBe(true);
    expect(isNetworkPath("p2p")).toBe(false);

    const expectedStates = [
      "active",
      "lost_capture_permission",
      "source_asleep",
      "reconnecting",
      "source_change_stopped",
      "frozen_not_updating",
      "disconnected_fallback",
      "revoked",
      "disabled_by_project",
    ] as const;
    for (const state of expectedStates) {
      expect(isStreamState(state)).toBe(true);
    }
    expect(isStreamState("unknown_state")).toBe(false);

    const expectedEvents = [
      "lost_capture_permission",
      "sleep",
      "disconnect",
      "reconnected",
      "capture_source_changed",
      "static_frame_detected",
      "frame_resumed",
    ] as const;
    for (const eventKind of expectedEvents) {
      expect(isFailureEventKind(eventKind)).toBe(true);
    }
    expect(isFailureEventKind("viewer_clicked")).toBe(false);

    const expectedReasons = [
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
    ] as const;
    for (const reason of expectedReasons) {
      expect(isErrorReason(reason)).toBe(true);
    }
    expect(isErrorReason("other")).toBe(false);
  });

  it("round-trips project setting, short-lived viewer-only grant, frame metadata, and session view", () => {
    const projectId = ProjectId.make("proj-lv-demo");
    const runId = FactoryRunId.make("run-lv-1");
    const viewerId = SteeringAuthorId.make("viewer:alice");
    const grantId = MediaGrantId.make("grant-1");
    const sessionId = LiveViewingSessionId.make("session-1");
    const captureSourceId = CaptureSourceId.make("window:preview-1");
    const sha = "a".repeat(64);

    const setting = {
      projectId,
      enabled: false,
      updatedBy: null,
      updatedAtMs: 0,
    };
    expect(Exit.isSuccess(decodeProjectSetting(setting))).toBe(true);

    const grant = {
      grantId,
      projectId,
      runId,
      viewerId,
      networkPath: "local" as const,
      accessToken: "lv_tok_abc123",
      viewerOnly: true as const,
      issuedAtMs: 1_700_000_000_000,
      expiresAtMs: 1_700_000_060_000,
      revokedAtMs: null,
      usedAtMs: null,
    };
    const decodedGrant = decodeGrant(grant);
    expect(Exit.isSuccess(decodedGrant)).toBe(true);
    if (Exit.isSuccess(decodedGrant)) {
      expect(encodeGrant(decodedGrant.value)).toEqual(grant);
    }
    // viewerOnly MUST strictly be literal true.
    expect(Exit.isFailure(decodeGrant({ ...grant, viewerOnly: false }))).toBe(true);

    const frame = {
      frameSeq: 4,
      contentSha256: sha,
      capturedAtMs: 1_700_000_005_000,
      receivedAtMs: 1_700_000_005_240,
      captureSourceId,
      mimeType: "image/jpeg",
      byteLength: 42_180,
      width: 1280,
      height: 720,
      isFallbackFrame: false,
      label: "Live ambient frame",
    };
    const decodedFrame = decodeFrameMeta(frame);
    expect(Exit.isSuccess(decodedFrame)).toBe(true);
    if (Exit.isSuccess(decodedFrame)) {
      expect(encodeFrameMeta(decodedFrame.value)).toEqual(frame);
    }
    // Invalid SHA-256 hex or zero width/height must fail decoding.
    expect(Exit.isFailure(decodeFrameMeta({ ...frame, contentSha256: "not-a-sha" }))).toBe(true);
    expect(Exit.isFailure(decodeFrameMeta({ ...frame, width: 0 }))).toBe(true);

    const session = {
      sessionId,
      projectId,
      runId,
      viewerId,
      grantId,
      networkPath: "local" as const,
      viewerOnly: true as const,
      state: "active" as const,
      stateLabel: "Live (viewer-only)",
      authorizedCaptureSourceId: captureSourceId,
      pendingCaptureSourceId: null,
      isFrozen: false,
      repeatedFrameCount: 0,
      lastFrame: frame,
      lastChangedFrameAtMs: 1_700_000_005_000,
      activityPanelPreserved: true as const,
      startedAtMs: 1_700_000_001_000,
      updatedAtMs: 1_700_000_005_240,
      endedAtMs: null,
      endReason: null,
    };
    const decodedSession = decodeSessionView(session);
    expect(Exit.isSuccess(decodedSession)).toBe(true);
    if (Exit.isSuccess(decodedSession)) {
      expect(encodeSessionView(decodedSession.value)).toEqual(session);
    }
    // Both viewerOnly and activityPanelPreserved must strictly be literal true.
    expect(Exit.isFailure(decodeSessionView({ ...session, viewerOnly: false }))).toBe(true);
    expect(Exit.isFailure(decodeSessionView({ ...session, activityPanelPreserved: false }))).toBe(
      true,
    );
  });

  it("decodes latency samples, path measurements, errors, and all 8 RPC payload/result pairs", () => {
    const projectId = ProjectId.make("proj-lv-demo");
    const runId = FactoryRunId.make("run-lv-2");
    const viewerId = SteeringAuthorId.make("viewer:bob");
    const grantId = MediaGrantId.make("grant-2");
    const sessionId = LiveViewingSessionId.make("session-2");
    const captureSourceId = CaptureSourceId.make("display:secondary");

    const sample = {
      sampleIndex: 0,
      networkPath: "relayed" as const,
      visibleActionAtMs: 1_700_000_010_000,
      displayedFrameAtMs: 1_700_000_010_820,
      clockOffsetMs: 15,
      latencyMs: 805,
      excluded: false,
      exclusionReason: null,
      traceId: "trace-lv-001",
    };
    expect(Exit.isSuccess(decodeLatencySample(sample))).toBe(true);

    const measurement = {
      networkPath: "relayed" as const,
      targetP95Ms: LIVE_VIEWING_TRIAL_TARGET_P95_MS,
      totalTrials: 20,
      includedSamples: 19,
      excludedCount: 1,
      exclusionsByReason: { source_asleep: 1 },
      p95Ms: 1450,
      maxMs: 1820,
      missCount: 0,
      misses: [],
      passed: true,
    };
    const decodedMeasurement = decodePathMeasurement(measurement);
    expect(Exit.isSuccess(decodedMeasurement)).toBe(true);
    if (Exit.isSuccess(decodedMeasurement)) {
      expect(encodePathMeasurement(decodedMeasurement.value)).toEqual(measurement);
    }

    const err = new FactoryLiveViewingError({
      reason: "viewer_input_forbidden",
      message: "Live viewing is strictly viewer-only.",
      projectId,
      sessionId,
    });
    expect(err._tag).toBe("FactoryLiveViewingError");
    expect(err.reason).toBe("viewer_input_forbidden");
    expect(
      Exit.isSuccess(
        decodeLiveViewingError({
          _tag: "FactoryLiveViewingError",
          reason: "disabled_by_project",
          message: "Live viewing is off by default for this project.",
          projectId,
        }),
      ),
    ).toBe(true);

    const setting = {
      projectId,
      enabled: true,
      updatedBy: viewerId,
      updatedAtMs: 1_700_000_000_100,
    };
    const grant = {
      grantId,
      projectId,
      runId,
      viewerId,
      networkPath: "relayed" as const,
      accessToken: "lv_tok_relayed",
      viewerOnly: true as const,
      issuedAtMs: 1_700_000_000_200,
      expiresAtMs: 1_700_000_060_200,
      revokedAtMs: null,
      usedAtMs: null,
    };
    const session = {
      sessionId,
      projectId,
      runId,
      viewerId,
      grantId,
      networkPath: "relayed" as const,
      viewerOnly: true as const,
      state: "active" as const,
      stateLabel: "Live (viewer-only)",
      authorizedCaptureSourceId: captureSourceId,
      pendingCaptureSourceId: null,
      isFrozen: false,
      repeatedFrameCount: 0,
      lastFrame: null,
      lastChangedFrameAtMs: null,
      activityPanelPreserved: true as const,
      startedAtMs: 1_700_000_000_300,
      updatedAtMs: 1_700_000_000_300,
      endedAtMs: null,
      endReason: null,
    };

    expect(Exit.isSuccess(decodeGetProjectSettingInput({ projectId }))).toBe(true);
    expect(Exit.isSuccess(decodeGetProjectSettingResult({ setting }))).toBe(true);
    expect(Exit.isSuccess(decodeSetProjectEnabledInput({ projectId, enabled: true }))).toBe(true);
    expect(
      Exit.isSuccess(decodeSetProjectEnabledResult({ setting, terminatedSessionCount: 0 })),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeIssueViewerGrantInput({
          projectId,
          runId,
          viewerId,
          networkPath: "relayed",
          ttlMs: 30_000,
        }),
      ),
    ).toBe(true);
    expect(Exit.isSuccess(decodeIssueViewerGrantResult({ grant }))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeRevokeViewerInput({ projectId, runId, viewerId, reason: "viewer_removed" }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeRevokeViewerResult({
          projectId,
          viewerId,
          revokedGrantCount: 1,
          terminatedSessionCount: 1,
          revokedAtMs: 1_700_000_002_000,
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeStartSessionInput({
          grantId,
          accessToken: "lv_tok_relayed",
          captureSourceId,
        }),
      ),
    ).toBe(true);
    expect(Exit.isSuccess(decodeStartSessionResult({ session }))).toBe(true);
    expect(Exit.isSuccess(decodeAuthorizeCaptureSourceInput({ sessionId, captureSourceId }))).toBe(
      true,
    );
    expect(Exit.isSuccess(decodeAuthorizeCaptureSourceResult({ session }))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeReportStreamEventInput({
          sessionId,
          kind: "capture_source_changed",
          captureSourceId,
          detail: "Display switched",
        }),
      ),
    ).toBe(true);
    expect(Exit.isSuccess(decodeReportStreamEventResult({ session }))).toBe(true);
    expect(Exit.isSuccess(decodeGetSessionStateInput({ sessionId }))).toBe(true);
    expect(Exit.isSuccess(decodeGetSessionStateResult({ session }))).toBe(true);
  });

  it("registers all 9 Live Viewing WS RPC methods in WsRpcGroup", () => {
    const lvMethods = Object.values(FACTORY_LIVE_VIEWING_WS_METHODS);
    expect(lvMethods).toHaveLength(9);
    const registered = new Set(WsRpcGroup.requests.keys());
    for (const method of lvMethods) {
      expect(registered.has(method)).toBe(true);
    }
  });
});
