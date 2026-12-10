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

it.effect(
  "R2-S1-04 / R2-S2-05: rejects shared default auth subjects and supports per-session binding",
  () => {
    const currentMs = 1_700_000_000_000;
    return Effect.gen(function* () {
      yield* runRolesMigrations();
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const port = yield* ProjectRolePort;

      for (const sharedSubject of [
        "one-time-token",
        "desktop-bootstrap",
        "cli-issued-session",
        "administrative-bootstrap",
        "cloud-connect",
        "reusable-dev-token",
      ]) {
        assert.isTrue(ProjectRoleStore.isSharedDefaultAuthSubject(sharedSubject));

        const bootErr = yield* Effect.flip(store.bootstrapInitialOwner({ subject: sharedSubject }));
        assert.strictEqual(bootErr.reason, "invalid_input");

        const regErr = yield* Effect.flip(
          store.registerPrincipal({
            subject: sharedSubject,
            actorId: SteeringAuthorId.make(`actor:${sharedSubject}`),
            displayName: "Shared User",
          }),
        );
        assert.strictEqual(regErr.reason, "invalid_input");

        const setRoleErr = yield* Effect.flip(
          port.setRole({
            projectId: ProjectId.make("project-shared"),
            actorId: SteeringAuthorId.make(sharedSubject),
            role: "owner",
          }),
        );
        assert.strictEqual(setRoleErr.reason, "invalid_input");
      }

      assert.isFalse(ProjectRoleStore.isSharedDefaultAuthSubject("user:alice"));
      assert.isFalse(ProjectRoleStore.isSharedDefaultAuthSubject("session:sess-1"));

      // Per-session binding: register a principal under `session:<sessionId>`.
      const alice = SteeringAuthorId.make("user-alice");
      yield* store.registerPrincipal({
        subject: ProjectRoleStore.sessionPrincipalSubject("sess-alice-1"),
        actorId: alice,
        displayName: "Alice (Browser 1)",
      });

      // Alice's paired session (even though its credential subject is `one-time-token`) resolves via sessionId.
      const aliceSession = {
        subject: "one-time-token",
        sessionId: "sess-alice-1",
        scopes: [AuthOrchestrationOperateScope],
      };
      const resolvedAlice = yield* port.resolveActor(aliceSession);
      assert.isTrue(Option.isSome(resolvedAlice));
      assert.strictEqual(Option.getOrThrow(resolvedAlice).actorId, alice);
      assert.strictEqual(store.resolvePrincipalSync(aliceSession)?.actorId, alice);

      // Another browser with the SAME shared subject `one-time-token` and a different sessionId fails closed!
      const bobSession = {
        subject: "one-time-token",
        sessionId: "sess-bob-2",
        scopes: [AuthOrchestrationOperateScope],
      };
      assert.isTrue(Option.isNone(yield* port.resolveActor(bobSession)));
      assert.isNull(store.resolvePrincipalSync(bobSession));

      // A session with shared subject and no sessionId fails closed!
      assert.isTrue(
        Option.isNone(
          yield* port.resolveActor({
            subject: "one-time-token",
            scopes: [AuthOrchestrationOperateScope],
          }),
        ),
      );
    }).pipe(Effect.provide(makeTestLayer(() => currentMs)));
  },
);

it.effect("R2-S2-17: revokeRole refuses removing the last owner of a project", () => {
  const currentMs = 1_700_000_000_000;
  return Effect.gen(function* () {
    yield* runRolesMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const port = yield* ProjectRolePort;

    const projectId = ProjectId.make("project-owner-guard");
    const owner1 = SteeringAuthorId.make("owner-1");
    const owner2 = SteeringAuthorId.make("owner-2");

    yield* store.registerPrincipal({
      subject: "user:owner-1",
      actorId: owner1,
      displayName: "Owner 1",
    });
    yield* store.registerPrincipal({
      subject: "user:owner-2",
      actorId: owner2,
      displayName: "Owner 2",
    });

    yield* port.setRole({ projectId, actorId: owner1, role: "owner" });
    yield* port.setRole({ projectId, actorId: owner1, role: "pm" });

    // Refuses removing sole owner explicitly or via full revoke.
    const explicitErr = yield* Effect.flip(
      port.revokeRole({ projectId, actorId: owner1, role: "owner" }),
    );
    assert.strictEqual(explicitErr.reason, "not_permitted");
    assert.include(explicitErr.message, "cannot_remove_last_owner");

    const wildcardErr = yield* Effect.flip(port.revokeRole({ projectId, actorId: owner1 }));
    assert.strictEqual(wildcardErr.reason, "not_permitted");
    assert.include(wildcardErr.message, "cannot_remove_last_owner");

    // Revoking a non-owner role from the sole owner still succeeds.
    const pmRevoked = yield* port.revokeRole({ projectId, actorId: owner1, role: "pm" });
    assert.isTrue(pmRevoked.revoked);
    assert.deepStrictEqual(pmRevoked.remainingRoles, ["owner"]);

    // Once a second owner is added, revoking the first owner succeeds.
    yield* port.setRole({ projectId, actorId: owner2, role: "owner" });
    const owner1Revoked = yield* port.revokeRole({ projectId, actorId: owner1, role: "owner" });
    assert.isTrue(owner1Revoked.revoked);
    assert.deepStrictEqual(owner1Revoked.remainingRoles, []);

    // Now owner2 is the last owner and cannot be removed.
    const lastErr = yield* Effect.flip(
      port.revokeRole({ projectId, actorId: owner2, role: "owner" }),
    );
    assert.strictEqual(lastErr.reason, "not_permitted");
    assert.include(lastErr.message, "cannot_remove_last_owner");
  }).pipe(Effect.provide(makeTestLayer(() => currentMs)));
});
