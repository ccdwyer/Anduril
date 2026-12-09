import {
  type CaptureSourceId,
  FactoryLiveViewingError,
  type FactoryRunId,
  type LiveViewingFailureEventKind,
  type LiveViewingFrameMeta,
  type LiveViewingNetworkPath,
  type LiveViewingSessionId,
  type LiveViewingSessionView,
  type LiveViewingStreamState,
  type MediaGrantId,
  type ProjectId,
  type SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";

import { DEFAULT_STATIC_FRAME_THRESHOLD } from "../ports/LiveViewingStreamPort.ts";

type TrimmedLabel = typeof TrimmedNonEmptyString.Type;

/**
 * Canonical human-readable labels for all 9 `LiveViewingStreamState` values (`LV-3`, `LV-4`, `LV-5`).
 */
export const STREAM_STATE_LABELS: Readonly<Record<LiveViewingStreamState, TrimmedLabel>> = {
  active: TrimmedNonEmptyString.make("Live stream active"),
  lost_capture_permission: TrimmedNonEmptyString.make("Capture permission lost"),
  source_asleep: TrimmedNonEmptyString.make("Capture host asleep"),
  reconnecting: TrimmedNonEmptyString.make("Reconnecting live stream"),
  source_change_stopped: TrimmedNonEmptyString.make(
    // oxlint-disable-next-line t3code/no-em-dash-copy -- Canonical LV-3 stateLabel required by Live Viewing contract.
    "Stream stopped — capture source changed (authorization required)",
  ),
  frozen_not_updating: TrimmedNonEmptyString.make("Stream not updating (frozen frame)"),
  disconnected_fallback: TrimmedNonEmptyString.make(
    // oxlint-disable-next-line t3code/no-em-dash-copy -- Canonical LV-4 stateLabel required by Live Viewing contract.
    "Stream disconnected — showing last timestamped frame",
  ),
  revoked: TrimmedNonEmptyString.make("Viewer session revoked"),
  disabled_by_project: TrimmedNonEmptyString.make("Live viewing disabled for project"),
};

const FALLBACK_FRAME_DEFAULT_LABEL = TrimmedNonEmptyString.make(
  "Last timestamped frame (fallback)",
);

export const getStreamStateLabel = (state: LiveViewingStreamState): TrimmedLabel =>
  STREAM_STATE_LABELS[state];

export const isTerminalStreamState = (state: LiveViewingStreamState): boolean =>
  state === "revoked" || state === "disabled_by_project";

const formatStateLabel = (
  state: LiveViewingStreamState,
  detail: string | undefined,
): TrimmedLabel => {
  const base = STREAM_STATE_LABELS[state];
  const trimmed = detail?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return base;
  }
  return TrimmedNonEmptyString.make(`${base}: ${trimmed}`);
};

const preserveFallbackFrame = (
  lastFrame: LiveViewingFrameMeta | null,
): LiveViewingFrameMeta | null => {
  if (lastFrame === null) return null;
  return {
    ...lastFrame,
    isFallbackFrame: true,
    label: lastFrame.label ?? FALLBACK_FRAME_DEFAULT_LABEL,
  };
};

const sessionEndedError = (
  session: LiveViewingSessionView,
  action: string,
): FactoryLiveViewingError =>
  new FactoryLiveViewingError({
    reason: "session_ended",
    projectId: session.projectId,
    sessionId: session.sessionId,
    message: `Cannot ${action}: live viewing session ${session.sessionId} has already ended (${session.state}).`,
  });

export interface CreateInitialSessionInput {
  readonly sessionId: LiveViewingSessionId;
  readonly projectId: ProjectId;
  readonly runId: FactoryRunId;
  readonly viewerId: SteeringAuthorId;
  readonly grantId: MediaGrantId;
  readonly networkPath: LiveViewingNetworkPath;
  readonly authorizedCaptureSourceId: CaptureSourceId;
  readonly startedAtMs: number;
}

export const createInitialSession = (input: CreateInitialSessionInput): LiveViewingSessionView => ({
  sessionId: input.sessionId,
  projectId: input.projectId,
  runId: input.runId,
  viewerId: input.viewerId,
  grantId: input.grantId,
  networkPath: input.networkPath,
  viewerOnly: true,
  state: "active",
  stateLabel: STREAM_STATE_LABELS.active,
  authorizedCaptureSourceId: input.authorizedCaptureSourceId,
  pendingCaptureSourceId: null,
  isFrozen: false,
  repeatedFrameCount: 0,
  lastFrame: null,
  lastChangedFrameAtMs: null,
  activityPanelPreserved: true,
  startedAtMs: input.startedAtMs,
  updatedAtMs: input.startedAtMs,
  endedAtMs: null,
  endReason: null,
});

export interface FramePushTransitionInput {
  readonly frame: LiveViewingFrameMeta;
  readonly nowMs: number;
  readonly staticFrameThreshold?: number;
}

export type FramePushTransitionResult =
  | {
      readonly _tag: "Accepted";
      readonly nextSession: LiveViewingSessionView;
      readonly frameChanged: boolean;
    }
  | {
      readonly _tag: "Rejected";
      readonly nextSession: LiveViewingSessionView;
      readonly stateChanged: boolean;
      readonly error: FactoryLiveViewingError;
    };

/**
 * Pure LV-3/LV-4 frame transition: enforces source-change stop without overwriting `lastFrame`
 * and detects frozen repeated frames once `repeatedFrameCount >= threshold`.
 */
export const applyFramePush = (
  session: LiveViewingSessionView,
  input: FramePushTransitionInput,
): FramePushTransitionResult => {
  if (isTerminalStreamState(session.state)) {
    return {
      _tag: "Rejected",
      nextSession: session,
      stateChanged: false,
      error: sessionEndedError(session, "push frame"),
    };
  }

  const sourceMismatch = input.frame.captureSourceId !== session.authorizedCaptureSourceId;
  const awaitingSourceAuth =
    session.state === "source_change_stopped" || session.pendingCaptureSourceId !== null;

  if (sourceMismatch || awaitingSourceAuth) {
    const pendingCaptureSourceId = sourceMismatch
      ? input.frame.captureSourceId
      : session.pendingCaptureSourceId;
    const stopped: LiveViewingSessionView = {
      ...session,
      state: "source_change_stopped",
      stateLabel: STREAM_STATE_LABELS.source_change_stopped,
      pendingCaptureSourceId,
      lastFrame: preserveFallbackFrame(session.lastFrame),
      activityPanelPreserved: true,
      updatedAtMs: input.nowMs,
    };
    const stateChanged =
      session.state !== stopped.state ||
      session.pendingCaptureSourceId !== stopped.pendingCaptureSourceId;
    const requestedSource = pendingCaptureSourceId ?? input.frame.captureSourceId;
    return {
      _tag: "Rejected",
      nextSession: stopped,
      stateChanged,
      error: new FactoryLiveViewingError({
        reason: "source_change_requires_authorization",
        projectId: session.projectId,
        sessionId: session.sessionId,
        message: `Capture source changed from ${session.authorizedCaptureSourceId} to ${requestedSource}; explicit authorization is required before resuming.`,
      }),
    };
  }

  const rawThreshold = input.staticFrameThreshold ?? DEFAULT_STATIC_FRAME_THRESHOLD;
  const threshold = Number.isSafeInteger(rawThreshold) && rawThreshold >= 1 ? rawThreshold : 1;

  const isRepeated =
    session.lastFrame !== null && session.lastFrame.contentSha256 === input.frame.contentSha256;

  if (isRepeated) {
    const repeatedFrameCount = session.repeatedFrameCount + 1;
    const isFrozen = repeatedFrameCount >= threshold;
    const nextState: LiveViewingStreamState = isFrozen ? "frozen_not_updating" : "active";
    const nextSession: LiveViewingSessionView = {
      ...session,
      state: nextState,
      stateLabel: STREAM_STATE_LABELS[nextState],
      isFrozen,
      repeatedFrameCount,
      lastFrame: session.lastFrame,
      lastChangedFrameAtMs: session.lastChangedFrameAtMs ?? session.lastFrame?.capturedAtMs ?? null,
      activityPanelPreserved: true,
      updatedAtMs: input.nowMs,
    };
    return {
      _tag: "Accepted",
      nextSession,
      frameChanged: false,
    };
  }

  const acceptedFrame: LiveViewingFrameMeta = {
    ...input.frame,
    isFallbackFrame: false,
  };
  const nextSession: LiveViewingSessionView = {
    ...session,
    state: "active",
    stateLabel: STREAM_STATE_LABELS.active,
    pendingCaptureSourceId: null,
    isFrozen: false,
    repeatedFrameCount: 0,
    lastFrame: acceptedFrame,
    lastChangedFrameAtMs: acceptedFrame.capturedAtMs,
    activityPanelPreserved: true,
    updatedAtMs: input.nowMs,
  };
  return {
    _tag: "Accepted",
    nextSession,
    frameChanged: true,
  };
};

export interface CaptureSourceAuthorizationTransitionInput {
  readonly captureSourceId: CaptureSourceId;
  readonly nowMs: number;
}

export type SessionTransitionResult =
  | {
      readonly _tag: "Accepted";
      readonly nextSession: LiveViewingSessionView;
    }
  | {
      readonly _tag: "Rejected";
      readonly nextSession: LiveViewingSessionView;
      readonly error: FactoryLiveViewingError;
    };

/**
 * Pure transition explicitly authorizing a capture source and returning the session to `active`.
 * Rejected on terminal sessions (`session_ended`).
 */
export const applyCaptureSourceAuthorization = (
  session: LiveViewingSessionView,
  input: CaptureSourceAuthorizationTransitionInput,
): SessionTransitionResult => {
  if (isTerminalStreamState(session.state)) {
    return {
      _tag: "Rejected",
      nextSession: session,
      error: sessionEndedError(session, "authorize capture source"),
    };
  }

  const nextSession: LiveViewingSessionView = {
    ...session,
    authorizedCaptureSourceId: input.captureSourceId,
    pendingCaptureSourceId: null,
    state: "active",
    stateLabel: STREAM_STATE_LABELS.active,
    isFrozen: false,
    repeatedFrameCount: 0,
    activityPanelPreserved: true,
    updatedAtMs: input.nowMs,
  };
  return { _tag: "Accepted", nextSession };
};

export interface StreamEventTransitionInput {
  readonly kind: LiveViewingFailureEventKind;
  readonly captureSourceId?: CaptureSourceId;
  readonly detail?: string;
  readonly fallbackToLastFrame?: boolean;
  readonly staticFrameThreshold?: number;
  readonly nowMs: number;
}

/**
 * Pure LV-3 / LV-4 transition for stream lifecycle and failure events.
 * Preserves `lastFrame` (marked `isFallbackFrame: true` on degraded/disconnected states) and
 * `activityPanelPreserved: true` across every transition.
 */
export const applyStreamEvent = (
  session: LiveViewingSessionView,
  input: StreamEventTransitionInput,
): SessionTransitionResult => {
  if (isTerminalStreamState(session.state)) {
    return {
      _tag: "Rejected",
      nextSession: session,
      error: sessionEndedError(session, `report stream event (${input.kind})`),
    };
  }

  const rawThreshold = input.staticFrameThreshold ?? DEFAULT_STATIC_FRAME_THRESHOLD;
  const threshold = Number.isSafeInteger(rawThreshold) && rawThreshold >= 1 ? rawThreshold : 1;

  switch (input.kind) {
    case "lost_capture_permission": {
      const nextSession: LiveViewingSessionView = {
        ...session,
        state: "lost_capture_permission",
        stateLabel: formatStateLabel("lost_capture_permission", input.detail),
        lastFrame: preserveFallbackFrame(session.lastFrame),
        activityPanelPreserved: true,
        updatedAtMs: input.nowMs,
      };
      return { _tag: "Accepted", nextSession };
    }

    case "sleep": {
      const nextSession: LiveViewingSessionView = {
        ...session,
        state: "source_asleep",
        stateLabel: formatStateLabel("source_asleep", input.detail),
        lastFrame: preserveFallbackFrame(session.lastFrame),
        activityPanelPreserved: true,
        updatedAtMs: input.nowMs,
      };
      return { _tag: "Accepted", nextSession };
    }

    case "disconnect": {
      const useFallback =
        input.fallbackToLastFrame === true ||
        session.state === "reconnecting" ||
        session.state === "disconnected_fallback";
      const nextState: LiveViewingStreamState = useFallback
        ? "disconnected_fallback"
        : "reconnecting";
      const nextSession: LiveViewingSessionView = {
        ...session,
        state: nextState,
        stateLabel: formatStateLabel(nextState, input.detail),
        lastFrame: preserveFallbackFrame(session.lastFrame),
        activityPanelPreserved: true,
        updatedAtMs: input.nowMs,
      };
      return { _tag: "Accepted", nextSession };
    }

    case "reconnected": {
      // Never bypass an unapproved capture-source change on reconnect.
      if (session.state === "source_change_stopped" || session.pendingCaptureSourceId !== null) {
        const nextSession: LiveViewingSessionView = {
          ...session,
          state: "source_change_stopped",
          stateLabel: STREAM_STATE_LABELS.source_change_stopped,
          lastFrame: preserveFallbackFrame(session.lastFrame),
          activityPanelPreserved: true,
          updatedAtMs: input.nowMs,
        };
        return { _tag: "Accepted", nextSession };
      }

      const nextSession: LiveViewingSessionView = {
        ...session,
        state: "active",
        stateLabel: formatStateLabel("active", input.detail),
        isFrozen: false,
        activityPanelPreserved: true,
        updatedAtMs: input.nowMs,
      };
      return { _tag: "Accepted", nextSession };
    }

    case "capture_source_changed": {
      const nextSession: LiveViewingSessionView = {
        ...session,
        state: "source_change_stopped",
        stateLabel: formatStateLabel("source_change_stopped", input.detail),
        pendingCaptureSourceId: input.captureSourceId ?? session.pendingCaptureSourceId,
        lastFrame: preserveFallbackFrame(session.lastFrame),
        activityPanelPreserved: true,
        updatedAtMs: input.nowMs,
      };
      return { _tag: "Accepted", nextSession };
    }

    case "static_frame_detected": {
      const nextSession: LiveViewingSessionView = {
        ...session,
        state: "frozen_not_updating",
        stateLabel: formatStateLabel("frozen_not_updating", input.detail),
        isFrozen: true,
        repeatedFrameCount: Math.max(session.repeatedFrameCount + 1, threshold),
        lastChangedFrameAtMs:
          session.lastChangedFrameAtMs ?? session.lastFrame?.capturedAtMs ?? null,
        activityPanelPreserved: true,
        updatedAtMs: input.nowMs,
      };
      return { _tag: "Accepted", nextSession };
    }

    case "frame_resumed": {
      // Never bypass an unapproved capture-source change on frame_resumed.
      if (session.state === "source_change_stopped" || session.pendingCaptureSourceId !== null) {
        const nextSession: LiveViewingSessionView = {
          ...session,
          state: "source_change_stopped",
          stateLabel: STREAM_STATE_LABELS.source_change_stopped,
          lastFrame: preserveFallbackFrame(session.lastFrame),
          activityPanelPreserved: true,
          updatedAtMs: input.nowMs,
        };
        return { _tag: "Accepted", nextSession };
      }

      const nextSession: LiveViewingSessionView = {
        ...session,
        state: "active",
        stateLabel: formatStateLabel("active", input.detail),
        isFrozen: false,
        repeatedFrameCount: 0,
        activityPanelPreserved: true,
        updatedAtMs: input.nowMs,
      };
      return { _tag: "Accepted", nextSession };
    }
  }
};

export interface TerminateSessionTransitionInput {
  readonly reason: "revoked" | "disabled_by_project";
  readonly detail?: string;
  readonly nowMs: number;
}

/**
 * Pure transition terminating a session into a terminal state (`revoked` or `disabled_by_project`).
 * Idempotent if already terminated.
 */
export const applySessionTermination = (
  session: LiveViewingSessionView,
  input: TerminateSessionTransitionInput,
): LiveViewingSessionView => {
  const trimmedDetail = input.detail?.trim();
  const endReason = TrimmedNonEmptyString.make(
    trimmedDetail !== undefined && trimmedDetail.length > 0 ? trimmedDetail : input.reason,
  );
  return {
    ...session,
    state: input.reason,
    stateLabel: STREAM_STATE_LABELS[input.reason],
    lastFrame: preserveFallbackFrame(session.lastFrame),
    activityPanelPreserved: true,
    updatedAtMs: input.nowMs,
    endedAtMs: session.endedAtMs ?? input.nowMs,
    endReason,
  };
};
