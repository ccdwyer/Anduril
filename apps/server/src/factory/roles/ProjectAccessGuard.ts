import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { ProjectAccessAction, ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { ProjectRoleError, ProjectRolePort, type ProjectRoleSession } from "./ProjectRolePort.ts";

// A PM's individual grant covers submission only. Polling and settlement still require manage_intake.
export const canSubmitWork = Effect.fn("ProjectAccessGuard.canSubmitWork")(function* (
  port: ProjectRolePort["Service"],
  actorId: SteeringAuthorId,
  projectId: ProjectId,
) {
  if (yield* port.canAccessProject({ actorId, projectId, action: "manage_intake" })) return true;
  if (!port.hasSubmissionGrant || !(yield* port.hasSubmissionGrant(actorId, projectId)))
    return false;
  return yield* port.canAccessProject({ actorId, projectId, action: "read_request" });
});

// A project policy can remove an action without revoking membership. List
// endpoints check each candidate once, independently of the number of rows.
export const permittedMemberProjects = Effect.fn("ProjectAccessGuard.permittedMemberProjects")(
  function* (
    port: ProjectRolePort["Service"],
    principal: ProjectPrincipal,
    action: ProjectAccessAction,
    candidates: Iterable<string> = Object.keys(principal.rolesByProject),
  ) {
    const allowed = new Set<ProjectId>();
    for (const key of new Set(candidates)) {
      const projectId = ProjectId.make(key);
      if (!principal.rolesByProject[projectId]?.length) continue;
      if (yield* port.canAccessProject({ actorId: principal.actorId, projectId, action }))
        allowed.add(projectId);
    }
    return allowed;
  },
);

// Older fleet records may predate the request map. Callers must still check
// each record's project, and a bound request cannot be authorized by a stale row.
export const readableRequestBinding = Effect.fn("ProjectAccessGuard.readableRequestBinding")(
  function* (
    port: ProjectRolePort["Service"],
    actorId: SteeringAuthorId,
    requestId: FactoryRequestId,
  ) {
    const bound = yield* port.getProjectForRequest(requestId);
    if (
      Option.isSome(bound) &&
      !(yield* port.canAccessRequest(actorId, requestId, "read_request"))
    ) {
      return yield* new ProjectRoleError({
        reason: "not_permitted",
        message: "Request is not accessible.",
      });
    }
    return bound;
  },
);

export interface ScopedResourceAccessInput {
  readonly requestId: FactoryRequestId;
  readonly projectId?: ProjectId;
}

export interface ScopedWriteableResourceAccessInput extends ScopedResourceAccessInput {
  readonly write?: boolean;
}

/**
 * C1-6 server-side project access guard enforcing strict multi-PM project isolation across
 * requests, verification artifacts, ambient snapshots, previews, and steering decisions.
 */
export class ProjectAccessGuard extends Context.Service<
  ProjectAccessGuard,
  {
    readonly requirePrincipal: (
      session: ProjectRoleSession,
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
    readonly assertProjectAccess: (
      session: ProjectRoleSession,
      projectId: ProjectId,
      action: ProjectAccessAction,
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
    readonly assertRequestAccess: (
      session: ProjectRoleSession,
      requestId: FactoryRequestId,
      action: ProjectAccessAction,
      expectedProjectId?: ProjectId,
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
    readonly assertArtifactAccess: (
      session: ProjectRoleSession,
      input: ScopedResourceAccessInput,
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
    readonly assertSnapshotAccess: (
      session: ProjectRoleSession,
      input: ScopedResourceAccessInput,
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
    readonly assertPreviewAccess: (
      session: ProjectRoleSession,
      input: ScopedWriteableResourceAccessInput,
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
    readonly assertDecisionAccess: (
      session: ProjectRoleSession,
      input: ScopedWriteableResourceAccessInput,
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
    readonly filterVisibleRequests: <T extends { readonly requestId: FactoryRequestId }>(
      session: ProjectRoleSession,
      items: ReadonlyArray<T>,
    ) => Effect.Effect<ReadonlyArray<T>, ProjectRoleError>;
    readonly assertProjectOwnerOrGlobalOperator: (
      session: ProjectRoleSession,
      projectId: ProjectId,
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
  }
>()("t3/factory/roles/ProjectAccessGuard") {}

const make = Effect.gen(function* () {
  const roles = yield* ProjectRolePort;

  const requirePrincipal: ProjectAccessGuard["Service"]["requirePrincipal"] = Effect.fn(
    "ProjectAccessGuard.requirePrincipal",
  )(function* (session) {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return yield* new ProjectRoleError({
        reason: "not_permitted",
        message: "MCP client tokens cannot act as project principals.",
      });
    }
    const principalOpt = yield* roles.resolveActor(session);
    if (Option.isNone(principalOpt)) {
      return yield* new ProjectRoleError({
        reason: "not_permitted",
        message: `Authenticated subject "${session.subject}" is not bound to any project principal.`,
      });
    }
    return principalOpt.value;
  });

  const assertProjectAccess: ProjectAccessGuard["Service"]["assertProjectAccess"] = Effect.fn(
    "ProjectAccessGuard.assertProjectAccess",
  )(function* (session, projectId, action) {
    const principal = yield* requirePrincipal(session);
    const allowed = yield* roles.canAccessProject({
      actorId: principal.actorId,
      projectId,
      action,
    });
    if (!allowed) {
      return yield* new ProjectRoleError({
        reason: "not_permitted",
        message: `Principal ${principal.actorId} is not permitted to perform "${action}" on project ${projectId}.`,
      });
    }
    return principal;
  });

  const assertRequestAccess: ProjectAccessGuard["Service"]["assertRequestAccess"] = Effect.fn(
    "ProjectAccessGuard.assertRequestAccess",
  )(function* (session, requestId, action, expectedProjectId) {
    const principal = yield* requirePrincipal(session);
    const projectOpt = yield* roles.getProjectForRequest(requestId);
    if (Option.isNone(projectOpt)) {
      return yield* new ProjectRoleError({
        reason: "not_permitted",
        message: `Request ${requestId} is not bound to any project accessible to ${principal.actorId}.`,
      });
    }
    if (expectedProjectId !== undefined && projectOpt.value !== expectedProjectId) {
      return yield* new ProjectRoleError({
        reason: "not_permitted",
        message: `Request ${requestId} does not belong to project ${expectedProjectId}.`,
      });
    }
    const allowed = yield* roles.canAccessRequest(principal.actorId, requestId, action);
    if (!allowed) {
      return yield* new ProjectRoleError({
        reason: "not_permitted",
        message: `Principal ${principal.actorId} is not permitted to perform "${action}" on request ${requestId} (project ${projectOpt.value}).`,
      });
    }
    return principal;
  });

  const assertArtifactAccess: ProjectAccessGuard["Service"]["assertArtifactAccess"] = Effect.fn(
    "ProjectAccessGuard.assertArtifactAccess",
  )(function* (session, input) {
    return yield* assertRequestAccess(session, input.requestId, "read_artifact", input.projectId);
  });

  const assertSnapshotAccess: ProjectAccessGuard["Service"]["assertSnapshotAccess"] = Effect.fn(
    "ProjectAccessGuard.assertSnapshotAccess",
  )(function* (session, input) {
    return yield* assertRequestAccess(session, input.requestId, "read_snapshot", input.projectId);
  });

  const assertPreviewAccess: ProjectAccessGuard["Service"]["assertPreviewAccess"] = Effect.fn(
    "ProjectAccessGuard.assertPreviewAccess",
  )(function* (session, input) {
    const action: ProjectAccessAction = input.write ? "publish_preview" : "read_request";
    return yield* assertRequestAccess(session, input.requestId, action, input.projectId);
  });

  const assertDecisionAccess: ProjectAccessGuard["Service"]["assertDecisionAccess"] = Effect.fn(
    "ProjectAccessGuard.assertDecisionAccess",
  )(function* (session, input) {
    const action: ProjectAccessAction = input.write ? "approve" : "read_request";
    return yield* assertRequestAccess(session, input.requestId, action, input.projectId);
  });

  const filterVisibleRequests: ProjectAccessGuard["Service"]["filterVisibleRequests"] = Effect.fn(
    "ProjectAccessGuard.filterVisibleRequests",
  )(function* (session, items) {
    const principal = yield* requirePrincipal(session);
    if (items.length === 0) return [];
    const visibleIds = yield* roles.listVisibleRequestIds(
      principal.actorId,
      items.map((item) => item.requestId),
    );
    const visibleSet = new Set<string>(visibleIds);
    return items.filter((item) => visibleSet.has(item.requestId));
  });

  const assertProjectOwnerOrGlobalOperator: ProjectAccessGuard["Service"]["assertProjectOwnerOrGlobalOperator"] =
    Effect.fn("ProjectAccessGuard.assertProjectOwnerOrGlobalOperator")(
      function* (session, projectId) {
        const principal = yield* requirePrincipal(session);
        const projectRoles = principal.rolesByProject[projectId] ?? [];
        if (!principal.globalOperator && !projectRoles.includes("owner")) {
          return yield* new ProjectRoleError({
            reason: "owner_required",
            message: `Principal ${principal.actorId} must be an owner of project ${projectId} or a global operator.`,
          });
        }
        return principal;
      },
    );

  return ProjectAccessGuard.of({
    requirePrincipal,
    assertProjectAccess,
    assertRequestAccess,
    assertArtifactAccess,
    assertSnapshotAccess,
    assertPreviewAccess,
    assertDecisionAccess,
    filterVisibleRequests,
    assertProjectOwnerOrGlobalOperator,
  });
});

export const layer: Layer.Layer<ProjectAccessGuard, never, ProjectRolePort> = Layer.effect(
  ProjectAccessGuard,
  make,
);
