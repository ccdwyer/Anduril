import {
  type FactoryLiveViewingAuthorizeCaptureSourceInput,
  type FactoryLiveViewingAuthorizeCaptureSourceResult,
  FactoryLiveViewingError,
  type FactoryLiveViewingGetProjectSettingInput,
  type FactoryLiveViewingGetProjectSettingResult,
  type FactoryLiveViewingGetSessionStateInput,
  type FactoryLiveViewingGetSessionStateResult,
  type FactoryLiveViewingGrantRunViewerInput,
  type FactoryLiveViewingGrantRunViewerResult,
  type FactoryLiveViewingIssueViewerGrantInput,
  type FactoryLiveViewingIssueViewerGrantResult,
  type FactoryLiveViewingReportStreamEventInput,
  type FactoryLiveViewingReportStreamEventResult,
  type FactoryLiveViewingRevokeViewerInput,
  type FactoryLiveViewingRevokeViewerResult,
  type FactoryLiveViewingSetProjectEnabledInput,
  type FactoryLiveViewingSetProjectEnabledResult,
  type FactoryLiveViewingStartSessionInput,
  type FactoryLiveViewingStartSessionResult,
} from "@t3tools/contracts/factoryLiveViewing";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import type { AuthenticatedSession } from "../../../auth/EnvironmentAuth.ts";

// Paired browsers share a credential class but have distinct per-session principal bindings.
export type LiveViewingRpcSession = Pick<AuthenticatedSession, "scopes" | "subject"> &
  Partial<Pick<AuthenticatedSession, "sessionId">>;

/**
 * Single WS RPC gateway for all 8 Optional Release · Live Viewing methods (`factory.liveViewing.*`),
 * routed from `apps/server/src/ws.ts` via the disjoint `FactoryLiveViewingWsRpcGroup`.
 */
export class LiveViewingRpcGateway extends Context.Service<
  LiveViewingRpcGateway,
  {
    readonly getProjectSetting: (
      input: FactoryLiveViewingGetProjectSettingInput,
      session: LiveViewingRpcSession,
    ) => Effect.Effect<FactoryLiveViewingGetProjectSettingResult, FactoryLiveViewingError>;
    readonly setProjectEnabled: (
      input: FactoryLiveViewingSetProjectEnabledInput,
      session: LiveViewingRpcSession,
    ) => Effect.Effect<FactoryLiveViewingSetProjectEnabledResult, FactoryLiveViewingError>;
    readonly grantRunViewer: (
      input: FactoryLiveViewingGrantRunViewerInput,
      session: LiveViewingRpcSession,
    ) => Effect.Effect<FactoryLiveViewingGrantRunViewerResult, FactoryLiveViewingError>;
    readonly issueViewerGrant: (
      input: FactoryLiveViewingIssueViewerGrantInput,
      session: LiveViewingRpcSession,
    ) => Effect.Effect<FactoryLiveViewingIssueViewerGrantResult, FactoryLiveViewingError>;
    readonly revokeViewer: (
      input: FactoryLiveViewingRevokeViewerInput,
      session: LiveViewingRpcSession,
    ) => Effect.Effect<FactoryLiveViewingRevokeViewerResult, FactoryLiveViewingError>;
    readonly startSession: (
      input: FactoryLiveViewingStartSessionInput,
      session: LiveViewingRpcSession,
    ) => Effect.Effect<FactoryLiveViewingStartSessionResult, FactoryLiveViewingError>;
    readonly authorizeCaptureSource: (
      input: FactoryLiveViewingAuthorizeCaptureSourceInput,
      session: LiveViewingRpcSession,
    ) => Effect.Effect<FactoryLiveViewingAuthorizeCaptureSourceResult, FactoryLiveViewingError>;
    readonly reportStreamEvent: (
      input: FactoryLiveViewingReportStreamEventInput,
      session: LiveViewingRpcSession,
    ) => Effect.Effect<FactoryLiveViewingReportStreamEventResult, FactoryLiveViewingError>;
    readonly getSessionState: (
      input: FactoryLiveViewingGetSessionStateInput,
      session: LiveViewingRpcSession,
    ) => Effect.Effect<FactoryLiveViewingGetSessionStateResult, FactoryLiveViewingError>;
  }
>()("t3/factory/liveViewing/ports/LiveViewingGateways/LiveViewingRpcGateway") {}

/**
 * Single HTTP gateway for `/api/factory/live-viewing/*` routes delegated from `apps/server/src/http.ts`.
 * Returning `Option.none()` yields a clean `404` JSON response from the route seam.
 */
export class LiveViewingHttpGateway extends Context.Service<
  LiveViewingHttpGateway,
  {
    readonly handleRequest: (
      request: HttpServerRequest.HttpServerRequest,
      session?: LiveViewingRpcSession,
    ) => Effect.Effect<Option.Option<HttpServerResponse.HttpServerResponse>>;
  }
>()("t3/factory/liveViewing/ports/LiveViewingGateways/LiveViewingHttpGateway") {}

const unimplementedLiveViewing = (method: string) =>
  Effect.fail(
    new FactoryLiveViewingError({
      reason: "unimplemented",
      message: `${method} is not wired yet (Live Viewing Wave 0 stub).`,
    }),
  );

const LIVE_VIEWING_STUB_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

/** Wave 0 WS RPC stub layer; replaced in Live Viewing Wave 2 with live RPC handlers. */
export const layerRpcStub = Layer.succeed(
  LiveViewingRpcGateway,
  LiveViewingRpcGateway.of({
    getProjectSetting: Effect.fn("LiveViewingRpcGateway.getProjectSetting")(() =>
      unimplementedLiveViewing("factory.liveViewing.getProjectSetting"),
    ),
    setProjectEnabled: Effect.fn("LiveViewingRpcGateway.setProjectEnabled")(() =>
      unimplementedLiveViewing("factory.liveViewing.setProjectEnabled"),
    ),
    grantRunViewer: Effect.fn("LiveViewingRpcGateway.grantRunViewer")(() =>
      unimplementedLiveViewing("factory.liveViewing.grantRunViewer"),
    ),
    issueViewerGrant: Effect.fn("LiveViewingRpcGateway.issueViewerGrant")(() =>
      unimplementedLiveViewing("factory.liveViewing.issueViewerGrant"),
    ),
    revokeViewer: Effect.fn("LiveViewingRpcGateway.revokeViewer")(() =>
      unimplementedLiveViewing("factory.liveViewing.revokeViewer"),
    ),
    startSession: Effect.fn("LiveViewingRpcGateway.startSession")(() =>
      unimplementedLiveViewing("factory.liveViewing.startSession"),
    ),
    authorizeCaptureSource: Effect.fn("LiveViewingRpcGateway.authorizeCaptureSource")(() =>
      unimplementedLiveViewing("factory.liveViewing.authorizeCaptureSource"),
    ),
    reportStreamEvent: Effect.fn("LiveViewingRpcGateway.reportStreamEvent")(() =>
      unimplementedLiveViewing("factory.liveViewing.reportStreamEvent"),
    ),
    getSessionState: Effect.fn("LiveViewingRpcGateway.getSessionState")(() =>
      unimplementedLiveViewing("factory.liveViewing.getSessionState"),
    ),
  }),
);

/** Wave 0 HTTP stub layer; replaced in Live Viewing Wave 2 with live stream/fallback HTTP handlers. */
export const layerHttpStub = Layer.succeed(
  LiveViewingHttpGateway,
  LiveViewingHttpGateway.of({
    handleRequest: Effect.fn("LiveViewingHttpGateway.handleRequest")(() =>
      Effect.succeedSome(
        HttpServerResponse.jsonUnsafe(
          {
            error: "unimplemented",
            message: "Live viewing HTTP routes are not wired yet (Live Viewing Wave 0 stub).",
          },
          { status: 501, headers: LIVE_VIEWING_STUB_HEADERS },
        ),
      ),
    ),
  }),
);
