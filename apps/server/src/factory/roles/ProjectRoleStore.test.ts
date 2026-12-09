import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  FactoryRequestId,
  ProjectId,
  SteeringAuthorId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import * as ProjectRoleStore from "./ProjectRoleStore.ts";
import { runRolesMigrations } from "./RolesMigrations.ts";

const makeTestLayer = (now: () => number) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const roleStore = ProjectRoleStore.layerWith({ now }).pipe(Layer.provide(sqlite));
  const identity = ProjectRoleStore.steeringIdentityLayer.pipe(Layer.provide(roleStore));
  return Layer.mergeAll(sqlite, roleStore, identity);
};

it.effect(
  "persists multi-PM roles in SQLite, keeps read-through cache synchronized, and powers SteeringIdentity.layerFromProjectRoles",
  () => {
    let currentMs = 1_700_000_000_000;
    return Effect.gen(function* () {
      yield* runRolesMigrations();
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const port = yield* ProjectRolePort;
      const identity = yield* SteeringIdentity.SteeringIdentity;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");
      const reqAlpha = FactoryRequestId.make("req:alpha-1");
      const reqBeta = FactoryRequestId.make("req:beta-1");

      const alice = SteeringAuthorId.make("pm-alice");
      const bob = SteeringAuthorId.make("pm-bob");
      const ownerAlpha = SteeringAuthorId.make("owner-alpha");
      const operator = SteeringAuthorId.make("op-fleet");

      yield* store.registerPrincipal({
        subject: "session-alice",
        actorId: alice,
        displayName: "PM Alice",
      });
      yield* store.registerPrincipal({
        subject: "session-bob",
        actorId: bob,
        displayName: "PM Bob",
      });
      yield* store.registerPrincipal({
        subject: "session-owner-alpha",
        actorId: ownerAlpha,
        displayName: "Owner Alpha",
      });
      yield* store.registerPrincipal({
        subject: "session-op",
        actorId: operator,
        displayName: "Fleet Operator",
        globalOperator: true,
      });

      yield* port.setRole({ projectId: projectAlpha, actorId: alice, role: "pm" });
      yield* port.setRole({ projectId: projectAlpha, actorId: ownerAlpha, role: "owner" });
      yield* port.setRole({ projectId: projectBeta, actorId: bob, role: "pm" });
      yield* port.bindRequestProject(reqAlpha, projectAlpha);
      yield* port.bindRequestProject(reqBeta, projectBeta);

      // Verify async ProjectRolePort queries.
      assert.isTrue(yield* port.canAccessRequest(alice, reqAlpha, "approve"));
      assert.isFalse(yield* port.canAccessRequest(alice, reqBeta, "read_request"));
      assert.isTrue(yield* port.canAccessRequest(bob, reqBeta, "steer"));
      assert.isFalse(yield* port.canAccessRequest(bob, reqAlpha, "read_artifact"));

      const aliceVisible = yield* port.listVisibleRequestIds(alice);
      assert.deepStrictEqual(aliceVisible, [reqAlpha]);
      const bobVisible = yield* port.listVisibleRequestIds(bob, [reqAlpha, reqBeta]);
      assert.deepStrictEqual(bobVisible, [reqBeta]);

      assert.isTrue(Option.isSome(yield* port.getProjectForRequest(reqAlpha)));
      assert.strictEqual(
        Option.getOrThrow(yield* port.getProjectForRequest(reqAlpha)),
        projectAlpha,
      );

      // Verify MCP token is never resolved as a principal.
      const mcpResolved = yield* port.resolveActor({
        subject: MCP_CLIENT_SUBJECT,
        scopes: [AuthOrchestrationOperateScope],
      });
      assert.isTrue(Option.isNone(mcpResolved));

      // Verify synchronous read-through cache AND SteeringIdentity.layerFromProjectRoles!
      const aliceSession = {
        subject: "session-alice",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const bobSession = {
        subject: "session-bob",
        scopes: [AuthOrchestrationOperateScope],
      } as const;

      assert.strictEqual(store.resolvePrincipalSync(aliceSession)?.actorId, alice);
      assert.strictEqual(identity.actorOf(aliceSession), alice);
      assert.strictEqual(identity.actorOf(bobSession), bob);
      assert.isNull(
        identity.actorOf({ subject: MCP_CLIENT_SUBJECT, scopes: [AuthOrchestrationOperateScope] }),
      );

      assert.strictEqual(identity.requestPm(reqAlpha), alice);
      assert.strictEqual(identity.projectOwner(reqAlpha), ownerAlpha);
      assert.strictEqual(identity.requestPm(reqBeta), bob);
      assert.isNull(identity.projectOwner(reqBeta));

      assert.isNull(identity.controlRoleOf(alice));
      assert.strictEqual(identity.controlRoleOf(ownerAlpha), "owner");
      assert.strictEqual(identity.controlRoleOf(operator), "owner");

      // Refresh cache from SQLite and verify sync lookups remain identical.
      currentMs += 1_000;
      yield* store.refreshCache();
      assert.strictEqual(identity.requestPm(reqAlpha), alice);
      assert.strictEqual(identity.projectOwner(reqAlpha), ownerAlpha);

      // Revoke role updates both SQLite and cache immediately.
      const membersBefore = yield* port.listProjectMembers(projectAlpha);
      assert.strictEqual(membersBefore.length, 2);

      const revoked = yield* port.revokeRole({
        projectId: projectAlpha,
        actorId: alice,
        role: "pm",
      });
      assert.isTrue(revoked.revoked);
      assert.deepStrictEqual(revoked.remainingRoles, []);
      assert.isFalse(yield* port.canAccessRequest(alice, reqAlpha, "read_request"));
      // Owner becomes fallback PM in resolveRequestPmSync when no explicit PM remains.
      assert.strictEqual(identity.requestPm(reqAlpha), ownerAlpha);

      // Direct roleAllowsAction checks.
      assert.isTrue(ProjectRoleStore.roleAllowsAction(["operator"], false, "manage_fleet"));
      assert.isFalse(ProjectRoleStore.roleAllowsAction(["pm"], false, "manage_fleet"));
    }).pipe(Effect.provide(makeTestLayer(() => currentMs)));
  },
);
