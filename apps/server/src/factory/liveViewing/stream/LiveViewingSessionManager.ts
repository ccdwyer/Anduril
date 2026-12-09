import {
  FactoryLiveViewingError,
  type FactoryRunId,
  type LiveViewingFrameMeta,
  LiveViewingSessionId,
  type LiveViewingSessionView,
  type ProjectId,
  type SteeringAuthorId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  LiveViewingPolicyPort,
  type LiveViewingRevocationEvent,
} from "../ports/LiveViewingPolicyPort.ts";
import { LiveViewingRelayPort } from "../ports/LiveViewingRelayPort.ts";
import {
  type AuthorizeCaptureSourceInput,
  DEFAULT_STATIC_FRAME_THRESHOLD,
  LiveViewingStreamPort,
  type PushLiveViewingFrameInput,
  type RejectViewerInputRequest,
  type ReportLiveViewingStreamEventInput,
  type StartLiveViewingSessionInput,
  type TerminateLiveViewingSessionInput,
} from "../ports/LiveViewingStreamPort.ts";
import {
  applyCaptureSourceAuthorization,
  applyFramePush,
  applySessionTermination,
  applyStreamEvent,
  createInitialSession,
  isTerminalStreamState,
} from "./StreamStateMachine.ts";

export type LiveViewingSessionEventKind = "snapshot" | "frame" | "state" | "terminated";

export interface LiveViewingSessionEvent {
  readonly kind: LiveViewingSessionEventKind;
  readonly session: LiveViewingSessionView;
  readonly occurredAtMs: number;
  readonly detail: string | null;
}

export interface LiveViewingStoredFramePayload {
  readonly session: LiveViewingSessionView;
  readonly frame: LiveViewingFrameMeta;
  readonly payloadBytes: Uint8Array | null;
}

export interface LiveViewingSessionManagerOptions {
  readonly defaultStaticFrameThreshold?: number;
}

type LiveViewingStreamService = LiveViewingStreamPort["Service"];

export interface LiveViewingSessionManagerService extends LiveViewingStreamService {
  /**
   * Returns a viewer-only live event stream for `sessionId` that begins with the current session
   * snapshot, streams frame/state updates, and ends immediately upon `revoked` or
   * `disabled_by_project`.
   */
  readonly subscribeSessionEvents: (
    sessionId: LiveViewingSessionId,
  ) => Effect.Effect<Stream.Stream<LiveViewingSessionEvent>, FactoryLiveViewingError>;
  /**
   * Acquires a scoped subscriber queue for `sessionId`; cleaned up automatically when the scope
   * closes or when the session terminates.
   */
  readonly subscribeSessionQueue: (
    sessionId: LiveViewingSessionId,
  ) => Effect.Effect<
    Queue.Queue<LiveViewingSessionEvent, Cause.Done>,
    FactoryLiveViewingError,
    Scope.Scope
  >;
  /**
   * Returns the preserved LV-4 last timestamped frame metadata and stored payload bytes (if any).
   */
  readonly getLastFramePayload: (
    sessionId: LiveViewingSessionId,
  ) => Effect.Effect<Option.Option<LiveViewingStoredFramePayload>, FactoryLiveViewingError>;
  /**
   * Returns the count of rejected viewer input attempts recorded by this manager instance.
   */
  readonly getRejectedViewerInputCount: () => Effect.Effect<number>;
}

/**
 * Live `LV-1` / `LV-3` / `LV-4` viewer-only session manager backing `LiveViewingStreamPort`,
 * subscriber fan-out for SSE streams, and LV-4 last timestamped frame payload preservation.
 */
export class LiveViewingSessionManager extends Context.Service<
  LiveViewingSessionManager,
  LiveViewingSessionManagerService
>()("t3/factory/liveViewing/stream/LiveViewingSessionManager") {}

interface SessionRecord {
  view: LiveViewingSessionView;
  lastFramePayloadBytes: Uint8Array | null;
}

const makeManager = Effect.fn("LiveViewingSessionManager.make")(function* (
  options: LiveViewingSessionManagerOptions = {},
) {
  const policy = yield* LiveViewingPolicyPort;
  // Consulted optionally so Wave 2 wiring can provide LiveViewingRelayPort alongside the manager.
  yield* Effect.serviceOption(LiveViewingRelayPort);

  const defaultStaticFrameThreshold =
    options.defaultStaticFrameThreshold ?? DEFAULT_STATIC_FRAME_THRESHOLD;

  const sessionsById = new Map<LiveViewingSessionId, SessionRecord>();
  const subscribersBySessionId = new Map<
    LiveViewingSessionId,
    Set<Queue.Queue<LiveViewingSessionEvent, Cause.Done>>
  >();
  let sessionSeq = 0;
  let rejectedViewerInputCount = 0;

  const requireRecord = Effect.fn("LiveViewingSessionManager.requireRecord")(function* (
    sessionId: LiveViewingSessionId,
  ) {
    const record = sessionsById.get(sessionId);
    if (record === undefined) {
      return yield* new FactoryLiveViewingError({
        reason: "session_not_found",
        sessionId,
        message: `Live viewing session ${sessionId} not found.`,
      });
    }
    return record;
  });

  const broadcastEvent = (sessionId: LiveViewingSessionId, event: LiveViewingSessionEvent) => {
    const subscribers = subscribersBySessionId.get(sessionId);
    if (subscribers === undefined || subscribers.size === 0) return;
    for (const queue of Array.from(subscribers)) {
      Queue.offerUnsafe(queue, event);
    }
  };

  const broadcastTerminationAndClose = (
    sessionId: LiveViewingSessionId,
    terminated: LiveViewingSessionView,
    occurredAtMs: number,
    detail: string | null,
  ) => {
    const subscribers = subscribersBySessionId.get(sessionId);
    if (subscribers === undefined || subscribers.size === 0) return;
    const terminalEvent: LiveViewingSessionEvent = {
      kind: "terminated",
      session: terminated,
      occurredAtMs,
      detail,
    };
    for (const queue of Array.from(subscribers)) {
      Queue.offerUnsafe(queue, terminalEvent);
      Queue.endUnsafe(queue);
    }
    subscribers.clear();
    subscribersBySessionId.delete(sessionId);
  };

  const terminateRecordInternal = (
    record: SessionRecord,
    reason: "revoked" | "disabled_by_project",
    detail: string | undefined,
    nowMs: number,
  ): LiveViewingSessionView => {
    const updated = applySessionTermination(record.view, {
      reason,
      ...(detail !== undefined ? { detail } : {}),
      nowMs,
    });
    record.view = updated;
    broadcastTerminationAndClose(updated.sessionId, updated, nowMs, updated.endReason);
    return updated;
  };

  const handleRevocationEvent = Effect.fn("LiveViewingSessionManager.handleRevocationEvent")(
    (event: LiveViewingRevocationEvent) =>
      Effect.sync(() => {
        let terminatedCount = 0;
        for (const record of sessionsById.values()) {
          const view = record.view;
          if (isTerminalStreamState(view.state)) continue;
          if (view.projectId !== event.projectId) continue;
          if (event.kind === "viewer_revoked") {
            if (view.viewerId !== event.viewerId) continue;
            if (event.runId !== null && view.runId !== event.runId) continue;
            terminateRecordInternal(record, "revoked", event.reason, event.occurredAtMs);
            terminatedCount += 1;
          } else {
            terminateRecordInternal(
              record,
              "disabled_by_project",
              event.reason,
              event.occurredAtMs,
            );
            terminatedCount += 1;
          }
        }
        return terminatedCount;
      }),
  );

  const unsubscribeRevocations = yield* policy.subscribeRevocations(handleRevocationEvent);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unsubscribeRevocations();
      for (const subscribers of subscribersBySessionId.values()) {
        for (const queue of Array.from(subscribers)) {
          Queue.endUnsafe(queue);
        }
        subscribers.clear();
      }
      subscribersBySessionId.clear();
    }),
  );

  const startSession: LiveViewingSessionManagerService["startSession"] = Effect.fn(
    "LiveViewingSessionManager.startSession",
  )(function* (input: StartLiveViewingSessionInput) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const grant = yield* policy.validateAndConsumeGrant({
      grantId: input.grantId,
      accessToken: input.accessToken,
      nowMs,
    });

    sessionSeq += 1;
    const sessionId = LiveViewingSessionId.make(`lv-session-${sessionSeq}`);
    const view = createInitialSession({
      sessionId,
      projectId: grant.projectId,
      runId: grant.runId,
      viewerId: grant.viewerId,
      grantId: grant.grantId,
      networkPath: grant.networkPath,
      authorizedCaptureSourceId: input.captureSourceId,
      startedAtMs: nowMs,
    });
    sessionsById.set(sessionId, {
      view,
      lastFramePayloadBytes: null,
    });
    return view;
  });

  const pushFrame: LiveViewingSessionManagerService["pushFrame"] = Effect.fn(
    "LiveViewingSessionManager.pushFrame",
  )(function* (input: PushLiveViewingFrameInput) {
    const record = yield* requireRecord(input.sessionId);
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const result = applyFramePush(record.view, {
      frame: input.frame,
      nowMs,
      staticFrameThreshold: input.staticFrameThreshold ?? defaultStaticFrameThreshold,
    });

    if (result._tag === "Rejected") {
      // Persist source_change_stopped state transition without replacing lastFrame or payloadBytes.
      record.view = result.nextSession;
      if (result.stateChanged) {
        broadcastEvent(input.sessionId, {
          kind: "state",
          session: result.nextSession,
          occurredAtMs: nowMs,
          detail: result.error.message,
        });
      }
      return yield* result.error;
    }

    record.view = result.nextSession;
    if (result.frameChanged) {
      record.lastFramePayloadBytes =
        input.payloadBytes !== undefined ? new Uint8Array(input.payloadBytes) : null;
    }
    broadcastEvent(input.sessionId, {
      kind: result.frameChanged ? "frame" : "state",
      session: result.nextSession,
      occurredAtMs: nowMs,
      detail: null,
    });
    return result.nextSession;
  });

  const authorizeCaptureSource: LiveViewingSessionManagerService["authorizeCaptureSource"] =
    Effect.fn("LiveViewingSessionManager.authorizeCaptureSource")(function* (
      input: AuthorizeCaptureSourceInput,
    ) {
      const record = yield* requireRecord(input.sessionId);
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const result = applyCaptureSourceAuthorization(record.view, {
        captureSourceId: input.captureSourceId,
        nowMs,
      });
      if (result._tag === "Rejected") {
        return yield* result.error;
      }
      record.view = result.nextSession;
      broadcastEvent(input.sessionId, {
        kind: "state",
        session: result.nextSession,
        occurredAtMs: nowMs,
        detail: `Capture source authorized by ${input.actorId}`,
      });
      return result.nextSession;
    });

  const reportStreamEvent: LiveViewingSessionManagerService["reportStreamEvent"] = Effect.fn(
    "LiveViewingSessionManager.reportStreamEvent",
  )(function* (input: ReportLiveViewingStreamEventInput) {
    const record = yield* requireRecord(input.sessionId);
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const result = applyStreamEvent(record.view, {
      kind: input.kind,
      ...(input.captureSourceId !== undefined ? { captureSourceId: input.captureSourceId } : {}),
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(input.fallbackToLastFrame !== undefined
        ? { fallbackToLastFrame: input.fallbackToLastFrame }
        : {}),
      staticFrameThreshold: defaultStaticFrameThreshold,
      nowMs,
    });
    if (result._tag === "Rejected") {
      return yield* result.error;
    }
    record.view = result.nextSession;
    broadcastEvent(input.sessionId, {
      kind: "state",
      session: result.nextSession,
      occurredAtMs: nowMs,
      detail: input.detail ?? null,
    });
    return result.nextSession;
  });

  const rejectViewerInput: LiveViewingSessionManagerService["rejectViewerInput"] = Effect.fn(
    "LiveViewingSessionManager.rejectViewerInput",
  )(function* (input: RejectViewerInputRequest) {
    rejectedViewerInputCount += 1;
    return yield* new FactoryLiveViewingError({
      reason: "viewer_input_forbidden",
      sessionId: input.sessionId,
      message: `Viewer input (${input.attemptedInputKind}) from ${input.viewerId} is forbidden: live viewing is strictly viewer-only.`,
    });
  });

  const terminateSession: LiveViewingSessionManagerService["terminateSession"] = Effect.fn(
    "LiveViewingSessionManager.terminateSession",
  )(function* (input: TerminateLiveViewingSessionInput) {
    const record = yield* requireRecord(input.sessionId);
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    return terminateRecordInternal(record, input.reason, input.detail, nowMs);
  });

  const getSession: LiveViewingSessionManagerService["getSession"] = Effect.fn(
    "LiveViewingSessionManager.getSession",
  )((sessionId: LiveViewingSessionId) =>
    Effect.sync(() => {
      const record = sessionsById.get(sessionId);
      return record === undefined ? Option.none() : Option.some(record.view);
    }),
  );

  const listActiveSessionsForProject: LiveViewingSessionManagerService["listActiveSessionsForProject"] =
    Effect.fn("LiveViewingSessionManager.listActiveSessionsForProject")((projectId: ProjectId) =>
      Effect.sync(() => {
        const active: Array<LiveViewingSessionView> = [];
        for (const record of sessionsById.values()) {
          if (record.view.projectId === projectId && !isTerminalStreamState(record.view.state)) {
            active.push(record.view);
          }
        }
        return active;
      }),
    );

  const listActiveSessionsForViewer: LiveViewingSessionManagerService["listActiveSessionsForViewer"] =
    Effect.fn("LiveViewingSessionManager.listActiveSessionsForViewer")(
      (runId: FactoryRunId, viewerId: SteeringAuthorId) =>
        Effect.sync(() => {
          const active: Array<LiveViewingSessionView> = [];
          for (const record of sessionsById.values()) {
            if (
              record.view.runId === runId &&
              record.view.viewerId === viewerId &&
              !isTerminalStreamState(record.view.state)
            ) {
              active.push(record.view);
            }
          }
          return active;
        }),
    );

  const subscribeSessionQueue: LiveViewingSessionManagerService["subscribeSessionQueue"] =
    Effect.fn("LiveViewingSessionManager.subscribeSessionQueue")(function* (
      sessionId: LiveViewingSessionId,
    ) {
      const record = yield* requireRecord(sessionId);
      const nowMs = yield* Clock.currentTimeMillis;
      const queue = yield* Queue.unbounded<LiveViewingSessionEvent, Cause.Done>();

      if (isTerminalStreamState(record.view.state)) {
        Queue.offerUnsafe(queue, {
          kind: "terminated",
          session: record.view,
          occurredAtMs: record.view.endedAtMs ?? nowMs,
          detail: record.view.endReason,
        });
        Queue.endUnsafe(queue);
        return queue;
      }

      let subscribers = subscribersBySessionId.get(sessionId);
      if (subscribers === undefined) {
        subscribers = new Set();
        subscribersBySessionId.set(sessionId, subscribers);
      }
      subscribers.add(queue);

      Queue.offerUnsafe(queue, {
        kind: "snapshot",
        session: record.view,
        occurredAtMs: nowMs,
        detail: null,
      });

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          const current = subscribersBySessionId.get(sessionId);
          if (current !== undefined) {
            current.delete(queue);
            if (current.size === 0) {
              subscribersBySessionId.delete(sessionId);
            }
          }
          Queue.endUnsafe(queue);
        }),
      );

      return queue;
    });

  const subscribeSessionEvents: LiveViewingSessionManagerService["subscribeSessionEvents"] =
    Effect.fn("LiveViewingSessionManager.subscribeSessionEvents")(function* (
      sessionId: LiveViewingSessionId,
    ) {
      // Validate session existence eagerly before returning the stream.
      yield* requireRecord(sessionId);
      return Stream.unwrap(
        subscribeSessionQueue(sessionId).pipe(
          Effect.map((queue) => Stream.fromQueue(queue)),
          Effect.orElseSucceed(() => Stream.empty),
        ),
      );
    });

  const getLastFramePayload: LiveViewingSessionManagerService["getLastFramePayload"] = Effect.fn(
    "LiveViewingSessionManager.getLastFramePayload",
  )(function* (sessionId: LiveViewingSessionId) {
    const record = yield* requireRecord(sessionId);
    if (record.view.lastFrame === null) {
      return Option.none();
    }
    return Option.some({
      session: record.view,
      frame: record.view.lastFrame,
      payloadBytes:
        record.lastFramePayloadBytes !== null ? new Uint8Array(record.lastFramePayloadBytes) : null,
    });
  });

  const getRejectedViewerInputCount: LiveViewingSessionManagerService["getRejectedViewerInputCount"] =
    Effect.fn("LiveViewingSessionManager.getRejectedViewerInputCount")(() =>
      Effect.sync(() => rejectedViewerInputCount),
    );

  return LiveViewingSessionManager.of({
    startSession,
    pushFrame,
    authorizeCaptureSource,
    reportStreamEvent,
    rejectViewerInput,
    terminateSession,
    getSession,
    listActiveSessionsForProject,
    listActiveSessionsForViewer,
    subscribeSessionEvents,
    subscribeSessionQueue,
    getLastFramePayload,
    getRejectedViewerInputCount,
  });
});

/**
 * Provides both `LiveViewingStreamPort` and `LiveViewingSessionManager` backed by a single live
 * scoped manager instance (automatically unsubscribing revocations and closing streams on shutdown).
 */
export const layerWith = (
  options: LiveViewingSessionManagerOptions = {},
): Layer.Layer<LiveViewingStreamPort | LiveViewingSessionManager, never, LiveViewingPolicyPort> => {
  const managerLayer = Layer.effect(LiveViewingSessionManager, makeManager(options));
  const streamPortLayer = Layer.effect(LiveViewingStreamPort, LiveViewingSessionManager);
  return streamPortLayer.pipe(Layer.provideMerge(managerLayer));
};

export const layer: Layer.Layer<
  LiveViewingStreamPort | LiveViewingSessionManager,
  never,
  LiveViewingPolicyPort
> = layerWith();
