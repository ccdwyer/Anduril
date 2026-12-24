import { assert, describe, it } from "@effect/vitest";
import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import {
  makeFakeLeaseStore,
  makeFakeProjectRoleStore,
  makeFakeScheduler,
  makeFakeWorkerRegistry,
} from "../fleet/fakes/FakeFleetPorts.ts";
import { LeasePort, LeasePortError } from "../fleet/leases/LeasePort.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { SchedulerPort } from "../fleet/scheduler/SchedulerPort.ts";
import { makeFakeWorkflowStarter } from "../intake/fakes/FakeIntakePorts.ts";
import type { C2RpcSession } from "../intake/IntakeGateways.ts";
import { WorkflowCompositionPort } from "./WorkflowCompositionPort.ts";
import { WorkflowStarterError, WorkflowStarterPort } from "./WorkflowStarterPort.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import {
  PILOT_WORKFLOW_DEFINITIONS,
  PILOT_WORKFLOW_SUMMARIES,
  getPilotWorkflowDefinition,
} from "./PilotWorkflows.ts";
import { runWorkflowCompositionMigrations } from "./WorkflowCompositionMigrations.ts";
import * as WorkflowCompositionService from "./WorkflowCompositionService.ts";
import * as WorkflowResourceManager from "./WorkflowResourceManager.ts";
import { WorkflowSendTask } from "./WorkflowSendTask.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const PROJECT_BETA = ProjectId.make("project-beta");

const ALICE_SESSION: C2RpcSession = {
  subject: "pm:alice",
  scopes: ["orchestration:read", "orchestration:operate"],
};

const BOB_SESSION: C2RpcSession = {
  subject: "pm:bob",
  scopes: ["orchestration:read", "orchestration:operate"],
};

const MCP_SESSION: C2RpcSession = {
  subject: MCP_CLIENT_SUBJECT,
  scopes: ["orchestration:read"],
};

const makeEnv = (overrides: Partial<WorkflowStarterPort["Service"]> = {}) => {
  const registry = makeFakeWorkerRegistry();
  const leaseStore = makeFakeLeaseStore({ workerRegistry: registry });
  const scheduler = makeFakeScheduler({ workerRegistry: registry });
  const fakeStarter = makeFakeWorkflowStarter();
  const roles = makeFakeProjectRoleStore();

  const layer = WorkflowCompositionService.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(
        WorkflowStarterPort,
        WorkflowStarterPort.of({ ...fakeStarter.service, ...overrides }),
      ),
    ),
    Layer.provideMerge(Layer.succeed(SchedulerPort, SchedulerPort.of(scheduler.service))),
    Layer.provideMerge(Layer.succeed(LeasePort, LeasePort.of(leaseStore.service))),
    Layer.provideMerge(Layer.succeed(ProjectRolePort, ProjectRolePort.of(roles.service))),
    Layer.provideMerge(Layer.effectDiscard(runWorkflowCompositionMigrations())),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

  return { registry, leaseStore, scheduler, fakeStarter, roles, layer };
};

describe("WorkflowCompositionService & WorkflowCompositionRpc", () => {
  it.effect.each([
    "timeout",
    "timeout with active starter",
    "parent interruption",
    "version mismatch",
    "running reply",
  ] as const)("keeps child resources until the starter confirms a stop after %s", (cause) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<FactoryRunId>();
      const respond = yield* Deferred.make<void>();
      let stops = 0;
      const env = makeEnv({
        invokeChildWorkflow: ({ childRunId }) =>
          Effect.gen(function* () {
            const runId =
              cause === "version mismatch" || cause === "running reply"
                ? FactoryRunId.make("starter-child")
                : childRunId!;
            yield* Deferred.succeed(started, runId);
            yield* Deferred.await(respond);
            return {
              runId,
              version: cause === "version mismatch" ? 2 : 1,
              status: "running" as const,
              output: null,
            };
          }),
        getRunStatus: (runId) =>
          cause === "timeout with active starter" && stops === 1
            ? Effect.succeedSome({
                runId,
                workflowName: "web-preview",
                version: 1,
                status: "running" as const,
                startedAtMs: 0,
                endedAtMs: null,
              })
            : Effect.succeedNone,
        cancelRun: () =>
          Effect.suspend(() =>
            ++stops === 1 && cause !== "running reply" && cause !== "timeout with active starter"
              ? Effect.fail(new WorkflowStarterError({ reason: "engine", message: "offline" }))
              : Effect.void,
          ),
      });
      yield* Effect.gen(function* () {
        const port = yield* WorkflowCompositionPort;
        const resources = yield* WorkflowResourceManager.WorkflowResourceManager;
        const parentRunId = FactoryRunId.make("root:preview");
        const fiber = yield* Effect.forkChild(
          port.callChild({
            parentRunId,
            parentStepId: FactoryStepId.make("step:handoff"),
            projectId: PROJECT_ALPHA,
            child: { workflowName: "web-preview", version: 1 },
            input: {},
            timeoutMs: 1000,
            slotHandoff: "none",
            slotId: null,
          }),
        );
        const child = yield* Deferred.await(started);
        yield* resources.registerHold(child, { holdId: "preview", kind: "resource" });
        if (cause.startsWith("timeout")) yield* TestClock.adjust(1001);
        else if (cause === "parent interruption") yield* Fiber.interrupt(fiber);
        else yield* Deferred.succeed(respond, undefined);
        assert.isTrue(Exit.isFailure(yield* Fiber.await(fiber)));
        const [before] = yield* port.getCompositionTree(parentRunId);
        const held = (yield* resources.inspectActiveResources()).activeHolds.length;
        const retry = yield* port.cancelRunCascade(before!.runId, "retry");
        const [after] = yield* port.getCompositionTree(parentRunId);
        assert.deepStrictEqual(
          [before?.status, held, stops, retry.cancelledRunIds, after?.status],
          ["running", 1, cause === "running reply" ? 1 : 2, [child], "cancelled"],
        );
        assert.isEmpty((yield* resources.inspectActiveResources()).activeHolds);
      }).pipe(Effect.provide(env.layer));
    }),
  );

  it.effect("requires a live status for active edges and keeps terminal receipts readable", () => {
    const env = makeEnv();
    return Effect.gen(function* () {
      const port = yield* WorkflowCompositionPort;
      const tasks = yield* WorkflowSendTask;
      const parentRunId = FactoryRunId.make("root:preview");
      const task = yield* port.sendTask({
        parentRunId,
        parentStepId: FactoryStepId.make("step:handoff"),
        projectId: PROJECT_ALPHA,
        target: { workflowName: "web-preview", version: 1 },
        correlationId: "feature",
        dedupKey: "preview",
        input: {},
        budget: { maxTurns: 3 },
        cancellationPolicy: "cancel_with_parent",
      });
      const read = Effect.flatMap(WorkflowCompositionPort, (service) =>
        service.getCompositionTree(parentRunId),
      ).pipe(
        Effect.provide(Layer.fresh(WorkflowCompositionService.layerWorkflowCompositionPort)),
        Effect.provideService(WorkflowStarterPort, {
          ...env.fakeStarter.service,
          getRunStatus: () =>
            Effect.fail(new WorkflowStarterError({ reason: "engine", message: "offline" })),
        }),
        Effect.match({
          onFailure: (error) => error.reason,
          onSuccess: (nodes) => nodes[0]?.status,
        }),
      );
      const active = yield* read;
      yield* tasks.completeTask(task.childRunId);
      assert.deepStrictEqual([active, yield* read], ["store", "completed"]);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect.each(["read", "cancel"] as const)(
    "drops global operator access revoked during a workflow %s",
    (action) => {
      const env = makeEnv();
      const operator = {
        subject: "operator",
        actorId: SteeringAuthorId.make("operator"),
        displayName: "Operator",
      };
      env.roles.registerPrincipal({ ...operator, globalOperator: true });
      return Effect.gen(function* () {
        const rootRunId = FactoryRunId.make("root:review");
        const port = yield* WorkflowCompositionPort;
        const child = yield* port.sendTask({
          parentRunId: rootRunId,
          parentStepId: FactoryStepId.make("step:handoff"),
          projectId: PROJECT_ALPHA,
          target: { workflowName: "web-preview", version: 1 },
          correlationId: "feature",
          dedupKey: "preview",
          input: {},
          budget: { maxTurns: 3 },
          cancellationPolicy: "cancel_with_parent",
        });
        const session = { ...ALICE_SESSION, subject: operator.subject };
        const rpc = yield* WorkflowCompositionService.WorkflowCompositionRpc;
        assert.lengthOf((yield* rpc.getCompositionTree({ rootRunId }, session)).nodes, 1);
        const result = yield* Effect.gen(function* () {
          const scoped = yield* WorkflowCompositionService.WorkflowCompositionRpc;
          if (action === "read") yield* scoped.getCompositionTree({ rootRunId }, session);
          else yield* scoped.cancelNode({ runId: child.childRunId, reason: "stop" }, session);
        }).pipe(
          Effect.provide(Layer.fresh(WorkflowCompositionService.layerWorkflowCompositionRpc)),
          Effect.provideService(ProjectRolePort, {
            ...env.roles.service,
            resolveActor: (caller) =>
              env.roles.service
                .resolveActor(caller)
                .pipe(
                  Effect.tap(() =>
                    Effect.sync(() =>
                      env.roles.registerPrincipal({ ...operator, globalOperator: false }),
                    ),
                  ),
                ),
          }),
          Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "allowed" }),
        );
        assert.strictEqual(result, "not_permitted");
        assert.strictEqual(env.fakeStarter.runsById.get(child.childRunId)?.status, "running");
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "stops sibling calls and repairs missed call and task cancellation receipts on retry",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const port = yield* WorkflowCompositionPort;
        const parent = FactoryRunId.make("root:checkout");
        yield* env.fakeStarter.service.startWorkflow({
          runId: parent,
          workflowName: "checkout",
          projectId: PROJECT_ALPHA,
          idempotencyKey: "checkout",
          input: {},
        });
        for (const [index, name] of ["build", "check"].entries()) {
          const { runId } = yield* env.fakeStarter.service.startWorkflow({
            workflowName: name,
            projectId: PROJECT_ALPHA,
            idempotencyKey: name,
            input: {},
          });
          yield* sql`INSERT INTO factory_workflow_calls (
          edge_id,parent_run_id,parent_step_id,project_id,child_run_id,child_workflow_name,
          child_version,idempotency_key,input_json,timeout_ms,slot_handoff,status,started_at_ms)
          VALUES (${name},${parent},${name},${PROJECT_ALPHA},${runId},${name},
            1,${name},'{}',1000,'none','running',${index})`;
        }
        const tasks = yield* WorkflowSendTask;
        yield* tasks.sendTask({
          parentRunId: parent,
          parentStepId: FactoryStepId.make("step:publish"),
          projectId: PROJECT_ALPHA,
          target: { workflowName: "publish", version: 1 },
          correlationId: "feature",
          dedupKey: "publish",
          input: {},
          budget: { maxTurns: 3 },
          cancellationPolicy: "cancel_with_parent",
        });
        yield* sql`CREATE TRIGGER interrupt_task BEFORE UPDATE ON factory_workflow_detached_tasks
        BEGIN SELECT RAISE(ABORT, 'offline'); END`;
        yield* sql`CREATE TRIGGER interrupt_receipt BEFORE UPDATE ON factory_workflow_calls
        WHEN OLD.edge_id='build' BEGIN SELECT RAISE(ABORT, 'offline'); END`;
        const stop = port.cancelRunCascade(parent, "stop");
        assert.strictEqual((yield* Effect.flip(stop)).reason, "store");
        assert.deepStrictEqual(
          [...env.fakeStarter.runsById.values()].map((run) => run.status),
          ["cancelled", "cancelled", "cancelled", "cancelled"],
        );
        yield* sql`DROP TRIGGER interrupt_receipt`;
        yield* sql`DROP TRIGGER interrupt_task`;
        assert.isEmpty((yield* stop).cancelledRunIds);
        assert.strictEqual((yield* tasks.listTasksForParent(parent))[0]?.status, "cancelled");
        assert.isEmpty(
          yield* sql`SELECT edge_id FROM factory_workflow_calls WHERE status!='cancelled'`,
        );
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("prevents new linked work while a child stop is unconfirmed", () => {
    let delayed: FactoryRunId | undefined;
    const env: ReturnType<typeof makeEnv> = makeEnv({
      cancelRun: (id, reason) =>
        id === delayed ? Effect.void : env.fakeStarter.service.cancelRun(id, reason),
    });
    return Effect.gen(function* () {
      const port = yield* WorkflowCompositionPort;
      const parent = yield* env.fakeStarter.service.startWorkflow({
        workflowName: "checkout",
        projectId: PROJECT_ALPHA,
        idempotencyKey: "checkout",
        input: {},
      });
      const send = (parentRunId: FactoryRunId, name: string) =>
        port.sendTask({
          parentRunId,
          parentStepId: FactoryStepId.make("step:" + name),
          projectId: PROJECT_ALPHA,
          target: { workflowName: name, version: 1 },
          correlationId: "checkout",
          dedupKey: name,
          input: {},
          budget: { maxTurns: 3 },
          cancellationPolicy: name === "audit" ? "independent" : "cancel_with_parent",
        });
      const build = yield* send(parent.runId, "build");
      const audit = yield* send(parent.runId, "audit");
      delayed = build.childRunId;
      assert.strictEqual(
        (yield* Effect.flip(port.cancelRunCascade(parent.runId, "stop"))).reason,
        "store",
      );
      assert.isFalse((yield* send(audit.childRunId, "report")).deduplicated);
      const verify = yield* Effect.result(send(build.childRunId, "verify"));
      assert.strictEqual(
        verify._tag === "Failure" ? verify.failure.reason : "started",
        "cancelled",
      );
      assert.isEmpty(yield* port.getCompositionTree(build.childRunId));
    }).pipe(Effect.provide(env.layer));
  });

  it.effect.each(["parent", "cascade", "parent cleanup", "cascade cleanup"] as const)(
    "stops the other linked tasks after a %s failure",
    (via) => {
      let blocked: FactoryRunId | undefined;
      const env: ReturnType<typeof makeEnv> = makeEnv({
        cancelRun: (id, reason) =>
          id === blocked ? Effect.void : env.fakeStarter.service.cancelRun(id, reason),
      });
      return Effect.gen(function* () {
        const tasks = yield* WorkflowSendTask;
        const port = yield* WorkflowCompositionPort;
        const parent = FactoryRunId.make("root:checkout");
        for (const name of ["build", "check", "independent"]) {
          yield* tasks.sendTask({
            parentRunId: parent,
            parentStepId: FactoryStepId.make("step:" + name),
            projectId: PROJECT_ALPHA,
            target: { workflowName: name, version: 1 },
            correlationId: "feature",
            dedupKey: name,
            input: {},
            budget: { maxTurns: 3 },
            cancellationPolicy: name === "independent" ? "independent" : "cancel_with_parent",
          });
        }
        const rows = yield* tasks.listTasksForParent(parent);
        const [first, sibling] = rows.filter(
          (row) => row.cancellationPolicy === "cancel_with_parent",
        );
        const independent = rows.find((row) => row.cancellationPolicy === "independent")!;
        const cleanup = via.endsWith("cleanup");
        if (cleanup) yield* tasks.cancelTask(first!.childRunId, "already stopped");
        else blocked = first!.childRunId;
        const offline = cleanup
          ? vi
              .spyOn(env.leaseStore.service, "listLeases")
              .mockReturnValue(
                Effect.fail(new LeasePortError({ reason: "store", message: "offline" })),
              )
          : undefined;
        const stop = via.startsWith("parent")
          ? tasks.handleParentCancelled(parent, "stop")
          : port.cancelRunCascade(parent, "stop");
        assert.strictEqual((yield* Effect.flip(stop)).reason, "store");
        offline?.mockRestore();
        assert.strictEqual(
          env.fakeStarter.runsById.get(first!.childRunId)?.status,
          cleanup ? "cancelled" : "running",
        );
        assert.strictEqual(env.fakeStarter.runsById.get(sibling!.childRunId)?.status, "cancelled");
        blocked = undefined;
        const retried = yield* stop;
        assert.strictEqual(retried.cancelledRunIds.includes(first!.childRunId), !cleanup);
        assert.isFalse(retried.cancelledRunIds.includes(sibling!.childRunId));
        assert.strictEqual(env.fakeStarter.runsById.get(independent.childRunId)?.status, "running");
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect.each(["parent", "cascade"] as const)(
    "keeps resources during a %s retry with the starter still running",
    (via) => {
      let stop: WorkflowStarterPort["Service"]["cancelRun"] = () => Effect.void;
      const env = makeEnv({ cancelRun: (id, reason) => stop(id, reason) });
      return Effect.gen(function* () {
        const tasks = yield* WorkflowSendTask;
        const parentRunId = FactoryRunId.make("root");
        const task = yield* tasks.sendTask({
          parentRunId,
          parentStepId: FactoryStepId.make("step:handoff"),
          projectId: PROJECT_ALPHA,
          target: { workflowName: "build", version: 1 },
          correlationId: "feature",
          dedupKey: "build",
          input: {},
          budget: { maxTurns: 3 },
          cancellationPolicy: "cancel_with_parent",
        });
        const resources = yield* WorkflowResourceManager.WorkflowResourceManager;
        let released = false;
        yield* resources.registerHold(task.childRunId, {
          holdId: "build-hold",
          kind: "resource",
          release: () =>
            Effect.sync(() => {
              released = true;
            }),
        });
        const stopped = yield* Effect.result(tasks.handleParentCancelled(parentRunId, "stop"));
        assert.strictEqual(stopped._tag, "Failure");
        assert.isFalse(released);
        assert.strictEqual(
          Option.getOrThrow(yield* tasks.getTaskByRunId(task.childRunId)).status,
          "running",
        );
        assert.strictEqual(
          (yield* Effect.flip(tasks.recordBudgetUsage(task.childRunId, { turns: 4 }))).reason,
          "store",
        );
        const port = yield* WorkflowCompositionPort;
        const cancel =
          via === "parent"
            ? tasks.handleParentCancelled(parentRunId, "retry")
            : port.cancelRunCascade(task.childRunId, "retry");
        const retry = yield* Effect.result(cancel);
        assert.isFalse(released, "A budget record is not confirmation that the child stopped");
        assert.strictEqual(retry._tag, "Failure");
        const [live] = yield* port.getCompositionTree(parentRunId);
        assert.deepStrictEqual([live?.status, live?.endedAtMs], ["running", null]);
        stop = env.fakeStarter.service.cancelRun;
        assert.deepStrictEqual((yield* cancel).cancelledRunIds, [task.childRunId]);
        assert.isTrue(released);
        assert.deepStrictEqual((yield* cancel).cancelledRunIds, []);
        const [finished] = yield* port.getCompositionTree(parentRunId);
        assert.strictEqual(finished?.status, "failed");
        assert.isNotNull(finished?.endedAtMs);
        assert.strictEqual(
          Option.getOrThrow(yield* tasks.getTaskByRunId(task.childRunId)).status,
          "failed",
        );
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect.each(["task", "starter", "starter at stop"] as const)(
    "preserves a descendant whose %s finishes while its parent is being cancelled",
    (finished) => {
      const env = makeEnv({
        cancelRun: (id, reason) =>
          Effect.suspend(() => {
            const runs = env.fakeStarter.runsById;
            const run = runs.get(id);
            if (finished === "starter at stop" && run?.workflowName === "verify")
              runs.set(id, { ...run, status: "completed", endedAtMs: 1000 });
            return env.fakeStarter.service.cancelRun(id, reason);
          }),
      });
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const port = yield* WorkflowCompositionPort;
        const send = (parentRunId: FactoryRunId, name: string) =>
          port.sendTask({
            parentRunId,
            parentStepId: FactoryStepId.make("step:handoff"),
            projectId: PROJECT_ALPHA,
            target: { workflowName: name, version: 1 },
            correlationId: "feature",
            dedupKey: name,
            input: {},
            budget: { maxTurns: 3 },
            cancellationPolicy: "cancel_with_parent",
          });
        const parent = yield* send(FactoryRunId.make("root"), "build");
        const child = yield* send(parent.childRunId, "verify");
        if (finished === "task")
          yield* sql`CREATE TRIGGER finish_verification AFTER UPDATE OF status
        ON factory_workflow_detached_tasks WHEN NEW.status = 'cancelled'
        BEGIN UPDATE factory_workflow_detached_tasks SET status='completed', ended_at_ms=1000
          WHERE parent_run_id=NEW.child_run_id; END`;
        else if (finished === "starter") {
          const resources = yield* WorkflowResourceManager.WorkflowResourceManager;
          yield* resources.registerHold(parent.childRunId, {
            holdId: "parent-resources",
            kind: "resource",
            release: () =>
              Effect.sync(() => {
                const runs = env.fakeStarter.runsById;
                runs.set(child.childRunId, {
                  ...runs.get(child.childRunId)!,
                  status: "completed",
                  endedAtMs: 1000,
                });
              }),
          });
        }
        const result = yield* port.cancelRunCascade(parent.childRunId, "stop");
        const [node] = yield* port.getCompositionTree(parent.childRunId);
        assert.strictEqual(node?.runId, child.childRunId);
        assert.strictEqual(node?.status, "completed");
        assert.deepStrictEqual(result.cancelledRunIds, [parent.childRunId]);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect.each([
    { project: PROJECT_BETA, status: "running", target: "build", reason: "not_permitted" },
    { project: PROJECT_ALPHA, status: "cancelled", target: "build", reason: "cancelled" },
    {
      project: PROJECT_ALPHA,
      status: "budget_exceeded",
      target: "build",
      reason: "budget_exceeded",
    },
    { project: PROJECT_ALPHA, status: "failed", target: "build", reason: "invalid_input" },
    { project: PROJECT_ALPHA, status: "completed", target: "build", reason: "invalid_input" },
    { project: PROJECT_ALPHA, status: "running", target: "refine", reason: "invalid_input" },
    { project: PROJECT_ALPHA, status: "running", target: "design", reason: "invalid_input" },
    { project: PROJECT_ALPHA, status: "running", target: "stopped", reason: "cancelled" },
    { project: PROJECT_ALPHA, status: "running", target: "linked", reason: "cancelled" },
    { project: PROJECT_ALPHA, status: "running", target: "independent", reason: null },
    { project: PROJECT_ALPHA, status: "running", target: "verify", reason: null },
  ] as const)(
    "checks the interpreter parent before dispatching $target ($reason)",
    ({ project, status, target, reason }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const port = yield* WorkflowCompositionPort;
        yield* runInterpreterMigrations();
        const parentRunId = FactoryRunId.make("interp:refine");
        yield* sql`INSERT INTO factory_interpreter_runs (
        run_id, project_id, workflow_id, version, canonical_sha256, template_pins_json,
        node_ids_json, definition_snapshot_json, input_json, idempotency_key, status,
        completed_node_ids_json, execution_context_json, pinned_at_ms, started_at_ms, updated_at_ms
      ) VALUES (${parentRunId}, ${project}, 'refine', 1, ${"a".repeat(64)}, '{}', '[]',
        '{}', '{}', 'proj-idem'||char(31)||${project}||char(31)||'refine-key', ${status}, '[]', '{}', 1, 1, 1),
        ('interp:design', ${project}, 'design', 1, ${"b".repeat(64)}, '{}', '[]',
        '{}', '{}', 'design-key', 'running', '[]', '{}', 1, 1, 1)`;
        yield* sql`INSERT INTO factory_workflow_starter_runs (
          run_id, workflow_name, version, idempotency_key, project_id, parent_run_id, status, started_at_ms
        ) VALUES ('outer:refine', 'refine', 1, 'refine-key', ${project}, 'interp:design',
          ${target === "stopped" ? "cancelled" : "running"}, 1)`;
        if (target === "linked" || target === "independent")
          yield* sql`UPDATE factory_interpreter_runs SET status='cancelled' WHERE run_id='interp:design'`;
        if (target === "independent")
          yield* sql`INSERT INTO factory_workflow_detached_tasks(
            task_id,edge_id,parent_run_id,parent_step_id,project_id,parent_correlation_id,dedup_key,
            child_run_id,target_workflow_name,target_version,input_json,cancellation_policy,status,started_at_ms)
            VALUES ('task','edge','interp:design','step:refine',${project},'spec','refine',
              'outer:refine','refine',1,'{}','independent','running',1)`;
        const send = port.sendTask({
          parentRunId,
          parentStepId: FactoryStepId.make("step:handoff"),
          projectId: PROJECT_ALPHA,
          target: { workflowName: target, version: 1 },
          correlationId: "spec",
          dedupKey: "handoff",
          input: {},
          budget: { maxTurns: 3 },
          cancellationPolicy: "cancel_with_parent",
        });
        if (reason === null) {
          const task = yield* send;
          assert.isFalse(task.deduplicated);
          yield* sql`UPDATE factory_interpreter_runs SET status='completed' WHERE run_id=${parentRunId}`;
          const receipt = yield* send;
          assert.strictEqual(receipt.childRunId, task.childRunId);
          assert.isTrue(receipt.deduplicated);
          const outer = FactoryRunId.make("outer:refine");
          const tree = yield* port.getCompositionTree(outer);
          const stop = yield* port.cancelRunCascade(outer, "stop");
          assert.deepStrictEqual(
            {
              children: tree.map((node) => [node.parentRunId, node.runId]),
              stopped: stop.cancelledRunIds.includes(task.childRunId),
            },
            { children: [[outer, task.childRunId]], stopped: true },
          );
          return;
        }
        const denied = yield* send.pipe(
          Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "started" }),
        );
        const call = yield* port
          .callChild({
            parentRunId,
            parentStepId: FactoryStepId.make("step:handoff"),
            projectId: PROJECT_ALPHA,
            child: { workflowName: target, version: 1 },
            input: {},
            timeoutMs: 1000,
            slotHandoff: "none",
            slotId: null,
          })
          .pipe(Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "started" }));
        assert.deepStrictEqual([denied, call], [reason, reason]);
        assert.isEmpty(yield* sql`SELECT * FROM factory_workflow_calls`);
        assert.isEmpty(yield* sql`SELECT * FROM factory_workflow_detached_tasks`);
      }).pipe(Effect.provide(makeEnv().layer)),
  );

  it.effect(
    "builds composition trees across Call and Send Task, enforces cascade cancellation policies, lists 3 pilot workflows, and enforces project ACLs",
    () => {
      const env = makeEnv();
      env.fakeStarter.registerChildWorkflow("factory.validation.verify-preview", 1, () => ({
        verdict: "pass",
      }));

      return Effect.gen(function* () {
        // Seed multi-PM roles: Alice owns project-alpha, Bob owns project-beta.
        env.roles.registerPrincipal({
          subject: "pm:alice",
          actorId: SteeringAuthorId.make("pm:alice"),
          displayName: "Alice",
        });
        env.roles.registerPrincipal({
          subject: "pm:bob",
          actorId: SteeringAuthorId.make("pm:bob"),
          displayName: "Bob",
        });
        yield* env.roles.service.setRole({
          actorId: SteeringAuthorId.make("pm:alice"),
          displayName: TrimmedNonEmptyString.make("Alice"),
          projectId: PROJECT_ALPHA,
          role: "pm",
        });
        yield* env.roles.service.setRole({
          actorId: SteeringAuthorId.make("pm:bob"),
          displayName: TrimmedNonEmptyString.make("Bob"),
          projectId: PROJECT_BETA,
          role: "pm",
        });

        yield* env.registry.service.enroll({
          workerId: WorkerId.make("mac-01"),
          hostName: TrimmedNonEmptyString.make("mac-01.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: NonNegativeInt.make(1),
          headlessSlotsTotal: NonNegativeInt.make(1),
        });

        const port = yield* WorkflowCompositionPort;
        const rpc = yield* WorkflowCompositionService.WorkflowCompositionRpc;
        const resources = yield* WorkflowResourceManager.WorkflowResourceManager;

        // 1. Pilot workflows (3 frozen Milestone D handoff definitions).
        const pilotRes = yield* rpc.listPilotWorkflows({}, ALICE_SESSION);
        assert.strictEqual(pilotRes.workflows.length, 3);
        assert.strictEqual(PILOT_WORKFLOW_DEFINITIONS.length, 3);
        assert.strictEqual(PILOT_WORKFLOW_SUMMARIES.length, 3);
        assert.isDefined(WorkflowCompositionService.layerWorkflowCompositionPort);
        assert.isDefined(WorkflowCompositionService.layerWorkflowCompositionRpc);
        assert.isDefined(getPilotWorkflowDefinition("feature-verified-preview", 1));
        assert.isDefined(getPilotWorkflowDefinition("incident-triage-verify", 1));
        assert.isDefined(getPilotWorkflowDefinition("timeout-cancel-recovery", 1));
        assert.strictEqual(WorkflowCompositionService.workflowEdgeIdOf("edge:check"), "edge:check");

        // 2. Compose parent -> child Call + independent Send Task + cancel_with_parent Send Task.
        const rootRunId = FactoryRunId.make("run:root-feature");
        const parentSlot = yield* env.scheduler.service.requestSlot({
          requestId: FactoryRequestId.make("req:root-feature"),
          runId: rootRunId,
          stepId: FactoryStepId.make("step:impl"),
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
        });
        assert.strictEqual(parentSlot._tag, "Assigned");
        if (parentSlot._tag !== "Assigned") return;

        const callResult = yield* port.callChild({
          parentRunId: rootRunId,
          parentStepId: FactoryStepId.make("step:validate-preview"),
          projectId: PROJECT_ALPHA,
          child: {
            workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
            version: PositiveInt.make(1),
          },
          input: { target: "preview" },
          timeoutMs: PositiveInt.make(10_000),
          slotHandoff: "transfer_to_child",
          slotId: parentSlot.slot.slotId,
        });
        assert.isTrue(callResult.slotTransferred);
        assert.strictEqual(callResult.status, "completed");

        const independentTask = yield* port.sendTask({
          parentRunId: rootRunId,
          parentStepId: FactoryStepId.make("step:publish-release-notes"),
          projectId: PROJECT_ALPHA,
          correlationId: TrimmedNonEmptyString.make("corr:root-feature"),
          dedupKey: TrimmedNonEmptyString.make("inst/project-alpha/manual/feat-1/notes/manual"),
          target: {
            workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
            version: PositiveInt.make(1),
          },
          input: { notes: "Ready" },
          budget: { maxTurns: PositiveInt.make(8), maxDurationMs: PositiveInt.make(60_000) },
          cancellationPolicy: "independent",
        });

        const cascadingTask = yield* port.sendTask({
          parentRunId: rootRunId,
          parentStepId: FactoryStepId.make("step:diagnostics-sidecar"),
          projectId: PROJECT_ALPHA,
          correlationId: TrimmedNonEmptyString.make("corr:root-feature"),
          dedupKey: TrimmedNonEmptyString.make("inst/project-alpha/manual/feat-1/diag/manual"),
          target: {
            workflowName: TrimmedNonEmptyString.make("factory.telemetry.capture-diagnostics"),
            version: PositiveInt.make(1),
          },
          input: {},
          budget: { maxTurns: PositiveInt.make(4) },
          cancellationPolicy: "cancel_with_parent",
        });

        // 3. Alice reads composition tree cleanly.
        const tree = yield* rpc.getCompositionTree({ rootRunId }, ALICE_SESSION);
        assert.strictEqual(tree.rootRunId, rootRunId);
        assert.strictEqual(tree.nodes.length, 3);
        assert.deepStrictEqual(
          tree.nodes.map((n) => n.edgeKind),
          ["call", "send_task", "send_task"],
        );

        // 4. Bob (different project) and MCP sessions are refused.
        const bobRead = yield* Effect.exit(rpc.getCompositionTree({ rootRunId }, BOB_SESSION));
        assert.isTrue(Exit.isFailure(bobRead));
        const mcpRead = yield* Effect.exit(rpc.listPilotWorkflows({}, MCP_SESSION));
        assert.isTrue(Exit.isFailure(mcpRead));

        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO factory_workflow_starter_runs (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms) VALUES (${cascadingTask.childRunId}, 'sidecar', 1, 'other', ${PROJECT_BETA}, 'running', 1000)`;
        env.roles.registerPrincipal({
          subject: "operator",
          actorId: SteeringAuthorId.make("operator"),
          displayName: "Operator",
          globalOperator: true,
        });
        const afterActorChange = Effect.fn("test.afterActorChange")(function* (
          action: "read" | "cancel",
        ) {
          let lookups = 0;
          const result = yield* Effect.gen(function* () {
            const scoped = yield* WorkflowCompositionService.WorkflowCompositionRpc;
            if (action === "read") yield* scoped.getCompositionTree({ rootRunId }, ALICE_SESSION);
            else yield* scoped.cancelNode({ runId: rootRunId, reason: "stop" }, ALICE_SESSION);
          }).pipe(
            Effect.provide(Layer.fresh(WorkflowCompositionService.layerWorkflowCompositionRpc)),
            Effect.provideService(
              ProjectRolePort,
              ProjectRolePort.of({
                ...env.roles.service,
                resolveActor: (session) =>
                  env.roles.service.resolveActor(
                    ++lookups === 1 ? session : { ...session, subject: "operator" },
                  ),
              }),
            ),
            Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "allowed" }),
          );
          return { result, lookups };
        });
        assert.deepStrictEqual(
          [yield* afterActorChange("read"), yield* afterActorChange("cancel")],
          [
            { result: "not_permitted", lookups: 1 },
            { result: "not_permitted", lookups: 1 },
          ],
        );
        assert.strictEqual(
          (yield* Effect.flip(rpc.getCompositionTree({ rootRunId }, ALICE_SESSION))).reason,
          "not_permitted",
        );
        assert.strictEqual(
          (yield* Effect.flip(rpc.cancelNode({ runId: rootRunId, reason: "stop" }, ALICE_SESSION)))
            .reason,
          "not_permitted",
        );
        assert.strictEqual(
          (yield* port.getCompositionTree(rootRunId)).find(
            (n) => n.runId === cascadingTask.childRunId,
          )?.status,
          "running",
        );
        yield* sql`DELETE FROM factory_workflow_starter_runs`;
        // The same session can be reassigned while the tree is being loaded.
        assert.deepStrictEqual(
          [yield* afterActorChange("read"), yield* afterActorChange("cancel")],
          [
            { result: "not_permitted", lookups: 2 },
            { result: "not_permitted", lookups: 2 },
          ],
        );
        assert.strictEqual(
          env.fakeStarter.runsById.get(cascadingTask.childRunId)?.status,
          "running",
        );
        yield* runInterpreterMigrations();
        yield* sql`INSERT INTO factory_interpreter_runs (
          run_id, project_id, workflow_id, version, canonical_sha256, template_pins_json,
          node_ids_json, definition_snapshot_json, input_json, idempotency_key, status,
          completed_node_ids_json, execution_context_json, pinned_at_ms, started_at_ms, updated_at_ms
        ) VALUES (${rootRunId}, ${PROJECT_BETA}, 'root', 1, ${"a".repeat(64)}, '{}', '[]',
          '{}', '{}', 'root-key', 'running', '[]', '{}', 1, 1, 1)`;
        const read = yield* Effect.flip(rpc.getCompositionTree({ rootRunId }, ALICE_SESSION));
        const stop = yield* Effect.flip(
          rpc.cancelNode({ runId: rootRunId, reason: "stop" }, ALICE_SESSION),
        );
        assert.strictEqual(read.reason, "not_permitted");
        assert.strictEqual(stop.reason, "not_permitted");
        assert.strictEqual(
          (yield* port.getCompositionTree(rootRunId)).find(
            (n) => n.runId === cascadingTask.childRunId,
          )?.status,
          "running",
        );
        yield* sql`UPDATE factory_interpreter_runs SET project_id=${PROJECT_ALPHA} WHERE run_id=${rootRunId}`;
        const interpreted = yield* rpc.cancelNode(
          { runId: rootRunId, reason: "stop" },
          ALICE_SESSION,
        );
        assert.isEmpty(interpreted.cancelledRunIds);
        assert.isEmpty(interpreted.releasedSlotIds);
        yield* sql`DELETE FROM factory_interpreter_runs WHERE run_id=${rootRunId}`;
        const reviewed = {
          runId: rootRunId,
          reason: TrimmedNonEmptyString.make("pm_requested_stop"),
          reviewedDescendantIds: [callResult.childRunId, FactoryRunId.make("run:earlier")],
        };
        const changed = yield* Effect.result(rpc.cancelNode(reviewed, ALICE_SESSION));
        assert.strictEqual(changed._tag, "Failure");
        assert.strictEqual(
          env.fakeStarter.runsById.get(cascadingTask.childRunId)?.status,
          "running",
        );
        // 5. Alice cancels root node: cascades to Call + cancel_with_parent task, preserves independent task!
        const cancelRes = yield* rpc.cancelNode(
          {
            ...reviewed,
            reviewedDescendantIds: [cascadingTask.childRunId, callResult.childRunId],
          },
          ALICE_SESSION,
        );
        assert.isFalse(cancelRes.cancelledRunIds.includes(callResult.childRunId));
        assert.isTrue(cancelRes.cancelledRunIds.includes(rootRunId));
        assert.isTrue(cancelRes.cancelledRunIds.includes(cascadingTask.childRunId));
        assert.isFalse(cancelRes.cancelledRunIds.includes(independentTask.childRunId));

        const treeAfter = yield* rpc.getCompositionTree({ rootRunId }, ALICE_SESSION);
        const independentNode = treeAfter.nodes.find((n) => n.runId === independentTask.childRunId);
        const cascadingNode = treeAfter.nodes.find((n) => n.runId === cascadingTask.childRunId);
        assert.strictEqual(independentNode?.status, "running");
        assert.strictEqual(cascadingNode?.status, "cancelled");

        const alice = { actorId: SteeringAuthorId.make("pm:alice"), projectId: PROJECT_ALPHA };
        const revoked = yield* WorkflowCompositionService.WorkflowCompositionRpc.pipe(
          Effect.flatMap((scoped) =>
            scoped.cancelNode(
              { runId: independentTask.childRunId, reason: "stop", reviewedDescendantIds: [] },
              ALICE_SESSION,
            ),
          ),
          Effect.provide(Layer.fresh(WorkflowCompositionService.layerWorkflowCompositionRpc)),
          Effect.provideService(ProjectRolePort, {
            ...env.roles.service,
            canAccessProject: (check) =>
              env.roles.service
                .canAccessProject(check)
                .pipe(Effect.tap(() => env.roles.service.revokeRole(alice))),
          }),
          Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "allowed" }),
        );
        assert.strictEqual(revoked, "not_permitted");
        assert.strictEqual(
          env.fakeStarter.runsById.get(independentTask.childRunId)?.status,
          "running",
        );
        yield* env.roles.service.setRole({ ...alice, role: "pm" });
        const tasks = yield* WorkflowSendTask;
        yield* tasks.completeTask(independentTask.childRunId);
        const late = yield* rpc.cancelNode(
          { runId: independentTask.childRunId, reason: "stale client" },
          ALICE_SESSION,
        );
        assert.isEmpty(late.cancelledRunIds);
        const after = yield* rpc.getCompositionTree({ rootRunId }, ALICE_SESSION);
        assert.strictEqual(
          after.nodes.find((node) => node.runId === independentTask.childRunId)?.status,
          "completed",
        );

        const activeResources = yield* resources.inspectActiveResources();
        assert.strictEqual(activeResources.activeSlots.length, 0);
        assert.strictEqual(activeResources.activeLeases.length, 0);
        assert.strictEqual(activeResources.activeHolds.length, 0);
      }).pipe(Effect.provide(env.layer));
    },
  );
});
