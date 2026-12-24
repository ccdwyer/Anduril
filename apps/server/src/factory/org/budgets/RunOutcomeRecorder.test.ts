import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  createIntakeWorkflow,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeFakeWorkflowDefinitionStore } from "../../authoring/fakes/FakeAuthoringPorts.ts";
import { runFactoryEvidenceMigrations } from "../../evidence/EvidenceMigrations.ts";
import * as ExecutionLedgerStore from "../../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../../execution/ExecutionMigrations.ts";
import { makeInProcessWorkflowStarterLayer } from "../../intake/IntakeRuntime.ts";
import { StepFailed } from "../../interpreter/ControlFlowExecutor.ts";
import * as Interpreter from "../../interpreter/FactoryWorkflowInterpreter.ts";
import { runInterpreterMigrations } from "../../interpreter/InterpreterMigrations.ts";
import { WorkflowInterpreterPort } from "../../interpreter/WorkflowInterpreterPort.ts";
import { runWorkflowCompositionMigrations } from "../../workflows/WorkflowCompositionMigrations.ts";
import {
  makeWorkflowExecutionBridgeLayer,
  WorkflowExecutionBridge,
  WorkflowStarterPort,
} from "../../workflows/WorkflowStarterPort.ts";
import { runOrgPolicyMigrations } from "../policies/OrgPolicyMigrations.ts";
import { recordTerminalRunOutcome, runOutcomeIdFor } from "./RunOutcomeRecorder.ts";
import { RunOutcomeLedger, layer as runOutcomeLedgerLayer } from "./RunOutcomeLedger.ts";

const PROJECT = ProjectId.make("proj-outcomes");
const WORKFLOW = WorkflowDefId.make("wf-outcomes");
const REQUEST = FactoryRequestId.make("req-outcomes");
const node = WorkflowNodeId.make("build");

const definition: WorkflowDefinitionV1 = {
  schemaVersion: 1,
  workflowId: WORKFLOW,
  version: 3,
  projectId: PROJECT,
  name: "Build",
  entryNodeId: node,
  pinnedTemplates: {},
  nodes: [
    {
      nodeId: node,
      kind: "step",
      label: "Build",
      budget: { maxTurns: 5, maxDurationMs: 60_000, maxCostUsd: 1 },
    },
  ],
  edges: [],
  layout: {},
};

/** What the metered dispatcher leaves for one turn of a run's step. */
const dispatched = (
  sql: SqlClient.SqlClient,
  runId: string,
  turn: number,
  family: string,
  model: string,
  costUsd: number,
) => sql`
  INSERT INTO factory_dispatch_outbox (dispatch_id, correlation_id, node_id, step_id, attempt_id,
    provider_family, model, status, cost_usd, created_at_ms, updated_at_ms)
  VALUES (${`${runId}-turn-${turn}`}, 'correlation', 'build', 'build', ${`${runId}:build`},
    ${family}, ${model}, 'completed', ${costUsd}, ${turn}, ${turn})
`;

const verdict = (
  sql: SqlClient.SqlClient,
  runId: string,
  criterion: string,
  result: "pass" | "fail" | "blocked",
  observed: string,
  generation = 1,
) => sql`
  INSERT INTO factory_evidence_verdicts (verdict_id, criterion_id, request_id, run_id, attempt_id,
    intent_revision, plugin_name, plugin_version, verdict, executed, expected_summary,
    observed_summary, artifact_ids_json, recorded_at_ms, generation)
  VALUES (${`${runId}-${criterion}-${generation}`}, ${criterion}, ${REQUEST}, ${runId},
    ${`${runId}:build`}, 0, 'web', '1', ${result}, 1, 'shown', ${observed}, '[]', 1, ${generation})
`;

/** A run row as the interpreter leaves it once it has completed. */
const endedRun = (sql: SqlClient.SqlClient, runId: string, context: string) =>
  sql`INSERT INTO factory_interpreter_runs (run_id, project_id, workflow_id, version,
      canonical_sha256, template_pins_json, node_ids_json, definition_snapshot_json,
      input_json, idempotency_key, status, current_node_id, completed_node_ids_json,
      execution_context_json, pinned_at_ms, started_at_ms, updated_at_ms)
    VALUES (${runId}, ${PROJECT}, ${WORKFLOW}, 1, ${"e".repeat(64)}, '{}', '[]', '{}',
      '{}', ${runId}, 'completed', NULL, '[]', ${context}, 0, 0, 1)`;

const migrate = Effect.gen(function* () {
  yield* runInterpreterMigrations();
  yield* runFactoryExecutionMigrations();
  yield* runFactoryEvidenceMigrations();
  yield* runOrgPolicyMigrations();
});

const outcomeRows = (sql: SqlClient.SqlClient, runId: string) =>
  sql<{ readonly outcome_id: string }>`
    SELECT outcome_id FROM factory_run_outcomes WHERE run_id = ${runId}
  `;

type Step = (runId: string) => Effect.Effect<{ readonly costUsd?: number }, StepFailed>;

const interpreterWith = (step: { current: Step }) => {
  const store = makeFakeWorkflowDefinitionStore();
  store.seedPublished(definition);
  const hooks = Layer.succeed(Interpreter.FactoryInterpreterHooks, {
    stepHandler: ({ runId }) =>
      step.current(runId).pipe(Effect.map((result) => ({ output: null, ...result }))),
  });
  return Layer.mergeAll(
    Interpreter.layer.pipe(Layer.provide(Layer.mergeAll(store.layer, hooks))),
    runOutcomeLedgerLayer,
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
};

describe("RunOutcomeRecorder", () => {
  it.effect.each([
    { status: "completed", cost: 0.25, fails: false },
    { status: "failed", cost: 0.25, fails: true },
    { status: "budget_exceeded", cost: 5, fails: false },
  ] as const)("a run that ends $status records one outcome from its real inputs", (scenario) => {
    const step: { current: Step } = { current: () => Effect.succeed({}) };
    return Effect.gen(function* () {
      yield* migrate;
      const sql = yield* SqlClient.SqlClient;
      const interpreter = yield* WorkflowInterpreterPort;
      const ledger = yield* RunOutcomeLedger;
      const runId = FactoryRunId.make(`run-${scenario.status}`);
      step.current = (id) =>
        Effect.gen(function* () {
          yield* dispatched(sql, id, 1, "codex", "gpt-6", 0.5).pipe(Effect.orDie);
          yield* dispatched(sql, id, 2, "claude", "claude-opus", 0.25).pipe(Effect.orDie);
          yield* dispatched(sql, id, 3, "claude", "claude-opus", scenario.cost).pipe(Effect.orDie);
          if (scenario.status !== "failed")
            yield* sql`UPDATE factory_dispatch_outbox SET tariff_json='{"effort":"high"}', turn_id=dispatch_id
              WHERE provider_family='claude' AND (created_at_ms=2 OR ${scenario.status}='completed')`.pipe(
              Effect.orDie,
            );
          yield* verdict(sql, id, "list", "pass", "shown").pipe(Effect.orDie);
          yield* verdict(sql, id, "save", "pass", "shown").pipe(Effect.orDie);
          // Only the newest generation of a criterion counts.
          yield* verdict(sql, id, "save", "fail", "Save button did nothing", 2).pipe(Effect.orDie);
          yield* verdict(sql, id, "badge", "blocked", "").pipe(Effect.orDie);
          yield* TestClock.adjust("4 seconds");
          if (scenario.fails)
            return yield* new StepFailed({ reason: "store", message: "Builder gave up" });
          return { costUsd: scenario.cost };
        });

      const run = yield* interpreter.startInterpretedRun({
        runId,
        projectId: PROJECT,
        workflowId: WORKFLOW,
        input: {},
        idempotencyKey: scenario.status,
        requestId: REQUEST,
      });
      assert.strictEqual(run.status, scenario.status);

      const outcome = Option.getOrThrow(yield* ledger.getRunOutcomeByRunId(runId));
      assert.deepStrictEqual(outcome, {
        outcomeId: runOutcomeIdFor(runId),
        runId,
        projectId: PROJECT,
        requestId: REQUEST,
        workflowId: WORKFLOW,
        workflowVersion: 3,
        harnessFamily: "anthropic_claude_code",
        modelId: "claude-opus",
        effortLevel: scenario.status === "completed" ? "high" : null,
        verdictCounts: { pass: 1, fail: 1, blocked: 1, exception: 0 },
        totalCostUsd: Number((0.75 + scenario.cost).toFixed(6)),
        totalDurationMs: 4000,
        failureSignatures: ["runtime.failure.save_button_did_nothing", "runtime.failure.web"],
        completedAtMs: 4000,
      });
    }).pipe(Effect.provide(interpreterWith(step)));
  });

  it.effect("a build a person judges does not count as a builder's passed check", () =>
    Effect.gen(function* () {
      yield* migrate;
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* RunOutcomeLedger;
      const run = FactoryRunId.make("run-look");
      yield* dispatched(sql, run, 1, "codex", "gpt-6", 0.5);
      yield* verdict(sql, run, "look", "pass", "opened");
      yield* sql`INSERT INTO factory_candidate_manifests(candidate_id,correlation_id,project_id,request_id,
        run_id,step_id,attempt_id,worker_id,lease_id,lease_fence,base_sha,head_sha,branch_name,
        workspace_path,build_id,build_digest,changed_paths_json,status,created_at_ms)
        VALUES('look','corr',${PROJECT},${REQUEST},${run},'step','run:build','worker','lease',1,'base',
          'head','branch','path','build','digest','[]','committed',10)`;
      yield* sql`UPDATE factory_candidate_jobs SET status='project_checks_passed'`;
      yield* endedRun(sql, run, JSON.stringify({ requestId: REQUEST }));
      assert.strictEqual(yield* recordTerminalRunOutcome(sql, run), "skipped");
      assert.isTrue(Option.isNone(yield* ledger.getRunOutcomeByRunId(run)));
      yield* sql`UPDATE factory_candidate_jobs SET status='verified'`;
      assert.strictEqual(yield* recordTerminalRunOutcome(sql, run), "recorded");
    }).pipe(Effect.provide(interpreterWith({ current: () => Effect.succeed({}) }))),
  );

  it.effect("a resumed or retried run records no second outcome", () => {
    const step: { current: Step } = { current: () => Effect.succeed({}) };
    return Effect.gen(function* () {
      yield* migrate;
      const sql = yield* SqlClient.SqlClient;
      const interpreter = yield* WorkflowInterpreterPort;
      const runId = FactoryRunId.make("run-repeat");
      step.current = (id) =>
        dispatched(sql, id, 1, "grok", "grok-4", 0.1).pipe(Effect.orDie, Effect.as({}));
      const start = {
        runId,
        projectId: PROJECT,
        workflowId: WORKFLOW,
        input: {},
        idempotencyKey: "repeat",
        requestId: REQUEST,
      };
      assert.strictEqual((yield* interpreter.startInterpretedRun(start)).status, "completed");
      assert.strictEqual((yield* interpreter.resumeRun(runId)).status, "completed");
      assert.strictEqual((yield* interpreter.startInterpretedRun(start)).status, "completed");
      assert.strictEqual(yield* recordTerminalRunOutcome(sql, runId), "exists");
      assert.lengthOf(yield* outcomeRows(sql, runId), 1);
    }).pipe(Effect.provide(interpreterWith(step)));
  });

  it.effect("a failed outcome write never fails the run, and a later resume records it", () => {
    const step: { current: Step } = { current: () => Effect.succeed({}) };
    return Effect.gen(function* () {
      yield* migrate;
      const sql = yield* SqlClient.SqlClient;
      const interpreter = yield* WorkflowInterpreterPort;
      const runId = FactoryRunId.make("run-store-down");
      step.current = (id) =>
        dispatched(sql, id, 1, "codex", "gpt-6", 0.1).pipe(Effect.orDie, Effect.as({}));
      yield* sql`CREATE TRIGGER store_down BEFORE INSERT ON factory_run_outcomes
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
      const run = yield* interpreter.startInterpretedRun({
        runId,
        projectId: PROJECT,
        workflowId: WORKFLOW,
        input: {},
        idempotencyKey: "store-down",
        requestId: REQUEST,
      });
      assert.strictEqual(run.status, "completed");
      assert.lengthOf(yield* outcomeRows(sql, runId), 0);

      yield* sql`DROP TRIGGER store_down`;
      assert.strictEqual((yield* interpreter.resumeRun(runId)).status, "completed");
      assert.lengthOf(yield* outcomeRows(sql, runId), 1);
    }).pipe(Effect.provide(interpreterWith(step)));
  });

  it.effect("a run that sent no provider turn or has no request records nothing", () =>
    Effect.gen(function* () {
      yield* migrate;
      const sql = yield* SqlClient.SqlClient;
      for (const [runId, context] of [
        ["run-no-turn", JSON.stringify({ requestId: REQUEST, outputs: {} })],
        ["run-no-request", JSON.stringify({ outputs: {} })],
      ] as const) {
        yield* endedRun(sql, runId, context);
        if (runId === "run-no-request") yield* dispatched(sql, runId, 1, "codex", "gpt-6", 0);
        assert.strictEqual(yield* recordTerminalRunOutcome(sql, runId), "skipped");
        assert.lengthOf(yield* outcomeRows(sql, runId), 0);
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("cancelling a waiting run records its outcome once", () => {
    const projectId = ProjectId.make("proj-cancel");
    const store = makeFakeWorkflowDefinitionStore();
    const workflow = createIntakeWorkflow(projectId);
    const published = store.seedPublished({
      ...workflow,
      nodes: [
        workflow.nodes[0]!,
        {
          nodeId: WorkflowNodeId.make("later-gate"),
          kind: "approval_gate",
          label: "Review",
          approvalGate: {
            gateId: "later-gate",
            requiredRole: "owner",
            promptTitle: "Ship it?",
            removableOnlyWithPermission: "remove_approval_gate",
          },
        },
      ],
      edges: [
        {
          edgeId: "to-gate",
          fromNodeId: workflow.nodes[0]!.nodeId,
          toNodeId: WorkflowNodeId.make("later-gate"),
        },
      ],
    });
    let db: SqlClient.SqlClient | undefined;
    const hooks = Layer.succeed(Interpreter.FactoryInterpreterHooks, {
      stepHandler: ({ runId }) =>
        dispatched(db!, runId, 1, "claude", "claude-sonnet", 0.3).pipe(
          Effect.orDie,
          Effect.as({ output: null }),
        ),
    });
    const services = Layer.mergeAll(
      makeWorkflowExecutionBridgeLayer(),
      ExecutionLedgerStore.layerWith({ checkBuilds: false }),
      Interpreter.layer.pipe(Layer.provide(Layer.mergeAll(store.layer, hooks))),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    return Effect.gen(function* () {
      yield* runWorkflowCompositionMigrations();
      yield* migrate;
      const sql = yield* SqlClient.SqlClient;
      db = sql;
      const starter = yield* WorkflowStarterPort;
      const interpreter = yield* WorkflowInterpreterPort;
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      (yield* WorkflowExecutionBridge).setDelegate({
        resolveEffectiveVersion: () => Effect.succeedSome(published),
        startInterpretedRun: interpreter.startInterpretedRun,
        getRunNodePin: interpreter.getRunNodePin,
      });
      const started = yield* starter.startWorkflow({
        projectId,
        workflowName: workflow.workflowId,
        idempotencyKey: "build",
        input: { requestId: "request", pmActorId: "owner" },
      });
      const run = Option.getOrThrow(
        yield* ledger.getCorrelationByRequest("request"),
      ).interpretedRunId!;
      assert.deepStrictEqual(
        yield* sql`SELECT status FROM factory_interpreter_runs WHERE run_id=${run}`,
        [{ status: "waiting_approval" }],
      );
      assert.lengthOf(yield* outcomeRows(sql, run), 0, "a waiting run has not ended");

      yield* starter.cancelRun(started.runId, "Settled by a project owner.");
      yield* starter.cancelRun(started.runId, "Settled by a project owner.");

      const rows = yield* sql<{ readonly harness_family: string; readonly request_id: string }>`
        SELECT harness_family, request_id FROM factory_run_outcomes WHERE run_id = ${run}
      `;
      assert.deepStrictEqual(rows, [
        { harness_family: "anthropic_claude_code", request_id: "request" },
      ]);
    }).pipe(Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))));
  });
});
