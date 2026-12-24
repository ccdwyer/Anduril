import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as AuditLogStore from "../ops/audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../ops/audit/ComplianceMigrations.ts";
import { fromEnvironmentAuth } from "./MemberSessionRevoker.ts";
import { handleProjectInvitations } from "./ProjectInvitations.ts";
import * as Store from "./ProjectRoleStore.ts";
import { runRolesMigrations } from "./RolesMigrations.ts";

const auth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-member-revoke-test-" })),
);
// No MemberSessionRevoker is provided: the store must fall back to EnvironmentAuth, as in production.
const services = Layer.provideMerge(
  Store.layerWith({}).pipe(Layer.provideMerge(AuditLogStore.layer)),
  auth,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)));

const alpha = ProjectId.make("alpha");
const desktop = {
  deviceType: "desktop" as const,
  os: "macOS",
  browser: "Chrome",
  ipAddress: "10.0.0.2",
};
const asSession = (sessionId: AuthSessionId) => ({
  subject: "one-time-token",
  sessionId,
  scopes: [AuthOrchestrationOperateScope],
});
const invitations = Effect.fn("revokeTest.invitations")(function* (
  sessionId: AuthSessionId,
  body: unknown,
) {
  const req = HttpServerRequest.fromWeb(
    new Request("http://localhost/api/factory/invitations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const response = HttpServerResponse.toWeb(
    yield* handleProjectInvitations(req, asSession(sessionId)),
  );
  assert.strictEqual(response.status, 200);
  return yield* Effect.promise(async (): Promise<unknown> => response.json());
});
const readRecipient = Schema.decodeUnknownEffect(Schema.Struct({ recipient: Schema.String }));
const readToken = Schema.decodeUnknownEffect(Schema.Struct({ token: Schema.String }));

const pair = Effect.fn("revokeTest.pair")(function* (startup = false) {
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;
  const pairing = startup
    ? yield* serverAuth.issueStartupPairingCredential()
    : yield* serverAuth.issuePairingCredential();
  const { access_token } = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
    pairing.credential,
    undefined,
    desktop,
  );
  const { sessionId } = yield* sessions.verify(access_token);
  return { token: access_token, sessionId };
});

const invite = Effect.fn("revokeTest.invite")(function* (
  owner: AuthSessionId,
  guest: AuthSessionId,
  displayName: string,
) {
  const { recipient } = yield* readRecipient(yield* invitations(guest, { action: "identity" }));
  const { token } = yield* readToken(
    yield* invitations(owner, {
      action: "create",
      role: "developer",
      projectId: alpha,
      recipient,
      duration: "day",
    }),
  );
  yield* invitations(guest, { action: "accept", token, displayName });
  const store = yield* Store.ProjectRoleStore;
  return Option.getOrThrow(yield* store.resolveActor(asSession(guest))).actorId;
});

it.effect(
  "signs a removed member out of every socket, keeps the environment owner, and re-invites with a new session",
  () =>
    Effect.gen(function* () {
      yield* runRolesMigrations();
      yield* runComplianceMigrations();
      const store = yield* Store.ProjectRoleStore;
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;

      // The environment owner's startup session, bound to an ordinary (non-operator) principal.
      const owner = yield* pair(true);
      const ownerActor = SteeringAuthorId.make("owner");
      yield* store.registerPrincipal({
        subject: Store.sessionPrincipalSubject(owner.sessionId),
        actorId: ownerActor,
        displayName: "Owner",
      });
      yield* store.setRole({ projectId: alpha, actorId: ownerActor, role: "owner" });

      const alice = yield* pair();
      const aliceActor = yield* invite(owner.sessionId, alice.sessionId, "Alice");
      const socket = yield* Effect.forkChild(sessions.awaitInvalidation(alice.sessionId), {
        startImmediately: true,
      });
      yield* Effect.yieldNow;
      assert.isUndefined(socket.pollUnsafe());

      yield* store
        .revokeRole({ projectId: alpha, actorId: aliceActor })
        .pipe(Effect.provideService(Store.MembershipSession, asSession(owner.sessionId)));
      assert.strictEqual(
        (yield* Effect.flip(sessions.verify(alice.token)))._tag,
        "SessionTokenRevokedError",
      );
      yield* Fiber.join(socket);
      assert.lengthOf(
        yield* sql`SELECT 1 FROM factory_audit_log WHERE summary LIKE 'Signed out %'`,
        1,
      );

      // Re-inviting needs a fresh pairing; the revoked session stays revoked.
      const again = yield* pair();
      const returning = yield* invite(owner.sessionId, again.sessionId, "Alice");
      assert.strictEqual((yield* sessions.verify(again.token)).sessionId, again.sessionId);
      assert.deepStrictEqual(
        Option.getOrThrow(yield* store.resolveActor(asSession(alice.sessionId))).rolesByProject,
        {},
      );
      assert.strictEqual(
        (yield* Effect.flip(sessions.verify(alice.token)))._tag,
        "SessionTokenRevokedError",
      );

      // Losing their last project never signs the environment owner out.
      yield* store.setRole({ projectId: alpha, actorId: returning, role: "owner" });
      yield* store
        .revokeRole({ projectId: alpha, actorId: ownerActor })
        .pipe(Effect.provideService(Store.MembershipSession, asSession(again.sessionId)));
      assert.strictEqual((yield* sessions.verify(owner.token)).sessionId, owner.sessionId);
      assert.lengthOf(
        yield* sql`SELECT 1 FROM factory_audit_log WHERE summary LIKE 'Signed out %'`,
        1,
      );
    }).pipe(Effect.provide(services)),
);

it.effect("keeps owner and MCP sessions whatever device type the client claims", () =>
  Effect.gen(function* () {
    const subjects = [
      "administrative-bootstrap",
      "desktop-bootstrap",
      "reusable-dev-token",
      "reusable-dev-token-child",
      "cli",
      "mcp-client",
    ];
    const sessions = [
      ...subjects.map((subject) => ({
        sessionId: subject,
        subject,
        client: { deviceType: "desktop" },
      })),
      { sessionId: "member-bot", subject: "one-time-token", client: { deviceType: "bot" } },
      { sessionId: "member", subject: "one-time-token", client: { deviceType: "mobile" } },
    ];
    const revoked: Array<string> = [];
    const revoker = fromEnvironmentAuth({
      listSessions: () => Effect.succeed(sessions),
      revokeClient: (sessionId: string) =>
        Effect.sync(() => {
          revoked.push(sessionId);
          return true;
        }),
    } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);
    const ids = [
      ...sessions.map((s) => AuthSessionId.make(s.sessionId)),
      AuthSessionId.make("gone"),
    ];
    assert.deepStrictEqual<ReadonlyArray<string>>(yield* revoker.revoke(ids), [
      "member-bot",
      "member",
    ]);
    assert.deepStrictEqual(revoked, ["member-bot", "member"]);
  }),
);
