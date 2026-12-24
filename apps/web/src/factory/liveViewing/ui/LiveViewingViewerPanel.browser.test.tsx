import "../../../index.css";
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  CaptureSourceId,
  FACTORY_LIVE_VIEWING_HTTP_PREFIX,
  type LiveViewingFrameMeta,
  type LiveViewingGrant,
  type LiveViewingNetworkPath,
  type LiveViewingProjectSetting,
  LiveViewingSessionId,
  type LiveViewingSessionView,
  type LiveViewingStreamState,
  MediaGrantId,
} from "@t3tools/contracts/factoryLiveViewing";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import {
  type LiveViewingActivityEntry,
  LiveViewingViewerPanel,
  LiveViewingViewerPanelConnected,
  canAuthorizeLiveViewingSource,
  canManageLiveViewingProject,
  canRevokeLiveViewingViewer,
} from "./LiveViewingViewerPanel";
import {
  authorizeLiveViewingCaptureSource,
  factoryLiveViewingEnvironment,
  issueLiveViewingViewerGrant,
  liveViewingSessionHttpUrls,
  liveViewingSessionLastFrameUrl,
  liveViewingSessionStateUrl,
  liveViewingSessionStreamUrl,
  reportLiveViewingStreamEvent,
  revokeLiveViewingViewer,
  setLiveViewingProjectEnabled,
  startLiveViewingSession,
} from "./liveViewingRpc";

const queryState = vi.hoisted(() => ({
  http: vi.fn<typeof import("./liveViewingHttp").fetchLiveViewing>(),
  settingData: null as { readonly setting: LiveViewingProjectSetting } | null,
  sessionData: null as { readonly session: LiveViewingSessionView } | null,
  refresh: vi.fn(),
  issue: vi.fn(),
  start: vi.fn(),
  grant: vi.fn(),
  revoke: vi.fn(),
}));

vi.mock(import("./liveViewingHttp"), () => ({ fetchLiveViewing: queryState.http }));

vi.mock(import("../../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: { readonly __kind?: string } | null) => {
    if (atom?.__kind === "projectSetting") {
      return {
        data: queryState.settingData,
        failure: null,
        error: null,
        refresh: queryState.refresh,
      };
    }
    if (atom?.__kind === "sessionState") {
      return {
        data: queryState.sessionData,
        failure: null,
        error: null,
        refresh: queryState.refresh,
      };
    }
    return {
      data: null,
      failure: null,
      error: null,
      refresh: queryState.refresh,
    };
  }) as never,
}));

vi.mock(import("./liveViewingRpc"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    issueLiveViewingViewerGrant: queryState.issue,
    startLiveViewingSession: queryState.start,
    grantLiveViewingRunViewer: queryState.grant,
    revokeLiveViewingViewer: queryState.revoke,
    factoryLiveViewingEnvironment: {
      ...actual.factoryLiveViewingEnvironment,
      getProjectSetting: () => ({ __kind: "projectSetting" }) as never,
      getSessionState: () => ({ __kind: "sessionState" }) as never,
    },
  };
});

const PROJECT_ALPHA = ProjectId.make("project-lv-alpha");
const RUN_ALPHA = FactoryRunId.make("run-lv-001");
const SESSION_ALPHA = LiveViewingSessionId.make("lv-session-001");
const GRANT_ALPHA = MediaGrantId.make("lv-grant-001");
const VIEWER_ALPHA = SteeringAuthorId.make("viewer-alpha");
const SOURCE_PRIMARY = CaptureSourceId.make("display-primary-1");
const SOURCE_UNAUTHORIZED = CaptureSourceId.make("window-unapproved-2");
const SAMPLE_SHA = Sha256Hex.make(
  "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
);
const SAMPLE_FRAME_DATA_URL =
  "data:image/svg+xml;utf8,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='64'%20height='36'%3E%3Crect%20width='64'%20height='36'%20fill='%23222'/%3E%3C/svg%3E";

const FIXED_NOW_MS = 1_765_000_030_000;
const FIXED_CAPTURED_AT_MS = 1_765_000_015_000;
const FIXED_EXPIRES_AT_MS = 1_765_000_075_000;

const SAMPLE_ACTIVITY: ReadonlyArray<LiveViewingActivityEntry> = [
  {
    id: "act-1",
    timestampMs: 1_765_000_010_000,
    label: "Executing integration test suite",
    detail: "Running sandbox checks in isolated worker",
    status: "running",
  },
  {
    id: "act-2",
    timestampMs: 1_765_000_020_000,
    label: "Captured verification artifact bundle",
    status: "success",
  },
];

const makeSetting = (enabled: boolean): LiveViewingProjectSetting => ({
  projectId: PROJECT_ALPHA,
  enabled,
  updatedBy: enabled ? SteeringAuthorId.make("owner-alpha") : null,
  updatedAtMs: NonNegativeInt.make(1_765_000_000_000),
});

const makeFrame = (overrides?: Partial<LiveViewingFrameMeta>): LiveViewingFrameMeta => ({
  frameSeq: overrides?.frameSeq ?? NonNegativeInt.make(42),
  contentSha256: overrides?.contentSha256 ?? SAMPLE_SHA,
  capturedAtMs: overrides?.capturedAtMs ?? NonNegativeInt.make(FIXED_CAPTURED_AT_MS),
  receivedAtMs: overrides?.receivedAtMs ?? NonNegativeInt.make(FIXED_CAPTURED_AT_MS + 120),
  captureSourceId: overrides?.captureSourceId ?? SOURCE_PRIMARY,
  mimeType: overrides?.mimeType ?? TrimmedNonEmptyString.make("image/png"),
  byteLength: overrides?.byteLength ?? NonNegativeInt.make(12_800),
  width: overrides?.width ?? PositiveInt.make(1280),
  height: overrides?.height ?? PositiveInt.make(720),
  isFallbackFrame: overrides?.isFallbackFrame ?? false,
  label: overrides?.label ?? null,
});

const makeGrant = (networkPath: LiveViewingNetworkPath, accessToken: string): LiveViewingGrant => ({
  grantId: GRANT_ALPHA,
  projectId: PROJECT_ALPHA,
  runId: RUN_ALPHA,
  viewerId: VIEWER_ALPHA,
  networkPath,
  accessToken: TrimmedNonEmptyString.make(accessToken),
  viewerOnly: true,
  issuedAtMs: NonNegativeInt.make(FIXED_NOW_MS - 15_000),
  expiresAtMs: NonNegativeInt.make(FIXED_EXPIRES_AT_MS),
  revokedAtMs: null,
  usedAtMs: NonNegativeInt.make(FIXED_NOW_MS - 10_000),
});

const makeSession = (
  state: LiveViewingStreamState,
  overrides?: Partial<LiveViewingSessionView>,
): LiveViewingSessionView => ({
  sessionId: overrides?.sessionId ?? SESSION_ALPHA,
  projectId: overrides?.projectId ?? PROJECT_ALPHA,
  runId: overrides?.runId ?? RUN_ALPHA,
  viewerId: overrides?.viewerId ?? VIEWER_ALPHA,
  grantId: overrides?.grantId ?? GRANT_ALPHA,
  networkPath: overrides?.networkPath ?? "local",
  viewerOnly: true,
  state,
  stateLabel: overrides?.stateLabel ?? TrimmedNonEmptyString.make(state),
  authorizedCaptureSourceId: overrides?.authorizedCaptureSourceId ?? SOURCE_PRIMARY,
  pendingCaptureSourceId: overrides?.pendingCaptureSourceId ?? null,
  isFrozen: overrides?.isFrozen ?? state === "frozen_not_updating",
  repeatedFrameCount: overrides?.repeatedFrameCount ?? NonNegativeInt.make(0),
  lastFrame: overrides?.lastFrame === undefined ? makeFrame() : overrides.lastFrame,
  lastChangedFrameAtMs:
    overrides?.lastChangedFrameAtMs === undefined
      ? NonNegativeInt.make(FIXED_CAPTURED_AT_MS)
      : overrides.lastChangedFrameAtMs,
  activityPanelPreserved: true,
  startedAtMs: overrides?.startedAtMs ?? NonNegativeInt.make(1_765_000_000_000),
  updatedAtMs: overrides?.updatedAtMs ?? NonNegativeInt.make(FIXED_NOW_MS),
  endedAtMs: overrides?.endedAtMs ?? null,
  endReason: overrides?.endReason ?? null,
});

describe("LiveViewingViewerPanel (LV-1..LV-5)", () => {
  it("renders off-by-default disabled state with zero active streams and supports enable/disable toggle (LV-5)", async () => {
    const onToggle = vi.fn().mockResolvedValue(undefined);

    await using offScreen = await render(
      <LiveViewingViewerPanel
        projectSetting={makeSetting(false)}
        session={null}
        activityEntries={SAMPLE_ACTIVITY}
        canManageProjectSetting={true}
        onToggleProjectEnabled={onToggle}
      />,
    );

    await expect.element(offScreen.getByTestId("lv-disabled-state")).toBeVisible();
    expect(offScreen.getByTestId("lv-disabled-state").element().textContent).toContain(
      "Live viewing is off for this project",
    );
    expect(offScreen.getByTestId("lv-media-viewport").query()).toBeNull();
    expect(offScreen.getByTestId("lv-live-frame-image").query()).toBeNull();

    await userEvent.click(offScreen.getByTestId("lv-project-toggle"));
    expect(onToggle).toHaveBeenCalledWith(true);

    await using onScreen = await render(
      <LiveViewingViewerPanel
        projectSetting={makeSetting(true)}
        session={makeSession("active")}
        lastFrameDataUrl={SAMPLE_FRAME_DATA_URL}
        activityEntries={SAMPLE_ACTIVITY}
        canManageProjectSetting={true}
        onToggleProjectEnabled={onToggle}
      />,
    );

    await expect.element(onScreen.getByTestId("lv-media-viewport")).toBeVisible();
    await userEvent.click(onScreen.getByTestId("lv-project-toggle"));
    expect(onToggle).toHaveBeenCalledWith(false);
  });

  it("enforces viewer-only badge/viewport, displays local and relayed network paths + grant expiry, and never renders raw accessToken (LV-1, LV-2)", async () => {
    const secretTokenLocal = "lv_secret_local_token_never_render_111";
    const secretTokenRelayed = "lv_secret_relayed_token_never_render_222";
    const onRevokeViewer = vi.fn().mockResolvedValue(undefined);

    await using localScreen = await render(
      <LiveViewingViewerPanel
        projectSetting={makeSetting(true)}
        session={makeSession("active", { networkPath: "local" })}
        grant={makeGrant("local", secretTokenLocal)}
        lastFrameDataUrl={SAMPLE_FRAME_DATA_URL}
        activityEntries={SAMPLE_ACTIVITY}
        canManageProjectSetting={true}
        onRevokeViewer={onRevokeViewer}
        nowMs={FIXED_NOW_MS}
      />,
    );

    await expect.element(localScreen.getByTestId("lv-viewer-only-badge")).toBeVisible();
    expect(localScreen.getByTestId("lv-viewer-only-badge").element().textContent).toContain(
      "Viewer-only",
    );
    expect(localScreen.getByTestId("lv-viewer-only-notice").element().textContent).toContain(
      "cannot send",
    );

    const liveImg = localScreen.getByTestId("lv-live-frame-image").element();
    expect(liveImg.tagName).toBe("IMG");
    expect(liveImg.getAttribute("tabindex")).toBe("-1");

    const localBadge = localScreen.getByTestId("lv-network-path-badge").element();
    expect(localBadge.getAttribute("data-lv-network-path")).toBe("local");
    expect(localBadge.textContent).toContain("Local");

    const expiryText = localScreen.getByTestId("lv-grant-expiry").element().textContent ?? "";
    expect(expiryText).toContain("45s");
    expect(expiryText).toContain(new Date(FIXED_EXPIRES_AT_MS).toISOString());
    expect(localScreen.container.textContent).not.toContain(secretTokenLocal);
    expect(localScreen.container.innerHTML).not.toContain(secretTokenLocal);

    await userEvent.click(localScreen.getByTestId("lv-revoke-viewer-button"));
    expect(onRevokeViewer).toHaveBeenCalledWith(VIEWER_ALPHA);

    await using relayedScreen = await render(
      <LiveViewingViewerPanel
        projectSetting={makeSetting(true)}
        session={makeSession("active", { networkPath: "relayed" })}
        grant={makeGrant("relayed", secretTokenRelayed)}
        lastFrameDataUrl={SAMPLE_FRAME_DATA_URL}
        activityEntries={SAMPLE_ACTIVITY}
        nowMs={FIXED_NOW_MS}
      />,
    );

    const relayedBadge = relayedScreen.getByTestId("lv-network-path-badge").element();
    expect(relayedBadge.getAttribute("data-lv-network-path")).toBe("relayed");
    expect(relayedBadge.textContent).toContain("Relayed");
    expect(relayedScreen.container.textContent).not.toContain(secretTokenRelayed);
    expect(relayedScreen.container.innerHTML).not.toContain(secretTokenRelayed);
  });

  it("renders lost_capture_permission, source_asleep, and reconnecting LV-3 states with accessible roles", async () => {
    await using lostPerm = await render(
      <LiveViewingViewerPanel
        projectSetting={makeSetting(true)}
        session={makeSession("lost_capture_permission")}
        lastFrameDataUrl={SAMPLE_FRAME_DATA_URL}
        activityEntries={SAMPLE_ACTIVITY}
      />,
    );
    const lostPermBanner = lostPerm.getByTestId("lv-state-banner").element();
    expect(lostPermBanner.getAttribute("role")).toBe("alert");
    expect(lostPermBanner.getAttribute("data-lv-state")).toBe("lost_capture_permission");
    expect(lostPerm.getByTestId("lv-state-heading").element().textContent).toContain(
      "Capture permission lost",
    );
    await expect.element(lostPerm.getByTestId("lv-last-frame-fallback")).toBeVisible();
    await expect.element(lostPerm.getByTestId("lv-activity-panel")).toBeVisible();

    await using asleep = await render(
      <LiveViewingViewerPanel
        projectSetting={makeSetting(true)}
        session={makeSession("source_asleep")}
        lastFrameDataUrl={SAMPLE_FRAME_DATA_URL}
        activityEntries={SAMPLE_ACTIVITY}
      />,
    );
    const asleepBanner = asleep.getByTestId("lv-state-banner").element();
    expect(asleepBanner.getAttribute("role")).toBe("alert");
    expect(asleepBanner.getAttribute("data-lv-state")).toBe("source_asleep");
    expect(asleep.getByTestId("lv-state-heading").element().textContent).toContain(
      "Capture host asleep",
    );
    await expect.element(asleep.getByTestId("lv-last-frame-fallback")).toBeVisible();
    await expect.element(asleep.getByTestId("lv-activity-panel")).toBeVisible();

    await using reconnecting = await render(
      <LiveViewingViewerPanel
        projectSetting={makeSetting(true)}
        session={makeSession("reconnecting")}
        lastFrameDataUrl={SAMPLE_FRAME_DATA_URL}
        activityEntries={SAMPLE_ACTIVITY}
      />,
    );
    const reconnectingBanner = reconnecting.getByTestId("lv-state-banner").element();
    expect(reconnectingBanner.getAttribute("role")).toBe("status");
    expect(reconnectingBanner.getAttribute("data-lv-state")).toBe("reconnecting");
    expect(reconnecting.getByTestId("lv-state-heading").element().textContent).toContain(
      "Reconnecting live stream",
    );
  });

  it("stops live frames on source_change_stopped, blocks unauthorized source frames, and triggers Authorize New Source (LV-3)", async () => {
    const onAuthorizeCaptureSource = vi.fn().mockResolvedValue(undefined);

    await using screen = await render(
      <LiveViewingViewerPanel
        projectSetting={makeSetting(true)}
        session={makeSession("source_change_stopped", {
          pendingCaptureSourceId: SOURCE_UNAUTHORIZED,
          lastFrame: makeFrame({ captureSourceId: SOURCE_UNAUTHORIZED }),
        })}
        lastFrameDataUrl={SAMPLE_FRAME_DATA_URL}
        activityEntries={SAMPLE_ACTIVITY}
        canAuthorizeSource={true}
        onAuthorizeCaptureSource={onAuthorizeCaptureSource}
      />,
    );

    const banner = screen.getByTestId("lv-state-banner").element();
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.getAttribute("data-lv-state")).toBe("source_change_stopped");
    expect(screen.getByTestId("lv-pending-source-id").element().textContent).toContain(
      SOURCE_UNAUTHORIZED,
    );
    expect(screen.getByTestId("lv-media-viewport").query()).toBeNull();
    expect(screen.getByTestId("lv-fallback-frame-image").query()).toBeNull();
    await expect.element(screen.getByTestId("lv-last-frame-empty")).toBeVisible();
    await expect.element(screen.getByTestId("lv-activity-panel")).toBeVisible();

    await userEvent.click(screen.getByTestId("lv-authorize-source-button"));
    expect(onAuthorizeCaptureSource).toHaveBeenCalledWith(SESSION_ALPHA, SOURCE_UNAUTHORIZED);
  });

  it("labels frozen_not_updating explicitly as Not updating with lastChangedFrameAtMs and repeatedFrameCount (LV-3)", async () => {
    const lastChangedAt = 1_765_000_005_000;

    await using screen = await render(
      <LiveViewingViewerPanel
        projectSetting={makeSetting(true)}
        session={makeSession("frozen_not_updating", {
          isFrozen: true,
          repeatedFrameCount: NonNegativeInt.make(7),
          lastChangedFrameAtMs: NonNegativeInt.make(lastChangedAt),
        })}
        lastFrameDataUrl={SAMPLE_FRAME_DATA_URL}
        activityEntries={SAMPLE_ACTIVITY}
      />,
    );

    const banner = screen.getByTestId("lv-state-banner").element();
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.getAttribute("data-lv-state")).toBe("frozen_not_updating");
    expect(screen.getByTestId("lv-state-heading").element().textContent).toContain("Not updating");
    expect(screen.getByTestId("lv-repeated-frame-count").element().textContent).toContain("7");
    expect(screen.getByTestId("lv-last-changed-at").element().textContent).toContain(
      new Date(lastChangedAt).toISOString(),
    );
  });

  it("preserves both the last timestamped frame card and activity panel entries on disconnected_fallback and reconnecting (LV-4)", async () => {
    await using dropped = await render(
      <LiveViewingViewerPanel
        projectSetting={makeSetting(true)}
        session={makeSession("disconnected_fallback")}
        lastFrameDataUrl={SAMPLE_FRAME_DATA_URL}
        activityEntries={SAMPLE_ACTIVITY}
      />,
    );

    await expect.element(dropped.getByTestId("lv-last-frame-fallback")).toBeVisible();
    expect(dropped.getByTestId("lv-fallback-badge").element().textContent).toContain("Not live");
    expect(dropped.getByTestId("lv-last-frame-timestamp").element().textContent).toContain(
      new Date(FIXED_CAPTURED_AT_MS).toISOString(),
    );
    expect(dropped.getByTestId("lv-last-frame-seq").element().textContent).toContain("#42");
    expect(dropped.getByTestId("lv-last-frame-sha").element().textContent).toContain(
      SAMPLE_SHA.slice(0, 12),
    );
    expect(dropped.getByTestId("lv-ambient-disclaimer").element().textContent).toContain(
      "never verification proof",
    );
    await expect.element(dropped.getByTestId("lv-fallback-frame-image")).toBeVisible();
    await expect.element(dropped.getByTestId("lv-activity-panel")).toBeVisible();
    await expect.element(dropped.getByTestId("lv-activity-entry-act-1")).toBeVisible();
    await expect.element(dropped.getByTestId("lv-activity-entry-act-2")).toBeVisible();

    await using reconnecting = await render(
      <LiveViewingViewerPanel
        projectSetting={makeSetting(true)}
        session={makeSession("reconnecting")}
        lastFrameDataUrl={SAMPLE_FRAME_DATA_URL}
        activityEntries={SAMPLE_ACTIVITY}
      />,
    );

    await expect.element(reconnecting.getByTestId("lv-last-frame-fallback")).toBeVisible();
    await expect.element(reconnecting.getByTestId("lv-fallback-frame-image")).toBeVisible();
    await expect.element(reconnecting.getByTestId("lv-activity-panel")).toBeVisible();
    await expect.element(reconnecting.getByTestId("lv-activity-entry-act-1")).toBeVisible();
    await expect.element(reconnecting.getByTestId("lv-activity-entry-act-2")).toBeVisible();
  });

  it("clears live playback immediately and displays revocation notice when session is revoked (LV-1)", async () => {
    await using revoked = await render(
      <LiveViewingViewerPanel
        projectSetting={makeSetting(true)}
        session={makeSession("revoked", {
          endedAtMs: NonNegativeInt.make(FIXED_NOW_MS),
          endReason: TrimmedNonEmptyString.make("Viewer access removed by project owner"),
        })}
        lastFrameDataUrl={SAMPLE_FRAME_DATA_URL}
        activityEntries={SAMPLE_ACTIVITY}
      />,
    );

    const banner = revoked.getByTestId("lv-state-banner").element();
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.getAttribute("data-lv-state")).toBe("revoked");
    expect(revoked.getByTestId("lv-state-heading").element().textContent).toContain(
      "Viewer access revoked",
    );
    expect(revoked.getByTestId("lv-revoked-reason").element().textContent).toContain(
      "Viewer access removed by project owner",
    );
    expect(revoked.getByTestId("lv-media-viewport").query()).toBeNull();
    expect(revoked.getByTestId("lv-live-frame-image").query()).toBeNull();
    expect(revoked.getByTestId("lv-last-frame-fallback").query()).toBeNull();
    await expect.element(revoked.getByTestId("lv-activity-panel")).toBeVisible();
  });

  it("gates roles, builds typed HTTP URLs, exports all 8 RPC helpers, and mounts connected Wave 2 wrapper off by default", async () => {
    expect(canManageLiveViewingProject(["pm"])).toBe(false);
    expect(canManageLiveViewingProject(["developer"])).toBe(false);
    expect(canManageLiveViewingProject(["owner"])).toBe(true);
    expect(canManageLiveViewingProject(["operator"])).toBe(true);
    expect(canManageLiveViewingProject(["workflow_admin"])).toBe(true);
    // R2-S4-24: Source authorization and viewer revocation match server OWNER_OR_OPERATOR_ROLES.
    expect(canAuthorizeLiveViewingSource(["owner"])).toBe(true);
    expect(canAuthorizeLiveViewingSource(["operator"])).toBe(true);
    expect(canAuthorizeLiveViewingSource(["workflow_admin"])).toBe(false);
    expect(canAuthorizeLiveViewingSource(undefined)).toBe(false);
    expect(canRevokeLiveViewingViewer(["owner"])).toBe(true);
    expect(canRevokeLiveViewingViewer(["operator"])).toBe(true);
    expect(canRevokeLiveViewingViewer(["workflow_admin"])).toBe(false);
    expect(canRevokeLiveViewingViewer(undefined)).toBe(false);

    expect(liveViewingSessionStreamUrl(SESSION_ALPHA)).toBe(
      `${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/sessions/lv-session-001/stream`,
    );
    expect(liveViewingSessionLastFrameUrl(SESSION_ALPHA, "https://factory.example/")).toBe(
      `https://factory.example${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/sessions/lv-session-001/last-frame`,
    );
    expect(liveViewingSessionStateUrl(SESSION_ALPHA)).toBe(
      `${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/sessions/lv-session-001/state`,
    );
    expect(liveViewingSessionHttpUrls(SESSION_ALPHA)).toEqual({
      stream: `${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/sessions/lv-session-001/stream`,
      lastFrame: `${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/sessions/lv-session-001/last-frame`,
      state: `${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/sessions/lv-session-001/state`,
    });

    expect(typeof factoryLiveViewingEnvironment.getProjectSetting).toBe("function");
    expect(typeof factoryLiveViewingEnvironment.getSessionState).toBe("function");
    expect(typeof setLiveViewingProjectEnabled).toBe("function");
    expect(typeof issueLiveViewingViewerGrant).toBe("function");
    expect(typeof revokeLiveViewingViewer).toBe("function");
    expect(typeof startLiveViewingSession).toBe("function");
    expect(typeof authorizeLiveViewingCaptureSource).toBe("function");
    expect(typeof reportLiveViewingStreamEvent).toBe("function");

    await using connected = await render(
      <LiveViewingViewerPanelConnected
        environmentId={EnvironmentId.make("env:lv-test")}
        projectId={PROJECT_ALPHA}
        runId={RUN_ALPHA}
        activityEntries={SAMPLE_ACTIVITY}
        actorRoles={["owner"]}
      />,
    );

    await expect.element(connected.getByTestId("lv-viewer-panel")).toBeVisible();
    await expect.element(connected.getByTestId("lv-disabled-state")).toBeVisible();
    await expect.element(connected.getByTestId("lv-project-toggle")).toBeVisible();
  });

  it("requires consent and confines viewer changes to the displayed run", async () => {
    queryState.settingData = { setting: makeSetting(true) };
    queryState.grant.mockResolvedValue(AsyncResult.success({}));
    queryState.revoke.mockResolvedValue(AsyncResult.success({ terminatedSessionCount: 1 }));
    try {
      await using screen = await render(
        <LiveViewingViewerPanelConnected
          environmentId={EnvironmentId.make("env:lv-setup")}
          projectId={PROJECT_ALPHA}
          runId={RUN_ALPHA}
          actorRoles={["operator"]}
        />,
      );
      const start = screen.getByTestId("lv-start-watching-button");
      await expect.element(start).toBeDisabled();
      await userEvent.click(screen.getByRole("checkbox"));
      await expect.element(start).toBeEnabled();
      await userEvent.click(screen.getByText("Manage viewers for this run"));
      await userEvent.fill(screen.getByRole("textbox"), " viewer-alpha ");
      const target = { projectId: PROJECT_ALPHA, runId: RUN_ALPHA, viewerId: VIEWER_ALPHA };
      await userEvent.click(screen.getByRole("button", { name: "Allow viewing" }));
      expect(queryState.grant).toHaveBeenCalledWith(expect.anything(), "env:lv-setup", target);
      await userEvent.click(screen.getByRole("button", { name: "Revoke access" }));
      expect(queryState.revoke).toHaveBeenCalledWith(expect.anything(), "env:lv-setup", target);
      await expect.element(screen.getByText(/Sessions ended: 1/)).toBeVisible();
    } finally {
      queryState.settingData = null;
    }
  });

  it.each(["session_ttl_expired", "publisher_stopped", "publisher_timeout"])(
    "requires fresh consent after %s and rejects an expired grant",
    async (reason) => {
      queryState.start.mockClear();
      queryState.settingData = { setting: makeSetting(true) };
      const token = "synthetic-only";
      const grant = makeGrant("local", token);
      queryState.issue
        .mockResolvedValueOnce(
          AsyncResult.success({ grant: { ...grant, usedAtMs: null, expiresAtMs: FIXED_NOW_MS } }),
        )
        .mockResolvedValueOnce(AsyncResult.success({ grant: { ...grant, usedAtMs: null } }));
      queryState.start.mockResolvedValueOnce(
        AsyncResult.success({
          session: makeSession("revoked", {
            lastFrame: null,
            endReason: TrimmedNonEmptyString.make(reason),
          }),
        }),
      );
      try {
        await using screen = await render(
          <LiveViewingViewerPanelConnected
            environmentId={EnvironmentId.make("env:lv-ttl")}
            projectId={PROJECT_ALPHA}
            runId={RUN_ALPHA}
            nowMs={FIXED_NOW_MS}
          />,
        );
        const start = screen.getByTestId("lv-start-watching-button");
        await userEvent.click(screen.getByRole("checkbox"));
        await userEvent.click(start);
        await expect.element(screen.getByText(/no longer valid/)).toBeVisible();
        expect(queryState.start).not.toHaveBeenCalled();
        await expect.element(start).toBeDisabled();
        await userEvent.click(screen.getByRole("checkbox"));
        await userEvent.click(start);
        expect(queryState.start).toHaveBeenCalledTimes(1);
        expect(screen.container.innerHTML).not.toContain(token);
        await userEvent.click(screen.getByRole("button", { name: "Set up new session" }));
        await expect.element(start).toBeDisabled();
      } finally {
        queryState.settingData = null;
      }
    },
  );

  it("opens independent views with distinct consent, closes only the chosen stream, and shares one host panel", async () => {
    const env = EnvironmentId.make("env:lv-grid");
    const second = LiveViewingSessionId.make("lv-session-002");
    const streams = new Map<string, AbortSignal>();
    const leaves: string[] = [];
    queryState.http.mockImplementation(async (environment, path, init) => {
      expect(environment).toBe(env);
      if (path.endsWith("/leave")) {
        expect(init?.method).toBe("POST");
        leaves.push(path);
        return new Response(null, { status: 204 });
      }
      streams.set(path, init!.signal!);
      return new Response(
        new ReadableStream({
          start(controller) {
            init!.signal!.addEventListener("abort", () => controller.close(), { once: true });
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    queryState.settingData = { setting: makeSetting(true) };
    queryState.issue.mockClear();
    for (const sessionId of [SESSION_ALPHA, second]) {
      const grantId = MediaGrantId.make("grant-" + sessionId);
      queryState.issue.mockResolvedValueOnce(
        AsyncResult.success({ grant: { ...makeGrant("local", "synthetic"), grantId } }),
      );
      queryState.start.mockResolvedValueOnce(
        AsyncResult.success({
          session: makeSession("active", { sessionId, grantId, lastFrame: null }),
        }),
      );
    }
    try {
      await using screen = await render(
        <LiveViewingViewerPanelConnected
          environmentId={env}
          projectId={PROJECT_ALPHA}
          runId={RUN_ALPHA}
          nowMs={FIXED_NOW_MS}
          actorRoles={["operator"]}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: "Add view" }));
      await expect.element(screen.getByTestId("lv-project-toggle")).toBeVisible();
      await expect
        .element(screen.getByRole("region", { name: "Share a screen or window" }))
        .toBeVisible();
      await expect.element(screen.getByTestId("lv-activity-panel")).toBeVisible();
      expect(queryState.issue).not.toHaveBeenCalled();
      for (const id of [1, 2]) {
        const tile = screen.getByTestId("lv-tile-" + id);
        const start = tile.getByTestId("lv-start-watching-button");
        await expect.element(start).toBeDisabled();
        await userEvent.click(tile.getByRole("checkbox"));
        await userEvent.click(start);
        await expect.element(tile.getByText(id === 1 ? "sion-001" : "sion-002")).toBeVisible();
      }
      expect(streams.size).toBe(2);
      await userEvent.click(screen.getByRole("button", { name: "Close view 1" }));
      expect(streams.get(liveViewingSessionStreamUrl(SESSION_ALPHA))?.aborted).toBe(true);
      expect(streams.get(liveViewingSessionStreamUrl(second))?.aborted).toBe(false);
      expect(leaves).toEqual([
        FACTORY_LIVE_VIEWING_HTTP_PREFIX + "/sessions/" + SESSION_ALPHA + "/leave",
      ]);
      await expect
        .element(screen.getByTestId("lv-tile-2").getByTestId("lv-project-toggle"))
        .toBeVisible();
      await screen.unmount();
      expect(streams.get(liveViewingSessionStreamUrl(second))?.aborted).toBe(true);
      expect(leaves).toEqual(
        [SESSION_ALPHA, second].map(
          (id) => FACTORY_LIVE_VIEWING_HTTP_PREFIX + "/sessions/" + id + "/leave",
        ),
      );
    } finally {
      queryState.settingData = null;
      queryState.http.mockReset();
    }
  });

  it("limits the grid to four views and discards consent on a run switch", async () => {
    queryState.settingData = { setting: makeSetting(true) };
    queryState.issue.mockClear();
    const panel = (runId: FactoryRunId) => (
      <LiveViewingViewerPanelConnected
        environmentId={EnvironmentId.make("env:lv-limit")}
        projectId={PROJECT_ALPHA}
        runId={runId}
        nowMs={FIXED_NOW_MS}
      />
    );
    try {
      await using screen = await render(panel(RUN_ALPHA));
      const add = screen.getByRole("button", { name: "Add view" });
      for (let index = 0; index < 3; index++) await userEvent.click(add);
      await expect.element(add).toBeDisabled();
      const fourth = screen.getByTestId("lv-tile-4");
      await userEvent.click(fourth.getByRole("checkbox"));
      await expect.element(fourth.getByTestId("lv-start-watching-button")).toBeEnabled();
      await screen.rerender(panel(FactoryRunId.make("run-other")));
      await expect.element(screen.getByTestId("lv-start-watching-button")).toBeDisabled();
      await expect.element(add).toBeEnabled();
      expect(queryState.issue).not.toHaveBeenCalled();
    } finally {
      queryState.settingData = null;
    }
  });

  it("retires a late session when its tile was closed while the grant was being consumed", async () => {
    const started = Promise.withResolvers<{ session: LiveViewingSessionView }>();
    queryState.settingData = { setting: makeSetting(true) };
    queryState.issue.mockResolvedValueOnce(
      AsyncResult.success({ grant: makeGrant("local", "synthetic") }),
    );
    queryState.start
      .mockClear()
      .mockImplementationOnce(async () => AsyncResult.success(await started.promise));
    queryState.http.mockResolvedValueOnce(new Response(null, { status: 503 }));
    try {
      await using screen = await render(
        <LiveViewingViewerPanelConnected
          environmentId={EnvironmentId.make("env:lv-late")}
          projectId={PROJECT_ALPHA}
          runId={RUN_ALPHA}
          nowMs={FIXED_NOW_MS}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: "Add view" }));
      const tile = screen.getByTestId("lv-tile-2");
      await userEvent.click(tile.getByRole("checkbox"));
      await userEvent.click(tile.getByTestId("lv-start-watching-button"));
      expect(queryState.start).toHaveBeenCalledTimes(1);
      await userEvent.click(screen.getByRole("button", { name: "Close view 2" }));
      started.resolve({ session: makeSession("active", { lastFrame: null }) });
      await vi.waitFor(() => expect(queryState.http).toHaveBeenCalledTimes(1));
      expect(queryState.http.mock.calls[0]?.[1]).toBe(
        FACTORY_LIVE_VIEWING_HTTP_PREFIX + "/sessions/" + SESSION_ALPHA + "/leave",
      );
      await expect.element(screen.getByText(/server did not confirm/)).toBeVisible();
      await expect.element(screen.getByTestId("lv-start-watching-button")).toBeDisabled();
    } finally {
      queryState.settingData = null;
      queryState.http.mockReset();
    }
  });

  it("requires fresh consent for relayed viewing and explains the host sharing step", async () => {
    queryState.settingData = { setting: makeSetting(true) };
    queryState.issue.mockResolvedValueOnce(
      AsyncResult.success({ grant: makeGrant("relayed", "test") }),
    );
    queryState.start.mockResolvedValueOnce(
      AsyncResult.success({
        session: makeSession("active", { networkPath: "relayed", lastFrame: null }),
      }),
    );
    queryState.http
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    try {
      await using screen = await render(
        <LiveViewingViewerPanelConnected
          environmentId={EnvironmentId.make("env:lv-setup")}
          projectId={PROJECT_ALPHA}
          runId={RUN_ALPHA}
          nowMs={FIXED_NOW_MS}
        />,
      );
      const start = screen.getByTestId("lv-start-watching-button");
      await userEvent.click(screen.getByRole("checkbox"));
      await userEvent.selectOptions(screen.getByRole("combobox"), "relayed");
      await expect.element(start).toBeDisabled();
      await userEvent.click(screen.getByRole("checkbox"));
      await userEvent.click(start);
      await expect.element(screen.getByText(/Find viewers/)).toBeVisible();
      expect(queryState.issue).toHaveBeenLastCalledWith(expect.anything(), "env:lv-setup", {
        projectId: PROJECT_ALPHA,
        runId: RUN_ALPHA,
        networkPath: "relayed",
      });
    } finally {
      queryState.settingData = null;
      queryState.http.mockReset();
    }
  });

  it("reads authenticated SSE and binary frames, ignores stale responses and clears playback on access loss", async () => {
    const env = EnvironmentId.make("env:lv-sse");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2;
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob((value) => resolve(value!)));
    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    const sha = Sha256Hex.make(
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    );
    const frame = (seq: number, capturedAtMs = FIXED_CAPTURED_AT_MS) =>
      makeSession("active", {
        lastFrame: makeFrame({
          frameSeq: NonNegativeInt.make(seq),
          capturedAtMs: NonNegativeInt.make(capturedAtMs),
          contentSha256: sha,
          width: PositiveInt.make(2),
          height: PositiveInt.make(2),
          byteLength: NonNegativeInt.make(blob.size),
        }),
      });
    const late = Promise.withResolvers<Response>();
    const stalled = Promise.withResolvers<Response>();
    const downloading = Promise.withResolvers<void>();
    let disconnected = true;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let streamSignal!: AbortSignal;
    let lateSignal!: AbortSignal;
    const emit = (event: string, session?: LiveViewingSessionView) => {
      const bytes = new TextEncoder().encode(
        `event: ${event}\r\ndata: ${JSON.stringify({ session })}\r\n\r\n`,
      );
      stream.enqueue(bytes.slice(0, 7));
      stream.enqueue(bytes.slice(7));
    };
    queryState.http.mockImplementation(async (id, path, init) => {
      expect(id).toBe(env);
      if (path === liveViewingSessionStreamUrl(SESSION_ALPHA)) {
        streamSignal = init!.signal!;
        return new Response(
          new ReadableStream({
            start(controller) {
              stream = controller;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      expect(path).toContain("format=binary");
      if (path.includes("seq=1")) {
        lateSignal = init!.signal!;
        return late.promise;
      }
      if (path.includes("seq=3"))
        return new Response("bad bytes", { headers: { "content-type": "image/png" } });
      if (path.includes("seq=5")) {
        downloading.resolve();
        return stalled.promise;
      }
      if (disconnected && path.includes("seq=7")) throw new TypeError("disconnected");
      return new Response(blob);
    });
    queryState.settingData = { setting: makeSetting(true) };
    queryState.sessionData = { session: frame(1) };
    const revoked = vi.spyOn(URL, "revokeObjectURL");
    try {
      const panel = (nowMs: number) => (
        <LiveViewingViewerPanelConnected
          environmentId={env}
          projectId={PROJECT_ALPHA}
          runId={RUN_ALPHA}
          sessionId={SESSION_ALPHA}
          nowMs={nowMs}
        />
      );
      await using screen = await render(panel(FIXED_NOW_MS));
      await vi.waitFor(() => expect(lateSignal).toBeDefined());
      emit("frame", makeSession("active", { runId: FactoryRunId.make("other-run") }));
      emit("frame", makeSession("active", { authorizedCaptureSourceId: SOURCE_UNAUTHORIZED }));
      emit("frame", frame(2));
      const image = screen.getByTestId("lv-live-frame-image");
      await expect.element(image).toHaveAttribute("src", expect.stringMatching(/^blob:/));
      const url = image.element().getAttribute("src");
      expect(lateSignal.aborted).toBe(true);
      late.resolve(new Response(null, { status: 403 }));
      emit("frame", frame(3));
      await expect.element(screen.getByText(/Could not verify this frame/)).toBeVisible();
      expect(revoked).toHaveBeenCalledWith(url);
      expect(screen.container.querySelector("img")).toBeNull();
      emit("frame", frame(4));
      await expect.element(image).toBeVisible();
      emit("frame", frame(5, FIXED_NOW_MS));
      await downloading.promise;
      await screen.rerender(panel(FIXED_CAPTURED_AT_MS + 30_000));
      expect(screen.getByTestId("lv-state-banner").element().getAttribute("data-lv-state")).toBe(
        "disconnected_fallback",
      );
      expect(screen.getByTestId("lv-last-frame-seq").element().textContent).toContain("#4");
      stalled.resolve(new Response(blob));
      await expect.element(image).toBeVisible();
      queryState.sessionData = { session: frame(6, FIXED_NOW_MS + 1) };
      await screen.rerender(panel(FIXED_CAPTURED_AT_MS + 30_001));
      expect(queryState.http.mock.calls.at(-1)?.[1]).toContain("seq=6");
      await expect.element(screen.getByText(/Frame #6 /)).toBeVisible();
      const verified = image.element().getAttribute("src");
      queryState.sessionData = {
        session: makeSession("disconnected_fallback", {
          updatedAtMs: NonNegativeInt.make(FIXED_NOW_MS + 2),
          lastFrame: frame(7, FIXED_NOW_MS + 2).lastFrame,
        }),
      };
      await screen.rerender(panel(FIXED_CAPTURED_AT_MS + 30_002));
      expect(screen.getByTestId("lv-last-frame-seq").element().textContent).toContain("#6");
      expect(screen.getByTestId("lv-fallback-frame-image").element().getAttribute("src")).toBe(
        verified,
      );
      disconnected = false;
      queryState.sessionData = {
        session: {
          ...frame(7, FIXED_NOW_MS + 2),
          updatedAtMs: NonNegativeInt.make(FIXED_NOW_MS + 3),
        },
      };
      await screen.rerender(panel(FIXED_CAPTURED_AT_MS + 30_003));
      expect(queryState.http.mock.calls.filter(([, path]) => path.includes("seq=7"))).toHaveLength(
        2,
      );
      await expect.element(screen.getByText(/Frame #7 /)).toBeVisible();
      emit("access_lost");
      await expect.element(screen.getByText(/Playback is hidden/)).toBeVisible();
      expect(screen.container.querySelector("img")).toBeNull();
      expect(streamSignal.aborted).toBe(true);
    } finally {
      revoked.mockRestore();
      queryState.http.mockReset();
      queryState.settingData = null;
      queryState.sessionData = null;
    }
  });

  it("falls back after stream failures, reconnects and rejects events after termination", async () => {
    const initial = makeSession("active", { lastFrame: null });
    queryState.settingData = { setting: makeSetting(true) };
    queryState.sessionData = { session: initial };
    queryState.refresh.mockClear();
    queryState.http.mockRejectedValue(new Error("offline"));
    try {
      await using screen = await render(
        <LiveViewingViewerPanelConnected
          environmentId={EnvironmentId.make("env:lv-reconnect")}
          projectId={PROJECT_ALPHA}
          runId={RUN_ALPHA}
          sessionId={SESSION_ALPHA}
          nowMs={FIXED_NOW_MS}
        />,
      );
      await expect
        .element(screen.getByTestId("lv-state-banner"))
        .toHaveAttribute("data-lv-state", "reconnecting");
      await vi.waitFor(() => expect(queryState.refresh).toHaveBeenCalledTimes(3), {
        timeout: 5000,
      });
      await expect
        .element(screen.getByTestId("lv-state-banner"))
        .toHaveAttribute("data-lv-state", "disconnected_fallback");
      const revoked = makeSession("revoked", {
        lastFrame: null,
        endReason: TrimmedNonEmptyString.make("session_ttl_expired"),
      });
      queryState.http.mockResolvedValueOnce(
        new Response(
          [revoked, initial]
            .map((session) => `event: ${session.state}\ndata: ${JSON.stringify({ session })}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        ),
      );
      await userEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      await expect
        .element(screen.getByTestId("lv-state-heading"))
        .toHaveTextContent("Viewing session expired");
      expect(queryState.http.mock.calls.at(-1)?.[2]?.signal?.aborted).toBe(true);
      expect(screen.container.querySelector("img")).toBeNull();
    } finally {
      queryState.http.mockReset();
      queryState.settingData = null;
      queryState.sessionData = null;
    }
  });

  it.each(["stream", "last-frame"])("hides playback on a denied %s request", async (endpoint) => {
    queryState.settingData = { setting: makeSetting(true) };
    queryState.sessionData = { session: makeSession("active") };
    const requests: AbortSignal[] = [];
    queryState.http.mockImplementation(async (_, path, init) => {
      requests.push(init!.signal!);
      if (path.includes("/" + endpoint)) return new Response(null, { status: 403 });
      return new Promise<Response>((_, reject) =>
        init!.signal!.addEventListener("abort", () => reject(new Error("Aborted"))),
      );
    });
    try {
      await using screen = await render(
        <LiveViewingViewerPanelConnected
          environmentId={EnvironmentId.make("env:lv-denied")}
          projectId={PROJECT_ALPHA}
          runId={RUN_ALPHA}
          sessionId={SESSION_ALPHA}
          nowMs={FIXED_NOW_MS}
        />,
      );
      await expect.element(screen.getByText(/Playback is hidden/)).toBeVisible();
      expect(screen.container.querySelector("img")).toBeNull();
      await vi.waitFor(() => expect(requests.every((signal) => signal.aborted)).toBe(true));
    } finally {
      queryState.http.mockReset();
      queryState.settingData = null;
      queryState.sessionData = null;
    }
  });
});
