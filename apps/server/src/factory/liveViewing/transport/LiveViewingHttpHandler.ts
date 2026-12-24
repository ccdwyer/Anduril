// oxlint-disable-next-line effecttsgo/node-builtin-import -- Server-side SHA-256 verification of pushed live viewing frame payloads.
import * as NodeCrypto from "node:crypto";

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  CaptureSourceId,
  FACTORY_LIVE_VIEWING_HTTP_PREFIX,
  FactoryLiveViewingError,
  LiveViewingFrameMeta,
  LiveViewingNetworkPath,
  LiveViewingSessionId,
  LiveViewingSessionView,
} from "@t3tools/contracts/factoryLiveViewing";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { serverValue } from "../../ServerEnvironment.ts";
import { makeSfu, sfuConfig, type SfuConfig } from "./Sfu.ts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../../auth/SessionStore.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { OrgRolePolicyPort } from "../../org/policies/OrgRolePolicyPort.ts";
import {
  LiveViewingHttpGateway,
  type LiveViewingRpcSession,
} from "../ports/LiveViewingGateways.ts";
import { LiveViewingPolicyPort } from "../ports/LiveViewingPolicyPort.ts";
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

const LAST_FRAME_SECURITY_HEADERS = {
  ...SECURITY_HEADERS,
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Content-Disposition": 'inline; filename="frame"',
} as const;

const ALLOWED_LIVE_VIEWING_FRAME_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

const PROJECT_ADMIN_ROLES: ReadonlySet<FactoryProjectRole> = new Set([
  "owner",
  "operator",
  "workflow_admin",
]);

const DEFAULT_SSE_HEARTBEAT_INTERVAL_MS = 15_000 as const;

const PublisherId = Schema.String.check(Schema.isUUID(4));
const decodeStopBody = Schema.decodeUnknownEffect(Schema.Struct({ publisherId: PublisherId }));
const PublishTarget = Schema.Struct({
  sessionId: LiveViewingSessionId,
  viewerId: SteeringAuthorId,
  projectId: ProjectId,
  runId: FactoryRunId,
  authorizedCaptureSourceId: CaptureSourceId,
  networkPath: LiveViewingNetworkPath,
});
const PushFrameHttpBodySchema = Schema.Struct({
  video: Schema.optional(Schema.Boolean),
  targets: Schema.optional(
    Schema.Array(PublishTarget).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  publisherId: PublisherId,
  frame: LiveViewingFrameMeta,
  payloadBase64: Schema.optional(Schema.String),
  networkPath: Schema.optional(LiveViewingNetworkPath),
  visibleActionAtMs: Schema.optional(NonNegativeInt),
});

const ViewerInputAttemptBodySchema = Schema.Struct({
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

const isBodyTooLargeError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("reason" in error)) return false;
  const reason = (error as { readonly reason?: unknown }).reason;
  if (typeof reason !== "object" || reason === null) return false;
  const parsed = reason as { readonly _tag?: unknown; readonly reason?: unknown };
  return parsed._tag === "RequestParseError" && parsed.reason === "BodyTooLarge";
};

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const matchesMagicBytes = (mimeType: string, bytes: Uint8Array): boolean => {
  switch (mimeType) {
    case "image/jpeg":
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/png":
      return (
        bytes.length >= 8 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
      );
    case "image/webp":
      return (
        bytes.length >= 12 &&
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50
      );
    default:
      return false;
  }
};

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

const decodeStrictBase64 = (raw: string): Uint8Array | null => {
  const compact = raw.replace(/\s+/g, "");
  if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
    return null;
  }
  return new Uint8Array(Buffer.from(compact, "base64"));
};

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
  | { readonly action: "rtc"; readonly sessionId: LiveViewingSessionId }
  | { readonly action: "publishable" }
  | { readonly action: "leave"; readonly sessionId: LiveViewingSessionId }
  | { readonly action: "stop"; readonly sessionId: LiveViewingSessionId }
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
  if (method.toUpperCase() === "GET" && rest === "publishable") return { action: "publishable" };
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
  if (upperMethod === "POST" && (action === "leave" || action === "stop" || action === "rtc"))
    return { action, sessionId };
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

export interface LiveViewingHttpHandlerOptions {
  readonly sfu?: SfuConfig;
  /**
   * Optional custom authenticator for HTTP requests when `session` is not passed directly to
   * `handleRequest(request, session)` and `EnvironmentAuth` is not mounted.
   */
  readonly authenticateRequest?: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<Option.Option<LiveViewingRpcSession>>;
  /** Optional SSE keep-alive heartbeat interval in milliseconds (default 15_000ms). */
  readonly heartbeatIntervalMs?: number;
  /**
   * R8: Opt-in test escape hatch allowing `POST .../frames` when neither `OrgRolePolicyPort` nor
   * `ProjectRolePort` is mounted. Production MUST fail closed (`false` / omitted).
   */
  readonly allowMissingRolePolicyForTests?: boolean;
  /**
   * R2-S4-18: Require `payloadBase64` frame bytes on `POST .../frames` so MIME, magic-byte, and
   * SHA-256 verification always run. Production `layer` defaults to `true`.
   */
  readonly requirePayloadBytes?: boolean;
}

const makeHttpGateway = Effect.fn("LiveViewingHttpHandler.make")(function* (
  options: LiveViewingHttpHandlerOptions = {},
) {
  const stream = yield* LiveViewingStreamPort;
  const relay = yield* LiveViewingRelayPort;
  const constructedPolicy = yield* Effect.serviceOption(LiveViewingPolicyPort);
  const constructedManager = yield* Effect.serviceOption(LiveViewingSessionManager);
  const constructedEnvAuth = yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth);
  const constructedSessions = yield* Effect.serviceOption(SessionStore.SessionStore);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedOrgRolePolicy = yield* Effect.serviceOption(OrgRolePolicyPort);
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_SSE_HEARTBEAT_INTERVAL_MS;
  const requirePayloadBytes = options.requirePayloadBytes === true;

  const resolveManager = Effect.gen(function* () {
    return Option.orElse(
      yield* Effect.serviceOption(LiveViewingSessionManager),
      () => constructedManager,
    );
  });

  const resolveSession = Effect.fn("LiveViewingHttpHandler.resolveSession")(function* (
    request: HttpServerRequest.HttpServerRequest,
    explicitSession?: LiveViewingRpcSession,
  ): Effect.fn.Return<
    | {
        readonly ok: true;
        readonly session: LiveViewingRpcSession;
        readonly actorId: SteeringAuthorId;
      }
    | { readonly ok: false; readonly response: HttpServerResponse.HttpServerResponse }
  > {
    let resolved: LiveViewingRpcSession | undefined = explicitSession;

    if (resolved === undefined && options.authenticateRequest !== undefined) {
      const customOpt = yield* options.authenticateRequest(request);
      if (Option.isSome(customOpt)) {
        resolved = customOpt.value;
      }
    }

    if (resolved === undefined) {
      const envAuthOpt = Option.orElse(
        yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth),
        () => constructedEnvAuth,
      );
      if (Option.isSome(envAuthOpt)) {
        const authResult = yield* envAuthOpt.value.authenticateHttpRequest(request).pipe(
          Effect.map((authSession) => Option.some<LiveViewingRpcSession>(authSession)),
          Effect.orElseSucceed(() => Option.none<LiveViewingRpcSession>()),
        );
        if (Option.isSome(authResult)) {
          resolved = authResult.value;
        }
      }
    }

    if (resolved === undefined) {
      return {
        ok: false,
        response: HttpServerResponse.jsonUnsafe(
          {
            error: "unauthorized",
            message: "Authentication is required for live viewing HTTP routes.",
          },
          { status: 401, headers: SECURITY_HEADERS },
        ),
      };
    }

    const trimmedSubject = resolved.subject.trim();
    if (trimmedSubject.length === 0) {
      return {
        ok: false,
        response: HttpServerResponse.jsonUnsafe(
          {
            error: "unauthorized",
            message: "Authenticated session subject is required.",
          },
          { status: 401, headers: SECURITY_HEADERS },
        ),
      };
    }

    if (trimmedSubject === EnvironmentAuth.MCP_CLIENT_SUBJECT) {
      return {
        ok: false,
        response: HttpServerResponse.jsonUnsafe(
          {
            error: "unauthorized",
            message: "MCP client tokens are not permitted on live viewing HTTP routes.",
          },
          { status: 403, headers: SECURITY_HEADERS },
        ),
      };
    }

    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    let actorId = SteeringAuthorId.make(trimmedSubject);
    if (Option.isSome(projectRolesOpt)) {
      const principalOpt = yield* projectRolesOpt.value
        .resolveActor(resolved)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      // A credential subject may be shared by several users. Never treat it as their actor ID
      // when a project identity store exists but the binding is absent or lookup failed.
      if (Option.isNone(principalOpt)) {
        return {
          ok: false,
          response: HttpServerResponse.empty({ status: 403, headers: SECURITY_HEADERS }),
        };
      }
      actorId = principalOpt.value.actorId;
    }

    return { ok: true, session: resolved, actorId };
  });

  const isProjectAdmin = Effect.fn("LiveViewingHttpHandler.isProjectAdmin")(function* (
    actorId: SteeringAuthorId,
    session: LiveViewingRpcSession,
    projectId: ProjectId,
  ): Effect.fn.Return<boolean> {
    const orgRolePolicyOpt = Option.orElse(
      yield* Effect.serviceOption(OrgRolePolicyPort),
      () => constructedOrgRolePolicy,
    );
    if (Option.isSome(orgRolePolicyOpt)) {
      const decision = yield* orgRolePolicyOpt.value
        .authorize({
          actorId,
          projectId,
          action: "read_request",
        })
        .pipe(
          Effect.orElseSucceed(() => ({
            allowed: false,
            matchedRoles: [] as ReadonlyArray<FactoryProjectRole>,
          })),
        );
      return (
        decision.allowed && decision.matchedRoles.some((role) => PROJECT_ADMIN_ROLES.has(role))
      );
    }

    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    if (Option.isSome(projectRolesOpt)) {
      const principalOpt = yield* projectRolesOpt.value
        .resolveActor(session)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(principalOpt)) {
        if (principalOpt.value.globalOperator) return true;
        const roles = principalOpt.value.rolesByProject[projectId] ?? [];
        return roles.some((role) => PROJECT_ADMIN_ROLES.has(role));
      }
    }

    return false;
  });

  const hasRolePolicyMounted = Effect.fn("LiveViewingHttpHandler.hasRolePolicyMounted")(
    function* () {
      const orgOpt = Option.orElse(
        yield* Effect.serviceOption(OrgRolePolicyPort),
        () => constructedOrgRolePolicy,
      );
      if (Option.isSome(orgOpt)) return true;
      const projOpt = Option.orElse(
        yield* Effect.serviceOption(ProjectRolePort),
        () => constructedProjectRoles,
      );
      return Option.isSome(projOpt);
    },
  );

  const checkViewerAccess = Effect.fn("LiveViewingHttpHandler.checkViewerAccess")(function* (
    sessionView: LiveViewingSessionView,
    publishing: boolean,
  ): Effect.fn.Return<HttpServerResponse.HttpServerResponse | null> {
    const policyOpt = Option.orElse(
      yield* Effect.serviceOption(LiveViewingPolicyPort),
      () => constructedPolicy,
    );
    if (
      publishing &&
      (Option.isNone(policyOpt) ||
        !(yield* policyOpt.value.getProjectSetting(sessionView.projectId).pipe(
          Effect.map((setting) => setting.enabled),
          Effect.orElseSucceed(() => false),
        )))
    ) {
      return HttpServerResponse.jsonUnsafe(
        { error: "disabled_by_project", message: "Live viewing is unavailable." },
        { status: 403, headers: SECURITY_HEADERS },
      );
    }
    if (Option.isSome(policyOpt)) {
      const stillAuthorized = yield* policyOpt.value
        .isViewerAuthorizedForRun({
          projectId: sessionView.projectId,
          runId: sessionView.runId,
          viewerId: sessionView.viewerId,
        })
        .pipe(Effect.orElseSucceed(() => false));
      if (!stillAuthorized) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "unauthorized",
            message: `Viewer ${sessionView.viewerId} is no longer authorized for run ${sessionView.runId}.`,
          },
          { status: 403, headers: SECURITY_HEADERS },
        );
      }
    }

    const orgRolePolicyOpt = Option.orElse(
      yield* Effect.serviceOption(OrgRolePolicyPort),
      () => constructedOrgRolePolicy,
    );
    if (Option.isSome(orgRolePolicyOpt)) {
      const decision = yield* orgRolePolicyOpt.value
        .authorize({
          actorId: sessionView.viewerId,
          projectId: sessionView.projectId,
          action: "read_request",
        })
        .pipe(Effect.orElseSucceed(() => ({ allowed: false })));
      if (!decision.allowed) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "unauthorized",
            message: `Viewer ${sessionView.viewerId} is no longer a member of project ${sessionView.projectId}.`,
          },
          { status: 403, headers: SECURITY_HEADERS },
        );
      }
    } else {
      const projectRolesOpt = Option.orElse(
        yield* Effect.serviceOption(ProjectRolePort),
        () => constructedProjectRoles,
      );
      if (Option.isSome(projectRolesOpt)) {
        const canAccess = yield* projectRolesOpt.value
          .canAccessProject({
            actorId: sessionView.viewerId,
            projectId: sessionView.projectId,
            action: "read_request",
          })
          .pipe(Effect.orElseSucceed(() => false));
        if (!canAccess) {
          return HttpServerResponse.jsonUnsafe(
            {
              error: "unauthorized",
              message: `Viewer ${sessionView.viewerId} is no longer a member of project ${sessionView.projectId}.`,
            },
            { status: 403, headers: SECURITY_HEADERS },
          );
        }
      }
    }
    return null;
  });

  const authorizeReadSession = Effect.fn("LiveViewingHttpHandler.authorizeReadSession")(function* (
    auth: { readonly session: LiveViewingRpcSession; readonly actorId: SteeringAuthorId },
    sessionView: LiveViewingSessionView,
  ): Effect.fn.Return<HttpServerResponse.HttpServerResponse | null> {
    if (!auth.session.scopes.includes(AuthOrchestrationReadScope)) {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "unauthorized",
          message: `Scope ${AuthOrchestrationReadScope} is required to read live viewing streams.`,
        },
        { status: 403, headers: SECURITY_HEADERS },
      );
    }

    if (auth.actorId === sessionView.viewerId) {
      // R2-S4-11: Re-check run authorization and project membership on active sessions so revoked
      // or removed members lose read/stream access immediately.
      if (!isTerminalStreamState(sessionView.state)) {
        return yield* checkViewerAccess(sessionView, false);
      }
      return null;
    }

    const admin = yield* isProjectAdmin(auth.actorId, auth.session, sessionView.projectId);
    if (admin) {
      return null;
    }

    return HttpServerResponse.jsonUnsafe(
      {
        error: "unauthorized",
        message: `Caller ${auth.actorId} is not permitted to access live viewing session ${sessionView.sessionId}.`,
      },
      { status: 403, headers: SECURITY_HEADERS },
    );
  });

  const authorizeProducer = Effect.fn("LiveViewingHttpHandler.authorizeProducer")(function* (
    auth: { readonly session: LiveViewingRpcSession; readonly actorId: SteeringAuthorId },
    projectId: ProjectId,
  ): Effect.fn.Return<HttpServerResponse.HttpServerResponse | null> {
    if (!auth.session.scopes.includes(AuthOrchestrationOperateScope)) {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "unauthorized",
          message: `Scope ${AuthOrchestrationOperateScope} is required to publish live viewing frames.`,
        },
        { status: 403, headers: SECURITY_HEADERS },
      );
    }

    if (yield* hasRolePolicyMounted()) {
      const admin = yield* isProjectAdmin(auth.actorId, auth.session, projectId);
      if (!admin) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "unauthorized",
            message: `Caller ${auth.actorId} lacks producer/operator role on project ${projectId}.`,
          },
          { status: 403, headers: SECURITY_HEADERS },
        );
      }
      return null;
    }

    if (options.allowMissingRolePolicyForTests === true) {
      return null;
    }

    // R8: Fail closed in production when no role policy service is mounted.
    return HttpServerResponse.jsonUnsafe(
      {
        error: "unauthorized",
        message:
          "Frame publish refused: no OrgRolePolicyPort or ProjectRolePort is mounted (fail-closed).",
      },
      { status: 403, headers: SECURITY_HEADERS },
    );
  });

  const config =
    options.sfu ??
    sfuConfig({
      FACTORY_LIVE_SFU_TOKEN: serverValue("FACTORY_LIVE_SFU_TOKEN"),
      FACTORY_LIVE_SFU_URL: serverValue("FACTORY_LIVE_SFU_URL"),
    });
  const sfu = config
    ? yield* makeSfu(config, (saved, publisher) =>
        Effect.gen(function* () {
          const found = yield* stream
            .getSession(saved.sessionId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isNone(found)) return false;
          const view = found.value;
          return (
            view.state === "active" &&
            view.viewerId === saved.viewerId &&
            view.authorizedCaptureSourceId === saved.authorizedCaptureSourceId &&
            view.lastFrame?.captureSourceId === saved.authorizedCaptureSourceId &&
            (yield* checkViewerAccess(view, true)) === null &&
            (yield* authorizeProducer(publisher, view.projectId)) === null
          );
        }),
      )
    : undefined;
  if (sfu && Option.isSome(constructedManager)) {
    const unsubscribe = constructedManager.value.onMediaInvalidated?.(sfu.stop);
    if (unsubscribe) yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
  }

  const unavailable = () =>
    HttpServerResponse.jsonUnsafe(
      { error: "relay_unavailable", message: "Live viewing publisher unavailable." },
      { status: 503, headers: SECURITY_HEADERS },
    );

  const handlePublishable = Effect.fn("LiveViewingHttpHandler.handlePublishable")(
    function* (
      search: URLSearchParams,
      auth: { readonly session: LiveViewingRpcSession; readonly actorId: SteeringAuthorId },
    ) {
      const rawProject = search.get("projectId")?.trim();
      const rawRun = search.get("runId")?.trim();
      if (
        !rawProject ||
        !rawRun ||
        search.getAll("projectId").length !== 1 ||
        search.getAll("runId").length !== 1
      ) {
        return HttpServerResponse.jsonUnsafe(
          { error: "invalid_input", message: "A projectId and runId are required." },
          { status: 400, headers: SECURITY_HEADERS },
        );
      }
      const projectId = ProjectId.make(rawProject);
      const runId = FactoryRunId.make(rawRun);
      const denied = yield* authorizeProducer(auth, projectId);
      if (denied) return denied;
      if (!auth.session.scopes.includes(AuthOrchestrationReadScope))
        return HttpServerResponse.empty({ status: 403, headers: SECURITY_HEADERS });
      const manager = yield* resolveManager;
      if (Option.isNone(manager)) return unavailable();
      const authorized = [];
      for (const view of yield* stream.listActiveSessionsForProject(projectId)) {
        if (
          view.runId !== runId ||
          view.projectId !== projectId ||
          !(yield* manager.value.isPublishable(view.sessionId))
        )
          continue;
        if (!(yield* checkViewerAccess(view, true))) authorized.push(view);
      }
      // Publishers and capture sources can change while checking the other viewers.
      const sessions = [];
      for (const view of authorized) {
        if (!(yield* manager.value.isPublishable(view.sessionId, view.authorizedCaptureSourceId)))
          continue;
        const { sessionId, viewerId, authorizedCaptureSourceId, networkPath } = view;
        sessions.push({
          sessionId,
          viewerId,
          projectId,
          runId,
          authorizedCaptureSourceId,
          networkPath,
        });
      }
      return HttpServerResponse.jsonUnsafe(
        { sessions, ...(sfu ? { webRtc: true } : {}) },
        { status: 200, headers: SECURITY_HEADERS },
      );
    },
    Effect.catch((error: FactoryLiveViewingError) => Effect.succeed(jsonErrorResponse(error))),
  );

  const handleState = Effect.fn("LiveViewingHttpHandler.handleState")(function* (
    sessionId: LiveViewingSessionId,
    auth: { readonly session: LiveViewingRpcSession; readonly actorId: SteeringAuthorId },
  ) {
    return yield* Effect.gen(function* () {
      const maybeSession = yield* stream.getSession(sessionId);
      if (Option.isSome(maybeSession)) {
        const denied = yield* authorizeReadSession(auth, maybeSession.value);
        if (denied !== null) return denied;
        // Access checks can outlast a capture change or the publisher timeout.
        const current = yield* stream.getSession(sessionId);
        if (Option.isSome(current)) {
          return HttpServerResponse.jsonUnsafe(current.value, {
            status: 200,
            headers: SECURITY_HEADERS,
          });
        }
      }
      return HttpServerResponse.jsonUnsafe(
        { error: "session_not_found", message: `Live viewing session ${sessionId} not found.` },
        { status: 404, headers: SECURITY_HEADERS },
      );
    }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error))));
  });

  const handleLastFrame = Effect.fn("LiveViewingHttpHandler.handleLastFrame")(function* (
    sessionId: LiveViewingSessionId,
    request: HttpServerRequest.HttpServerRequest,
    search: URLSearchParams,
    auth: { readonly session: LiveViewingRpcSession; readonly actorId: SteeringAuthorId },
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
          { status: 404, headers: LAST_FRAME_SECURITY_HEADERS },
        );
      }

      let session = maybeSession.value;
      const denied = yield* authorizeReadSession(auth, session);
      if (denied !== null) return denied;

      if (isTerminalStreamState(session.state)) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "session_ended",
            message: `Live viewing session ${sessionId} has ended (${session.state}); frame payloads are no longer served.`,
            sessionId: session.sessionId,
            state: session.state,
          },
          {
            status: 410,
            headers: {
              ...LAST_FRAME_SECURITY_HEADERS,
              "X-Live-Viewing-Stream-State": session.state,
            },
          },
        );
      }

      let frame = session.lastFrame;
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
              ...LAST_FRAME_SECURITY_HEADERS,
              "X-Live-Viewing-Stream-State": session.state,
            },
          },
        );
      }

      let payloadBytes: Uint8Array | null = null;
      if (Option.isSome(managerOpt)) {
        const stored = yield* managerOpt.value.getLastFramePayload(sessionId);
        if (
          Option.isNone(stored) ||
          stored.value.frame.contentSha256 !== frame.contentSha256 ||
          stored.value.frame.frameSeq !== frame.frameSeq ||
          stored.value.frame.captureSourceId !== frame.captureSourceId ||
          stored.value.session.authorizedCaptureSourceId !== frame.captureSourceId ||
          (search.has("seq") && search.get("seq") !== String(frame.frameSeq)) ||
          (search.has("sha") && search.get("sha") !== frame.contentSha256.slice(0, 12))
        ) {
          return HttpServerResponse.empty({ status: 409, headers: LAST_FRAME_SECURITY_HEADERS });
        }
        // A disconnect can change the state without replacing the timestamped image.
        session = stored.value.session;
        frame = stored.value.frame;
        payloadBytes = stored.value.payloadBytes;
      }

      const normalizedMime = frame.mimeType.trim().toLowerCase();
      const safeContentType = ALLOWED_LIVE_VIEWING_FRAME_MIME_TYPES.has(normalizedMime)
        ? normalizedMime
        : "application/octet-stream";

      const room = auth.actorId === session.viewerId ? sfu?.available(sessionId, auth) : undefined;
      const frameHeaders = {
        ...(room ? { "X-Factory-Video-Room": room } : {}),
        ...LAST_FRAME_SECURITY_HEADERS,
        "X-Live-Viewing-Frame-Captured-At": String(frame.capturedAtMs),
        "X-Live-Viewing-Stream-State": session.state,
      } as const;

      if (preferBinary && payloadBytes !== null) {
        return HttpServerResponse.uint8Array(payloadBytes, {
          status: 200,
          contentType: safeContentType,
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
    auth: { readonly session: LiveViewingRpcSession; readonly actorId: SteeringAuthorId },
  ) {
    const managerOpt = yield* resolveManager;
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

      const denied = yield* authorizeReadSession(auth, maybeSession.value);
      if (denied !== null) return denied;

      let eventStream: Stream.Stream<LiveViewingSessionEvent>;
      if (Option.isSome(managerOpt)) {
        eventStream = yield* managerOpt.value.subscribeSessionEvents(sessionId);
      } else {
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

      // A revoked paired session ends the stream at once rather than at the next access check.
      const sessions = Option.orElse(
        yield* Effect.serviceOption(SessionStore.SessionStore),
        () => constructedSessions,
      );
      const revoked =
        auth.session.sessionId !== undefined && Option.isSome(sessions)
          ? sessions.value.awaitInvalidation(auth.session.sessionId).pipe(Effect.ignore)
          : Effect.never;
      // Membership changes outside live viewing do not publish a session revocation.
      const accessLost = "event: access_lost\ndata: {}\n\n";
      const heartbeatStream = Stream.fromSchedule(
        Schedule.spaced(Duration.millis(heartbeatIntervalMs)),
      ).pipe(
        Stream.mapEffect(() =>
          authorizeReadSession(auth, maybeSession.value).pipe(
            Effect.map((denial) => (denial === null ? ": keep-alive\n\n" : accessLost)),
          ),
        ),
      );

      const encodedStream = eventStream.pipe(
        Stream.mapEffect((event) =>
          Effect.gen(function* () {
            if ((yield* authorizeReadSession(auth, event.session)) !== null) return accessLost;
            // Termination drains the queue, but this event may already be in the access check.
            if (event.kind !== "terminated" && Option.isSome(managerOpt)) {
              const current = yield* managerOpt.value
                .getSession(sessionId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              if (Option.isNone(current)) return accessLost;
              if (isTerminalStreamState(current.value.state)) return null;
            }
            return formatSseEvent(event);
          }),
        ),
        Stream.filter((chunk) => chunk !== null),
        Stream.merge(heartbeatStream, { haltStrategy: "left" }),
        // Revocation publishes one terminal event and leaves the subscriber queue open.
        // Stop after that event so the response body closes instead of heartbeating forever.
        Stream.takeUntil(
          (chunk) =>
            chunk === accessLost ||
            chunk.startsWith("event: revoked\n") ||
            chunk.startsWith("event: disabled_by_project\n"),
        ),
        Stream.interruptWhen(revoked),
        Stream.encodeText,
      );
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

  const handleLeave = Effect.fn("LiveViewingHttpHandler.handleLeave")(function* (
    sessionId: LiveViewingSessionId,
    auth: { readonly session: LiveViewingRpcSession; readonly actorId: SteeringAuthorId },
  ) {
    return yield* Effect.gen(function* () {
      const found = yield* stream.getSession(sessionId);
      if (
        !auth.session.scopes.includes(AuthOrchestrationReadScope) ||
        Option.isNone(found) ||
        found.value.viewerId !== auth.actorId
      ) {
        return HttpServerResponse.empty({ status: 403, headers: SECURITY_HEADERS });
      }
      // Leaving one tile never revokes the viewer's other sessions or their run grant.
      if (!isTerminalStreamState(found.value.state)) {
        yield* stream.terminateSession({ sessionId, reason: "revoked", detail: "viewer_left" });
      }
      return HttpServerResponse.empty({ status: 204, headers: SECURITY_HEADERS });
    }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error))));
  });

  const handlePublish = Effect.fn("LiveViewingHttpHandler.handlePublish")(function* (
    action: "stop" | "frames",
    sessionId: LiveViewingSessionId,
    request: HttpServerRequest.HttpServerRequest,
    auth: { readonly session: LiveViewingRpcSession; readonly actorId: SteeringAuthorId },
  ) {
    return yield* Effect.gen(function* () {
      if (!auth.session.scopes.includes(AuthOrchestrationOperateScope)) {
        return HttpServerResponse.empty({ status: 403, headers: SECURITY_HEADERS });
      }

      const rawJson = yield* request.json.pipe(
        Effect.map((body) => ({ ok: true as const, body })),
        Effect.catch((error) =>
          Effect.succeed({ ok: false as const, tooLarge: isBodyTooLargeError(error) }),
        ),
      );
      if (!rawJson.ok) {
        if (rawJson.tooLarge) {
          return HttpServerResponse.jsonUnsafe(
            { error: "payload_too_large", message: "Request body exceeds maximum allowed size." },
            { status: 413, headers: SECURITY_HEADERS },
          );
        }
        return HttpServerResponse.jsonUnsafe(
          { error: "invalid_input", message: "Request body must be valid JSON." },
          { status: 400, headers: SECURITY_HEADERS },
        );
      }

      // A removed or pruned first recipient must not break delivery to the remaining viewers.
      const batch =
        action === "frames" &&
        typeof rawJson.body === "object" &&
        rawJson.body !== null &&
        "targets" in rawJson.body;
      const primary = batch ? Option.none() : yield* stream.getSession(sessionId);
      if (!batch) {
        if (Option.isNone(primary))
          return HttpServerResponse.jsonUnsafe(
            { error: "session_not_found", message: "Live viewing session not found." },
            { status: 404, headers: SECURITY_HEADERS },
          );
        const denied = yield* authorizeProducer(auth, primary.value.projectId);
        if (denied) return denied;
      }
      const manager = yield* resolveManager;
      if (Option.isNone(manager)) return unavailable();
      if (action === "stop") {
        const stop = yield* decodeStopBody(rawJson.body).pipe(Effect.option);
        if (Option.isNone(stop))
          return HttpServerResponse.jsonUnsafe(
            { error: "invalid_input", message: "A publisherId is required." },
            { status: 400, headers: SECURITY_HEADERS },
          );
        const { session } = yield* manager.value.authorizePublisher(
          sessionId,
          { actorId: auth.actorId, publisherId: stop.value.publisherId },
          { kind: "stop" },
        );
        return HttpServerResponse.jsonUnsafe(
          { session },
          { status: 200, headers: SECURITY_HEADERS },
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
      if (body.targets) {
        const first = body.targets[0];
        if (
          !first ||
          first.sessionId !== sessionId ||
          first.authorizedCaptureSourceId !== body.frame.captureSourceId ||
          (body.networkPath !== undefined && body.networkPath !== first.networkPath) ||
          new Set(body.targets.map((t) => t.sessionId)).size !== body.targets.length ||
          body.targets.some((t) => t.projectId !== first.projectId || t.runId !== first.runId)
        ) {
          return HttpServerResponse.jsonUnsafe(
            {
              error: "invalid_input",
              message: "Choose unique sessions from the same project and run.",
            },
            { status: 400, headers: SECURITY_HEADERS },
          );
        }
        const denied = yield* authorizeProducer(auth, first.projectId);
        if (denied) return denied;
      }
      const normalizedMimeType = body.frame.mimeType.trim().toLowerCase();
      if (!ALLOWED_LIVE_VIEWING_FRAME_MIME_TYPES.has(normalizedMimeType)) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "invalid_input",
            message: `Unsupported live viewing frame MIME type "${body.frame.mimeType}". Allowed: image/jpeg, image/png, image/webp.`,
          },
          { status: 400, headers: SECURITY_HEADERS },
        );
      }

      let payloadBytes: Uint8Array | undefined;
      if (body.payloadBase64 === undefined && (requirePayloadBytes || body.targets !== undefined)) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "invalid_input",
            message:
              "Frame payload bytes (payloadBase64) are required for MIME and SHA-256 verification.",
          },
          { status: 400, headers: SECURITY_HEADERS },
        );
      }
      if (body.payloadBase64 !== undefined) {
        const decodedBytes = decodeStrictBase64(body.payloadBase64);
        if (decodedBytes === null || !matchesMagicBytes(normalizedMimeType, decodedBytes)) {
          return HttpServerResponse.jsonUnsafe(
            {
              error: "invalid_input",
              message: `Frame payload bytes do not match declared MIME type "${normalizedMimeType}".`,
            },
            { status: 400, headers: SECURITY_HEADERS },
          );
        }

        const actualSha256 = sha256Hex(decodedBytes);
        if (actualSha256 !== body.frame.contentSha256.toLowerCase()) {
          return HttpServerResponse.jsonUnsafe(
            {
              error: "invalid_frame_digest",
              message: `Frame payload SHA-256 mismatch: expected ${body.frame.contentSha256}, computed ${actualSha256}.`,
            },
            { status: 422, headers: SECURITY_HEADERS },
          );
        }
        payloadBytes = decodedBytes;
      }

      const normalizedFrame: LiveViewingFrameMeta = {
        ...body.frame,
        mimeType: TrimmedNonEmptyString.make(normalizedMimeType),
        ...(payloadBytes !== undefined ? { byteLength: payloadBytes.byteLength } : {}),
      };

      let videoRoom: string | undefined;
      const deliver = Effect.fn("LiveViewingHttpHandler.deliver")(function* (
        view: LiveViewingSessionView,
        frame: LiveViewingFrameMeta,
      ) {
        const { sessionId: destination, networkPath } = view;
        const reservation = yield* manager.value.authorizePublisher(
          destination,
          { actorId: auth.actorId, publisherId: body.publisherId },
          { kind: "frame", frame },
        );
        const { payloadBytes: verifiedBytes, ...delivery } = yield* relay.deliverFrame({
          sessionId: destination,
          networkPath,
          frame,
          ...(payloadBytes !== undefined ? { payloadBytes } : {}),
          visibleActionAtMs: body.visibleActionAtMs ?? frame.capturedAtMs,
        });
        const bytes = networkPath === "relayed" ? verifiedBytes : payloadBytes;
        if (
          networkPath === "relayed" &&
          (!bytes || sha256Hex(bytes) !== frame.contentSha256.toLowerCase())
        )
          return null;
        // Membership can change while a local forwarder or remote relay is delivering the frame.
        if (
          (yield* authorizeProducer(auth, view.projectId)) ||
          (yield* checkViewerAccess(view, true))
        ) {
          sfu?.stop(destination);
          return yield* new FactoryLiveViewingError({
            reason: "unauthorized",
            sessionId: destination,
            message: "Live viewing access changed during frame delivery.",
          });
        }
        const session = yield* stream.pushFrame({
          sessionId: destination,
          sourceGeneration: reservation.sourceGeneration,
          frame: { ...frame, receivedAtMs: delivery.deliveredAtMs },
          ...(bytes !== undefined ? { payloadBytes: bytes } : {}),
        });
        if (sfu && networkPath === "relayed" && bytes) {
          if (body.video) videoRoom = sfu.observed(session, auth, body.publisherId) ?? videoRoom;
          else sfu.stop(destination);
        }
        return { session, delivery };
      });

      if (body.targets) {
        // Decode the image once. Never infer recipients from project membership or a previous batch.
        // Bound concurrent relay requests, and isolate stale grants or failed hops to their own tile.
        const results = yield* Effect.forEach(
          body.targets,
          (target) =>
            Effect.gen(function* () {
              const found = yield* stream.getSession(target.sessionId);
              if (Option.isNone(found)) return null;
              const view = found.value;
              if (
                view.projectId !== target.projectId ||
                view.runId !== target.runId ||
                view.viewerId !== target.viewerId ||
                view.networkPath !== target.networkPath ||
                view.authorizedCaptureSourceId !== target.authorizedCaptureSourceId ||
                isTerminalStreamState(view.state) ||
                (yield* checkViewerAccess(view, true))
              )
                return null;
              const receipt = yield* deliver(view, {
                ...normalizedFrame,
                captureSourceId: view.authorizedCaptureSourceId,
              });
              return receipt?.session ?? null;
            }).pipe(
              // At most four waves of four recipients. Leave headroom under the host’s 10s timeout.
              Effect.timeout(2_000),
              Effect.orElseSucceed(() => null),
            ),
          { concurrency: 4 },
        );
        const sessions = results.filter((s) => s !== null);
        const rejectedSessionIds = body.targets
          .filter((_, i) => results[i] === null)
          .map((t) => t.sessionId);
        return HttpServerResponse.jsonUnsafe(
          { sessions, rejectedSessionIds, videoRoom },
          { status: 200, headers: SECURITY_HEADERS },
        );
      }
      if (Option.isNone(primary)) return unavailable();
      if (body.networkPath !== undefined && body.networkPath !== primary.value.networkPath) {
        return HttpServerResponse.jsonUnsafe(
          { error: "invalid_input", message: "The network path must match the session grant." },
          { status: 400, headers: SECURITY_HEADERS },
        );
      }
      if (!isTerminalStreamState(primary.value.state)) {
        const lostAccess = yield* checkViewerAccess(primary.value, true);
        if (lostAccess) return lostAccess;
      }
      const receipt = yield* deliver(primary.value, normalizedFrame);
      return receipt
        ? HttpServerResponse.jsonUnsafe(
            { ...receipt, videoRoom },
            { status: 200, headers: SECURITY_HEADERS },
          )
        : unavailable();
    }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error))));
  });

  const handleViewerInput = Effect.fn("LiveViewingHttpHandler.handleViewerInput")(function* (
    sessionId: LiveViewingSessionId,
    request: HttpServerRequest.HttpServerRequest,
    auth: { readonly session: LiveViewingRpcSession; readonly actorId: SteeringAuthorId },
  ) {
    return yield* Effect.gen(function* () {
      const hasScope =
        auth.session.scopes.includes(AuthOrchestrationOperateScope) ||
        auth.session.scopes.includes(AuthOrchestrationReadScope);
      if (!hasScope) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "unauthorized",
            message: "Authenticated scope is required for live viewing endpoints.",
          },
          { status: 403, headers: SECURITY_HEADERS },
        );
      }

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

      const isOwnerViewer = auth.actorId === maybeSession.value.viewerId;
      const isAdmin = isOwnerViewer
        ? false
        : yield* isProjectAdmin(auth.actorId, auth.session, maybeSession.value.projectId);
      if (!isOwnerViewer && !isAdmin) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "unauthorized",
            message: `Caller ${auth.actorId} is not permitted on live viewing session ${sessionId}.`,
          },
          { status: 403, headers: SECURITY_HEADERS },
        );
      }

      const parsedAttempt = yield* request.json.pipe(
        Effect.flatMap((raw) => decodeViewerInputBody(raw)),
        Effect.map((decoded) => ({ ok: true as const, decoded })),
        Effect.catch((error) =>
          Effect.succeed(
            isBodyTooLargeError(error)
              ? ({ ok: false as const, tooLarge: true as const } as const)
              : ({
                  ok: true as const,
                  decoded: { attemptedInputKind: undefined },
                } as const),
          ),
        ),
      );
      if (!parsedAttempt.ok) {
        return HttpServerResponse.jsonUnsafe(
          { error: "payload_too_large", message: "Request body exceeds maximum allowed size." },
          { status: 413, headers: SECURITY_HEADERS },
        );
      }
      const attemptedInputKind = parsedAttempt.decoded.attemptedInputKind?.trim() || "http_input";

      return yield* stream
        .rejectViewerInput({
          sessionId,
          viewerId: auth.actorId,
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
    }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error))));
  });

  const handleRequest: LiveViewingHttpGateway["Service"]["handleRequest"] = Effect.fn(
    "LiveViewingHttpHandler.handleRequest",
  )(function* (request: HttpServerRequest.HttpServerRequest, session?: LiveViewingRpcSession) {
    const { pathname, search } = parseRequestUrl(request.url);
    const route = matchRoute(request.method, pathname);
    if (route === null) {
      return Option.none();
    }

    const auth = yield* resolveSession(request, session);
    if (!auth.ok) {
      return Option.some(auth.response);
    }

    switch (route.action) {
      case "rtc": {
        const empty = (status: number) =>
          Option.some(HttpServerResponse.empty({ status, headers: SECURITY_HEADERS }));
        if (!sfu) return empty(404);
        if (
          request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
          "application/json"
        )
          return empty(415);
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        if (!body || typeof body !== "object" || !("action" in body)) return empty(400);
        if (body.action === "watch" && !auth.session.scopes.includes(AuthOrchestrationReadScope))
          return empty(403);
        if (
          body.action === "publish" &&
          !auth.session.scopes.includes(AuthOrchestrationOperateScope)
        )
          return empty(403);
        const result = yield* sfu.signal(route.sessionId, auth, body);
        return "answer" in result
          ? Option.some(
              HttpServerResponse.jsonUnsafe(
                { answer: result.answer },
                { headers: SECURITY_HEADERS },
              ),
            )
          : empty(result.status);
      }
      case "state":
        return Option.some(yield* handleState(route.sessionId, auth));
      case "last-frame":
        return Option.some(yield* handleLastFrame(route.sessionId, request, search, auth));
      case "stream":
        return Option.some(yield* handleStream(route.sessionId, auth));
      case "publishable":
        return Option.some(yield* handlePublishable(search, auth));
      case "leave":
        return Option.some(yield* handleLeave(route.sessionId, auth));
      case "stop":
      case "frames":
        return Option.some(yield* handlePublish(route.action, route.sessionId, request, auth));
      case "input":
        return Option.some(yield* handleViewerInput(route.sessionId, request, auth));
    }
  });

  return LiveViewingHttpGateway.of({
    handleRequest,
  });
});

export const layerWith = (
  options: LiveViewingHttpHandlerOptions = {},
): Layer.Layer<LiveViewingHttpGateway, never, LiveViewingStreamPort | LiveViewingRelayPort> =>
  Layer.effect(LiveViewingHttpGateway, makeHttpGateway(options));

export const layer: Layer.Layer<
  LiveViewingHttpGateway,
  never,
  LiveViewingStreamPort | LiveViewingRelayPort
> = layerWith({ requirePayloadBytes: true });
