import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { FactoryProjectRole, ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { AuthoringAclPort } from "./AuthoringAclPort.ts";
import { makeFakeOrgRolePolicyPort } from "../../ops/fakes/FakeOpsPorts.ts";
import {
  ProjectRoleStore,
  layer as projectRoleStoreLayer,
  roleAllowsAction,
} from "../../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../../roles/RolesMigrations.ts";
import {
  AuthoringAccessGuard,
  FROZEN_EDITOR_ROLE_SUMMARIES,
  layer as authoringAccessGuardLayer,
} from "./AuthoringAccessGuard.ts";

const PROJECT_A = ProjectId.make("proj-alpha");
const PROJECT_B = ProjectId.make("proj-beta");

const makeGateWorkflow = (requiredRole: FactoryProjectRole = "owner"): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WorkflowDefId.make("wf-gated"),
  version: 1,
  projectId: PROJECT_A,
  entryNodeId: WorkflowNodeId.make("n-gate"),
  pinnedTemplates: {},
  nodes: [
    {
      nodeId: WorkflowNodeId.make("n-gate"),
      kind: "approval_gate",
      label: "Prod Gate",
      approvalGate: {
        gateId: "gate-prod",
        requiredRole,
        promptTitle: "Approve prod",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
  ],
  edges: [],
  layout: { [WorkflowNodeId.make("n-gate")]: { x: 0, y: 0 } },
});

const makeMemoryProjectRolesLayer = (
  principals: ReadonlyArray<{ readonly subject: string; readonly principal: ProjectPrincipal }>,
) => {
  const bySubject = new Map(principals.map((entry) => [entry.subject, entry.principal]));
  const byActor = new Map(principals.map((entry) => [entry.principal.actorId, entry.principal]));
  const service = ProjectRolePort.of({
    resolveActor: (session) =>
      Effect.succeed(Option.fromUndefinedOr(bySubject.get(session.subject))),
    canAccessProject: (check) => {
      const p = byActor.get(check.actorId);
      if (!p) return Effect.succeed(false);
      const roles = p.rolesByProject[check.projectId] ?? [];
      return Effect.succeed(roleAllowsAction(roles, p.globalOperator, check.action));
    },
    canAccessRequest: () => Effect.succeed(false),
    listVisibleRequestIds: () => Effect.succeed([]),
    bindRequestProject: () => Effect.void,
    getProjectForRequest: () => Effect.succeedNone,
    listProjectMembers: () => Effect.succeed([]),
    setRole: () => Effect.die("unused"),
    revokeRole: () => Effect.die("unused"),
  });
  return Layer.succeed(ProjectRolePort, service);
};

describe("AuthoringAccessGuard (D-6 / D-10)", () => {
  it.effect(
    "refuses PM, developer, gate_approver, unknown, and MCP callers across all authoring operations and enforces approval-gate removal permission",
    () =>
      Effect.gen(function* () {
        const acl = yield* AuthoringAclPort;
        const guard = yield* AuthoringAccessGuard;

        const pmSession = { subject: "sub-pm", scopes: [AuthOrchestrationReadScope] };
        const devSession = { subject: "sub-dev", scopes: [AuthOrchestrationReadScope] };
        const gateSession = { subject: "sub-gate", scopes: [AuthOrchestrationReadScope] };
        const adminSession = { subject: "sub-wfadmin", scopes: [AuthOrchestrationReadScope] };
        const opSession = { subject: "sub-op", scopes: [AuthOrchestrationReadScope] };
        const ownerSession = { subject: "sub-owner", scopes: [AuthOrchestrationReadScope] };
        const globalOpSession = { subject: "sub-global", scopes: [AuthOrchestrationReadScope] };
        const mcpSession = { subject: MCP_CLIENT_SUBJECT, scopes: [AuthOrchestrationReadScope] };
        const unknownSession = { subject: "sub-unknown", scopes: [AuthOrchestrationReadScope] };

        // Non-editor roles + MCP + unknown refused with authoring_forbidden
        for (const deniedSession of [
          pmSession,
          devSession,
          gateSession,
          mcpSession,
          unknownSession,
        ]) {
          assert.strictEqual(
            (yield* Effect.flip(acl.assertCanAuthor(deniedSession, PROJECT_A))).reason,
            "authoring_forbidden",
          );
          assert.strictEqual(
            (yield* Effect.flip(acl.assertCanPublish(deniedSession, PROJECT_A))).reason,
            "authoring_forbidden",
          );
          assert.strictEqual(
            (yield* Effect.flip(acl.assertCanEditTemplates(deniedSession, PROJECT_A))).reason,
            "authoring_forbidden",
          );
          const access = yield* acl.getCallerEditorAccess(deniedSession, PROJECT_A);
          assert.isFalse(access.canViewEditor);
        }

        // Cross-project boundary enforced: admin on PROJECT_A cannot author on PROJECT_B
        assert.strictEqual(
          (yield* Effect.flip(acl.assertCanAuthor(adminSession, PROJECT_B))).reason,
          "authoring_forbidden",
        );

        // workflow_admin & operator can author/publish/edit templates, CANNOT remove/weaken approval gates
        for (const editorSession of [adminSession, opSession]) {
          yield* acl.assertCanAuthor(editorSession, PROJECT_A);
          yield* acl.assertCanPublish(editorSession, PROJECT_A);
          yield* acl.assertCanEditTemplates(editorSession, PROJECT_A);

          const directGateErr = yield* Effect.flip(
            acl.assertCanRemoveApprovalGate(editorSession, PROJECT_A),
          );
          assert.strictEqual(directGateErr.reason, "approval_gate_removal_forbidden");

          const baseDef = makeGateWorkflow("owner");
          const weakenedDef = makeGateWorkflow("pm");
          const diffGateErr = yield* Effect.flip(
            guard.assertDraftApprovalGatesAllowed(editorSession, PROJECT_A, baseDef, weakenedDef),
          );
          assert.strictEqual(diffGateErr.reason, "approval_gate_removal_forbidden");

          // Keeping gate intact is allowed
          yield* guard.assertDraftApprovalGatesAllowed(editorSession, PROJECT_A, baseDef, baseDef);
        }

        // owner and globalOperator hold remove_approval_gate
        for (const privilegedSession of [ownerSession, globalOpSession]) {
          yield* acl.assertCanRemoveApprovalGate(privilegedSession, PROJECT_A);
          yield* guard.assertDraftApprovalGatesAllowed(
            privilegedSession,
            PROJECT_A,
            makeGateWorkflow("owner"),
            makeGateWorkflow("pm"),
          );
          const access = yield* acl.getCallerEditorAccess(privilegedSession);
          assert.isTrue(access.canViewEditor);
          assert.isTrue(access.canRemoveApprovalGate);
        }

        const summaries = yield* acl.listEditorRoleSummaries();
        assert.deepStrictEqual(summaries, FROZEN_EDITOR_ROLE_SUMMARIES);
        assert.strictEqual(summaries.length, 6);
      }).pipe(
        Effect.provide(
          Layer.provideMerge(
            authoringAccessGuardLayer,
            makeMemoryProjectRolesLayer([
              {
                subject: "sub-pm",
                principal: {
                  actorId: SteeringAuthorId.make("pm-1"),
                  displayName: TrimmedNonEmptyString.make("PM"),
                  rolesByProject: { [PROJECT_A]: ["pm"] },
                  globalOperator: false,
                },
              },
              {
                subject: "sub-dev",
                principal: {
                  actorId: SteeringAuthorId.make("dev-1"),
                  displayName: TrimmedNonEmptyString.make("Dev"),
                  rolesByProject: { [PROJECT_A]: ["developer"] },
                  globalOperator: false,
                },
              },
              {
                subject: "sub-gate",
                principal: {
                  actorId: SteeringAuthorId.make("gate-1"),
                  displayName: TrimmedNonEmptyString.make("Gate Approver"),
                  rolesByProject: { [PROJECT_A]: ["gate_approver"] },
                  globalOperator: false,
                },
              },
              {
                subject: "sub-wfadmin",
                principal: {
                  actorId: SteeringAuthorId.make("admin-1"),
                  displayName: TrimmedNonEmptyString.make("WF Admin"),
                  rolesByProject: { [PROJECT_A]: ["workflow_admin"] },
                  globalOperator: false,
                },
              },
              {
                subject: "sub-op",
                principal: {
                  actorId: SteeringAuthorId.make("op-1"),
                  displayName: TrimmedNonEmptyString.make("Operator"),
                  rolesByProject: { [PROJECT_A]: ["operator"] },
                  globalOperator: false,
                },
              },
              {
                subject: "sub-owner",
                principal: {
                  actorId: SteeringAuthorId.make("owner-1"),
                  displayName: TrimmedNonEmptyString.make("Owner"),
                  rolesByProject: { [PROJECT_A]: ["owner"] },
                  globalOperator: false,
                },
              },
              {
                subject: "sub-global",
                principal: {
                  actorId: SteeringAuthorId.make("global-1"),
                  displayName: TrimmedNonEmptyString.make("Global Op"),
                  rolesByProject: {},
                  globalOperator: true,
                },
              },
            ]),
          ),
        ),
      ),
  );

  it.effect("integrates directly with live SQLite C1 ProjectRoleStore", () =>
    Effect.gen(function* () {
      yield* runRolesMigrations();
      const roleStore = yield* ProjectRoleStore;
      const acl = yield* AuthoringAclPort;

      yield* roleStore.registerPrincipal({
        subject: "sqlite-pm",
        actorId: SteeringAuthorId.make("pm-sql"),
        displayName: "SQLite PM",
      });
      yield* roleStore.setRole({
        projectId: PROJECT_A,
        actorId: SteeringAuthorId.make("pm-sql"),
        role: "pm",
      });

      yield* roleStore.registerPrincipal({
        subject: "sqlite-owner",
        actorId: SteeringAuthorId.make("owner-sql"),
        displayName: "SQLite Owner",
      });
      yield* roleStore.setRole({
        projectId: PROJECT_A,
        actorId: SteeringAuthorId.make("owner-sql"),
        role: "owner",
      });

      const pmErr = yield* Effect.flip(
        acl.assertCanAuthor(
          { subject: "sqlite-pm", scopes: [AuthOrchestrationReadScope] },
          PROJECT_A,
        ),
      );
      assert.strictEqual(pmErr.reason, "authoring_forbidden");

      const ownerActor = yield* acl.assertCanRemoveApprovalGate(
        { subject: "sqlite-owner", scopes: [AuthOrchestrationReadScope] },
        PROJECT_A,
      );
      assert.strictEqual(ownerActor, SteeringAuthorId.make("owner-sql"));
    }).pipe(
      Effect.provide(
        Layer.provideMerge(
          authoringAccessGuardLayer,
          Layer.provideMerge(
            projectRoleStoreLayer,
            NodeSqliteClient.layer({ filename: ":memory:" }),
          ),
        ),
      ),
    ),
  );

  it.effect(
    "S3-14: enforces E-5 OrgRolePolicyPort setProjectPolicy overrides immediately on D authoring",
    () => {
      const orgPolicy = makeFakeOrgRolePolicyPort();
      const adminActor = SteeringAuthorId.make("wf-admin-override");
      orgPolicy.setActorRoles(PROJECT_A, adminActor, ["workflow_admin"]);

      const rolesLayer = makeMemoryProjectRolesLayer([
        {
          subject: "sub-wf-admin",
          principal: {
            actorId: adminActor,
            displayName: TrimmedNonEmptyString.make("Workflow Admin"),
            rolesByProject: { [PROJECT_A]: ["workflow_admin"] },
            globalOperator: false,
          },
        },
      ]);

      return Effect.gen(function* () {
        const acl = yield* AuthoringAclPort;
        const session = { subject: "sub-wf-admin", scopes: [AuthOrchestrationReadScope] };

        // Before override: workflow_admin can author
        yield* acl.assertCanAuthor(session, PROJECT_A);

        // Apply E-5 override removing author_workflow from workflow_admin on PROJECT_A
        yield* orgPolicy.service.setProjectPolicy({
          projectId: PROJECT_A,
          role: "workflow_admin",
          allowedActions: ["read_request"],
          actorId: SteeringAuthorId.make("owner-1"),
        });

        // After override: workflow_admin is IMMEDIATELY refused!
        const denied = yield* Effect.flip(acl.assertCanAuthor(session, PROJECT_A));
        assert.strictEqual(denied.reason, "authoring_forbidden");
        const access = yield* acl.getCallerEditorAccess(session, PROJECT_A);
        assert.isFalse(access.canAuthorWorkflow);
      }).pipe(
        Effect.provide(
          Layer.provideMerge(
            authoringAccessGuardLayer,
            Layer.mergeAll(rolesLayer, orgPolicy.layer),
          ),
        ),
      );
    },
  );
});
