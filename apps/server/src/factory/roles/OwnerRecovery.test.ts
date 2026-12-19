import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, ProjectId, SteeringAuthorId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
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
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "owner-recovery-test-" })),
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
    assert.deepEqual(Option.getOrThrow(yield* store.resolveActor(after)), principal);
    assert.isNull(store.resolvePrincipalSync(before));
    assert.equal(
      (yield* sessions.verify(old.token).pipe(Effect.flip))._tag,
      "SessionTokenRevokedError",
    );
    assert.lengthOf(
      yield* sql`SELECT 1 FROM factory_audit_log WHERE category='role' AND summary LIKE '%recovered%'`,
      1,
    );
    yield* Recovery.previewRecovery(credential).pipe(Effect.flip);
  }).pipe(Effect.provide(services)),
);

it.effect("rolls back the entire exchange on failure at every write", () =>
  Effect.gen(function* () {
    const { old, sessions, store, sql, credential } = yield* setup;
    const before = yield* sessions.verify(old.token);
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
      assert.lengthOf(
        yield* sql`SELECT 1 FROM factory_audit_log WHERE summary LIKE '%recovered%'`,
        0,
      );
    }
    yield* Recovery.recoverOwner(credential, client);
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
