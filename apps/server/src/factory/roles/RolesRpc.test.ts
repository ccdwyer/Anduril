import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import * as ProjectAccessGuard from "./ProjectAccessGuard.ts";
import * as ProjectRoleStore from "./ProjectRoleStore.ts";
import { runRolesMigrations } from "./RolesMigrations.ts";
import * as RolesRpc from "./RolesRpc.ts";

const makeTestLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const roles = ProjectRoleStore.layer.pipe(Layer.provide(sqlite));
  const guard = ProjectAccessGuard.layer.pipe(Layer.provide(roles));
  const rpc = RolesRpc.layer.pipe(Layer.provide(Layer.mergeAll(roles, guard)));
  return Layer.mergeAll(sqlite, roles, guard, rpc);
};

it.effect(
  "implements whoami, listProjectMembers, setProjectRole, and revokeProjectRole with strict ACL",
  () =>
    Effect.gen(function* () {
      yield* runRolesMigrations();
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* RolesRpc.RolesRpc;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");

      const ownerAlpha = SteeringAuthorId.make("owner-alpha");
      const alice = SteeringAuthorId.make("pm-alice");
      const bob = SteeringAuthorId.make("pm-bob");

      yield* store.registerPrincipal({
        subject: "subj-owner-alpha",
        actorId: ownerAlpha,
        displayName: "Owner Alpha",
      });
      yield* store.registerPrincipal({
        subject: "subj-alice",
        actorId: alice,
        displayName: "PM Alice",
      });
      yield* store.registerPrincipal({
        subject: "subj-bob",
        actorId: bob,
        displayName: "PM Bob",
      });
      yield* store.setRole({ projectId: projectAlpha, actorId: ownerAlpha, role: "owner" });
      yield* store.setRole({ projectId: projectBeta, actorId: bob, role: "pm" });

      const ownerSession = {
        subject: "subj-owner-alpha",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const aliceSession = {
        subject: "subj-alice",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const bobSession = {
        subject: "subj-bob",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const mcpSession = {
        subject: MCP_CLIENT_SUBJECT,
        scopes: [AuthOrchestrationOperateScope],
      } as const;

      // 1. whoami
      const whoamiOwner = yield* rpc.whoami({}, ownerSession);
      assert.strictEqual(whoamiOwner.principal.actorId, ownerAlpha);
      assert.deepStrictEqual(whoamiOwner.principal.rolesByProject[projectAlpha], ["owner"]);

      const mcpErr = yield* rpc.whoami({}, mcpSession).pipe(Effect.flip);
      assert.strictEqual(mcpErr.reason, "not_permitted");

      const unknownErr = yield* rpc
        .whoami({}, { subject: "subj-unknown", scopes: [AuthOrchestrationOperateScope] })
        .pipe(Effect.flip);
      assert.strictEqual(unknownErr.reason, "not_found");

      // 2. setProjectRole: owner grants PM role to Alice on project-alpha; Bob is refused with owner_required.
      const bobSetErr = yield* rpc
        .setProjectRole(
          {
            projectId: projectAlpha,
            actorId: bob,
            role: "developer",
          },
          bobSession,
        )
        .pipe(Effect.flip);
      assert.strictEqual(bobSetErr.reason, "owner_required");

      const setRes = yield* rpc.setProjectRole(
        {
          projectId: projectAlpha,
          actorId: alice,
          displayName: TrimmedNonEmptyString.make("Alice PM"),
          role: "pm",
        },
        ownerSession,
      );
      assert.strictEqual(setRes.member.actorId, alice);
      assert.deepStrictEqual(setRes.member.roles, ["pm"]);

      // 3. listProjectMembers: Alice can list project-alpha members, but NOT project-beta!
      const alphaMembers = yield* rpc.listProjectMembers({ projectId: projectAlpha }, aliceSession);
      assert.strictEqual(alphaMembers.members.length, 2);

      const crossListErr = yield* rpc
        .listProjectMembers({ projectId: projectBeta }, aliceSession)
        .pipe(Effect.flip);
      assert.strictEqual(crossListErr.reason, "not_permitted");

      // 4. revokeProjectRole: PM Alice cannot revoke roles; Owner Alpha can.
      const aliceRevokeErr = yield* rpc
        .revokeProjectRole(
          {
            projectId: projectAlpha,
            actorId: ownerAlpha,
            role: "owner",
          },
          aliceSession,
        )
        .pipe(Effect.flip);
      assert.strictEqual(aliceRevokeErr.reason, "owner_required");

      const revokeRes = yield* rpc.revokeProjectRole(
        {
          projectId: projectAlpha,
          actorId: alice,
          role: "pm",
        },
        ownerSession,
      );
      assert.isTrue(revokeRes.revoked);
      assert.deepStrictEqual(revokeRes.remainingRoles, []);

      // After revocation, Alice can no longer list project-alpha members.
      const afterRevokeErr = yield* rpc
        .listProjectMembers({ projectId: projectAlpha }, aliceSession)
        .pipe(Effect.flip);
      assert.strictEqual(afterRevokeErr.reason, "not_permitted");
    }).pipe(Effect.provide(makeTestLayer())),
);
