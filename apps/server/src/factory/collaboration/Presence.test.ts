import { assert, it } from "@effect/vitest";
import { AuthOrchestrationReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { CollaborationSnapshot } from "@t3tools/contracts/factoryCollaboration";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as Guard from "../roles/ProjectAccessGuard.ts";
import * as Store from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import { collaboration } from "./Collaboration.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { activePresence, presenceLayer, presenceTtlMs } from "./Presence.ts";
import { handleTeam } from "./Team.ts";

const url = HostProcess.Environment.defaultValue().FACTORY_TEST_REDIS_URL;
const projectId = ProjectId.make("presence-" + SecureRandom.uuidV4Unsafe());
const requestId = FactoryRequestId.make("req");
const alice = SteeringAuthorId.make("alice");
const bob = SteeringAuthorId.make("bob");
const session = (subject: string) => ({
  subject,
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
});
const sync = {
  projectId,
  requestId,
  action: "sync",
  location: "request",
  clientId: SecureRandom.uuidV4Unsafe(),
};
const decode = Schema.decodeUnknownSync(CollaborationSnapshot);

function coordinator(endpoint: string) {
  const db = NodeSqliteClient.layer({ filename: ":memory:" });
  const roles = Store.layerWith({}).pipe(Layer.provide(db));
  const access = Guard.layer.pipe(Layer.provide(roles));
  const remote = presenceLayer.pipe(
    Layer.provide(
      Layer.succeed(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ env: { T3CODE_FACTORY_REDIS_URL: endpoint } }),
      ),
    ),
  );
  return Layer.mergeAll(db, roles, access, remote);
}
const setup = Effect.gen(function* () {
  yield* runRolesMigrations();
  yield* runFactoryMigrations();
  const store = yield* Store.ProjectRoleStore;
  const roles = yield* ProjectRolePort;
  for (const actorId of [alice, bob]) {
    yield* store.registerPrincipal({ actorId, subject: "member-" + actorId, displayName: actorId });
    yield* roles.setRole({ actorId, projectId, role: actorId === bob ? "owner" : "pm" });
  }
  yield* roles.bindRequestProject(requestId, projectId);
});
const who = Effect.fn("Presence.test.who")(function* (actor = alice) {
  const result = yield* collaboration(sync, session("member-" + actor));
  assert.equal(result.status, 200);
  const snapshot = decode(yield* Effect.promise(() => HttpServerResponse.toWeb(result).json()));
  return [...snapshot.present].sort();
});

it.live("uses SQLite when Redis is invalid or unreachable", () =>
  Effect.gen(function* () {
    for (const bad of ["invalid", "redis://user:fake@127.0.0.1:1", "redis://192.0.2.1:6379"]) {
      yield* Effect.gen(function* () {
        yield* setup;
        assert.deepEqual(yield* who(), [alice]);
        assert.deepEqual(yield* who(bob), [alice, bob]);
      }).pipe(Effect.provide(coordinator(bad)));
    }
  }),
);
it.effect("rechecks the project, run binding, TTL and leave tombstones", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_execution_correlations(project_id TEXT,request_id TEXT,interpreted_run_id TEXT)`;
    const now = 100000;
    const entry = {
      actor: alice,
      project: projectId,
      request: requestId,
      client: sync.clientId,
      run: null,
      at_ms: now,
      left: false,
    };
    for (const patch of [
      { at_ms: now - presenceTtlMs },
      { at_ms: now + 10000 },
      { project: "foreign" },
      { request: "other" },
      { run: "missing" },
      { left: true },
    ]) {
      assert.isEmpty(yield* activePresence(projectId, now, [{ ...entry, ...patch }]));
    }
    yield* sql`INSERT INTO factory_execution_correlations VALUES (${projectId},${requestId},'run')`;
    assert.deepEqual(yield* activePresence(projectId, now, [{ ...entry, run: "run" }]), [
      { actor: alice, request: requestId, run: "run" },
    ]);
    yield* sql`INSERT INTO factory_collab_presence VALUES (${projectId},${requestId},${alice},${sync.clientId},NULL,${now - 1})`;
    assert.isEmpty(yield* activePresence(projectId, now, [{ ...entry, left: true }]));
  }).pipe(Effect.provide(coordinator("invalid"))),
);

const parseTeam = Schema.decodeUnknownSync(
  Schema.Struct({
    members: Schema.Array(
      Schema.Struct({
        actorId: SteeringAuthorId,
        locations: Schema.Array(Schema.Struct({ requestId: FactoryRequestId })),
      }),
    ),
  }),
);
it.skipIf(!url)(
  "shares presence across independent SQLite coordinators and filters revocation",
  async () => {
    if (!url) return;
    await Effect.gen(function* () {
      const a = yield* Layer.build(coordinator(url));
      const b = yield* Layer.build(coordinator(url));
      yield* setup.pipe(Effect.provide(a));
      yield* setup.pipe(Effect.provide(b));
      assert.deepEqual(yield* who().pipe(Effect.provide(a)), [alice]);
      assert.deepEqual(yield* who(bob).pipe(Effect.provide(b)), [alice, bob]);
      const team = yield* handleTeam(
        HttpServerRequest.fromWeb(
          new Request("http://localhost/api/factory/team", {
            method: "POST",
            body: JSON.stringify({ projectId, expectedActorId: bob }),
          }),
        ),
        session("member-bob"),
      ).pipe(Effect.provide(b));
      assert.equal(team.status, 200);
      const result = parseTeam(yield* Effect.promise(() => HttpServerResponse.toWeb(team).json()));
      assert.deepEqual(result.members.find((m) => m.actorId === alice)?.locations, [{ requestId }]);
      const left = yield* collaboration({ ...sync, action: "leave" }, session("member-alice")).pipe(
        Effect.provide(a),
      );
      assert.equal(left.status, 204);
      assert.deepEqual(yield* who(bob).pipe(Effect.provide(b)), [bob]);
      assert.deepEqual(yield* who().pipe(Effect.provide(a)), [alice, bob]);
      yield* Effect.flatMap(ProjectRolePort, (roles) =>
        roles.revokeRole({ projectId, actorId: alice }),
      ).pipe(Effect.provide(b));
      assert.deepEqual(yield* who(bob).pipe(Effect.provide(b)), [bob]);
      assert.equal(
        (yield* collaboration(sync, session("member-alice")).pipe(Effect.provide(b))).status,
        403,
      );
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);
