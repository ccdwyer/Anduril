// oxlint-disable-next-line effecttsgo/node-builtin-import -- Cryptographically random 128-bit session IDs and server-side SHA-256 frame digests.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import {
  FactoryLiveViewingError,
  type LiveViewingFrameMeta,
  LiveViewingSessionId,
  type LiveViewingSessionView,
} from "@t3tools/contracts/factoryLiveViewing";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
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

const DEFAULT_MAX_SESSION_LIFETIME_MS = 3_600_000 as const;
const DEFAULT_STALL_TIMEOUT_MS = 30_000 as const;
const DEFAULT_TERMINAL_RETENTION_MS = 60_000 as const;
const DEFAULT_MAX_ACTIVE_SESSIONS_PER_VIEWER = 5 as const;
const DEFAULT_MAX_ACTIVE_SESSIONS_PER_PROJECT = 25 as const;
const MAX_SUBSCRIBERS_PER_SESSION = 16 as const;
const SUBSCRIBER_QUEUE_CAPACITY = 64 as const;

export interface LiveViewingSessionSweepResult {
  readonly evaluatedCount: number;
  readonly stalledCount: number;
  readonly expiredCount: number;
  readonly prunedCount: number;
}

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export interface LiveViewingSessionManagerOptions {
  readonly defaultStaticFrameThreshold?: number;
  /** Maximum lifetime of an active live viewing session before automatic termination (default 1h). */
  readonly maxSessionLifetimeMs?: number;
  /** Duration without frames before an active session transitions to `disconnected_fallback` (default 30s). */
  readonly stallTimeoutMs?: number;
  /** Grace period after termination before the session metadata is pruned from memory (default 60s). */
  readonly terminalRetentionMs?: number;
  /** Maximum concurrent non-terminal sessions allowed per viewer (default 5; R2-S4-10). */
  readonly maxActiveSessionsPerViewer?: number;
  /** Maximum concurrent non-terminal sessions allowed per project (default 25; R2-S4-10). */
  readonly maxActiveSessionsPerProject?: number;
}

type LiveViewingStreamService = LiveViewingStreamPort["Service"];

interface Publisher {
  readonly actorId: SteeringAuthorId;
  readonly publisherId: string;
}

export interface LiveViewingSessionManagerService extends LiveViewingStreamService {
  readonly onMediaInvalidated?: (stop: (id: LiveViewingSessionId) => void) => () => void;
  readonly isPublishable: (
    sessionId: LiveViewingSessionId,
    expectedSource?: LiveViewingSessionView["authorizedCaptureSourceId"],
  ) => Effect.Effect<boolean>;
  /** Reserve a capture before relay delivery, or stop it atomically even before the first frame. */
  readonly authorizePublisher: (
    sessionId: LiveViewingSessionId,
    publisher: Publisher,
    action:
      | { readonly kind: "frame"; readonly frame: LiveViewingFrameMeta }
      | { readonly kind: "stop" },
  ) => Effect.Effect<
    { readonly session: LiveViewingSessionView; readonly sourceGeneration: symbol },
    FactoryLiveViewingError
  >;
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
  /**
   * R2-S4-10: Evaluates lifecycle rules (stall timeout, max lifetime, terminal retention) across
   * every tracked session, publishes stall/expiry transitions to SSE subscribers, and prunes
   * expired terminal sessions.
   */
  readonly evaluateAllSessionsAndPrune: () => Effect.Effect<LiveViewingSessionSweepResult>;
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
  publisher: Publisher | null;
  view: LiveViewingSessionView;
  lastFramePayloadBytes: Uint8Array | null;
  lastAcceptedFrameSeq: number | null;
  sourceGeneration: symbol;
  sourceChangeLocked: boolean;
  lastActivityAtMs: number;
  expiresAtMs: number;
  terminatedAtMs: number | null;
}

const makeManager = Effect.fn("LiveViewingSessionManager.make")(function* (
  options: LiveViewingSessionManagerOptions = {},
) {
  const policy = yield* LiveViewingPolicyPort;
  const managerClock = yield* Clock.Clock;
  // Consulted optionally so Wave 2 wiring can provide LiveViewingRelayPort alongside the manager.
  yield* Effect.serviceOption(LiveViewingRelayPort);

  const defaultStaticFrameThreshold =
    options.defaultStaticFrameThreshold ?? DEFAULT_STATIC_FRAME_THRESHOLD;
  const maxSessionLifetimeMs = options.maxSessionLifetimeMs ?? DEFAULT_MAX_SESSION_LIFETIME_MS;
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const terminalRetentionMs = options.terminalRetentionMs ?? DEFAULT_TERMINAL_RETENTION_MS;
  const maxActiveSessionsPerViewer =
    options.maxActiveSessionsPerViewer ?? DEFAULT_MAX_ACTIVE_SESSIONS_PER_VIEWER;
  const maxActiveSessionsPerProject =
    options.maxActiveSessionsPerProject ?? DEFAULT_MAX_ACTIVE_SESSIONS_PER_PROJECT;

  const sessionsById = new Map<LiveViewingSessionId, SessionRecord>();
  const pendingStarts = new Set<LiveViewingRevocationEvent[]>();
  const subscribersBySessionId = new Map<
    LiveViewingSessionId,
    Set<Queue.Queue<LiveViewingSessionEvent, Cause.Done>>
  >();
  let rejectedViewerInputCount = 0;

  const clearFramePayloadBytes = (record: SessionRecord): void => {
    if (record.lastFramePayloadBytes !== null) {
      record.lastFramePayloadBytes.fill(0);
      record.lastFramePayloadBytes = null;
    }
  };

  const evaluateLifecycleForRecord = (record: SessionRecord, nowMs: number): boolean => {
    if (isTerminalStreamState(record.view.state)) {
      if (
        record.terminatedAtMs !== null &&
        terminalRetentionMs >= 0 &&
        nowMs - record.terminatedAtMs >= terminalRetentionMs
      ) {
        clearFramePayloadBytes(record);
        sessionsById.delete(record.view.sessionId);
        return false;
      }
      return true;
    }

    if (maxSessionLifetimeMs > 0 && nowMs >= record.expiresAtMs) {
      terminateRecordInternal(record, "revoked", "session_ttl_expired", nowMs);
      return true;
    }

    // A host that disappears must not leave its screen visible or open to a new capture.
    if (
      record.publisher &&
      stallTimeoutMs > 0 &&
      nowMs - record.lastActivityAtMs >= stallTimeoutMs
    ) {
      terminateRecordInternal(record, "revoked", "publisher_timeout", nowMs);
      return true;
    }

    if (
      stallTimeoutMs > 0 &&
      record.view.state === "active" &&
      nowMs - record.lastActivityAtMs >= stallTimeoutMs
    ) {
      const stalled = applyStreamEvent(record.view, {
        kind: "disconnect",
        fallbackToLastFrame: true,
        detail: "frame_stall_timeout",
        sourceChangeLocked: record.sourceChangeLocked,
        nowMs,
      });
      if (stalled._tag === "Accepted") {
        record.view = stalled.nextSession;
        record.sourceChangeLocked = stalled.sourceChangeLocked;
        broadcastEvent(record.view.sessionId, {
          kind: "state",
          session: stalled.nextSession,
          occurredAtMs: nowMs,
          detail: "frame_stall_timeout",
        });
      }
    }

    return true;
  };

  const evaluateAllSessionsInternal = (nowMs: number): LiveViewingSessionSweepResult => {
    let evaluatedCount = 0;
    let stalledCount = 0;
    let expiredCount = 0;
    let prunedCount = 0;
    for (const record of Array.from(sessionsById.values())) {
      evaluatedCount += 1;
      const previousState = record.view.state;
      const kept = evaluateLifecycleForRecord(record, nowMs);
      if (!kept) {
        prunedCount += 1;
      } else if (
        !isTerminalStreamState(previousState) &&
        isTerminalStreamState(record.view.state)
      ) {
        expiredCount += 1;
      } else if (previousState === "active" && record.view.state === "disconnected_fallback") {
        stalledCount += 1;
      }
    }
    return {
      evaluatedCount,
      stalledCount,
      expiredCount,
      prunedCount,
    };
  };

  const evaluateAllSessionsAndPrune: LiveViewingSessionManagerService["evaluateAllSessionsAndPrune"] =
    Effect.fn("LiveViewingSessionManager.evaluateAllSessionsAndPrune")(function* () {
      const nowMs = yield* managerClock.currentTimeMillis;
      return evaluateAllSessionsInternal(nowMs);
    });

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

  const invalidators = new Set<(id: LiveViewingSessionId) => void>();
  const broadcastEvent = (sessionId: LiveViewingSessionId, event: LiveViewingSessionEvent) => {
    if (
      event.kind === "state" &&
      (event.session.state !== "active" ||
        event.session.lastFrame?.captureSourceId !== event.session.authorizedCaptureSourceId)
    )
      for (const stop of invalidators) stop(sessionId);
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
    for (const stop of invalidators) stop(sessionId);
    const subscribers = subscribersBySessionId.get(sessionId);
    if (subscribers === undefined || subscribers.size === 0) return;
    const terminalEvent: LiveViewingSessionEvent = {
      kind: "terminated",
      session: terminated,
      occurredAtMs,
      detail,
    };
    for (const queue of Array.from(subscribers)) {
      // A slow viewer must see termination before any queued frame metadata.
      while (Queue.sizeUnsafe(queue) > 0) Queue.takeUnsafe(queue);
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
    clockNowMs: number = nowMs,
  ): LiveViewingSessionView => {
    const updated = applySessionTermination(record.view, {
      reason,
      ...(detail !== undefined ? { detail } : {}),
      nowMs,
    });
    record.view = updated;
    record.publisher = null;
    record.terminatedAtMs = record.terminatedAtMs ?? clockNowMs;
    clearFramePayloadBytes(record);
    broadcastTerminationAndClose(updated.sessionId, updated, nowMs, updated.endReason);
    return updated;
  };

  const handleRevocationEvent = Effect.fn("LiveViewingSessionManager.handleRevocationEvent")(
    (event: LiveViewingRevocationEvent) =>
      Effect.gen(function* () {
        const clockNowMs = yield* managerClock.currentTimeMillis;
        let terminatedCount = 0;
        for (const pending of pendingStarts) pending.push(event);
        for (const record of sessionsById.values()) {
          const view = record.view;
          if (isTerminalStreamState(view.state)) continue;
          if (view.projectId !== event.projectId) continue;
          if (event.kind === "viewer_revoked") {
            if (view.viewerId !== event.viewerId) continue;
            if (event.runId !== null && view.runId !== event.runId) continue;
            terminateRecordInternal(
              record,
              "revoked",
              event.reason,
              event.occurredAtMs,
              clockNowMs,
            );
            terminatedCount += 1;
          } else {
            terminateRecordInternal(
              record,
              "disabled_by_project",
              event.reason,
              event.occurredAtMs,
              clockNowMs,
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

  const openSession = Effect.fn("LiveViewingSessionManager.startSession")(function* (
    input: StartLiveViewingSessionInput,
    pending: LiveViewingRevocationEvent[],
  ) {
    const grant = yield* policy.validateAndConsumeGrant({
      grantId: input.grantId,
      accessToken: input.accessToken,
      ...(input.expectedViewerId !== undefined ? { expectedViewerId: input.expectedViewerId } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    });

    const clockNowMs = yield* managerClock.currentTimeMillis;
    const nowMs = input.nowMs ?? clockNowMs;
    evaluateAllSessionsInternal(clockNowMs);
    for (const event of pending) {
      if (event.projectId !== grant.projectId) continue;
      if (
        event.kind === "viewer_revoked" &&
        (event.viewerId !== grant.viewerId || (event.runId !== null && event.runId !== grant.runId))
      )
        continue;
      return yield* new FactoryLiveViewingError({
        reason: event.kind === "viewer_revoked" ? "grant_revoked" : "disabled_by_project",
        projectId: grant.projectId,
        message: "Live viewing access was revoked while starting the session.",
      });
    }

    // R2-S4-10: Enforce per-viewer and per-project concurrent active session caps.
    let viewerActiveCount = 0;
    let projectActiveCount = 0;
    for (const existing of sessionsById.values()) {
      if (isTerminalStreamState(existing.view.state)) continue;
      if (existing.view.viewerId === grant.viewerId) {
        viewerActiveCount += 1;
      }
      if (existing.view.projectId === grant.projectId) {
        projectActiveCount += 1;
      }
    }
    if (maxActiveSessionsPerViewer > 0 && viewerActiveCount >= maxActiveSessionsPerViewer) {
      return yield* new FactoryLiveViewingError({
        reason: "invalid_input",
        projectId: grant.projectId,
        message: `Viewer ${grant.viewerId} reached the maximum concurrent active live viewing sessions (${maxActiveSessionsPerViewer}).`,
      });
    }
    if (maxActiveSessionsPerProject > 0 && projectActiveCount >= maxActiveSessionsPerProject) {
      return yield* new FactoryLiveViewingError({
        reason: "invalid_input",
        projectId: grant.projectId,
        message: `Project ${grant.projectId} reached the maximum concurrent active live viewing sessions (${maxActiveSessionsPerProject}).`,
      });
    }

    const sessionId = LiveViewingSessionId.make(
      `lv-session-${NodeCrypto.randomBytes(16).toString("hex")}`,
    );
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
      publisher: null,
      lastFramePayloadBytes: null,
      lastAcceptedFrameSeq: null,
      sourceGeneration: Symbol(),
      sourceChangeLocked: false,
      lastActivityAtMs: clockNowMs,
      expiresAtMs: clockNowMs + maxSessionLifetimeMs,
      terminatedAtMs: null,
    });
    return view;
  });

  // A revocation can arrive after the policy consumes a grant but before the session is registered.
  const startSession: LiveViewingSessionManagerService["startSession"] = (input) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const events: LiveViewingRevocationEvent[] = [];
        pendingStarts.add(events);
        return events;
      }),
      (events) => openSession(input, events),
      (events) => Effect.sync(() => pendingStarts.delete(events)),
    );

  const persistFrameRejection = (
    record: SessionRecord,
    result: Extract<ReturnType<typeof applyFramePush>, { _tag: "Rejected" }>,
    nowMs: number,
  ) => {
    // Persist source_change_stopped state transition without replacing lastFrame or payloadBytes.
    record.view = result.nextSession;
    record.sourceChangeLocked = result.sourceChangeLocked;
    if (result.stateChanged) {
      broadcastEvent(record.view.sessionId, {
        kind: "state",
        session: result.nextSession,
        occurredAtMs: nowMs,
        detail: result.error.message,
      });
    }
  };

  const isPublishable: LiveViewingSessionManagerService["isPublishable"] = (
    sessionId,
    expectedSource,
  ) =>
    Effect.sync(() => {
      const record = sessionsById.get(sessionId);
      return (
        !!record &&
        evaluateLifecycleForRecord(record, managerClock.currentTimeMillisUnsafe()) &&
        (expectedSource === undefined ||
          record.view.authorizedCaptureSourceId === expectedSource) &&
        !record.publisher &&
        !record.sourceChangeLocked &&
        !isTerminalStreamState(record.view.state)
      );
    });

  const authorizePublisher: LiveViewingSessionManagerService["authorizePublisher"] = Effect.fn(
    "LiveViewingSessionManager.authorizePublisher",
  )(function* (sessionId, publisher, action) {
    const record = yield* requireRecord(sessionId);
    const nowMs = yield* managerClock.currentTimeMillis;
    // No yields between checking the current owner and reserving the session.
    evaluateLifecycleForRecord(record, nowMs);
    if (isTerminalStreamState(record.view.state)) {
      return yield* new FactoryLiveViewingError({
        reason: "session_ended",
        sessionId,
        message: "This live viewing session has ended.",
      });
    }
    if (
      record.publisher &&
      (record.publisher.actorId !== publisher.actorId ||
        record.publisher.publisherId !== publisher.publisherId)
    ) {
      return yield* new FactoryLiveViewingError({
        reason: "source_change_requires_authorization",
        sessionId,
        message: "Another capture owns this live viewing session.",
      });
    }
    if (action.kind === "stop") {
      const session = terminateRecordInternal(record, "revoked", "publisher_stopped", nowMs);
      return { session, sourceGeneration: record.sourceGeneration };
    }
    if (
      record.sourceChangeLocked ||
      action.frame.captureSourceId !== record.view.authorizedCaptureSourceId
    ) {
      const result = applyFramePush(record.view, {
        frame: action.frame,
        nowMs,
        sourceChangeLocked: record.sourceChangeLocked,
      });
      if (result._tag === "Rejected") {
        persistFrameRejection(record, result, nowMs);
        return yield* result.error;
      }
    }
    if (!record.publisher) {
      record.publisher = publisher;
      record.lastActivityAtMs = nowMs;
    }
    return { session: record.view, sourceGeneration: record.sourceGeneration };
  });

  const pushFrame: LiveViewingSessionManagerService["pushFrame"] = Effect.fn(
    "LiveViewingSessionManager.pushFrame",
  )(function* (input: PushLiveViewingFrameInput) {
    const record = yield* requireRecord(input.sessionId);
    const clockNowMs = yield* managerClock.currentTimeMillis;
    const nowMs = input.nowMs ?? clockNowMs;
    evaluateLifecycleForRecord(record, clockNowMs);

    if (
      input.sourceGeneration !== undefined &&
      input.sourceGeneration !== record.sourceGeneration &&
      !isTerminalStreamState(record.view.state)
    ) {
      return yield* new FactoryLiveViewingError({
        reason: "source_change_requires_authorization",
        sessionId: input.sessionId,
        message: "The active capture source changed during delivery.",
      });
    }

    // Recompute contentSha256 server-side whenever payloadBytes are supplied so frozen-frame
    // detection never trusts producer-declared hashes (S4-14).
    const effectiveFrame: LiveViewingFrameMeta =
      input.payloadBytes !== undefined
        ? {
            ...input.frame,
            contentSha256: sha256Hex(input.payloadBytes),
            byteLength: input.payloadBytes.byteLength,
          }
        : input.frame;

    const result = applyFramePush(record.view, {
      frame: effectiveFrame,
      nowMs,
      staticFrameThreshold: input.staticFrameThreshold ?? defaultStaticFrameThreshold,
      sourceChangeLocked: record.sourceChangeLocked,
    });

    if (result._tag === "Rejected") {
      persistFrameRejection(record, result, nowMs);
      return yield* result.error;
    }

    // Repeated images advance delivery order while lastFrame retains the last changed image.
    if (
      record.lastAcceptedFrameSeq !== null &&
      effectiveFrame.frameSeq <= record.lastAcceptedFrameSeq
    ) {
      return yield* new FactoryLiveViewingError({
        reason: "invalid_input",
        sessionId: input.sessionId,
        message: "Frame sequence must increase for the current capture source.",
      });
    }
    record.lastAcceptedFrameSeq = effectiveFrame.frameSeq;
    record.view = result.nextSession;
    record.sourceChangeLocked = result.sourceChangeLocked;
    record.lastActivityAtMs = clockNowMs;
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
      const clockNowMs = yield* managerClock.currentTimeMillis;
      const nowMs = input.nowMs ?? clockNowMs;
      evaluateLifecycleForRecord(record, clockNowMs);
      const result = applyCaptureSourceAuthorization(record.view, {
        captureSourceId: input.captureSourceId,
        sourceChangeLocked: record.sourceChangeLocked,
        nowMs,
      });
      if (result._tag === "Rejected") {
        return yield* result.error;
      }
      if (record.view.authorizedCaptureSourceId !== input.captureSourceId) {
        clearFramePayloadBytes(record);
        record.lastAcceptedFrameSeq = null;
        record.sourceGeneration = Symbol();
      }
      record.view = result.nextSession;
      record.sourceChangeLocked = result.sourceChangeLocked;
      // Only a delivered frame proves the reserved publisher is still sending.
      if (!record.publisher) record.lastActivityAtMs = clockNowMs;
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
    const clockNowMs = yield* managerClock.currentTimeMillis;
    const nowMs = input.nowMs ?? clockNowMs;
    evaluateLifecycleForRecord(record, clockNowMs);
    const result = applyStreamEvent(record.view, {
      kind: input.kind,
      ...(input.captureSourceId !== undefined ? { captureSourceId: input.captureSourceId } : {}),
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(input.fallbackToLastFrame !== undefined
        ? { fallbackToLastFrame: input.fallbackToLastFrame }
        : {}),
      staticFrameThreshold: defaultStaticFrameThreshold,
      sourceChangeLocked: record.sourceChangeLocked,
      nowMs,
    });
    if (result._tag === "Rejected") {
      // If capture_source_changed lacked an ID, persist the hard-stop lock before rejecting.
      if (input.kind === "capture_source_changed") {
        record.view = result.nextSession;
        record.sourceChangeLocked = result.sourceChangeLocked;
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
    record.sourceChangeLocked = result.sourceChangeLocked;
    if (!record.publisher && result.nextSession.state === "active") {
      record.lastActivityAtMs = clockNowMs;
    }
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
    const clockNowMs = yield* managerClock.currentTimeMillis;
    const nowMs = input.nowMs ?? clockNowMs;
    return terminateRecordInternal(record, input.reason, input.detail, nowMs, clockNowMs);
  });

  const getSession: LiveViewingSessionManagerService["getSession"] = Effect.fn(
    "LiveViewingSessionManager.getSession",
  )(function* (sessionId: LiveViewingSessionId) {
    const nowMs = yield* managerClock.currentTimeMillis;
    const record = sessionsById.get(sessionId);
    if (record === undefined) return Option.none();
    if (!evaluateLifecycleForRecord(record, nowMs)) {
      return Option.none();
    }
    return Option.some(record.view);
  });

  const listActiveSessionsForProject: LiveViewingSessionManagerService["listActiveSessionsForProject"] =
    Effect.fn("LiveViewingSessionManager.listActiveSessionsForProject")(function* (
      projectId: ProjectId,
    ) {
      const nowMs = yield* managerClock.currentTimeMillis;
      const active: Array<LiveViewingSessionView> = [];
      for (const record of Array.from(sessionsById.values())) {
        if (!evaluateLifecycleForRecord(record, nowMs)) continue;
        if (record.view.projectId === projectId && !isTerminalStreamState(record.view.state)) {
          active.push(record.view);
        }
      }
      return active;
    });

  const listActiveSessionsForViewer: LiveViewingSessionManagerService["listActiveSessionsForViewer"] =
    Effect.fn("LiveViewingSessionManager.listActiveSessionsForViewer")(function* (
      runId: FactoryRunId,
      viewerId: SteeringAuthorId,
    ) {
      const nowMs = yield* managerClock.currentTimeMillis;
      const active: Array<LiveViewingSessionView> = [];
      for (const record of Array.from(sessionsById.values())) {
        if (!evaluateLifecycleForRecord(record, nowMs)) continue;
        if (
          record.view.runId === runId &&
          record.view.viewerId === viewerId &&
          !isTerminalStreamState(record.view.state)
        ) {
          active.push(record.view);
        }
      }
      return active;
    });

  const subscribeSessionQueue: LiveViewingSessionManagerService["subscribeSessionQueue"] =
    Effect.fn("LiveViewingSessionManager.subscribeSessionQueue")(function* (
      sessionId: LiveViewingSessionId,
    ) {
      const record = yield* requireRecord(sessionId);
      const nowMs = yield* managerClock.currentTimeMillis;
      evaluateLifecycleForRecord(record, nowMs);
      const queue = yield* Queue.sliding<LiveViewingSessionEvent, Cause.Done>(
        SUBSCRIBER_QUEUE_CAPACITY,
      );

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
      if (subscribers.size >= MAX_SUBSCRIBERS_PER_SESSION) {
        Queue.endUnsafe(queue);
        return yield* new FactoryLiveViewingError({
          reason: "invalid_input",
          projectId: record.view.projectId,
          sessionId,
          message: `Live viewing session ${sessionId} reached maximum concurrent SSE subscribers (${MAX_SUBSCRIBERS_PER_SESSION}).`,
        });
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
    const nowMs = yield* managerClock.currentTimeMillis;
    if (!evaluateLifecycleForRecord(record, nowMs)) {
      return yield* new FactoryLiveViewingError({
        reason: "session_not_found",
        sessionId,
        message: `Live viewing session ${sessionId} not found.`,
      });
    }
    if (isTerminalStreamState(record.view.state) || record.view.lastFrame === null) {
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
    onMediaInvalidated: (stop) => {
      invalidators.add(stop);
      return () => {
        invalidators.delete(stop);
      };
    },
    startSession,
    isPublishable,
    authorizePublisher,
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
    evaluateAllSessionsAndPrune,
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
