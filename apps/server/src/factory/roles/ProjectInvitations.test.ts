import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProjectMemberEntry } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { EnvironmentAuth, type AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { layerEnvironmentAuthTest } from "../../auth/EnvironmentAuth.testkit.ts";
import { SessionStore } from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { handleProjectInvitations } from "./ProjectInvitations.ts";
import * as AuditLogStore from "../ops/audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../ops/audit/ComplianceMigrations.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as OrgRolePolicyEngine from "../org/policies/OrgRolePolicyEngine.ts";
import { canSubmitWork } from "./ProjectAccessGuard.ts";
import { runRolesMigrations } from "./RolesMigrations.ts";
import * as Store from "./ProjectRoleStore.ts";

const db = NodeSqliteClient.layer({ filename: ":memory:" });
const services = Layer.merge(db, Store.layerWith({}).pipe(Layer.provide(db)));
const projectId = ProjectId.make("alpha");
const session = (id: string) => ({
  subject: "one-time-token",
  sessionId: AuthSessionId.make(id),
  scopes: [AuthOrchestrationOperateScope],
});
const call = Effect.fn("inviteTest.call")(function* (
  id: string | Pick<AuthenticatedSession, "sessionId" | "scopes" | "subject" | "expiresAt">,
  body: unknown,
  status = 200,
) {
  const req = HttpServerRequest.fromWeb(
    new Request("http://localhost/api/factory/invitations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const response = HttpServerResponse.toWeb(
    yield* handleProjectInvitations(req, typeof id === "string" ? session(id) : id),
  );
  assert.strictEqual(response.status, status);
  assert.strictEqual(response.headers.get("cache-control"), "no-store");
  return yield* Effect.promise(async (): Promise<unknown> => response.json());
});
const readMember = Schema.decodeUnknownEffect(ProjectMemberEntry);
const readExpiry = Schema.decodeUnknownEffect(Schema.Struct({ expiresAtMs: Schema.Int }));
const readIdentity = Schema.decodeUnknownEffect(Schema.Struct({ recipient: Schema.String }));
const readIssue = Schema.decodeUnknownEffect(
  Schema.Struct({ token: Schema.String, invitation: Schema.Struct({ inviteId: Schema.String }) }),
);
const issue = Effect.fn("inviteTest.issue")(function* () {
  const { recipient } = yield* readIdentity(yield* call("alice", { action: "identity" }));
  return yield* readIssue(
    yield* call("owner", { action: "create", role: "pm", projectId, recipient, duration: "day" }),
  );
});
const setup = Effect.fn("inviteTest.setup")(function* () {
  yield* runRolesMigrations();
  const store = yield* Store.ProjectRoleStore;
  yield* store.registerPrincipal({
    subject: "session:owner",
    actorId: SteeringAuthorId.make("owner"),
    displayName: "Owner",
  });
  yield* store.setRole({ projectId, actorId: SteeringAuthorId.make("owner"), role: "owner" });
  return store;
});
it.effect(
  "binds invitations to one device, keeps tokens private and expires guest roles in SQL and synchronous steering",
  () =>
    Effect.gen(function* () {
      const store = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const { token } = yield* issue();
      assert.isFalse(
        JSON.stringify(yield* sql`SELECT * FROM factory_project_invitations`).includes(token),
      );
      assert.isFalse(
        JSON.stringify(yield* call("owner", { action: "list", projectId })).includes(token),
      );
      yield* call("alice", { action: "list", projectId }, 403);
      const accept = {
        action: "accept",
        token,
        displayName: "Alice",
        role: "owner",
        actorId: "owner",
      };
      yield* call("bob", accept, 410);
      yield* call("alice", { action: "inspect", token });
      yield* call("alice", accept);
      assert.deepStrictEqual(
        store.resolvePrincipalSync(session("alice"))?.rolesByProject[projectId],
        ["pm"],
      );
      yield* call("alice", accept, 410);
      const alice = Option.getOrThrow(yield* store.resolveActor(session("alice")));
      assert.deepStrictEqual(alice.rolesByProject[projectId], ["pm"]);
      assert.isFalse(alice.globalOperator);
      assert.isFalse(yield* store.hasSubmissionGrant!(alice.actorId, projectId));
      const elevated = yield* Effect.exit(
        store
          .setRole({ projectId, actorId: alice.actorId, role: "owner" })
          .pipe(Effect.provideService(Store.MembershipSession, session("alice"))),
      );
      assert.strictEqual(elevated._tag, "Failure");
      const extended = yield* Effect.exit(
        store
          .setRole({ projectId, actorId: alice.actorId, role: "pm" })
          .pipe(Effect.provideService(Store.MembershipSession, session("alice"))),
      );
      assert.strictEqual(extended._tag, "Failure");
      assert.isTrue(Option.isNone(yield* store.resolveActor(session("bob"))));
      assert.strictEqual((yield* store.listProjectMembers(projectId)).length, 2);
      yield* TestClock.adjust(Duration.days(1));
      assert.isUndefined(store.resolvePrincipalSync(session("alice"))?.rolesByProject[projectId]);
      assert.isFalse(
        yield* store.canAccessProject({ actorId: alice.actorId, projectId, action: "steer" }),
      );
      assert.strictEqual((yield* store.listProjectMembers(projectId)).length, 1);
    }).pipe(Effect.provide(services)),
);
it.effect("validates new names while accepting a registered member's existing long name", () =>
  Effect.gen(function* () {
    const store = yield* setup();
    const { token } = yield* issue();
    const displayName = "A".repeat(81);
    const accept = { action: "accept", token, displayName };
    yield* call("alice", accept, 400);
    const actorId = SteeringAuthorId.make("alice");
    yield* store.registerPrincipal({ subject: "session:alice", actorId, displayName });
    const preview = yield* call("alice", { action: "inspect", token });
    assert.deepInclude(preview, { displayName });
    yield* call("alice", accept);
    assert.deepInclude(yield* call("alice", { action: "identity" }), { actorId, displayName });
  }).pipe(Effect.provide(services)),
);
it.effect("does not make an accepted guest permanent when a direct grant arrives late", () =>
  Effect.gen(function* () {
    const store = yield* setup();
    const { recipient } = yield* readIdentity(yield* call("alice", { action: "identity" }));
    const role = "developer";
    const { token } = yield* readIssue(
      yield* call("owner", { action: "create", role, projectId, recipient, duration: "day" }),
    );
    const accepted = yield* call("alice", { action: "accept", token, displayName: "Alice" });
    const { expiresAtMs } = yield* readExpiry(accepted);
    const { actorId } = Option.getOrThrow(yield* store.resolveActor(session("alice")));
    const grant = store
      .setRole({ projectId, actorId, role })
      .pipe(Effect.provideService(Store.MembershipSession, session("owner")));
    const receipt = yield* grant;
    assert.strictEqual(receipt.expiresAtMsByRole?.developer, expiresAtMs);
    yield* TestClock.adjust(Duration.days(1));
    assert.isUndefined(store.resolvePrincipalSync(session("alice"))?.rolesByProject[projectId]);
    assert.isUndefined((yield* grant).expiresAtMsByRole);
    assert.deepStrictEqual(
      store.resolvePrincipalSync(session("alice"))?.rolesByProject[projectId],
      [role],
    );
  }).pipe(Effect.provide(services)),
);

it.effect("shows which role expires when a guest also has a permanent role", () =>
  Effect.gen(function* () {
    const store = yield* setup();
    const { token } = yield* issue();
    const result = yield* call("alice", { action: "accept", token, displayName: "Alice" });
    const { expiresAtMs } = yield* readExpiry(result);
    const { actorId } = Option.getOrThrow(yield* store.resolveActor(session("alice")));
    const receipt = yield* store.setRole({ actorId, projectId, role: "developer" });
    const roster = () =>
      store
        .listProjectMembers(projectId)
        .pipe(Effect.map((members) => members.find((entry) => entry.actorId === actorId)));
    for (const row of [yield* roster(), receipt]) {
      assert.deepStrictEqual((yield* readMember(row)).expiresAtMsByRole, { pm: expiresAtMs });
    }
    yield* TestClock.adjust(Duration.days(1));
    const after = yield* readMember(yield* roster());
    assert.deepStrictEqual(after.roles, ["developer"]);
    assert.isUndefined(after.expiresAtMsByRole);
  }).pipe(Effect.provide(services)),
);

it.effect(
  "carries only the owner's PM submission choice through review, acceptance and expiry",
  () =>
    Effect.gen(function* () {
      const store = yield* setup();
      yield* runOrgPolicyMigrations();
      const { recipient } = yield* readIdentity(yield* call("alice", { action: "identity" }));
      const options = { action: "create", role: "pm", projectId, recipient, duration: "day" };
      const { token } = yield* readIssue(yield* call("owner", { ...options, submitWork: true }));
      const inspect = Schema.decodeUnknownEffect(
        Schema.Struct({ invitation: Schema.Struct({ submitWork: Schema.Boolean }) }),
      );
      assert.isTrue(
        (yield* inspect(yield* call("alice", { action: "inspect", token }))).invitation.submitWork,
      );
      yield* call("alice", { action: "accept", token, displayName: "Alice" });
      const { actorId } = Option.getOrThrow(yield* store.resolveActor(session("alice")));
      assert.isTrue(yield* canSubmitWork(store, actorId, projectId));
      assert.isFalse(yield* canSubmitWork(store, actorId, ProjectId.make("other")));
      assert.isFalse(
        yield* store.canAccessProject({ actorId, projectId, action: "manage_intake" }),
      );
      const duplicate = yield* readIssue(yield* call("owner", { ...options, submitWork: false }));
      const review = { action: "inspect", token: duplicate.token };
      yield* call("bob", review, 410);
      assert.deepStrictEqual(yield* call("alice", review, 409), {
        error: "already_member",
        projectId,
      });
      yield* call("alice", { ...review, action: "accept", displayName: "Alice" }, 409);
      assert.isTrue(yield* canSubmitWork(store, actorId, projectId));
      yield* TestClock.adjust(Duration.days(1));
      assert.isFalse(yield* canSubmitWork(store, actorId, projectId));
      const next = yield* readIssue(yield* call("owner", { ...options, submitWork: false }));
      yield* call("alice", { action: "accept", token: next.token, displayName: "Alice" });
      assert.isFalse(yield* canSubmitWork(store, actorId, projectId));
      yield* call("owner", { ...options, role: "developer", submitWork: true }, 400);
    }).pipe(Effect.provide(OrgRolePolicyEngine.layer.pipe(Layer.provideMerge(services)))),
);

it.effect(
  "rejects revoked, expired and replaced links and rechecks issuer authority at acceptance",
  () =>
    Effect.gen(function* () {
      const store = yield* setup();
      const first = yield* issue();
      const second = yield* issue();
      const accept = (token: string) =>
        call("alice", { action: "accept", token, displayName: "Alice" }, 410);
      yield* accept(first.token);
      yield* call(
        "bob",
        { action: "revoke", projectId, inviteId: second.invitation.inviteId },
        403,
      );
      yield* call("owner", { action: "revoke", projectId, inviteId: second.invitation.inviteId });
      yield* accept(second.token);
      const third = yield* issue();
      yield* TestClock.adjust(Duration.days(1));
      yield* accept(third.token);
      const fourth = yield* issue();
      yield* store.setRole({
        projectId,
        actorId: SteeringAuthorId.make("other-owner"),
        role: "owner",
      });
      yield* store.revokeRole({ projectId, actorId: SteeringAuthorId.make("owner") });
      yield* accept(fourth.token);
      assert.isTrue(Option.isNone(yield* store.resolveActor(session("alice"))));
    }).pipe(Effect.provide(services)),
);

it.effect("closes a removed member's pending invitations to the project", () =>
  Effect.gen(function* () {
    const store = yield* setup();
    const owner = Store.MembershipSession;
    const first = yield* issue();
    yield* call("alice", { action: "accept", token: first.token, displayName: "Alice" });
    const { actorId } = Option.getOrThrow(yield* store.resolveActor(session("alice")));
    const { recipient } = yield* readIdentity(yield* call("alice", { action: "identity" }));
    const create = { action: "create", projectId, recipient, duration: "permanent" };
    const developer = yield* readIssue(yield* call("owner", { ...create, role: "developer" }));
    yield* store
      .revokeRole({ projectId, actorId })
      .pipe(Effect.provideService(owner, session("owner")));
    yield* call("alice", { action: "accept", token: developer.token, displayName: "Alice" }, 410);
    assert.isUndefined(store.resolvePrincipalSync(session("alice"))?.rolesByProject[projectId]);
    const listed = yield* call("owner", { action: "list", projectId });
    assert.deepStrictEqual(listed, { invitations: [] });
  }).pipe(Effect.provide(services)),
);

it.effect("tells only the addressed recipient why their invitation link no longer works", () =>
  Effect.gen(function* () {
    yield* setup();
    const readReason = Schema.decodeUnknownEffect(
      Schema.Struct({
        error: Schema.Literal("invitation_unavailable"),
        reason: Schema.optional(Schema.String),
      }),
    );
    const reason = Effect.fn("inviteTest.reason")(function* (id: string, token: string) {
      return (yield* readReason(yield* call(id, { action: "inspect", token }, 410))).reason;
    });
    assert.strictEqual(yield* reason("alice", "not-a-token"), "invalid");
    const revoked = yield* issue();
    yield* call("owner", { action: "revoke", projectId, inviteId: revoked.invitation.inviteId });
    assert.strictEqual(yield* reason("alice", revoked.token), "revoked");
    const used = yield* issue();
    assert.isUndefined(yield* reason("bob", used.token));
    yield* call("alice", { action: "accept", token: used.token, displayName: "Alice" });
    assert.strictEqual(yield* reason("alice", used.token), "used");
    assert.isUndefined(yield* reason("bob", used.token));
    const expired = yield* issue();
    yield* TestClock.adjust(Duration.days(2));
    assert.strictEqual(yield* reason("alice", expired.token), "expired");
  }).pipe(Effect.provide(services)),
);

it.effect("voids an invitation whose issuer was demoted before it was accepted", () =>
  Effect.gen(function* () {
    const store = yield* setup();
    const issuer = SteeringAuthorId.make("owner");
    const second = SteeringAuthorId.make("second");
    yield* store.registerPrincipal({
      subject: "session:second",
      actorId: second,
      displayName: "Second",
    });
    yield* store.setRole({ projectId, actorId: second, role: "owner" });
    const pending = yield* issue();
    const asSecond = Effect.provideService(Store.MembershipSession, session("second"));
    yield* store.setRole({ projectId, actorId: issuer, role: "developer" }).pipe(asSecond);
    yield* store.revokeRole({ projectId, actorId: issuer, role: "owner" }).pipe(asSecond);
    const refused = yield* call(
      "alice",
      { action: "accept", token: pending.token, displayName: "Alice" },
      410,
    );
    assert.deepStrictEqual(refused, { error: "invitation_unavailable", reason: "revoked" });
    assert.isUndefined(store.resolvePrincipalSync(session("alice"))?.rolesByProject[projectId]);
  }).pipe(Effect.provide(services)),
);

it.effect("lets a removed member join again with a deliberate new invitation", () =>
  Effect.gen(function* () {
    yield* runComplianceMigrations();
    const store = yield* setup();
    const sql = yield* SqlClient.SqlClient;
    const first = yield* issue();
    yield* call("alice", { action: "accept", token: first.token, displayName: "Alice" });
    const { actorId } = Option.getOrThrow(yield* store.resolveActor(session("alice")));
    yield* store
      .revokeRole({ projectId, actorId })
      .pipe(Effect.provideService(Store.MembershipSession, session("owner")));
    assert.isUndefined(store.resolvePrincipalSync(session("alice"))?.rolesByProject[projectId]);
    const again = yield* issue();
    yield* call("alice", { action: "inspect", token: again.token });
    yield* call("alice", { action: "accept", token: again.token, displayName: "Alice" });
    assert.deepStrictEqual(
      store.resolvePrincipalSync(session("alice"))?.rolesByProject[projectId],
      ["pm"],
    );
    const audited = yield* sql<{ actor_id: string; summary: string }>`
      SELECT actor_id, summary FROM factory_audit_log WHERE category='role' AND entity_id=${`${projectId}:${actorId}`} ORDER BY seq`;
    const joined = {
      actor_id: actorId,
      summary: `Project roles for ${actorId} changed from none to pm (invitation from owner).`,
    };
    assert.deepStrictEqual(audited, [
      joined,
      { actor_id: "owner", summary: `Project roles for ${actorId} changed from pm to none.` },
      joined,
    ]);

    yield* store
      .revokeRole({ projectId, actorId })
      .pipe(Effect.provideService(Store.MembershipSession, session("owner")));
    const last = yield* issue();
    yield* sql`DROP TABLE factory_audit_log`;
    yield* call("alice", { action: "accept", token: last.token, displayName: "Alice" }, 503);
    assert.isUndefined(
      (yield* store.listProjectMembers(projectId)).find((m) => m.actorId === actorId),
    );
  }).pipe(Effect.provide(Layer.merge(services, AuditLogStore.layer.pipe(Layer.provide(db))))),
);

it.effect("names the project only for the addressed recipient", () =>
  Effect.gen(function* () {
    yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT)`;
    yield* sql`INSERT INTO projection_projects VALUES (${projectId}, 'Storefront', NULL)`;
    const { token } = yield* issue();
    const preview = yield* call("alice", { action: "inspect", token });
    assert.deepInclude(preview as object, { projectName: "Storefront" });
    assert.notInclude(
      JSON.stringify(yield* call("bob", { action: "inspect", token }, 410)),
      "Storefront",
    );
    yield* sql`UPDATE projection_projects SET deleted_at='2026-12-12' WHERE project_id=${projectId}`;
    assert.notProperty(yield* call("alice", { action: "inspect", token }), "projectName");
  }).pipe(Effect.provide(services)),
);

const connectedServices = Store.layerWith({}).pipe(
  Layer.provideMerge(
    layerEnvironmentAuthTest.pipe(
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "anduril-team-connect-" })),
    ),
  ),
  Layer.provide(NodeServices.layer),
);
const readConnection = Schema.decodeUnknownEffect(
  Schema.Struct({
    token: Schema.String,
    invitation: Schema.Struct({ inviteId: Schema.String, expiresAtMs: Schema.Number }),
    pairing: Schema.Struct({ credential: Schema.String, expiresAt: Schema.String }),
  }),
);
const admin = {
  ...session("owner"),
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthAccessWriteScope],
};
const connect = { action: "connect", projectId, role: "pm", duration: "week", submitWork: true };
const browser = { deviceType: "desktop" as const };
it.effect(
  "pairs one new browser, retaining its session only after accepting the reviewed project invitation",
  () =>
    Effect.gen(function* () {
      const store = yield* setup();
      const auth = yield* EnvironmentAuth;
      const sessions = yield* SessionStore;
      const sql = yield* SqlClient.SqlClient;
      yield* call({ ...admin, sessionId: AuthSessionId.make("stranger") }, connect, 403);
      for (const missing of admin.scopes) {
        yield* call(
          { ...admin, scopes: admin.scopes.filter((scope) => scope !== missing) },
          connect,
          403,
        );
      }
      assert.lengthOf(yield* auth.listPairingLinks(), 0);
      const { token, pairing, invitation } = yield* readConnection(yield* call(admin, connect));
      assert.strictEqual(Date.parse(pairing.expiresAt), invitation.expiresAtMs);
      const rows = yield* sql<{ credential: string }>`SELECT credential FROM auth_pairing_links`;
      assert.notInclude(JSON.stringify(rows), pairing.credential);
      const pending = JSON.stringify(yield* call("owner", { action: "list", projectId }));
      assert.notInclude(pending, pairing.credential);
      assert.notInclude(pending, token);
      const existing = yield* auth.createBrowserSession(
        (yield* auth.issuePairingCredential()).credential,
        browser,
      );
      yield* Effect.flip(
        auth.createBrowserSession(pairing.credential, browser, existing.sessionToken),
      );
      yield* sessions.verify(existing.sessionToken);
      yield* Effect.flip(
        auth.exchangeBootstrapCredentialForAccessToken(pairing.credential, undefined, browser),
      );
      yield* Effect.flip(auth.createBrowserSession(rows[0]!.credential, browser));
      const joined = yield* auth.createBrowserSession(pairing.credential, browser);
      yield* Effect.flip(auth.createBrowserSession(pairing.credential, browser));
      const socketRequest = HttpServerRequest.fromWeb(
        new Request("http://localhost/ws", {
          headers: { cookie: sessions.cookieName + "=" + joined.sessionToken },
        }),
      );
      const guest = yield* auth.authenticateHttpRequest(socketRequest);
      assert.strictEqual(
        (yield* auth.authenticateWebSocketUpgrade(socketRequest, "rpc")).sessionId,
        guest.sessionId,
      );
      assert.deepStrictEqual(guest.scopes, [
        AuthOrchestrationReadScope,
        AuthOrchestrationOperateScope,
      ]);
      const accept = { action: "accept", token, displayName: "Alice" };
      yield* call("bob", accept, 410);
      yield* call(guest, { action: "inspect", token });
      assert.isTrue(Option.isNone(yield* store.resolveActor(guest)));
      const socket = yield* Effect.forkChild(sessions.awaitInvalidation(guest.sessionId), {
        startImmediately: true,
      });
      yield* call(guest, accept);
      yield* call(guest, accept, 410);
      const actor = Option.getOrThrow(yield* store.resolveActor(guest));
      assert.deepStrictEqual(actor.rolesByProject[projectId], ["pm"]);
      assert.isTrue(yield* store.hasSubmissionGrant!(actor.actorId, projectId));
      yield* TestClock.adjust(Duration.minutes(6));
      assert.strictEqual(
        (yield* auth.authenticateWebSocketUpgrade(socketRequest, "rpc")).sessionId,
        guest.sessionId,
      );
      assert.isUndefined(socket.pollUnsafe());
      yield* store
        .revokeRole({ projectId, actorId: actor.actorId })
        .pipe(Effect.provideService(Store.MembershipSession, admin));
      yield* Fiber.join(socket);
      assert.strictEqual(
        (yield* Effect.flip(sessions.verify(joined.sessionToken)))._tag,
        "SessionTokenRevokedError",
      );
    }).pipe(Effect.provide(connectedServices)),
);
it.effect(
  "cancels an unused link or its pending browser session, and never pairs after issuer demotion",
  () =>
    Effect.gen(function* () {
      const store = yield* setup();
      const auth = yield* EnvironmentAuth;
      const sessions = yield* SessionStore;
      const issue = () => call(admin, connect).pipe(Effect.flatMap(readConnection));
      const revoke = (inviteId: string) => call(admin, { action: "revoke", projectId, inviteId });
      const unopened = yield* issue();
      yield* revoke(unopened.invitation.inviteId);
      assert.lengthOf(yield* auth.listPairingLinks(), 0);
      yield* Effect.flip(auth.createBrowserSession(unopened.pairing.credential, browser));
      const opened = yield* issue();
      const pending = yield* auth.createBrowserSession(opened.pairing.credential, browser);
      const pendingSession = yield* sessions.verify(pending.sessionToken);
      const pendingSocket = yield* Effect.forkChild(
        sessions.awaitInvalidation(pendingSession.sessionId),
        { startImmediately: true },
      );
      yield* revoke(opened.invitation.inviteId);
      yield* Fiber.join(pendingSocket);
      assert.strictEqual(
        (yield* Effect.flip(sessions.verify(pending.sessionToken)))._tag,
        "SessionTokenRevokedError",
      );
      const abandoned = yield* issue();
      const waiting = yield* auth.createBrowserSession(abandoned.pairing.credential, browser);
      const waitingSession = yield* sessions.verify(waiting.sessionToken);
      const waitingSocket = yield* Effect.forkChild(
        sessions.awaitInvalidation(waitingSession.sessionId),
        { startImmediately: true },
      );
      yield* TestClock.adjust(Duration.minutes(5));
      yield* Fiber.join(waitingSocket);
      assert.strictEqual(
        (yield* Effect.flip(sessions.verify(waiting.sessionToken)))._tag,
        "SessionTokenExpiredError",
      );
      const stale = yield* issue();
      yield* store.setRole({ projectId, actorId: SteeringAuthorId.make("second"), role: "owner" });
      yield* store.revokeRole({ projectId, actorId: SteeringAuthorId.make("owner") });
      yield* Effect.flip(auth.createBrowserSession(stale.pairing.credential, browser));
    }).pipe(Effect.provide(connectedServices)),
);
it.effect("connects and cancels while another sign-in change waits for the database", () =>
  Effect.gen(function* () {
    yield* setup();
    const auth = yield* EnvironmentAuth;
    const sql = yield* SqlClient.SqlClient;
    // The other change holds the sign-in lock and waits for the transaction's connection.
    const duringSignInChange = <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const opened = yield* Deferred.make<void>();
        const other = yield* Deferred.await(opened).pipe(
          Effect.andThen(auth.revokePairingLink("missing")),
          Effect.forkChild({ startImmediately: true }),
        );
        const result = yield* sql.withTransaction(
          Deferred.succeed(opened, undefined).pipe(
            Effect.andThen(Effect.yieldNow.pipe(Effect.repeat({ times: 20 }))),
            Effect.andThen(work),
          ),
        );
        yield* Fiber.join(other);
        return result;
      });
    const issue = () =>
      duringSignInChange(call(admin, connect)).pipe(Effect.flatMap(readConnection));
    const revoke = (inviteId: string) =>
      duringSignInChange(call(admin, { action: "revoke", projectId, inviteId }));
    const unopened = yield* issue();
    yield* revoke(unopened.invitation.inviteId);
    assert.lengthOf(yield* auth.listPairingLinks(), 0);
    const opened = yield* issue();
    const pending = yield* auth.createBrowserSession(opened.pairing.credential, browser);
    yield* revoke(opened.invitation.inviteId);
    yield* Effect.flip((yield* SessionStore).verify(pending.sessionToken));
  }).pipe(Effect.provide(connectedServices)),
);
