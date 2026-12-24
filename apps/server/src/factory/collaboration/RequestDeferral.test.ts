import { it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { CollaborationSnapshot } from "@t3tools/contracts/factoryCollaboration";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { expect } from "vite-plus/test";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { WorkflowStarterPort } from "../workflows/WorkflowStarterPort.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { runIntakeMigrations } from "../intake/core/IntakeMigrations.ts";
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
import { isRequestSettled, requestPause } from "./RequestSettled.ts";
import { handleTeam } from "./Team.ts";

const db = NodeSqliteClient.layer({ filename: ":memory:" });
const roles = Store.layerWith({ now: () => 1 }).pipe(Layer.provide(db));
const access = Guard.layer.pipe(Layer.provide(roles));
const audit = AuditLogStore.layer.pipe(Layer.provide(db));
const projectId = ProjectId.make("project-a");
const requestId = FactoryRequestId.make("request-a");
const alice = SteeringAuthorId.make("alice");
const bob = SteeringAuthorId.make("bob");
const setup = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* runFactoryMigrations();
    yield* runRolesMigrations();
    yield* runFactorySteeringMigrations();
    yield* runComplianceMigrations();
    yield* runIntakeMigrations();
    yield* runWorkflowCompositionMigrations();
    yield* runFactoryExecutionMigrations();
    const store = yield* Store.ProjectRoleStore;
    const port = yield* ProjectRolePort;
    yield* store.registerPrincipal({
      subject: "session:alice",
      actorId: alice,
      displayName: "Alice",
    });
    yield* store.registerPrincipal({ subject: "session:bob", actorId: bob, displayName: "Bob" });
    yield* port.setRole({ projectId, actorId: alice, role: "owner" });
    yield* port.setRole({ projectId, actorId: bob, role: "pm" });
    yield* port.bindRequestProject(requestId, projectId);
  }),
).pipe(Layer.provide(Layer.mergeAll(roles, db)));

const decode = Schema.decodeUnknownSync(CollaborationSnapshot);
const parseInbox = Schema.decodeUnknownSync(
  Schema.Struct({
    inbox: Schema.Array(
      Schema.Struct({
        requestId: Schema.String,
        deferral: Schema.optionalKey(Schema.Struct({ untilMs: Schema.NullOr(Schema.Int) })),
      }),
    ),
  }),
);
const session = (actor: SteeringAuthorId) => ({
  subject: `session:${actor}`,
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
});
let ids = 0;
const mutationId = () => `7a1c0d3e-2b4f-4a6d-9e8f-${String((ids += 1)).padStart(12, "0")}`;
const call = (body: object, actor = alice) =>
  collaboration({ projectId, requestId, expectedActorId: actor, ...body }, session(actor)).pipe(
    Effect.flatMap((response) =>
      Effect.promise(async () => ({
        status: response.status,
        snapshot:
          response.status === 200 || response.status === 409
            ? decode(await HttpServerResponse.toWeb(response).json())
            : undefined,
      })),
    ),
  );
const view = (actor = alice) =>
  call(
    { action: "sync", location: "request", clientId: "e2bab128-b714-49d5-864e-9dae85fd72fd" },
    actor,
  ).pipe(Effect.map(({ snapshot }) => snapshot!));
const inbox = (actor: SteeringAuthorId) =>
  handleTeam(
    HttpServerRequest.fromWeb(
      new Request("http://localhost/api/factory/team", {
        method: "POST",
        body: JSON.stringify({ projectId, expectedActorId: actor }),
      }),
    ),
    session(actor),
  ).pipe(
    Effect.flatMap((response) => Effect.promise(() => HttpServerResponse.toWeb(response).json())),
    Effect.map((json) => parseInbox(json).inbox),
  );
const enqueue = (ticket: string, request: string, createdAtMs: number) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql`INSERT INTO factory_work_items(work_item_id,project_id,source,incident_key,occurrence_key,
        trigger_kind,idempotency_key,redacted_summary,payload_digest_sha256,redacted_field_count,severity,
        first_seen_at_ms,last_seen_at_ms,occurrence_count,request_id,created_at_ms,updated_at_ms)
        VALUES (${ticket},${projectId},'manual',${ticket},'v1','manual',${ticket},'Build',${"a".repeat(64)},0,
          'high',1,1,1,${request},${createdAtMs},${createdAtMs})`.pipe(
      Effect.andThen(sql`INSERT INTO factory_intake_outbox(outbox_id,work_item_id,project_id,
          idempotency_key,workflow_name,workflow_version,payload_json,status,created_at_ms,updated_at_ms)
          VALUES (${ticket},${ticket},${projectId},${ticket},'build',1,'{}','pending',
            ${createdAtMs},${createdAtMs})`),
    ),
  );
const reason = "Waiting on the legal review of the new terms.";

it.effect("defers a request for everyone with a reason, audited, until someone resumes it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(1_000);
    const defer = { action: "defer_request", revision: 1, reason };
    // Only a project owner or the request's assignee can defer it.
    expect((yield* call({ ...defer, mutationId: mutationId() }, bob)).status).toBe(403);
    expect((yield* call({ ...defer, reason: "  ", mutationId: mutationId() })).status).toBe(400);
    // A time must still be ahead.
    expect((yield* call({ ...defer, untilMs: 1_000, mutationId: mutationId() })).status).toBe(400);
    const assign = { action: "assign", revision: 0, assigneeId: bob, text: "" };
    expect((yield* call({ ...assign, mutationId: mutationId() })).status).toBe(200);

    const first = mutationId();
    const deferred = yield* call({ ...defer, mutationId: first });
    expect(deferred.status).toBe(200);
    expect(deferred.snapshot?.deferral).toEqual({
      reason,
      untilMs: null,
      byActorId: alice,
      atMs: 1_000,
    });
    expect(deferred.snapshot?.revision).toBe(2);
    // Everyone sees it, with who deferred it and why.
    const bobSees = yield* view(bob);
    expect(bobSees.deferral).toEqual(deferred.snapshot?.deferral);
    expect(bobSees.events.at(-1)).toMatchObject({ actorId: alice, kind: "defer", text: reason });
    expect(yield* inbox(bob)).toEqual([{ requestId, deferral: { untilMs: null } }]);
    expect(yield* requestPause(sql, requestId)).toBe("deferred");
    expect(yield* isRequestSettled(sql, requestId)).toBe(false);
    const audited = sql`SELECT actor_id, category, entity_id, summary FROM factory_audit_log ORDER BY seq`;
    expect(yield* audited).toEqual([
      {
        actor_id: "alice",
        category: "command",
        entity_id: requestId,
        summary: `Deferred request ${requestId}: ${reason}`,
      },
    ]);
    // A retry after a lost reply is the same change, not a second one.
    expect((yield* call({ ...defer, mutationId: first })).status).toBe(200);
    expect(yield* audited).toHaveLength(1);
    expect((yield* view()).events.filter((event) => event.kind === "defer")).toHaveLength(1);
    expect((yield* call({ ...defer, mutationId: mutationId() })).status).toBe(409);

    // The assignee may resume it.
    const resumed = yield* call(
      { action: "resume_request", revision: 2, mutationId: mutationId() },
      bob,
    );
    expect(resumed.status).toBe(200);
    expect(resumed.snapshot?.deferral).toBeUndefined();
    expect(resumed.snapshot?.events.at(-1)).toMatchObject({ actorId: bob, kind: "resume" });
    expect(yield* requestPause(sql, requestId)).toBeNull();
    expect((yield* audited).at(-1)).toMatchObject({
      actor_id: "bob",
      summary: `Resumed request ${requestId}`,
    });
    expect(
      (yield* call({ action: "resume_request", revision: 3, mutationId: mutationId() })).status,
    ).toBe(409);

    // Defer holds work that has not started. A live run is settled, or deferred once it ends.
    yield* enqueue("live", requestId, 1);
    yield* sql`INSERT INTO factory_workflow_starter_runs
      (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
      VALUES ('run-live','build',1,'live',${projectId},'running',1)`;
    expect((yield* call({ ...defer, revision: 3, mutationId: mutationId() })).status).toBe(409);
    yield* sql`UPDATE factory_workflow_starter_runs SET status='completed'`;
    expect(yield* requestPause(sql, requestId)).toBeNull();
    // A settled request is closed, not deferred.
    yield* sql`UPDATE factory_collab_shared SET settled_through=0 WHERE request=${requestId}`;
    expect((yield* call({ ...defer, revision: 3, mutationId: mutationId() })).status).toBe(409);
    expect(yield* requestPause(sql, requestId)).toBe("settled");
    expect((yield* view()).canDeferRequest, "nothing to defer once settled").toBe(false);
  }).pipe(Effect.provide(Layer.mergeAll(db, roles, access, setup, audit))),
);

it.effect("holds a deferred build's place and starts it by itself when its time comes", () => {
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
    const sql = yield* SqlClient.SqlClient;
    const drain = (nowMs: number) =>
      Effect.flatMap(IntakeOutboxWorker.IntakeOutboxWorker, (outbox) =>
        outbox.drainOnce({ nowMs, limit: 1 }),
      );
    yield* enqueue("deferred", requestId, 1);
    yield* enqueue("other", "request-b", 2);
    yield* TestClock.setTime(1_000);
    yield* call({
      action: "assign",
      revision: 0,
      assigneeId: bob,
      text: "",
      mutationId: mutationId(),
    });
    const deferred = yield* call({
      action: "defer_request",
      revision: 1,
      reason,
      untilMs: 5_000,
      mutationId: mutationId(),
    });
    expect(deferred.snapshot?.deferral?.untilMs).toBe(5_000);
    yield* drain(4_999);
    yield* drain(4_999);
    expect(started).toEqual(["other"]);
    yield* enqueue("later", "request-c", 3);
    expect(yield* inbox(bob)).toEqual([{ requestId, deferral: { untilMs: 5_000 } }]);

    // Its time arrives: nobody resumes it, and it goes first, ahead of later builds.
    yield* TestClock.setTime(5_000);
    expect((yield* view()).deferral).toBeUndefined();
    expect(yield* inbox(bob)).toEqual([{ requestId }]);
    expect(yield* requestPause(sql, requestId)).toBeNull();
    yield* drain(5_000);
    expect(started).toEqual(["other", "deferred"]);
    yield* drain(5_000);
    expect(started).toEqual(["other", "deferred", "later"]);
  }).pipe(Effect.provide(Layer.mergeAll(db, roles, access, setup, audit, store, worker)));
});

// Settle closes the request outright and drops its deferral: reopen then resumes the build at the
// next drain, instead of holding it until someone resumes a deferral the owner overruled.
it.effect("drops a request's deferral when it is settled, so reopen resumes its build", () => {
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
    const sql = yield* SqlClient.SqlClient;
    const drain = Effect.flatMap(IntakeOutboxWorker.IntakeOutboxWorker, (outbox) =>
      outbox.drainOnce({ nowMs: 2_000, limit: 1 }),
    );
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(
      thread_id TEXT PRIMARY KEY, project_id TEXT, deleted_at TEXT, payload_json TEXT)`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
      (${requestId},${projectId},NULL,${JSON.stringify({ lineage: { rootThreadId: requestId } })})`;
    yield* enqueue("build", requestId, 1);
    yield* TestClock.setTime(1_000);
    const build = { workItemId: "build" };
    expect(
      (yield* call({ action: "defer_request", revision: 0, reason, mutationId: mutationId() }))
        .status,
    ).toBe(200);
    expect((yield* call({ ...build, action: "settle", revision: 0 })).status).toBe(204);
    expect(yield* requestPause(sql, requestId)).toBe("settled");
    // The deferral ends on the settle's own record, not as a new event.
    const trace = sql<{ ended: string | null }>`SELECT ended_deferral_json AS ended
      FROM factory_intake_settlements WHERE outbox_id='build' ORDER BY revision`;
    const [settledRow] = yield* trace;
    expect(JSON.parse(settledRow!.ended!)).toEqual({ untilMs: null, reason, byActorId: alice });
    expect(
      yield* sql`SELECT COUNT(*) AS n FROM factory_collab_events WHERE request=${requestId}`,
    ).toEqual([{ n: 1 }]);
    expect((yield* call({ ...build, action: "reopen", revision: 1 })).status).toBe(204);
    expect(yield* requestPause(sql, requestId)).toBeNull();
    expect((yield* view()).deferral).toBeUndefined();
    yield* drain;
    expect(started).toEqual(["build"]);
    // Only a settle that ended a deferral carries one.
    expect((yield* trace).map((row) => row.ended)).toEqual([settledRow!.ended, null]);
  }).pipe(Effect.provide(Layer.mergeAll(db, roles, access, setup, audit, store, worker)));
});

it.effect("changes nothing but the request's own record when it is deferred and resumed", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // An approved PR waiting to merge, its gate's wakeup, and a queued build.
    yield* sql`INSERT INTO factory_execution_correlations
      (correlation_id,project_id,request_id,outer_run_id,status,pr_number,pr_decision_id,
       created_at_ms,updated_at_ms)
      VALUES ('corr',${projectId},${requestId},'run-1','pr_opened',7,'decision-1',1,1)`;
    yield* sql`INSERT INTO factory_approval_wakeups
      (wakeup_id,decision_id,correlation_id,interpreted_run_id,gate_id,intent_revision,status,created_at_ms)
      VALUES ('wakeup','decision-1','corr','interp','release',0,'pending',1)`;
    yield* enqueue("queued", requestId, 1);
    yield* sql`INSERT INTO factory_collab_shared(project,request,revision,note,assignee)
      VALUES (${projectId},${requestId},4,'Ship after legal.','bob')`;
    const own = new Set(["factory_collab_shared", "factory_collab_events", "factory_audit_log"]);
    const everythingElse = Effect.gen(function* () {
      const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_schema
        WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`;
      const rows: Record<string, unknown> = {};
      for (const { name } of tables)
        if (!own.has(name)) rows[name] = yield* sql`SELECT * FROM ${sql(name)}`;
      return rows;
    });
    const before = yield* everythingElse;
    expect(
      (yield* call({ action: "defer_request", revision: 4, reason, mutationId: mutationId() }))
        .status,
    ).toBe(200);
    expect(
      (yield* call({ action: "resume_request", revision: 5, mutationId: mutationId() })).status,
    ).toBe(200);
    expect(yield* everythingElse).toEqual(before);
    expect(
      yield* sql`SELECT revision, note, assignee, settled_through, deferred_reason,
        deferred_until_ms, deferred_by, deferred_at_ms FROM factory_collab_shared`,
    ).toEqual([
      {
        revision: 6,
        note: "Ship after legal.",
        assignee: "bob",
        settled_through: null,
        deferred_reason: null,
        deferred_until_ms: null,
        deferred_by: null,
        deferred_at_ms: null,
      },
    ]);
  }).pipe(Effect.provide(Layer.mergeAll(db, roles, access, setup, audit))),
);
