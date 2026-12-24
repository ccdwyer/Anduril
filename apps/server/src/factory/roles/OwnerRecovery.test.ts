import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpRouter from "effect/http/HttpRouter";
import { layerOwnerRecovery } from "../../http.ts";
import type { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import * as ServerConfig from "../../config.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as AuditLogStore from "../ops/audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../ops/audit/ComplianceMigrations.ts";
import * as Store from "./ProjectRoleStore.ts";
import { runRolesMigrations } from "./RolesMigrations.ts";
import * as Recovery from "./OwnerRecovery.ts";

const auth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "owner-recovery-test-" })),
);
const services = Store.layerWith({}).pipe(
  Layer.provideMerge(AuditLogStore.layer),
  Layer.provideMerge(auth),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  Layer.provideMerge(
    Layer.succeed(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ T3CODE_FACTORY: true }),
    ),
  ),
);
const client = { deviceType: "desktop" as const };
const actorId = SteeringAuthorId.make("owner");
const projectId = ProjectId.make("alpha");
const setup = Effect.gen(function* () {
  yield* runRolesMigrations();
  yield* runComplianceMigrations();
  const store = yield* Store.ProjectRoleStore;
  const sessions = yield* SessionStore.SessionStore;
  const sql = yield* SqlClient.SqlClient;
  const old = yield* sessions.issue({
    subject: "one-time-token",
    scopes: [AuthOrchestrationOperateScope],
  });
  yield* store.registerPrincipal({
    actorId,
    subject: Store.sessionPrincipalSubject(old.sessionId),
    displayName: "Owner",
  });
  yield* store.setRole({ actorId, projectId, role: "owner" });
  const [owner] = yield* Recovery.listOwners();
  assert.isDefined(owner);
  const credential = yield* Recovery.mintRecovery(owner.snapshot);
  return { old, sessions, store, sql, credential, owner };
});

it.effect("recovers a sole owner after cookie loss exactly once without widening access", () =>
  Effect.gen(function* () {
    const { old, sessions, store, sql, credential } = yield* setup;
    const before = yield* sessions.verify(old.token);
    const principal = Option.getOrThrow(yield* store.resolveActor(before));
    const permissions = Effect.gen(function* () {
      return {
        memberships:
          yield* sql`SELECT * FROM factory_project_memberships ORDER BY project_id,actor_id,role`,
        operators:
          yield* sql`SELECT actor_id,global_operator FROM factory_project_principals ORDER BY actor_id`,
      };
    });
    const original = yield* permissions;
    assert.equal(yield* Recovery.previewRecovery(credential), "Owner");
    assert.equal(yield* Recovery.previewRecovery(credential), "Owner");
    yield* sessions.verify(old.token);
    const attempts = yield* Effect.forEach(
      [1, 2],
      () => Recovery.recoverOwner(credential, client).pipe(Effect.option),
      { concurrency: "unbounded" },
    );
    const successes = attempts.flatMap(Option.toArray);
    assert.lengthOf(successes, 1);
    const after = yield* sessions.verify(successes[0]!.token);
    assert.deepEqual(after.scopes, before.scopes);
    assert.deepEqual(yield* permissions, original);
    assert.deepEqual(Option.getOrThrow(yield* store.resolveActor(after)), principal);
    assert.isNull(store.resolvePrincipalSync(before));
    assert.equal(
      (yield* sessions.verify(old.token).pipe(Effect.flip))._tag,
      "SessionTokenRevokedError",
    );
    assert.lengthOf(
      yield* sql`SELECT 1 FROM factory_audit_log WHERE category='role' AND summary LIKE '%with a recovery link created on the server''s computer%'`,
      1,
    );
    yield* Recovery.previewRecovery(credential).pipe(Effect.flip);
  }).pipe(Effect.provide(services)),
);

it.effect("rolls back the entire exchange on failure at every write", () =>
  Effect.gen(function* () {
    const { old, sessions, store, sql, credential } = yield* setup;
    const before = yield* sessions.verify(old.token);
    const watcher = yield* Effect.forkChild(sessions.awaitInvalidation(old.sessionId), {
      startImmediately: true,
    });
    for (const target of [
      "UPDATE OF consumed_at ON auth_pairing_links",
      "INSERT ON auth_sessions",
      "UPDATE OF subject ON factory_project_principals",
      "UPDATE OF revoked_at ON auth_sessions",
      "INSERT ON factory_audit_log",
    ]) {
      yield* sql.unsafe(
        `CREATE TRIGGER fail_recovery BEFORE ${target} BEGIN SELECT RAISE(ABORT, 'test failure'); END`,
      );
      yield* Recovery.recoverOwner(credential, client).pipe(Effect.flip);
      yield* sql`DROP TRIGGER fail_recovery`;
      assert.equal(yield* Recovery.previewRecovery(credential), "Owner");
      assert.equal(yield* store.pairedActorId(before), actorId);
      assert.equal(store.resolvePrincipalSync(before)?.actorId, actorId);
      yield* sessions.verify(old.token);
      assert.lengthOf(yield* sql`SELECT 1 FROM auth_sessions`, 1);
      yield* Effect.yieldNow;
      assert.isUndefined(watcher.pollUnsafe());
      assert.lengthOf(
        yield* sql`SELECT 1 FROM factory_audit_log WHERE summary LIKE '%recovered%'`,
        0,
      );
    }
    yield* Recovery.recoverOwner(credential, client);
    yield* Fiber.join(watcher);
  }).pipe(Effect.provide(services)),
);

it.effect("refuses stale, withdrawn, expired, wrong-purpose and provider-managed recovery", () =>
  Effect.gen(function* () {
    const { old, sessions, sql, credential, owner } = yield* setup;
    const authService = yield* EnvironmentAuth.EnvironmentAuth;
    const replacement = yield* Recovery.mintRecovery(owner.snapshot);
    const deny = (secret: string) =>
      Effect.gen(function* () {
        yield* Recovery.previewRecovery(secret).pipe(Effect.flip);
        yield* Recovery.recoverOwner(secret, client).pipe(Effect.flip);
        yield* sessions.verify(old.token);
      });
    yield* deny(credential);
    yield* deny("invalid");
    yield* authService.createBrowserSession(replacement, client).pipe(Effect.flip);
    yield* authService
      .exchangeBootstrapCredentialForAccessToken(replacement, undefined, client)
      .pipe(Effect.flip);
    for (const config of [
      { T3CODE_FACTORY_OIDC: "invalid" },
      { T3CODE_FACTORY_INITIAL_OWNER_SUBJECT: "configured" },
    ]) {
      yield* deny(replacement).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ T3CODE_FACTORY: true, ...config }),
        ),
      );
    }
    for (const change of [
      sql`UPDATE auth_pairing_links SET label='first owner'`,
      sql`UPDATE auth_pairing_links SET subject='administrative-bootstrap'`,
      sql`UPDATE auth_pairing_links SET revoked_at=created_at`,
      sql`UPDATE auth_pairing_links SET expires_at=created_at`,
      sql`UPDATE auth_sessions SET scopes='[]'`,
      sql`DELETE FROM factory_project_memberships`,
      sql`UPDATE factory_project_principals SET display_name='Changed'`,
      sql`DELETE FROM factory_project_principals`,
    ]) {
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* change;
            yield* deny(replacement);
            return yield* Effect.fail("rollback" as const);
          }),
        )
        .pipe(
          Effect.catchIf(
            (error) => error === "rollback",
            () => Effect.void,
          ),
        );
    }
    assert.equal(yield* Recovery.previewRecovery(replacement), "Owner");
  }).pipe(Effect.provide(services)),
);

it.effect(
  "only a confirmed POST replaces the current browser and never discloses a list of owners",
  () =>
    Effect.gen(function* () {
      const { sessions, credential, old, store } = yield* setup;
      const current = yield* sessions.issue({ subject: "one-time-token" });
      const unrelated = yield* sessions.issue({ subject: "one-time-token" });
      yield* store.registerPrincipal({
        actorId: SteeringAuthorId.make("member"),
        subject: Store.sessionPrincipalSubject(unrelated.sessionId),
        displayName: "Member",
      });
      const context = yield* Effect.context<
        | Store.ProjectRoleStore
        | SessionStore.SessionStore
        | SqlClient.SqlClient
        | AuditLogPort
        | ServerConfig.ServerConfig
      >();
      const web = HttpRouter.toWebHandler(
        layerOwnerRecovery.pipe(
          Layer.provideMerge(
            Layer.mergeAll(Layer.succeedContext(context), ManagedPolicy.layerTest()),
          ),
        ),
        { disableLogger: true },
      );
      const post = (
        action: string,
        secret = credential,
        headers: Record<string, string> = { origin: "http://localhost" },
        browser = current,
      ) =>
        Effect.promise(() =>
          web.handler(
            new Request("http://localhost/api/factory/owner-recovery", {
              method: "POST",
              headers: {
                ...headers,
                host: "localhost",
                "content-type": "application/json",
                cookie: `${sessions.cookieName}=${browser.token}`,
              },
              body: JSON.stringify({ action, credential: secret }),
            }),
          ),
        );
      yield* Effect.gen(function* () {
        for (const response of [
          yield* post("confirm", credential, { origin: "https://other.invalid" }),
          yield* post("list"),
          yield* post("mint"),
          yield* post("preview", "invalid"),
        ]) {
          assert.equal(response.status, 403);
          assert.equal(yield* Effect.promise(() => response.text()), "");
        }
        assert.equal((yield* post("preview", credential, {})).status, 200);
        const proxy = {
          origin: "https://example.invalid:9443",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "example.invalid:9443",
        };
        assert.equal((yield* post("preview", credential, proxy)).status, 200);
        const preview = yield* post("preview");
        assert.equal(preview.status, 200);
        assert.equal(preview.headers.get("cache-control"), "no-store");
        assert.isFalse(preview.headers.has("set-cookie"));
        assert.deepEqual(yield* Effect.promise(() => preview.json()), { displayName: "Owner" });
        yield* sessions.verify(current.token);
        yield* sessions.verify(old.token);
        const conflict = yield* post("confirm", credential, proxy, unrelated);
        assert.equal(conflict.status, 409);
        assert.isFalse(conflict.headers.has("set-cookie"));
        assert.equal(yield* Recovery.previewRecovery(credential), "Owner");
        const confirmed = yield* post("confirm", credential, proxy);
        assert.isTrue(confirmed.headers.get("set-cookie")?.toLowerCase().includes("secure"));
        assert.equal(confirmed.status, 200);
        const cookie = confirmed.headers.get("set-cookie")?.split(";")[0]?.split("=")[1];
        assert.isTrue(Boolean(cookie));
        const recovered = yield* sessions.verify(cookie ?? "");
        assert.equal(yield* store.pairedActorId(recovered), actorId);
        yield* sessions.verify(current.token).pipe(Effect.flip);
        yield* sessions.verify(old.token).pipe(Effect.flip);
        yield* sessions.verify(unrelated.token);
        assert.equal((yield* post("confirm")).status, 403);
      }).pipe(Effect.ensuring(Effect.promise(() => web.dispose())));
    }).pipe(Effect.provide(services)),
);

it.effect("protects a different signed-in owner without spending the recovery link", () =>
  Effect.gen(function* () {
    const { sessions, credential, old, store, sql } = yield* setup;
    const helper = yield* sessions.issue({ subject: "one-time-token" });
    const other = SteeringAuthorId.make("other");
    yield* store.registerPrincipal({
      actorId: other,
      displayName: "ＯＷＮＥＲ",
      subject: Store.sessionPrincipalSubject(helper.sessionId),
      globalOperator: true,
    });
    const owners = yield* Recovery.listOwners();
    assert.lengthOf(owners, 2);
    assert.isTrue(owners.every((owner) => owner.shortId?.length === 8));
    assert.notEqual(owners[0]?.shortId, owners[1]?.shortId);
    const previous = yield* sessions.verify(helper.token);
    const result = yield* Recovery.recoverOwner(credential, client, previous).pipe(Effect.flip);
    assert.equal(result, "different-principal");
    assert.equal(yield* store.pairedActorId(previous), other);
    yield* sessions.verify(helper.token);
    yield* sessions.verify(old.token);
    assert.equal(yield* Recovery.previewRecovery(credential), "Owner");
    assert.lengthOf(yield* sql`SELECT 1 FROM auth_sessions`, 2);
    yield* Recovery.recoverOwner(credential, client);
    assert.deepEqual(
      (yield* Recovery.listOwners()).map((o) => o.shortId),
      owners.map((o) => o.shortId),
    );
    yield* sessions.verify(helper.token);
  }).pipe(Effect.provide(services)),
);

it.effect(
  "shows project names, sign-out time and a safe fallback for indistinguishable owners",
  () =>
    Effect.gen(function* () {
      const { old, sql, sessions, credential } = yield* setup;
      yield* sql`INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES ('alpha','Garden','garden','[]','2026-01-01','2026-01-01')`;
      yield* sql`UPDATE factory_project_principals SET display_name=${"\u200b"}`;
      yield* sessions.revoke(old.sessionId);
      const [owner] = yield* Recovery.listOwners();
      assert.isDefined(owner);
      assert.equal(owner.displayName, "Project owner");
      assert.deepEqual(owner.titles, ["Garden"]);
      assert.isNotNull(owner.revoked);
      yield* Recovery.previewRecovery(credential).pipe(Effect.flip);
      const replacement = yield* Recovery.mintRecovery(owner.snapshot);
      yield* Recovery.recoverOwner(replacement, client);
    }).pipe(Effect.provide(services)),
);

it.effect("can recover again when the first confirmation response never arrived", () =>
  Effect.gen(function* () {
    const { credential, sessions, store, sql } = yield* setup;
    const lost = yield* Recovery.recoverOwner(credential, {
      ...client,
      browser: "Firefox",
      os: "Linux",
    });
    const [entry] = yield* sql<{
      summary: string;
    }>`SELECT summary FROM factory_audit_log ORDER BY seq DESC LIMIT 1`;
    assert.include(entry?.summary ?? "", "Firefox on Linux");
    yield* Recovery.previewRecovery(credential).pipe(Effect.flip);
    const [owner] = yield* Recovery.listOwners();
    assert.isDefined(owner);
    const next = yield* Recovery.mintRecovery(owner.snapshot);
    const session = yield* Recovery.recoverOwner(next, client);
    assert.equal(yield* store.pairedActorId(yield* sessions.verify(session.token)), actorId);
    yield* sessions.verify(lost.token).pipe(Effect.flip);
  }).pipe(Effect.provide(services)),
);
