import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_LIVE_VIEWING_HTTP_PREFIX,
  FACTORY_LIVE_VIEWING_WS_METHODS,
  type FactoryLiveViewingAuthorizeCaptureSourceInput,
  type FactoryLiveViewingIssueViewerGrantInput,
  type FactoryLiveViewingGrantRunViewerInput,
  type FactoryLiveViewingReportStreamEventInput,
  type FactoryLiveViewingRevokeViewerInput,
  type FactoryLiveViewingSetProjectEnabledInput,
  type FactoryLiveViewingStartSessionInput,
  type LiveViewingSessionId,
} from "@t3tools/contracts/factoryLiveViewing";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../../connection/runtime";

const liveViewingLabel = (name: string) => `environment-data:factory:live-viewing-${name}`;

/** Typed WS RPC queries and commands for all 9 `FACTORY_LIVE_VIEWING_WS_METHODS`. */
export const factoryLiveViewingEnvironment = {
  getProjectSetting: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: liveViewingLabel("get-project-setting"),
    tag: FACTORY_LIVE_VIEWING_WS_METHODS.getProjectSetting,
  }),
  getSessionState: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: liveViewingLabel("get-session-state"),
    tag: FACTORY_LIVE_VIEWING_WS_METHODS.getSessionState,
  }),
  setProjectEnabled: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: liveViewingLabel("set-project-enabled"),
    tag: FACTORY_LIVE_VIEWING_WS_METHODS.setProjectEnabled,
  }),
  grantRunViewer: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: liveViewingLabel("grant-run-viewer"),
    tag: FACTORY_LIVE_VIEWING_WS_METHODS.grantRunViewer,
  }),
  issueViewerGrant: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: liveViewingLabel("issue-viewer-grant"),
    tag: FACTORY_LIVE_VIEWING_WS_METHODS.issueViewerGrant,
  }),
  revokeViewer: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: liveViewingLabel("revoke-viewer"),
    tag: FACTORY_LIVE_VIEWING_WS_METHODS.revokeViewer,
  }),
  startSession: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: liveViewingLabel("start-session"),
    tag: FACTORY_LIVE_VIEWING_WS_METHODS.startSession,
  }),
  authorizeCaptureSource: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: liveViewingLabel("authorize-capture-source"),
    tag: FACTORY_LIVE_VIEWING_WS_METHODS.authorizeCaptureSource,
  }),
  reportStreamEvent: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: liveViewingLabel("report-stream-event"),
    tag: FACTORY_LIVE_VIEWING_WS_METHODS.reportStreamEvent,
  }),
};

export const setLiveViewingProjectEnabled = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryLiveViewingSetProjectEnabledInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryLiveViewingEnvironment.setProjectEnabled,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const grantLiveViewingRunViewer = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryLiveViewingGrantRunViewerInput,
) =>
  runAtomCommand(
    registry,
    factoryLiveViewingEnvironment.grantRunViewer,
    { environmentId, input },
    { reportFailure: false },
  );

export const issueLiveViewingViewerGrant = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryLiveViewingIssueViewerGrantInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryLiveViewingEnvironment.issueViewerGrant,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const revokeLiveViewingViewer = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryLiveViewingRevokeViewerInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryLiveViewingEnvironment.revokeViewer,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const startLiveViewingSession = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryLiveViewingStartSessionInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryLiveViewingEnvironment.startSession,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const authorizeLiveViewingCaptureSource = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryLiveViewingAuthorizeCaptureSourceInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryLiveViewingEnvironment.authorizeCaptureSource,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const reportLiveViewingStreamEvent = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryLiveViewingReportStreamEventInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryLiveViewingEnvironment.reportStreamEvent,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

function normalizeBaseUrl(baseUrl: string | undefined): string {
  if (!baseUrl) return "";
  return baseUrl.replace(/\/+$/, "");
}

function liveViewingSessionBasePath(sessionId: LiveViewingSessionId, baseUrl?: string): string {
  return `${normalizeBaseUrl(baseUrl)}${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/sessions/${encodeURIComponent(sessionId)}`;
}

/** HTTP stream endpoint: `/api/factory/live-viewing/sessions/:sessionId/stream`. */
export function liveViewingSessionStreamUrl(
  sessionId: LiveViewingSessionId,
  baseUrl?: string,
): string {
  return `${liveViewingSessionBasePath(sessionId, baseUrl)}/stream`;
}

/** HTTP fallback last-frame endpoint: `/api/factory/live-viewing/sessions/:sessionId/last-frame`. */
export function liveViewingSessionLastFrameUrl(
  sessionId: LiveViewingSessionId,
  baseUrl?: string,
): string {
  return `${liveViewingSessionBasePath(sessionId, baseUrl)}/last-frame`;
}

/** HTTP session state endpoint: `/api/factory/live-viewing/sessions/:sessionId/state`. */
export function liveViewingSessionStateUrl(
  sessionId: LiveViewingSessionId,
  baseUrl?: string,
): string {
  return `${liveViewingSessionBasePath(sessionId, baseUrl)}/state`;
}

export interface LiveViewingSessionHttpUrls {
  readonly stream: string;
  readonly lastFrame: string;
  readonly state: string;
}

/** Returns all three session HTTP endpoints under `FACTORY_LIVE_VIEWING_HTTP_PREFIX`. */
export function liveViewingSessionHttpUrls(
  sessionId: LiveViewingSessionId,
  baseUrl?: string,
): LiveViewingSessionHttpUrls {
  return {
    stream: liveViewingSessionStreamUrl(sessionId, baseUrl),
    lastFrame: liveViewingSessionLastFrameUrl(sessionId, baseUrl),
    state: liveViewingSessionStateUrl(sessionId, baseUrl),
  };
}
