import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrgProjectPolicyOverride, OrgRolePolicyRule } from "@t3tools/contracts/factoryOrg";
import type { FactoryProjectRole, ProjectAccessAction } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class OrgRolePolicyPortError extends Schema.TaggedError<OrgRolePolicyPortError>()(
  "OrgRolePolicyPortError",
  {
    reason: Schema.Literals(["not_found", "not_permitted", "invalid_input", "store"]),
    message: Schema.String,
  },
) {}

/**
 * E-5 default project-scoped role policy matrix seeded from Milestone D's frozen editor role list.
 */
export const DEFAULT_ORG_ROLE_POLICIES: ReadonlyArray<OrgRolePolicyRule> = [
  {
    role: "pm",
    allowedActions: [
      "read_request",
      "steer",
      "approve",
      "read_artifact",
      "read_snapshot",
      "open_pr",
    ],
    projectScoped: true,
  },
  {
    role: "developer",
    allowedActions: [
      "read_request",
      "read_artifact",
      "read_snapshot",
      "publish_preview",
      "open_pr",
      "manage_intake",
    ],
    projectScoped: true,
  },
  {
    role: "gate_approver",
    allowedActions: ["read_request", "approve", "read_artifact", "read_snapshot"],
    projectScoped: true,
  },
  {
    role: "workflow_admin",
    allowedActions: [
      "read_request",
      "read_artifact",
      "read_snapshot",
      "author_workflow",
      "publish_workflow",
      "edit_prompt_templates",
    ],
    projectScoped: true,
  },
  {
    role: "operator",
    allowedActions: [
      "read_request",
      "read_artifact",
      "read_snapshot",
      "publish_preview",
      "manage_fleet",
      "manage_intake",
      "author_workflow",
      "publish_workflow",
      "edit_prompt_templates",
    ],
    projectScoped: true,
  },
  {
    role: "owner",
    allowedActions: [
      "read_request",
      "steer",
      "approve",
      "open_pr",
      "read_artifact",
      "read_snapshot",
      "publish_preview",
      "manage_fleet",
      "manage_intake",
      "author_workflow",
      "publish_workflow",
      "remove_approval_gate",
      "edit_prompt_templates",
    ],
    projectScoped: true,
  },
];

export interface AuthorizeOrgActionInput {
  readonly actorId: SteeringAuthorId;
  readonly projectId: ProjectId;
  readonly action: ProjectAccessAction;
}

export interface AuthorizeOrgActionResult {
  readonly allowed: boolean;
  readonly matchedRoles: ReadonlyArray<FactoryProjectRole>;
  readonly reason: string | null;
}

export interface SetProjectPolicyInput {
  readonly projectId: ProjectId;
  readonly role: FactoryProjectRole;
  readonly allowedActions: ReadonlyArray<ProjectAccessAction>;
  readonly expectedActions?: ReadonlyArray<ProjectAccessAction>;
  readonly actorId: SteeringAuthorId;
  readonly updatedAtMs?: number;
}

export interface ListOrgPoliciesResult {
  readonly defaults: ReadonlyArray<OrgRolePolicyRule>;
  readonly overrides: ReadonlyArray<OrgProjectPolicyOverride>;
}

/**
 * E-5 port: enforces project-scoped role policies across views, steering, approvals, artifacts,
 * snapshots, authoring, and org operator endpoints.
 */
export class OrgRolePolicyPort extends Context.Service<
  OrgRolePolicyPort,
  {
    readonly authorize: (
      input: AuthorizeOrgActionInput,
    ) => Effect.Effect<AuthorizeOrgActionResult, OrgRolePolicyPortError>;
    readonly setProjectPolicy: (
      input: SetProjectPolicyInput,
    ) => Effect.Effect<OrgProjectPolicyOverride, OrgRolePolicyPortError>;
    readonly listPolicies: (
      projectId?: ProjectId,
    ) => Effect.Effect<ListOrgPoliciesResult, OrgRolePolicyPortError>;
  }
>()("t3/factory/org/policies/OrgRolePolicyPort") {}
