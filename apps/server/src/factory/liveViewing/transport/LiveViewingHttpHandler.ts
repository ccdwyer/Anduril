import {
  FACTORY_LIVE_VIEWING_HTTP_PREFIX,
  type FactoryLiveViewingError,
  LiveViewingFrameMeta,
  LiveViewingNetworkPath,
  LiveViewingSessionId,
  LiveViewingSessionView,
  NonNegativeInt,
  PositiveInt,
  SteeringAuthorId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { type HttpServerRequest, HttpServerResponse } from "effect/http";

import { LiveViewingHttpGateway } from "../ports/LiveViewingGateways.ts";
import { LiveViewingRelayPort } from "../ports/LiveViewingRelayPort.ts";
import { LiveViewingStreamPort } from "../ports/LiveViewingStreamPort.ts";
import {
  type LiveViewingSessionEvent,
  LiveViewingSessionManager,
} from "../stream/LiveViewingSessionManager.ts";
import { isTerminalStreamState } from "../stream/StreamStateMachine.ts";

const SECURITY_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

const PushFrameHttpBodySchema = Schema.Struct({
  frame: LiveViewingFrameMeta,
  payloadBase64: Schema.optional(Schema.String),
  networkPath: Schema.optional(LiveViewingNetworkPath),
  visibleActionAtMs: Schema.optional(NonNegativeInt),
  staticFrameThreshold: Schema.optional(PositiveInt),
});

const ViewerInputAttemptBodySchema = Schema.Struct({
  viewerId: Schema.optional(SteeringAuthorId),
  attemptedInputKind: Schema.optional(Schema.String),
});

const LiveViewingSseEventPayloadSchema = Schema.Struct({
  kind: Schema.Literals(["snapshot", "frame", "state", "terminated"]),
  occurredAtMs: NonNegativeInt,
  detail: Schema.NullOr(Schema.String),
  session: LiveViewingSessionView,
});

const decodePushFrameBody = Schema.decodeUnknownEffect(PushFrameHttpBodySchema);
const decodeViewerInputBody = Schema.decodeUnknownEffect(ViewerInputAttemptBodySchema);
const encodeSsePayloadJson = Schema.encodeSync(
  Schema.fromJsonString(LiveViewingSseEventPayloadSchema),
);

const headerValue = (
  headers: HttpServerRequest.HttpServerRequest["headers"],
  name: string,
): string | undefined => {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === "string") {
      return value;
    }
  }
  return undefined;
};

const parseRequestUrl = (
  rawUrl: string,
): { readonly pathname: string; readonly search: URLSearchParams } => {
  try {
    const parsed = new URL(rawUrl, "http://localhost");
    return { pathname: parsed.pathname, search: parsed.searchParams };
  } catch {
    const [pathname = rawUrl, query = ""] = rawUrl.split("?");
    return { pathname, search: new URLSearchParams(query) };
  }
};

type ParsedLiveViewingRoute =
  | { readonly action: "state"; readonly sessionId: LiveViewingSessionId }
  | { readonly action: "last-frame"; readonly sessionId: LiveViewingSessionId }
  | { readonly action: "stream"; readonly sessionId: LiveViewingSessionId }
  | { readonly action: "frames"; readonly sessionId: LiveViewingSessionId }
  | { readonly action: "input"; readonly sessionId: LiveViewingSessionId };

const matchRoute = (method: string, pathname: string): ParsedLiveViewingRoute | null => {
  const normalized =
    pathname.endsWith("/") && pathname.length > 1 ? pathname.slice(0, -1) : pathname;
  if (!normalized.startsWith(`${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/`)) {
    return null;
  }
  const rest = normalized.slice(FACTORY_LIVE_VIEWING_HTTP_PREFIX.length + 1);
  const segments = rest.split("/");
  if (segments.length !== 3 || segments[0] !== "sessions") {
    return null;
  }

  const rawSessionSegment = segments[1] ?? "";
  let decodedSessionId: string;
  try {
    decodedSessionId = decodeURIComponent(rawSessionSegment).trim();
  } catch {
    return null;
  }
  if (decodedSessionId.length === 0) {
    return null;
  }

  const sessionId = LiveViewingSessionId.make(decodedSessionId);
  const action = segments[2];
  const upperMethod = method.toUpperCase();

  if (upperMethod === "GET" && action === "state") {
    return { action: "state", sessionId };
  }
  if (upperMethod === "GET" && action === "last-frame") {
    return { action: "last-frame", sessionId };
  }
  if (upperMethod === "GET" && action === "stream") {
    return { action: "stream", sessionId };
  }
  if (upperMethod === "POST" && action === "frames") {
    return { action: "frames", sessionId };
  }
  if (upperMethod === "POST" && action === "input") {
    return { action: "input", sessionId };
  }
  return null;
};

const statusForLiveViewingError = (error: FactoryLiveViewingError): number => {
  switch (error.reason) {
    case "session_not_found":
      return 404;
    case "viewer_input_forbidden":
    case "unauthorized":
    case "viewer_not_authorized_for_run":
    case "disabled_by_project":
    case "grant_revoked":
      return 403;
    case "source_change_requires_authorization":
    case "session_ended":
    case "grant_already_used":
      return 409;
    case "relay_unavailable":
      return 503;
    case "invalid_input":
    case "grant_expired":
    case "grant_invalid":
      return 400;
    default:
      return 500;
  }
};

const jsonErrorResponse = (
  error: FactoryLiveViewingError,
  extraHeaders?: Record<string, string>,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(
    {
      error: error.reason,
      message: error.message,
      ...(error.sessionId !== undefined ? { sessionId: error.sessionId } : {}),
    },
    {
      status: statusForLiveViewingError(error),
      headers: {
        ...SECURITY_HEADERS,
        ...extraHeaders,
      },
    },
  );

const formatSseEvent = (event: LiveViewingSessionEvent): string => {
  const eventName =
    event.kind === "terminated" && isTerminalStreamState(event.session.state)
      ? event.session.state
      : event.kind;
  const json = encodeSsePayloadJson({
    kind: event.kind,
    occurredAtMs: event.occurredAtMs,
    detail: event.detail,
    session: event.session,
  });
  return `event: ${eventName}\ndata: ${json}\n\n`;
};

const makeHttpGateway = Effect.gen(function* () {
  const stream = yield* LiveViewingStreamPort;
  const relay = yield* LiveViewingRelayPort;
  const constructedManager = yield* Effect.serviceOption(LiveViewingSessionManager);

  const resolveManager = Effect.gen(function* () {
    return Option.orElse(
      yield* Effect.serviceOption(LiveViewingSessionManager),
      () => constructedManager,
    );
  });

  const handleState = Effect.fn("LiveViewingHttpHandler.handleState")(function* (
    sessionId: LiveViewingSessionId,
  ) {
    return yield* stream.getSession(sessionId).pipe(
      Effect.map((maybeSession) => {
        if (Option.isNone(maybeSession)) {
          return HttpServerResponse.jsonUnsafe(
            {
              error: "session_not_found",
              message: `Live viewing session ${sessionId} not found.`,
            },
            { status: 404, headers: SECURITY_HEADERS },
          );
        }
        return HttpServerResponse.jsonUnsafe(maybeSession.value, {
          status: 200,
          headers: SECURITY_HEADERS,
        });
      }),
      Effect.catch((error) => Effect.succeed(jsonErrorResponse(error))),
    );
  });

  const handleLastFrame = Effect.fn("LiveViewingHttpHandler.handleLastFrame")(function* (
    sessionId: LiveViewingSessionId,
    request: HttpServerRequest.HttpServerRequest,
    search: URLSearchParams,
  ) {
    const managerOpt = yield* resolveManager;
    const preferBinary =
      search.get("format") === "binary" ||
      (headerValue(request.headers, "accept")?.includes("image/") === true &&
        headerValue(request.headers, "accept")?.includes("application/json") !== true) ||
      headerValue(request.headers, "accept")?.includes("application/octet-stream") === true;

    return yield* Effect.gen(function* () {
      const maybeSession = yield* stream.getSession(sessionId);
      if (Option.isNone(maybeSession)) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "session_not_found",
            message: `Live viewing session ${sessionId} not found.`,
          },
          { status: 404, headers: SECURITY_HEADERS },
        );
      }

      const session = maybeSession.value;
      const frame = session.lastFrame;
      if (frame === null) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "no_frame_available",
            message: `No timestamped frame has been captured yet for session ${sessionId}.`,
            sessionId: session.sessionId,
            state: session.state,
            stateLabel: session.stateLabel,
            isLive: false,
            activityPanelPreserved: true,
          },
          {
            status: 404,
            headers: {
              ...SECURITY_HEADERS,
              "X-Live-Viewing-Stream-State": session.state,
            },
          },
        );
      }

      let payloadBytes: Uint8Array | null = null;
      if (Option.isSome(managerOpt)) {
        const stored = yield* managerOpt.value.getLastFramePayload(sessionId);
        if (Option.isSome(stored)) {
          payloadBytes = stored.value.payloadBytes;
        }
      }

      const frameHeaders = {
        ...SECURITY_HEADERS,
        "X-Live-Viewing-Frame-Captured-At": String(frame.capturedAtMs),
        "X-Live-Viewing-Stream-State": session.state,
      } as const;

      if (preferBinary && payloadBytes !== null) {
        return HttpServerResponse.uint8Array(payloadBytes, {
          status: 200,
          contentType: frame.mimeType,
          headers: frameHeaders,
        });
      }

      return HttpServerResponse.jsonUnsafe(
        {
          sessionId: session.sessionId,
          state: session.state,
          stateLabel: session.stateLabel,
          isLive: false,
          isFallbackFrame: true,
          activityPanelPreserved: true,
          frame: {
            ...frame,
            isFallbackFrame: true,
          },
          payloadBase64:
            payloadBytes !== null ? Buffer.from(payloadBytes).toString("base64") : null,
        },
        {
          status: 200,
          headers: frameHeaders,
        },
      );
    }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error))));
  });

  const handleStream = Effect.fn("LiveViewingHttpHandler.handleStream")(function* (
    sessionId: LiveViewingSessionId,
  ) {
    const managerOpt = yield* resolveManager;
    return yield* Effect.gen(function* () {
      let eventStream: Stream.Stream<LiveViewingSessionEvent>;
      if (Option.isSome(managerOpt)) {
        eventStream = yield* managerOpt.value.subscribeSessionEvents(sessionId);
      } else {
        const maybeSession = yield* stream.getSession(sessionId);
        if (Option.isNone(maybeSession)) {
          return HttpServerResponse.jsonUnsafe(
            {
              error: "session_not_found",
              message: `Live viewing session ${sessionId} not found.`,
            },
            { status: 404, headers: SECURITY_HEADERS },
          );
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const view = maybeSession.value;
        const snapshotEvent: LiveViewingSessionEvent = {
          kind: isTerminalStreamState(view.state) ? "terminated" : "snapshot",
          session: view,
          occurredAtMs: view.endedAtMs ?? nowMs,
          detail: view.endReason,
        };
        eventStream = Stream.make(snapshotEvent);
      }

      const encodedStream = eventStream.pipe(Stream.map(formatSseEvent), Stream.encodeText);
      return HttpServerResponse.stream(encodedStream, {
        status: 200,
        contentType: "text/event-stream",
        headers: {
          ...SECURITY_HEADERS,
          "X-Accel-Buffering": "no",
        },
      });
    }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error))));
  });

  const handlePushFrame = Effect.fn("LiveViewingHttpHandler.handlePushFrame")(function* (
    sessionId: LiveViewingSessionId,
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const rawJson = yield* request.json.pipe(
      Effect.map((body) => ({ ok: true as const, body })),
      Effect.orElseSucceed(() => ({ ok: false as const })),
    );
    if (!rawJson.ok) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_input", message: "Request body must be valid JSON." },
        { status: 400, headers: SECURITY_HEADERS },
      );
    }

    const decoded = yield* decodePushFrameBody(rawJson.body).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.orElseSucceed(() => ({ ok: false as const })),
    );
    if (!decoded.ok) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_input", message: "Invalid live viewing frame push payload." },
        { status: 400, headers: SECURITY_HEADERS },
      );
    }

    const body = decoded.value;
    const payloadBytes =
      body.payloadBase64 !== undefined
        ? new Uint8Array(Buffer.from(body.payloadBase64, "base64"))
        : undefined;

    return yield* Effect.gen(function* () {
      const maybeSession = yield* stream.getSession(sessionId);
      if (Option.isNone(maybeSession)) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "session_not_found",
            message: `Live viewing session ${sessionId} not found.`,
          },
          { status: 404, headers: SECURITY_HEADERS },
        );
      }

      const networkPath = body.networkPath ?? maybeSession.value.networkPath;
      const delivery = yield* relay.deliverFrame({
        sessionId,
        networkPath,
        frame: body.frame,
        ...(payloadBytes !== undefined ? { payloadBytes } : {}),
        visibleActionAtMs: body.visibleActionAtMs ?? body.frame.capturedAtMs,
      });

      const updatedSession = yield* stream.pushFrame({
        sessionId,
        frame: {
          ...body.frame,
          receivedAtMs: delivery.deliveredAtMs,
        },
        ...(payloadBytes !== undefined ? { payloadBytes } : {}),
        ...(body.staticFrameThreshold !== undefined
          ? { staticFrameThreshold: body.staticFrameThreshold }
          : {}),
      });

      return HttpServerResponse.jsonUnsafe(
        {
          session: updatedSession,
          delivery,
        },
        { status: 200, headers: SECURITY_HEADERS },
      );
    }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error))));
  });

  const handleViewerInput = Effect.fn("LiveViewingHttpHandler.handleViewerInput")(function* (
    sessionId: LiveViewingSessionId,
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const parsedAttempt = yield* request.json.pipe(
      Effect.flatMap((raw) => decodeViewerInputBody(raw)),
      Effect.orElseSucceed(() => ({
        viewerId: undefined,
        attemptedInputKind: undefined,
      })),
    );
    const viewerId = parsedAttempt.viewerId ?? SteeringAuthorId.make("viewer:http");
    const attemptedInputKind = parsedAttempt.attemptedInputKind?.trim() || "http_input";

    return yield* stream
      .rejectViewerInput({
        sessionId,
        viewerId,
        attemptedInputKind,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              {
                error: "viewer_input_forbidden",
                message: error.message,
                sessionId,
              },
              { status: 403, headers: SECURITY_HEADERS },
            ),
          ),
        ),
      );
  });

  const handleRequest: LiveViewingHttpGateway["Service"]["handleRequest"] = Effect.fn(
    "LiveViewingHttpHandler.handleRequest",
  )(function* (request: HttpServerRequest.HttpServerRequest) {
    const { pathname, search } = parseRequestUrl(request.url);
    const route = matchRoute(request.method, pathname);
    if (route === null) {
      return Option.none();
    }

    switch (route.action) {
      case "state":
        return Option.some(yield* handleState(route.sessionId));
      case "last-frame":
        return Option.some(yield* handleLastFrame(route.sessionId, request, search));
      case "stream":
        return Option.some(yield* handleStream(route.sessionId));
      case "frames":
        return Option.some(yield* handlePushFrame(route.sessionId, request));
      case "input":
        return Option.some(yield* handleViewerInput(route.sessionId, request));
    }
  });

  return LiveViewingHttpGateway.of({
    handleRequest,
  });
});

export const layer: Layer.Layer<
  LiveViewingHttpGateway,
  never,
  LiveViewingStreamPort | LiveViewingRelayPort
> = Layer.effect(LiveViewingHttpGateway, makeHttpGateway);
