// oxlint-disable-next-line effecttsgo/node-builtin-import -- Independently verify the PKCE challenge sent to the disposable identity provider.
import * as NodeCrypto from "node:crypto";
import { it, assert } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import * as Auth from "../../auth/EnvironmentAuth.ts";
import { layerFactoryMemberRoutes } from "../../http.ts";
import * as Guard from "../roles/ProjectAccessGuard.ts";
import * as Store from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import { handleProjectInvitations } from "../roles/ProjectInvitations.ts";
import { handleMemberIdentity } from "./IdentityHttp.ts";
import { makeMemberIdentity } from "./MemberIdentity.ts";
const oidc = {
  issuer: "https://example.invalid",
  authorizationEndpoint: "https://example.invalid/authorize",
  tokenEndpoint: "https://example.invalid/token",
  clientId: "factory",
  redirectUri: "https://factory.invalid/factory-oidc-callback.html",
  requiredAmr: ["hwk"],
  requiredAcr: "verified",
  members: [
    { subject: "person", actorId: "alice" },
    { subject: "other", actorId: "bob" },
    { subject: "unregistered", actorId: "missing" },
  ],
};
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const config = (raw?: string) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env: raw === undefined ? {} : { T3CODE_FACTORY_OIDC: raw } }),
  );
const session = (id: string) => ({
  sessionId: AuthSessionId.make(id),
  subject: "one-time-token",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
});
const post = Effect.fn("test.identity.post")(function* (
  id: string,
  body: object,
  status = 200,
  handler: typeof handleMemberIdentity | typeof handleProjectInvitations = handleMemberIdentity,
) {
  const req = HttpServerRequest.fromWeb(
    new Request("https://factory.invalid/api/factory/identity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: encode(body),
    }),
  );
  const response = HttpServerResponse.toWeb(yield* handler(req, session(id)));
  assert.strictEqual(response.status, status);
  assert.strictEqual(response.headers.get("cache-control"), "no-store");
  return yield* Effect.promise(async (): Promise<unknown> => response.json());
});
const decodeStart = Schema.decodeUnknownEffect(
  Schema.Struct({ authorizationUrl: Schema.String, redirectUri: Schema.String }),
);
const start = Effect.fn("test.identity.start")(function* (id: string) {
  const { authorizationUrl, redirectUri } = yield* decodeStart(
    yield* post(id, { action: "start" }),
  );
  const url = new URL(authorizationUrl);
  assert.strictEqual(redirectUri, oidc.redirectUri);
  assert.strictEqual(url.searchParams.get("redirect_uri"), oidc.redirectUri);
  assert.strictEqual(url.searchParams.get("code_challenge_method"), "S256");
  assert.strictEqual(url.searchParams.get("acr_values"), oidc.requiredAcr);
  return {
    params: url.searchParams,
    command: { action: "finish", code: "private-code", state: url.searchParams.get("state") },
  };
});
const fixture = Effect.promise(async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: "issuer-key", alg: "ES256" }] };
  const raw = encode({ ...oidc, jwks });
  const db = NodeSqliteClient.layer({ filename: ":memory:" });
  let now = 1_900_000_000_000;
  const layer = Store.layerWith({ now: () => now }).pipe(Layer.provideMerge(db));
  const setup = Effect.gen(function* () {
    yield* runRolesMigrations();
    const store = yield* Store.ProjectRoleStore;
    for (const id of ["alice", "bob", "unmapped"])
      yield* store.registerPrincipal({
        subject: "session:" + id,
        actorId: SteeringAuthorId.make(id),
        displayName: id,
      });
    yield* store.setRole({
      actorId: SteeringAuthorId.make("alice"),
      projectId: ProjectId.make("alpha"),
      role: "developer",
    });
    return store;
  });
  const token = (params: URLSearchParams, claims: object = {}, signer = privateKey) =>
    Effect.provideService(FetchHttpClient.Fetch, async (url, init) => {
      const req = new Request(url, init);
      const fields = new URLSearchParams(await req.text());
      if (
        req.url !== oidc.tokenEndpoint ||
        req.redirect !== "error" ||
        req.credentials !== "omit" ||
        fields.get("redirect_uri") !== oidc.redirectUri ||
        fields.get("code") !== "private-code" ||
        NodeCrypto.createHash("sha256")
          .update(fields.get("code_verifier") ?? "")
          .digest("base64url") !== params.get("code_challenge")
      )
        return Response.json({}, { status: 400 });
      const seconds = now / 1000;
      const id_token = await new SignJWT({
        iss: oidc.issuer,
        sub: "person",
        aud: oidc.clientId,
        nonce: params.get("nonce"),
        iat: seconds,
        exp: seconds + 120,
        amr: ["hwk"],
        acr: "verified",
        ...claims,
      })
        .setProtectedHeader({ alg: "ES256", kid: "issuer-key" })
        .sign(signer);
      return Response.json({ id_token, access_token: "private-access-token" });
    });
  return {
    raw,
    layer,
    setup,
    token,
    advance: (ms: number) => {
      now += ms;
    },
    jwks,
  };
});

it.live(
  "retains paired-only deployments and fails closed for malformed provider configuration",
  () =>
    Effect.gen(function* () {
      const { jwks } = yield* fixture;
      const actor = SteeringAuthorId.make("alice");
      const regular = yield* makeMemberIdentity(() => 0).pipe(config());
      assert.strictEqual(regular.select("alice", actor), actor);
      for (const raw of [
        "",
        "bad",
        encode({ ...oidc, jwks, tokenEndpoint: "http://untrusted.invalid" }),
        encode({ ...oidc, jwks, members: [...oidc.members, oidc.members[0]] }),
        encode({ ...oidc, jwks, clientSecret: "secret" }),
      ]) {
        const service = yield* makeMemberIdentity(() => 0).pipe(config(raw));
        assert.isTrue(service.invalid);
        assert.isNull(service.select("alice", actor));
      }
    }),
);

it.live(
  "binds only the exchanging paired session and enforces expiry, logout and project roles",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* Effect.gen(function* () {
        const store = yield* f.setup;
        yield* Effect.flip(store.resolveActor(session("alice")));
        assert.isNull(store.resolvePrincipalSync(session("alice")));
        assert.isTrue(Option.isSome(yield* store.resolveActor(session("unmapped"))));
        yield* Effect.flip(
          store.resolveActor({ subject: "alice", scopes: session("alice").scopes }),
        );
        yield* post("alice", { action: "identity" }, 403, handleProjectInvitations);
        const { params, command } = yield* start("second-device");
        yield* post("other-device", command, 403).pipe(f.token(params));
        const proof = yield* post("second-device", command).pipe(f.token(params));
        assert.deepStrictEqual(proof, {
          enabled: true,
          authenticated: true,
          actorId: "alice",
          expiresAtMs: 1_900_000_120_000,
          required: true,
        });
        yield* post("second-device", command, 403).pipe(f.token(params));
        const s = session("second-device");
        const actor = Option.getOrThrow(yield* store.resolveActor(s));
        assert.strictEqual(actor.actorId, "alice");
        assert.deepStrictEqual(actor.rolesByProject[ProjectId.make("alpha")], ["developer"]);
        assert.strictEqual(store.resolvePrincipalSync(s)?.actorId, "alice");
        assert.isTrue(store.memberIdentity.matchesSubject("second-device", "person"));
        assert.isFalse(store.memberIdentity.matchesSubject("second-device", "alice"));
        assert.isFalse(store.memberIdentity.matchesSubject("other-device", "person"));
        const identity = yield* post(
          "second-device",
          { action: "identity" },
          200,
          handleProjectInvitations,
        );
        assert.deepInclude(identity as object, { actorId: "alice" });
        f.advance(120_000);
        assert.isFalse(store.memberIdentity.matchesSubject("second-device", "person"));
        assert.isTrue(Option.isNone(yield* store.resolveActor(s)));
        assert.isNull(store.resolvePrincipalSync(s));
        const next = yield* start("alice");
        yield* post("alice", next.command).pipe(f.token(next.params));
        yield* post("alice", { action: "logout" });
        yield* Effect.flip(store.resolveActor(session("alice")));
        assert.isNull(store.resolvePrincipalSync(session("alice")));
      }).pipe(Effect.provide(f.layer), config(f.raw));
    }),
);

it.live(
  "rejects wrong issuer, signer, audience, assurance, nonce, expired proof, unmapped identity and actor switches",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const wrong = yield* Effect.promise(() => generateKeyPair("ES256"));
      yield* Effect.gen(function* () {
        const store = yield* f.setup;
        for (const claims of [
          { iss: "https://other.invalid" },
          { aud: "other" },
          { aud: ["factory", "other"] },
          { azp: "wrong" },
          { nonce: "other" },
          { exp: 1 },
          { iat: 1 },
          { sub: "unregistered" },
          { sub: "other" },
          { sub: "unknown" },
          { acr: "weak" },
          { amr: ["pwd"] },
          {},
        ]) {
          const { params, command } = yield* start("alice");
          const failure = yield* post("alice", command, 403).pipe(
            f.token(params, claims, Object.keys(claims).length ? undefined : wrong.privateKey),
          );
          assert.deepStrictEqual(failure, { error: "identity_unverified" });
          yield* post("alice", command, 403).pipe(f.token(params));
          assert.isNull(store.resolvePrincipalSync(session("alice")));
        }
        const race = yield* start("alice");
        const late = yield* store.memberIdentity
          .exchange("alice", race.command.code, race.command.state!)
          .pipe(f.token(race.params));
        assert.isNotNull(late);
        yield* post("alice", { action: "logout" });
        assert.isFalse(late.commit(SteeringAuthorId.make("alice")));
        const stale = yield* start("alice");
        f.advance(300_001);
        yield* post("alice", stale.command, 403).pipe(f.token(stale.params));
      }).pipe(Effect.provide(f.layer), config(f.raw));
    }),
);

it("requires an authenticated interactive environment session before reaching the provider", async () => {
  const db = NodeSqliteClient.layer({ filename: ":memory:" });
  const roles = Store.layer.pipe(
    Layer.provide(db),
    Layer.provide(Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({}))),
  );
  const auth = Layer.mock(Auth.EnvironmentAuth, {
    authenticateHttpRequest: (request) => {
      const id = request.headers.authorization;
      if (!id) return Effect.fail(new Auth.ServerAuthMissingCredentialError({}));
      return Effect.succeed({
        ...session(id),
        method: "bearer-access-token" as const,
        subject: id === "mcp" ? Auth.MCP_CLIENT_SUBJECT : "one-time-token",
        scopes: id === "read" ? [AuthOrchestrationReadScope] : session(id).scopes,
      });
    },
  });
  const { handler, dispose } = HttpRouter.toWebHandler(
    layerFactoryMemberRoutes.pipe(
      Layer.provideMerge(Layer.mergeAll(db, roles, Guard.layer.pipe(Layer.provide(roles)), auth)),
    ),
    { disableLogger: true },
  );
  const send = (id: string, action: string) =>
    handler(
      new Request("http://localhost/api/factory/identity", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: id },
        body: encode({ action }),
      }),
    );
  try {
    assert.strictEqual((await send("", "start")).status, 401);
    assert.strictEqual((await send("read", "start")).status, 403);
    assert.strictEqual((await send("mcp", "start")).status, 403);
    assert.strictEqual((await send("paired", "start")).status, 409);
    const response = await send("paired", "status");
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers.get("cache-control"), "no-store");
    assert.deepStrictEqual(await response.json(), {
      enabled: false,
      authenticated: false,
      required: false,
      actorId: null,
      expiresAtMs: null,
    });
  } finally {
    await dispose();
  }
});
