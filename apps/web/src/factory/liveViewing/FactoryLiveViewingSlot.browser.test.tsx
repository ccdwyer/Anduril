import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRunId, FactoryRequestId } from "@t3tools/contracts/factory";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  CaptureSourceId,
  type LiveViewingFrameMeta,
  type LiveViewingProjectSetting,
  LiveViewingSessionId,
  type LiveViewingSessionView,
  MediaGrantId,
} from "@t3tools/contracts/factoryLiveViewing";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { FactoryLiveViewingSlot } from "./FactoryLiveViewingSlot";
import type { LiveViewingActivityEntry } from "./ui/LiveViewingViewerPanel";

const queryState = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    totalCalls: 0,
    settingQueryCalls: 0,
    sessionQueryCalls: 0,
    settingData: null as { readonly setting: LiveViewingProjectSetting } | null,
    sessionData: null as { readonly session: LiveViewingSessionView } | null,
    refreshCalls: 0,
    notify: () => {
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

const http = vi.hoisted(() => vi.fn<typeof import("./ui/liveViewingHttp").fetchLiveViewing>());
vi.mock(import("./ui/liveViewingHttp"), () => ({ fetchLiveViewing: http }));

const rpcMocks = vi.hoisted(() => ({
  setLiveViewingProjectEnabled: vi.fn(),
  authorizeLiveViewingCaptureSource: vi.fn(),
  revokeLiveViewingViewer: vi.fn(),
}));

vi.mock(import("../../state/query"), async (original) => {
  const React = await import("react");
  return {
    ...(await original()),
    useEnvironmentQuery: ((atom: { readonly __kind?: string } | null) => {
      const [, setTick] = React.useState(0);
      React.useEffect(() => queryState.subscribe(() => setTick((n) => n + 1)), []);

      if (atom !== null) {
        queryState.totalCalls += 1;
        if (atom.__kind === "projectSetting") {
          queryState.settingQueryCalls += 1;
        } else if (atom.__kind === "sessionState") {
          queryState.sessionQueryCalls += 1;
        }
      }

      const refresh = () => {
        queryState.refreshCalls += 1;
        queryState.notify();
      };

      if (atom?.__kind === "projectSetting") {
        return {
          data: queryState.settingData,
          failure: null,
          error: null,
          refresh,
        };
      }
      if (atom?.__kind === "sessionState") {
        return {
          data: queryState.sessionData,
          failure: null,
          error: null,
          refresh,
        };
      }
      return {
        data: null,
        failure: null,
        error: null,
        refresh,
      };
    }) as never,
  };
});

vi.mock(import("./ui/liveViewingRpc"), async (original) => ({
  ...(await original()),
  factoryLiveViewingEnvironment: {
    getProjectSetting: () => ({ __kind: "projectSetting" }) as never,
    getSessionState: () => ({ __kind: "sessionState" }) as never,
  } as never,
  setLiveViewingProjectEnabled: rpcMocks.setLiveViewingProjectEnabled as never,
  authorizeLiveViewingCaptureSource: rpcMocks.authorizeLiveViewingCaptureSource as never,
  revokeLiveViewingViewer: rpcMocks.revokeLiveViewingViewer as never,
}));

const ENV_ID = EnvironmentId.make("env:lv-slot");
const PROJECT_ID = ProjectId.make("project-lv-slot");
const RUN_ID = FactoryRunId.make("run-lv-slot-1");
const SESSION_ID = LiveViewingSessionId.make("lv-session-slot-1");
const GRANT_ID = MediaGrantId.make("lv-grant-slot-1");
const OWNER_ID = SteeringAuthorId.make("owner-slot");
const VIEWER_ID = SteeringAuthorId.make("viewer-slot");
const SOURCE_ID = CaptureSourceId.make("display:primary");
const FRAME_SHA = Sha256Hex.make(
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
);

const SAMPLE_FRAME: LiveViewingFrameMeta = {
  frameSeq: NonNegativeInt.make(7),
  contentSha256: FRAME_SHA,
  capturedAtMs: NonNegativeInt.make(1_765_000_015_000),
  receivedAtMs: NonNegativeInt.make(1_765_000_015_080),
  captureSourceId: SOURCE_ID,
  mimeType: TrimmedNonEmptyString.make("image/jpeg"),
  byteLength: NonNegativeInt.make(4_096),
  width: PositiveInt.make(1280),
  height: PositiveInt.make(720),
  isFallbackFrame: false,
  label: null,
};

const SAMPLE_ACTIVITY: ReadonlyArray<LiveViewingActivityEntry> = [
  {
    id: "slot-act-1",
    timestampMs: 1_765_000_010_000,
    label: "Running verifier checks",
    detail: "Sandbox step in progress",
    status: "running",
  },
];

const makeSession = (
  state: LiveViewingSessionView["state"],
  overrides?: Partial<LiveViewingSessionView>,
): LiveViewingSessionView => ({
  sessionId: SESSION_ID,
  projectId: PROJECT_ID,
  runId: RUN_ID,
  viewerId: VIEWER_ID,
  grantId: GRANT_ID,
  viewerOnly: true,
  networkPath: "relayed",
  state,
  stateLabel:
    state === "active"
      ? TrimmedNonEmptyString.make("Live")
      : TrimmedNonEmptyString.make("Disconnected (showing last frame)"),
  authorizedCaptureSourceId: SOURCE_ID,
  pendingCaptureSourceId: null,
  lastFrame: SAMPLE_FRAME,
  lastChangedFrameAtMs: NonNegativeInt.make(1_765_000_015_000),
  repeatedFrameCount: NonNegativeInt.make(0),
  isFrozen: false,
  activityPanelPreserved: true,
  startedAtMs: NonNegativeInt.make(1_765_000_005_000),
  updatedAtMs: NonNegativeInt.make(1_765_000_015_080),
  endedAtMs: null,
  endReason: null,
  ...overrides,
});

const resetState = () => {
  queryState.totalCalls = 0;
  queryState.settingQueryCalls = 0;
  queryState.sessionQueryCalls = 0;
  queryState.settingData = null;
  queryState.sessionData = null;
  queryState.refreshCalls = 0;
  rpcMocks.setLiveViewingProjectEnabled.mockReset();
  rpcMocks.authorizeLiveViewingCaptureSource.mockReset();
  rpcMocks.revokeLiveViewingViewer.mockReset();
};

describe("FactoryLiveViewingSlot (Wave 2 integration)", () => {
  it("does not treat a chat ID as a run when correlation has not been established", async () => {
    resetState();
    await using screen = await render(
      <FactoryLiveViewingSlot
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        requestId={FactoryRequestId.make("root-chat")}
        defaultOpen
      />,
    );
    await expect
      .element(screen.getByTestId("factory-live-viewing-body"))
      .toHaveTextContent("No linked workflow run is available for this request.");
    expect(queryState.settingQueryCalls).toBe(0);
  });

  it("stays collapsed with zero RPC queries on mount and opens to LV-5 off-by-default state", async () => {
    resetState();
    await using screen = await render(
      <FactoryLiveViewingSlot
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        sessionId={SESSION_ID}
        activityEntries={SAMPLE_ACTIVITY}
      />,
    );

    await expect.element(screen.getByTestId("factory-live-viewing-slot")).toBeVisible();
    expect(screen.container.querySelector('[data-testid="factory-live-viewing-body"]')).toBeNull();
    expect(queryState.totalCalls).toBe(0);
    expect(queryState.settingQueryCalls).toBe(0);
    expect(queryState.sessionQueryCalls).toBe(0);

    // Expanding loads project setting only; off by default means zero session-state queries.
    await userEvent.click(screen.getByTestId("factory-live-viewing-toggle"));
    await expect.element(screen.getByTestId("factory-live-viewing-body")).toBeVisible();
    await expect.element(screen.getByTestId("lv-viewer-panel")).toBeVisible();
    await expect.element(screen.getByTestId("lv-disabled-state")).toBeVisible();
    await expect
      .element(screen.getByTestId("lv-project-status-badge"))
      .toHaveTextContent("Off by default");
    expect(queryState.settingQueryCalls).toBeGreaterThan(0);
    expect(queryState.sessionQueryCalls).toBe(0);
  });

  it("toggles project enablement via live RPC and renders active viewer and LV-4 fallback panels", async () => {
    const canvas = new OffscreenCanvas(SAMPLE_FRAME.width, SAMPLE_FRAME.height);
    canvas.getContext("2d")?.fillRect(0, 0, 1280, 720);
    const image = await canvas.convertToBlob({ type: "image/jpeg" });
    const hash = await crypto.subtle.digest("SHA-256", await image.arrayBuffer());
    const frame = {
      ...SAMPLE_FRAME,
      byteLength: NonNegativeInt.make(image.size),
      contentSha256: Sha256Hex.make(
        Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join(""),
      ),
    };
    http.mockImplementation(async (_, path, init) => {
      if (path.includes("/last-frame")) return new Response(image);
      return new Response(
        new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    try {
      resetState();
      queryState.settingData = {
        setting: {
          projectId: PROJECT_ID,
          enabled: false,
          updatedBy: null,
          updatedAtMs: NonNegativeInt.make(0),
        },
      };
      queryState.sessionData = {
        session: makeSession("active", { lastFrame: frame }),
      };

      rpcMocks.setLiveViewingProjectEnabled.mockImplementation(async () => {
        queryState.settingData = {
          setting: {
            projectId: PROJECT_ID,
            enabled: true,
            updatedBy: OWNER_ID,
            updatedAtMs: NonNegativeInt.make(1_765_000_020_000),
          },
        };
        return AsyncResult.success({
          setting: queryState.settingData.setting,
          terminatedSessionCount: 0,
        });
      });

      await using screen = await render(
        <FactoryLiveViewingSlot
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          runId={RUN_ID}
          sessionId={SESSION_ID}
          actorRoles={["owner"]}
          activityEntries={SAMPLE_ACTIVITY}
          nowMs={frame.receivedAtMs}
        />,
      );

      // Zero RPC calls while collapsed.
      expect(queryState.totalCalls).toBe(0);

      // Expand slot and enable live viewing for this project.
      await userEvent.click(screen.getByTestId("factory-live-viewing-toggle"));
      await expect.element(screen.getByTestId("lv-disabled-state")).toBeVisible();
      await userEvent.click(screen.getByTestId("lv-project-toggle"));

      await vi.waitFor(() =>
        expect(rpcMocks.setLiveViewingProjectEnabled).toHaveBeenCalledTimes(1),
      );
      await expect
        .element(screen.getByTestId("lv-project-status-badge"))
        .toHaveTextContent("Enabled for project");
      await expect.element(screen.getByTestId("lv-media-viewport")).toBeVisible();
      await expect
        .element(screen.getByTestId("lv-network-path-badge"))
        .toHaveTextContent("Relayed (relayed)");
      await expect.element(screen.getByTestId("lv-activity-panel")).toBeVisible();
      expect(queryState.sessionQueryCalls).toBeGreaterThan(0);

      await expect.element(screen.getByTestId("lv-live-frame-image")).toBeVisible();
      // Simulate stream drop into LV-4 disconnected_fallback and verify last timestamped frame + activity panel.
      queryState.sessionData = {
        session: makeSession("disconnected_fallback", {
          lastFrame: {
            ...frame,
            isFallbackFrame: true,
          },
        }),
      };
      queryState.notify();

      await expect.element(screen.getByTestId("lv-last-frame-fallback")).toBeVisible();
      await expect
        .element(screen.getByTestId("lv-fallback-badge"))
        .toHaveTextContent("Fallback · Not live");
      await expect.element(screen.getByTestId("lv-last-frame-timestamp")).toBeVisible();
      await expect.element(screen.getByTestId("lv-fallback-frame-image")).toBeVisible();
      await expect.element(screen.getByTestId("lv-activity-panel")).toBeVisible();
      await expect.element(screen.getByTestId("lv-activity-entry-slot-act-1")).toBeVisible();
    } finally {
      http.mockReset();
    }
  });
});
