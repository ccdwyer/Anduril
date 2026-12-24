import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  IntakeOutboxId,
  WorkItemId,
  formatIntakeIdempotencyKey,
} from "@t3tools/contracts/factoryIntake";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { runFactoryExecutionMigrations } from "../../execution/ExecutionMigrations.ts";
import { runInterpreterMigrations } from "../../interpreter/InterpreterMigrations.ts";
import { dispatchHash } from "../../execution/DispatchIdentity.ts";
import { makeInProcessWorkflowStarterLayer } from "../IntakeRuntime.ts";
import {
  WorkflowStarterPort,
  WorkflowStarterError,
  makeWorkflowExecutionBridgeLayer,
} from "../../workflows/WorkflowStarterPort.ts";
import { runWorkflowCompositionMigrations } from "../../workflows/WorkflowCompositionMigrations.ts";
import { makeFakeWorkflowStarter } from "../fakes/FakeIntakePorts.ts";
import { IntakeStoreError, IntakeStorePort } from "./IntakeStorePort.ts";
import { runSchedulerMigrations } from "../../fleet/scheduler/SchedulerMigrations.ts";
import { runFleetMigrations } from "../../fleet/registry/FleetMigrations.ts";
import * as WorkerRegistry from "../../fleet/registry/WorkerRegistry.ts";
import { WorkerRegistryPort } from "../../fleet/registry/WorkerRegistryPort.ts";
import { runFactorySteeringMigrations } from "../../steering/SteeringMigrations.ts";
import {
  LOCAL_COORDINATOR_WORKER_ID,
  LOCAL_COORDINATOR_PAUSED,
} from "../../execution/LocalCoordinatorWorker.ts";
import { runIntakeMigrations } from "./IntakeMigrations.ts";
import { IntakeOutboxWorker, layer, layerWith } from "./IntakeOutboxWorker.ts";
import * as IntakeStore from "./IntakeStore.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");

const makeItem = (incidentKey: string, observedAtMs: number, projectId = PROJECT_ALPHA) => ({
  projectId,
  source: "bugsnag",
  incidentKey,
  occurrenceKey: "initial:2026-12-08T00:00:00Z",
  trigger: "first_seen" as const,
  idempotencyKey: formatIntakeIdempotencyKey({
    installationId: TrimmedNonEmptyString.make("inst-crash"),
    projectId,
    source: TrimmedNonEmptyString.make("bugsnag"),
    incidentKey: TrimmedNonEmptyString.make(incidentKey),
    occurrenceKey: TrimmedNonEmptyString.make("initial:2026-12-08T00:00:00Z"),
    trigger: "first_seen",
  }),
  redactedSummary: `Crash ${incidentKey}`,
  sourceRecordUrl: `https://app.bugsnag.com/errors/${incidentKey}`,
  externalPayloadRef: {
    digestSha256: "e".repeat(64),
    redactedFieldCount: 1,
    vendorEventId: TrimmedNonEmptyString.make(`evt-${incidentKey}`),
  },
  severity: "high" as const,
  observedAtMs,
});

const recoveryStore = IntakeStore.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const seedRunningBuilds = Effect.fnUntraced(function* (
  builds: ReadonlyArray<readonly [runId: string, projectId: string, createdAt: number]>,
) {
  yield* runIntakeMigrations();
  yield* runWorkflowCompositionMigrations();
  yield* runInterpreterMigrations();
  yield* runFactoryExecutionMigrations();
  const sql = yield* SqlClient.SqlClient;
  const store = yield* IntakeStorePort;
  yield* sql`CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY,thread_id TEXT,status TEXT,payload_json TEXT,completed_at TEXT)`;
  yield* sql`CREATE TABLE orchestration_v2_effect_outbox(effect_id TEXT PRIMARY KEY,thread_id TEXT,status TEXT)`;
  const enqueue = (id: string, n: number) =>
    store.ingestBatchAtomic({
      projectId: ProjectId.make(id),
      pluginName: "bugsnag",
      nowMs: n,
      items: [makeItem(String(n), n, ProjectId.make(id))],
    });
  for (const [runId, projectId, createdAt] of builds) {
    yield* enqueue(projectId, createdAt);
    const [row] = yield* store.claimPendingOutbox({ nowMs: createdAt + 1, limit: 1 });
    yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
      SELECT ${runId},workflow_name,workflow_version,idempotency_key,project_id,'pending',claimed_at_ms
      FROM factory_intake_outbox WHERE work_item_id=${row!.workItemId}`;
  }
  yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,outer_run_id,interpreted_run_id,status,created_at_ms,updated_at_ms)
    SELECT run_id,project_id,run_id,run_id,run_id,'running',started_at_ms,started_at_ms FROM factory_workflow_starter_runs`;
  yield* sql`INSERT INTO factory_interpreter_runs(run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,
    definition_snapshot_json,input_json,idempotency_key,status,current_node_id,completed_node_ids_json,execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
    SELECT run_id,project_id,workflow_name,version,${"a".repeat(64)},'{}','["build"]','{}','{}',run_id,'running','build','[]','{}',started_at_ms,started_at_ms,started_at_ms FROM factory_workflow_starter_runs`;
  yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,provider_family,model,status,project_id,
    request_id,input_digest,thread_id,turn_id,created_at_ms,updated_at_ms)
    SELECT run_id,run_id,'build','build',run_id||':build','codex','m','dispatched',project_id,run_id,'digest',run_id,run_id,started_at_ms,started_at_ms FROM factory_workflow_starter_runs`;
  yield* sql`INSERT INTO orchestration_v2_projection_runs SELECT turn_id,thread_id,'running','{}',NULL FROM factory_dispatch_outbox`;
  return { sql, store, enqueue };
});

describe("C2-3 IntakeOutboxWorker crash-safety (R20)", () => {
  it.effect("waits for a younger recovered build before collecting an older stale result", () =>
    Effect.gen(function* () {
      const { sql, store, enqueue } = yield* seedRunningBuilds([
        ["old", "a", 1],
        ["young", "a", 59_003],
      ]);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed',completed_at='1970-01-01T00:00:00.100Z' WHERE run_id='old'`;
      yield* sql`UPDATE factory_dispatch_outbox SET status='completed',settled_at_ms=100 WHERE dispatch_id='old'`;
      yield* enqueue("other", 60_005);
      const claim = (nowMs: number) =>
        store.claimPendingOutbox({ nowMs, limit: 1, orphanedBeforeMs: 60_006 });
      assert.strictEqual((yield* claim(60_007))[0]?.projectId, ProjectId.make("other"));
      assert.isEmpty(yield* claim(60_008));
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed',completed_at='1970-01-01T00:01:00.009Z' WHERE run_id='young'`;
      assert.strictEqual((yield* claim(60_010))[0]?.createdAtMs, 1);
    }).pipe(Effect.provide(recoveryStore)),
  );

  it.effect("restores priority after a crash between claiming and reading a finished result", () =>
    Effect.gen(function* () {
      const { sql, store, enqueue } = yield* seedRunningBuilds([["old", "a", 1]]);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed',completed_at='1970-01-01T00:00:00.100Z'`;
      yield* sql`UPDATE factory_dispatch_outbox SET status='completed',settled_at_ms=100`;
      yield* enqueue("a", 3);
      const claim = (nowMs: number, boot: number) =>
        store.claimPendingOutbox({ nowMs, limit: 1, orphanedBeforeMs: boot });
      const [first] = yield* claim(101, 50);
      assert.strictEqual(first?.createdAtMs, 1);
      const expired = yield* IntakeStore.readBuildOccupancy(sql, new Map(), 102, 101);
      assert.isEmpty(expired.collectable, "an expired post-turn claim loses priority");
      const [recovered] = yield* claim(103, 102);
      assert.strictEqual(recovered?.outboxId, first!.outboxId);
      yield* store.markOutboxFailed!({
        outboxId: first!.outboxId,
        expectedClaimedAtMs: 103,
        nowMs: 104,
        message: "Still unconfirmed.",
      });
      assert.strictEqual((yield* claim(106, 105))[0]?.createdAtMs, 3);
    }).pipe(Effect.provide(recoveryStore)),
  );

  it.effect.each([
    { turn: "original", outcome: "completed" },
    { turn: "original", outcome: "interrupted" },
    { turn: "original", outcome: "failed" },
    { turn: "repair", outcome: "completed" },
    { turn: "current process", outcome: "interrupted" },
    { turn: "reservation", outcome: "failed" },
    { turn: "fresh claim", outcome: "completed" },
    { turn: "expired claim", outcome: "completed" },
    { turn: "expired reservation", outcome: "completed" },
  ])(
    "shares slots through two crashes and collects the $turn turn first ($outcome)",
    ({ turn, outcome }) => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      return Effect.gen(function* () {
        const { sql, store, enqueue } = yield* seedRunningBuilds([
          ["a", "a", 1],
          ["b", "b", 1],
          ["c", "c", 1],
        ]);
        const worker = yield* IntakeOutboxWorker;
        for (let n = 3; n < 60; n++) yield* enqueue("a", n);
        yield* enqueue("d", 60);
        const drain = (nowMs: number) =>
          worker.drainOnce({ nowMs, limit: 1, orphanedBeforeMs: 100 });
        assert.strictEqual((yield* drain(101)).claimedCount, 0);
        const occupancy = IntakeStore.readBuildOccupancy(sql, new Map(), 100, 0);
        const message = `factory:${dispatchHash({ dispatchId: "a", correlationId: "a", stepId: "build" })}`;
        yield* sql`UPDATE factory_dispatch_outbox SET status='reserved',thread_id=NULL,turn_id=NULL WHERE dispatch_id='a'`;
        assert.strictEqual((yield* occupancy).running.size, 2, "reservation alone never launched");
        yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id=${message},payload_json=json_object('userMessageId',${message}) WHERE run_id='a'`;
        assert.strictEqual(
          (yield* drain(101)).claimedCount,
          0,
          "accepted before the turn ID was saved",
        );
        if (turn === "reservation") {
          const [last] = yield* sql<{
            outbox_id: string;
          }>`UPDATE factory_intake_outbox SET attempts=5 WHERE project_id='a' AND status='claimed' RETURNING outbox_id`;
          const timeout = yield* store.markOutboxFailed!({
            outboxId: IntakeOutboxId.make(last!.outbox_id),
            expectedClaimedAtMs: 2,
            nowMs: 101,
            message: "Provider acceptance lookup failed.",
          });
          assert.strictEqual(timeout.status, "claimed");
          assert.strictEqual(timeout.attempts, 4);
          assert.strictEqual((yield* drain(101)).claimedCount, 0);
        }
        yield* sql`UPDATE factory_dispatch_outbox SET status='dispatched',thread_id='a',turn_id='a' WHERE dispatch_id='a'`;
        yield* sql`UPDATE orchestration_v2_projection_runs SET thread_id='a',status='queued',payload_json='{"queueHeld":true}' WHERE run_id='a'`;
        assert.strictEqual((yield* occupancy).running.size, 2, "handed back to the held queue");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='running',payload_json='{}' WHERE run_id='a'`;
        yield* sql`INSERT INTO factory_intake_settlements(outbox_id,revision,action,actor_id,at_ms)
          SELECT outbox_id,1,'settle','owner',101 FROM factory_intake_outbox WHERE project_id='b'`;
        assert.isFalse((yield* occupancy).projects.has(ProjectId.make("b")));
        yield* sql`INSERT INTO factory_intake_settlements(outbox_id,revision,action,actor_id,at_ms)
          SELECT outbox_id,2,'reopen','owner',101 FROM factory_intake_outbox WHERE project_id='b'`;
        yield* sql`UPDATE factory_workflow_starter_runs SET status='cancelled' WHERE run_id='c'`;
        assert.isFalse((yield* occupancy).projects.has(ProjectId.make("c")));
        yield* sql`UPDATE factory_workflow_starter_runs SET status='pending' WHERE run_id='c'`;
        if (turn === "repair") {
          yield* sql`UPDATE factory_dispatch_outbox SET status='completed',settled_at_ms=4,turn_id='first' WHERE dispatch_id='a'`;
          yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('first','a','completed','{}','1970-01-01T00:00:00.004Z')`;
          yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,provider_family,model,status,project_id,
            request_id,input_digest,thread_id,turn_id,created_at_ms,updated_at_ms)
            VALUES ('correction','a','build','build','a:build:repair','codex','m','dispatched','a','a','digest','a','a',5,5)`;
          assert.strictEqual((yield* drain(102)).claimedCount, 0);
        }
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='cancelled' WHERE status='running'`;
        yield* sql`INSERT INTO orchestration_v2_effect_outbox SELECT 'effect:restart-continuation:'||run_id,thread_id,'pending' FROM orchestration_v2_projection_runs`;
        assert.strictEqual((yield* drain(102)).claimedCount, 0);
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status='failed'`;
        assert.strictEqual((yield* occupancy).projects.size, 0, "recovery gave up");
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status='succeeded'`;
        const resume = (
          from: string,
          to: string,
          status: string,
        ) => sql`INSERT INTO orchestration_v2_projection_runs
        SELECT ${to},thread_id,${status},json_object('restartContinuationOfRunId',run_id,'userMessageId','message:restart-continuation:'||run_id),NULL
        FROM orchestration_v2_projection_runs WHERE run_id=${from}`;
        yield* resume("a", "a1", "cancelled");
        yield* resume("a1", "a2", "starting");
        yield* resume("b", "b1", "running");
        yield* resume("c", "c1", "running");
        assert.strictEqual((yield* drain(103)).claimedCount, 0);
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id='a2'`;
        if (turn === "current process") {
          yield* sql`UPDATE factory_dispatch_outbox SET created_at_ms=101 WHERE dispatch_id='a'`;
          yield* sql`UPDATE factory_intake_outbox SET last_error='Cancellation is unconfirmed.',claimed_at_ms=102 WHERE project_id='a' AND status='claimed'`;
          assert.strictEqual((yield* drain(104)).claimedCount, 0);
        }
        const { projects } = yield* occupancy;
        const a = ProjectId.make("a");
        const local = new Map([[a, projects.get(a)!]]);
        assert.strictEqual(
          (yield* IntakeStore.readBuildOccupancy(sql, local, 100, 0)).running.size,
          3,
          "the worker reading a recovered receipt counts only once",
        );
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='failed' WHERE run_id='c1'`;
        local.clear();
        local.set(ProjectId.make("other"), WorkItemId.make("live"));
        assert.isEmpty(
          yield* store.claimPendingOutbox({
            nowMs: 104,
            limit: 1,
            activeProjects: local,
            orphanedBeforeMs: 100,
          }),
          "two recovered turns plus one local start fill all places",
        );
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id='c1'`;
        const claim = (nowMs: number) =>
          store.claimPendingOutbox({
            nowMs,
            limit: 1,
            orphanedBeforeMs: 100,
          });
        for (let i = 0; i < 3; i++) {
          const [self] = yield* claim(60_202);
          assert.strictEqual(self?.createdAtMs, 1);
          yield* store.markOutboxFailed!({
            outboxId: self!.outboxId,
            expectedClaimedAtMs: 60_202,
            nowMs: 60_203,
            message: "No terminal receipt yet.",
          });
        }
        assert.strictEqual((yield* drain(60_204)).claimedCount, 0);
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='b1'`;
        assert.strictEqual((yield* drain(60_205)).dispatchedCount, 1);
        assert.deepStrictEqual(
          yield* sql`SELECT project_id FROM factory_intake_outbox WHERE status='dispatched'`,
          [{ project_id: "d" }],
        );
        assert.strictEqual((yield* drain(60_206)).claimedCount, 0);
        yield* sql`UPDATE orchestration_v2_projection_runs SET status=${outcome},completed_at='1970-01-01T00:01:00.206Z' WHERE run_id='a2'`;
        if (turn === "expired reservation") {
          yield* sql`UPDATE factory_dispatch_outbox SET status='reserved',turn_id=NULL WHERE dispatch_id='a'`;
          yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_object('userMessageId',${message}) WHERE run_id='a'`;
        } else if (outcome === "completed") {
          yield* sql`UPDATE factory_dispatch_outbox SET status='completed',settled_at_ms=60207 WHERE turn_id='a'`;
        }
        const finished = yield* occupancy;
        assert.strictEqual(finished.running.size, 1);
        assert.strictEqual(finished.projects.get(a), projects.get(a));
        assert.isEmpty(
          yield* store.claimPendingOutbox({
            nowMs: 60_208,
            limit: 1,
            orphanedBeforeMs: 100,
            reclaimBeforeMs: 60_202,
          }),
          "do not collect twice in one drain",
        );
        assert.isEmpty(
          yield* store.claimPendingOutbox({
            nowMs: 60_208,
            limit: 1,
            orphanedBeforeMs: 100,
            activeProjects: new Map(
              ["one", "two"].map((id) => [ProjectId.make(id), WorkItemId.make(id)]),
            ),
          }),
          "collection can advance the workflow and needs a free slot",
        );
        if (turn === "fresh claim" || turn === "expired claim" || turn === "expired reservation") {
          for (const id of ["e", "f", "g"]) yield* enqueue(id, 60_207);
          const now = turn === "fresh claim" ? 60_208 : 120_208;
          const oneFree = (nowMs: number) =>
            store.claimPendingOutbox({
              nowMs,
              limit: 1,
              orphanedBeforeMs: 100,
              activeProjects: local,
            });
          const [older] = yield* oneFree(now);
          assert.strictEqual(older?.workItemId, projects.get(a), "collect before any new project");
          yield* store.markOutboxFailed!({
            outboxId: older!.outboxId,
            expectedClaimedAtMs: now,
            nowMs: now + 1,
            message: "Still unconfirmed.",
          });
          assert.include(
            ["e", "f", "g"],
            (yield* oneFree(now + 60_001))[0]?.projectId,
            "an unconfirmed read cannot jump the queue again",
          );
          return;
        }
        if (outcome === "failed") {
          const [older] = yield* claim(60_208);
          assert.strictEqual(older?.createdAtMs, 1);
          yield* store.markOutboxFailed!({
            outboxId: older!.outboxId,
            expectedClaimedAtMs: 60_208,
            nowMs: 60_209,
            message: "Still unconfirmed.",
          });
          assert.isFalse((yield* occupancy).projects.has(a));
        } else {
          assert.strictEqual((yield* drain(60_208)).dispatchedCount, 1);
          assert.deepStrictEqual(
            yield* sql`SELECT created_at_ms FROM factory_intake_outbox WHERE project_id='a' AND status='dispatched'`,
            [{ created_at_ms: 1 }],
          );
        }
        assert.strictEqual((yield* drain(60_210)).dispatchedCount, 1);
        assert.deepStrictEqual(
          yield* sql`SELECT created_at_ms FROM factory_intake_outbox WHERE project_id='a' AND status='dispatched' AND created_at_ms>1`,
          [{ created_at_ms: 3 }],
        );
      }).pipe(
        Effect.provide(
          layer.pipe(
            Layer.provideMerge(Layer.mergeAll(IntakeStore.layer, makeFakeWorkflowStarter().layer)),
            Layer.provideMerge(sqlite),
          ),
        ),
      );
    },
  );

  it.effect(
    "keeps live projects exclusive past expiry and fills free slots past a long backlog",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const services = Layer.mergeAll(
        IntakeStore.layerWith({ maxOutboxAttempts: 1, staleClaimTimeoutMs: 100 }),
        WorkerRegistry.layerWith({ signingSecret: "test" }),
        makeFakeWorkflowStarter().layer,
      ).pipe(Layer.provideMerge(sqlite));
      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        yield* runFleetMigrations();
        yield* runSchedulerMigrations();
        yield* runFactorySteeringMigrations();
        const sql = yield* SqlClient.SqlClient;
        const store = yield* IntakeStorePort;
        const starter = yield* WorkflowStarterPort;
        const registry = yield* WorkerRegistryPort;
        yield* registry.enroll({
          workerId: LOCAL_COORDINATOR_WORKER_ID,
          hostName: "fixture",
          os: "linux",
          capabilities: ["headless.build"],
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 2,
        });
        const beta = ProjectId.make("beta");
        const gamma = ProjectId.make("gamma");
        const delta = ProjectId.make("delta");
        const starts: string[] = [];
        const release = yield* Deferred.make<void>();
        const finishAlpha = yield* Deferred.make<void>();
        const entered = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        const third = yield* Deferred.make<void>();
        const worker = yield* IntakeOutboxWorker.pipe(
          Effect.provide(layer),
          Effect.provideService(WorkflowStarterPort, {
            ...starter,
            startWorkflow: Effect.fnUntraced(function* (input) {
              starts.push(input.idempotencyKey);
              if (starts.length <= 3) {
                yield* Deferred.succeed(
                  starts.length === 1 ? entered : starts.length === 2 ? second : third,
                  undefined,
                );
                yield* Deferred.await(input.projectId === PROJECT_ALPHA ? finishAlpha : release);
              }
              if (input.projectId === beta)
                return yield* new WorkflowStarterError({ reason: "cancelled", message: "Stopped" });
              return yield* starter.startWorkflow(input);
            }),
          }),
        );
        const enqueue = (projectId: ProjectId, n: number) =>
          store.ingestBatchAtomic({
            projectId,
            pluginName: "bugsnag",
            items: [makeItem(String(n), n, projectId)],
            advanceCursor: false,
            nowMs: n,
          });
        yield* enqueue(PROJECT_ALPHA, 1);
        const drain = (nowMs: number) => worker.drainOnce({ nowMs, limit: 1, orphanedBeforeMs: 5 });
        const a = yield* Effect.forkChild(drain(10));
        yield* Deferred.await(entered);
        for (let i = 2; i <= 55; i++) yield* enqueue(PROJECT_ALPHA, i);
        yield* enqueue(beta, 56);
        yield* enqueue(gamma, 57);
        yield* enqueue(delta, 58);
        const mode = (
          next: string,
        ) => sql`INSERT INTO factory_steering_control_changes (mode,previous_mode,set_by,role,set_at,reason)
          VALUES (${next},'open','pm','owner','now','drill')`;
        for (const paused of ["freeze", "drain"]) {
          yield* mode(paused);
          assert.strictEqual((yield* drain(200)).claimedCount, 0);
        }
        yield* mode("open");
        yield* sql`INSERT INTO factory_scheduler_slots
          (slot_id,worker_id,pool_kind,occupied_by_request_id,occupied_by_run_id,occupied_by_step_id,occupied_by_project_id,assigned_at_ms)
          VALUES ('scheduled',${LOCAL_COORDINATOR_WORKER_ID},'headless','feature','run','step','another',1)`;
        assert.strictEqual((yield* drain(200)).claimedCount, 0);
        yield* sql`DELETE FROM factory_scheduler_slots WHERE slot_id='scheduled'`;
        const b = yield* Effect.forkChild(drain(201));
        yield* Deferred.await(second);
        assert.strictEqual((yield* drain(202)).claimedCount, 0);
        yield* sql`UPDATE factory_fleet_workers SET headless_slots_total=8`;
        const c = yield* Effect.forkChild(drain(203));
        yield* Deferred.await(third);
        assert.strictEqual((yield* drain(400)).claimedCount, 0);
        assert.deepStrictEqual([...worker.activeProjects.keys()], [PROJECT_ALPHA, beta, gamma]);
        assert.deepStrictEqual(
          yield* sql`SELECT status, attempts FROM factory_intake_outbox WHERE created_at_ms=1`,
          [{ status: "claimed", attempts: 1 }],
        );
        yield* Deferred.succeed(finishAlpha, undefined);
        assert.strictEqual((yield* Fiber.join(a)).dispatchedCount, 1);
        assert.strictEqual((yield* drain(401)).dispatchedCount, 1);
        assert.strictEqual((yield* drain(402)).dispatchedCount, 1);
        yield* Deferred.succeed(release, undefined);
        assert.strictEqual((yield* Fiber.join(b)).failedCount, 1);
        assert.strictEqual((yield* Fiber.join(c)).dispatchedCount, 1);
        assert.deepStrictEqual(
          starts,
          [
            makeItem("1", 1),
            makeItem("56", 56, beta),
            makeItem("57", 57, gamma),
            makeItem("58", 58, delta),
            makeItem("2", 2),
          ].map((i) => i.idempotencyKey),
        );
        assert.strictEqual(worker.activeProjects.size, 0);
        yield* enqueue(gamma, 403);
        yield* enqueue(beta, 404);
        const restarted = yield* IntakeOutboxWorker.pipe(Effect.provide(layer));
        assert.strictEqual(
          (yield* restarted.drainOnce({ nowMs: 405, limit: 1 })).dispatchedCount,
          1,
        );
        assert.deepStrictEqual(
          yield* sql`SELECT project_id FROM factory_intake_outbox WHERE claimed_at_ms=405`,
          [{ project_id: beta }],
        );
      }).pipe(Effect.provide(services));
    },
  );

  it.effect("interrupts both scoped starts on shutdown and recovers their receipts once", () => {
    const fake = makeFakeWorkflowStarter();
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    return Effect.gen(function* () {
      yield* runIntakeMigrations();
      const store = yield* IntakeStorePort;
      const starter = yield* WorkflowStarterPort;
      const started = yield* Deferred.make<void>();
      const worker = yield* IntakeOutboxWorker.pipe(
        Effect.provide(layer),
        Effect.provideService(WorkflowStarterPort, {
          ...starter,
          startWorkflow: Effect.fnUntraced(function* (input) {
            yield* starter.startWorkflow(input);
            if (fake.runsById.size === 2) yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          }),
        }),
      );
      for (const projectId of [PROJECT_ALPHA, ProjectId.make("beta")]) {
        yield* store.ingestBatchAtomic({
          projectId,
          pluginName: "bugsnag",
          items: [makeItem("one", 1, projectId)],
          advanceCursor: false,
          nowMs: 1,
        });
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(worker.drainOnce({ nowMs: 10 }));
          yield* Effect.forkScoped(worker.drainOnce({ nowMs: 10 }));
          yield* Deferred.await(started);
        }),
      );
      assert.strictEqual(worker.activeProjects.size, 0);
      const restarted = yield* IntakeOutboxWorker.pipe(Effect.provide(layer));
      const result = yield* restarted.drainOnce({ nowMs: 100000, orphanedBeforeMs: 50 });
      assert.strictEqual(result.deduplicatedCount, 2);
      assert.strictEqual(result.dispatchedCount, 2);
      assert.strictEqual(fake.runsById.size, 2);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(sqlite, IntakeStore.layer.pipe(Layer.provide(sqlite)), fake.layer),
      ),
    );
  });

  it.effect(
    "does not spend later submissions' admission attempts when the first start crashes",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const fake = makeFakeWorkflowStarter();
      const services = Layer.mergeAll(
        IntakeStore.layerWith({ maxOutboxAttempts: 1, staleClaimTimeoutMs: 100 }).pipe(
          Layer.provide(sqlite),
        ),
        fake.layer,
        sqlite,
      );
      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        const store = yield* IntakeStorePort;
        const starter = yield* WorkflowStarterPort;
        yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "bugsnag",
          items: [makeItem("one", 1), makeItem("two", 2), makeItem("three", 3)],
          advanceCursor: false,
          nowMs: 1,
        });
        let interrupted: string | undefined;
        const crashing = yield* IntakeOutboxWorker.pipe(
          Effect.provide(layer),
          Effect.provideService(WorkflowStarterPort, {
            ...starter,
            startWorkflow: (input) => {
              interrupted = input.idempotencyKey;
              return Effect.interrupt;
            },
          }),
        );
        const crash = yield* Effect.exit(crashing.drainOnce({ nowMs: 10 }));
        assert.strictEqual(crash._tag, "Failure");
        assert.isDefined(interrupted);
        assert.strictEqual(crashing.activeProjects.size, 0);
        const recovered = yield* IntakeOutboxWorker.pipe(Effect.provide(layer));
        const result = yield* recovered.drainOnce({ nowMs: 200 });
        assert.strictEqual(result.dispatchedCount, 2);
        const items = yield* store.listWorkItems({ projectId: PROJECT_ALPHA });
        assert.deepStrictEqual(
          items.filter((item) => !item.workflowRunId).map((item) => item.idempotencyKey),
          [interrupted],
        );
      }).pipe(Effect.provide(services));
    },
  );

  it.effect("holds a build queued while this server is paused, then starts it after Resume", () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    return Effect.gen(function* () {
      yield* runIntakeMigrations();
      yield* runWorkflowCompositionMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* IntakeStorePort;
      yield* store.ingestBatchAtomic({
        projectId: PROJECT_ALPHA,
        pluginName: "bugsnag",
        items: [makeItem("paused", 1)],
        advanceCursor: false,
        nowMs: 1,
      });
      // Five claims used to exhaust the attempts and fail the build while Factory was paused.
      for (let round = 0; round < 6; round++) {
        const nowMs = 1_000 * (round + 1);
        const [claim] = yield* store.claimPendingOutbox({ nowMs, limit: 1 });
        assert.isDefined(claim, `round ${round} reclaims the held build`);
        yield* sql`INSERT OR REPLACE INTO factory_workflow_starter_runs
          (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms,error_message)
          SELECT 'paused',workflow_name,workflow_version,idempotency_key,project_id,'pending',${nowMs},${LOCAL_COORDINATOR_PAUSED}
          FROM factory_intake_outbox`;
        const row = yield* store.markOutboxFailed!({
          outboxId: claim!.outboxId,
          expectedClaimedAtMs: nowMs,
          nowMs: nowMs + 1,
          message: LOCAL_COORDINATOR_PAUSED,
        });
        assert.notStrictEqual(row.status, "failed");
        assert.isAtMost(row.attempts, 1);
      }
      // Resume: the next claim starts the same build with no click.
      yield* sql`UPDATE factory_workflow_starter_runs SET error_message=NULL`;
      const [resumed] = yield* store.claimPendingOutbox({ nowMs: 10_000, limit: 1 });
      assert.isDefined(resumed);
    }).pipe(
      Effect.provide(
        IntakeStore.layerWith({ maxOutboxAttempts: 2, staleClaimTimeoutMs: 100 }).pipe(
          Layer.provideMerge(sqlite),
        ),
      ),
    );
  });

  it.effect("retries a store error once but never a lost lease", () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const fake = makeFakeWorkflowStarter();
    return Effect.gen(function* () {
      yield* runIntakeMigrations();
      const store = yield* IntakeStorePort;
      const batch = yield* store.ingestBatchAtomic({
        projectId: PROJECT_ALPHA,
        pluginName: "bugsnag",
        items: [makeItem("transient", 1), makeItem("lost", 2)],
        advanceCursor: false,
        nextCursorToken: null,
      });
      let writes = 0;
      let conflicts = 0;
      const worker = yield* IntakeOutboxWorker.pipe(
        Effect.provide(
          layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                fake.layer,
                Layer.succeed(IntakeStorePort, {
                  ...store,
                  markOutboxDispatched: (input) =>
                    Effect.suspend(() => {
                      if (input.outboxId === batch.outboxIds[1]) {
                        conflicts++;
                        return Effect.fail(
                          new IntakeStoreError({ reason: "conflict", message: "lease lost" }),
                        );
                      }
                      writes++;
                      return writes === 1
                        ? Effect.fail(new IntakeStoreError({ reason: "store", message: "busy" }))
                        : store.markOutboxDispatched(input);
                    }),
                }),
              ),
            ),
          ),
        ),
      );
      const result = yield* worker.drainOnce();
      assert.strictEqual(writes, 2);
      assert.strictEqual(conflicts, 1);
      assert.strictEqual(result.dispatchedCount, 1);
      assert.strictEqual(result.failedCount, 1);
      assert.strictEqual(result.failures[0]?.outboxId, batch.outboxIds[1]);
      assert.strictEqual(fake.runsById.size, 2);
    }).pipe(Effect.provide(IntakeStore.layer.pipe(Layer.provideMerge(sqlite))));
  });

  it.effect(
    "never acknowledges a chat through missing storage, an offline bridge or a broken pin binding",
    () => {
      const services = Layer.mergeAll(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        makeWorkflowExecutionBridgeLayer(),
      );
      return Effect.gen(function* () {
        const starter = yield* WorkflowStarterPort;
        const input = {
          projectId: PROJECT_ALPHA,
          workflowName: "factory.intake.triage",
          version: 1,
          idempotencyKey: "queued",
          input: {
            source: "manual",
            requestId: "chat",
            pmThreadId: "chat",
            defaultWorkflowSha: "a".repeat(64),
            defaultWorkflowVersion: 1,
          },
        };
        assert.match((yield* Effect.flip(starter.startWorkflow(input))).message, /storage/);
        yield* runWorkflowCompositionMigrations();
        for (let attempt = 0; attempt < 2; attempt++) {
          assert.strictEqual((yield* Effect.flip(starter.startWorkflow(input))).reason, "engine");
        }
        const broken = {
          ...input,
          idempotencyKey: "broken",
          input: { ...input.input, pmThreadId: " " },
        };
        assert.strictEqual(
          (yield* Effect.flip(starter.startWorkflow(broken))).reason,
          "invalid_input",
        );
        const restarted = yield* WorkflowStarterPort.pipe(
          Effect.provide(makeInProcessWorkflowStarterLayer()),
        );
        assert.strictEqual(
          (yield* Effect.flip(restarted.startWorkflow({ ...input, idempotencyKey: "broken" })))
            .reason,
          "invalid_input",
        );
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          (yield* sql<{
            status: string;
          }>`SELECT status FROM factory_workflow_starter_runs ORDER BY idempotency_key`).map(
            (row) => row.status,
          ),
          ["failed", "pending"],
        );
      }).pipe(
        Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))),
      );
    },
  );

  it.effect.each(["store", "conflict"] as const)(
    "continues the batch after a %s error recording a terminal refusal",
    (reason) => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const fake = makeFakeWorkflowStarter();
      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        const store = yield* IntakeStorePort;
        const starter = yield* WorkflowStarterPort;
        const batch = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "bugsnag",
          items: [makeItem("blocked", 1), makeItem("healthy", 2)],
          advanceCursor: false,
          nextCursorToken: null,
        });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE factory_intake_outbox SET created_at_ms=1 WHERE outbox_id=${batch.outboxIds[0]!}`;
        let nowMs = 10;
        let writes = 0;
        let refused = 0;
        const worker = yield* IntakeOutboxWorker.pipe(
          Effect.provide(
            layerWith({ now: () => nowMs }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(IntakeStorePort, {
                    ...store,
                    markOutboxFailed: (input) =>
                      Effect.suspend(() => {
                        writes++;
                        return writes === 1
                          ? Effect.fail(new IntakeStoreError({ reason, message: "write failed" }))
                          : store.markOutboxFailed!(input);
                      }),
                  }),
                  Layer.succeed(WorkflowStarterPort, {
                    ...starter,
                    startWorkflow: (input) => {
                      if (!input.idempotencyKey.includes("blocked"))
                        return starter.startWorkflow(input);
                      refused++;
                      nowMs += 65_000;
                      return Effect.fail(
                        new WorkflowStarterError({ reason: "invalid_input", message: "refused" }),
                      );
                    },
                  }),
                ),
              ),
            ),
          ),
        );
        const result = yield* worker.drainOnce();
        assert.strictEqual(result.claimedCount, 2);
        assert.strictEqual(result.dispatchedCount, 1);
        assert.strictEqual(fake.runsById.size, 1);
        if (reason === "store") {
          yield* worker.drainOnce();
          assert.strictEqual(refused, 1);
          const [row] = yield* sql`SELECT status, updated_at_ms FROM factory_intake_outbox
            WHERE outbox_id=${batch.outboxIds[0]!}`;
          assert.deepInclude(row, { status: "failed", updated_at_ms: nowMs });
        }
        assert.strictEqual(
          result.failures[0]?.stage,
          reason === "store" ? "start_workflow" : "mark_failed",
        );
        assert.strictEqual(writes, reason === "store" ? 2 : 1);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(sqlite, IntakeStore.layer.pipe(Layer.provide(sqlite)), fake.layer),
        ),
      );
    },
  );

  it.effect(
    "guarantees strictly 1 work item and 1 workflow run across crash-before-commit, crash-after-commit-before-start, and crash-after-start-before-ack",
    () => {
      let nowMs = 1_700_000_000_000;
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const starter = makeFakeWorkflowStarter({ clock: { now: () => nowMs } });
      const storeLayer = IntakeStore.layerWith({
        now: () => nowMs,
        staleClaimTimeoutMs: 10_000,
      }).pipe(Layer.provide(sqlite));
      const workerLayer = layerWith({ now: () => nowMs }).pipe(
        Layer.provide(Layer.mergeAll(storeLayer, starter.layer)),
      );
      const envLayer = Layer.mergeAll(sqlite, storeLayer, starter.layer, workerLayer);

      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        const sql = yield* SqlClient.SqlClient;
        const store = yield* IntakeStorePort;
        const worker = yield* IntakeOutboxWorker;

        // Scenario 1: Crash before commit (atomic rollback inside BEGIN IMMEDIATE).
        // Simulate a mid-transaction crash via a temporary SQLite trigger aborting the outbox insert.
        yield* sql`
          CREATE TEMP TRIGGER fail_before_commit_once
          BEFORE INSERT ON factory_intake_outbox
          WHEN NEW.project_id = 'project-alpha'
          BEGIN
            SELECT RAISE(ABORT, 'simulated_crash_before_commit');
          END
        `;
        const crashedCommit = yield* store
          .ingestBatchAtomic({
            projectId: PROJECT_ALPHA,
            pluginName: "factory.intake.bugsnag",
            items: [makeItem("ERR-BEFORE-COMMIT", nowMs)],
            nextCursorToken: "cur-1",
            advanceCursor: true,
          })
          .pipe(Effect.flip);
        assert.strictEqual(crashedCommit.reason, "store");

        // Nothing committed: 0 work items, 0 outbox rows, 0 cursor advancement.
        assert.strictEqual((yield* store.listWorkItems({ projectId: PROJECT_ALPHA })).length, 0);
        assert.isTrue(
          Option.isNone(yield* store.getCursor(PROJECT_ALPHA, "factory.intake.bugsnag")),
        );
        yield* sql`DROP TRIGGER temp.fail_before_commit_once`;

        // Replay delivery after restart -> strictly 1 work item and 1 workflow run.
        const recovered1 = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          items: [makeItem("ERR-BEFORE-COMMIT", nowMs)],
          nextCursorToken: "cur-1",
          advanceCursor: true,
        });
        assert.strictEqual(recovered1.createdCount, 1);
        const drain1 = yield* worker.drainOnce();
        assert.strictEqual(drain1.dispatchedCount, 1);
        assert.strictEqual(drain1.deduplicatedCount, 0);
        assert.strictEqual(starter.runsById.size, 1);

        // Scenario 2: Crash after commit, before WorkflowStarter.startWorkflow.
        nowMs += 1_000;
        const committed2 = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          items: [makeItem("ERR-AFTER-COMMIT", nowMs)],
          nextCursorToken: "cur-2",
          advanceCursor: true,
        });
        assert.strictEqual(committed2.createdCount, 1);
        // Simulate restart & duplicate connector delivery BEFORE the outbox worker has run.
        nowMs += 1_000;
        const replayBeforeStart = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          items: [makeItem("ERR-AFTER-COMMIT", nowMs)],
          nextCursorToken: "cur-2",
          advanceCursor: true,
        });
        assert.strictEqual(replayBeforeStart.createdCount, 0);
        assert.strictEqual(replayBeforeStart.deduplicatedCount, 1);
        assert.strictEqual(replayBeforeStart.outboxIds.length, 0);

        // Now worker boots after restart and drains outbox -> strictly 1 workflow run for ERR-AFTER-COMMIT.
        const drain2 = yield* worker.drainOnce();
        assert.strictEqual(drain2.claimedCount, 1);
        assert.strictEqual(drain2.dispatchedCount, 1);
        assert.strictEqual(starter.runsById.size, 2);

        // Scenario 3: Crash after WorkflowStarter.startWorkflow, before markOutboxDispatched ack.
        nowMs += 1_000;
        const committed3 = yield* store.ingestBatchAtomic({
          projectId: PROJECT_ALPHA,
          pluginName: "factory.intake.bugsnag",
          items: [makeItem("ERR-AFTER-START", nowMs)],
          nextCursorToken: "cur-3",
          advanceCursor: true,
        });
        assert.strictEqual(committed3.createdCount, 1);

        // Wrap store so markOutboxDispatched fails once (simulating crash right after startWorkflow).
        const crashingAckStore: IntakeStorePort["Service"] = {
          ...store,
          markOutboxDispatched: () =>
            Effect.fail(
              new IntakeStoreError({
                reason: "store",
                message: "simulated_crash_before_ack",
              }),
            ),
        };
        const crashingWorkerLayer = layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(IntakeStorePort, IntakeStorePort.of(crashingAckStore)),
              starter.layer,
            ),
          ),
        );

        const partialDrain = yield* Effect.gen(function* () {
          const crashWorker = yield* IntakeOutboxWorker;
          return yield* crashWorker.drainOnce({ nowMs });
        }).pipe(Effect.provide(crashingWorkerLayer));

        assert.strictEqual(partialDrain.claimedCount, 1);
        assert.strictEqual(partialDrain.dispatchedCount, 0);
        assert.strictEqual(partialDrain.failedCount, 1);
        assert.strictEqual(partialDrain.failures[0]!.stage, "mark_dispatched");
        // Workflow run WAS started before crash (total 3 runs across all 3 incidents).
        assert.strictEqual(starter.runsById.size, 3);

        // After restart and stale-claim expiry, healthy worker reclaims the row, calls startWorkflow
        // with the exact N11 idempotencyKey -> upstream deduplicates (still strictly 3 runs total!)
        // and marks outbox + workItem dispatched cleanly.
        nowMs += 15_000;
        const recovered3 = yield* worker.drainOnce();
        assert.strictEqual(recovered3.claimedCount, 1);
        assert.strictEqual(recovered3.dispatchedCount, 1);
        assert.strictEqual(recovered3.deduplicatedCount, 1);
        assert.strictEqual(recovered3.failedCount, 0);
        assert.strictEqual(starter.runsById.size, 3);

        const allItems = yield* store.listWorkItems({ projectId: PROJECT_ALPHA });
        assert.strictEqual(allItems.length, 3);
        for (const item of allItems) {
          assert.isNotNull(item.workflowRunId);
        }

        const item3Opt = yield* store.getWorkItem(committed3.workItems[0]!.workItemId);
        assert.isTrue(Option.isSome(item3Opt));
        assert.strictEqual(
          Option.getOrThrow(item3Opt).workflowRunId,
          recovered3.dispatchedRunIds[0],
        );
      }).pipe(Effect.provide(envLayer));
    },
  );
});
