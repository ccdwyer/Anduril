import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import type {
  CaptureSourceId,
  FactoryLiveViewingError,
  LiveViewingFailureEventKind,
  LiveViewingFrameMeta,
  LiveViewingSessionId,
  LiveViewingSessionView,
  MediaGrantId,
} from "@t3tools/contracts/factoryLiveViewing";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

export const DEFAULT_STATIC_FRAME_THRESHOLD = 3 as const;

export interface StartLiveViewingSessionInput {
  readonly grantId: MediaGrantId;
  readonly accessToken: string;
  readonly captureSourceId: CaptureSourceId;
  readonly expectedViewerId?: SteeringAuthorId;
  readonly nowMs?: number;
}

export interface PushLiveViewingFrameInput {
  readonly sessionId: LiveViewingSessionId;
  readonly frame: LiveViewingFrameMeta;
  /** A source can switch away and back during a relay round trip. */
  readonly sourceGeneration?: symbol;
  readonly payloadBytes?: Uint8Array;
  readonly staticFrameThreshold?: number;
  readonly nowMs?: number;
}

export interface AuthorizeCaptureSourceInput {
  readonly sessionId: LiveViewingSessionId;
  readonly captureSourceId: CaptureSourceId;
  readonly actorId: SteeringAuthorId;
  readonly nowMs?: number;
}

export interface ReportLiveViewingStreamEventInput {
  readonly sessionId: LiveViewingSessionId;
  readonly kind: LiveViewingFailureEventKind;
  readonly captureSourceId?: CaptureSourceId;
  readonly detail?: string;
  /** When `kind === "disconnect"`, immediately enter `disconnected_fallback` preserving last frame. */
  readonly fallbackToLastFrame?: boolean;
  readonly nowMs?: number;
}

export interface RejectViewerInputRequest {
  readonly sessionId: LiveViewingSessionId;
  readonly viewerId: SteeringAuthorId;
  readonly attemptedInputKind: string;
}

export interface TerminateLiveViewingSessionInput {
  readonly sessionId: LiveViewingSessionId;
  readonly reason: "revoked" | "disabled_by_project";
  readonly detail?: string;
  readonly nowMs?: number;
}

/**
 * `LV-1` / `LV-3` / `LV-4` viewer-only stream session port: rejects viewer input, stops on
 * unauthorized capture-source changes, labels frozen streams, and preserves `lastFrame` + activity.
 */
export class LiveViewingStreamPort extends Context.Service<
  LiveViewingStreamPort,
  {
    readonly startSession: (
      input: StartLiveViewingSessionInput,
    ) => Effect.Effect<LiveViewingSessionView, FactoryLiveViewingError>;
    readonly pushFrame: (
      input: PushLiveViewingFrameInput,
    ) => Effect.Effect<LiveViewingSessionView, FactoryLiveViewingError>;
    readonly authorizeCaptureSource: (
      input: AuthorizeCaptureSourceInput,
    ) => Effect.Effect<LiveViewingSessionView, FactoryLiveViewingError>;
    readonly reportStreamEvent: (
      input: ReportLiveViewingStreamEventInput,
    ) => Effect.Effect<LiveViewingSessionView, FactoryLiveViewingError>;
    readonly rejectViewerInput: (
      input: RejectViewerInputRequest,
    ) => Effect.Effect<never, FactoryLiveViewingError>;
    readonly terminateSession: (
      input: TerminateLiveViewingSessionInput,
    ) => Effect.Effect<LiveViewingSessionView, FactoryLiveViewingError>;
    readonly getSession: (
      sessionId: LiveViewingSessionId,
    ) => Effect.Effect<Option.Option<LiveViewingSessionView>, FactoryLiveViewingError>;
    readonly listActiveSessionsForProject: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<LiveViewingSessionView>, FactoryLiveViewingError>;
    readonly listActiveSessionsForViewer: (
      runId: FactoryRunId,
      viewerId: SteeringAuthorId,
    ) => Effect.Effect<ReadonlyArray<LiveViewingSessionView>, FactoryLiveViewingError>;
  }
>()("t3/factory/liveViewing/ports/LiveViewingStreamPort") {}
