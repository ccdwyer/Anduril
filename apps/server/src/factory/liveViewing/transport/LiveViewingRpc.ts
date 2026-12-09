import {
  FactoryLiveViewingError,
  type FactoryProjectRole,
  type ProjectId,
  SteeringAuthorId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { LiveViewingRpcGateway, type LiveViewingRpcSession } from "../ports/LiveViewingGateways.ts";
import { LiveViewingPolicyPort } from "../ports/LiveViewingPolicyPort.ts";
import { LiveViewingStreamPort } from "../ports/LiveViewingStreamPort.ts";

export interface LiveViewingRpcOptions {
  /**
   * Optional role resolver allowing host runtimes to supply project RBAC roles for the
   * authenticated WS RPC session when calling `LiveViewingPolicyPort`.
   */
  readonly resolveActorRoles?: (
    session: LiveViewingRpcSession,
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<FactoryProjectRole> | undefined>;
}

const requireActorId = Effect.fn("LiveViewingRpc.requireActorId")(function* (
  session: LiveViewingRpcSession,
  projectId?: ProjectId,
) {
  const subject = session.subject.trim();
  if (subject.length === 0) {
    return yield* new FactoryLiveViewingError({
      reason: "unauthorized",
      ...(projectId !== undefined ? { projectId } : {}),
      message: "Authenticated session subject is required for live viewing actions.",
    });
  }
  return SteeringAuthorId.make(subject);
});

const makeRpcGateway = Effect.fn("LiveViewingRpc.make")(function* (
  options: LiveViewingRpcOptions = {},
) {
  const policy = yield* LiveViewingPolicyPort;
  const stream = yield* LiveViewingStreamPort;

  const resolveRoles = (session: LiveViewingRpcSession, projectId: ProjectId) =>
    options.resolveActorRoles !== undefined
      ? options.resolveActorRoles(session, projectId)
      : Effect.undefined;

  const getProjectSetting: LiveViewingRpcGateway["Service"]["getProjectSetting"] = Effect.fn(
    "LiveViewingRpc.getProjectSetting",
  )(function* (input) {
    const setting = yield* policy.getProjectSetting(input.projectId);
    return { setting };
  });

  const setProjectEnabled: LiveViewingRpcGateway["Service"]["setProjectEnabled"] = Effect.fn(
    "LiveViewingRpc.setProjectEnabled",
  )(function* (input, session) {
    const actorId = yield* requireActorId(session, input.projectId);
    const actorRoles = yield* resolveRoles(session, input.projectId);
    return yield* policy.setProjectEnabled({
      projectId: input.projectId,
      enabled: input.enabled,
      actorId,
      ...(actorRoles !== undefined ? { actorRoles } : {}),
    });
  });

  const issueViewerGrant: LiveViewingRpcGateway["Service"]["issueViewerGrant"] = Effect.fn(
    "LiveViewingRpc.issueViewerGrant",
  )(function* (input, session) {
    const viewerId =
      input.viewerId !== undefined
        ? input.viewerId
        : yield* requireActorId(session, input.projectId);
    const actorRoles = yield* resolveRoles(session, input.projectId);
    const grant = yield* policy.issueMediaGrant({
      projectId: input.projectId,
      runId: input.runId,
      viewerId,
      networkPath: input.networkPath,
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(actorRoles !== undefined ? { actorRoles } : {}),
    });
    return { grant };
  });

  const revokeViewer: LiveViewingRpcGateway["Service"]["revokeViewer"] = Effect.fn(
    "LiveViewingRpc.revokeViewer",
  )(function* (input, session) {
    const actorId = yield* requireActorId(session, input.projectId);
    return yield* policy.revokeViewer({
      projectId: input.projectId,
      viewerId: input.viewerId,
      actorId,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
  });

  const startSession: LiveViewingRpcGateway["Service"]["startSession"] = Effect.fn(
    "LiveViewingRpc.startSession",
  )(function* (input) {
    const sessionView = yield* stream.startSession({
      grantId: input.grantId,
      accessToken: input.accessToken,
      captureSourceId: input.captureSourceId,
    });
    return { session: sessionView };
  });

  const authorizeCaptureSource: LiveViewingRpcGateway["Service"]["authorizeCaptureSource"] =
    Effect.fn("LiveViewingRpc.authorizeCaptureSource")(function* (input, session) {
      const actorId = yield* requireActorId(session);
      const sessionView = yield* stream.authorizeCaptureSource({
        sessionId: input.sessionId,
        captureSourceId: input.captureSourceId,
        actorId,
      });
      return { session: sessionView };
    });

  const reportStreamEvent: LiveViewingRpcGateway["Service"]["reportStreamEvent"] = Effect.fn(
    "LiveViewingRpc.reportStreamEvent",
  )(function* (input) {
    const sessionView = yield* stream.reportStreamEvent({
      sessionId: input.sessionId,
      kind: input.kind,
      ...(input.captureSourceId !== undefined ? { captureSourceId: input.captureSourceId } : {}),
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
    });
    return { session: sessionView };
  });

  const getSessionState: LiveViewingRpcGateway["Service"]["getSessionState"] = Effect.fn(
    "LiveViewingRpc.getSessionState",
  )(function* (input) {
    const found = yield* stream.getSession(input.sessionId);
    if (Option.isNone(found)) {
      return yield* new FactoryLiveViewingError({
        reason: "session_not_found",
        sessionId: input.sessionId,
        message: `Live viewing session ${input.sessionId} not found.`,
      });
    }
    return { session: found.value };
  });

  return LiveViewingRpcGateway.of({
    getProjectSetting,
    setProjectEnabled,
    issueViewerGrant,
    revokeViewer,
    startSession,
    authorizeCaptureSource,
    reportStreamEvent,
    getSessionState,
  });
});

export const layerWith = (
  options: LiveViewingRpcOptions = {},
): Layer.Layer<LiveViewingRpcGateway, never, LiveViewingPolicyPort | LiveViewingStreamPort> =>
  Layer.effect(LiveViewingRpcGateway, makeRpcGateway(options));

export const layer: Layer.Layer<
  LiveViewingRpcGateway,
  never,
  LiveViewingPolicyPort | LiveViewingStreamPort
> = layerWith();
