import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SteeringAuthorId } from "./factorySteering.ts";

/**
 * C1-6: Multi-PM project roles and server-side project access control contracts.
 * Enforces strict project scoping so simultaneous PMs only access their own project's work.
 */

export const FactoryProjectRole = Schema.Literals([
  "pm",
  "developer",
  "operator",
  "owner",
  "workflow_admin",
  "gate_approver",
]);
export type FactoryProjectRole = typeof FactoryProjectRole.Type;

export const ProjectAccessAction = Schema.Literals([
  "read_request",
  "steer",
  "approve",
  "read_artifact",
  "read_snapshot",
  "publish_preview",
  "manage_fleet",
  "manage_intake",
  "author_workflow",
  "publish_workflow",
  "remove_approval_gate",
  "edit_prompt_templates",
]);
export type ProjectAccessAction = typeof ProjectAccessAction.Type;

export const ProjectPrincipal = Schema.Struct({
  actorId: SteeringAuthorId,
  displayName: TrimmedNonEmptyString,
  rolesByProject: Schema.Record(ProjectId, Schema.Array(FactoryProjectRole)),
  globalOperator: Schema.Boolean,
});
export type ProjectPrincipal = typeof ProjectPrincipal.Type;

export const ProjectAccessCheck = Schema.Struct({
  actorId: SteeringAuthorId,
  projectId: ProjectId,
  action: ProjectAccessAction,
});
export type ProjectAccessCheck = typeof ProjectAccessCheck.Type;

export const ProjectMemberEntry = Schema.Struct({
  actorId: SteeringAuthorId,
  displayName: TrimmedNonEmptyString,
  projectId: ProjectId,
  roles: Schema.Array(FactoryProjectRole),
  updatedAtMs: NonNegativeInt,
});
export type ProjectMemberEntry = typeof ProjectMemberEntry.Type;

export const FACTORY_ROLES_WS_METHODS = {
  whoami: "factory.roles.whoami",
  listProjectMembers: "factory.roles.listProjectMembers",
  setProjectRole: "factory.roles.setProjectRole",
  revokeProjectRole: "factory.roles.revokeProjectRole",
} as const;

export const FactoryRolesWhoamiInput = Schema.Struct({});
export type FactoryRolesWhoamiInput = typeof FactoryRolesWhoamiInput.Type;

export const FactoryRolesWhoamiResult = Schema.Struct({
  principal: ProjectPrincipal,
});
export type FactoryRolesWhoamiResult = typeof FactoryRolesWhoamiResult.Type;

export const FactoryRolesListProjectMembersInput = Schema.Struct({
  projectId: ProjectId,
});
export type FactoryRolesListProjectMembersInput = typeof FactoryRolesListProjectMembersInput.Type;

export const FactoryRolesListProjectMembersResult = Schema.Struct({
  members: Schema.Array(ProjectMemberEntry),
});
export type FactoryRolesListProjectMembersResult = typeof FactoryRolesListProjectMembersResult.Type;

export const FactoryRolesSetProjectRoleInput = Schema.Struct({
  projectId: ProjectId,
  actorId: SteeringAuthorId,
  displayName: Schema.optional(TrimmedNonEmptyString),
  role: FactoryProjectRole,
});
export type FactoryRolesSetProjectRoleInput = typeof FactoryRolesSetProjectRoleInput.Type;

export const FactoryRolesSetProjectRoleResult = Schema.Struct({
  member: ProjectMemberEntry,
});
export type FactoryRolesSetProjectRoleResult = typeof FactoryRolesSetProjectRoleResult.Type;

export const FactoryRolesRevokeProjectRoleInput = Schema.Struct({
  projectId: ProjectId,
  actorId: SteeringAuthorId,
  role: Schema.optional(FactoryProjectRole),
});
export type FactoryRolesRevokeProjectRoleInput = typeof FactoryRolesRevokeProjectRoleInput.Type;

export const FactoryRolesRevokeProjectRoleResult = Schema.Struct({
  revoked: Schema.Boolean,
  remainingRoles: Schema.Array(FactoryProjectRole),
});
export type FactoryRolesRevokeProjectRoleResult = typeof FactoryRolesRevokeProjectRoleResult.Type;

export class FactoryRolesError extends Schema.TaggedError<FactoryRolesError>()(
  "FactoryRolesError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "owner_required",
      "invalid_input",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
  },
) {}
