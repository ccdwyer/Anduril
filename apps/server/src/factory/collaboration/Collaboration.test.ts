import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AuthOrchestrationReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { CollaborationSnapshot, TeamInboxCursor } from "@t3tools/contracts/factoryCollaboration";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { expect } from "vite-plus/test";
import * as Auth from "../../auth/EnvironmentAuth.ts";
import { layerFactoryMemberRoutes } from "../../http.ts";
import * as FactoryAdmission from "../FactoryAdmission.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { IngestRelease, makeIngestRelease } from "../FactoryIngestor.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import * as FactoryTurnHooks from "../FactoryTurnHooks.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { IntakeStorePort } from "../intake/core/IntakeStorePort.ts";
import { WorkflowStarterPort } from "../workflows/WorkflowStarterPort.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { runIntakeMigrations } from "../intake/core/IntakeMigrations.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import * as IntakeOutboxWorker from "../intake/core/IntakeOutboxWorker.ts";
import * as IntakeStore from "../intake/core/IntakeStore.ts";
import * as AuditLogStore from "../ops/audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../ops/audit/ComplianceMigrations.ts";
import * as Guard from "../roles/ProjectAccessGuard.ts";
import * as Store from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import { collaboration } from "./Collaboration.ts";
import { handleTeam } from "./Team.ts";

const parseInbox = Schema.decodeUnknownSync(
  Schema.Struct({
    inbox: Schema.Array(
      Schema.Struct({
        requestId: FactoryRequestId,
        holdSinceMs: Schema.optionalKey(Schema.Int),
        ownerEscalationDueAtMs: Schema.optionalKey(Schema.Int),
        escalationKind: Schema.optionalKey(Schema.String),
        quarantined: Schema.optionalKey(Schema.Boolean),
        additionalEscalations: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              kind: Schema.String,
              sinceMs: Schema.Int,
            }),
          ),
        ),
      }),
    ),
  }),
);
const parseToken = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }));
const parseAccepted = Schema.decodeUnknownSync(
  Schema.Struct({ actorId: Schema.String, expiresAtMs: Schema.Int }),
);
const parseRecipient = Schema.decodeUnknownSync(Schema.Struct({ recipient: Schema.String }));
const db = NodeSqliteClient.layer({ filename: ":memory:" });
let membershipTime = 1;
const roles = Store.layerWith({ now: () => membershipTime }).pipe(Layer.provide(db));
const access = Guard.layer.pipe(Layer.provide(roles));
const auth = Layer.mock(Auth.EnvironmentAuth, {
  authenticateHttpRequest: (request) => {
    const id = request.headers["authorization"];
    if (!id) return Effect.fail(new Auth.ServerAuthMissingCredentialError({}));
    return Effect.succeed({
      sessionId: AuthSessionId.make(id),
      subject: "one-time-token",
      method: "bearer-access-token" as const,
      scopes:
        id === "readonly"
          ? [AuthOrchestrationReadScope]
          : [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    });
  },
});
const projectId = ProjectId.make("project-a");
const requestId = FactoryRequestId.make("request-a");
const actorId = SteeringAuthorId.make("alice");
const setup = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* runFactoryMigrations();
    yield* runRolesMigrations();
    const store = yield* Store.ProjectRoleStore;
    const port = yield* ProjectRolePort;
    yield* store.registerPrincipal({ subject: "session:device-a", actorId, displayName: "Alice" });
    yield* port.setRole({ projectId, actorId, role: "owner" });
    yield* port.bindRequestProject(requestId, projectId);
  }),
).pipe(Layer.provide(Layer.mergeAll(roles, db)));
// A role in another project must not reach this project's discussion roster.
const elsewhere = Layer.effectDiscard(
  Effect.flatMap(ProjectRolePort, (port) =>
    port.setRole({ projectId: ProjectId.make("project-b"), actorId, role: "pm" }),
  ),
).pipe(Layer.provide(Layer.mergeAll(roles, setup)));
const decode = Schema.decodeUnknownSync(CollaborationSnapshot);
const clientId = "e2bab128-b714-49d5-864e-9dae85fd72fd";
const sync = { action: "sync", location: "request", clientId, projectId, requestId };
it("binds invitations to a device, isolates member data and serializes edits through authenticated HTTP", async () => {
  const { handler, dispose } = HttpRouter.toWebHandler(
    layerFactoryMemberRoutes.pipe(
      Layer.provideMerge(Layer.mergeAll(db, roles, access, setup, elsewhere, auth)),
    ),
    { disableLogger: true },
  );
  const post = async (device: string, body: object, status = 200, route = "collaboration") => {
    const result = await handler(
      new Request("http://localhost/api/factory/" + route, {
        method: "POST",
        headers: { authorization: device, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(result.status).toBe(status);
    if (status !== 200 && status !== 409) return null;
    expect(result.headers.get("cache-control")).toBe("no-store");
    return result.json() as Promise<unknown>;
  };
  try {
    await post("", sync, 401);
    await post("readonly", sync, 403);
    await post("device-b", sync, 403);
    await post("device-a", { ...sync, projectId: "another" }, 403);
    await post("device-a", { ...sync, overflow: "x".repeat(65536) }, 413);
    const identity = parseRecipient(
      await post("device-b", { action: "identity" }, 200, "invitations"),
    );
    const { token } = parseToken(
      await post(
        "device-a",
        {
          action: "create",
          projectId,
          recipient: identity.recipient,
          role: "developer",
          duration: "day",
        },
        200,
        "invitations",
      ),
    );
    const { actorId: bob, expiresAtMs } = parseAccepted(
      await post("device-b", { action: "accept", token, displayName: "Bob" }, 200, "invitations"),
    );
    expect(bob).not.toBe(actorId);
    const profile = {
      action: "profile",
      expectedActorId: bob,
      previousName: "Bob",
      displayName: "Robert",
    };
    await post("device-a", profile, 403, "invitations");
    expect(await post("device-b", profile, 200, "invitations")).toMatchObject({
      actorId: bob,
      displayName: "Robert",
    });
    await post("device-b", profile, 409, "invitations");
    await post("device-a", { ...sync, expectedActorId: bob }, 403);
    await post("device-a", { ...sync, expectedActorId: actorId });
    await post(
      "device-a",
      { action: "leave", projectId, requestId, clientId, expectedActorId: bob },
      403,
    );
    expect(decode(await post("device-b", sync)).members).toEqual([
      { actorId, displayName: "Alice", roles: ["owner"] },
      { actorId: bob, displayName: "Robert", roles: ["developer"] },
    ]);
    expect([...decode(await post("device-b", sync)).present].sort()).toEqual([actorId, bob].sort());
    const write = {
      projectId,
      requestId,
      expectedActorId: actorId,
      mutationId: clientId,
      revision: 0,
    };
    const secret = { ...write, action: "private", text: "disposable private note" };
    await post("device-b", secret, 403);
    expect(decode(await post("device-a", secret)).privateNote).toBe(secret.text);
    expect(decode(await post("device-a", secret)).privateRevision).toBe(1);
    expect(
      decode(await post("device-a", { ...secret, text: "Different text" }, 409)).privateNote,
    ).toBe(secret.text);
    const handoff = { ...write, action: "assign", assigneeId: bob, text: "Please check this." };
    await post("device-a", handoff);
    const replay = decode(await post("device-a", handoff));
    expect(replay.events).toHaveLength(1);
    await post("device-a", { ...handoff, assigneeId: null }, 409);
    await post("device-a", { ...write, action: "note", text: handoff.text }, 409);
    const stale = decode(
      await post(
        "device-b",
        { ...write, expectedActorId: bob, action: "note", text: "stale" },
        409,
      ),
    );
    expect(stale.privateNote).toBe("");
    expect(stale.assigneeId).toBe(bob);
    expect(stale.note).toBe("");
    const comment = {
      ...write,
      expectedActorId: bob,
      action: "comment",
      text: "Reviewed",
      mentions: [actorId],
    };
    await post("device-b", { ...comment, mentions: ["stranger"] }, 400);
    const posted = decode(await post("device-b", comment));
    expect(posted.events.at(-1)?.mentions).toEqual([actorId]);
    expect(decode(await post("device-b", comment)).events).toEqual(posted.events);
    await post("device-b", { ...comment, mentions: [] }, 409);
    await post("device-b", { ...comment, text: "A different review" }, 409);
    const team = { projectId, expectedActorId: actorId };
    expect(await post("device-a", team, 200, "team")).toMatchObject({
      members: expect.arrayContaining([
        expect.objectContaining({ actorId: bob, expiresAtMsByRole: { developer: expiresAtMs } }),
      ]),
    });
    await post("device-b", team, 403, "team");
    expect(await post("device-a", team, 200, "team")).toMatchObject({
      inbox: [{ requestId, unread: 1, assigned: 0, privateRevision: 1 }],
    });
    expect(await post("device-b", { ...team, expectedActorId: bob }, 200, "team")).toMatchObject({
      inbox: [{ requestId, unread: 1, assigned: 1, privateRevision: 0 }],
    });
    const defer = {
      action: "defer",
      projectId,
      requestId,
      expectedActorId: bob,
      revision: 0,
      through: posted.events.at(-1)?.id,
      snoozed: true,
    };
    const bobTeam = { ...team, expectedActorId: bob };
    await post("device-a", defer, 403);
    await post("device-b", { ...defer, through: 0 }, 409);
    const paused = decode(await post("device-b", defer));
    expect(paused.deferredUntilMs).toBeGreaterThan(0);
    expect(paused.deferRevision).toBe(1);
    expect(paused.readThrough).toBe(0);
    expect(await post("device-b", bobTeam, 200, "team")).toMatchObject({ inbox: [] });
    expect(await post("device-b", { ...bobTeam, snoozed: true }, 200, "team")).toMatchObject({
      inbox: [{ requestId, unread: 1, assigned: 1 }],
    });
    expect(await post("device-a", team, 200, "team")).toMatchObject({
      inbox: [{ requestId, unread: 1, privateRevision: 1 }],
    });
    const restored = decode(await post("device-b", { ...defer, revision: 1, snoozed: false }));
    expect(restored.deferredUntilMs).toBeNull();
    await post("device-b", defer, 409);
    expect(await post("device-b", bobTeam, 200, "team")).toMatchObject({
      inbox: [{ requestId, unread: 1, assigned: 1 }],
    });
    await post("device-b", { ...defer, revision: 2 });
    const read = decode(
      await post("device-a", { ...write, action: "read", through: posted.events.at(-1)?.id }),
    );
    expect(read.readThrough).toBe(posted.events.at(-1)?.id);
    await post("device-a", { ...sync, action: "leave" }, 204);
    const after = decode(await post("device-b", sync));
    expect(after.present).toEqual([bob]);
    expect(after.readThrough).toBe(0);
    expect(JSON.stringify(after)).not.toContain(secret.text);
    const mention = {
      ...write,
      action: "comment",
      text: "Thanks @bob",
      mentions: [bob],
      mutationId: "ce907cb9-189a-44ae-b87c-3e4b91a7449a",
    };
    await post("device-a", mention);
    expect(await post("device-b", bobTeam, 200, "team")).toMatchObject({
      inbox: [{ requestId, unread: 2, assigned: 1 }],
    });
    expect(decode(await post("device-b", sync)).deferredUntilMs).toBeNull();
    await post("device-a", {
      ...handoff,
      assigneeId: null,
      revision: 1,
      mutationId: "bd7761d8-a793-45d7-b27b-4d014efa1d06",
    });
    expect(await post("device-b", bobTeam, 200, "team")).toMatchObject({
      inbox: [{ requestId, unread: 1, assigned: 0 }],
    });
    const beforeExpiry = decode(
      await post("device-a", {
        ...handoff,
        revision: 2,
        mutationId: "f5fbde35-1a41-4774-90d0-d605d1cd7198",
      }),
    );
    expect(await post("device-b", bobTeam, 200, "team")).toMatchObject({
      inbox: [{ requestId, unread: 2, assigned: 1 }],
    });
    membershipTime = Number.MAX_SAFE_INTEGER;
    expect(decode(await post("device-a", mention)).events).toEqual(beforeExpiry.events);
    expect(decode(await post("device-a", handoff)).events).toEqual(beforeExpiry.events);
    await post("device-a", { ...mention, mutationId: "a1973b7e-caae-4511-bb3e-5b358b144938" }, 400);
    await post("device-b", sync, 403);
    await post("device-b", { ...team, expectedActorId: bob }, 403, "team");
    const remaining = decode(await post("device-a", sync));
    expect(remaining.members.map((m) => m.actorId)).toEqual([actorId]);
    expect(remaining.present).toEqual([actorId]);
  } finally {
    await dispose();
  }
});

it("clears a released quarantine on both authenticated discussion clients and the inbox", async () => {
  const seed = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* runFactorySteeringMigrations();
      yield* runComplianceMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_requests(request_id,created_at) VALUES (${requestId},1)`;
      yield* sql`INSERT INTO factory_threads(thread_id,request_id,step_id,label)
        VALUES ('thread',${requestId},'step:thread','Build')`;
      yield* sql`INSERT INTO factory_projections VALUES (${requestId},'{}')`;
      yield* sql`INSERT INTO factory_ingest_cursor(name,upstream_sequence) VALUES ('orchestration-v2',83)`;
      yield* sql`INSERT INTO factory_ingest_quarantine(failed_sequence,project_id,request_id,since_ms)
        VALUES (83,${projectId},${requestId},1700000000123)`;
      yield* sql`INSERT INTO factory_ingest_backlog VALUES
        (83,${requestId},'thread','[{"op":"session_attached","threadId":"thread","sessionId":"provider"}]')`;
    }),
  ).pipe(Layer.provide(setup), Layer.provide(db));
  const audit = AuditLogStore.layer.pipe(Layer.provide(db));
  const ingestor = Layer.effect(IngestRelease, makeIngestRelease).pipe(
    Layer.provide(
      Layer.mergeAll(
        FactoryCoordinator.layer.pipe(Layer.provide(db)),
        FactoryTurnHooks.layerNoop,
        FactoryAdmission.layerAdmitAll,
        db,
      ),
    ),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    layerFactoryMemberRoutes.pipe(
      Layer.provideMerge(Layer.mergeAll(db, roles, access, setup, auth, seed, ingestor, audit)),
    ),
    { disableLogger: true },
  );
  const post = async (body: object, route = "collaboration", status = 200) => {
    const response = await handler(
      new Request("http://localhost/api/factory/" + route, {
        method: "POST",
        headers: { authorization: "device-a", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(response.status).toBe(status);
    return response.json() as Promise<unknown>;
  };
  const other = { ...sync, clientId: "276e00d2-c914-44e5-b8e3-2031ee95848c" };
  const inbox = { projectId, expectedActorId: actorId };
  const release = { ...inbox, action: "release", requestId, failedSequence: 83 };
  try {
    expect(parseInbox(await post(inbox, "team")).inbox).toEqual([
      { requestId, holdSinceMs: 1700000000123, quarantined: true },
    ]);
    for (const client of [sync, other]) {
      expect(decode(await post(client)).quarantine).toEqual({
        failedSequence: 83,
        canRelease: true,
        reason: "unreadable_history",
      });
    }
    expect(decode(await post(release)).quarantine).toBeUndefined();
    expect(decode(await post(other)).quarantine).toBeUndefined();
    expect(parseInbox(await post(inbox, "team")).inbox).toEqual([]);
    expect(decode(await post(release, "collaboration", 409)).quarantine).toBeUndefined();
  } finally {
    await dispose();
  }
});

// The phone reads member names with a read through 0, without opening the discussion.
it("read through 0 leaves presence and seen unchanged", async () => {
  const seed = Layer.effectDiscard(
    Effect.flatMap(
      SqlClient.SqlClient,
      (
        sql,
      ) => sql`INSERT INTO factory_collab_events(project,request,actor,mutation,kind,body,mentions,at_ms)
        VALUES (${projectId},${requestId},'alice','m1','comment','hello','[]',1)`,
    ),
  ).pipe(Layer.provide(setup), Layer.provide(db));
  const { handler, dispose } = HttpRouter.toWebHandler(
    layerFactoryMemberRoutes.pipe(
      Layer.provideMerge(Layer.mergeAll(db, roles, access, setup, auth, seed)),
    ),
    { disableLogger: true },
  );
  const read = async (through: number) => {
    const response = await handler(
      new Request("http://localhost/api/factory/collaboration", {
        method: "POST",
        headers: { authorization: "device-a", "content-type": "application/json" },
        body: JSON.stringify({
          action: "read",
          projectId,
          requestId,
          expectedActorId: actorId,
          through,
        }),
      }),
    );
    expect(response.status).toBe(200);
    return decode(await response.json());
  };
  try {
    const names = await read(0);
    expect(names.members).toContainEqual(
      expect.objectContaining({ actorId, displayName: "Alice" }),
    );
    expect(names.present).toEqual([]);
    expect(names.readThrough).toBe(0);
    const id = names.events.at(-1)?.id ?? 0;
    expect(id).toBeGreaterThan(0);
    expect((await read(id)).readThrough).toBe(id);
    const again = await read(0);
    expect(again.readThrough).toBe(id);
    expect(again.present).toEqual([]);
  } finally {
    await dispose();
  }
});

const teamResponse = (after?: TeamInboxCursor, reader = actorId) =>
  Effect.gen(function* () {
    const response = yield* handleTeam(
      HttpServerRequest.fromWeb(
        new Request("http://localhost/api/factory/team", {
          method: "POST",
          body: JSON.stringify({ projectId, expectedActorId: reader, after }),
        }),
      ),
      {
        subject: reader === actorId ? "session:device-a" : reader,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      },
    );
    expect(response.status).toBe(200);
    return yield* Effect.promise(() => HttpServerResponse.toWeb(response).json());
  });

const inbox = (after?: TeamInboxCursor, reader = actorId) =>
  teamResponse(after, reader).pipe(Effect.map((data) => parseInbox(data).inbox));

it.effect("settles an unclaimed manual build and reopens the same queue entry once", () =>
  Effect.gen(function* () {
    const changes = yield* (yield* FactoryCoordinator.FactoryCoordinator).openBoardChanges;
    yield* runFactorySteeringMigrations();
    yield* runComplianceMigrations();
    yield* runIntakeMigrations();
    yield* runWorkflowCompositionMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(
      thread_id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT, payload_json TEXT)`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
      (${requestId},${projectId},NULL,${JSON.stringify({ lineage: { rootThreadId: requestId } })})`;
    const intake = yield* IntakeStorePort;
    const port = yield* ProjectRolePort;
    const bob = SteeringAuthorId.make("bob");
    yield* port.setRole({ actorId: bob, projectId, role: "pm" });
    const enqueue = (ticket: string, request: string) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,
        trigger_kind,idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,
        first_seen_at_ms,last_seen_at_ms,occurrence_count,request_id,created_at_ms,updated_at_ms)
        VALUES (${ticket},${projectId},'manual',${ticket},'v1','manual',${ticket},'Build',${"a".repeat(64)},0,
          'high',1,1,1,${request},1,1)`;
        yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,
        workflow_name,workflow_version,payload_json,status,created_at_ms,updated_at_ms)
        VALUES (${ticket},${ticket},${projectId},${ticket},'build',1,'{}','pending',1,1)`;
      });
    yield* enqueue("first", requestId);
    yield* enqueue("second", "other");
    yield* enqueue("held", "held");
    const settle = {
      action: "settle",
      projectId,
      requestId,
      expectedActorId: actorId,
      workItemId: "first",
      revision: 0,
    };
    const change = (body: object, actor = actorId) =>
      collaboration(body, {
        subject: actor === actorId ? "session:device-a" : actor,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      }).pipe(Effect.map((response) => response.status));
    const discussion = (reader: SteeringAuthorId) =>
      collaboration(
        { ...sync, expectedActorId: reader },
        {
          subject: reader === actorId ? "session:device-a" : reader,
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        },
      ).pipe(
        Effect.flatMap((response) =>
          Effect.promise(() => HttpServerResponse.toWeb(response).json()),
        ),
        Effect.map(decode),
      );
    yield* sql`INSERT INTO factory_workflow_starter_runs
      (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
      VALUES ('active','build',1,'first',${projectId},'running',1)`;
    // A live run with nothing able to stop it: settle changes nothing.
    expect(yield* change({ ...settle, expectedStarted: true })).toBe(503);
    expect(yield* sql`SELECT 1 FROM factory_intake_settlements`).toEqual([]);
    yield* sql`DELETE FROM factory_workflow_starter_runs WHERE run_id='active'`;
    yield* sql`INSERT INTO factory_collab_shared(project,request,assignee) VALUES (${projectId},${requestId},'bob')`;
    yield* sql`INSERT INTO factory_collab_events(project,request,actor,mutation,kind,body,assignee,mentions,at_ms)
      VALUES (${projectId},${requestId},'alice','handoff','assign','review','bob','[]',0),
             (${projectId},${requestId},'bob','ping','comment','question',NULL,'["alice"]',0)`;
    expect(yield* inbox()).toEqual([{ requestId }]);
    expect(yield* inbox(undefined, bob)).toEqual([{ requestId }]);
    expect(yield* change(settle)).toBe(204);
    expect(yield* inbox()).toEqual([]);
    expect(yield* inbox(undefined, bob)).toEqual([]);
    for (const reader of [actorId, bob]) {
      const snapshot = yield* discussion(reader);
      expect(snapshot.events).toHaveLength(2);
      expect(snapshot.readThrough).toBe(snapshot.events.at(-1)?.id);
    }
    yield* sql`WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM ids WHERE id<100)
      INSERT INTO factory_collab_events(project,request,actor,mutation,kind,body,mentions,at_ms)
      SELECT ${projectId},${requestId},'alice','update-'||id,'comment','progress','[]',0 FROM ids`;
    expect((yield* discussion(bob)).earlierUnread).toBeUndefined();
    yield* sql`INSERT INTO factory_collab_private(project,request,actor,note,revision)
      VALUES(${projectId},${requestId},'alice','personal follow-up',1)`;
    expect(yield* inbox()).toEqual([{ requestId }]);
    yield* sql`UPDATE factory_collab_private SET note='' WHERE actor='alice'`;
    yield* sql`INSERT INTO factory_ingest_quarantine(failed_sequence,project_id,request_id,since_ms)
      VALUES (15,${projectId},${requestId},1000)`;
    expect(yield* inbox()).toEqual([{ requestId, holdSinceMs: 1000, quarantined: true }]);
    yield* sql`UPDATE factory_ingest_quarantine SET released_at_ms=1001 WHERE failed_sequence=15`;
    yield* sql`INSERT INTO factory_collab_events(project,request,actor,mutation,kind,body,mentions,at_ms)
      VALUES (${projectId},${requestId},'alice','later','comment','new question','["bob"]',0)`;
    expect(yield* teamResponse(undefined, bob)).toMatchObject({
      inbox: [{ requestId, assigned: 0, unread: 1 }],
    });
    expect(yield* inbox()).toEqual([]);
    expect(yield* change(settle)).toBe(409);
    expect(yield* change({ ...settle, workItemId: "second" })).toBe(409);
    const claim = intake.claimPendingOutbox({ nowMs: 100, limit: 5 });
    yield* sql`INSERT INTO factory_ingest_quarantine(failed_sequence,project_id,request_id,since_ms)
      VALUES(16,${projectId},'held',1)`;
    expect((yield* claim).map((row) => row.workItemId)).toEqual(["second"]);
    const reopen = { ...settle, action: "reopen", revision: 1 };
    expect(yield* change({ ...reopen, expectedActorId: bob }, bob)).toBe(403);
    yield* sql`INSERT INTO factory_restore_recovery_state(singleton_id,mode,updated_at_ms)
      VALUES(1,'read_only_recovery',1)`;
    expect(yield* change(reopen)).toBe(423);
    yield* sql`UPDATE factory_restore_recovery_state SET mode='normal'`;
    yield* sql`INSERT INTO factory_steering_control_changes(mode,previous_mode,set_by,role,reason,set_at)
      VALUES('drain','open','alice','owner','test','now')`;
    expect(yield* change(reopen)).toBe(423);
    expect(yield* claim).toEqual([]);
    yield* sql`DELETE FROM factory_steering_control_changes`;
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at='2026-12-12'`;
    expect(yield* change(reopen)).toBe(409);
    expect(yield* claim).toEqual([]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=NULL`;
    yield* sql`UPDATE factory_intake_outbox SET payload_json='{"intentRevision":0}' WHERE outbox_id='first'`;
    yield* sql`INSERT INTO factory_requests(request_id,intent_revision,created_at) VALUES (${requestId},1,10)`;
    expect(yield* change(reopen)).toBe(409);
    expect(yield* inbox()).toEqual([]);
    expect(yield* claim).toEqual([]);
    yield* sql`UPDATE factory_requests SET intent_revision=0 WHERE request_id=${requestId}`;
    expect(yield* change(reopen)).toBe(204);
    expect(yield* changes.pipe(Stream.take(2), Stream.runCollect)).toEqual([requestId, requestId]);
    expect(yield* inbox()).toEqual([{ requestId }]);
    expect(yield* teamResponse(undefined, bob)).toMatchObject({
      inbox: [{ requestId, assigned: 1, unread: 2 }],
    });
    expect((yield* discussion(bob)).earlierUnread?.map((event) => event.text)).toEqual(["review"]);
    expect(
      yield* sql`SELECT assignee FROM factory_collab_shared WHERE request=${requestId}`,
    ).toMatchObject([{ assignee: "bob" }]);
    expect(yield* change(reopen)).toBe(409);
    expect(yield* change(settle)).toBe(409);
    yield* enqueue("another", requestId);
    expect(yield* change({ ...settle, revision: 2 })).toBe(204);
    expect(yield* inbox()).toEqual([{ requestId }]);
    expect(yield* change({ ...settle, workItemId: "another" })).toBe(204);
    expect(yield* inbox()).toEqual([]);
    expect(yield* inbox(undefined, bob)).toEqual([]);
    expect(yield* change({ ...reopen, revision: 3 })).toBe(204);
    expect(yield* inbox()).toEqual([{ requestId }]);
    yield* sql`INSERT INTO factory_ingest_quarantine(failed_sequence,project_id,request_id,since_ms)
      VALUES(17,${projectId},${requestId},1)`;
    expect(yield* claim).toEqual([]);
    yield* sql`UPDATE factory_ingest_quarantine SET released_at_ms=2,released_by=${actorId}
      WHERE failed_sequence=17`;
    expect(yield* claim).toMatchObject([
      { workItemId: "first", idempotencyKey: "first", attempts: 1 },
    ]);
    expect(yield* change({ ...settle, revision: 4 })).toBe(409);
    expect(yield* claim).toEqual([]);

    for (const state of ["new", "retry", "finished", "quarantined"]) {
      if (state === "quarantined")
        yield* sql`INSERT INTO factory_ingest_quarantine(failed_sequence,project_id,request_id,since_ms)
          VALUES(18,${projectId},${requestId},3)`;
      for (const binding of [{ expectedStarted: false }, {}]) {
        const id = state + ("expectedStarted" in binding ? "-board" : "-legacy");
        yield* enqueue(id, requestId);
        if (state !== "new")
          yield* sql`UPDATE factory_intake_outbox SET attempts=1, last_error='Previous attempt failed'
            WHERE outbox_id=${id}`;
        if (state === "finished") {
          yield* sql`UPDATE factory_intake_outbox SET status='dispatched', dispatched_run_id=${id}
            WHERE outbox_id=${id}`;
          yield* sql`INSERT INTO factory_workflow_starter_runs
            (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
            VALUES (${id},'build',1,${id},${projectId},'completed',1)`;
        }
        expect(yield* change({ ...settle, ...binding, workItemId: id }), id).toBe(204);
      }
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        db,
        roles,
        access,
        setup,
        FactoryCoordinator.layer.pipe(Layer.provide(db)),
        IntakeStore.layer.pipe(Layer.provide(db)),
      ),
    ),
  ),
);

it.effect("starts a reopened build's workflow exactly once", () => {
  const started: string[] = [];
  const starter = Layer.succeed(WorkflowStarterPort, {
    startWorkflow: (input: { idempotencyKey: string }) => {
      started.push(input.idempotencyKey);
      return Effect.succeed({ runId: `run-${started.length}`, deduplicated: false });
    },
    invokeChildWorkflow: () => Effect.die("unused"),
    cancelRun: () => Effect.die("unused"),
  } as unknown as WorkflowStarterPort["Service"]);
  const store = IntakeStore.layer.pipe(Layer.provide(db));
  const worker = IntakeOutboxWorker.layer.pipe(Layer.provide(Layer.mergeAll(store, starter)));
  return Effect.gen(function* () {
    yield* runFactorySteeringMigrations();
    yield* runComplianceMigrations();
    yield* runIntakeMigrations();
    yield* runWorkflowCompositionMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(
      thread_id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT, payload_json TEXT)`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
      (${requestId},${projectId},NULL,${JSON.stringify({ lineage: { rootThreadId: requestId } })})`;
    yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,
      trigger_kind,idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,
      first_seen_at_ms,last_seen_at_ms,occurrence_count,request_id,created_at_ms,updated_at_ms)
      VALUES ('first',${projectId},'manual','first','v1','manual','first','Build',${"a".repeat(64)},0,
        'high',1,1,1,${requestId},1,1)`;
    yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,
      workflow_name,workflow_version,payload_json,status,created_at_ms,updated_at_ms)
      VALUES ('first','first',${projectId},'first','build',1,'{}','pending',1,1)`;
    const settle = {
      action: "settle",
      projectId,
      requestId,
      expectedActorId: actorId,
      workItemId: "first",
      revision: 0,
    };
    const reopen = { ...settle, action: "reopen", revision: 1 };
    const change = (body: object) =>
      collaboration(body, {
        subject: "session:device-a",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      }).pipe(Effect.map((response) => response.status));
    const drain = Effect.flatMap(IntakeOutboxWorker.IntakeOutboxWorker, (outbox) =>
      outbox.drainOnce({ nowMs: 100 }),
    );
    expect(yield* change(settle)).toBe(204);
    yield* drain;
    expect(started).toEqual([]);
    expect(yield* change(reopen)).toBe(204);
    yield* drain;
    yield* drain;
    expect(started).toEqual(["first"]);
    expect(yield* change(reopen)).toBe(409);
    // A started build can now be settled; settling it never starts it again.
    expect(yield* change({ ...settle, revision: 2 })).toBe(204);
    yield* drain;
    expect(started).toEqual(["first"]);
  }).pipe(Effect.provide(Layer.mergeAll(db, roles, access, setup, store, worker)));
});

it.effect("replays a settle or reopen whose reply was lost, across a restart, starting once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "factory-settle-" });
    const started: string[] = [];
    const starter = Layer.succeed(WorkflowStarterPort, {
      startWorkflow: (input: { idempotencyKey: string }) => {
        started.push(input.idempotencyKey);
        return Effect.succeed({ runId: `run-${started.length}`, deduplicated: false });
      },
      invokeChildWorkflow: () => Effect.die("unused"),
      cancelRun: () => Effect.die("unused"),
    } as unknown as WorkflowStarterPort["Service"]);
    // Each call builds every layer again over the same file: a server restart.
    const boot = <A, E>(
      program: Effect.Effect<
        A,
        E,
        | SqlClient.SqlClient
        | ProjectRolePort
        | Store.ProjectRoleStore
        | Guard.ProjectAccessGuard
        | IntakeOutboxWorker.IntakeOutboxWorker
      >,
    ) => {
      const disk = NodeSqliteClient.layer({ filename: `${dir}/state.sqlite` });
      const diskRoles = Store.layerWith({ now: () => membershipTime }).pipe(Layer.provide(disk));
      const store = IntakeStore.layer.pipe(Layer.provide(disk));
      return program.pipe(
        Effect.provide(
          Layer.mergeAll(
            disk,
            diskRoles,
            Guard.layer.pipe(Layer.provide(diskRoles)),
            IntakeOutboxWorker.layer.pipe(Layer.provide(Layer.mergeAll(store, starter))),
          ),
        ),
      );
    };
    const settle = {
      action: "settle",
      projectId,
      requestId,
      expectedActorId: actorId,
      workItemId: "first",
      revision: 0,
      mutationId: "0b7f2f9e-5d3a-4c1e-9f3e-2a6d1c8b7e01",
      reason: "The customer withdrew this change.",
    };
    const reopen = {
      ...settle,
      action: "reopen",
      revision: 1,
      mutationId: "0b7f2f9e-5d3a-4c1e-9f3e-2a6d1c8b7e02",
      reason: "Back on the plan.",
    };
    const change = (body: object) =>
      collaboration(body, {
        subject: "session:device-a",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      }).pipe(Effect.map((response) => response.status));
    const drain = Effect.flatMap(IntakeOutboxWorker.IntakeOutboxWorker, (outbox) =>
      outbox.drainOnce({ nowMs: 100 }),
    );
    const settlements = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql`SELECT revision, action, mutation_id, reason FROM factory_intake_settlements
        ORDER BY revision`;
    });

    yield* boot(
      Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runRolesMigrations();
        yield* runFactorySteeringMigrations();
        yield* runComplianceMigrations();
        yield* runIntakeMigrations();
        yield* runWorkflowCompositionMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* (yield* Store.ProjectRoleStore).registerPrincipal({
          subject: "session:device-a",
          actorId,
          displayName: "Alice",
        });
        const port = yield* ProjectRolePort;
        yield* port.setRole({ projectId, actorId, role: "owner" });
        yield* port.bindRequestProject(requestId, projectId);
        yield* sql`CREATE TABLE orchestration_v2_projection_threads(
          thread_id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT, payload_json TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
          (${requestId},${projectId},NULL,${JSON.stringify({ lineage: { rootThreadId: requestId } })})`;
        yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,
          trigger_kind,idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,
          first_seen_at_ms,last_seen_at_ms,occurrence_count,request_id,created_at_ms,updated_at_ms)
          VALUES ('first',${projectId},'manual','first','v1','manual','first','Build',${"a".repeat(64)},0,
            'high',1,1,1,${requestId},1,1)`;
        yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,
          workflow_name,workflow_version,payload_json,status,created_at_ms,updated_at_ms)
          VALUES ('first','first',${projectId},'first','build',1,'{}','pending',1,1)`;
        expect(yield* change(settle)).toBe(204);
        // The reply was lost: the same settle again is the same change, not a conflict.
        expect(yield* change(settle)).toBe(204);
        expect(yield* change({ ...settle, reason: "Something else." })).toBe(409);
      }),
    );
    yield* boot(
      Effect.gen(function* () {
        yield* drain;
        expect(started).toEqual([]);
        expect(yield* change(settle)).toBe(204);
        expect(yield* change(reopen)).toBe(204);
        expect(yield* change(reopen)).toBe(204);
        yield* drain;
        yield* drain;
        expect(started).toEqual(["first"]);
      }),
    );
    yield* boot(
      Effect.gen(function* () {
        expect(yield* change(reopen)).toBe(204);
        // The settle was applied, but the request has moved on since.
        expect(yield* change(settle)).toBe(409);
        yield* drain;
        expect(started).toEqual(["first"]);
        expect(yield* settlements).toEqual([
          { revision: 1, action: "settle", mutation_id: settle.mutationId, reason: settle.reason },
          { revision: 2, action: "reopen", mutation_id: reopen.mutationId, reason: reopen.reason },
        ]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("replays a started build's lost settle across a restart, cancelling once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "factory-settle-started-" });
    const started: string[] = [];
    const cancelled: string[] = [];
    // Each call builds every layer again over the same file: a server restart.
    const boot = <A, E>(
      program: Effect.Effect<
        A,
        E,
        | SqlClient.SqlClient
        | ProjectRolePort
        | Store.ProjectRoleStore
        | Guard.ProjectAccessGuard
        | IntakeOutboxWorker.IntakeOutboxWorker
        | WorkflowStarterPort
      >,
    ) => {
      const disk = NodeSqliteClient.layer({ filename: `${dir}/state.sqlite` });
      const diskRoles = Store.layerWith({ now: () => membershipTime }).pipe(Layer.provide(disk));
      const starter = Layer.effect(
        WorkflowStarterPort,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return {
            startWorkflow: (input: { idempotencyKey: string }) => {
              started.push(input.idempotencyKey);
              return Effect.succeed({ runId: `run-${started.length + 1}`, deduplicated: false });
            },
            invokeChildWorkflow: () => Effect.die("unused"),
            cancelRun: (runId: string) =>
              Effect.gen(function* () {
                cancelled.push(runId);
                yield* sql`UPDATE factory_workflow_starter_runs SET status='cancelled'
                  WHERE run_id=${runId} AND status IN ('pending','running')`;
                yield* sql`UPDATE factory_execution_correlations SET status='cancelled'
                  WHERE outer_run_id=${runId} AND status IN ('running','waiting_approval')`;
              }).pipe(Effect.orDie),
          } as unknown as WorkflowStarterPort["Service"];
        }),
      ).pipe(Layer.provide(disk));
      const store = IntakeStore.layer.pipe(Layer.provide(disk));
      return program.pipe(
        Effect.provide(
          Layer.mergeAll(
            disk,
            diskRoles,
            starter,
            Guard.layer.pipe(Layer.provide(diskRoles)),
            IntakeOutboxWorker.layer.pipe(Layer.provide(Layer.mergeAll(store, starter))),
          ),
        ),
      );
    };
    const settle = {
      action: "settle",
      projectId,
      requestId,
      expectedActorId: actorId,
      workItemId: "first",
      revision: 0,
      mutationId: "6c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e01",
      expectedStarted: true,
      reason: "The customer withdrew this change.",
    };
    const reopen = {
      ...settle,
      action: "reopen",
      revision: 1,
      mutationId: "6c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e02",
      reason: "Back on the plan.",
    };
    const change = (body: object) =>
      collaboration(body, {
        subject: "session:device-a",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      }).pipe(Effect.map((response) => response.status));
    const drain = Effect.flatMap(IntakeOutboxWorker.IntakeOutboxWorker, (outbox) =>
      outbox.drainOnce({ nowMs: 100 }),
    );
    const correlation = Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`SELECT status FROM factory_execution_correlations`,
    );

    yield* boot(
      Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runRolesMigrations();
        yield* runFactorySteeringMigrations();
        yield* runComplianceMigrations();
        yield* runIntakeMigrations();
        yield* runWorkflowCompositionMigrations();
        yield* runFactoryExecutionMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* (yield* Store.ProjectRoleStore).registerPrincipal({
          subject: "session:device-a",
          actorId,
          displayName: "Alice",
        });
        const port = yield* ProjectRolePort;
        yield* port.setRole({ projectId, actorId, role: "owner" });
        yield* port.bindRequestProject(requestId, projectId);
        yield* sql`CREATE TABLE orchestration_v2_projection_threads(
          thread_id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT, payload_json TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
          (${requestId},${projectId},NULL,${JSON.stringify({ lineage: { rootThreadId: requestId } })})`;
        yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,
          trigger_kind,idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,
          first_seen_at_ms,last_seen_at_ms,occurrence_count,request_id,workflow_run_id,created_at_ms,updated_at_ms)
          VALUES ('first',${projectId},'manual','first','v1','manual','first','Build',${"a".repeat(64)},0,
            'high',1,1,1,${requestId},'run-1',1,1)`;
        yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,
          workflow_name,workflow_version,payload_json,status,attempts,dispatched_run_id,created_at_ms,updated_at_ms)
          VALUES ('first','first',${projectId},'first','build',1,'{}','dispatched',1,'run-1',1,1)`;
        yield* sql`INSERT INTO factory_workflow_starter_runs
          (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
          VALUES ('run-1','build',1,'first',${projectId},'running',1)`;
        yield* sql`INSERT INTO factory_execution_correlations
          (correlation_id,project_id,request_id,outer_run_id,status,created_at_ms,updated_at_ms)
          VALUES ('corr',${projectId},${requestId},'run-1','running',1,1)`;
        expect(yield* change(settle)).toBe(204);
        expect(cancelled).toEqual(["run-1"]);
      }),
    );
    yield* boot(
      Effect.gen(function* () {
        // The settle's reply was lost before the restart: the same settle again changes nothing.
        expect(yield* change(settle)).toBe(204);
        expect(cancelled).toEqual(["run-1"]);
        expect(yield* correlation).toEqual([{ status: "cancelled" }]);
        yield* drain;
        expect(started).toEqual([]);
        expect(yield* change(reopen)).toBe(204);
        yield* drain;
        yield* drain;
        expect(started).toEqual(["first#restart-1"]);
      }),
    );
    yield* boot(
      Effect.gen(function* () {
        expect(yield* change(reopen)).toBe(204);
        expect(yield* change(settle)).toBe(409);
        yield* drain;
        expect(started).toEqual(["first#restart-1"]);
        expect(cancelled).toEqual(["run-1"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("settles a started build, keeps its PR, and reopens unfinished work once", () => {
  const started: string[] = [];
  const cancelled: string[] = [];
  const starter = Layer.effect(
    WorkflowStarterPort,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return {
        startWorkflow: (input: { idempotencyKey: string }) => {
          started.push(input.idempotencyKey);
          return Effect.succeed({ runId: `run-${started.length + 1}`, deduplicated: false });
        },
        invokeChildWorkflow: () => Effect.die("unused"),
        cancelRun: (runId: string) =>
          Effect.gen(function* () {
            cancelled.push(runId);
            yield* sql`UPDATE factory_workflow_starter_runs SET status='cancelled'
              WHERE run_id=${runId} AND status IN ('pending','running')`;
            yield* sql`UPDATE factory_execution_correlations SET status='cancelled'
              WHERE outer_run_id=${runId} AND status IN ('running','waiting_approval')`;
          }).pipe(Effect.orDie),
      } as unknown as WorkflowStarterPort["Service"];
    }),
  ).pipe(Layer.provide(db));
  const store = IntakeStore.layer.pipe(Layer.provide(db));
  const worker = IntakeOutboxWorker.layer.pipe(Layer.provide(Layer.mergeAll(store, starter)));
  return Effect.gen(function* () {
    yield* runFactorySteeringMigrations();
    yield* runComplianceMigrations();
    yield* runIntakeMigrations();
    yield* runWorkflowCompositionMigrations();
    yield* runFactoryExecutionMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(
      thread_id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT, payload_json TEXT)`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
      (${requestId},${projectId},NULL,${JSON.stringify({ lineage: { rootThreadId: requestId } })})`;
    yield* sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,
      trigger_kind,idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,
      first_seen_at_ms,last_seen_at_ms,occurrence_count,request_id,workflow_run_id,created_at_ms,updated_at_ms)
      VALUES ('first',${projectId},'manual','first','v1','manual','first','Build',${"a".repeat(64)},0,
        'high',1,1,1,${requestId},'run-1',1,1)`;
    yield* sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,idempotency_key,
      workflow_name,workflow_version,payload_json,status,attempts,dispatched_run_id,created_at_ms,updated_at_ms)
      VALUES ('first','first',${projectId},'first','build',1,'{}','dispatched',1,'run-1',1,1)`;
    yield* sql`INSERT INTO factory_workflow_starter_runs
      (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
      VALUES ('run-1','build',1,'first',${projectId},'running',1)`;
    yield* sql`INSERT INTO factory_execution_correlations
      (correlation_id,project_id,request_id,outer_run_id,status,created_at_ms,updated_at_ms)
      VALUES ('corr',${projectId},${requestId},'run-1','running',1,1)`;
    yield* sql`INSERT INTO factory_collab_events(project,request,actor,mutation,kind,body,mentions,at_ms)
      VALUES (${projectId},${requestId},'bob','ping','comment','question','["alice"]',0)`;
    const change = (body: object) =>
      collaboration(body, {
        subject: "session:device-a",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      }).pipe(Effect.map((response) => response.status));
    const drain = Effect.flatMap(IntakeOutboxWorker.IntakeOutboxWorker, (outbox) =>
      outbox.drainOnce({ nowMs: 100 }),
    );
    const correlation = sql`SELECT status, pr_number, pr_branch FROM factory_execution_correlations`;
    const outbox = sql`SELECT status, idempotency_key FROM factory_intake_outbox`;
    const body = (action: string, revision: number, n: number) => ({
      action,
      projectId,
      requestId,
      expectedActorId: actorId,
      workItemId: "first",
      revision,
      mutationId: `5e0c7d3a-1f2b-4c3d-8e9f-00000000000${n}`,
    });

    expect(yield* inbox()).toEqual([{ requestId }]);
    expect(yield* change(body("settle", 0, 1))).toBe(409);
    expect(yield* change({ ...body("settle", 0, 1), expectedStarted: false })).toBe(409);
    expect(cancelled).toEqual([]);
    expect(yield* inbox()).toEqual([{ requestId }]);
    expect(yield* correlation).toEqual([{ status: "running", pr_number: null, pr_branch: null }]);
    expect(yield* change({ ...body("settle", 0, 1), expectedStarted: true })).toBe(204);
    expect(cancelled).toEqual(["run-1"]);
    expect(yield* inbox()).toEqual([]);
    expect(yield* correlation).toEqual([{ status: "cancelled", pr_number: null, pr_branch: null }]);
    yield* drain;
    expect(started).toEqual([]);
    expect(yield* change(body("settle", 0, 1))).toBe(204);
    expect(cancelled).toEqual(["run-1"]);

    // No PR yet: reopen requeues the unfinished build under a fresh key, and it starts once.
    expect(yield* change(body("reopen", 1, 2))).toBe(204);
    expect(yield* outbox).toEqual([{ status: "pending", idempotency_key: "first#restart-1" }]);
    expect(yield* inbox()).toEqual([{ requestId }]);
    expect(yield* change(body("reopen", 1, 2))).toBe(204);
    yield* drain;
    yield* drain;
    expect(started).toEqual(["first#restart-1"]);
    expect(yield* change(body("reopen", 1, 2))).toBe(204);
    yield* drain;
    expect(started).toEqual(["first#restart-1"]);

    // The rerun finished and opened a PR. Settle keeps the PR; reopen returns it to review.
    yield* sql`UPDATE factory_workflow_starter_runs SET status='completed' WHERE run_id='run-2'`;
    yield* sql`UPDATE factory_execution_correlations SET outer_run_id='run-2',
      status='pr_pending_review', pr_number=7, pr_branch='factory/first'`;
    expect(yield* change(body("settle", 2, 3))).toBe(204);
    expect(cancelled).toEqual(["run-1"]);
    expect(yield* correlation).toEqual([
      { status: "pr_pending_review", pr_number: 7, pr_branch: "factory/first" },
    ]);
    expect(yield* change(body("reopen", 3, 4))).toBe(204);
    expect(yield* outbox).toEqual([{ status: "dispatched", idempotency_key: "first#restart-1" }]);
    yield* drain;
    expect(started).toEqual(["first#restart-1"]);
    expect(yield* correlation).toEqual([
      { status: "pr_pending_review", pr_number: 7, pr_branch: "factory/first" },
    ]);
  }).pipe(Effect.provide(Layer.mergeAll(db, roles, access, setup, store, worker, starter)));
});

// Reopen sends a build with a PR back to review without a new run. A user's workflow can have
// steps after the PR that settle stopped; the request page must say they will not run again.
it.effect("says when a settled build's steps after its PR will not run on reopen", () =>
  Effect.gen(function* () {
    yield* runFactoryExecutionMigrations();
    yield* runWorkflowCompositionMigrations();
    yield* runInterpreterMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO factory_workflow_starter_runs
      (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
      VALUES ('run-1','build',1,'first',${projectId},'cancelled',1)`;
    yield* sql`INSERT INTO factory_execution_correlations
      (correlation_id,project_id,request_id,outer_run_id,interpreted_run_id,status,pr_number,
       created_at_ms,updated_at_ms)
      VALUES ('corr',${projectId},${requestId},'run-1','interp-1','pr_opened',7,1,1)`;
    yield* sql`INSERT INTO factory_interpreter_runs
      (run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,
       definition_snapshot_json,input_json,idempotency_key,status,completed_node_ids_json,
       execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
      VALUES ('interp-1',${projectId},'build',1,${"c".repeat(64)},'{}','["open-pr","notify"]','{}','{}',
        'first','cancelled','["open-pr"]','{}',1,1,1)`;
    const snapshot = collaboration(sync, {
      subject: "session:device-a",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    }).pipe(
      Effect.flatMap((response) => Effect.promise(() => HttpServerResponse.toWeb(response).json())),
      Effect.map(decode),
    );
    expect((yield* snapshot).settledStepsLeft).toBeUndefined();
    yield* sql`INSERT INTO factory_collab_shared(project,request,settled_through)
      VALUES (${projectId},${requestId},0)`;
    expect((yield* snapshot).settledStepsLeft).toBe("review");
    // A merged PR cannot go back to review, so the request says so in its own words.
    yield* sql`UPDATE factory_execution_correlations SET status='merged'`;
    expect((yield* snapshot).settledStepsLeft).toBe("merged");
    yield* sql`UPDATE factory_interpreter_runs SET status='completed'`;
    expect((yield* snapshot).settledStepsLeft).toBeUndefined();
    yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval'`;
    yield* sql`UPDATE factory_execution_correlations SET pr_number=NULL`;
    expect((yield* snapshot).settledStepsLeft).toBeUndefined();
    yield* sql`UPDATE factory_execution_correlations SET local_delivery='{}',merge_commit_sha='approved'`;
    expect((yield* snapshot).settledStepsLeft).toBe("merged");
  }).pipe(Effect.provide(Layer.mergeAll(db, roles, access, setup))),
);

it.effect("places escalated holds ahead of ordinary reminders and clears them on release", () =>
  Effect.gen(function* () {
    yield* runFactorySteeringMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO factory_request_project_map VALUES ('ordinary',${projectId},0)`;
    yield* sql`INSERT INTO factory_collab_events(project,request,actor,mutation,kind,body,mentions,at_ms)
      VALUES (${projectId},'ordinary','bob','normal','comment','review','["alice"]',1)`;
    yield* sql`INSERT INTO factory_steering_commands(command_id,payload_json,request_id,author,kind,step_id,
      seen_attempt_id,expected_intent_revision,received_at,delivery_state)
      VALUES ('cmd','{}',${requestId},'bob','steer','build','a',0,'2026-12-11','blocked')`;
    yield* sql`INSERT INTO factory_steering_holds(hold_id,command_id,request_id,step_id,state,classification,
      created_at,escalation_level,escalation_recipient)
      VALUES ('hold','cmd',${requestId},'build','held','ambiguous','2026-12-11T10:00:00Z','author','bob')`;
    expect(yield* inbox()).toEqual([{ requestId: "ordinary" }]);
    const holdSinceMs = Date.parse("2026-12-11T10:00:00Z");
    const port = yield* ProjectRolePort;
    const bob = SteeringAuthorId.make("bob");
    yield* port.setRole({ projectId, actorId: bob, role: "pm" });
    const authorInbox = inbox(undefined, bob).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            T3CODE_FACTORY_STEERING_ESCALATION_AUTHOR_MS: "120000",
            T3CODE_FACTORY_STEERING_ESCALATION_OWNER_MS: "420000",
          }),
        ),
      ),
    );
    expect(yield* authorInbox).toEqual([
      { requestId, holdSinceMs, ownerEscalationDueAtMs: holdSinceMs + 420000 },
    ]);
    yield* sql`UPDATE factory_steering_holds SET escalation_level='owner',escalation_recipient='alice'`;
    expect(yield* authorInbox).toEqual([]);
    expect(yield* inbox()).toEqual([{ requestId, holdSinceMs }, { requestId: "ordinary" }]);
    const boundary = { requestId, holdSinceMs, latest: 0, assigned: 0 } as const;
    expect(yield* inbox(boundary)).toEqual([{ requestId: "ordinary" }]);
    yield* port.setRole({ projectId, actorId, role: "pm" });
    yield* port.setRole({ projectId, actorId: bob, role: "owner" });
    yield* port.revokeRole({ projectId, actorId, role: "owner" });
    expect(yield* inbox()).toEqual([{ requestId: "ordinary" }]);
    expect(yield* inbox(undefined, bob)).toEqual([{ requestId, holdSinceMs }]);
    yield* sql`UPDATE factory_steering_holds SET escalation_recipient='bob'`;
    expect(yield* inbox()).toEqual([{ requestId: "ordinary" }]);
    yield* port.setRole({ projectId, actorId, role: "owner" });
    yield* port.revokeRole({ projectId, actorId: bob, role: "owner" });
    expect(yield* inbox()).toEqual([{ requestId, holdSinceMs }, { requestId: "ordinary" }]);
    expect(yield* inbox(undefined, bob)).toEqual([]);
    const [receipt] =
      yield* sql`SELECT escalation_recipient FROM factory_steering_holds WHERE hold_id='hold'`;
    expect(receipt?.escalation_recipient).toBe("bob");
    yield* sql`UPDATE factory_steering_holds SET escalation_recipient=NULL, escalation_recipient_missing='no_project_owner'`;
    expect(yield* inbox()).toEqual([{ requestId, holdSinceMs }, { requestId: "ordinary" }]);
    yield* sql`UPDATE factory_steering_holds SET state='released'`;
    expect(yield* inbox()).toEqual([{ requestId: "ordinary" }]);
    expect(yield* inbox(boundary)).toEqual([{ requestId: "ordinary" }]);
    yield* sql`INSERT INTO factory_steering_stops(command_id,payload_json,request_id,attempt_id,state,received_at)
      VALUES ('stop','{}',${requestId},'attempt','delivered','2026-12-11T11:05:00Z')`;
    yield* sql`INSERT INTO factory_steering_stop_holds(command_id,request_id,step_id,stopped_at,cursor_attempt_id,
      cursor_epoch,state,escalated_by,escalation_recipient,escalated_at)
      VALUES ('stop',${requestId},'build','2026-12-11T11:05:00Z','attempt',1,'not_holding','bob','alice','2026-12-11T11:06:00Z')`;
    expect(yield* inbox()).toEqual([
      { requestId, escalationKind: "stop", holdSinceMs: Date.parse("2026-12-11T11:06:00Z") },
      { requestId: "ordinary" },
    ]);
    yield* sql`UPDATE factory_steering_stop_holds SET state='released'`;
    expect(yield* inbox()).toEqual([{ requestId: "ordinary" }]);
    yield* sql`UPDATE factory_steering_commands SET blocked_reason='tool_wait_deadline'`;
    yield* sql`INSERT INTO factory_steering_blocked_escalations
      (command_id,blocked_reason,escalated_by,recipient,escalated_at)
      VALUES ('cmd','tool_wait_deadline','bob','alice','2026-12-11T11:00:00Z')`;
    const escalated = {
      requestId,
      holdSinceMs: Date.parse("2026-12-11T11:00:00Z"),
      escalationKind: "blocked",
    };
    expect(yield* inbox()).toEqual([escalated, { requestId: "ordinary" }]);
    expect(yield* inbox(undefined, bob)).toEqual([]);
    const stopAt = Date.parse("2026-12-11T11:06:00Z");
    yield* sql`UPDATE factory_steering_stop_holds SET state='not_holding'`;
    yield* sql`INSERT INTO factory_ingest_quarantine (failed_sequence, project_id, request_id, since_ms)
      VALUES (81,${projectId},${requestId},${holdSinceMs})`;
    expect(yield* inbox()).toEqual([
      {
        requestId,
        holdSinceMs,
        quarantined: true,
        additionalEscalations: [
          { kind: "blocked", sinceMs: escalated.holdSinceMs },
          { kind: "stop", sinceMs: stopAt },
        ],
      },
      { requestId: "ordinary" },
    ]);
    expect(yield* inbox(boundary)).toEqual([{ requestId: "ordinary" }]);
    expect(yield* inbox(undefined, bob)).toEqual([]);
    yield* sql`UPDATE factory_ingest_quarantine SET released_at_ms=1,released_by='alice'
      WHERE failed_sequence=81`;
    expect(yield* inbox()).toEqual([
      { ...escalated, additionalEscalations: [{ kind: "stop", sinceMs: stopAt }] },
      { requestId: "ordinary" },
    ]);
    yield* sql`UPDATE factory_steering_stop_holds SET state='released'`;
    expect(yield* inbox()).toEqual([escalated, { requestId: "ordinary" }]);
    yield* sql`UPDATE factory_steering_commands SET withdrawn_at='2026-12-11T11:05:00Z'`;
    expect(yield* inbox()).toEqual([{ requestId: "ordinary" }]);
    yield* sql`INSERT INTO factory_ingest_quarantine (failed_sequence, project_id, request_id, since_ms)
      VALUES (83,${projectId},${requestId},${holdSinceMs}), (84,'other','ordinary',1000)`;
    expect(yield* inbox()).toEqual([
      { requestId, holdSinceMs, quarantined: true },
      { requestId: "ordinary" },
    ]);
    expect(yield* inbox(undefined, bob)).toEqual([]);
    yield* sql`UPDATE factory_ingest_quarantine SET released_at_ms=1,released_by='alice'
      WHERE failed_sequence=83`;
    expect(yield* inbox()).toEqual([{ requestId: "ordinary" }]);
  }).pipe(Effect.provide(Layer.mergeAll(db, roles, access, setup))),
);

it.effect(
  "isolates malformed mention metadata without inventing recipients or confirming a damaged replay",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const session = {
        subject: "session:device-a",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const mutationId = "72d8a40c-06a4-40f7-a79c-77a0d9501a82";
      yield* sql`INSERT INTO factory_request_project_map VALUES ('ordinary',${projectId},0)`;
      yield* sql`INSERT INTO factory_collab_events(project,request,actor,mutation,kind,body,mentions,at_ms) VALUES
      (${projectId},'ordinary','bob','good','comment','Please review','["alice"]',1),
      (${projectId},${requestId},'bob','damaged','comment','Body intact','[',2),
      (${projectId},${requestId},'bob','object','comment','Object','{"recipient":"alice"}',3),
      (${projectId},${requestId},'bob','scalar','comment','Scalar','"alice"',4),
      (${projectId},${requestId},'alice',${mutationId},'comment','Saved','[',5),
      (${projectId},${requestId},'alice','mixed','comment','Mixed','[null,"bob",42]',6)`;
      const team = yield* handleTeam(
        HttpServerRequest.fromWeb(
          new Request("http://localhost/api/factory/team", {
            method: "POST",
            body: JSON.stringify({ projectId, expectedActorId: actorId }),
          }),
        ),
        session,
      );
      expect(team.status).toBe(200);
      expect(
        parseInbox(yield* Effect.promise(() => HttpServerResponse.toWeb(team).json())).inbox,
      ).toEqual([{ requestId: "ordinary" }]);
      const response = yield* collaboration(sync, session);
      expect(response.status).toBe(200);
      const snapshot = decode(
        yield* Effect.promise(() => HttpServerResponse.toWeb(response).json()),
      );
      expect(snapshot.events.map((event) => event.text)).toEqual([
        "Body intact",
        "Object",
        "Scalar",
        "Saved",
        "Mixed",
      ]);
      expect(snapshot.events.map((event) => event.mentions)).toEqual([[], [], [], [], ["bob"]]);
      const replay = yield* collaboration(
        {
          action: "comment",
          projectId,
          requestId,
          expectedActorId: actorId,
          mutationId,
          text: "Saved",
          mentions: [],
        },
        session,
      );
      expect(replay.status).toBe(409);
      const [original] =
        yield* sql`SELECT mentions FROM factory_collab_events WHERE mutation=${mutationId}`;
      expect(original?.mentions).toBe("[");
    }).pipe(Effect.provide(Layer.mergeAll(db, roles, access, setup))),
);

it("pages older notifications before the recent window without skipping unseen mentions", async () => {
  const seed = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`WITH RECURSIVE seq(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM seq WHERE id<203)
    INSERT INTO factory_collab_events(id,project,request,actor,mutation,kind,body,assignee,mentions,at_ms)
    SELECT id,${projectId},${requestId},'bob','msg-'||id,'comment','update',NULL,
    CASE WHEN id=1 THEN '[' WHEN id=2 THEN '{"recipient":"alice"}' WHEN id<=103 THEN '["alice"]' ELSE '[]' END,id FROM seq`;
    }),
  ).pipe(Layer.provide(setup), Layer.provide(db));
  const { handler, dispose } = HttpRouter.toWebHandler(
    layerFactoryMemberRoutes.pipe(
      Layer.provideMerge(Layer.mergeAll(db, roles, access, setup, auth, seed)),
    ),
    { disableLogger: true },
  );
  const load = async (body: object) => {
    const response = await handler(
      new Request("http://localhost/api/factory/collaboration", {
        method: "POST",
        headers: { authorization: "device-a", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(response.status).toBe(200);
    return decode(await response.json());
  };
  try {
    const page = await load(sync);
    expect(page.events).toHaveLength(100);
    expect(page.earlierUnread).toHaveLength(100);
    expect(page.earlierUnread?.[0]?.id).toBe(3);
    const mark = (through: number) =>
      load({ projectId, requestId, action: "read", expectedActorId: actorId, through });
    const next = await mark(203);
    expect(next.readThrough).toBe(102);
    expect(next.earlierUnread?.map((event) => event.id)).toEqual([103]);
    expect((await mark(103)).earlierUnread).toBeUndefined();
  } finally {
    await dispose();
  }
});

it("pages unread requests, assignments and private notes without losing ties or mixing actors", async () => {
  const seed = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<205)
      INSERT INTO factory_request_project_map(request_id,project_id,bound_at_ms)
      SELECT printf('task-%03d',i),${projectId},0 FROM seq`;
      yield* sql`INSERT INTO factory_collab_events(project,request,actor,mutation,kind,body,mentions,at_ms)
      SELECT project_id,request_id,'bob',request_id,'comment','ping','["alice"]',1
      FROM factory_request_project_map WHERE request_id BETWEEN 'task-001' AND 'task-101' ORDER BY request_id`;
      yield* sql`INSERT INTO factory_collab_shared(project,request,assignee)
      SELECT project_id,request_id,'alice' FROM factory_request_project_map WHERE request_id BETWEEN 'task-102' AND 'task-202'`;
      yield* sql`INSERT INTO factory_collab_private(project,request,actor,note,revision) VALUES
      (${projectId},'task-203','alice','disposable',1),(${projectId},'task-204','alice','disposable',2),
      (${projectId},'task-205','bob','private',1)`;
      // An expired reminder returns to the active page with its private note intact.
      yield* sql`UPDATE factory_collab_private SET deferred_until_ms=1,defer_revision=1
        WHERE project=${projectId} AND request='task-203' AND actor='alice'`;
    }),
  ).pipe(Layer.provide(setup), Layer.provide(db));
  const { handler, dispose } = HttpRouter.toWebHandler(
    layerFactoryMemberRoutes.pipe(
      Layer.provideMerge(Layer.mergeAll(db, roles, access, setup, auth, seed)),
    ),
    { disableLogger: true },
  );
  const readPage = Schema.decodeUnknownSync(
    Schema.Struct({
      inbox: Schema.Array(Schema.Struct({ requestId: FactoryRequestId })),
      next: Schema.optionalKey(TeamInboxCursor),
    }),
  );
  const list = async (after?: unknown, expected = 200) => {
    const res = await handler(
      new Request("http://localhost/api/factory/team", {
        method: "POST",
        headers: { authorization: "device-a", "content-type": "application/json" },
        body: JSON.stringify({ projectId, expectedActorId: actorId, after }),
      }),
    );
    expect(res.status).toBe(expected);
    return res;
  };
  const page = async (after?: unknown) => {
    const body = await (await list(after)).json();
    expect(JSON.stringify(body)).not.toContain("disposable");
    return readPage(body);
  };
  try {
    const first = await page();
    expect(first.inbox).toHaveLength(100);
    expect(first.next).toEqual({ latest: 2, assigned: 0, requestId: "task-002" });
    // Reading the boundary request removes it from the inbox between pages.
    const read = await handler(
      new Request("http://localhost/api/factory/collaboration", {
        method: "POST",
        headers: { authorization: "device-a", "content-type": "application/json" },
        body: JSON.stringify({
          action: "read",
          projectId,
          requestId: "task-002",
          expectedActorId: actorId,
          through: 2,
        }),
      }),
    );
    expect(read.status).toBe(200);
    const second = await page(first.next);
    expect(second.inbox[0]?.requestId).toBe("task-001");
    expect(second.next).toEqual({ latest: 0, assigned: 1, requestId: "task-200" });
    const third = await page(second.next);
    expect(third.inbox.map((entry) => entry.requestId)).toEqual([
      "task-201",
      "task-202",
      "task-203",
      "task-204",
    ]);
    expect(third.next).toBeUndefined();
    await list({ ...first.next, latest: -1 }, 400);
  } finally {
    await dispose();
  }
});
