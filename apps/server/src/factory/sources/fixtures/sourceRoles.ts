import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { ProjectAccessCheck, ProjectMemberEntry } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ProjectRoleError, ProjectRolePort } from "../../roles/ProjectRolePort.ts";

export const PROJECT = ProjectId.make("project-sources");
export const OWNER = SteeringAuthorId.make("owner-1");
export const ALICE = SteeringAuthorId.make("member-alice");
export const VIEWER = SteeringAuthorId.make("member-viewer");

/** Members and permissions as M5's role store would report them; mutable so a test can remove one. */
export const makeRoles = () => {
  const members = new Map<string, { roles: ProjectMemberEntry["roles"]; submit: boolean }>([
    [OWNER, { roles: ["owner"], submit: true }],
    [ALICE, { roles: ["pm"], submit: true }],
    [VIEWER, { roles: ["developer"], submit: false }],
  ]);
  let failing = false;
  const guard = <A>(value: A) =>
    failing
      ? Effect.fail(new ProjectRoleError({ reason: "store", message: "roles unavailable" }))
      : Effect.succeed(value);
  const unused = () => Effect.die("not used by source identity");
  const service = ProjectRolePort.of({
    resolveActor: unused,
    // Request-level checks: the owner may steer and approve, a PM may steer only.
    canAccessRequest: (actorId, _requestId, action) => {
      const member = members.get(actorId);
      if (!member) return guard(false);
      if (member.roles.includes("owner")) return guard(true);
      return guard(
        action === "read_request" || (action === "steer" && member.roles.includes("pm")),
      );
    },
    listVisibleRequestIds: unused,
    bindRequestProject: unused,
    getProjectForRequest: unused,
    setRole: unused,
    revokeRole: unused,
    listProjectMembers: (projectId) =>
      guard(
        projectId !== PROJECT
          ? []
          : [...members].map(([actorId, member]) => ({
              actorId: SteeringAuthorId.make(actorId),
              displayName: TrimmedNonEmptyString.make(actorId),
              projectId,
              roles: member.roles,
              updatedAtMs: 0,
            })),
      ),
    canAccessProject: (check: ProjectAccessCheck) => {
      const member = check.projectId === PROJECT ? members.get(check.actorId) : undefined;
      if (!member) return guard(false);
      if (check.action === "manage_intake") return guard(member.roles.includes("owner"));
      return guard(member.submit);
    },
    hasSubmissionGrant: (actorId, projectId) =>
      guard(projectId === PROJECT && (members.get(actorId)?.submit ?? false)),
  });
  return {
    layer: Layer.succeed(ProjectRolePort, service),
    remove: (actorId: string) => members.delete(actorId),
    fail: () => {
      failing = true;
    },
    recover: () => {
      failing = false;
    },
  };
};
