import { RegistryContext } from "@effect/atom-react";
import { type EnvironmentId, NonNegativeInt, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import {
  CaptureSourceId,
  FACTORY_LIVE_VIEWING_HTTP_PREFIX,
  type LiveViewingFrameMeta,
  type LiveViewingGrant,
  type LiveViewingNetworkPath,
  type LiveViewingProjectSetting,
  type LiveViewingSessionId,
  LiveViewingSessionView,
  type LiveViewingStreamState,
} from "@t3tools/contracts/factoryLiveViewing";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Schema from "effect/Schema";
import { Button } from "../../../components/ui/button";
import { Checkbox } from "../../../components/ui/checkbox";
import { connectVideo } from "./liveViewingWebRtc";
import { fetchLiveViewing } from "./liveViewingHttp";
import { LiveViewingPublisher } from "./LiveViewingPublisher";
import {
  readLiveViewingFrame,
  readLiveViewingStream,
  ViewingAccessLost,
} from "./liveViewingPlayback";
import { RunViewerAccess } from "./RunViewerAccess";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useStableCallback } from "../../../hooks/useStableCallback";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";

import { useEnvironmentQuery } from "../../../state/query";
import {
  authorizeLiveViewingCaptureSource,
  factoryLiveViewingEnvironment,
  issueLiveViewingViewerGrant,
  liveViewingSessionLastFrameUrl,
  liveViewingSessionStreamUrl,
  revokeLiveViewingViewer,
  setLiveViewingProjectEnabled,
  startLiveViewingSession,
} from "./liveViewingRpc";

type Translate = ReturnType<typeof useGT>;

export interface LiveViewingActivityEntry {
  readonly id: string;
  readonly timestampMs: number;
  readonly label: string;
  readonly detail?: string;
  readonly status?: "info" | "running" | "warning" | "error" | "success";
}

function VideoOverlay({
  environmentId,
  sessionId,
  room,
}: {
  environmentId: EnvironmentId;
  sessionId: LiveViewingSessionId;
  room: string;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A media connection belongs to this mounted viewer grant.
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const controller = new AbortController();
    let pending: number | undefined;
    let watchdog: number | undefined;
    const frame = () => {
      if (!video.srcObject || controller.signal.aborted) return;
      video.hidden = false;
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => {
        video.hidden = true;
      }, 2000);
      pending = video.requestVideoFrameCallback(frame);
    };
    const hide = () => {
      if (pending !== undefined) video.cancelVideoFrameCallback(pending);
      window.clearTimeout(watchdog);
      video.hidden = true;
      video.srcObject = null;
    };
    void connectVideo({
      environmentId,
      sessionId,
      room,
      signal: controller.signal,
      onVideo: (stream) => {
        if (!stream || controller.signal.aborted) return hide();
        video.srcObject = stream;
        if (typeof video.requestVideoFrameCallback === "function")
          pending = video.requestVideoFrameCallback(frame);
        void video.play().catch(() => controller.abort());
      },
    }).catch(hide);
    return () => {
      controller.abort();
      hide();
    };
  }, [environmentId, sessionId, room]);
  return (
    <video
      ref={ref}
      autoPlay
      muted
      playsInline
      hidden
      disablePictureInPicture
      onPlaying={(e) => {
        if (e.currentTarget.srcObject) e.currentTarget.hidden = false;
      }}
      onWaiting={(e) => {
        e.currentTarget.hidden = true;
      }}
      className="pointer-events-none absolute inset-0 h-full w-full bg-background object-contain"
    />
  );
}

export interface LiveViewingViewerPanelProps {
  readonly video?: { environmentId: EnvironmentId; room: string };
  readonly projectSetting: LiveViewingProjectSetting;
  readonly session: LiveViewingSessionView | null;
  readonly grant?: LiveViewingGrant | null;
  readonly grantExpiresAtMs?: number | null;
  readonly lastFrameDataUrl?: string | null;
  readonly queryError?: string | null;
  readonly activityEntries: ReadonlyArray<LiveViewingActivityEntry>;
  readonly onToggleProjectEnabled?: (enabled: boolean) => void | Promise<void>;
  readonly onAuthorizeCaptureSource?: (
    sessionId: LiveViewingSessionId,
    captureSourceId: CaptureSourceId,
  ) => void | Promise<void>;
  readonly onRevokeViewer?: (viewerId: SteeringAuthorId) => void | Promise<void>;
  readonly hideActivity?: boolean;
  readonly onRetry?: () => void;
  readonly onStartWatching?: (networkPath: LiveViewingNetworkPath) => void | Promise<void>;
  readonly canManageProjectSetting?: boolean;
  readonly canAuthorizeSource?: boolean;
  readonly canRevokeViewer?: boolean;
  readonly canStartWatching?: boolean;
  readonly nowMs?: number;
}

export interface LiveViewingViewerPanelConnectedProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly runId?: FactoryRunId;
  readonly sessionId?: LiveViewingSessionId | null;
  readonly activityEntries?: ReadonlyArray<LiveViewingActivityEntry>;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly nowMs?: number;
  /** Client-side frame staleness threshold in ms (default 30_000ms; R2-S4-12). */
  readonly staleTimeoutMs?: number;
}

const DEGRADED_FALLBACK_STATES: ReadonlySet<LiveViewingStreamState> = new Set([
  "reconnecting",
  "disconnected_fallback",
  "lost_capture_permission",
  "source_asleep",
  "source_change_stopped",
]);

const ALERT_STATES: ReadonlySet<LiveViewingStreamState> = new Set([
  "lost_capture_permission",
  "source_asleep",
  "source_change_stopped",
  "frozen_not_updating",
  "disconnected_fallback",
  "revoked",
]);

export function canManageLiveViewingProject(
  roles: ReadonlyArray<FactoryProjectRole> | undefined,
): boolean {
  if (!roles || roles.length === 0) return false;
  return roles.includes("owner") || roles.includes("operator") || roles.includes("workflow_admin");
}

/**
 * R2-S4-24: Matches server `LiveViewingRpc.OWNER_OR_OPERATOR_ROLES` (`owner` or `operator` only).
 */
export function canAuthorizeLiveViewingSource(
  roles: ReadonlyArray<FactoryProjectRole> | undefined,
): boolean {
  if (!roles || roles.length === 0) return false;
  return roles.includes("owner") || roles.includes("operator");
}

/**
 * R2-S4-24: Matches server `LiveViewingPolicyService.LIVE_VIEWING_REVOKE_ROLES` (`owner` or `operator` only).
 */
export function canRevokeLiveViewingViewer(
  roles: ReadonlyArray<FactoryProjectRole> | undefined,
): boolean {
  if (!roles || roles.length === 0) return false;
  return roles.includes("owner") || roles.includes("operator");
}

function formatUtcTimestamp(ms: number): string {
  return new Date(ms).toISOString();
}

function networkPathLabel(path: LiveViewingNetworkPath, gt: Translate): string {
  return path === "local" ? gt`Local` : gt`Relayed`;
}

function networkPathBadgeClass(path: LiveViewingNetworkPath): string {
  return path === "local"
    ? "border-info/40 bg-info/10 text-info"
    : "border-warning/50 bg-warning/15 text-warning";
}

function stateBannerClass(state: LiveViewingStreamState): string {
  switch (state) {
    case "active":
      return "border-success/40 bg-success/10 text-success";
    case "reconnecting":
      return "border-info/50 bg-info/10 text-info";
    case "frozen_not_updating":
    case "source_asleep":
    case "disconnected_fallback":
      return "border-warning/60 bg-warning/10 text-warning";
    case "lost_capture_permission":
    case "source_change_stopped":
    case "revoked":
      return "border-destructive/60 bg-destructive/10 text-destructive";
    case "disabled_by_project":
      return "border-border bg-muted/30 text-muted-foreground";
  }
}

function activityStatusClass(status: LiveViewingActivityEntry["status"]): string {
  switch (status) {
    case "success":
      return "border-success/40 bg-success/10 text-success";
    case "running":
      return "border-info/40 bg-info/10 text-info";
    case "warning":
      return "border-warning/50 bg-warning/15 text-warning";
    case "error":
      return "border-destructive/50 bg-destructive/10 text-destructive";
    case "info":
    case undefined:
      return "border-border bg-muted/40 text-muted-foreground";
  }
}

function stateBannerCopy(
  state: LiveViewingStreamState,
  gt: Translate,
): { readonly heading: string; readonly description: string } {
  switch (state) {
    case "active":
      return {
        heading: gt`Live stream active`,
        description: gt`Receiving ambient viewer-only frames from the authorized capture source.`,
      };
    case "lost_capture_permission":
      return {
        heading: gt`Capture permission lost`,
        description: gt`Screen-capture permission was revoked or lost on the capture host. Live playback has stopped while the last timestamped frame and activity log remain visible.`,
      };
    case "source_asleep":
      return {
        heading: gt`Capture host asleep`,
        description: gt`The capture host entered sleep or screen lock. Live updates are paused while fallback context remains available.`,
      };
    case "reconnecting":
      return {
        heading: gt`Reconnecting live stream`,
        description: gt`The stream connection dropped and is attempting to reconnect. Showing the last timestamped frame and live activity log.`,
      };
    case "source_change_stopped":
      return {
        heading: gt`Stream stopped: capture source changed`,
        description: gt`Frames from the new capture source are blocked until an authorized operator explicitly approves the source change.`,
      };
    case "frozen_not_updating":
      return {
        heading: gt`Not updating`,
        description: gt`The stream is receiving repeated identical frames and is no longer visually updating.`,
      };
    case "disconnected_fallback":
      return {
        heading: gt`Stream disconnected: showing fallback`,
        description: gt`Live video is unavailable. The last timestamped frame and run activity panel remain preserved.`,
      };
    case "revoked":
      return {
        heading: gt`Viewer access revoked`,
        description: gt`This live-viewing session ended immediately because viewer access was revoked. Live playback has been cleared.`,
      };
    case "disabled_by_project":
      return {
        heading: gt`Live viewing is off for this project`,
        description: gt`No live stream connections are active while live viewing is disabled for this project.`,
      };
  }
}

function canRenderFallbackFrame(
  session: LiveViewingSessionView,
  frame: LiveViewingFrameMeta | null,
): frame is LiveViewingFrameMeta {
  return frame !== null && frame.captureSourceId === session.authorizedCaptureSourceId;
}

function LastTimestampedFrameFallbackCard(props: {
  readonly session: LiveViewingSessionView;
  readonly lastFrameDataUrl: string | null | undefined;
}) {
  const gt = useGT();
  const { session, lastFrameDataUrl } = props;
  const authorizedFrame = canRenderFallbackFrame(session, session.lastFrame)
    ? session.lastFrame
    : null;

  return (
    <div
      data-testid="lv-last-frame-fallback"
      className="space-y-2 rounded border border-warning/50 bg-muted/15 p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            data-testid="lv-fallback-badge"
            className="rounded border border-warning/60 bg-warning/15 px-1.5 py-0.5 font-mono text-3xs font-semibold text-warning"
          >
            {gt`Fallback · Not live`}
          </span>
          <h4 className="font-semibold text-foreground">{gt`Last timestamped frame`}</h4>
        </div>
        {authorizedFrame ? (
          <span
            data-testid="lv-last-frame-timestamp"
            className="font-mono text-3xs text-muted-foreground"
          >
            {gt`Captured`}: {formatUtcTimestamp(authorizedFrame.capturedAtMs)}
          </span>
        ) : null}
      </div>

      {authorizedFrame ? (
        <div className="space-y-2">
          {lastFrameDataUrl ? (
            <div
              data-testid="lv-fallback-frame-viewport"
              className="overflow-hidden rounded border border-border bg-background/80"
            >
              <img
                src={lastFrameDataUrl}
                alt={gt`Last captured fallback frame (not live)`}
                tabIndex={-1}
                draggable={false}
                data-testid="lv-fallback-frame-image"
                className="pointer-events-none block max-h-64 w-full select-none object-contain opacity-90"
              />
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2 font-mono text-3xs text-muted-foreground">
            <span
              data-testid="lv-last-frame-seq"
              className="rounded border border-border bg-background px-1.5 py-0.5"
            >
              {gt`Frame`} #{authorizedFrame.frameSeq}
            </span>
            <span
              data-testid="lv-last-frame-sha"
              className="rounded border border-border bg-background px-1.5 py-0.5"
            >
              {gt`SHA-256`}: {authorizedFrame.contentSha256.slice(0, 12)}
            </span>
            <span className="rounded border border-border bg-background px-1.5 py-0.5">
              {authorizedFrame.width}x{authorizedFrame.height}
            </span>
            <span className="rounded border border-border bg-background px-1.5 py-0.5">
              {gt`Source`}: {authorizedFrame.captureSourceId}
            </span>
          </div>
        </div>
      ) : (
        <p data-testid="lv-last-frame-empty" className="text-2xs text-muted-foreground">
          {gt`No prior authorized frame was captured before the stream stopped.`}
        </p>
      )}

      <p
        data-testid="lv-ambient-disclaimer"
        className="rounded border border-border/70 bg-background/60 px-2 py-1 text-3xs text-muted-foreground"
      >
        {gt`Ambient live viewing only: captured frames are never verification proof or B2 evidence.`}
      </p>
    </div>
  );
}

function LiveViewingActivityPanel(props: {
  readonly entries: ReadonlyArray<LiveViewingActivityEntry>;
}) {
  const gt = useGT();
  const { entries } = props;

  return (
    <div
      data-testid="lv-activity-panel"
      className="space-y-2 rounded border border-border bg-muted/10 p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-semibold text-foreground">{gt`Run Activity Panel`}</h4>
        <span className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
          {gt`Preserved during stream drops`}
        </span>
      </div>

      {entries.length === 0 ? (
        <p data-testid="lv-activity-empty" className="text-2xs text-muted-foreground">
          {gt`No recent run activity recorded yet.`}
        </p>
      ) : (
        <ul data-testid="lv-activity-list" className="space-y-1.5">
          {entries.map((entry) => (
            <li
              key={entry.id}
              data-testid={`lv-activity-entry-${entry.id}`}
              className="flex flex-wrap items-start justify-between gap-2 rounded border border-border/70 bg-background px-2 py-1.5"
            >
              <div className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {entry.status ? (
                    <span
                      className={`rounded border px-1.5 py-0.5 font-mono text-3xs ${activityStatusClass(entry.status)}`}
                    >
                      {entry.status}
                    </span>
                  ) : null}
                  <span className="text-xs font-medium text-foreground">{entry.label}</span>
                </div>
                {entry.detail ? (
                  <p className="text-2xs text-muted-foreground">{entry.detail}</p>
                ) : null}
              </div>
              <span className="font-mono text-3xs text-muted-foreground">
                {formatUtcTimestamp(entry.timestampMs)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Optional Release Live Viewing (`LV-1`..`LV-5`) Viewer Panel: strictly viewer-only, off by default
 * per project, renders all failure states, and preserves fallback frame + activity panel on drops.
 */
export function LiveViewingViewerPanel(props: LiveViewingViewerPanelProps) {
  // R2-S4-25: Key stateful body by projectId so action/error state resets cleanly on project switch.
  return <LiveViewingViewerPanelBody key={props.projectSetting.projectId} {...props} />;
}

function LiveViewingViewerPanelBody(props: LiveViewingViewerPanelProps) {
  const gt = useGT();
  const {
    projectSetting,
    session,
    grant = null,
    grantExpiresAtMs = null,
    lastFrameDataUrl = null,
    queryError = null,
    activityEntries,
    onToggleProjectEnabled,
    onAuthorizeCaptureSource,
    onRevokeViewer,
    onStartWatching,
    canManageProjectSetting = false,
    canAuthorizeSource = false,
    canRevokeViewer,
    canStartWatching = false,
    nowMs,
  } = props;

  const effectiveCanRevokeViewer = canRevokeViewer ?? canManageProjectSetting;

  const [togglingProject, setTogglingProject] = useState(false);
  const [authorizingSource, setAuthorizingSource] = useState(false);
  const [revokingViewer, setRevokingViewer] = useState(false);
  const [networkPath, setNetworkPath] = useState<LiveViewingNetworkPath>("local");
  const [consent, setConsent] = useState(false);
  const [startingSession, setStartingSession] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const effectiveGrantExpiresAtMs = grant?.expiresAtMs ?? grantExpiresAtMs;
  const activeNetworkPath: LiveViewingNetworkPath | null =
    session?.networkPath ?? grant?.networkPath ?? null;
  const isProjectDisabled = !projectSetting.enabled || session?.state === "disabled_by_project";
  const effectiveState: LiveViewingStreamState | null = isProjectDisabled
    ? "disabled_by_project"
    : (session?.state ?? null);

  const handleToggleProject = async () => {
    if (!canManageProjectSetting || !onToggleProjectEnabled) return;
    setTogglingProject(true);
    setActionError(null);
    try {
      await onToggleProjectEnabled(!projectSetting.enabled);
    } catch (error) {
      setActionError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : gt`Failed to update live viewing project setting.`,
      );
    } finally {
      setTogglingProject(false);
    }
  };

  const handleAuthorizeNewSource = async () => {
    if (
      !canAuthorizeSource ||
      !onAuthorizeCaptureSource ||
      session === null ||
      session.pendingCaptureSourceId === null
    ) {
      return;
    }
    setAuthorizingSource(true);
    setActionError(null);
    try {
      await onAuthorizeCaptureSource(session.sessionId, session.pendingCaptureSourceId);
    } catch (error) {
      setActionError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : gt`Failed to authorize capture source.`,
      );
    } finally {
      setAuthorizingSource(false);
    }
  };

  const handleRevokeViewer = async () => {
    if (!effectiveCanRevokeViewer || !onRevokeViewer || session === null) return;
    setRevokingViewer(true);
    setActionError(null);
    try {
      await onRevokeViewer(session.viewerId);
    } catch (error) {
      setActionError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : gt`Failed to revoke viewer session.`,
      );
    } finally {
      setRevokingViewer(false);
    }
  };

  const handleStartWatching = async () => {
    if (!consent || !canStartWatching || !onStartWatching || isProjectDisabled) return;
    setConsent(false);
    setStartingSession(true);
    setActionError(null);
    try {
      await onStartWatching(networkPath);
    } catch (error) {
      setActionError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : gt`Failed to start live viewing session.`,
      );
    } finally {
      setStartingSession(false);
    }
  };

  const grantExpirySummary = (() => {
    if (effectiveGrantExpiresAtMs === null) return null;
    const expiresAt = formatUtcTimestamp(effectiveGrantExpiresAtMs);
    if (nowMs === undefined) {
      return gt`Grant expires ${{ expiresAt }}`;
    }
    const remainingSec = Math.ceil((effectiveGrantExpiresAtMs - nowMs) / 1000);
    if (remainingSec <= 0) {
      return gt`Grant expired (${{ expiresAt }})`;
    }
    return gt`Grant expires in ${{ seconds: remainingSec }}s (${{ expiresAt }})`;
  })();

  const bannerCopy =
    session?.state === "revoked" &&
    (session.endReason === "publisher_stopped" || session.endReason === "publisher_timeout")
      ? {
          heading:
            session.endReason === "publisher_stopped"
              ? gt`The host stopped sharing`
              : gt`The host stopped sending images`,
          description: gt`Playback has been cleared. Start a new session and ask the host to choose a source again.`,
        }
      : session?.state === "revoked" && session.endReason === "session_ttl_expired"
        ? {
            heading: gt`Viewing session expired`,
            description: gt`Playback has been cleared. Start a new session to continue.`,
          }
        : session?.state === "active" && !session.lastFrame
          ? {
              heading: gt`Waiting for the first frame`,
              description: gt`Ask the host to open “Share a screen or window” for this run, choose “Find viewers”, then select your session and share a source.`,
            }
          : effectiveState !== null
            ? stateBannerCopy(effectiveState, gt)
            : null;
  const bannerRole =
    effectiveState !== null && ALERT_STATES.has(effectiveState) ? "alert" : "status";
  const isDegradedFallback = session !== null && DEGRADED_FALLBACK_STATES.has(session.state);
  const canShowLiveViewport =
    !isProjectDisabled &&
    session !== null &&
    (session.state === "active" || session.state === "frozen_not_updating");

  return (
    <section
      data-testid="lv-viewer-panel"
      aria-label={gt`Live Viewing`}
      className="space-y-3 rounded-md border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="font-semibold text-foreground">{gt`Ambient Live Viewing`}</h3>
            <span
              data-testid="lv-viewer-only-badge"
              className="rounded border border-info/40 bg-info/10 px-1.5 py-0.5 font-mono text-3xs font-semibold text-info"
            >
              {gt`Viewer-only`}
            </span>
            <span
              data-testid="lv-project-badge"
              className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
            >
              {projectSetting.projectId}
            </span>
            {!isProjectDisabled && activeNetworkPath !== null ? (
              <span
                data-testid="lv-network-path-badge"
                data-lv-network-path={activeNetworkPath}
                className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-semibold ${networkPathBadgeClass(activeNetworkPath)}`}
              >
                {networkPathLabel(activeNetworkPath, gt)} ({activeNetworkPath})
              </span>
            ) : null}
          </div>
          <p data-testid="lv-viewer-only-notice" className="text-2xs text-muted-foreground">
            {gt`Viewers cannot send keyboard, mouse, pointer, or touch input to the run.`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="lv-project-status-badge"
            className={`rounded border px-2 py-0.5 font-mono text-3xs ${
              projectSetting.enabled
                ? "border-success/40 bg-success/10 text-success"
                : "border-border bg-muted text-muted-foreground"
            }`}
          >
            {projectSetting.enabled ? gt`Enabled for project` : gt`Off by default`}
          </span>

          {canManageProjectSetting && onToggleProjectEnabled ? (
            <button
              type="button"
              role="switch"
              aria-checked={projectSetting.enabled}
              data-testid="lv-project-toggle"
              disabled={togglingProject}
              onClick={() => void handleToggleProject()}
              className="rounded border border-border bg-muted/30 px-2.5 py-1 text-2xs font-medium text-foreground hover:bg-muted/60 disabled:opacity-50"
            >
              {togglingProject
                ? gt`Updating…`
                : projectSetting.enabled
                  ? gt`Disable live viewing`
                  : gt`Enable live viewing`}
            </button>
          ) : null}

          {!isProjectDisabled &&
          effectiveCanRevokeViewer &&
          onRevokeViewer &&
          session !== null &&
          session.state !== "revoked" ? (
            <button
              type="button"
              data-testid="lv-revoke-viewer-button"
              disabled={revokingViewer}
              onClick={() => void handleRevokeViewer()}
              className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-2xs font-medium text-destructive hover:bg-destructive/20 disabled:opacity-50"
            >
              {revokingViewer ? gt`Revoking…` : gt`Revoke viewer`} · {session.viewerId}
            </button>
          ) : null}
        </div>
      </div>

      {queryError ? (
        <div
          data-testid="lv-query-error"
          role="alert"
          className="rounded border border-destructive/50 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive"
        >
          {queryError}
        </div>
      ) : null}

      {actionError ? (
        <div
          data-testid="lv-action-error"
          role="alert"
          className="rounded border border-destructive/50 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive"
        >
          {actionError}
        </div>
      ) : null}

      {!isProjectDisabled && grantExpirySummary !== null ? (
        <div
          data-testid="lv-grant-expiry"
          className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/70 bg-muted/15 px-2.5 py-1.5 font-mono text-3xs text-muted-foreground"
        >
          <span>{grantExpirySummary}</span>
          {grant ? (
            <span>
              {gt`Grant`}: {grant.grantId}
            </span>
          ) : null}
        </div>
      ) : null}

      {isProjectDisabled ? (
        <div
          data-testid="lv-disabled-state"
          data-lv-state="disabled_by_project"
          role="status"
          className="space-y-1 rounded border border-border bg-muted/20 p-3 text-2xs text-muted-foreground"
        >
          <p className="font-semibold text-foreground">{gt`Live viewing is off for this project`}</p>
          <p>
            {gt`No stream connections are opened until an authorized project administrator enables live viewing. Disabling immediately stops active viewer sessions.`}
          </p>
        </div>
      ) : (
        <>
          {effectiveState !== null && bannerCopy !== null ? (
            <div
              data-testid="lv-state-banner"
              data-lv-state={effectiveState}
              role={bannerRole}
              className={`space-y-2 rounded border p-2.5 ${stateBannerClass(effectiveState)}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <p data-testid="lv-state-heading" className="font-semibold">
                    {bannerCopy.heading}
                  </p>
                  <p className="text-2xs text-foreground/85">{bannerCopy.description}</p>
                </div>

                {session !== null &&
                session.state === "source_change_stopped" &&
                session.pendingCaptureSourceId !== null &&
                canAuthorizeSource &&
                onAuthorizeCaptureSource ? (
                  <button
                    type="button"
                    data-testid="lv-authorize-source-button"
                    disabled={authorizingSource}
                    onClick={() => void handleAuthorizeNewSource()}
                    className="rounded border border-foreground/30 bg-background px-2.5 py-1 text-2xs font-semibold text-foreground hover:bg-muted/60 disabled:opacity-50"
                  >
                    {authorizingSource ? gt`Authorizing…` : gt`Authorize New Source`}
                  </button>
                ) : null}
              </div>

              {session !== null && session.state === "source_change_stopped" ? (
                <div
                  data-testid="lv-source-change-details"
                  className="flex flex-wrap items-center gap-2 font-mono text-3xs text-foreground/85"
                >
                  <span>
                    {gt`Authorized source`}: {session.authorizedCaptureSourceId}
                  </span>
                  {session.pendingCaptureSourceId !== null ? (
                    <span data-testid="lv-pending-source-id">
                      {gt`Pending source`}: {session.pendingCaptureSourceId}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {session !== null && session.state === "frozen_not_updating" ? (
                <div
                  data-testid="lv-frozen-details"
                  className="flex flex-wrap items-center gap-3 font-mono text-3xs text-foreground/85"
                >
                  <span data-testid="lv-repeated-frame-count">
                    {gt`Repeated frames`}: {session.repeatedFrameCount}
                  </span>
                  {session.lastChangedFrameAtMs !== null ? (
                    <span data-testid="lv-last-changed-at">
                      {gt`Last changed`}: {formatUtcTimestamp(session.lastChangedFrameAtMs)}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {session !== null && session.state === "revoked" && session.endReason !== null ? (
                <p
                  data-testid="lv-revoked-reason"
                  className="font-mono text-3xs text-foreground/85"
                >
                  {gt`Reason`}: {session.endReason}
                </p>
              ) : null}
            </div>
          ) : (
            <div
              data-testid="lv-idle-state"
              role="status"
              className="space-y-2 rounded border border-dashed border-border p-3 text-center text-2xs text-muted-foreground"
            >
              <p>
                {gt`Live viewing is enabled for this project. No active viewing session is attached.`}
              </p>
              {canStartWatching && onStartWatching ? (
                <div className="flex flex-col items-center gap-3">
                  <p>{gt`Ask an owner or operator for access to this run. The shared screen or window may include private information and notifications.`}</p>
                  <label className="flex items-center gap-2 text-foreground">
                    {gt`Network path`}
                    <select
                      value={networkPath}
                      disabled={startingSession}
                      onChange={(event) => {
                        setNetworkPath(event.target.value === "relayed" ? "relayed" : "local");
                        setConsent(false);
                      }}
                      className="rounded border border-border bg-background p-1"
                    >
                      <option value="local">{gt`Local`}</option>
                      <option value="relayed">{gt`Relayed`}</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-2 text-foreground">
                    <Checkbox
                      checked={consent}
                      disabled={startingSession}
                      onCheckedChange={setConsent}
                    />
                    {gt`I have permission to view this screen or window`}
                  </label>
                  <Button
                    size="sm"
                    type="button"
                    data-testid="lv-start-watching-button"
                    disabled={startingSession || !consent}
                    onClick={() => void handleStartWatching()}
                  >
                    {startingSession ? gt`Starting…` : gt`Start Watching`}
                  </Button>
                </div>
              ) : null}
            </div>
          )}

          {canShowLiveViewport && session !== null ? (
            <div
              data-testid="lv-media-viewport"
              className="space-y-2 rounded border border-border bg-muted/15 p-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-3xs text-muted-foreground">
                <span>
                  {gt`Source`}: {session.authorizedCaptureSourceId}
                </span>
                {session.lastFrame !== null ? (
                  <span>
                    {gt`Frame`} #{session.lastFrame.frameSeq} ·{" "}
                    {formatUtcTimestamp(session.lastFrame.capturedAtMs)}
                  </span>
                ) : null}
              </div>

              {lastFrameDataUrl && canRenderFallbackFrame(session, session.lastFrame) ? (
                <div className="relative overflow-hidden rounded border border-border bg-background">
                  <img
                    src={lastFrameDataUrl}
                    alt={
                      session.state === "frozen_not_updating"
                        ? gt`Frozen live viewing frame (not updating)`
                        : gt`Live viewing ambient frame (viewer-only)`
                    }
                    tabIndex={-1}
                    draggable={false}
                    data-testid="lv-live-frame-image"
                    className="pointer-events-none block max-h-80 w-full select-none object-contain"
                  />
                  {props.video &&
                    session.state === "active" &&
                    session.networkPath === "relayed" && (
                      <VideoOverlay
                        key={props.video.room}
                        {...props.video}
                        sessionId={session.sessionId}
                      />
                    )}
                </div>
              ) : (
                <div
                  data-testid="lv-awaiting-frame"
                  className="rounded border border-dashed border-border p-6 text-center text-2xs text-muted-foreground"
                >
                  {gt`Waiting for the next ambient frame…`}
                </div>
              )}

              <p data-testid="lv-ambient-disclaimer" className="text-3xs text-muted-foreground">
                {gt`Ambient live viewing only: frames are never verification proof or B2 evidence.`}
              </p>
            </div>
          ) : null}

          {isDegradedFallback && session !== null ? (
            <LastTimestampedFrameFallbackCard
              session={session}
              lastFrameDataUrl={lastFrameDataUrl}
            />
          ) : null}

          {props.onRetry &&
          (session?.state === "disconnected_fallback" ||
            session?.state === "reconnecting" ||
            canStartFresh(session)) ? (
            <Button size="xs" variant="outline" onClick={props.onRetry}>
              {canStartFresh(session) ? gt`Set up new session` : gt`Reconnect`}
            </Button>
          ) : null}
          {!props.hideActivity && <LiveViewingActivityPanel entries={activityEntries} />}
        </>
      )}
    </section>
  );
}

function canStartFresh(session: LiveViewingSessionView | null) {
  return (
    session?.state === "revoked" &&
    (session.endReason === "session_ttl_expired" ||
      session.endReason === "publisher_stopped" ||
      session.endReason === "publisher_timeout")
  );
}

function ended(session: LiveViewingSessionView | null | undefined) {
  return session?.state === "revoked" || session?.state === "disabled_by_project";
}

function preferCurrentSession(current: LiveViewingSessionView, incoming: LiveViewingSessionView) {
  if (ended(current)) return true;
  if (ended(incoming)) return false;
  if (current.updatedAtMs !== incoming.updatedAtMs)
    return current.updatedAtMs > incoming.updatedAtMs;
  // Frame sequences restart when the publisher changes sources.
  return (
    current.state === "active" &&
    incoming.state === "active" &&
    current.authorizedCaptureSourceId === incoming.authorizedCaptureSourceId &&
    current.lastFrame !== null &&
    incoming.lastFrame !== null &&
    current.lastFrame.frameSeq > incoming.lastFrame.frameSeq
  );
}

interface LiveViewingSseUpdate {
  readonly sessionId: LiveViewingSessionId;
  readonly session: LiveViewingSessionView;
}

interface LiveViewingLocalStreamOverride {
  readonly sessionId: LiveViewingSessionId;
  readonly state: "reconnecting" | "disconnected_fallback";
}

const MAX_SSE_RECONNECT_ERRORS = 3 as const;
const DEFAULT_CLIENT_FRAME_STALE_MS = 30_000 as const;

const isViewingAccessLost = Schema.is(ViewingAccessLost);
const isSessionView = Schema.is(LiveViewingSessionView);

function parseLiveViewingSseSession(rawData: unknown): LiveViewingSessionView | null {
  if (typeof rawData !== "string" || rawData.trim().length === 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawData) as { readonly session?: unknown } | null;
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      parsed.session === null ||
      typeof parsed.session !== "object"
    ) {
      return null;
    }
    return isSessionView(parsed.session) ? parsed.session : null;
  } catch {
    return null;
  }
}

/**
 * Connected Live Viewing Wave 2 drop-in wrapper for `FactoryLiveViewingSlot` wired to
 * `factoryLiveViewingEnvironment`. Off by default (`LV-5`) and issues zero session queries while
 * the project setting is disabled. Subscribes to the session SSE stream when active and closes it
 * on unmount or session termination (`S4-11`).
 */
export function LiveViewingViewerPanelConnected(props: LiveViewingViewerPanelConnectedProps) {
  // R2-S4-25: Key connected state by projectId so stream/session/grant state resets on project switch.
  return (
    <LiveViewingGrid
      key={JSON.stringify([props.environmentId, props.projectId, props.runId, props.sessionId])}
      {...props}
    />
  );
}

const MAX_VIEWING_TILES = 4;

function useViewingSetting(environmentId: EnvironmentId, projectId: ProjectId) {
  const projectSettingQuery = useEnvironmentQuery(
    factoryLiveViewingEnvironment.getProjectSetting({
      environmentId,
      input: { projectId },
    }),
  );

  const projectSetting: LiveViewingProjectSetting = projectSettingQuery.data?.setting ?? {
    projectId,
    enabled: false,
    updatedBy: null,
    updatedAtMs: NonNegativeInt.make(0),
  };

  return { projectSetting, projectSettingQuery };
}

function LiveViewingGrid(props: LiveViewingViewerPanelConnectedProps) {
  const gt = useGT();
  const { environmentId, projectId, runId, actorRoles } = props;
  const setting = useViewingSetting(environmentId, projectId);
  const { projectSetting, projectSettingQuery } = setting;
  const [{ ids: tiles }, setTiles] = useState({ ids: [1], next: 2 });
  const [revocations, setRevocations] = useState<ReadonlyMap<SteeringAuthorId, number>>(new Map());
  const onRevoke = (viewerId: SteeringAuthorId) =>
    setRevocations((previous) =>
      new Map(previous).set(viewerId, (previous.get(viewerId) ?? 0) + 1),
    );
  const [leaveFailed, setLeaveFailed] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Browser history may restore this page after pagehide closed its sessions.
  useEffect(() => {
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) setTiles(({ next }) => ({ ids: [next], next: next + 1 }));
    };
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, []);
  const enabled =
    projectSetting.enabled && projectSetting.projectId === projectId && !projectSettingQuery.error;
  const canAdd = enabled && runId !== undefined && !props.sessionId;
  const visible = canAdd ? tiles : tiles.slice(0, 1);

  const closeTile = (id: number) => {
    setTiles(({ ids, next }) =>
      ids.length === 1
        ? { ids: [next], next: next + 1 }
        : { ids: ids.filter((value) => value !== id), next },
    );
  };
  return (
    <div className="space-y-2">
      {canAdd && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">{gt`Open up to four views. Give each host the session code on their tile.`}</span>
          <Button
            size="xs"
            variant="outline"
            disabled={tiles.length >= MAX_VIEWING_TILES}
            onClick={() => {
              setTiles((previous) =>
                previous.ids.length < MAX_VIEWING_TILES
                  ? { ids: [...previous.ids, previous.next], next: previous.next + 1 }
                  : previous,
              );
            }}
          >{gt`Add view`}</Button>
        </div>
      )}
      {leaveFailed && (
        <p
          role="alert"
          className="text-xs text-destructive"
        >{gt`A view closed locally, but the server did not confirm it. Ask the host to stop sharing that session.`}</p>
      )}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,22rem),1fr))] gap-2">
        {visible.map((id, index) => (
          <LiveViewingTile
            key={JSON.stringify([id, enabled])}
            {...props}
            {...setting}
            tileNumber={id}
            primary={index === 0}
            multiple={visible.length > 1}
            revocations={revocations}
            onRevoke={onRevoke}
            onClose={() => closeTile(id)}
            onLeaveFailed={() => setLeaveFailed(true)}
          />
        ))}
      </div>
      {enabled && <LiveViewingActivityPanel entries={props.activityEntries ?? []} />}
      {enabled && runId && canManageLiveViewingProject(actorRoles) && (
        <LiveViewingPublisher environmentId={environmentId} projectId={projectId} runId={runId} />
      )}
      {enabled && runId && canRevokeLiveViewingViewer(actorRoles) && (
        <RunViewerAccess
          environmentId={environmentId}
          projectId={projectId}
          runId={runId}
          onRevoked={onRevoke}
        />
      )}
    </div>
  );
}

interface TileProps
  extends LiveViewingViewerPanelConnectedProps, ReturnType<typeof useViewingSetting> {
  readonly primary: boolean;
  readonly multiple: boolean;
  readonly tileNumber: number;
  readonly revocations: ReadonlyMap<SteeringAuthorId, number>;
  readonly onRevoke: (viewerId: SteeringAuthorId) => void;
  readonly onClose: () => void;
  readonly onLeaveFailed: () => void;
}

function LiveViewingTile(props: TileProps) {
  const { projectSetting, projectSettingQuery, revocations, onLeaveFailed } = props;
  const registry = useContext(RegistryContext);
  const {
    environmentId,
    projectId,
    runId,
    sessionId = null,
    activityEntries = [],
    actorRoles,
    nowMs,
    staleTimeoutMs = DEFAULT_CLIENT_FRAME_STALE_MS,
  } = props;

  const [startedSession, setStartedSession] = useState<LiveViewingSessionView | null>(null);
  const gt = useGT();
  const [retry, setRetry] = useState(0);
  const [blockedAt, setBlockedAt] = useState<number | null>(null);
  const [revocationsAtStart, setRevocationsAtStart] = useState(0);
  const lifetime = useRef<{ sessionId: LiveViewingSessionId | null } | null>(null);
  const leave = useStableCallback((id: LiveViewingSessionId) => {
    void fetchLiveViewing(
      environmentId,
      FACTORY_LIVE_VIEWING_HTTP_PREFIX + "/sessions/" + encodeURIComponent(id) + "/leave",
      {
        method: "POST",
        keepalive: true,
        signal: AbortSignal.timeout(5000),
      },
    )
      .then((response) => {
        if (!response.ok && response.status !== 410 && response.status !== 404) onLeaveFailed();
      })
      .catch(onLeaveFailed);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Each tile owns only sessions it created, never an externally attached session.
  useEffect(() => {
    const owner: { sessionId: LiveViewingSessionId | null } = { sessionId: null };
    lifetime.current = owner;
    const close = () => {
      lifetime.current = null;
      if (owner.sessionId) leave(owner.sessionId);
      owner.sessionId = null;
    };
    window.addEventListener("pagehide", close);
    return () => {
      window.removeEventListener("pagehide", close);
      close();
    };
  }, [leave]);
  const [sseUpdate, setSseUpdate] = useState<LiveViewingSseUpdate | null>(null);
  const [localStreamOverride, setLocalStreamOverride] =
    useState<LiveViewingLocalStreamOverride | null>(null);
  const [staleFrameKey, setStaleFrameKey] = useState<string | null>(null);

  const effectiveSessionId = sessionId ?? startedSession?.sessionId ?? null;

  const sessionQuery = useEnvironmentQuery(
    projectSetting.enabled && effectiveSessionId !== null
      ? factoryLiveViewingEnvironment.getSessionState({
          environmentId,
          input: { sessionId: effectiveSessionId },
        })
      : null,
  );

  const refreshSessionRef = useRef(sessionQuery.refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest sessionQuery.refresh callback accessible to the mounted SSE error listener without reconnecting
  useEffect(() => {
    refreshSessionRef.current = sessionQuery.refresh;
  }, [sessionQuery.refresh]);

  const accessLost =
    blockedAt !== null && !(sessionQuery.isSuccess && sessionQuery.dataUpdatedAt > blockedAt);
  const queried = sessionQuery.data?.session ?? startedSession;
  const revoked = queried && (revocations.get(queried.viewerId) ?? 0) > revocationsAtStart;
  const queryError = projectSettingQuery.error ?? sessionQuery.error;
  const mismatch =
    projectSetting.projectId !== projectId ||
    (queried !== null &&
      (queried.sessionId !== effectiveSessionId ||
        queried.projectId !== projectId ||
        (runId !== undefined && queried.runId !== runId)));
  const activeSseUpdate = sseUpdate?.sessionId === effectiveSessionId ? sseUpdate : null;
  const streamed = activeSseUpdate?.session;
  const baseSession =
    !projectSetting.enabled || mismatch || queryError || accessLost || !queried
      ? null
      : revoked
        ? { ...queried, state: "revoked" as const, lastFrame: null, endReason: null }
        : !streamed || preferCurrentSession(queried, streamed)
          ? queried
          : streamed;
  const streamUrl =
    baseSession && !ended(baseSession)
      ? liveViewingSessionStreamUrl(baseSession.sessionId) + (retry ? `?retry=${retry}` : "")
      : null;
  const streamRunId = queried?.runId;
  const viewerId = queried?.viewerId;
  const grantId = queried?.grantId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to authenticated session events and cancel pending reads on cleanup
  useEffect(() => {
    if (!streamUrl || !effectiveSessionId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let consecutiveErrors = 0;
    const handleSession = (data: string) => {
      const nextSession = parseLiveViewingSseSession(data);
      if (
        signal.aborted ||
        !nextSession ||
        nextSession.sessionId !== effectiveSessionId ||
        nextSession.projectId !== projectId ||
        nextSession.viewerId !== viewerId ||
        nextSession.grantId !== grantId ||
        nextSession.runId !== streamRunId ||
        (!ended(nextSession) &&
          nextSession.lastFrame &&
          nextSession.lastFrame.captureSourceId !== nextSession.authorizedCaptureSourceId)
      )
        return;
      consecutiveErrors = 0;
      setLocalStreamOverride(null);
      setSseUpdate((previous) =>
        previous && preferCurrentSession(previous.session, nextSession)
          ? previous
          : {
              sessionId: effectiveSessionId,
              session: nextSession,
            },
      );
      if (ended(nextSession)) controller.abort();
    };

    const connect = async () => {
      try {
        await readLiveViewingStream(environmentId, streamUrl, signal, handleSession);
      } catch (error) {
        if (signal.aborted) return;
        if (isViewingAccessLost(error)) {
          controller.abort();
          setBlockedAt(Date.now());
          setSseUpdate(null);
          return;
        }
      }
      if (signal.aborted) return;
      refreshSessionRef.current();
      const retrying = ++consecutiveErrors < MAX_SSE_RECONNECT_ERRORS;
      setLocalStreamOverride({
        sessionId: effectiveSessionId,
        state: retrying ? "reconnecting" : "disconnected_fallback",
      });
      if (retrying) timer = window.setTimeout(connect, 1_000 * consecutiveErrors);
    };
    void connect();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [environmentId, effectiveSessionId, streamUrl, projectId, viewerId, grantId, streamRunId]);

  const frame =
    baseSession && !ended(baseSession) && canRenderFallbackFrame(baseSession, baseSession.lastFrame)
      ? baseSession.lastFrame
      : null;
  const framePath =
    frame && effectiveSessionId
      ? `${liveViewingSessionLastFrameUrl(effectiveSessionId)}?format=binary&seq=${frame.frameSeq}&sha=${frame.contentSha256.slice(0, 12)}`
      : null;
  const sourceKey =
    frame && JSON.stringify([effectiveSessionId, grantId, viewerId, frame.captureSourceId]);
  const frameKey =
    frame &&
    JSON.stringify([
      sourceKey,
      framePath,
      frame.contentSha256,
      frame.byteLength,
      frame.mimeType,
      frame.width,
      frame.height,
      retry,
    ]);
  const [playback, setPlayback] = useState<{
    sourceKey: string;
    room: string | null;
    key: string;
    url: string | null;
    frame: LiveViewingFrameMeta;
  } | null>(null);
  if (playback && playback.sourceKey !== sourceKey) setPlayback(null);
  const latestFrame = useEffectEvent(() => frame);
  const ownedUrl = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release the last displayed frame when authorization or source changes
  useEffect(() => {
    if (!sourceKey) return;
    return () => {
      if (ownedUrl.current) URL.revokeObjectURL(ownedUrl.current);
      ownedUrl.current = null;
    };
  }, [sourceKey]);
  // Retain the previous verified frame and its own timestamp during a same-source download.
  const current =
    frame &&
    playback?.sourceKey === sourceKey &&
    (playback.key === frameKey ||
      (playback.url &&
        (baseSession?.state === "active" ||
          baseSession?.state === "reconnecting" ||
          baseSession?.state === "disconnected_fallback") &&
        playback.frame.frameSeq < frame.frameSeq))
      ? playback
      : null;

  // A fresh announcement cannot extend the lifetime of an older frame still on screen.
  const displaySession =
    baseSession && current?.url && current.key !== frameKey
      ? { ...baseSession, lastFrame: current.frame }
      : baseSession;
  const currentFrameKey =
    displaySession !== null &&
    displaySession.state === "active" &&
    displaySession.lastFrame !== null
      ? `${displaySession.sessionId}:${displaySession.lastFrame.capturedAtMs}:${displaySession.lastFrame.frameSeq}`
      : null;

  const capturedAt = displaySession?.lastFrame?.capturedAtMs;
  // R2-S4-12: Client-side staleness watchdog based on `lastFrame.capturedAtMs`.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- arms a client-side staleness watchdog timer on active live frames
  useEffect(() => {
    if (
      currentFrameKey === null ||
      capturedAt === undefined ||
      nowMs !== undefined ||
      staleTimeoutMs <= 0
    ) {
      return;
    }
    const timer = window.setTimeout(
      () => {
        setStaleFrameKey(currentFrameKey);
      },
      Math.max(0, Math.min(staleTimeoutMs, capturedAt + staleTimeoutMs - Date.now())),
    );
    return () => {
      window.clearTimeout(timer);
    };
  }, [currentFrameKey, capturedAt, nowMs, staleTimeoutMs]);

  const isStaleByClock =
    displaySession !== null &&
    displaySession.state === "active" &&
    displaySession.lastFrame !== null &&
    nowMs !== undefined &&
    staleTimeoutMs > 0 &&
    nowMs - displaySession.lastFrame.capturedAtMs >= staleTimeoutMs;
  const isStaleByTimer = currentFrameKey !== null && staleFrameKey === currentFrameKey;

  const activeLocalOverride =
    effectiveSessionId !== null && localStreamOverride?.sessionId === effectiveSessionId
      ? localStreamOverride.state
      : null;

  const session: LiveViewingSessionView | null = (() => {
    if (displaySession === null) return null;
    if (displaySession.state === "revoked" || displaySession.state === "disabled_by_project") {
      return displaySession;
    }
    if (
      activeLocalOverride !== null &&
      (displaySession.state === "active" ||
        displaySession.state === "frozen_not_updating" ||
        displaySession.state === "reconnecting" ||
        displaySession.state === "disconnected_fallback")
    ) {
      return {
        ...displaySession,
        state: activeLocalOverride,
        ...(displaySession.lastFrame !== null
          ? { lastFrame: { ...displaySession.lastFrame, isFallbackFrame: true } }
          : {}),
      };
    }
    if (isStaleByClock || isStaleByTimer) {
      return {
        ...displaySession,
        state: "disconnected_fallback",
        ...(displaySession.lastFrame !== null
          ? { lastFrame: { ...displaySession.lastFrame, isFallbackFrame: true } }
          : {}),
      };
    }
    return displaySession;
  })();

  const offline =
    activeLocalOverride !== null ||
    baseSession?.state === "reconnecting" ||
    baseSession?.state === "disconnected_fallback";
  const verified = current?.key === frameKey && !!current?.url;
  const isStale = useEffectEvent(() => isStaleByTimer || isStaleByClock);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetch only the current authorized frame and cancel stale reads
  useEffect(() => {
    const requested = latestFrame();
    if (!sourceKey || !frameKey || !framePath || !requested || verified) return;
    const controller = new AbortController();
    let room: string | null = null;
    const display = (blob: Blob | null) => {
      if (controller.signal.aborted) return;
      if (ownedUrl.current) URL.revokeObjectURL(ownedUrl.current);
      ownedUrl.current = blob && URL.createObjectURL(blob);
      setPlayback({ sourceKey, room, key: frameKey, url: ownedUrl.current, frame: requested });
    };
    void readLiveViewingFrame(environmentId, framePath, requested, controller.signal, (id) => {
      room = id;
    })
      .then(display)
      .catch((error) => {
        if (controller.signal.aborted) return;
        if (isViewingAccessLost(error)) {
          setBlockedAt(Date.now());
          setSseUpdate(null);
        } else if (!ownedUrl.current || (!offline && !isStale())) {
          display(null);
        }
      });
    return () => controller.abort();
  }, [environmentId, sourceKey, frameKey, framePath, offline, verified]);

  const handleToggleProjectEnabled = async (enabled: boolean) => {
    const result = await setLiveViewingProjectEnabled(registry, environmentId, {
      projectId,
      enabled,
    });
    if (!enabled && AsyncResult.isSuccess(result)) {
      setStartedSession(null);
      setSseUpdate(null);
      setLocalStreamOverride(null);
    }
    projectSettingQuery.refresh();
    sessionQuery.refresh();
    if (AsyncResult.isFailure(result)) {
      throw new Error(gt`Change unconfirmed. Check your permissions and connection, then retry.`);
    }
    if (!AsyncResult.isSuccess(result)) {
      throw new Error("Live viewing project setting update did not complete.");
    }
  };

  const handleStartWatching = async (networkPath: LiveViewingNetworkPath) => {
    const owner = lifetime.current;
    if (!owner || runId === undefined || !projectSetting.enabled) return;
    const grantResult = await issueLiveViewingViewerGrant(registry, environmentId, {
      projectId,
      runId,
      networkPath,
    });
    if (AsyncResult.isFailure(grantResult)) {
      throw new Error(gt`Ask an owner or operator to allow viewing for this run, then retry.`);
    }
    if (!AsyncResult.isSuccess(grantResult)) {
      throw new Error("Live viewing grant request did not complete.");
    }
    if (lifetime.current !== owner) return;
    const grant = grantResult.value.grant;
    if (
      grant.projectId !== projectId ||
      grant.runId !== runId ||
      grant.networkPath !== networkPath ||
      grant.expiresAtMs <= (nowMs ?? Date.now())
    ) {
      throw new Error(gt`This viewing grant is no longer valid. Start again to request a new one.`);
    }

    const startResult = await startLiveViewingSession(registry, environmentId, {
      grantId: grant.grantId,
      accessToken: grant.accessToken,
      // A fresh slot for the host's explicit selection. The viewer cannot choose a hardware display.
      captureSourceId: CaptureSourceId.make("host-selected:" + grant.grantId),
    });
    if (AsyncResult.isFailure(startResult)) {
      throw new Error(
        gt`Could not start the session. Check your access and try again for a fresh grant.`,
      );
    }
    if (!AsyncResult.isSuccess(startResult)) {
      throw new Error("Live viewing session start did not complete.");
    }
    const created = startResult.value.session;
    if (
      created.projectId !== projectId ||
      created.runId !== runId ||
      created.grantId !== grant.grantId ||
      created.viewerId !== grant.viewerId ||
      created.networkPath !== networkPath
    )
      throw new Error(gt`The viewing session did not match this request.`);
    if (lifetime.current !== owner) {
      if (!ended(created)) leave(created.sessionId);
      return;
    }
    owner.sessionId = ended(created) ? null : created.sessionId;
    setRevocationsAtStart(revocations.get(created.viewerId) ?? 0);
    setStartedSession(created);
    sessionQuery.refresh();
  };

  const handleAuthorizeCaptureSource = async (
    targetSessionId: LiveViewingSessionId,
    captureSourceId: CaptureSourceId,
  ) => {
    const result = await authorizeLiveViewingCaptureSource(registry, environmentId, {
      sessionId: targetSessionId,
      captureSourceId,
    });
    sessionQuery.refresh();
    if (AsyncResult.isFailure(result)) {
      throw new Error(gt`Change unconfirmed. Check your permissions and connection, then retry.`);
    }
    if (!AsyncResult.isSuccess(result)) {
      throw new Error("Capture source authorization did not complete.");
    }
  };

  const handleRevokeViewer = async (viewerId: SteeringAuthorId) => {
    if (!session) return;
    const result = await revokeLiveViewingViewer(registry, environmentId, {
      projectId,
      runId: session.runId,
      viewerId,
    });
    sessionQuery.refresh();
    if (AsyncResult.isFailure(result)) {
      throw new Error(gt`Change unconfirmed. Check your permissions and connection, then retry.`);
    }
    if (!AsyncResult.isSuccess(result)) {
      throw new Error("Viewer revocation did not complete.");
    }
    props.onRevoke(viewerId);
  };

  if (queryError || mismatch || accessLost)
    return (
      <div role="alert" className="space-y-2">
        {(props.multiple || startedSession) && (
          <Button
            size="xs"
            variant="outline"
            onClick={props.onClose}
          >{gt`Close view ${{ number: props.tileNumber }}`}</Button>
        )}
        <p>{gt`Viewing access could not be verified. Playback is hidden. Check your connection and run access.`}</p>
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            projectSettingQuery.refresh();
            sessionQuery.refresh();
          }}
        >{gt`Retry`}</Button>
      </div>
    );
  if (!projectSettingQuery.data && projectSettingQuery.isPending)
    return <p role="status">{gt`Checking project access…`}</p>;
  if (projectSetting.enabled && effectiveSessionId && !session)
    return <p role="status">{gt`Checking viewing session…`}</p>;
  const retryConnection = () => {
    if (canStartFresh(session)) {
      setStartedSession(null);
      setLocalStreamOverride(null);
      setSseUpdate(null);
    } else {
      if (session) setLocalStreamOverride({ sessionId: session.sessionId, state: "reconnecting" });
      sessionQuery.refresh();
    }
    setRetry((n) => n + 1);
  };
  return (
    <div className="min-w-0 space-y-2" data-testid={`lv-tile-${props.tileNumber}`}>
      {projectSetting.enabled && runId && !sessionId && (
        <div className="flex items-center justify-between gap-2 text-xs">
          <h3 className="font-medium">
            {gt`View ${{ number: props.tileNumber }}`}
            {startedSession && (
              <>
                {" "}
                · <code>{startedSession.sessionId.slice(-8)}</code>
              </>
            )}
          </h3>
          {(props.multiple || startedSession) && (
            <Button
              size="xs"
              variant="outline"
              onClick={props.onClose}
            >{gt`Close view ${{ number: props.tileNumber }}`}</Button>
          )}
        </div>
      )}
      <LiveViewingViewerPanel
        hideActivity
        projectSetting={projectSetting}
        session={session}
        {...(sessionId === null || !canStartFresh(session) ? { onRetry: retryConnection } : {})}
        {...(current?.url && current.room ? { video: { environmentId, room: current.room } } : {})}
        lastFrameDataUrl={current?.url ?? null}
        queryError={
          current?.url === null
            ? gt`Could not verify this frame. Waiting for the next frame.`
            : null
        }
        activityEntries={activityEntries}
        canManageProjectSetting={props.primary && canManageLiveViewingProject(actorRoles)}
        canAuthorizeSource={!startedSession && canAuthorizeLiveViewingSource(actorRoles)}
        canRevokeViewer={!startedSession && canRevokeLiveViewingViewer(actorRoles)}
        canStartWatching={projectSetting.enabled && runId !== undefined && session === null}
        onToggleProjectEnabled={handleToggleProjectEnabled}
        onAuthorizeCaptureSource={handleAuthorizeCaptureSource}
        onRevokeViewer={handleRevokeViewer}
        onStartWatching={handleStartWatching}
        {...(nowMs !== undefined ? { nowMs } : {})}
      />
    </div>
  );
}
