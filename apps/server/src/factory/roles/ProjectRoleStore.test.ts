import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { MCP_CLIENT_SUBJECT, ServerAuthSessionsListError } from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "./ProjectRolePort.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import * as AuditLogStore from "../ops/audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../ops/audit/ComplianceMigrations.ts";
import { MemberSessionRevoker } from "./MemberSessionRevoker.ts";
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

      assert.isTrue(yield* port.canAccessRequest(bob, reqBeta, "open_pr"));
      assert.isFalse(yield* port.canAccessRequest(bob, reqAlpha, "open_pr"));
      assert.isTrue(ProjectRoleStore.roleAllowsAction(["developer"], false, "open_pr"));
      assert.isFalse(ProjectRoleStore.roleAllowsAction(["developer"], false, "approve"));
      assert.isFalse(ProjectRoleStore.roleAllowsAction(["gate_approver"], false, "open_pr"));
      assert.isTrue(ProjectRoleStore.roleAllowsAction(["gate_approver"], false, "approve"));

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
        "reusable-dev-token-child",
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

it.effect("keeps the same escalation owner and PM across sign-ins and cache reloads", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const projectId = ProjectId.make("alpha");
    const requestId = FactoryRequestId.make("routed");
    yield* store.bindRequestProject(requestId, projectId);
    for (const role of ["owner", "pm"] as const) {
      for (const name of ["zoe", "amy"]) {
        yield* store.setRole({ projectId, actorId: SteeringAuthorId.make(name + role), role });
      }
    }
    const recipients = () => [
      store.resolveProjectOwnerSync(requestId),
      store.resolveRequestPmSync(requestId),
    ];
    const initial = [SteeringAuthorId.make("amyowner"), SteeringAuthorId.make("amypm")];
    assert.deepStrictEqual(recipients(), initial);
    for (const actor of initial) {
      yield* store.resolveActor({ subject: actor, scopes: [] });
    }
    assert.deepStrictEqual(recipients(), initial);
    yield* store.refreshCache();
    assert.deepStrictEqual(recipients(), initial);
    yield* store.listProjectMembers(projectId);
    assert.deepStrictEqual(recipients(), initial);
  }).pipe(Effect.provide(makeTestLayer(() => 1))),
);

it.effect("does not route escalations through an uncommitted request binding", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const projectId = ProjectId.make("alpha");
    const actorId = SteeringAuthorId.make("owner");
    const requestId = FactoryRequestId.make("nested");
    yield* store.setRole({ projectId, actorId, role: "owner" });
    const bindAndRead = Effect.gen(function* () {
      yield* store.bindRequestProject(requestId, projectId);
      assert.deepStrictEqual(yield* store.getProjectForRequest(requestId), Option.some(projectId));
      assert.deepStrictEqual(yield* store.listVisibleRequestIds(actorId), [requestId]);
      yield* store.refreshCache();
      assert.isNull(store.resolveProjectOwnerSync(requestId));
    });
    yield* sql
      .withTransaction(bindAndRead.pipe(Effect.andThen(Effect.fail("rollback"))))
      .pipe(Effect.flip);
    assert.isNull(store.resolveProjectOwnerSync(requestId));
    assert.isNull(store.resolveRequestPmSync(requestId));
    yield* sql.withTransaction(bindAndRead);
    assert.strictEqual(store.resolveProjectOwnerSync(requestId), actorId);
  }).pipe(Effect.provide(makeTestLayer(() => 1))),
);

it.effect("discards role and principal changes after an outer transaction aborts", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const projectId = ProjectId.make("alpha");
    const actorId = SteeringAuthorId.make("new-member");
    const owner = SteeringAuthorId.make("owner");
    const requestId = FactoryRequestId.make("existing");
    const session = { subject: "new-user", scopes: [] };
    const bootstrap = Effect.gen(function* () {
      const initial = yield* store.bootstrapInitialOwner({
        projectId,
        subject: session.subject,
        actorId,
      });
      assert.deepStrictEqual(initial.rolesByProject[projectId], ["owner"]);
      assert.isTrue(initial.globalOperator);
      return yield* Effect.fail("rollback");
    });
    assert.strictEqual(yield* sql.withTransaction(bootstrap).pipe(Effect.flip), "rollback");
    assert.isNull(store.resolvePrincipalSync(session));
    assert.isTrue(yield* store.needsInitialOwner());
    yield* store.setRole({ projectId, actorId: owner, role: "owner" });
    yield* store.bindRequestProject(requestId, projectId);
    const transfer = Effect.gen(function* () {
      const registered = yield* store.registerPrincipal({
        actorId,
        subject: session.subject,
        displayName: "New member",
        globalOperator: true,
      });
      assert.isTrue(registered.globalOperator);
      yield* store.setRole({ projectId, actorId, role: "owner" });
      yield* store.revokeRole({ projectId, actorId: owner });
      assert.deepStrictEqual(
        (yield* store.listProjectMembers(projectId)).map((m) => m.actorId),
        [actorId],
      );
      const actor = Option.getOrThrow(yield* store.resolveActor(session));
      assert.deepStrictEqual(actor.rolesByProject[projectId], ["owner"]);
      assert.strictEqual(store.resolveProjectOwnerSync(requestId), owner);
      assert.isNull(store.resolvePrincipalSync(session));
    });
    yield* sql
      .withTransaction(transfer.pipe(Effect.andThen(Effect.fail("rollback"))))
      .pipe(Effect.flip);
    assert.isNull(store.resolvePrincipalSync(session));
    assert.isNull(store.resolveControlRoleSync(actorId));
    assert.strictEqual(store.resolveProjectOwnerSync(requestId), owner);
    yield* sql.withTransaction(transfer);
    assert.strictEqual(store.resolveProjectOwnerSync(requestId), actorId);
    assert.isTrue(store.resolvePrincipalSync(session)?.globalOperator);
  }).pipe(Effect.provide(makeTestLayer(() => 1))),
);

it.effect("ignores orphaned and shared owner records and refuses stale owner writes", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("alpha");
    const actorId = SteeringAuthorId.make("owner");
    yield* store.setRole({ projectId, actorId, role: "owner" });
    yield* sql`INSERT INTO factory_project_memberships(project_id,actor_id,role,updated_at_ms) VALUES ('alpha','orphan','owner',1), ('alpha','shared','owner',1)`;
    yield* sql`INSERT INTO factory_project_principals VALUES ('shared','mcp-client','Invalid',0,1)`;
    const requestId = FactoryRequestId.make("routing");
    yield* store.bindRequestProject(requestId, projectId);
    yield* store.refreshCache();
    assert.strictEqual(store.resolveProjectOwnerSync(requestId), actorId);
    assert.strictEqual(store.resolveRequestPmSync(requestId), actorId);
    assert.deepStrictEqual(
      (yield* store.listProjectMembers(projectId)).map((member) => member.actorId),
      [actorId],
    );
    const shared = SteeringAuthorId.make("shared");
    assert.isFalse(
      yield* store.canAccessProject({ actorId: shared, projectId, action: "read_request" }),
    );
    assert.isNull(store.resolveControlRoleSync(shared));
    assert.strictEqual(
      (yield* Effect.flip(store.revokeRole({ projectId, actorId }))).reason,
      "not_permitted",
    );
    const other = SteeringAuthorId.make("other");
    yield* store.setRole({ projectId, actorId: other, role: "owner" });
    yield* store.revokeRole({ projectId, actorId });
    const stale = Effect.provideService(ProjectRoleStore.MembershipSession, {
      subject: actorId,
      scopes: [],
    });
    assert.strictEqual(
      (yield* Effect.flip(store.setRole({ projectId, actorId, role: "owner" }).pipe(stale))).reason,
      "owner_required",
    );
    assert.strictEqual(
      (yield* Effect.flip(store.revokeRole({ projectId, actorId: other }).pipe(stale))).reason,
      "owner_required",
    );
  }).pipe(Effect.provide(makeTestLayer(() => 1))),
);

it.effect(
  "refuses, in plain words, a grant whose new principal would take another person's sign-in subject",
  () =>
    Effect.gen(function* () {
      yield* runRolesMigrations();
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const port = yield* ProjectRolePort;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project-dup");
      const member = SteeringAuthorId.make("member-123");
      yield* store.registerPrincipal({
        subject: "alice",
        actorId: member,
        displayName: "Alice Lee",
      });

      const refused = yield* Effect.flip(
        port.setRole({ projectId: project, actorId: SteeringAuthorId.make("alice"), role: "pm" }),
      );
      assert.strictEqual(refused.reason, "invalid_input");
      assert.include(refused.message, "member-123");
      assert.include(refused.message, "Alice Lee");
      const rows = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM factory_project_principals WHERE subject = 'alice'`;
      assert.strictEqual(rows[0]?.count, 1);
      const signedIn = Option.getOrThrow(
        yield* port.resolveActor({ subject: "alice", scopes: [] }),
      );
      assert.strictEqual(signedIn.actorId, member);
      assert.isUndefined(signedIn.rolesByProject[project]);
    }).pipe(Effect.provide(makeTestLayer(() => 1_700_000_000_000))),
);

const makeAuditedLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const audit = AuditLogStore.layer.pipe(Layer.provide(sqlite));
  const roles = ProjectRoleStore.layerWith({ now: () => 1_700_000_000_000 }).pipe(
    Layer.provide(Layer.merge(sqlite, audit)),
  );
  return Layer.mergeAll(sqlite, audit, roles);
};

it.effect("audits the first owner's claim", () =>
  Effect.gen(function* () {
    yield* runRolesMigrations();
    yield* runComplianceMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const sql = yield* SqlClient.SqlClient;
    yield* store.bootstrapInitialOwner({
      subject: "session:first",
      actorId: SteeringAuthorId.make("first"),
      projectId: ProjectId.make("alpha"),
    });
    assert.deepStrictEqual(
      yield* sql`SELECT actor_id, entity_id, summary FROM factory_audit_log WHERE category='role'`,
      [
        {
          actor_id: "first",
          entity_id: "alpha:first",
          summary: "Project roles for first changed from none to owner (first owner).",
        },
      ],
    );
  }).pipe(Effect.provide(makeAuditedLayer())),
);

it.effect("audits every role grant and revoke in the same transaction as the change", () => {
  return Effect.gen(function* () {
    yield* runRolesMigrations();
    yield* runComplianceMigrations();
    const store = yield* ProjectRoleStore.ProjectRoleStore;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("alpha");
    const owner = SteeringAuthorId.make("owner");
    const member = SteeringAuthorId.make("member");
    const asOwner = Effect.provideService(ProjectRoleStore.MembershipSession, {
      subject: owner,
      scopes: [],
    });
    const rows = () =>
      sql<{
        actor_id: string;
        project_id: string;
        category: string;
        entity_id: string;
        summary: string;
      }>`
        SELECT actor_id, project_id, category, entity_id, summary FROM factory_audit_log ORDER BY seq`;
    yield* store.registerPrincipal({ subject: "member", actorId: member, displayName: "Member" });
    yield* store.setRole({ projectId, actorId: owner, role: "owner" });
    yield* store.setRole({ projectId, actorId: member, role: "developer" }).pipe(asOwner);
    yield* store.revokeRole({ projectId, actorId: member, role: "developer" }).pipe(asOwner);
    const row = (actor: string, entity: string, summary: string) => ({
      actor_id: actor,
      project_id: "alpha",
      category: "role",
      entity_id: `alpha:${entity}`,
      summary,
    });
    assert.deepStrictEqual(yield* rows(), [
      row("system:project-roles", "owner", "Project roles for owner changed from none to owner."),
      row("owner", "member", "Project roles for member changed from none to developer."),
      row("owner", "member", "Project roles for member changed from developer to none."),
    ]);

    yield* store.setRole({ projectId, actorId: member, role: "developer" }).pipe(asOwner);
    const requestId = FactoryRequestId.make("audited");
    yield* store.bindRequestProject(requestId, projectId);
    yield* sql`DROP TABLE factory_audit_log`;
    const roster = () =>
      store
        .listProjectMembers(projectId)
        .pipe(Effect.map((all) => all.find((m) => m.actorId === member)?.roles));
    assert.strictEqual(
      (yield* Effect.flip(store.setRole({ projectId, actorId: member, role: "pm" }).pipe(asOwner)))
        .reason,
      "store",
    );
    assert.strictEqual(
      (yield* Effect.flip(store.revokeRole({ projectId, actorId: member }).pipe(asOwner))).reason,
      "store",
    );
    assert.deepStrictEqual(yield* roster(), ["developer"]);
    assert.strictEqual(store.resolveRequestPmSync(requestId), owner);
  }).pipe(Effect.provide(makeAuditedLayer()));
});

const makeRevokingLayer = (fail = false) => {
  const revoked: Array<string> = [];
  const revoker = Layer.succeed(
    MemberSessionRevoker,
    MemberSessionRevoker.of({
      revoke: (sessionIds) =>
        fail
          ? Effect.fail(new ServerAuthSessionsListError({ cause: "auth store unavailable" }))
          : Effect.sync(() => {
              revoked.push(...sessionIds);
              return sessionIds;
            }),
    }),
  );
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const audit = AuditLogStore.layer.pipe(Layer.provide(sqlite));
  const roles = ProjectRoleStore.layerWith({ now: () => 1_700_000_000_000 }).pipe(
    Layer.provide(Layer.mergeAll(sqlite, audit, revoker)),
  );
  return { revoked, layer: Layer.mergeAll(sqlite, audit, roles) };
};

const migrateRolesAndAudit = Effect.gen(function* () {
  yield* runRolesMigrations();
  yield* runComplianceMigrations();
});

// The role store reads a paired session's id at runtime; the port type only names subject and scopes.
const pairedSession = (sessionId: string) => ({ subject: "one-time-token", sessionId, scopes: [] });

const revocationSetup = Effect.gen(function* () {
  const store = yield* ProjectRoleStore.ProjectRoleStore;
  const owner = SteeringAuthorId.make("owner");
  yield* store.registerPrincipal({ subject: "session:owner-1", actorId: owner, displayName: "O" });
  for (const project of ["alpha", "beta"])
    yield* store.setRole({ projectId: ProjectId.make(project), actorId: owner, role: "owner" });
  const asOwner = Effect.provideService(
    ProjectRoleStore.MembershipSession,
    pairedSession("owner-1"),
  );
  return { store, owner, asOwner };
});

it.effect(
  "signs out a removed member's paired session once their last project membership goes, and audits it",
  () => {
    const { revoked, layer } = makeRevokingLayer();
    return Effect.gen(function* () {
      yield* migrateRolesAndAudit;
      const { store, asOwner } = yield* revocationSetup;
      const sql = yield* SqlClient.SqlClient;
      const alpha = ProjectId.make("alpha");
      const beta = ProjectId.make("beta");
      const bob = SteeringAuthorId.make("bob");
      yield* store.registerPrincipal({ subject: "session:bob-1", actorId: bob, displayName: "B" });
      yield* store.setRole({ projectId: alpha, actorId: bob, role: "developer" }).pipe(asOwner);
      yield* store.setRole({ projectId: beta, actorId: bob, role: "developer" }).pipe(asOwner);

      // Another project keeps the session; only the removed project goes.
      yield* store.revokeRole({ projectId: alpha, actorId: bob }).pipe(asOwner);
      assert.deepStrictEqual(revoked, []);
      assert.isFalse(
        yield* store.canAccessProject({ actorId: bob, projectId: alpha, action: "read_request" }),
      );
      assert.isTrue(
        yield* store.canAccessProject({ actorId: bob, projectId: beta, action: "read_request" }),
      );

      yield* store.revokeRole({ projectId: beta, actorId: bob, role: "developer" }).pipe(asOwner);
      assert.deepStrictEqual(revoked, ["bob-1"]);
      assert.deepStrictEqual(
        yield* sql<{ actor_id: string; project_id: string; entity_id: string; summary: string }>`
          SELECT actor_id, project_id, entity_id, summary FROM factory_audit_log
          WHERE summary LIKE '%signed out%'`,
        [
          {
            actor_id: "owner",
            project_id: "beta",
            entity_id: "beta:bob",
            summary: "Signed out bob's paired session: their last project membership was removed.",
          },
        ],
      );

      // A removal that fails rolls back before anything is signed out.
      const dave = SteeringAuthorId.make("dave");
      yield* store.registerPrincipal({
        subject: "session:dave-1",
        actorId: dave,
        displayName: "D",
      });
      yield* store.setRole({ projectId: alpha, actorId: dave, role: "developer" }).pipe(asOwner);
      yield* sql`DROP TABLE factory_audit_log`;
      assert.strictEqual(
        (yield* Effect.flip(store.revokeRole({ projectId: alpha, actorId: dave }).pipe(asOwner)))
          .reason,
        "store",
      );
      assert.deepStrictEqual(revoked, ["bob-1"]);
      assert.isTrue(
        yield* store.canAccessProject({ actorId: dave, projectId: alpha, action: "read_request" }),
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("never signs out a global operator, the bootstrapped environment owner included", () => {
  const { revoked, layer } = makeRevokingLayer();
  return Effect.gen(function* () {
    yield* migrateRolesAndAudit;
    const alpha = ProjectId.make("alpha");
    const first = SteeringAuthorId.make("first");
    const operator = SteeringAuthorId.make("operator");
    yield* (yield* ProjectRoleStore.ProjectRoleStore).bootstrapInitialOwner({
      subject: "session:first-1",
      actorId: first,
      projectId: alpha,
    });
    const { store, owner, asOwner } = yield* revocationSetup;
    yield* store.registerPrincipal({
      subject: "session:operator-1",
      actorId: operator,
      displayName: "Op",
      globalOperator: true,
    });
    yield* store.setRole({ projectId: alpha, actorId: operator, role: "developer" }).pipe(asOwner);
    yield* store.revokeRole({ projectId: alpha, actorId: first }).pipe(asOwner);
    yield* store.revokeRole({ projectId: alpha, actorId: operator }).pipe(asOwner);
    assert.deepStrictEqual(revoked, []);
    assert.isTrue(
      yield* store.canAccessProject({ actorId: owner, projectId: alpha, action: "read_request" }),
    );
  }).pipe(Effect.provide(layer));
});

it.effect("refuses to let an owner remove their own last project role", () => {
  const { revoked, layer } = makeRevokingLayer();
  return Effect.gen(function* () {
    yield* migrateRolesAndAudit;
    const { store, owner, asOwner } = yield* revocationSetup;
    const alpha = ProjectId.make("alpha");
    const beta = ProjectId.make("beta");
    const carol = SteeringAuthorId.make("carol");
    yield* store.registerPrincipal({
      subject: "session:carol-1",
      actorId: carol,
      displayName: "C",
    });
    for (const projectId of [alpha, beta])
      yield* store.setRole({ projectId, actorId: carol, role: "owner" }).pipe(asOwner);
    const asCarol = Effect.provideService(
      ProjectRoleStore.MembershipSession,
      pairedSession("carol-1"),
    );
    // The owner may drop one of several projects, but not the last one.
    yield* store.revokeRole({ projectId: beta, actorId: owner, role: "owner" }).pipe(asOwner);
    const refused = yield* Effect.flip(
      store.revokeRole({ projectId: alpha, actorId: owner, role: "owner" }).pipe(asOwner),
    );
    assert.strictEqual(refused.reason, "not_permitted");
    assert.deepStrictEqual(revoked, []);
    assert.isTrue(
      yield* store.canAccessProject({ actorId: owner, projectId: alpha, action: "read_request" }),
    );
    yield* store.revokeRole({ projectId: alpha, actorId: owner, role: "owner" }).pipe(asCarol);
    assert.deepStrictEqual(revoked, ["owner-1"]);
  }).pipe(Effect.provide(layer));
});

it.effect("audits a sign-out that failed so an owner can revoke the session by hand", () => {
  const { layer } = makeRevokingLayer(true);
  return Effect.gen(function* () {
    yield* migrateRolesAndAudit;
    const { store, asOwner } = yield* revocationSetup;
    const sql = yield* SqlClient.SqlClient;
    const alpha = ProjectId.make("alpha");
    const erin = SteeringAuthorId.make("erin");
    yield* store.registerPrincipal({ subject: "session:erin-1", actorId: erin, displayName: "E" });
    yield* store.setRole({ projectId: alpha, actorId: erin, role: "developer" }).pipe(asOwner);
    yield* store.revokeRole({ projectId: alpha, actorId: erin }).pipe(asOwner);
    assert.isFalse(
      yield* store.canAccessProject({ actorId: erin, projectId: alpha, action: "read_request" }),
    );
    assert.deepStrictEqual(
      (yield* sql<{ summary: string }>`
        SELECT summary FROM factory_audit_log WHERE entity_id = 'alpha:erin' AND summary LIKE '%sign out%'`).map(
        (row) => row.summary,
      ),
      [
        "Could not sign out erin's paired session after their last project membership was removed. Revoke it in Settings → Access.",
      ],
    );
  }).pipe(Effect.provide(layer));
});

it.effect(
  "signs out former members at startup when a removal committed but its sign-out never ran",
  () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-former-members-",
      });
      const filename = `${dir}/roles.sqlite`;
      // The first server dies after the removal commits, so it never signs anyone out.
      const crashed = () => {
        const sqlite = NodeSqliteClient.layer({ filename });
        const audit = AuditLogStore.layer.pipe(Layer.provide(sqlite));
        const roles = ProjectRoleStore.layerWith({ now: () => 1_700_000_000_000 }).pipe(
          Layer.provide(Layer.mergeAll(sqlite, audit)),
        );
        return Layer.mergeAll(sqlite, audit, roles);
      };
      const restarted = () => {
        const revoked: Array<string> = [];
        // Like EnvironmentAuth, a session already revoked is no longer live and is skipped.
        const revoker = Layer.succeed(
          MemberSessionRevoker,
          MemberSessionRevoker.of({
            revoke: (sessionIds) =>
              Effect.sync(() => {
                const live = sessionIds.filter((id) => !revoked.includes(id));
                revoked.push(...live);
                return live;
              }),
          }),
        );
        const sqlite = NodeSqliteClient.layer({ filename });
        const audit = AuditLogStore.layer.pipe(Layer.provide(sqlite));
        const roles = ProjectRoleStore.layerWith({ now: () => 1_700_000_000_000 }).pipe(
          Layer.provide(Layer.mergeAll(sqlite, audit, revoker)),
        );
        const sweep = ProjectRoleStore.formerMemberSweepLayer.pipe(
          Layer.provide(Layer.mergeAll(roles, audit, revoker)),
          Layer.provide(
            Layer.succeed(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({ T3CODE_FACTORY: true }),
            ),
          ),
        );
        return { revoked, layer: Layer.mergeAll(sqlite, roles, sweep) };
      };
      yield* Effect.gen(function* () {
        yield* migrateRolesAndAudit;
        const { store, asOwner } = yield* revocationSetup;
        const sql = yield* SqlClient.SqlClient;
        const alpha = ProjectId.make("alpha");
        const member = (name: string, globalOperator = false) =>
          store
            .registerPrincipal({
              subject: `session:${name}-1`,
              actorId: SteeringAuthorId.make(name),
              displayName: name,
              globalOperator,
            })
            .pipe(
              Effect.andThen(
                store
                  .setRole({
                    projectId: alpha,
                    actorId: SteeringAuthorId.make(name),
                    role: "developer",
                  })
                  .pipe(asOwner),
              ),
            );
        for (const name of ["bob", "carol", "dan"]) yield* member(name);
        yield* member("operator", true);
        yield* store
          .revokeRole({ projectId: alpha, actorId: SteeringAuthorId.make("bob") })
          .pipe(asOwner);
        yield* store
          .revokeRole({ projectId: alpha, actorId: SteeringAuthorId.make("operator") })
          .pipe(asOwner);
        // Dan's guest access ran out without anyone removing him.
        yield* sql`UPDATE factory_project_memberships SET expires_at_ms = 1 WHERE actor_id = 'dan'`;
      }).pipe(Effect.provide(crashed()));

      const { revoked, layer } = restarted();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(revoked.toSorted(), ["bob-1", "dan-1"]);
        assert.deepStrictEqual(
          yield* sql<{
            actor_id: string;
            project_id: string | null;
            entity_id: string;
            summary: string;
          }>`
            SELECT actor_id, project_id, entity_id, summary FROM factory_audit_log
            WHERE summary LIKE 'Signed out%' ORDER BY entity_id`,
          [
            {
              actor_id: "system:project-roles",
              project_id: null,
              entity_id: "bob",
              summary: "Signed out bob's paired session: they no longer belong to any project.",
            },
            {
              actor_id: "system:project-roles",
              project_id: null,
              entity_id: "dan",
              summary: "Signed out dan's paired session: they no longer belong to any project.",
            },
          ],
        );

        // Later expiries are caught by the next sweep.
        yield* sql`UPDATE factory_project_memberships SET expires_at_ms = 1 WHERE actor_id = 'carol'`;
        yield* TestClock.adjust("10 minutes");
        assert.deepStrictEqual(revoked.toSorted(), ["bob-1", "carol-1", "dan-1"]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
