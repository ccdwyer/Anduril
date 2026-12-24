// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 payload digest for audited viewer grants.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  FactoryLiveViewingError,
  type FactoryLiveViewingGrantRunViewerInput,
  type FactoryLiveViewingGrantRunViewerResult,
} from "@t3tools/contracts/factoryLiveViewing";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import { OrgRolePolicyPort } from "../../org/policies/OrgRolePolicyPort.ts";
import { LiveViewingRpcGateway, type LiveViewingRpcSession } from "../ports/LiveViewingGateways.ts";
import { LiveViewingPolicyPort } from "../ports/LiveViewingPolicyPort.ts";
import { LiveViewingStreamPort } from "../ports/LiveViewingStreamPort.ts";
import { isTerminalStreamState } from "../stream/StreamStateMachine.ts";

const sha256Hex = (input: string): string =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

export type GrantRunViewerRpcInput = FactoryLiveViewingGrantRunViewerInput;
export type GrantRunViewerRpcResult = FactoryLiveViewingGrantRunViewerResult;

export type LiveViewingRpcService = LiveViewingRpcGateway["Service"];

const OWNER_OR_OPERATOR_ROLES: ReadonlySet<FactoryProjectRole> = new Set(["owner", "operator"]);
const PROJECT_ADMIN_ROLES: ReadonlySet<FactoryProjectRole> = new Set([
  "owner",
  "operator",
  "workflow_admin",
]);

export interface LiveViewingRpcOptions {
  /**
   * Optional role resolver allowing host runtimes or tests to supply project RBAC roles for the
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
  if (subject === MCP_CLIENT_SUBJECT) {
    return yield* new FactoryLiveViewingError({
      reason: "unauthorized",
      ...(projectId !== undefined ? { projectId } : {}),
      message: "MCP client tokens cannot invoke live viewing RPC methods.",
    });
  }
  return SteeringAuthorId.make(subject);
});

export const makeRpcGateway = Effect.fn("LiveViewingRpc.make")(function* (
  options: LiveViewingRpcOptions = {},
): Effect.fn.Return<LiveViewingRpcService, never, LiveViewingPolicyPort | LiveViewingStreamPort> {
  const policy = yield* LiveViewingPolicyPort;
  const stream = yield* LiveViewingStreamPort;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedOrgRolePolicy = yield* Effect.serviceOption(OrgRolePolicyPort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);

  const resolveProjectActorRoles = Effect.fn("LiveViewingRpc.resolveProjectActorRoles")(function* (
    session: LiveViewingRpcSession,
    projectId: ProjectId,
  ): Effect.fn.Return<
    {
      readonly actorId: SteeringAuthorId;
      readonly roles: ReadonlyArray<FactoryProjectRole>;
      readonly hasPolicySource: boolean;
    },
    FactoryLiveViewingError
  > {
    const rawActorId = yield* requireActorId(session, projectId);

    if (options.resolveActorRoles !== undefined) {
      const customRoles = yield* options.resolveActorRoles(session, projectId);
      if (customRoles !== undefined) {
        return {
          actorId: rawActorId,
          roles: customRoles,
          hasPolicySource: true,
        };
      }
    }

    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    const orgRolePolicyOpt = Option.orElse(
      yield* Effect.serviceOption(OrgRolePolicyPort),
      () => constructedOrgRolePolicy,
    );

    let actorId = rawActorId;
    let rolesFromPrincipal: ReadonlyArray<FactoryProjectRole> = [];
    let isGlobalOperator = false;

    if (Option.isSome(projectRolesOpt)) {
      const principalOpt = yield* projectRolesOpt.value
        .resolveActor(session)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(principalOpt))
        return yield* new FactoryLiveViewingError({
          reason: "unauthorized",
          projectId,
          message: "No project identity is bound to this session.",
        });
      actorId = principalOpt.value.actorId;
      isGlobalOperator = principalOpt.value.globalOperator;
      rolesFromPrincipal = principalOpt.value.rolesByProject[projectId] ?? [];
    }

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
      return {
        actorId,
        roles: decision.allowed ? decision.matchedRoles : [],
        hasPolicySource: true,
      };
    }

    if (Option.isSome(projectRolesOpt)) {
      const effectiveRoles: ReadonlyArray<FactoryProjectRole> = isGlobalOperator
        ? rolesFromPrincipal.length > 0
          ? rolesFromPrincipal
          : ["owner"]
        : rolesFromPrincipal;
      return {
        actorId,
        roles: effectiveRoles,
        hasPolicySource: true,
      };
    }

    return {
      actorId,
      roles: [],
      hasPolicySource: false,
    };
  });

  const requireProjectRole = Effect.fn("LiveViewingRpc.requireProjectRole")(function* (
    session: LiveViewingRpcSession,
    projectId: ProjectId,
    allowedRoles: ReadonlySet<FactoryProjectRole>,
    actionLabel: string,
  ) {
    const resolved = yield* resolveProjectActorRoles(session, projectId);
    if (!resolved.hasPolicySource || !resolved.roles.some((role) => allowedRoles.has(role))) {
      return yield* new FactoryLiveViewingError({
        reason: "unauthorized",
        projectId,
        message: `Actor ${resolved.actorId} is not permitted to ${actionLabel} on project ${projectId}.`,
      });
    }
    return resolved;
  });

  const getProjectSetting: LiveViewingRpcGateway["Service"]["getProjectSetting"] = Effect.fn(
    "LiveViewingRpc.getProjectSetting",
  )(function* (input, session) {
    const resolved = yield* resolveProjectActorRoles(session, input.projectId);
    // R2-S4-16: Require project membership (read_request) before returning live viewing settings.
    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    if (options.resolveActorRoles === undefined && Option.isSome(projectRolesOpt)) {
      const canAccess = yield* projectRolesOpt.value
        .canAccessProject({
          actorId: resolved.actorId,
          projectId: input.projectId,
          action: "read_request",
        })
        .pipe(Effect.orElseSucceed(() => false));
      if (!canAccess) {
        return yield* new FactoryLiveViewingError({
          reason: "unauthorized",
          projectId: input.projectId,
          message: `Actor ${resolved.actorId} is not a member of project ${input.projectId}.`,
        });
      }
    } else if (resolved.hasPolicySource && resolved.roles.length === 0) {
      return yield* new FactoryLiveViewingError({
        reason: "unauthorized",
        projectId: input.projectId,
        message: `Actor ${resolved.actorId} is not permitted to inspect live viewing settings for project ${input.projectId}.`,
      });
    }
    const setting = yield* policy.getProjectSetting(input.projectId);
    return { setting };
  });

  const grantRunViewer: LiveViewingRpcService["grantRunViewer"] = Effect.fn(
    "LiveViewingRpc.grantRunViewer",
  )(function* (input, session) {
    // R2-S4-01: Only project owner or operator may grant per-run live viewing access.
    const resolved = yield* requireProjectRole(
      session,
      input.projectId,
      OWNER_OR_OPERATOR_ROLES,
      "grant live viewing viewer access",
    );
    // R3-B-03: Verify via ProjectRolePort (when bound) that input.runId does not belong to another project.
    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    if (Option.isSome(projectRolesOpt)) {
      const boundProjectOpt = yield* projectRolesOpt.value
        .getProjectForRequest(FactoryRequestId.make(input.runId))
        .pipe(Effect.orElseSucceed(() => Option.none<ProjectId>()));
      if (Option.isSome(boundProjectOpt) && boundProjectOpt.value !== input.projectId) {
        return yield* new FactoryLiveViewingError({
          reason: "unauthorized",
          projectId: input.projectId,
          message: `Run ${input.runId} belongs to project ${boundProjectOpt.value} and cannot be granted under project ${input.projectId}.`,
        });
      }
    }
    const grantedAtMs = yield* Clock.currentTimeMillis;
    yield* policy.grantRunViewerAccess({
      projectId: input.projectId,
      runId: input.runId,
      viewerId: input.viewerId,
      grantedBy: resolved.actorId,
      grantedAtMs,
    });

    const auditLog = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAuditLog,
    );
    if (Option.isSome(auditLog)) {
      yield* auditLog.value
        .append({
          actorId: resolved.actorId,
          projectId: input.projectId,
          category: "role",
          entityId: `${input.runId}:${input.viewerId}`,
          summary: `Granted live viewing access to viewer ${input.viewerId} for run ${input.runId} on project ${input.projectId}`,
          payloadSha256: sha256Hex(
            `grant_run_viewer|${input.projectId}|${input.runId}|${input.viewerId}|${resolved.actorId}|${grantedAtMs}`,
          ),
          createdAtMs: grantedAtMs,
        })
        .pipe(Effect.ignore);
    }

    return {
      projectId: input.projectId,
      runId: input.runId,
      viewerId: input.viewerId,
      grantedBy: resolved.actorId,
      grantedAtMs,
    };
  });

  const setProjectEnabled: LiveViewingRpcGateway["Service"]["setProjectEnabled"] = Effect.fn(
    "LiveViewingRpc.setProjectEnabled",
  )(function* (input, session) {
    const resolved = yield* resolveProjectActorRoles(session, input.projectId);
    return yield* policy.setProjectEnabled({
      projectId: input.projectId,
      enabled: input.enabled,
      actorId: resolved.actorId,
      ...(resolved.hasPolicySource ? { actorRoles: resolved.roles } : {}),
    });
  });

  const issueViewerGrant: LiveViewingRpcGateway["Service"]["issueViewerGrant"] = Effect.fn(
    "LiveViewingRpc.issueViewerGrant",
  )(function* (input, session) {
    const resolved = yield* resolveProjectActorRoles(session, input.projectId);
    // S4-08: Never allow a caller to request a media grant token for another viewerId.
    if (input.viewerId !== undefined && input.viewerId !== resolved.actorId) {
      return yield* new FactoryLiveViewingError({
        reason: "unauthorized",
        projectId: input.projectId,
        message: `Actor ${resolved.actorId} cannot request a live viewing grant for another viewer (${input.viewerId}).`,
      });
    }
    const grant = yield* policy.issueMediaGrant({
      projectId: input.projectId,
      runId: input.runId,
      viewerId: resolved.actorId,
      networkPath: input.networkPath,
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(resolved.hasPolicySource ? { actorRoles: resolved.roles } : {}),
    });
    return { grant };
  });

  const revokeViewer: LiveViewingRpcGateway["Service"]["revokeViewer"] = Effect.fn(
    "LiveViewingRpc.revokeViewer",
  )(function* (input, session) {
    // S4-09: Only project owner or operator may revoke viewer grants/sessions.
    const resolved = yield* requireProjectRole(
      session,
      input.projectId,
      OWNER_OR_OPERATOR_ROLES,
      "revoke live viewing viewer access",
    );
    return yield* policy.revokeViewer({
      projectId: input.projectId,
      viewerId: input.viewerId,
      actorId: resolved.actorId,
      actorRoles: resolved.roles,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
  });

  const startSession: LiveViewingRpcGateway["Service"]["startSession"] = Effect.fn(
    "LiveViewingRpc.startSession",
  )(function* (input, session) {
    const rawActorId = yield* requireActorId(session);
    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    let actorId = rawActorId;
    if (Option.isSome(projectRolesOpt)) {
      const principalOpt = yield* projectRolesOpt.value
        .resolveActor(session)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(principalOpt))
        return yield* new FactoryLiveViewingError({
          reason: "unauthorized",
          message: "No project identity is bound to this session.",
        });
      actorId = principalOpt.value.actorId;
    }

    // S4-08: Authenticated session subject must match grant.viewerId.
    const sessionView = yield* stream.startSession({
      grantId: input.grantId,
      accessToken: input.accessToken,
      captureSourceId: input.captureSourceId,
      expectedViewerId: actorId,
    });
    return { session: sessionView };
  });

  const authorizeCaptureSource: LiveViewingRpcGateway["Service"]["authorizeCaptureSource"] =
    Effect.fn("LiveViewingRpc.authorizeCaptureSource")(function* (input, session) {
      yield* requireActorId(session);
      const found = yield* stream.getSession(input.sessionId);
      if (Option.isNone(found)) {
        return yield* new FactoryLiveViewingError({
          reason: "session_not_found",
          sessionId: input.sessionId,
          message: `Live viewing session ${input.sessionId} not found.`,
        });
      }

      const existingSession = found.value;
      // S4-09: Require owner/operator on the session's project AND refuse viewer self-authorization.
      const resolved = yield* requireProjectRole(
        session,
        existingSession.projectId,
        OWNER_OR_OPERATOR_ROLES,
        "authorize a capture source change",
      );
      if (resolved.actorId === existingSession.viewerId) {
        return yield* new FactoryLiveViewingError({
          reason: "unauthorized",
          projectId: existingSession.projectId,
          sessionId: existingSession.sessionId,
          message: `Viewer ${resolved.actorId} cannot self-authorize a capture source change on their own live viewing session.`,
        });
      }

      const sessionView = yield* stream.authorizeCaptureSource({
        sessionId: input.sessionId,
        captureSourceId: input.captureSourceId,
        actorId: resolved.actorId,
      });
      return { session: sessionView };
    });

  const reportStreamEvent: LiveViewingRpcGateway["Service"]["reportStreamEvent"] = Effect.fn(
    "LiveViewingRpc.reportStreamEvent",
  )(function* (input, session) {
    yield* requireActorId(session);
    const found = yield* stream.getSession(input.sessionId);
    if (Option.isNone(found)) {
      return yield* new FactoryLiveViewingError({
        reason: "session_not_found",
        sessionId: input.sessionId,
        message: `Live viewing session ${input.sessionId} not found.`,
      });
    }

    // S4-09: Stream lifecycle events require operator/producer authority on the session's project.
    yield* requireProjectRole(
      session,
      found.value.projectId,
      PROJECT_ADMIN_ROLES,
      "report live viewing stream events",
    );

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
  )(function* (input, session) {
    yield* requireActorId(session);
    const found = yield* stream.getSession(input.sessionId);
    if (Option.isNone(found)) {
      return yield* new FactoryLiveViewingError({
        reason: "session_not_found",
        sessionId: input.sessionId,
        message: `Live viewing session ${input.sessionId} not found.`,
      });
    }

    // S4-09 & R2-S4-11: Restrict session state reads to an authorized session.viewerId or project admin.
    const existingSession = found.value;
    const resolved = yield* resolveProjectActorRoles(session, existingSession.projectId);
    const isViewer = resolved.actorId === existingSession.viewerId;
    const isProjectAdmin =
      resolved.hasPolicySource && resolved.roles.some((role) => PROJECT_ADMIN_ROLES.has(role));

    if (!isProjectAdmin) {
      if (!isViewer) {
        return yield* new FactoryLiveViewingError({
          reason: "unauthorized",
          projectId: existingSession.projectId,
          sessionId: existingSession.sessionId,
          message: `Actor ${resolved.actorId} is not permitted to inspect live viewing session ${existingSession.sessionId}.`,
        });
      }

      if (!isTerminalStreamState(existingSession.state)) {
        const stillAuthorized = yield* policy.isViewerAuthorizedForRun({
          projectId: existingSession.projectId,
          runId: existingSession.runId,
          viewerId: resolved.actorId,
        });
        const projectRolesOpt = Option.orElse(
          yield* Effect.serviceOption(ProjectRolePort),
          () => constructedProjectRoles,
        );
        const stillMember =
          options.resolveActorRoles === undefined && Option.isSome(projectRolesOpt)
            ? yield* projectRolesOpt.value
                .canAccessProject({
                  actorId: resolved.actorId,
                  projectId: existingSession.projectId,
                  action: "read_request",
                })
                .pipe(Effect.orElseSucceed(() => false))
            : !resolved.hasPolicySource || resolved.roles.length > 0;

        if (!stillAuthorized || !stillMember) {
          return yield* new FactoryLiveViewingError({
            reason: "unauthorized",
            projectId: existingSession.projectId,
            sessionId: existingSession.sessionId,
            message: `Viewer ${resolved.actorId} is no longer authorized for live viewing session ${existingSession.sessionId}.`,
          });
        }
      }
    }

    return { session: existingSession };
  });

  const service: LiveViewingRpcService = {
    getProjectSetting,
    setProjectEnabled,
    grantRunViewer,
    issueViewerGrant,
    revokeViewer,
    startSession,
    authorizeCaptureSource,
    reportStreamEvent,
    getSessionState,
  };
  return service;
});

export const layerWith = (
  options: LiveViewingRpcOptions = {},
): Layer.Layer<LiveViewingRpcGateway, never, LiveViewingPolicyPort | LiveViewingStreamPort> =>
  Layer.effect(
    LiveViewingRpcGateway,
    makeRpcGateway(options).pipe(Effect.map((service) => LiveViewingRpcGateway.of(service))),
  );

export const layer: Layer.Layer<
  LiveViewingRpcGateway,
  never,
  LiveViewingPolicyPort | LiveViewingStreamPort
> = layerWith();
