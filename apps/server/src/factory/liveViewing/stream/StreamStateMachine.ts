import { type ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import {
  type CaptureSourceId,
  FactoryLiveViewingError,
  type LiveViewingFailureEventKind,
  type LiveViewingFrameMeta,
  type LiveViewingNetworkPath,
  type LiveViewingSessionId,
  type LiveViewingSessionView,
  type LiveViewingStreamState,
  type MediaGrantId,
} from "@t3tools/contracts/factoryLiveViewing";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";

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

/**
 * Sticky lock tracker associated with `LiveViewingSessionView` snapshots so pure FSM callers
 * preserve `sourceChangeLocked` without adding non-contract fields to `LiveViewingSessionView`.
 */
const sourceChangeLockByView = new WeakMap<LiveViewingSessionView, boolean>();

const isSourceChangeLocked = (session: LiveViewingSessionView, explicitLock?: boolean): boolean =>
  explicitLock === true ||
  sourceChangeLockByView.get(session) === true ||
  session.state === "source_change_stopped" ||
  session.pendingCaptureSourceId !== null;

const markSourceChangeLock = (
  session: LiveViewingSessionView,
  locked: boolean,
): LiveViewingSessionView => {
  sourceChangeLockByView.set(session, locked);
  return session;
};

const clearFallbackFrame = (
  lastFrame: LiveViewingFrameMeta | null,
): LiveViewingFrameMeta | null => {
  if (lastFrame === null || !lastFrame.isFallbackFrame) return lastFrame;
  return {
    ...lastFrame,
    isFallbackFrame: false,
  };
};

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

export const createInitialSession = (input: CreateInitialSessionInput): LiveViewingSessionView =>
  markSourceChangeLock(
    {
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
    },
    false,
  );

export interface FramePushTransitionInput {
  readonly frame: LiveViewingFrameMeta;
  readonly nowMs: number;
  readonly staticFrameThreshold?: number;
  readonly sourceChangeLocked?: boolean;
}

export type FramePushTransitionResult =
  | {
      readonly _tag: "Accepted";
      readonly nextSession: LiveViewingSessionView;
      readonly frameChanged: boolean;
      readonly sourceChangeLocked: boolean;
    }
  | {
      readonly _tag: "Rejected";
      readonly nextSession: LiveViewingSessionView;
      readonly stateChanged: boolean;
      readonly sourceChangeLocked: boolean;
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
  const locked = isSourceChangeLocked(session, input.sourceChangeLocked);
  if (isTerminalStreamState(session.state)) {
    return {
      _tag: "Rejected",
      nextSession: session,
      stateChanged: false,
      sourceChangeLocked: locked,
      error: sessionEndedError(session, "push frame"),
    };
  }

  const sourceMismatch = input.frame.captureSourceId !== session.authorizedCaptureSourceId;

  if (sourceMismatch || locked) {
    const pendingCaptureSourceId = sourceMismatch
      ? input.frame.captureSourceId
      : session.pendingCaptureSourceId;
    const stopped: LiveViewingSessionView = markSourceChangeLock(
      {
        ...session,
        state: "source_change_stopped",
        stateLabel: STREAM_STATE_LABELS.source_change_stopped,
        pendingCaptureSourceId,
        lastFrame: preserveFallbackFrame(session.lastFrame),
        activityPanelPreserved: true,
        updatedAtMs: input.nowMs,
      },
      true,
    );
    const stateChanged =
      session.state !== stopped.state ||
      session.pendingCaptureSourceId !== stopped.pendingCaptureSourceId ||
      !locked;
    const requestedSource = pendingCaptureSourceId ?? input.frame.captureSourceId;
    return {
      _tag: "Rejected",
      nextSession: stopped,
      stateChanged,
      sourceChangeLocked: true,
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
    const nextSession: LiveViewingSessionView = markSourceChangeLock(
      {
        ...session,
        state: nextState,
        stateLabel: STREAM_STATE_LABELS[nextState],
        isFrozen,
        repeatedFrameCount,
        lastFrame: isFrozen ? session.lastFrame : clearFallbackFrame(session.lastFrame),
        lastChangedFrameAtMs:
          session.lastChangedFrameAtMs ?? session.lastFrame?.capturedAtMs ?? null,
        activityPanelPreserved: true,
        updatedAtMs: input.nowMs,
      },
      false,
    );
    return {
      _tag: "Accepted",
      nextSession,
      frameChanged: false,
      sourceChangeLocked: false,
    };
  }

  const acceptedFrame: LiveViewingFrameMeta = {
    ...input.frame,
    isFallbackFrame: false,
  };
  const nextSession: LiveViewingSessionView = markSourceChangeLock(
    {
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
    },
    false,
  );
  return {
    _tag: "Accepted",
    nextSession,
    frameChanged: true,
    sourceChangeLocked: false,
  };
};

export interface CaptureSourceAuthorizationTransitionInput {
  readonly captureSourceId: CaptureSourceId;
  readonly nowMs: number;
  readonly sourceChangeLocked?: boolean;
}

export type SessionTransitionResult =
  | {
      readonly _tag: "Accepted";
      readonly nextSession: LiveViewingSessionView;
      readonly sourceChangeLocked: boolean;
    }
  | {
      readonly _tag: "Rejected";
      readonly nextSession: LiveViewingSessionView;
      readonly sourceChangeLocked: boolean;
      readonly error: FactoryLiveViewingError;
    };

/**
 * Pure transition explicitly authorizing a capture source and returning the session to `active`.
 * Rejected on terminal sessions (`session_ended`) or when `captureSourceId` does not match the
 * pending capture source (`source_change_requires_authorization`).
 */
export const applyCaptureSourceAuthorization = (
  session: LiveViewingSessionView,
  input: CaptureSourceAuthorizationTransitionInput,
): SessionTransitionResult => {
  const locked = isSourceChangeLocked(session, input.sourceChangeLocked);
  if (isTerminalStreamState(session.state)) {
    return {
      _tag: "Rejected",
      nextSession: session,
      sourceChangeLocked: locked,
      error: sessionEndedError(session, "authorize capture source"),
    };
  }

  if (
    !locked ||
    session.pendingCaptureSourceId === null ||
    input.captureSourceId !== session.pendingCaptureSourceId
  ) {
    return {
      _tag: "Rejected",
      nextSession: session,
      sourceChangeLocked: locked,
      error: new FactoryLiveViewingError({
        reason: "source_change_requires_authorization",
        projectId: session.projectId,
        sessionId: session.sessionId,
        message: "Only the currently pending capture source can be approved.",
      }),
    };
  }

  const switchingSource = input.captureSourceId !== session.authorizedCaptureSourceId;
  const keepFrozen = !switchingSource && session.isFrozen;
  const nextState: LiveViewingStreamState = keepFrozen ? "frozen_not_updating" : "active";

  const nextSession: LiveViewingSessionView = markSourceChangeLock(
    {
      ...session,
      authorizedCaptureSourceId: input.captureSourceId,
      pendingCaptureSourceId: null,
      state: nextState,
      stateLabel: STREAM_STATE_LABELS[nextState],
      isFrozen: keepFrozen,
      repeatedFrameCount: switchingSource ? 0 : session.repeatedFrameCount,
      lastChangedFrameAtMs: switchingSource ? null : session.lastChangedFrameAtMs,
      lastFrame: switchingSource
        ? null
        : keepFrozen
          ? session.lastFrame
          : clearFallbackFrame(session.lastFrame),
      activityPanelPreserved: true,
      updatedAtMs: input.nowMs,
    },
    false,
  );
  return { _tag: "Accepted", nextSession, sourceChangeLocked: false };
};

export interface StreamEventTransitionInput {
  readonly kind: LiveViewingFailureEventKind;
  readonly captureSourceId?: CaptureSourceId;
  readonly detail?: string;
  readonly fallbackToLastFrame?: boolean;
  readonly staticFrameThreshold?: number;
  readonly sourceChangeLocked?: boolean;
  readonly nowMs: number;
}

/**
 * Pure LV-3 / LV-4 transition for stream lifecycle and failure events.
 * Preserves `lastFrame` (marked `isFallbackFrame: true` on degraded/disconnected states) and
 * `activityPanelPreserved: true` across every transition. A sticky `sourceChangeLocked` hard stop
 * cannot be erased by `disconnect`, `sleep`, `reconnected`, or `frame_resumed`.
 */
export const applyStreamEvent = (
  session: LiveViewingSessionView,
  input: StreamEventTransitionInput,
): SessionTransitionResult => {
  const locked = isSourceChangeLocked(session, input.sourceChangeLocked);
  if (isTerminalStreamState(session.state)) {
    return {
      _tag: "Rejected",
      nextSession: session,
      sourceChangeLocked: locked,
      error: sessionEndedError(session, `report stream event (${input.kind})`),
    };
  }

  const rawThreshold = input.staticFrameThreshold ?? DEFAULT_STATIC_FRAME_THRESHOLD;
  const threshold = Number.isSafeInteger(rawThreshold) && rawThreshold >= 1 ? rawThreshold : 1;

  if (input.kind === "capture_source_changed") {
    const resolvedPending = input.captureSourceId ?? session.pendingCaptureSourceId;
    const stoppedSession: LiveViewingSessionView = markSourceChangeLock(
      {
        ...session,
        state: "source_change_stopped",
        stateLabel: formatStateLabel("source_change_stopped", input.detail),
        pendingCaptureSourceId: resolvedPending,
        lastFrame: preserveFallbackFrame(session.lastFrame),
        activityPanelPreserved: true,
        updatedAtMs: input.nowMs,
      },
      true,
    );
    if (input.captureSourceId === undefined) {
      return {
        _tag: "Rejected",
        nextSession: stoppedSession,
        sourceChangeLocked: true,
        error: new FactoryLiveViewingError({
          reason: "invalid_input",
          projectId: session.projectId,
          sessionId: session.sessionId,
          message:
            "capture_source_changed stream event requires a non-empty captureSourceId; stream has been locked in source_change_stopped.",
        }),
      };
    }
    return { _tag: "Accepted", nextSession: stoppedSession, sourceChangeLocked: true };
  }

  // Sticky LV-4 hard stop: no stream event can erase an unapproved capture-source change.
  if (locked) {
    const keptStopped: LiveViewingSessionView = markSourceChangeLock(
      {
        ...session,
        state: "source_change_stopped",
        stateLabel: STREAM_STATE_LABELS.source_change_stopped,
        lastFrame: preserveFallbackFrame(session.lastFrame),
        activityPanelPreserved: true,
        updatedAtMs: input.nowMs,
      },
      true,
    );
    return { _tag: "Accepted", nextSession: keptStopped, sourceChangeLocked: true };
  }

  switch (input.kind) {
    case "lost_capture_permission": {
      const nextSession: LiveViewingSessionView = markSourceChangeLock(
        {
          ...session,
          state: "lost_capture_permission",
          stateLabel: formatStateLabel("lost_capture_permission", input.detail),
          lastFrame: preserveFallbackFrame(session.lastFrame),
          activityPanelPreserved: true,
          updatedAtMs: input.nowMs,
        },
        false,
      );
      return { _tag: "Accepted", nextSession, sourceChangeLocked: false };
    }

    case "sleep": {
      const nextSession: LiveViewingSessionView = markSourceChangeLock(
        {
          ...session,
          state: "source_asleep",
          stateLabel: formatStateLabel("source_asleep", input.detail),
          lastFrame: preserveFallbackFrame(session.lastFrame),
          activityPanelPreserved: true,
          updatedAtMs: input.nowMs,
        },
        false,
      );
      return { _tag: "Accepted", nextSession, sourceChangeLocked: false };
    }

    case "disconnect": {
      const useFallback =
        input.fallbackToLastFrame === true ||
        session.state === "reconnecting" ||
        session.state === "disconnected_fallback";
      const nextState: LiveViewingStreamState = useFallback
        ? "disconnected_fallback"
        : "reconnecting";
      const nextSession: LiveViewingSessionView = markSourceChangeLock(
        {
          ...session,
          state: nextState,
          stateLabel: formatStateLabel(nextState, input.detail),
          lastFrame: preserveFallbackFrame(session.lastFrame),
          activityPanelPreserved: true,
          updatedAtMs: input.nowMs,
        },
        false,
      );
      return { _tag: "Accepted", nextSession, sourceChangeLocked: false };
    }

    case "reconnected": {
      const nextSession: LiveViewingSessionView = markSourceChangeLock(
        {
          ...session,
          state: "active",
          stateLabel: formatStateLabel("active", input.detail),
          isFrozen: false,
          lastFrame: clearFallbackFrame(session.lastFrame),
          activityPanelPreserved: true,
          updatedAtMs: input.nowMs,
        },
        false,
      );
      return { _tag: "Accepted", nextSession, sourceChangeLocked: false };
    }

    case "static_frame_detected": {
      const nextSession: LiveViewingSessionView = markSourceChangeLock(
        {
          ...session,
          state: "frozen_not_updating",
          stateLabel: formatStateLabel("frozen_not_updating", input.detail),
          isFrozen: true,
          repeatedFrameCount: Math.max(session.repeatedFrameCount + 1, threshold),
          lastChangedFrameAtMs:
            session.lastChangedFrameAtMs ?? session.lastFrame?.capturedAtMs ?? null,
          activityPanelPreserved: true,
          updatedAtMs: input.nowMs,
        },
        false,
      );
      return { _tag: "Accepted", nextSession, sourceChangeLocked: false };
    }

    case "frame_resumed": {
      const nextSession: LiveViewingSessionView = markSourceChangeLock(
        {
          ...session,
          state: "active",
          stateLabel: formatStateLabel("active", input.detail),
          isFrozen: false,
          repeatedFrameCount: 0,
          lastFrame: clearFallbackFrame(session.lastFrame),
          activityPanelPreserved: true,
          updatedAtMs: input.nowMs,
        },
        false,
      );
      return { _tag: "Accepted", nextSession, sourceChangeLocked: false };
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
  if (isTerminalStreamState(session.state)) return session;
  const trimmedDetail = input.detail?.trim();
  const endReason = TrimmedNonEmptyString.make(
    trimmedDetail !== undefined && trimmedDetail.length > 0 ? trimmedDetail : input.reason,
  );
  return {
    ...session,
    state: input.reason,
    stateLabel: STREAM_STATE_LABELS[input.reason],
    lastFrame: null,
    pendingCaptureSourceId: null,
    activityPanelPreserved: true,
    updatedAtMs: input.nowMs,
    endedAtMs: session.endedAtMs ?? input.nowMs,
    endReason,
  };
};
