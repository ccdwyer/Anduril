import * as Schema from "effect/Schema";

import {
  ForwardCompatibleOptional,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderOptionChoice } from "./model.ts";
import {
  FactoryProducts,
  FactoryBuilderProvider,
  FactoryModelPrice,
  PlainSiteRefusal,
} from "./factoryPlugins.ts";
import { FactoryProjectRole } from "./factoryProjectRole.ts";
import { SteeringAuthorId } from "./factorySteering.ts";

/**
 * C1-6: Multi-PM project roles and server-side project access control contracts.
 * Enforces strict project scoping so simultaneous PMs only access their own project's work.
 */

export {
  CHAT_RELEASE_DECISION_SUFFIX,
  CHAT_RELEASE_STEP_ID,
  chatReleaseDecisionId,
  chatReleaseProblem,
  isChatReleaseDecisionId,
  decisionGateRole,
  FactoryProjectRole,
  isReleaseGateRole,
  meetsGateRole,
  STRICT_ROLE_STRENGTH,
} from "./factoryProjectRole.ts";

export const ProjectAccessAction = Schema.Literals([
  "read_request",
  "steer",
  "approve",
  "read_artifact",
  "read_snapshot",
  "publish_preview",
  "open_pr",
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

/**
 * Choosing a build computer sends the project's files to it and may spend from its account, so it
 * takes both the server owner's and the project owner's authority.
 */
export const canChooseBuilder = (
  principal: Pick<ProjectPrincipal, "globalOperator" | "rolesByProject">,
  projectId: ProjectId,
) => principal.globalOperator && !!principal.rolesByProject[projectId]?.includes("owner");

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
  expiresAtMsByRole: Schema.optionalKey(
    Schema.Record(FactoryProjectRole, Schema.optionalKey(NonNegativeInt)),
  ),
  submitWork: Schema.optionalKey(Schema.Boolean),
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
  readinessFor: Schema.optionalKey(SteeringAuthorId),
  submissionFor: Schema.optionalKey(SteeringAuthorId),
});
export type FactoryRolesListProjectMembersInput = typeof FactoryRolesListProjectMembersInput.Type;

export const FactoryVerifierHold = Schema.Literals([
  "server",
  "missing",
  "disabled",
  "review",
  "invalid",
  "unavailable",
]);

const SetupPermission = Schema.Literals(["allowed", "read_only", "role_required", "unavailable"]);

export const FactoryRolesListProjectMembersResult = Schema.Struct({
  members: Schema.Array(ProjectMemberEntry),
  requestAccess: Schema.optionalKey(
    Schema.Struct({ steer: SetupPermission, approve: SetupPermission }),
  ),
  projectProducts: Schema.optionalKey(
    Schema.Struct({
      choice: FactoryProducts,
      updatedAtMs: NonNegativeInt,
      phones: Schema.Array(Schema.Literals(["ios", "android"])),
    }),
  ),
  phoneChecks: Schema.optionalKey(
    Schema.Struct({
      ios: Schema.optionalKey(Schema.NullOr(Schema.String)),
      android: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  mobileVerifiers: Schema.optionalKey(
    Schema.Struct({
      ios: Schema.NullOr(FactoryVerifierHold),
      android: Schema.NullOr(FactoryVerifierHold),
    }),
  ),
  submission: Schema.optionalKey(
    Schema.Struct({ actorId: SteeringAuthorId, projectId: ProjectId, access: SetupPermission }),
  ),
  submitterId: Schema.optionalKey(Schema.NullOr(SteeringAuthorId)),
  canBecomeOwner: Schema.optionalKey(Schema.Boolean),
  /** A ready builder computer while builds still run on this server. Sent only to a caller who can choose it. */
  idleBuilder: Schema.optionalKey(Schema.String),
  readiness: Schema.optionalKey(
    Schema.Struct({
      actorId: SteeringAuthorId,
      projectId: ProjectId,
      projectCommandsReady: Schema.optionalKey(Schema.Boolean),
      suggestedProducts: Schema.optionalKey(Schema.NullOr(FactoryProducts)),
      mobileVerifierBindings: Schema.optionalKey(Schema.Array(Schema.Literals(["ios", "android"]))),
      secondReview: Schema.optionalKey(
        Schema.Union([
          Schema.Literal("custom"),
          Schema.Struct({
            model: Schema.String,
            effort: Schema.String,
            legacy: Schema.optionalKey(Schema.Literal(true)),
          }),
        ]),
      ),
      latestWorkflowVersion: Schema.optionalKey(PositiveInt),
      workflowVersion: Schema.optionalKey(
        Schema.NullOr(Schema.Union([PositiveInt, Schema.Literal("unavailable")])),
      ),
      webBuild: Schema.optionalKey(
        Schema.Literals(["missing", "disabled", "review", "invalid", "configured", "unavailable"]),
      ),
      defaultProvider: Schema.optionalKey(
        Schema.Literals([
          "configured",
          "unassigned",
          "ambiguous",
          "unsupported",
          "unavailable",
          "checking",
        ]),
      ),
      defaultModelProblem: Schema.optionalKey(
        Schema.Union([
          Schema.Struct({ reason: Schema.Literal("unset") }),
          Schema.Struct({ reason: Schema.Literal("not_offered"), model: Schema.String }),
        ]),
      ),
      remoteBuilder: Schema.optionalKey(Schema.Boolean),
      defaultModel: Schema.optionalKey(
        Schema.Struct({
          providerFamily: FactoryBuilderProvider,
          model: Schema.String,
          effort: Schema.optionalKey(TrimmedNonEmptyString),
          source: Schema.Literals(["project", "server"]),
          updatedAtMs: Schema.optionalKey(NonNegativeInt),
        }),
      ),
      modelChoices: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            providerFamily: FactoryBuilderProvider,
            model: Schema.String,
            label: Schema.String,
            priced: Schema.Boolean,
            canReview: Schema.optionalKey(Schema.Boolean),
            efforts: Schema.optionalKey(Schema.Array(ProviderOptionChoice)),
            builtInPrice: Schema.optionalKey(FactoryModelPrice),
            suppliedPrice: Schema.optionalKey(
              Schema.Struct({
                ...FactoryModelPrice.fields,
                updatedAtMs: NonNegativeInt,
                overrideBuiltIn: Schema.Boolean,
              }),
            ),
          }),
        ),
      ),
      defaultPricing: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            supplied: Schema.optionalKey(Schema.Boolean),
            inputUsdPer1M: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
            outputUsdPer1M: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
            cachedInputUsdPer1M: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
          }),
        ),
      ),
      localWorker: Schema.optionalKey(
        Schema.Literals([
          "on_demand",
          "available",
          "busy",
          "inactive",
          "restricted",
          "unavailable",
        ]),
      ),
      execution: Schema.Boolean,
      executionPinned: Schema.optionalKey(Schema.Boolean),
      executionUnreadable: Schema.optionalKey(Schema.Boolean),
      executionUpdatedAtMs: Schema.optionalKey(NonNegativeInt),
      executionServerAllowed: Schema.optionalKey(Schema.Boolean),
      executionServerUpdatedAtMs: Schema.optionalKey(NonNegativeInt),
      repository: Schema.Boolean,
      repositoryManaged: Schema.optionalKey(Schema.Boolean),
      localRepository: Schema.optionalKey(Schema.Boolean),
      repositoryIssue: Schema.optionalKey(Schema.Literals(["branch", "origin"])),
      repositoryHistoryConflict: Schema.optionalKey(Schema.Literal(true)),
      worktree: Schema.Boolean,
      isolationProblem: Schema.optionalKey(Schema.String),
      webVerifier: Schema.Boolean,
      webToolProblem: Schema.optionalKey(Schema.String),
      // null while a slow browser launch is pending. Older servers omit this field.
      browserReady: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
      webBindingUpdatedAtMs: Schema.optionalKey(NonNegativeInt),
      webBuildIssue: Schema.optionalKey(Schema.Literals(["preset", "command", "url"])),
      webChecksOptIn: Schema.optionalKey(Schema.Boolean),
      webChecksCommand: Schema.optionalKey(Schema.String),
      phoneChecksCommands: Schema.optionalKey(
        Schema.Struct({
          android: Schema.optionalKey(Schema.String),
          ios: Schema.optionalKey(Schema.String),
        }),
      ),
      webVerifierDisabledBy: Schema.optionalKey(Schema.Literals(["all", "web", "both"])),
      webBuildCommand: Schema.optionalKey(
        Schema.Literals(["node build.mjs", "npm run build", "npm ci && npm run build"]),
      ),
      // Set when no build command was found and the committed files are a website as they are.
      plainSite: Schema.optionalKey(
        Schema.Struct({ leftOut: NonNegativeInt, leftOutNames: Schema.Array(Schema.String) }),
      ),
      // An app that does not know a newer reason still has to read the rest of this answer.
      plainSiteRefusal: ForwardCompatibleOptional(PlainSiteRefusal),
      webPreview: Schema.Boolean,
      proofStorage: Schema.optionalKey(
        Schema.Literals(["protected", "permissions", "inaccessible", "unavailable"]),
      ),
      previewHost: Schema.optionalKey(Schema.Literals(["local", "external", "invalid"])),
      pullRequests: Schema.Boolean,
      pullRequestTarget: Schema.optionalKey(Schema.Boolean),
      actions: Schema.optionalKey(
        Schema.Struct({
          queueBuild: SetupPermission,
          publishPreview: SetupPermission,
          openPr: Schema.optionalKey(SetupPermission),
          deliverPr: SetupPermission,
          revertRun: Schema.optionalKey(SetupPermission),
        }),
      ),
    }),
  ),
});
export type FactoryRolesListProjectMembersResult = typeof FactoryRolesListProjectMembersResult.Type;

export const FactoryRolesSetProjectRoleInput = Schema.Struct({
  projectId: ProjectId,
  actorId: SteeringAuthorId,
  displayName: Schema.optional(TrimmedNonEmptyString),
  role: FactoryProjectRole,
  submitWork: Schema.optionalKey(Schema.Boolean),
  expectedSubmitWork: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  expectedExpiresAtMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  becomeOwner: Schema.optionalKey(Schema.Boolean),
  permanent: Schema.optionalKey(Schema.Literal(true)),
  replaceRoles: Schema.optionalKey(Schema.Literal(true)),
  expectedRoles: Schema.optionalKey(
    Schema.Array(FactoryProjectRole).check(Schema.isMaxLength(FactoryProjectRole.literals.length)),
  ),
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
  expectedRoles: Schema.optionalKey(
    Schema.Array(FactoryProjectRole).check(Schema.isMaxLength(FactoryProjectRole.literals.length)),
  ),
  expectedExpiresAtMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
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
    initialOwnerRequired: Schema.optionalKey(Schema.Literal(true)),
    /** This session opened the server's own startup link and may claim first ownership. */
    initialOwnerClaim: Schema.optionalKey(Schema.Literal(true)),
    /** T3CODE_FACTORY_INITIAL_OWNER_SUBJECT was set but refused at startup. */
    initialOwnerRefused: Schema.optionalKey(Schema.Literal(true)),
    /** Running `pair --first-owner` on the server's computer can make a link that claims ownership. */
    initialOwnerPairable: Schema.optionalKey(Schema.Literal(true)),
    /** Why `pair --first-owner` is refused: sign-ins come from an identity provider, or a setting names the first owner. */
    initialOwnerSetup: Schema.optionalKey(Schema.Literals(["identity_provider", "initial_owner"])),
    /** The server runs inside the desktop app, which claims first ownership; it prints no startup link. */
    initialOwnerOnDesktopHost: Schema.optionalKey(Schema.Literal(true)),
    signInRequired: Schema.optionalKey(Schema.Literal(true)),
    message: Schema.String,
  },
) {}
