import {
  CaptureSourceId,
  EnvironmentId,
  FACTORY_LIVE_VIEWING_HTTP_PREFIX,
  FactoryRunId,
  type LiveViewingFrameMeta,
  type LiveViewingGrant,
  type LiveViewingNetworkPath,
  type LiveViewingProjectSetting,
  LiveViewingSessionId,
  type LiveViewingSessionView,
  type LiveViewingStreamState,
  MediaGrantId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  Sha256Hex,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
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
  settingData: null as { readonly setting: LiveViewingProjectSetting } | null,
  sessionData: null as { readonly session: LiveViewingSessionView } | null,
  refresh: vi.fn(),
}));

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

  it("subscribes to SSE stream in LiveViewingViewerPanelConnected, updates frame image on SSE frame events, and closes EventSource on unmount (S4-11)", async () => {
    type Listener = (event: Event) => void;
    const createdSources: Array<{
      readonly url: string;
      readonly close: ReturnType<typeof vi.fn>;
      readonly emit: (eventName: string, payload: unknown) => void;
    }> = [];

    class FakeEventSource {
      readonly url: string;
      readonly close = vi.fn();
      private readonly listeners = new Map<string, Set<Listener>>();

      constructor(url: string | URL) {
        this.url = String(url);
        createdSources.push({
          url: this.url,
          close: this.close,
          emit: (eventName, payload) => {
            const set = this.listeners.get(eventName);
            if (!set) return;
            const message = new MessageEvent(eventName, { data: JSON.stringify(payload) });
            for (const listener of set) {
              listener(message);
            }
          },
        });
      }

      addEventListener(type: string, listener: Listener) {
        const set = this.listeners.get(type) ?? new Set<Listener>();
        set.add(listener);
        this.listeners.set(type, set);
      }

      removeEventListener(type: string, listener: Listener) {
        this.listeners.get(type)?.delete(listener);
      }
    }

    const eventSourceSpy = vi
      .spyOn(window, "EventSource")
      .mockImplementation(FakeEventSource as never);

    try {
      const initialSession = makeSession("active", {
        lastFrame: makeFrame({
          frameSeq: NonNegativeInt.make(1),
          contentSha256: Sha256Hex.make("1".repeat(64)),
        }),
      });
      queryState.settingData = { setting: makeSetting(true) };
      queryState.sessionData = { session: initialSession };

      const secondSha = Sha256Hex.make("2".repeat(64));
      const updatedSession = makeSession("active", {
        lastFrame: makeFrame({
          frameSeq: NonNegativeInt.make(2),
          contentSha256: secondSha,
        }),
      });

      const rendered = await render(
        <LiveViewingViewerPanelConnected
          environmentId={EnvironmentId.make("env:lv-sse")}
          projectId={PROJECT_ALPHA}
          runId={RUN_ALPHA}
          sessionId={SESSION_ALPHA}
          activityEntries={SAMPLE_ACTIVITY}
          actorRoles={["owner"]}
          baseUrl="https://factory.example"
        />,
      );

      await vi.waitFor(() => expect(createdSources).toHaveLength(1));
      const source = createdSources[0]!;
      expect(source.url).toBe(
        liveViewingSessionStreamUrl(SESSION_ALPHA, "https://factory.example"),
      );

      const imgBefore = rendered.getByTestId("lv-live-frame-image").element().getAttribute("src");
      expect(imgBefore).toContain("seq=1");

      // Push a second SSE frame event and verify <img> src updates live.
      source.emit("frame", {
        kind: "frame",
        occurredAtMs: FIXED_NOW_MS + 500,
        detail: null,
        session: updatedSession,
      });

      await vi.waitFor(() => {
        const imgAfter = rendered.getByTestId("lv-live-frame-image").element().getAttribute("src");
        expect(imgAfter).toContain("seq=2");
        expect(imgAfter).not.toBe(imgBefore);
      });

      expect(source.close).not.toHaveBeenCalled();

      // R2-S4-12: SSE error transitions to reconnecting, refreshes getSessionState, and falls back after 3 errors.
      queryState.refresh.mockReset();
      source.emit("error", {});
      await expect
        .element(rendered.getByTestId("lv-state-banner"))
        .toHaveAttribute("data-lv-state", "reconnecting");
      expect(queryState.refresh).toHaveBeenCalledTimes(1);

      source.emit("error", {});
      source.emit("error", {});
      await expect
        .element(rendered.getByTestId("lv-state-banner"))
        .toHaveAttribute("data-lv-state", "disconnected_fallback");
      expect(source.close).toHaveBeenCalledTimes(1);

      await rendered.unmount();
    } finally {
      eventSourceSpy.mockRestore();
      queryState.settingData = null;
      queryState.sessionData = null;
    }
  });
});
