// oxlint-disable effecttsgo/node-builtin-import -- Reproduce durable coordinator receipts without contacting a provider.
import * as NodeCrypto from "node:crypto";
import { expect, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  FactoryAuthoringError,
  WorkflowDefId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { makeFakeLeaseStore, makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { makeFakeWorkflowDefinitionStore } from "../authoring/fakes/FakeAuthoringPorts.ts";
import { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";
import { distributedMigration } from "../distributed/Migration.ts";
import * as Interpreter from "../interpreter/FactoryWorkflowInterpreter.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import { makeRemoteResume } from "./RemoteResume.ts";

const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const projectId = ProjectId.make("p"),
  runId = FactoryRunId.make("interp-run-outer"),
  workflowId = WorkflowDefId.make("wf"),
  actorId = SteeringAuthorId.make("pm"),
  nodeId = WorkflowNodeId.make("step");

it.effect.each([
  { role: "builder", recorded: false },
  { role: "reviewer", recorded: false },
  { role: "builder", recorded: true },
  { role: "reviewer", recorded: true },
  { role: "builder", recorded: false, submitOnly: true },
] as const)(
  "recovers an interrupted $role terminal cursor exactly once after settlement (step usage recorded=$recorded)",
  (scenario) =>
    Effect.gen(function* () {
      const { role, recorded } = scenario;
      const sql = yield* SqlClient.SqlClient;
      yield* runInterpreterMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runWorkflowCompositionMigrations();
      yield* distributedMigration;
      const store = makeFakeWorkflowDefinitionStore();
      const published = store.seedPublished({
        schemaVersion: 1,
        projectId,
        workflowId,
        version: 1,
        name: "Recovery",
        entryNodeId: nodeId,
        pinnedTemplates: {},
        nodes: [
          {
            kind: "step",
            nodeId,
            label: "Remote",
            role: TrimmedNonEmptyString.make(role),
            budget: { maxTurns: 1, maxDurationMs: 5000, maxCostUsd: 1 },
          },
        ],
        edges: [],
        layout: {},
      });
      const roles = makeFakeProjectRoleStore().service;
      let calls = 0;
      const runtime = () =>
        Interpreter.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              store.layer,
              Layer.succeed(Interpreter.FactoryInterpreterHooks, {
                stepHandler: () =>
                  Effect.gen(function* () {
                    calls++;
                    if (calls === 1)
                      return yield* new FactoryAuthoringError({
                        reason: "store",
                        message: "Simulated interruption",
                      });
                    return { output: { text: "done" }, turnsUsed: 1, costUsd: 0.1, durationMs: 20 };
                  }),
              }),
            ),
          ),
        );
      yield* Effect.gen(function* () {
        const interpreter = yield* WorkflowInterpreterPort;
        yield* Effect.flip(
          interpreter.startInterpretedRun({
            projectId,
            runId,
            workflowId,
            idempotencyKey: "start",
            input: { pmActorId: actorId },
            nowMs: 100,
          }),
        );
      }).pipe(Effect.provide(runtime()));
      const dispatch =
        "disp:" + hash(encode([projectId, "req", "corr", nodeId, nodeId, runId + ":" + nodeId]));
      const job = (role === "builder" ? "build:" : "review:") + hash(dispatch);
      yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
    VALUES ('outer',${workflowId},1,'start',${projectId},'pending',100)`;
      yield* sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,outer_run_id,interpreted_run_id,workflow_id,workflow_version,
    workflow_digest,pm_actor_id,status,workspace_path,base_sha,pr_branch,created_at_ms,updated_at_ms)
    VALUES ('corr',${projectId},'req','outer',${runId},${workflowId},1,${published.canonicalSha256},${actorId},'running','/fixture','base','factory/test',100,100)`;
      yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,project_id,request_id,correlation_id,node_id,step_id,attempt_id,provider_family,model,
    input_digest,billing_actor_id,thread_id,turn_id,status,settled_at_ms,cost_usd,duration_ms,pricing_source,usage_json,structured_output_json,created_at_ms,updated_at_ms,debit_pending)
    VALUES (${dispatch},${projectId},'req','corr',${nodeId},${nodeId},${runId + ":" + nodeId},'codex','fixture',${hash("input")},${actorId},
      ${"factory-" + job},${job},'completed',200,0.1,20,'provider_reported','{}','"done"',110,200,1)`;
      yield* sql`INSERT INTO factory_distributed_jobs(job_id,project_id,request_id,run_id,step_id,action_id,content_sha256,revision,capability,version,timeout_ms,
    state,deadline_ms,ok,output_sha256,created_at_ms,updated_at_ms)
    VALUES (${job},${projectId},'req','corr',${dispatch},${role === "builder" ? "build.codex" : "review.codex"},'hash','revision','fixture',1,4000,'passed',4100,1,'output',110,200)`;
      yield* Effect.gen(function* () {
        const changes = yield* (yield* FactoryCoordinator.FactoryCoordinator).openBoardChanges;
        const nextBoardChange = Effect.gen(function* () {
          const change = yield* changes.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.timeoutOption("1 second"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("1 second");
          return yield* Fiber.join(change);
        });
        const scan = yield* makeRemoteResume(300);
        yield* roles.setRole({ actorId, projectId, role: "owner" });
        yield* scan;
        yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=0`;
        yield* roles.revokeRole({ actorId, projectId });
        yield* scan;
        yield* roles.setRole({ actorId, projectId, role: "owner" });
        yield* yield* makeRemoteResume(100);
        yield* sql`UPDATE factory_interpreter_runs SET pending_decision_id='decision'`;
        yield* scan;
        yield* sql`UPDATE factory_interpreter_runs SET pending_decision_id=NULL`;
        yield* sql`INSERT INTO factory_interpreter_step_budgets(run_id,node_id,max_turns,max_duration_ms,max_cost_usd,turns_used,updated_at_ms)
      VALUES(${runId},${nodeId},1,5000,1,1,200)`;
        yield* scan;
        expect(calls).toBe(1);
        if (recorded) {
          yield* sql`UPDATE factory_interpreter_step_budgets SET cost_usd_used=0.1,duration_ms_used=20,max_turns=2`;
          yield* scan;
          expect(calls).toBe(1);
          yield* sql`UPDATE factory_interpreter_step_budgets SET max_turns=1`;
        } else {
          yield* sql`DELETE FROM factory_interpreter_step_budgets`;
        }
        yield* sql`UPDATE factory_distributed_jobs SET request_id='another'`;
        yield* scan;
        expect(calls).toBe(1);
        yield* sql`UPDATE factory_distributed_jobs SET request_id='req'`;
        expect(yield* nextBoardChange).toEqual(Option.none());
        const rival = yield* makeRemoteResume(300);
        yield* Effect.all([scan, rival], { concurrency: 2 });
        // An open Board learns about the saved receipt without waiting for its fallback read.
        expect(yield* nextBoardChange).toEqual(Option.some([{ projectId }]));
        yield* scan;
        expect(calls).toBe(2);
        expect(yield* sql`SELECT status FROM factory_workflow_starter_runs`).toEqual([
          { status: "completed" },
        ]);
        expect(yield* sql`SELECT status FROM factory_execution_correlations`).toEqual([
          { status: "completed" },
        ]);
        expect(yield* sql`SELECT status FROM factory_interpreter_runs`).toEqual([
          { status: "completed" },
        ]);
        expect(
          yield* sql`SELECT turns_used,duration_ms_used,cost_usd_used FROM factory_interpreter_step_budgets`,
        ).toEqual([{ turns_used: 1, duration_ms_used: 20, cost_usd_used: 0.1 }]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            runtime(),
            FactoryCoordinator.layer,
            Layer.succeed(
              ProjectRolePort,
              "submitOnly" in scenario
                ? {
                    ...roles,
                    canAccessProject: (check) =>
                      check.action === "manage_intake"
                        ? Effect.succeed(false)
                        : roles.canAccessProject(check),
                    hasSubmissionGrant: (actor, project) =>
                      Effect.succeed(actor === actorId && project === projectId),
                  }
                : roles,
            ),
            Layer.succeed(LeasePort, makeFakeLeaseStore().service),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
