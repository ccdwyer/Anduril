// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 tokens and frame digests in in-memory fakes.
import * as NodeCrypto from "node:crypto";

import { type ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  CaptureSourceId,
  FactoryLiveViewingError,
  LIVE_VIEWING_TRIAL_TARGET_P95_MS,
  type LiveViewingFrameMeta,
  type LiveViewingGrant,
  type LiveViewingLatencySample,
  type LiveViewingNetworkPath,
  type LiveViewingPathMeasurement,
  type LiveViewingProjectSetting,
  LiveViewingSessionId,
  type LiveViewingSessionView,
  MediaGrantId,
} from "@t3tools/contracts/factoryLiveViewing";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  type CheckRunViewerAccessInput,
  DEFAULT_MEDIA_GRANT_TTL_MS,
  type GrantRunViewerAccessInput,
  type IssueMediaGrantInput,
  LiveViewingPolicyPort,
  type LiveViewingRevocationEvent,
  type LiveViewingRevocationHandler,
  MAX_MEDIA_GRANT_TTL_MS,
  type RevokeViewerInput,
  type SetLiveViewingProjectEnabledInput,
  type ValidateAndConsumeGrantInput,
} from "../ports/LiveViewingPolicyPort.ts";
import {
  type DeliverLiveViewingFrameInput,
  type DeliverLiveViewingFrameResult,
  LiveViewingRelayPort,
  type MeasureLiveViewingPathLatencyInput,
} from "../ports/LiveViewingRelayPort.ts";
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

const sha256Hex = (input: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const PROJECT_TOGGLE_ROLES: ReadonlySet<FactoryProjectRole> = new Set([
  "owner",
  "operator",
  "workflow_admin",
]);

const canToggleProjectLiveViewing = (roles?: ReadonlyArray<FactoryProjectRole>): boolean =>
  roles === undefined || roles.some((role) => PROJECT_TOGGLE_ROLES.has(role));

const isTerminalState = (state: LiveViewingSessionView["state"]): boolean =>
  state === "revoked" || state === "disabled_by_project";

const computeNearestRankP95 = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(0.95 * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)] ?? 0;
};

export interface FakeRejectedViewerInputEntry {
  readonly sessionId: LiveViewingSessionId;
  readonly viewerId: SteeringAuthorId;
  readonly attemptedInputKind: string;
  readonly rejectedAtMs: number;
}

export interface FakeDeliveredFrameEntry {
  readonly sessionId: LiveViewingSessionId;
  readonly networkPath: LiveViewingNetworkPath;
  readonly frame: LiveViewingFrameMeta;
  readonly deliveredAtMs: number;
  readonly relayHopCount: number;
  readonly relayId: string | null;
}

export interface FakeLiveViewingPortsOptions {
  readonly defaultGrantTtlMs?: number;
  readonly defaultStaticFrameThreshold?: number;
  readonly relayId?: string;
  readonly localLatenciesMs?: ReadonlyArray<number>;
  readonly relayedLatenciesMs?: ReadonlyArray<number>;
}

export interface FakeLiveViewingPortsBundle {
  readonly policy: LiveViewingPolicyPort["Service"];
  readonly stream: LiveViewingStreamPort["Service"];
  readonly relay: LiveViewingRelayPort["Service"];
  readonly setRelayAvailable: (available: boolean) => void;
  readonly setSimulatedLatencyMs: (
    networkPath: LiveViewingNetworkPath,
    latencyMs: number | ReadonlyArray<number>,
  ) => void;
  readonly setExcludedSamples: (
    networkPath: LiveViewingNetworkPath,
    exclusions: ReadonlyMap<number, string>,
  ) => void;
  readonly getRevocationLog: () => ReadonlyArray<LiveViewingRevocationEvent>;
  readonly getRejectedInputLog: () => ReadonlyArray<FakeRejectedViewerInputEntry>;
  readonly getDeliveredFrames: () => ReadonlyArray<FakeDeliveredFrameEntry>;
  readonly layer: Layer.Layer<LiveViewingPolicyPort | LiveViewingStreamPort | LiveViewingRelayPort>;
}

/**
 * Deterministic in-memory reference implementations for all 3 Optional Release · Live Viewing
 * ports (`LiveViewingPolicyPort`, `LiveViewingStreamPort`, `LiveViewingRelayPort`).
 * Automatically subscribes `stream` to `policy` revocations so viewer revocation or per-project
 * disablement terminates active sessions immediately.
 */
export const makeFakeLiveViewingPorts = (
  options: FakeLiveViewingPortsOptions = {},
): FakeLiveViewingPortsBundle => {
  const defaultGrantTtlMs = options.defaultGrantTtlMs ?? DEFAULT_MEDIA_GRANT_TTL_MS;
  const defaultStaticFrameThreshold =
    options.defaultStaticFrameThreshold ?? DEFAULT_STATIC_FRAME_THRESHOLD;
  const relayId = options.relayId ?? "relay-sim-1";

  const projectSettings = new Map<ProjectId, LiveViewingProjectSetting>();
  const runViewerAuthorizations = new Set<string>();
  const grantsById = new Map<MediaGrantId, LiveViewingGrant>();
  const sessionsById = new Map<LiveViewingSessionId, LiveViewingSessionView>();
  const revocationHandlers = new Set<LiveViewingRevocationHandler>();
  const revocationLog: Array<LiveViewingRevocationEvent> = [];
  const rejectedInputLog: Array<FakeRejectedViewerInputEntry> = [];
  const deliveredFrames: Array<FakeDeliveredFrameEntry> = [];

  let grantSeq = 0;
  let sessionSeq = 0;
  let relayAvailable = true;

  const latencyProfiles: Record<LiveViewingNetworkPath, ReadonlyArray<number>> = {
    local: options.localLatenciesMs ?? [85, 110, 125, 140, 160],
    relayed: options.relayedLatenciesMs ?? [320, 410, 480, 560, 640],
  };
  const deliveryCounters: Record<LiveViewingNetworkPath, number> = {
    local: 0,
    relayed: 0,
  };
  const excludedSamplesByPath: Record<LiveViewingNetworkPath, ReadonlyMap<number, string>> = {
    local: new Map(),
    relayed: new Map(),
  };

  const runAuthKey = (projectId: ProjectId, runId: FactoryRunId, viewerId: SteeringAuthorId) =>
    `${projectId}::${runId}::${viewerId}`;

  const getSettingOrDefault = (projectId: ProjectId): LiveViewingProjectSetting =>
    projectSettings.get(projectId) ?? {
      projectId,
      enabled: false,
      updatedBy: null,
      updatedAtMs: 0,
    };

  const nextLatencyForPath = (networkPath: LiveViewingNetworkPath): number => {
    const profile = latencyProfiles[networkPath];
    const index = deliveryCounters[networkPath] % Math.max(1, profile.length);
    deliveryCounters[networkPath] += 1;
    return profile[index] ?? 0;
  };

  const dispatchRevocationEvent = Effect.fn("FakeLiveViewingPolicy.dispatchRevocationEvent")(
    function* (event: LiveViewingRevocationEvent) {
      revocationLog.push(event);
      let terminatedTotal = 0;
      for (const handler of Array.from(revocationHandlers)) {
        terminatedTotal += yield* handler(event);
      }
      return terminatedTotal;
    },
  );

  const policy = LiveViewingPolicyPort.of({
    getProjectSetting: Effect.fn("FakeLiveViewingPolicy.getProjectSetting")((projectId) =>
      Effect.sync(() => getSettingOrDefault(projectId)),
    ),

    setProjectEnabled: Effect.fn("FakeLiveViewingPolicy.setProjectEnabled")(function* (
      input: SetLiveViewingProjectEnabledInput,
    ) {
      if (!canToggleProjectLiveViewing(input.actorRoles)) {
        return yield* new FactoryLiveViewingError({
          reason: "unauthorized",
          projectId: input.projectId,
          message: `Actor ${input.actorId} is not permitted to toggle live viewing for project ${input.projectId}.`,
        });
      }
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const setting: LiveViewingProjectSetting = {
        projectId: input.projectId,
        enabled: input.enabled,
        updatedBy: input.actorId,
        updatedAtMs: nowMs,
      };
      projectSettings.set(input.projectId, setting);

      let terminatedSessionCount = 0;
      if (!input.enabled) {
        for (const [grantId, grant] of grantsById.entries()) {
          if (grant.projectId === input.projectId && grant.revokedAtMs === null) {
            grantsById.set(grantId, { ...grant, revokedAtMs: nowMs });
          }
        }
        terminatedSessionCount = yield* dispatchRevocationEvent({
          kind: "project_disabled",
          projectId: input.projectId,
          viewerId: null,
          runId: null,
          reason: "disabled_by_project",
          occurredAtMs: nowMs,
        });
      }

      return { setting, terminatedSessionCount };
    }),

    grantRunViewerAccess: Effect.fn("FakeLiveViewingPolicy.grantRunViewerAccess")(
      (input: GrantRunViewerAccessInput) =>
        Effect.sync(() => {
          runViewerAuthorizations.add(runAuthKey(input.projectId, input.runId, input.viewerId));
        }),
    ),

    isViewerAuthorizedForRun: Effect.fn("FakeLiveViewingPolicy.isViewerAuthorizedForRun")(
      (input: CheckRunViewerAccessInput) =>
        Effect.sync(() =>
          runViewerAuthorizations.has(runAuthKey(input.projectId, input.runId, input.viewerId)),
        ),
    ),

    issueMediaGrant: Effect.fn("FakeLiveViewingPolicy.issueMediaGrant")(function* (
      input: IssueMediaGrantInput,
    ) {
      const setting = getSettingOrDefault(input.projectId);
      if (!setting.enabled) {
        return yield* new FactoryLiveViewingError({
          reason: "disabled_by_project",
          projectId: input.projectId,
          message: `Live viewing is disabled for project ${input.projectId} (off by default).`,
        });
      }

      const authorized = runViewerAuthorizations.has(
        runAuthKey(input.projectId, input.runId, input.viewerId),
      );
      if (!authorized) {
        return yield* new FactoryLiveViewingError({
          reason: "viewer_not_authorized_for_run",
          projectId: input.projectId,
          message: `Viewer ${input.viewerId} is not authorized to view run ${input.runId}.`,
        });
      }

      const ttlMs = input.ttlMs ?? defaultGrantTtlMs;
      if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_MEDIA_GRANT_TTL_MS) {
        return yield* new FactoryLiveViewingError({
          reason: "invalid_input",
          projectId: input.projectId,
          message: `Grant TTL must be between 1ms and ${MAX_MEDIA_GRANT_TTL_MS}ms (received ${ttlMs}).`,
        });
      }

      const issuedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      grantSeq += 1;
      const grantId = MediaGrantId.make(`lv-grant-${grantSeq}`);
      const accessToken = TrimmedNonEmptyString.make(
        `lv_tok_${sha256Hex(`${grantId}:${input.projectId}:${input.runId}:${input.viewerId}:${input.networkPath}:${issuedAtMs}`).slice(0, 32)}`,
      );

      const grant: LiveViewingGrant = {
        grantId,
        projectId: input.projectId,
        runId: input.runId,
        viewerId: input.viewerId,
        networkPath: input.networkPath,
        accessToken,
        viewerOnly: true,
        issuedAtMs,
        expiresAtMs: issuedAtMs + ttlMs,
        revokedAtMs: null,
        usedAtMs: null,
      };
      grantsById.set(grantId, grant);
      return grant;
    }),

    validateAndConsumeGrant: Effect.fn("FakeLiveViewingPolicy.validateAndConsumeGrant")(function* (
      input: ValidateAndConsumeGrantInput,
    ) {
      const grant = grantsById.get(input.grantId);
      if (grant === undefined || grant.accessToken !== input.accessToken) {
        return yield* new FactoryLiveViewingError({
          reason: "grant_invalid",
          message: `Media grant ${input.grantId} is invalid.`,
        });
      }

      if (input.expectedViewerId !== undefined && grant.viewerId !== input.expectedViewerId) {
        return yield* new FactoryLiveViewingError({
          reason: "unauthorized",
          projectId: grant.projectId,
          message: `Media grant ${grant.grantId} is bound to viewer ${grant.viewerId} and cannot be used by ${input.expectedViewerId}.`,
        });
      }

      const setting = getSettingOrDefault(grant.projectId);
      if (!setting.enabled) {
        return yield* new FactoryLiveViewingError({
          reason: "disabled_by_project",
          projectId: grant.projectId,
          message: `Live viewing is disabled for project ${grant.projectId}.`,
        });
      }

      const stillAuthorized = runViewerAuthorizations.has(
        runAuthKey(grant.projectId, grant.runId, grant.viewerId),
      );
      if (grant.revokedAtMs !== null || !stillAuthorized) {
        return yield* new FactoryLiveViewingError({
          reason: "grant_revoked",
          projectId: grant.projectId,
          message: `Media grant ${grant.grantId} has been revoked.`,
        });
      }

      if (grant.usedAtMs !== null) {
        return yield* new FactoryLiveViewingError({
          reason: "grant_already_used",
          projectId: grant.projectId,
          message: `Media grant ${grant.grantId} was already consumed.`,
        });
      }

      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      if (nowMs >= grant.expiresAtMs) {
        return yield* new FactoryLiveViewingError({
          reason: "grant_expired",
          projectId: grant.projectId,
          message: `Media grant ${grant.grantId} expired at ${grant.expiresAtMs}.`,
        });
      }

      const consumed: LiveViewingGrant = { ...grant, usedAtMs: nowMs };
      grantsById.set(grant.grantId, consumed);
      return consumed;
    }),

    revokeViewer: Effect.fn("FakeLiveViewingPolicy.revokeViewer")(function* (
      input: RevokeViewerInput,
    ) {
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const prefix =
        input.runId !== undefined
          ? runAuthKey(input.projectId, input.runId, input.viewerId)
          : `${input.projectId}::`;
      for (const key of Array.from(runViewerAuthorizations)) {
        if (input.runId !== undefined) {
          if (key === prefix) runViewerAuthorizations.delete(key);
        } else if (key.startsWith(prefix) && key.endsWith(`::${input.viewerId}`)) {
          runViewerAuthorizations.delete(key);
        }
      }

      let revokedGrantCount = 0;
      for (const [grantId, grant] of grantsById.entries()) {
        if (grant.projectId !== input.projectId || grant.viewerId !== input.viewerId) continue;
        if (input.runId !== undefined && grant.runId !== input.runId) continue;
        if (grant.revokedAtMs === null) {
          grantsById.set(grantId, { ...grant, revokedAtMs: nowMs });
          revokedGrantCount += 1;
        }
      }

      const terminatedSessionCount = yield* dispatchRevocationEvent({
        kind: "viewer_revoked",
        projectId: input.projectId,
        viewerId: input.viewerId,
        runId: input.runId ?? null,
        reason: input.reason ?? "viewer_revoked",
        occurredAtMs: nowMs,
      });

      return {
        projectId: input.projectId,
        viewerId: input.viewerId,
        revokedGrantCount,
        terminatedSessionCount,
        revokedAtMs: nowMs,
      };
    }),

    subscribeRevocations: Effect.fn("FakeLiveViewingPolicy.subscribeRevocations")((handler) =>
      Effect.sync(() => {
        revocationHandlers.add(handler);
        return () => {
          revocationHandlers.delete(handler);
        };
      }),
    ),
  });

  const requireSession = Effect.fn("FakeLiveViewingStream.requireSession")(function* (
    sessionId: LiveViewingSessionId,
  ) {
    const existing = sessionsById.get(sessionId);
    if (existing === undefined) {
      return yield* new FactoryLiveViewingError({
        reason: "session_not_found",
        sessionId,
        message: `Live viewing session ${sessionId} not found.`,
      });
    }
    return existing;
  });

  const terminateSessionInternal = (
    session: LiveViewingSessionView,
    reason: "revoked" | "disabled_by_project",
    detail: string | undefined,
    nowMs: number,
  ): LiveViewingSessionView => {
    const stateLabel =
      reason === "revoked"
        ? "Viewer access revoked: stream terminated"
        : "Live viewing disabled for project: stream terminated";
    const endReason = TrimmedNonEmptyString.make(
      detail !== undefined && detail.trim().length > 0 ? detail.trim() : reason,
    );
    const updated: LiveViewingSessionView = {
      ...session,
      state: reason,
      stateLabel: TrimmedNonEmptyString.make(stateLabel),
      updatedAtMs: nowMs,
      endedAtMs: nowMs,
      endReason,
    };
    sessionsById.set(session.sessionId, updated);
    return updated;
  };

  // Wire immediate session termination whenever a viewer is revoked or a project disables live viewing.
  revocationHandlers.add(
    Effect.fn("FakeLiveViewingStream.onRevocationEvent")((event) =>
      Effect.sync(() => {
        let terminated = 0;
        for (const session of sessionsById.values()) {
          if (isTerminalState(session.state)) continue;
          if (session.projectId !== event.projectId) continue;
          if (event.kind === "viewer_revoked") {
            if (session.viewerId !== event.viewerId) continue;
            if (event.runId !== null && session.runId !== event.runId) continue;
            terminateSessionInternal(session, "revoked", event.reason, event.occurredAtMs);
            terminated += 1;
          } else {
            terminateSessionInternal(
              session,
              "disabled_by_project",
              event.reason,
              event.occurredAtMs,
            );
            terminated += 1;
          }
        }
        return terminated;
      }),
    ),
  );

  const stream = LiveViewingStreamPort.of({
    startSession: Effect.fn("FakeLiveViewingStream.startSession")(function* (
      input: StartLiveViewingSessionInput,
    ) {
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const grant = yield* policy.validateAndConsumeGrant({
        grantId: input.grantId,
        accessToken: input.accessToken,
        nowMs,
      });

      sessionSeq += 1;
      const sessionId = LiveViewingSessionId.make(`lv-session-${sessionSeq}`);
      const session: LiveViewingSessionView = {
        sessionId,
        projectId: grant.projectId,
        runId: grant.runId,
        viewerId: grant.viewerId,
        grantId: grant.grantId,
        networkPath: grant.networkPath,
        viewerOnly: true,
        state: "active",
        stateLabel: TrimmedNonEmptyString.make("Live (viewer-only)"),
        authorizedCaptureSourceId: input.captureSourceId,
        pendingCaptureSourceId: null,
        isFrozen: false,
        repeatedFrameCount: 0,
        lastFrame: null,
        lastChangedFrameAtMs: null,
        activityPanelPreserved: true,
        startedAtMs: nowMs,
        updatedAtMs: nowMs,
        endedAtMs: null,
        endReason: null,
      };
      sessionsById.set(sessionId, session);
      return session;
    }),

    pushFrame: Effect.fn("FakeLiveViewingStream.pushFrame")(function* (
      input: PushLiveViewingFrameInput,
    ) {
      const existing = yield* requireSession(input.sessionId);
      if (isTerminalState(existing.state)) {
        return yield* new FactoryLiveViewingError({
          reason: "session_ended",
          projectId: existing.projectId,
          sessionId: existing.sessionId,
          message: `Live viewing session ${existing.sessionId} has already ended (${existing.state}).`,
        });
      }

      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);

      // LV-3 capture source change guard: immediately stop stream and reject frame until explicitly authorized.
      if (input.frame.captureSourceId !== existing.authorizedCaptureSourceId) {
        const stopped: LiveViewingSessionView = {
          ...existing,
          state: "source_change_stopped",
          stateLabel: TrimmedNonEmptyString.make(
            "Capture source changed: stream stopped pending explicit authorization",
          ),
          pendingCaptureSourceId: input.frame.captureSourceId,
          updatedAtMs: nowMs,
        };
        sessionsById.set(existing.sessionId, stopped);
        return yield* new FactoryLiveViewingError({
          reason: "source_change_requires_authorization",
          projectId: existing.projectId,
          sessionId: existing.sessionId,
          message: `Capture source changed from ${existing.authorizedCaptureSourceId} to ${input.frame.captureSourceId}; explicit authorization is required before resuming.`,
        });
      }

      const threshold = input.staticFrameThreshold ?? defaultStaticFrameThreshold;
      const isRepeated =
        existing.lastFrame !== null &&
        existing.lastFrame.contentSha256 === input.frame.contentSha256;

      if (isRepeated) {
        const repeatedFrameCount = existing.repeatedFrameCount + 1;
        const isFrozen = repeatedFrameCount >= threshold;
        const next: LiveViewingSessionView = {
          ...existing,
          state: isFrozen ? "frozen_not_updating" : "active",
          stateLabel: TrimmedNonEmptyString.make(
            isFrozen ? "Stream frozen: not updating" : "Live (viewer-only)",
          ),
          isFrozen,
          repeatedFrameCount,
          lastFrame: existing.lastFrame,
          updatedAtMs: nowMs,
        };
        sessionsById.set(existing.sessionId, next);
        return next;
      }

      const updated: LiveViewingSessionView = {
        ...existing,
        state: "active",
        stateLabel: TrimmedNonEmptyString.make("Live (viewer-only)"),
        pendingCaptureSourceId: null,
        isFrozen: false,
        repeatedFrameCount: 0,
        lastFrame: input.frame,
        lastChangedFrameAtMs: input.frame.capturedAtMs,
        updatedAtMs: nowMs,
      };
      sessionsById.set(existing.sessionId, updated);
      return updated;
    }),

    authorizeCaptureSource: Effect.fn("FakeLiveViewingStream.authorizeCaptureSource")(function* (
      input: AuthorizeCaptureSourceInput,
    ) {
      const existing = yield* requireSession(input.sessionId);
      if (isTerminalState(existing.state)) {
        return yield* new FactoryLiveViewingError({
          reason: "session_ended",
          projectId: existing.projectId,
          sessionId: existing.sessionId,
          message: `Cannot authorize capture source on ended session ${existing.sessionId}.`,
        });
      }

      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const updated: LiveViewingSessionView = {
        ...existing,
        authorizedCaptureSourceId: input.captureSourceId,
        pendingCaptureSourceId: null,
        state: "active",
        stateLabel: TrimmedNonEmptyString.make("Live (viewer-only)"),
        isFrozen: false,
        repeatedFrameCount: 0,
        updatedAtMs: nowMs,
      };
      sessionsById.set(existing.sessionId, updated);
      return updated;
    }),

    reportStreamEvent: Effect.fn("FakeLiveViewingStream.reportStreamEvent")(function* (
      input: ReportLiveViewingStreamEventInput,
    ) {
      const existing = yield* requireSession(input.sessionId);
      if (isTerminalState(existing.state)) {
        return yield* new FactoryLiveViewingError({
          reason: "session_ended",
          projectId: existing.projectId,
          sessionId: existing.sessionId,
          message: `Cannot report stream event on ended session ${existing.sessionId}.`,
        });
      }

      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      let next: LiveViewingSessionView;

      switch (input.kind) {
        case "lost_capture_permission":
          next = {
            ...existing,
            state: "lost_capture_permission",
            stateLabel: TrimmedNonEmptyString.make(
              input.detail?.trim() || "Capture permission lost: grant permission to resume",
            ),
            updatedAtMs: nowMs,
          };
          break;
        case "sleep":
          next = {
            ...existing,
            state: "source_asleep",
            stateLabel: TrimmedNonEmptyString.make(
              input.detail?.trim() || "Source machine asleep: waiting for wake",
            ),
            updatedAtMs: nowMs,
          };
          break;
        case "disconnect": {
          const useFallback =
            input.fallbackToLastFrame === true || existing.state === "reconnecting";
          const preservedLastFrame =
            existing.lastFrame !== null && useFallback
              ? {
                  ...existing.lastFrame,
                  isFallbackFrame: true,
                  label: TrimmedNonEmptyString.make(
                    existing.lastFrame.label ?? "Last timestamped frame (fallback)",
                  ),
                }
              : existing.lastFrame;
          next = {
            ...existing,
            state: useFallback ? "disconnected_fallback" : "reconnecting",
            stateLabel: TrimmedNonEmptyString.make(
              input.detail?.trim() ||
                (useFallback
                  ? "Disconnected: showing last timestamped frame; activity panel active"
                  : "Reconnecting to live stream"),
            ),
            lastFrame: preservedLastFrame,
            updatedAtMs: nowMs,
          };
          break;
        }
        case "reconnected": {
          // Never bypass an unapproved capture-source change on reconnect.
          if (existing.pendingCaptureSourceId !== null) {
            next = {
              ...existing,
              state: "source_change_stopped",
              stateLabel: TrimmedNonEmptyString.make(
                "Capture source changed: stream stopped pending explicit authorization",
              ),
              updatedAtMs: nowMs,
            };
          } else {
            next = {
              ...existing,
              state: "active",
              stateLabel: TrimmedNonEmptyString.make("Live (viewer-only)"),
              isFrozen: false,
              updatedAtMs: nowMs,
            };
          }
          break;
        }
        case "capture_source_changed":
          next = {
            ...existing,
            state: "source_change_stopped",
            stateLabel: TrimmedNonEmptyString.make(
              input.detail?.trim() ||
                "Capture source changed: stream stopped pending explicit authorization",
            ),
            pendingCaptureSourceId: input.captureSourceId ?? existing.pendingCaptureSourceId,
            updatedAtMs: nowMs,
          };
          break;
        case "static_frame_detected":
          next = {
            ...existing,
            state: "frozen_not_updating",
            stateLabel: TrimmedNonEmptyString.make(
              input.detail?.trim() || "Stream frozen: not updating",
            ),
            isFrozen: true,
            repeatedFrameCount: Math.max(
              existing.repeatedFrameCount + 1,
              defaultStaticFrameThreshold,
            ),
            updatedAtMs: nowMs,
          };
          break;
        case "frame_resumed":
          next = {
            ...existing,
            state: "active",
            stateLabel: TrimmedNonEmptyString.make("Live (viewer-only)"),
            isFrozen: false,
            repeatedFrameCount: 0,
            updatedAtMs: nowMs,
          };
          break;
      }

      sessionsById.set(existing.sessionId, next);
      return next;
    }),

    rejectViewerInput: Effect.fn("FakeLiveViewingStream.rejectViewerInput")(function* (
      input: RejectViewerInputRequest,
    ) {
      const rejectedAtMs = yield* Clock.currentTimeMillis;
      rejectedInputLog.push({
        sessionId: input.sessionId,
        viewerId: input.viewerId,
        attemptedInputKind: input.attemptedInputKind,
        rejectedAtMs,
      });
      return yield* new FactoryLiveViewingError({
        reason: "viewer_input_forbidden",
        sessionId: input.sessionId,
        message: `Viewer input (${input.attemptedInputKind}) is forbidden: live viewing is strictly viewer-only.`,
      });
    }),

    terminateSession: Effect.fn("FakeLiveViewingStream.terminateSession")(function* (
      input: TerminateLiveViewingSessionInput,
    ) {
      const existing = yield* requireSession(input.sessionId);
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      return terminateSessionInternal(existing, input.reason, input.detail, nowMs);
    }),

    getSession: Effect.fn("FakeLiveViewingStream.getSession")((sessionId) =>
      Effect.sync(() => {
        const found = sessionsById.get(sessionId);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    ),

    listActiveSessionsForProject: Effect.fn("FakeLiveViewingStream.listActiveSessionsForProject")(
      (projectId) =>
        Effect.sync(() =>
          [...sessionsById.values()].filter(
            (session) => session.projectId === projectId && !isTerminalState(session.state),
          ),
        ),
    ),

    listActiveSessionsForViewer: Effect.fn("FakeLiveViewingStream.listActiveSessionsForViewer")(
      (runId, viewerId) =>
        Effect.sync(() =>
          [...sessionsById.values()].filter(
            (session) =>
              session.runId === runId &&
              session.viewerId === viewerId &&
              !isTerminalState(session.state),
          ),
        ),
    ),
  });

  const relay = LiveViewingRelayPort.of({
    deliverFrame: Effect.fn("FakeLiveViewingRelay.deliverFrame")(function* (
      input: DeliverLiveViewingFrameInput,
    ) {
      if (input.networkPath === "relayed" && !relayAvailable) {
        return yield* new FactoryLiveViewingError({
          reason: "relay_unavailable",
          sessionId: input.sessionId,
          message: "Live viewing relay path is currently unavailable.",
        });
      }
      const latencyMs = nextLatencyForPath(input.networkPath);
      const deliveredAtMs = input.visibleActionAtMs + latencyMs;
      const result: DeliverLiveViewingFrameResult = {
        deliveredAtMs,
        networkPath: input.networkPath,
        relayHopCount: input.networkPath === "relayed" ? 1 : 0,
        relayId: input.networkPath === "relayed" ? relayId : null,
      };
      deliveredFrames.push({
        sessionId: input.sessionId,
        networkPath: input.networkPath,
        frame: input.frame,
        deliveredAtMs: result.deliveredAtMs,
        relayHopCount: result.relayHopCount,
        relayId: result.relayId,
      });
      return result;
    }),

    measurePathLatency: Effect.fn("FakeLiveViewingRelay.measurePathLatency")(function* (
      input: MeasureLiveViewingPathLatencyInput,
    ) {
      if (!Number.isSafeInteger(input.sampleCount) || input.sampleCount < 1) {
        return yield* new FactoryLiveViewingError({
          reason: "invalid_input",
          message: `sampleCount must be a positive integer (received ${input.sampleCount}).`,
        });
      }

      const targetP95Ms = input.targetP95Ms ?? LIVE_VIEWING_TRIAL_TARGET_P95_MS;
      const clockOffsetMs = input.clockOffsetMs ?? 0;
      const baseMs = yield* Clock.currentTimeMillis;
      const sessionId = input.sessionId ?? LiveViewingSessionId.make("lv-trial-session");
      const captureSourceId = input.captureSourceId ?? CaptureSourceId.make("display:trial");
      const exclusions = excludedSamplesByPath[input.networkPath];

      const includedLatencies: Array<number> = [];
      const misses: Array<LiveViewingLatencySample> = [];
      const exclusionsByReason: Record<string, number> = {};
      let excludedCount = 0;

      for (let sampleIndex = 0; sampleIndex < input.sampleCount; sampleIndex += 1) {
        const visibleActionAtMs = baseMs + sampleIndex * 1_000;
        const exclusionReason = exclusions.get(sampleIndex) ?? null;

        if (exclusionReason !== null) {
          excludedCount += 1;
          exclusionsByReason[exclusionReason] = (exclusionsByReason[exclusionReason] ?? 0) + 1;
          continue;
        }

        const frame: LiveViewingFrameMeta = {
          frameSeq: sampleIndex,
          contentSha256: sha256Hex(`${input.networkPath}:trial:${sampleIndex}`),
          capturedAtMs: visibleActionAtMs,
          receivedAtMs: visibleActionAtMs,
          captureSourceId,
          mimeType: "image/jpeg",
          byteLength: 1024,
          width: 1280,
          height: 720,
          isFallbackFrame: false,
          label: null,
        };

        const delivery = yield* relay.deliverFrame({
          sessionId,
          networkPath: input.networkPath,
          frame,
          visibleActionAtMs,
        });
        const displayedFrameAtMs = delivery.deliveredAtMs + clockOffsetMs;
        const latencyMs = displayedFrameAtMs - visibleActionAtMs - clockOffsetMs;
        includedLatencies.push(latencyMs);

        const sample: LiveViewingLatencySample = {
          sampleIndex,
          networkPath: input.networkPath,
          visibleActionAtMs,
          displayedFrameAtMs,
          clockOffsetMs,
          latencyMs,
          excluded: false,
          exclusionReason: null,
          traceId: TrimmedNonEmptyString.make(`lv-trace-${input.networkPath}-${sampleIndex}`),
        };
        if (latencyMs > targetP95Ms) {
          misses.push(sample);
        }
      }

      const p95Ms = computeNearestRankP95(includedLatencies);
      const maxMs = includedLatencies.length > 0 ? Math.max(...includedLatencies) : 0;
      const measurement: LiveViewingPathMeasurement = {
        networkPath: input.networkPath,
        targetP95Ms,
        totalTrials: input.sampleCount,
        includedSamples: includedLatencies.length,
        excludedCount,
        exclusionsByReason,
        p95Ms,
        maxMs,
        missCount: misses.length,
        misses,
        passed: includedLatencies.length > 0 && p95Ms <= targetP95Ms,
      };
      return measurement;
    }),
  });

  const layer = Layer.mergeAll(
    Layer.succeed(LiveViewingPolicyPort, policy),
    Layer.succeed(LiveViewingStreamPort, stream),
    Layer.succeed(LiveViewingRelayPort, relay),
  );

  return {
    policy,
    stream,
    relay,
    setRelayAvailable: (available) => {
      relayAvailable = available;
    },
    setSimulatedLatencyMs: (networkPath, latencyMs) => {
      latencyProfiles[networkPath] = Array.isArray(latencyMs) ? [...latencyMs] : [latencyMs];
      deliveryCounters[networkPath] = 0;
    },
    setExcludedSamples: (networkPath, exclusions) => {
      excludedSamplesByPath[networkPath] = new Map(exclusions);
    },
    getRevocationLog: () => [...revocationLog],
    getRejectedInputLog: () => [...rejectedInputLog],
    getDeliveredFrames: () => [...deliveredFrames],
    layer,
  };
};
