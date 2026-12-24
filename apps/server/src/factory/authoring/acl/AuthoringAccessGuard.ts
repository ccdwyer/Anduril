import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type EditorRoleSummary,
  FactoryAuthoringError,
  type WorkflowDefinitionV1,
} from "@t3tools/contracts/factoryAuthoring";
import type { FactoryProjectRole, ProjectAccessAction } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import * as FactoryOwnerCaller from "../../roles/FactoryOwnerCaller.ts";
import { ProjectRolePort, type ProjectRoleError } from "../../roles/ProjectRolePort.ts";
import { AuthoringAclPort, type CallerEditorAccess } from "./AuthoringAclPort.ts";
import type { DRpcSession } from "../AuthoringGateways.ts";
import {
  OrgRolePolicyPort,
  type OrgRolePolicyPortError,
} from "../../org/policies/OrgRolePolicyPort.ts";
import { computeStructuralDiff, findApprovalGateRegressions } from "../drafts/DraftStore.ts";

type AuthoringAction = Extract<
  ProjectAccessAction,
  "author_workflow" | "publish_workflow" | "remove_approval_gate" | "edit_prompt_templates"
>;

/**
 * What each `factory_setup` grant may do here. The authoring ACL has no read-only action, so
 * reading setup needs `author_workflow`; the tool only lists under it. No grant removes approval
 * gates or edits prompt templates, so publishing a workflow that weakens a gate is refused.
 */
const ownerSetupActions: Record<
  FactoryOwnerCaller.FactorySetupGrant,
  ReadonlyArray<AuthoringAction>
> = {
  read_setup: ["author_workflow"],
  bind_repository: [],
  set_verifier: [],
  set_verifier_secrets: [],
  publish_recommended_workflow: ["author_workflow", "publish_workflow"],
};

/** Frozen 6-role capability summary assumed by the Milestone D editor and handed off to Milestone E. */
export const FROZEN_EDITOR_ROLE_SUMMARIES: ReadonlyArray<EditorRoleSummary> = [
  {
    role: "pm",
    canViewEditor: false,
    canAuthorWorkflow: false,
    canPublishWorkflow: false,
    canRemoveApprovalGate: false,
    canEditPromptTemplates: false,
    canApproveGate: true,
    description:
      "Product manager: completes requests in chat and approves gates; zero editor access.",
  },
  {
    role: "developer",
    canViewEditor: false,
    canAuthorWorkflow: false,
    canPublishWorkflow: false,
    canRemoveApprovalGate: false,
    canEditPromptTemplates: false,
    canApproveGate: false,
    description: "Project developer: steers work and publishes previews; zero editor access.",
  },
  {
    role: "gate_approver",
    canViewEditor: false,
    canAuthorWorkflow: false,
    canPublishWorkflow: false,
    canRemoveApprovalGate: false,
    canEditPromptTemplates: false,
    canApproveGate: true,
    description:
      "Gate approver: authorized to approve workflow approval gates; zero editor access.",
  },
  {
    role: "workflow_admin",
    canViewEditor: true,
    canAuthorWorkflow: true,
    canPublishWorkflow: true,
    canRemoveApprovalGate: false,
    canEditPromptTemplates: true,
    canApproveGate: false,
    description:
      "Workflow administrator: authors/publishes workflows and prompt templates; cannot remove approval gates.",
  },
  {
    role: "operator",
    canViewEditor: true,
    canAuthorWorkflow: true,
    canPublishWorkflow: true,
    canRemoveApprovalGate: false,
    canEditPromptTemplates: true,
    canApproveGate: false,
    description:
      "Fleet operator: manages fleet and authors/publishes workflows; cannot remove approval gates.",
  },
  {
    role: "owner",
    canViewEditor: true,
    canAuthorWorkflow: true,
    canPublishWorkflow: true,
    canRemoveApprovalGate: true,
    canEditPromptTemplates: true,
    canApproveGate: true,
    description:
      "Project owner: full workflow authoring, template versioning, and approval-gate removal authority.",
  },
];

const canRolePerformAuthoringAction = (
  roles: ReadonlyArray<FactoryProjectRole>,
  globalOperator: boolean,
  action: AuthoringAction,
): boolean => {
  if (globalOperator) return true;
  if (action === "remove_approval_gate") {
    return roles.includes("owner");
  }
  return roles.includes("workflow_admin") || roles.includes("operator") || roles.includes("owner");
};

const mapProjectRoleError = (error: ProjectRoleError): FactoryAuthoringError =>
  new FactoryAuthoringError({
    reason: error.reason === "store" ? "store" : "authoring_forbidden",
    message: error.message,
  });

const mapOrgPolicyError = (error: OrgRolePolicyPortError): FactoryAuthoringError =>
  new FactoryAuthoringError({
    reason: error.reason === "store" ? "store" : "authoring_forbidden",
    message: error.message,
  });

/**
 * D-6 / D-10 authoring RBAC guard backed by C1 `ProjectRolePort`.
 * Refuses non-editor roles with `authoring_forbidden` and gates `approval_gate` removal behind
 * `remove_approval_gate` (`owner` or `globalOperator`).
 */
export class AuthoringAccessGuard extends Context.Service<
  AuthoringAccessGuard,
  AuthoringAclPort["Service"] & {
    readonly assertDraftApprovalGatesAllowed: (
      session: DRpcSession,
      projectId: ProjectId,
      baseDefinition: WorkflowDefinitionV1 | null,
      candidateDefinition: WorkflowDefinitionV1,
    ) => Effect.Effect<SteeringAuthorId, FactoryAuthoringError>;
  }
>()("t3/factory/authoring/acl/AuthoringAccessGuard") {}

const make = Effect.gen(function* () {
  const projectRoles = yield* ProjectRolePort;
  const constructedOrgRolePolicy = yield* Effect.serviceOption(OrgRolePolicyPort);

  // S3-14: Consult OrgRolePolicyPort first so E-5 setProjectPolicy overrides immediately govern D authoring;
  // fall back to ProjectRolePort only when OrgRolePolicyPort is absent.
  const canActorAccessProject = Effect.fn("AuthoringAccessGuard.canActorAccessProject")(function* (
    actorId: SteeringAuthorId,
    projectId: ProjectId,
    action: AuthoringAction,
  ) {
    const orgPolicyOpt = Option.orElse(
      yield* Effect.serviceOption(OrgRolePolicyPort),
      () => constructedOrgRolePolicy,
    );
    if (Option.isSome(orgPolicyOpt)) {
      const decision = yield* orgPolicyOpt.value
        .authorize({ actorId, projectId, action })
        .pipe(Effect.mapError(mapOrgPolicyError));
      return decision.allowed;
    }
    return yield* projectRoles
      .canAccessProject({
        actorId,
        projectId,
        action,
      })
      .pipe(Effect.mapError(mapProjectRoleError));
  });

  const resolvePrincipal = Effect.fn("AuthoringAccessGuard.resolvePrincipal")(function* (
    session: DRpcSession,
  ) {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return Option.none();
    }
    return yield* projectRoles.resolveActor(session).pipe(Effect.mapError(mapProjectRoleError));
  });

  const assertAction = Effect.fn("AuthoringAccessGuard.assertAction")(function* (
    session: DRpcSession,
    projectId: ProjectId,
    action: AuthoringAction,
  ) {
    const owner = yield* FactoryOwnerCaller.current;
    if (owner) {
      if (ownerSetupActions[owner.grant].includes(action)) return owner.actorId;
      return yield* new FactoryAuthoringError({
        reason:
          action === "remove_approval_gate"
            ? "approval_gate_removal_forbidden"
            : "authoring_forbidden",
        message: `Factory setup from the terminal cannot "${action}" here. Use the Board.`,
      });
    }
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return yield* new FactoryAuthoringError({
        reason: "authoring_forbidden",
        message: "MCP client tokens are not permitted to perform workflow authoring operations.",
      });
    }

    const principalOpt = yield* resolvePrincipal(session);
    if (Option.isNone(principalOpt)) {
      return yield* new FactoryAuthoringError({
        reason: "authoring_forbidden",
        message: `Authenticated subject "${session.subject}" is not bound to any project principal.`,
      });
    }

    const principal = principalOpt.value;
    const allowed = yield* canActorAccessProject(principal.actorId, projectId, action);

    if (!allowed) {
      return yield* new FactoryAuthoringError({
        reason:
          action === "remove_approval_gate"
            ? "approval_gate_removal_forbidden"
            : "authoring_forbidden",
        message: `Principal ${principal.actorId} lacks "${action}" permission on project ${projectId}.`,
      });
    }

    return principal.actorId;
  });

  const assertCanAuthor: AuthoringAclPort["Service"]["assertCanAuthor"] = Effect.fn(
    "AuthoringAccessGuard.assertCanAuthor",
  )((session, projectId) => assertAction(session, projectId, "author_workflow"));

  const assertCanPublish: AuthoringAclPort["Service"]["assertCanPublish"] = Effect.fn(
    "AuthoringAccessGuard.assertCanPublish",
  )((session, projectId) => assertAction(session, projectId, "publish_workflow"));

  const assertCanRemoveApprovalGate: AuthoringAclPort["Service"]["assertCanRemoveApprovalGate"] =
    Effect.fn("AuthoringAccessGuard.assertCanRemoveApprovalGate")((session, projectId) =>
      assertAction(session, projectId, "remove_approval_gate"),
    );

  const assertCanEditTemplates: AuthoringAclPort["Service"]["assertCanEditTemplates"] = Effect.fn(
    "AuthoringAccessGuard.assertCanEditTemplates",
  )((session, projectId) => assertAction(session, projectId, "edit_prompt_templates"));

  const assertDraftApprovalGatesAllowed: AuthoringAccessGuard["Service"]["assertDraftApprovalGatesAllowed"] =
    Effect.fn("AuthoringAccessGuard.assertDraftApprovalGatesAllowed")(
      function* (session, projectId, baseDefinition, candidateDefinition) {
        const actorId = yield* assertCanAuthor(session, projectId);
        if (baseDefinition === null) return actorId;
        const regressions = findApprovalGateRegressions(
          computeStructuralDiff(baseDefinition, candidateDefinition),
        );
        if (regressions.length === 0) return actorId;
        return yield* assertCanRemoveApprovalGate(session, projectId);
      },
    );

  const getCallerEditorAccess: AuthoringAclPort["Service"]["getCallerEditorAccess"] = Effect.fn(
    "AuthoringAccessGuard.getCallerEditorAccess",
  )(function* (session, projectId) {
    const owner = yield* FactoryOwnerCaller.current;
    if (owner) {
      const actions = ownerSetupActions[owner.grant];
      const setup: CallerEditorAccess = {
        actorId: owner.actorId,
        roles: [],
        canViewEditor: actions.length > 0,
        canAuthorWorkflow: actions.includes("author_workflow"),
        canPublishWorkflow: actions.includes("publish_workflow"),
        canRemoveApprovalGate: false,
        canEditPromptTemplates: false,
      };
      return setup;
    }
    const principalOpt = yield* resolvePrincipal(session);
    if (Option.isNone(principalOpt)) {
      const denied: CallerEditorAccess = {
        actorId: null,
        roles: [],
        canViewEditor: false,
        canAuthorWorkflow: false,
        canPublishWorkflow: false,
        canRemoveApprovalGate: false,
        canEditPromptTemplates: false,
      };
      return denied;
    }

    const principal = principalOpt.value;
    if (projectId !== undefined) {
      const roles = [...(principal.rolesByProject[projectId] ?? [])];
      const [canAuthor, canPublish, canRemoveGate, canEditTemplates] = yield* Effect.all([
        canActorAccessProject(principal.actorId, projectId, "author_workflow"),
        canActorAccessProject(principal.actorId, projectId, "publish_workflow"),
        canActorAccessProject(principal.actorId, projectId, "remove_approval_gate"),
        canActorAccessProject(principal.actorId, projectId, "edit_prompt_templates"),
      ]);

      return {
        actorId: principal.actorId,
        roles,
        canViewEditor: canAuthor || canPublish || canEditTemplates,
        canAuthorWorkflow: canAuthor,
        canPublishWorkflow: canPublish,
        canRemoveApprovalGate: canRemoveGate,
        canEditPromptTemplates: canEditTemplates,
      };
    }

    const allRoles = [...new Set(Object.values(principal.rolesByProject).flat())];
    const canAuthor = canRolePerformAuthoringAction(
      allRoles,
      principal.globalOperator,
      "author_workflow",
    );
    const canPublish = canRolePerformAuthoringAction(
      allRoles,
      principal.globalOperator,
      "publish_workflow",
    );
    const canRemoveGate = canRolePerformAuthoringAction(
      allRoles,
      principal.globalOperator,
      "remove_approval_gate",
    );
    const canEditTemplates = canRolePerformAuthoringAction(
      allRoles,
      principal.globalOperator,
      "edit_prompt_templates",
    );

    return {
      actorId: principal.actorId,
      roles: allRoles,
      canViewEditor: canAuthor || canPublish || canEditTemplates,
      canAuthorWorkflow: canAuthor,
      canPublishWorkflow: canPublish,
      canRemoveApprovalGate: canRemoveGate,
      canEditPromptTemplates: canEditTemplates,
    };
  });

  const listEditorRoleSummaries: AuthoringAclPort["Service"]["listEditorRoleSummaries"] = Effect.fn(
    "AuthoringAccessGuard.listEditorRoleSummaries",
  )(() => Effect.succeed(FROZEN_EDITOR_ROLE_SUMMARIES));

  return AuthoringAccessGuard.of({
    assertCanAuthor,
    assertCanPublish,
    assertCanRemoveApprovalGate,
    assertCanEditTemplates,
    assertDraftApprovalGatesAllowed,
    getCallerEditorAccess,
    listEditorRoleSummaries,
  });
});

export const layer: Layer.Layer<AuthoringAccessGuard | AuthoringAclPort, never, ProjectRolePort> =
  Layer.effectContext(
    Effect.gen(function* () {
      const guard = yield* make;
      const acl = AuthoringAclPort.of({
        assertCanAuthor: guard.assertCanAuthor,
        assertCanPublish: guard.assertCanPublish,
        assertCanRemoveApprovalGate: guard.assertCanRemoveApprovalGate,
        assertCanEditTemplates: guard.assertCanEditTemplates,
        getCallerEditorAccess: guard.getCallerEditorAccess,
        listEditorRoleSummaries: guard.listEditorRoleSummaries,
      });
      return Context.make(AuthoringAccessGuard, guard).pipe(Context.add(AuthoringAclPort, acl));
    }),
  );
