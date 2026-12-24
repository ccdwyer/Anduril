import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { makeFakeAuditLogPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { DEFAULT_ORG_ROLE_POLICIES, OrgRolePolicyPort } from "./OrgRolePolicyPort.ts";
import * as ProjectRoleStore from "../../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../../roles/RolesMigrations.ts";
import { runOrgPolicyMigrations } from "./OrgPolicyMigrations.ts";
import * as OrgRolePolicyEngine from "./OrgRolePolicyEngine.ts";

const PROJ_A = ProjectId.make("project-alpha");
const PROJ_B = ProjectId.make("project-beta");

const PM_A = SteeringAuthorId.make("pm-alpha");
const DEV_A = SteeringAuthorId.make("dev-alpha");
const APPROVER_A = SteeringAuthorId.make("approver-alpha");
const WF_ADMIN_A = SteeringAuthorId.make("wf-admin-alpha");
const OPERATOR_A = SteeringAuthorId.make("operator-alpha");
const OWNER_A = SteeringAuthorId.make("owner-alpha");
const GLOBAL_OP = SteeringAuthorId.make("global-operator");

const makeTestLayer = (auditLayer?: ReturnType<typeof makeFakeAuditLogPort>["layer"]) => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const roleStoreLayer = ProjectRoleStore.layer.pipe(Layer.provide(sqliteLayer));
  const engineBase = OrgRolePolicyEngine.layerWith({ now: () => 50_000 }).pipe(
    Layer.provide(Layer.mergeAll(sqliteLayer, roleStoreLayer)),
  );
  const engineLayer =
    auditLayer !== undefined ? engineBase.pipe(Layer.provide(auditLayer)) : engineBase;
  return Layer.mergeAll(sqliteLayer, roleStoreLayer, engineLayer);
};

describe("OrgRolePolicyEngine (E-5)", () => {
  it.effect(
    "enforces Milestone D's frozen 6-role matrix strictly within each project boundary",
    () =>
      Effect.gen(function* () {
        yield* runRolesMigrations();
        yield* runOrgPolicyMigrations();

        const roleStore = yield* ProjectRoleStore.ProjectRoleStore;
        const engine = yield* OrgRolePolicyEngine.OrgRolePolicyEngine;
        const port = yield* OrgRolePolicyPort;

        yield* roleStore.registerPrincipal({
          subject: "sub:pm-a",
          actorId: PM_A,
          displayName: "PM Alpha",
        });
        yield* roleStore.setRole({ projectId: PROJ_A, actorId: PM_A, role: "pm" });

        yield* roleStore.registerPrincipal({
          subject: "sub:dev-a",
          actorId: DEV_A,
          displayName: "Dev Alpha",
        });
        yield* roleStore.setRole({ projectId: PROJ_A, actorId: DEV_A, role: "developer" });

        yield* roleStore.registerPrincipal({
          subject: "sub:approver-a",
          actorId: APPROVER_A,
          displayName: "Approver Alpha",
        });
        yield* roleStore.setRole({
          projectId: PROJ_A,
          actorId: APPROVER_A,
          role: "gate_approver",
        });

        yield* roleStore.registerPrincipal({
          subject: "sub:wf-admin-a",
          actorId: WF_ADMIN_A,
          displayName: "WF Admin Alpha",
        });
        yield* roleStore.setRole({
          projectId: PROJ_A,
          actorId: WF_ADMIN_A,
          role: "workflow_admin",
        });

        yield* roleStore.registerPrincipal({
          subject: "sub:operator-a",
          actorId: OPERATOR_A,
          displayName: "Operator Alpha",
        });
        yield* roleStore.setRole({ projectId: PROJ_A, actorId: OPERATOR_A, role: "operator" });

        yield* roleStore.registerPrincipal({
          subject: "sub:owner-a",
          actorId: OWNER_A,
          displayName: "Owner Alpha",
        });
        yield* roleStore.setRole({ projectId: PROJ_A, actorId: OWNER_A, role: "owner" });

        yield* roleStore.registerPrincipal({
          subject: "sub:global-op",
          actorId: GLOBAL_OP,
          displayName: "Global Operator",
          globalOperator: true,
        });

        // Defaults match frozen 6-role matrix.
        const listed = yield* port.listPolicies();
        assert.strictEqual(listed.defaults.length, DEFAULT_ORG_ROLE_POLICIES.length);
        assert.deepStrictEqual(listed.overrides, []);

        for (const actorId of [PM_A, DEV_A, OWNER_A, APPROVER_A, OPERATOR_A, WF_ADMIN_A]) {
          const decision = yield* port.authorize({ actorId, projectId: PROJ_A, action: "open_pr" });
          assert.strictEqual(decision.allowed, [PM_A, DEV_A, OWNER_A].includes(actorId));
        }

        // PM on PROJ_A: allowed read_request/steer/approve/read_artifact/read_snapshot on PROJ_A...
        assert.isTrue(
          (yield* port.authorize({ actorId: PM_A, projectId: PROJ_A, action: "steer" })).allowed,
        );
        assert.isTrue(
          (yield* port.authorize({ actorId: PM_A, projectId: PROJ_A, action: "approve" })).allowed,
        );
        // ...forbidden from authoring or fleet management even on PROJ_A...
        assert.isFalse(
          (yield* port.authorize({
            actorId: PM_A,
            projectId: PROJ_A,
            action: "author_workflow",
          })).allowed,
        );
        assert.isFalse(
          (yield* port.authorize({
            actorId: PM_A,
            projectId: PROJ_A,
            action: "manage_fleet",
          })).allowed,
        );
        // ...and ZERO access on PROJ_B!
        assert.isFalse(
          (yield* port.authorize({ actorId: PM_A, projectId: PROJ_B, action: "read_request" }))
            .allowed,
        );

        // workflow_admin can author & publish on PROJ_A, cannot remove approval gates, zero rights on PROJ_B.
        assert.isTrue(
          (yield* port.authorize({
            actorId: WF_ADMIN_A,
            projectId: PROJ_A,
            action: "author_workflow",
          })).allowed,
        );
        assert.isFalse(
          (yield* port.authorize({
            actorId: WF_ADMIN_A,
            projectId: PROJ_A,
            action: "remove_approval_gate",
          })).allowed,
        );
        assert.isFalse(
          (yield* port.authorize({
            actorId: WF_ADMIN_A,
            projectId: PROJ_B,
            action: "author_workflow",
          })).allowed,
        );

        // owner on PROJ_A can remove approval gates on PROJ_A, zero rights on PROJ_B!
        assert.isTrue(
          (yield* port.authorize({
            actorId: OWNER_A,
            projectId: PROJ_A,
            action: "remove_approval_gate",
          })).allowed,
        );
        assert.isFalse(
          (yield* port.authorize({
            actorId: OWNER_A,
            projectId: PROJ_B,
            action: "read_request",
          })).allowed,
        );

        // Global operator spans projects.
        assert.isTrue(
          (yield* port.authorize({
            actorId: GLOBAL_OP,
            projectId: PROJ_B,
            action: "remove_approval_gate",
          })).allowed,
        );

        // Session guard checks reject MCP tokens, PM admin escalations, and cross-project admins.
        const mcpExit = yield* Effect.exit(
          engine.assertSessionAuthorized(
            { subject: MCP_CLIENT_SUBJECT, scopes: [] },
            PROJ_A,
            "read_request",
          ),
        );
        assert.isTrue(Exit.isFailure(mcpExit));

        const pmAdminExit = yield* Effect.exit(
          engine.assertProjectAdminSession({ subject: "sub:pm-a", scopes: [] }, PROJ_A),
        );
        assert.isTrue(Exit.isFailure(pmAdminExit));

        const crossAdminExit = yield* Effect.exit(
          engine.assertProjectAdminSession({ subject: "sub:owner-a", scopes: [] }, PROJ_B),
        );
        assert.isTrue(Exit.isFailure(crossAdminExit));

        const ownAdmin = yield* engine.assertProjectAdminSession(
          { subject: "sub:operator-a", scopes: [] },
          PROJ_A,
        );
        assert.strictEqual(ownAdmin.actorId, OPERATOR_A);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "supports per-project policy overrides strictly isolated to that project and records audit events",
    () =>
      Effect.gen(function* () {
        const fakeAudit = makeFakeAuditLogPort();
        yield* Effect.gen(function* () {
          yield* runRolesMigrations();
          yield* runOrgPolicyMigrations();

          const roleStore = yield* ProjectRoleStore.ProjectRoleStore;
          const engine = yield* OrgRolePolicyEngine.OrgRolePolicyEngine;

          yield* roleStore.registerPrincipal({
            subject: "sub:dev-both",
            actorId: DEV_A,
            displayName: "Dev Both",
          });
          yield* roleStore.setRole({ projectId: PROJ_A, actorId: DEV_A, role: "developer" });
          yield* roleStore.setRole({ projectId: PROJ_B, actorId: DEV_A, role: "developer" });

          // Before override: developer cannot steer on PROJ_A or PROJ_B.
          assert.isFalse(
            (yield* engine.authorize({ actorId: DEV_A, projectId: PROJ_A, action: "steer" }))
              .allowed,
          );
          assert.isFalse(
            (yield* engine.authorize({ actorId: DEV_A, projectId: PROJ_B, action: "steer" }))
              .allowed,
          );

          yield* roleStore.setRole({ projectId: PROJ_A, actorId: OWNER_A, role: "owner" });
          // Apply override strictly on PROJ_A granting developer `steer`.
          const override = yield* engine.setProjectPolicy({
            projectId: PROJ_A,
            role: "developer",
            allowedActions: ["read_request", "read_artifact", "read_snapshot", "steer"],
            actorId: OWNER_A,
          });
          assert.strictEqual(override.projectId, PROJ_A);
          assert.strictEqual(override.updatedAtMs, 50_000);

          // PROJ_A now allows developer steer, while PROJ_B remains completely unaffected!
          assert.isTrue(
            (yield* engine.authorize({ actorId: DEV_A, projectId: PROJ_A, action: "steer" }))
              .allowed,
          );
          assert.isFalse(
            (yield* engine.authorize({ actorId: DEV_A, projectId: PROJ_B, action: "steer" }))
              .allowed,
          );

          const actionsA = yield* engine.getEffectiveRoleActions(PROJ_A, "developer");
          assert.isTrue(actionsA.includes("steer"));
          const actionsB = yield* engine.getEffectiveRoleActions(PROJ_B, "developer");
          assert.isFalse(actionsB.includes("steer"));

          // Filtering listPolicies by projectId returns only that project's overrides.
          const policiesA = yield* engine.listPolicies(PROJ_A);
          assert.strictEqual(policiesA.overrides.length, 1);
          const policiesB = yield* engine.listPolicies(PROJ_B);
          assert.strictEqual(policiesB.overrides.length, 0);
        }).pipe(Effect.provide(makeTestLayer(fakeAudit.layer)));

        const auditEntries = yield* fakeAudit.service.query({ projectId: PROJ_A });
        assert.strictEqual(auditEntries.length, 1);
        assert.strictEqual(auditEntries[0]?.category, "role");
        assert.strictEqual(auditEntries[0]?.actorId, OWNER_A);
      }),
  );

  it.effect(
    "R2-S3-02: refuses granting remove_approval_gate to non-owners, emptying owner core actions, or escalating beyond actorRole",
    () =>
      Effect.gen(function* () {
        yield* runRolesMigrations();
        yield* runOrgPolicyMigrations();
        const engine = yield* OrgRolePolicyEngine.OrgRolePolicyEngine;

        // 1. Refuses granting remove_approval_gate to operator / workflow_admin / developer
        for (const nonOwnerRole of ["operator", "workflow_admin", "developer", "pm"] as const) {
          const err = yield* Effect.flip(
            engine.setProjectPolicy({
              projectId: PROJ_A,
              role: nonOwnerRole,
              allowedActions: ["read_request", "remove_approval_gate"],
              actorId: OWNER_A,
              actorRole: "owner",
            }),
          );
          assert.strictEqual(err.reason, "not_permitted");
        }

        // 2. Refuses stripping core owner actions from owner
        const emptyOwnerErr = yield* Effect.flip(
          engine.setProjectPolicy({
            projectId: PROJ_A,
            role: "owner",
            allowedActions: ["read_request"],
            actorId: OWNER_A,
            actorRole: "owner",
          }),
        );
        assert.strictEqual(emptyOwnerErr.reason, "not_permitted");

        // 3. Refuses granting any action the caller's actorRole does not hold
        const escalateErr = yield* Effect.flip(
          engine.setProjectPolicy({
            projectId: PROJ_A,
            role: "developer",
            allowedActions: ["read_request", "approve"],
            actorId: OPERATOR_A,
            actorRole: "operator",
          }),
        );
        assert.strictEqual(escalateErr.reason, "not_permitted");

        const store = yield* ProjectRoleStore.ProjectRoleStore;
        yield* store.setRole({ projectId: PROJ_A, actorId: OWNER_A, role: "owner" });
        // A current owner may delegate a subset of their actions.
        const validOverride = yield* engine.setProjectPolicy({
          projectId: PROJ_A,
          role: "developer",
          allowedActions: ["read_request", "publish_preview"],
          actorId: OWNER_A,
          actorRole: "owner",
        });
        assert.deepStrictEqual(validOverride.allowedActions, ["publish_preview", "read_request"]);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});

it.effect(
  "keeps actor IDs distinct from login subjects and rechecks ownership after revocation",
  () =>
    Effect.gen(function* () {
      yield* runRolesMigrations();
      yield* runOrgPolicyMigrations();
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const engine = yield* OrgRolePolicyEngine.OrgRolePolicyEngine;
      yield* store.registerPrincipal({
        actorId: GLOBAL_OP,
        subject: DEV_A,
        displayName: "Global",
        globalOperator: true,
      });
      yield* store.registerPrincipal({
        actorId: DEV_A,
        subject: "sub:dev",
        displayName: "Developer",
      });
      yield* store.setRole({ projectId: PROJ_A, actorId: DEV_A, role: "developer" });
      const change = {
        actorId: DEV_A,
        actorRole: "owner",
        projectId: PROJ_A,
        role: "pm",
        allowedActions: [],
      } as const;
      assert.isFalse(
        (yield* engine.authorize({ actorId: DEV_A, projectId: PROJ_B, action: "read_request" }))
          .allowed,
      );
      assert.strictEqual(
        (yield* Effect.flip(engine.setProjectPolicy(change))).reason,
        "not_permitted",
      );
      yield* store.setRole({ projectId: PROJ_A, actorId: OWNER_A, role: "owner" });
      yield* store.setRole({ projectId: PROJ_A, actorId: DEV_A, role: "owner" });
      yield* engine.setProjectPolicy(change);
      yield* store.revokeRole({ projectId: PROJ_A, actorId: DEV_A });
      assert.strictEqual(
        (yield* Effect.flip(engine.setProjectPolicy({ ...change, allowedActions: ["approve"] })))
          .reason,
        "not_permitted",
      );
      assert.deepStrictEqual(yield* engine.getEffectiveRoleActions(PROJ_A, "pm"), []);
      assert.isFalse(
        yield* store.canAccessProject({
          actorId: DEV_A,
          projectId: PROJ_A,
          action: "read_request",
        }),
      );
    }).pipe(Effect.provide(makeTestLayer())),
);
