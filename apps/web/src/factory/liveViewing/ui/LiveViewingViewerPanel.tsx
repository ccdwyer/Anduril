import { RegistryContext } from "@effect/atom-react";
import {
  CaptureSourceId,
  type EnvironmentId,
  type FactoryProjectRole,
  type FactoryRunId,
  type LiveViewingFrameMeta,
  type LiveViewingGrant,
  type LiveViewingNetworkPath,
  type LiveViewingProjectSetting,
  type LiveViewingSessionId,
  type LiveViewingSessionView,
  type LiveViewingStreamState,
  NonNegativeInt,
  type ProjectId,
  type SteeringAuthorId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useEffect, useRef, useState } from "react";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../../state/query";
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

export interface LiveViewingViewerPanelProps {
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
  readonly onStartWatching?: () => void | Promise<void>;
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
  readonly baseUrl?: string;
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
  if (frame === null) return false;
  if (session.state === "source_change_stopped") {
    return frame.captureSourceId === session.authorizedCaptureSourceId;
  }
  return true;
}

function LastTimestampedFrameFallbackCard(props: {
  readonly session: LiveViewingSessionView;
  readonly lastFrameDataUrl: string | null | undefined;
  readonly gt: Translate;
}) {
  const { session, lastFrameDataUrl, gt } = props;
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
  readonly gt: Translate;
}) {
  const { entries, gt } = props;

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
    if (!canStartWatching || !onStartWatching || isProjectDisabled) return;
    setStartingSession(true);
    setActionError(null);
    try {
      await onStartWatching();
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

  const bannerCopy = effectiveState !== null ? stateBannerCopy(effectiveState, gt) : null;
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
              {revokingViewer ? gt`Revoking…` : gt`Revoke viewer`}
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
                <button
                  type="button"
                  data-testid="lv-start-watching-button"
                  disabled={startingSession}
                  onClick={() => void handleStartWatching()}
                  className="rounded border border-primary/50 bg-primary/15 px-2.5 py-1 text-2xs font-medium text-foreground hover:bg-primary/25 disabled:opacity-50"
                >
                  {startingSession ? gt`Starting…` : gt`Start Watching`}
                </button>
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

              {lastFrameDataUrl ? (
                <div className="overflow-hidden rounded border border-border bg-background">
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
              gt={gt}
            />
          ) : null}

          <LiveViewingActivityPanel entries={activityEntries} gt={gt} />
        </>
      )}
    </section>
  );
}

function formatLiveViewingRpcFailure(cause: Cause.Cause<unknown>): string {
  const squashed = Cause.squash(cause);
  if (squashed instanceof Error && squashed.message.trim().length > 0) {
    return squashed.message;
  }
  if (
    typeof squashed === "object" &&
    squashed !== null &&
    "message" in squashed &&
    typeof squashed.message === "string" &&
    squashed.message.trim().length > 0
  ) {
    return squashed.message;
  }
  return formatEnvironmentQueryError(cause);
}

interface LiveViewingSseUpdate {
  readonly sessionId: LiveViewingSessionId;
  readonly session: LiveViewingSessionView;
  readonly revision: number;
}

interface LiveViewingLocalStreamOverride {
  readonly sessionId: LiveViewingSessionId;
  readonly state: "reconnecting" | "disconnected_fallback";
}

const MAX_SSE_RECONNECT_ERRORS = 3 as const;
const DEFAULT_CLIENT_FRAME_STALE_MS = 30_000 as const;
const DEFAULT_CAPTURE_SOURCE_ID = CaptureSourceId.make("display:primary");

const LIVE_VIEWING_SSE_EVENT_NAMES = [
  "snapshot",
  "frame",
  "state",
  "terminated",
  "revoked",
  "disabled_by_project",
  "message",
] as const;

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
    const candidate = parsed.session as Partial<LiveViewingSessionView>;
    if (typeof candidate.sessionId !== "string" || typeof candidate.state !== "string") {
      return null;
    }
    return candidate as LiveViewingSessionView;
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
  return <LiveViewingViewerPanelConnectedBody key={props.projectId} {...props} />;
}

function LiveViewingViewerPanelConnectedBody(props: LiveViewingViewerPanelConnectedProps) {
  const registry = useContext(RegistryContext);
  const {
    environmentId,
    projectId,
    runId,
    sessionId = null,
    activityEntries = [],
    actorRoles,
    baseUrl,
    nowMs,
    staleTimeoutMs = DEFAULT_CLIENT_FRAME_STALE_MS,
  } = props;

  const [startedSession, setStartedSession] = useState<LiveViewingSessionView | null>(null);
  const [startedGrant, setStartedGrant] = useState<LiveViewingGrant | null>(null);
  const [sseUpdate, setSseUpdate] = useState<LiveViewingSseUpdate | null>(null);
  const [localStreamOverride, setLocalStreamOverride] =
    useState<LiveViewingLocalStreamOverride | null>(null);
  const [staleFrameKey, setStaleFrameKey] = useState<string | null>(null);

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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest sessionQuery.refresh callback accessible to the mounted EventSource error listener without reconnecting
  useEffect(() => {
    refreshSessionRef.current = sessionQuery.refresh;
  }, [sessionQuery.refresh]);

  const streamUrl =
    projectSetting.enabled && effectiveSessionId !== null
      ? liveViewingSessionStreamUrl(effectiveSessionId, baseUrl)
      : null;

  // R2-S4-12: Subscribe to EventSource SSE stream with explicit `error` handling that transitions
  // to `reconnecting`, refreshes `getSessionState`, and escalates to `disconnected_fallback`.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the live-viewing EventSource SSE stream and closes it on cleanup
  useEffect(() => {
    if (streamUrl === null || effectiveSessionId === null || typeof EventSource === "undefined") {
      return;
    }

    const source = new EventSource(streamUrl);
    let consecutiveErrors = 0;

    const handleEvent = (event: Event) => {
      const message = event as MessageEvent<unknown>;
      const nextSession = parseLiveViewingSseSession(message.data);
      if (nextSession === null) return;
      consecutiveErrors = 0;
      setLocalStreamOverride(null);
      setSseUpdate((previous) => ({
        sessionId: effectiveSessionId,
        session: nextSession,
        revision: (previous?.sessionId === effectiveSessionId ? previous.revision : 0) + 1,
      }));
      if (nextSession.state === "revoked" || nextSession.state === "disabled_by_project") {
        source.close();
      }
    };

    const handleError = () => {
      consecutiveErrors += 1;
      refreshSessionRef.current();
      const nextState: "reconnecting" | "disconnected_fallback" =
        consecutiveErrors >= MAX_SSE_RECONNECT_ERRORS ? "disconnected_fallback" : "reconnecting";
      setLocalStreamOverride({
        sessionId: effectiveSessionId,
        state: nextState,
      });
      if (consecutiveErrors >= MAX_SSE_RECONNECT_ERRORS) {
        source.close();
      }
    };

    for (const eventName of LIVE_VIEWING_SSE_EVENT_NAMES) {
      source.addEventListener(eventName, handleEvent);
    }
    source.addEventListener("error", handleError);

    return () => {
      for (const eventName of LIVE_VIEWING_SSE_EVENT_NAMES) {
        source.removeEventListener(eventName, handleEvent);
      }
      source.removeEventListener("error", handleError);
      source.close();
    };
  }, [effectiveSessionId, streamUrl]);

  const activeSseUpdate =
    projectSetting.enabled &&
    effectiveSessionId !== null &&
    sseUpdate?.sessionId === effectiveSessionId
      ? sseUpdate
      : null;

  const baseSession: LiveViewingSessionView | null = projectSetting.enabled
    ? (activeSseUpdate?.session ?? sessionQuery.data?.session ?? startedSession ?? null)
    : null;

  const currentFrameKey =
    baseSession !== null && baseSession.state === "active" && baseSession.lastFrame !== null
      ? `${baseSession.sessionId}:${baseSession.lastFrame.capturedAtMs}:${baseSession.lastFrame.frameSeq}`
      : null;

  // R2-S4-12: Client-side staleness watchdog based on `lastFrame.capturedAtMs`.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- arms a client-side staleness watchdog timer on active live frames
  useEffect(() => {
    if (currentFrameKey === null || nowMs !== undefined || staleTimeoutMs <= 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      setStaleFrameKey(currentFrameKey);
    }, staleTimeoutMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [currentFrameKey, nowMs, staleTimeoutMs]);

  const isStaleByClock =
    baseSession !== null &&
    baseSession.state === "active" &&
    baseSession.lastFrame !== null &&
    nowMs !== undefined &&
    staleTimeoutMs > 0 &&
    nowMs - baseSession.lastFrame.capturedAtMs >= staleTimeoutMs;
  const isStaleByTimer = currentFrameKey !== null && staleFrameKey === currentFrameKey;

  const activeLocalOverride =
    effectiveSessionId !== null && localStreamOverride?.sessionId === effectiveSessionId
      ? localStreamOverride.state
      : null;

  const session: LiveViewingSessionView | null = (() => {
    if (baseSession === null) return null;
    if (baseSession.state === "revoked" || baseSession.state === "disabled_by_project") {
      return baseSession;
    }
    if (activeLocalOverride !== null) {
      return {
        ...baseSession,
        state: activeLocalOverride,
        ...(baseSession.lastFrame !== null
          ? { lastFrame: { ...baseSession.lastFrame, isFallbackFrame: true } }
          : {}),
      };
    }
    if (isStaleByClock || isStaleByTimer) {
      return {
        ...baseSession,
        state: "disconnected_fallback",
        ...(baseSession.lastFrame !== null
          ? { lastFrame: { ...baseSession.lastFrame, isFallbackFrame: true } }
          : {}),
      };
    }
    return baseSession;
  })();

  const lastFrameDataUrl =
    projectSetting.enabled &&
    session !== null &&
    session.state !== "revoked" &&
    session.state !== "disabled_by_project" &&
    session.lastFrame !== null
      ? `${liveViewingSessionLastFrameUrl(session.sessionId, baseUrl)}?seq=${session.lastFrame.frameSeq}&sha=${encodeURIComponent(session.lastFrame.contentSha256.slice(0, 12))}${activeSseUpdate !== null ? `&v=${activeSseUpdate.revision}` : ""}`
      : null;

  const handleToggleProjectEnabled = async (enabled: boolean) => {
    const result = await setLiveViewingProjectEnabled(registry, environmentId, {
      projectId,
      enabled,
    });
    if (!enabled) {
      setStartedSession(null);
      setStartedGrant(null);
      setLocalStreamOverride(null);
    }
    projectSettingQuery.refresh();
    sessionQuery.refresh();
    if (AsyncResult.isFailure(result)) {
      throw new Error(formatLiveViewingRpcFailure(result.cause));
    }
    if (!AsyncResult.isSuccess(result)) {
      throw new Error("Live viewing project setting update did not complete.");
    }
  };

  const handleStartWatching = async () => {
    if (runId === undefined || !projectSetting.enabled) return;
    const grantResult = await issueLiveViewingViewerGrant(registry, environmentId, {
      projectId,
      runId,
      networkPath: "local",
    });
    if (AsyncResult.isFailure(grantResult)) {
      throw new Error(formatLiveViewingRpcFailure(grantResult.cause));
    }
    if (!AsyncResult.isSuccess(grantResult)) {
      throw new Error("Live viewing grant request did not complete.");
    }
    const grant = grantResult.value.grant;
    setStartedGrant(grant);

    const startResult = await startLiveViewingSession(registry, environmentId, {
      grantId: grant.grantId,
      accessToken: grant.accessToken,
      captureSourceId: DEFAULT_CAPTURE_SOURCE_ID,
    });
    if (AsyncResult.isFailure(startResult)) {
      throw new Error(formatLiveViewingRpcFailure(startResult.cause));
    }
    if (!AsyncResult.isSuccess(startResult)) {
      throw new Error("Live viewing session start did not complete.");
    }
    setStartedSession(startResult.value.session);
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
      throw new Error(formatLiveViewingRpcFailure(result.cause));
    }
    if (!AsyncResult.isSuccess(result)) {
      throw new Error("Capture source authorization did not complete.");
    }
  };

  const handleRevokeViewer = async (viewerId: SteeringAuthorId) => {
    const result = await revokeLiveViewingViewer(registry, environmentId, {
      projectId,
      ...(runId !== undefined ? { runId } : {}),
      viewerId,
    });
    sessionQuery.refresh();
    if (AsyncResult.isFailure(result)) {
      throw new Error(formatLiveViewingRpcFailure(result.cause));
    }
    if (!AsyncResult.isSuccess(result)) {
      throw new Error("Viewer revocation did not complete.");
    }
  };

  const queryError = projectSettingQuery.error ?? sessionQuery.error;

  return (
    <LiveViewingViewerPanel
      projectSetting={projectSetting}
      session={session}
      grant={startedGrant}
      lastFrameDataUrl={lastFrameDataUrl}
      queryError={queryError}
      activityEntries={activityEntries}
      canManageProjectSetting={canManageLiveViewingProject(actorRoles)}
      canAuthorizeSource={canAuthorizeLiveViewingSource(actorRoles)}
      canRevokeViewer={canRevokeLiveViewingViewer(actorRoles)}
      canStartWatching={projectSetting.enabled && runId !== undefined && session === null}
      onToggleProjectEnabled={handleToggleProjectEnabled}
      onAuthorizeCaptureSource={handleAuthorizeCaptureSource}
      onRevokeViewer={handleRevokeViewer}
      onStartWatching={handleStartWatching}
      {...(nowMs !== undefined ? { nowMs } : {})}
    />
  );
}
