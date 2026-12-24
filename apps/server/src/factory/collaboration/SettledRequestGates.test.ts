// oxlint-disable effecttsgo/node-builtin-import -- One test builds a real repository and worktrees.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, beforeEach, it, vi } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { createIntakeWorkflow } from "@t3tools/contracts/factoryAuthoring";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { LeasePort, LeasePortError } from "../fleet/leases/LeasePort.ts";
import { makeInProcessWorkflowStarterLayer } from "../intake/IntakeRuntime.ts";
import {
  makeWorkflowExecutionBridgeLayer,
  WorkflowExecutionBridge,
  WorkflowStarterPort,
} from "../workflows/WorkflowStarterPort.ts";
import { makeFakeWorkflowDefinitionStore } from "../authoring/fakes/FakeAuthoringPorts.ts";
import { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";
import type { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import * as WorktreeSessionCoordinator from "../execution/WorktreeSessionCoordinator.ts";
import { restartWorkspaceBinding } from "../execution/WorktreeSessionCoordinator.ts";
import * as YoloYeetModeService from "../ideation/YoloYeetModeService.ts";
import { StepFailed } from "../interpreter/ControlFlowExecutor.ts";
import * as Interpreter from "../interpreter/FactoryWorkflowInterpreter.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import * as FactoryAgentSendGate from "../steering/FactoryAgentSendGate.ts";
import * as FactoryStockSendGate from "../steering/FactoryStockSendGate.ts";
import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";
import * as SteeringClassification from "../steering/SteeringClassification.ts";
import * as SteeringClassifierModel from "../steering/SteeringClassifierModel.ts";
import * as SteeringReceipts from "../steering/SteeringReceipts.ts";
import * as SteeringResolution from "../steering/SteeringResolution.ts";
import * as SteeringUpstreamDelivery from "../steering/SteeringUpstreamDelivery.ts";
import * as FakeSteeringClassifierModel from "../steering/testing/FakeSteeringClassifierModel.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import { collaborationMigration } from "./Migration.ts";
import { isRequestSettled, requestPause } from "./RequestSettled.ts";

const factoryOn = Layer.succeed(
  ConfigProvider.ConfigProvider,
  ConfigProvider.fromUnknown({ T3CODE_FACTORY: true, T3CODE_FACTORY_EXECUTION_ENABLED: "1" }),
);

// These tests are about other gates; builds are on for every project here.
beforeEach(() => void vi.stubEnv("T3CODE_FACTORY_EXECUTION_ENABLED", "1"));
afterEach(() => void vi.unstubAllEnvs());
const gates = Layer.mergeAll(FactoryAgentSendGate.layer, FactoryStockSendGate.layer).pipe(
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provideMerge(FactoryCoordinator.layer),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provide(SteeringIdentity.layer),
  Layer.provide(factoryOn),
);

/** What settle and reopen leave for the gates to read. */
const settled = (requestId: string, through: number | null) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO factory_collab_shared(project,request,settled_through)
      VALUES ('project', ${requestId}, ${through})
      ON CONFLICT(project,request) DO UPDATE SET settled_through=excluded.settled_through`,
  );

/** What defer leaves for the gates to read: held until `untilMs`, or until resumed when null. */
const deferred = (requestId: string, untilMs: number | null) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO factory_collab_shared(project,request,deferred_reason,
        deferred_until_ms,deferred_by,deferred_at_ms)
      VALUES ('project', ${requestId}, 'Waiting on the design review', ${untilMs}, 'owner', 0)
      ON CONFLICT(project,request) DO UPDATE SET deferred_reason=excluded.deferred_reason,
        deferred_until_ms=excluded.deferred_until_ms, deferred_by=excluded.deferred_by,
        deferred_at_ms=excluded.deferred_at_ms`,
  );

const thread = (threadId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => {
    const payload = {
      createdBy: "user",
      creationSource: "web",
      lineage: {
        relationshipToParent: null,
        rootThreadId: threadId,
        parentThreadId: null,
        workflowStep: false,
      },
    };
    return sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${threadId}, 'project', ${threadId}, 'codex', 'full-access', 'default',
        '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z', ${JSON.stringify(payload)}
      )
    `;
  });

/** The request's builder, now idle: settle cancelled its run, so nothing is running. */
const settledRequest = Effect.gen(function* () {
  yield* thread("request");
  yield* thread("elsewhere");
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO factory_threads (thread_id, request_id, step_id, label)
    VALUES ('request', 'request', 'step:build', 'Build')`;
  yield* settled("request", 3);
});

let next = 0;
const message = (threadId: string, extra: Record<string, unknown> = {}) => ({
  type: "message.dispatch",
  commandId: CommandId.make(`command:settled:${(next += 1)}`),
  threadId,
  messageId: `message:settled:${next}`,
  createdBy: "agent",
  ...extra,
});

const fire = (command: ReturnType<typeof message>) =>
  Effect.flatMap(FactoryAgentSendGate.FactoryAgentSendGate, (gate) =>
    gate.guard(command)(Effect.void),
  ).pipe(Effect.exit);

const agentScope = (sender: string): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "test",
  thread: {
    threadId: ThreadId.make(sender),
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const sendAs = (sender: string, command: ReturnType<typeof message>) =>
  fire(command).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, agentScope(sender)),
  );

const personSends = (command: ReturnType<typeof message>) =>
  Effect.flatMap(FactoryStockSendGate.FactoryStockSendGate, (gate) =>
    gate.guard(command, {
      sessionId: AuthSessionId.make("session-1"),
      subject: "desktop",
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    })(Effect.void),
  ).pipe(Effect.exit);

const refusedSaying = (exit: Exit.Exit<void, unknown>, text: string) => {
  assert.isTrue(Exit.isFailure(exit), "expected the send to be refused");
  assert.include(String(Exit.isFailure(exit) && exit.cause), text);
};

/** A deferred request names its own pause: nobody settled it, and no owner needs to reopen it. */
const refusedAsDeferred = (exit: Exit.Exit<void, unknown>) => {
  refusedSaying(exit, "deferred");
  // This file's command ids read "command:settled:<n>"; only the refusal's own words count.
  const shown = String(Exit.isFailure(exit) && exit.cause).replaceAll(/command:settled:\d+/g, "");
  assert.notInclude(shown, "settled");
};

it.effect("answers whether the owner settled a request, and no again after reopen", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    assert.isFalse(yield* isRequestSettled(sql, "request"));
    yield* settled("request", 3);
    assert.isTrue(yield* isRequestSettled(sql, "request"));
    assert.isFalse(yield* isRequestSettled(sql, "elsewhere"));
    yield* settled("request", null);
    assert.isFalse(yield* isRequestSettled(sql, "request"));
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

// Settle cancels the build, so the request stops counting as running. These gates refused sends
// only to a running request; a settled one must refuse them too until it is reopened.
it.effect("refuses a scheduled send into a settled request, and records why", () =>
  Effect.gen(function* () {
    yield* settledRequest;
    const sql = yield* SqlClient.SqlClient;
    const scheduled = message("request", { scheduledTaskId: "schedule-1" });
    refusedSaying(yield* fire(scheduled), "settled");
    assert.deepEqual(
      yield* sql`SELECT reason FROM factory_steering_schedule_refusals
        WHERE command_id=${scheduled.commandId}`,
      [{ reason: "request_settled" }],
    );
    assert.isTrue(Exit.isSuccess(yield* fire(message("elsewhere", { scheduledTaskId: "s" }))));
    yield* settled("request", null);
    assert.isTrue(Exit.isSuccess(yield* fire(message("request", { scheduledTaskId: "s" }))));
  }).pipe(Effect.provide(gates)),
);

it.effect("refuses an agent's send into a settled request until it is reopened", () =>
  Effect.gen(function* () {
    yield* settledRequest;
    refusedSaying(yield* sendAs("elsewhere", message("request")), "settled");
    assert.isTrue(Exit.isSuccess(yield* sendAs("request", message("elsewhere"))));
    yield* settled("request", null);
    assert.isTrue(Exit.isSuccess(yield* sendAs("elsewhere", message("request"))));
  }).pipe(Effect.provide(gates)),
);

it.effect("refuses a person's stock Send into a settled request, pointing to reopen", () =>
  Effect.gen(function* () {
    yield* settledRequest;
    refusedSaying(
      yield* personSends(message("request", { createdBy: "user" })),
      "A project owner can reopen it to continue.",
    );
    assert.isTrue(Exit.isSuccess(yield* personSends(message("elsewhere", { createdBy: "user" }))));
    yield* settled("request", null);
    assert.isTrue(Exit.isSuccess(yield* personSends(message("request", { createdBy: "user" }))));
  }).pipe(Effect.provide(gates)),
);

it.effect(
  "answers that a deferred request is paused until its time, and that settle outranks it",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* deferred("request", 5_000);
      assert.strictEqual(yield* requestPause(sql, "request"), "deferred");
      assert.isNull(yield* requestPause(sql, "elsewhere"));
      yield* settled("request", 3);
      assert.strictEqual(yield* requestPause(sql, "request"), "settled");
      yield* settled("request", null);
      yield* TestClock.adjust(5_000);
      assert.isNull(yield* requestPause(sql, "request"), "its time has come");
      yield* deferred("request", null);
      yield* TestClock.adjust(1_000_000);
      assert.strictEqual(yield* requestPause(sql, "request"), "deferred", "held until resumed");
    }).pipe(Effect.provide(Sqlite.layerMemory)),
);

// Defer stops new turns and charges until the deferral's time, or until someone resumes it. Each
// refusal names the deferral, never a settle the owner would have to reopen.
it.effect("refuses scheduled, agent and stock sends into a deferred request until its time", () =>
  Effect.gen(function* () {
    yield* thread("request");
    yield* thread("elsewhere");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO factory_threads (thread_id, request_id, step_id, label)
      VALUES ('request', 'request', 'step:build', 'Build')`;
    yield* deferred("request", 5_000);
    const scheduled = message("request", { scheduledTaskId: "schedule-1" });
    refusedAsDeferred(yield* fire(scheduled));
    assert.deepEqual(
      yield* sql`SELECT reason FROM factory_steering_schedule_refusals
        WHERE command_id=${scheduled.commandId}`,
      [{ reason: "request_deferred" }],
    );
    refusedAsDeferred(yield* sendAs("elsewhere", message("request")));
    refusedAsDeferred(yield* personSends(message("request", { createdBy: "user" })));
    assert.isTrue(Exit.isSuccess(yield* personSends(message("elsewhere", { createdBy: "user" }))));
    yield* TestClock.adjust(5_000);
    assert.isTrue(Exit.isSuccess(yield* fire(message("request", { scheduledTaskId: "s" }))));
    assert.isTrue(Exit.isSuccess(yield* sendAs("elsewhere", message("request"))));
    assert.isTrue(Exit.isSuccess(yield* personSends(message("request", { createdBy: "user" }))));
  }).pipe(Effect.provide(gates)),
);

// Settle cancels the correlation. A turn reserved before that, or a caller that brings no lease
// check of its own, must still be refused when it comes to launch: nothing new is sent or charged.
it.effect("starts no turn for a request settle cancelled, even one reserved before it", () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const layer = Layer.mergeAll(
    sqlite,
    ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite)),
  );
  const budget = {
    checkCanProceed: () => Effect.succeed({ allowed: true }),
    getBudgetUsage: () => Effect.succeed({ projectBudget: null, requestBudget: null }),
  } as unknown as BudgetEnforcementPort["Service"];
  return Effect.gen(function* () {
    yield* runMigrations();
    yield* runFactoryExecutionMigrations();
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
    yield* sql`INSERT INTO factory_execution_correlations
      (correlation_id,project_id,request_id,outer_run_id,status,created_at_ms,updated_at_ms)
      VALUES ('corr','project','request','run-1','running',1,1)`;
    yield* sql`INSERT INTO factory_dispatch_outbox
      (dispatch_id,correlation_id,node_id,step_id,attempt_id,provider_family,model,status,
       created_at_ms,updated_at_ms,project_id,request_id,input_digest)
      VALUES ('dispatch','corr','build','build','attempt','codex','gpt-5-codex','reserved',
       5,5,'project','request',${"a".repeat(64)})`;
    const reservation = { dispatchId: "dispatch", inputDigest: "a".repeat(64), createdAtMs: 5 };
    yield* ledger.verifyDispatchStart(reservation, budget);
    yield* sql`UPDATE factory_execution_correlations SET status='cancelled'`;
    const refused = yield* Effect.exit(
      Effect.flip(ledger.verifyDispatchStart(reservation, budget)),
    );
    assert.isTrue(Exit.isSuccess(refused), "expected the turn to be refused at launch");
    assert.strictEqual(Exit.isSuccess(refused) && refused.value.reason, "step_stopped");
  }).pipe(Effect.provide(layer));
});

// Settle cancelled the run and cleanup may then have removed its workspace. Reopen starts the
// build again, so it must bind a fresh workspace rather than the cancelled one.
it.effect("reopens a settled build in a fresh workspace after cleanup removed the old one", () => {
  const projectId = ProjectId.make("reopen");
  const store = makeFakeWorkflowDefinitionStore();
  const workflow = createIntakeWorkflow(projectId);
  const published = store.seedPublished({
    ...workflow,
    nodes: workflow.nodes.slice(0, 1),
    edges: [],
  });
  const launches: string[] = [];
  const hooks = Layer.succeed(Interpreter.FactoryInterpreterHooks, {
    stepHandler: ({ runId }) =>
      Effect.gen(function* () {
        launches.push(runId);
        if (launches.length === 1)
          return yield* new StepFailed({ reason: "store", message: "Stopped by settle." });
        return { output: null };
      }),
  });
  const services = Layer.mergeAll(
    makeWorkflowExecutionBridgeLayer(),
    ExecutionLedgerStore.layerWith({ checkBuilds: false }),
    Interpreter.layer.pipe(Layer.provide(Layer.mergeAll(store.layer, hooks))),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  return Effect.gen(function* () {
    yield* runWorkflowCompositionMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runInterpreterMigrations();
    const starter = yield* WorkflowStarterPort;
    const interpreter = yield* WorkflowInterpreterPort;
    const bridge = yield* WorkflowExecutionBridge;
    const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
    const sql = yield* SqlClient.SqlClient;
    bridge.setDelegate({
      resolveEffectiveVersion: () => Effect.succeedSome(published),
      startInterpretedRun: interpreter.startInterpretedRun,
      getRunNodePin: interpreter.getRunNodePin,
    });
    const admit = (idempotencyKey: string) =>
      starter.startWorkflow({
        projectId,
        workflowName: workflow.workflowId,
        idempotencyKey,
        input: { requestId: "request", pmActorId: "owner" },
      });
    yield* Effect.exit(admit("build"));
    const first = Option.getOrThrow(yield* ledger.getCorrelationByRequest("request"));
    yield* ledger.updateCorrelation(first.correlationId, {
      workspacePath: "/worktrees/swept",
      baseSha: "b".repeat(40),
      preRunTreeSha: "c".repeat(40),
      prBranch: `factory/${first.correlationId}`,
    });
    // What settle's cancelRun leaves behind.
    yield* sql`UPDATE factory_execution_correlations SET status='cancelled'
      WHERE correlation_id=${first.correlationId}`;
    const reopened = yield* admit("build#restart-1");
    const bound = Option.getOrThrow(yield* ledger.getCorrelationById(first.correlationId));
    assert.strictEqual(bound.outerRunId, reopened.runId);
    assert.isNull(bound.workspacePath, "reopen must not reuse the swept workspace");
    assert.isNull(bound.baseSha);
    assert.isNull(bound.preRunTreeSha);
    assert.strictEqual(
      bound.prBranch,
      restartWorkspaceBinding(first.correlationId, reopened.runId).prBranch,
    );
    assert.deepStrictEqual(launches, [first.interpretedRunId, bound.interpretedRunId]);
  }).pipe(Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))));
});

// A steering correction waiting for its step's turn to end must not start a new run once the
// owner settled the request; after reopen it is sent as before.
it.effect(
  "sends no steering continuation into a settled or deferred request until it may run",
  () => {
    const projectId = ProjectId.make("project");
    const runId = RunId.make("run:build");
    const sent: Array<string> = [];
    const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadRecords: () =>
        Effect.succeed({
          thread: { projectId },
          runs: [{ id: runId, status: "completed" }],
        } as never),
      sendToThread: (input) =>
        Effect.sync(() => sent.push(input.messageId)).pipe(Effect.andThen(Effect.die("sent"))),
    });
    const continueAfter = (messageId: string) =>
      Effect.flatMap(SteeringUpstreamDelivery.makePort, (port) =>
        port.continueAfter({
          target: {
            threadId: ThreadId.make("builder"),
            runId,
            requestId: FactoryRequestId.make("request"),
            attemptId: FactoryAttemptId.make("attempt"),
          },
          commandIds: [CommandId.make("command:steer")],
          messageId: MessageId.make(messageId),
          text: "Use the blue button.",
        }),
      ).pipe(Effect.exit);
    return Effect.gen(function* () {
      yield* settled("request", 3);
      const refused = yield* continueAfter("message:settled");
      assert.deepEqual(sent, [], "a settled request must not get a continuation");
      assert.isTrue(Exit.isSuccess(refused) && refused.value === "refused");
      yield* settled("request", null);
      yield* continueAfter("message:reopened");
      assert.deepEqual(sent, ["message:reopened"]);
      // A deferral holds the correction too, until its time comes.
      yield* deferred("request", 5_000);
      const held = yield* continueAfter("message:deferred");
      assert.deepEqual(
        sent,
        ["message:reopened"],
        "a deferred request must not get a continuation",
      );
      assert.isTrue(Exit.isSuccess(held) && held.value === "refused");
      yield* TestClock.adjust(5_000);
      yield* continueAfter("message:due");
      assert.deepEqual(sent, ["message:reopened", "message:due"]);
    }).pipe(
      Effect.provide(
        Layer.merge(threads, Layer.mock(ProviderInstanceRegistry)({})).pipe(
          Layer.provideMerge(Sqlite.layerMemory),
        ),
      ),
    );
  },
);

// A correction held for a decision escalates to its author, then the owner. While the request is
// settled nobody is chased about it; it stays held and escalates again once reopened.
it.effect("escalates no hold of a settled request, and resumes after reopen", () => {
  const requestId = FactoryRequestId.make("request");
  const layer = SteeringResolution.layerWith(SteeringResolution.DEFAULT_ESCALATION_DEADLINES).pipe(
    Layer.provideMerge(Layer.mergeAll(SteeringClassification.layer, SteeringReceipts.layer)),
    Layer.provideMerge(
      Layer.succeed(
        SteeringClassifierModel.SteeringClassifierModel,
        FakeSteeringClassifierModel.make(() =>
          Effect.succeed({
            classification: "ambiguous" as const,
            confidence: 0.95,
            affectedStepIds: [],
            constraints: [],
          }),
        ),
      ),
    ),
    Layer.provideMerge(FactoryDrainControl.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(
      FakeSteeringCoordinator.layer({
        step: { _tag: "Active", currentAttemptId: FactoryAttemptId.make("attempt:1") },
        owner: SteeringAuthorId.make("owner:olga"),
      }),
    ),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );
  return Effect.gen(function* () {
    yield* collaborationMigration;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_collab_shared ADD COLUMN settled_through INTEGER`;
    const send = {
      commandId: CommandId.make("command:held"),
      author: SteeringAuthorId.make("pm:alice"),
      requestId,
      target: {
        stepId: FactoryStepId.make("step:build"),
        seenAttemptId: FactoryAttemptId.make("attempt:1"),
      },
      expectedIntentRevision: FactoryIntentRevision.make(0),
      kind: "steer" as const,
      content: "Use the blue button.",
    };
    yield* (yield* SteeringReceipts.SteeringReceipts).receive(send);
    yield* (yield* SteeringClassification.SteeringClassification).classify(send.commandId);
    const resolution = yield* SteeringResolution.SteeringResolution;
    yield* settled(requestId, 3);
    yield* TestClock.adjust("10 hours");
    assert.strictEqual(yield* resolution.escalateDue, 0, "a settled request's hold must wait");
    yield* settled(requestId, null);
    assert.strictEqual(yield* resolution.escalateDue, 1);
  }).pipe(Effect.provide(layer));
});

// A user's workflow can run past the pull request it opened, or past its merge, to a later gate.
// Settle must stop that run and its gate's wakeup, and leave the PR and its state as they are.
it.effect.each([
  { status: "pr_opened", named: "open PR", merge: null },
  { status: "merged", named: "merged PR", merge: "squash" },
] as const)("stops a settled build's run past its $named and leaves the PR as it is", (pr) => {
  const projectId = ProjectId.make("past-pr");
  const store = makeFakeWorkflowDefinitionStore();
  const workflow = createIntakeWorkflow(projectId);
  const published = store.seedPublished({
    ...workflow,
    nodes: workflow.nodes.slice(0, 1),
    edges: [],
  });
  const launches: string[] = [];
  const hooks = Layer.succeed(Interpreter.FactoryInterpreterHooks, {
    stepHandler: ({ runId }) =>
      Effect.sync(() => launches.push(runId)).pipe(Effect.as({ output: null })),
  });
  const services = Layer.mergeAll(
    makeWorkflowExecutionBridgeLayer(),
    ExecutionLedgerStore.layerWith({ checkBuilds: false }),
    Interpreter.layer.pipe(Layer.provide(Layer.mergeAll(store.layer, hooks))),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  return Effect.gen(function* () {
    yield* runWorkflowCompositionMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runInterpreterMigrations();
    const starter = yield* WorkflowStarterPort;
    const interpreter = yield* WorkflowInterpreterPort;
    const bridge = yield* WorkflowExecutionBridge;
    const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
    const sql = yield* SqlClient.SqlClient;
    bridge.setDelegate({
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
    const built = Option.getOrThrow(yield* ledger.getCorrelationByRequest("request"));
    const run = built.interpretedRunId;
    assert.isNotNull(run);
    // The PR is open and the run waits at a later gate.
    yield* sql`UPDATE factory_workflow_starter_runs SET status='running', ended_at_ms=NULL
      WHERE run_id=${started.runId}`;
    yield* sql`UPDATE factory_execution_correlations SET status=${pr.status}, pr_number=7,
        merge_method=${pr.merge}, merge_commit_sha=${pr.merge && "a".repeat(40)}
      WHERE correlation_id=${built.correlationId}`;
    yield* sql`UPDATE factory_interpreter_runs SET status='waiting_approval' WHERE run_id=${run}`;
    yield* sql`INSERT INTO factory_approval_wakeups
      (wakeup_id,decision_id,correlation_id,interpreted_run_id,gate_id,intent_revision,status,created_at_ms)
      VALUES ('wakeup','decision',${built.correlationId},${run},'later-gate',0,'pending',1)`;
    const before = launches.length;

    yield* starter.cancelRun(started.runId, "Settled by a project owner.");

    assert.deepStrictEqual(
      yield* sql`SELECT status, pr_number FROM factory_execution_correlations
        WHERE correlation_id=${built.correlationId}`,
      [{ status: pr.status, pr_number: 7 }],
      "settle leaves the PR as it is",
    );
    assert.deepStrictEqual(
      yield* sql`SELECT status FROM factory_interpreter_runs WHERE run_id=${run}`,
      [{ status: "cancelled" }],
    );
    assert.deepStrictEqual(
      yield* sql`SELECT status FROM factory_approval_wakeups WHERE wakeup_id='wakeup'`,
      [{ status: "cancelled" }],
      "the later gate's approval must not wake the run",
    );
    yield* interpreter.resumeRun(FactoryRunId.make(run!));
    assert.strictEqual(launches.length, before, "a settled run starts no further turn");
  }).pipe(Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))));
});

const git = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Factory Test",
      "-c",
      "user.email=test@factory.local",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  ).trim();

// Worktree layer only: starter admission is not exercised here. Reopen binds the correlation with
// restartWorkspaceBinding ("reopens a settled build in a fresh workspace…" proves that), so a
// worktree settle left with uncommitted edits is neither reused nor deleted.
it.effect("binds a reopened build's worktree beside the settled one, keeping its edits", () => {
  const unused = () => Effect.fail(new LeasePortError({ reason: "store", message: "unused" }));
  const leases = Layer.succeed(
    LeasePort,
    LeasePort.of({
      acquire: unused,
      renew: unused,
      release: unused,
      revokeForWorker: () => Effect.succeed([]),
      verifyActiveFence: () => Effect.succeed({ valid: true }),
      getActiveLease: () => Effect.succeedNone,
      listLeases: () => Effect.succeed([]),
    }),
  );
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));
  const services = Layer.mergeAll(
    ledger,
    WorktreeSessionCoordinator.layer.pipe(
      Layer.provide(
        Layer.mergeAll(ledger, leases, YoloYeetModeService.layer.pipe(Layer.provide(sqlite))),
      ),
    ),
  ).pipe(Layer.provideMerge(sqlite));
  const repo = Effect.acquireRelease(
    Effect.sync(() => {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-settle-dirty-"));
      const repoPath = NodePath.join(tempDir, "repo");
      const worktreeRoot = NodePath.join(tempDir, "worktrees");
      NodeFS.mkdirSync(repoPath, { recursive: true });
      NodeFS.mkdirSync(worktreeRoot);
      git(repoPath, ["init", "-b", "main"]);
      NodeFS.writeFileSync(NodePath.join(repoPath, "README.md"), "# Demo\n");
      git(repoPath, ["add", "."]);
      git(repoPath, ["commit", "-m", "initial"]);
      return { tempDir, repoPath, worktreeRoot };
    }),
    ({ tempDir }) => Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
  );
  return Effect.gen(function* () {
    const { repoPath, worktreeRoot } = yield* repo;
    yield* runFactoryExecutionMigrations();
    const book = yield* ExecutionLedgerStore.ExecutionLedgerStore;
    const coordinator = yield* WorktreeSessionCoordinator.WorktreeSessionCoordinator;
    yield* book.createCorrelation({
      correlationId: "corr",
      projectId: "proj",
      requestId: "request",
    });
    const prepare = Effect.fn(function* () {
      const bound = Option.getOrThrow(yield* book.getCorrelationById("corr"));
      return yield* coordinator.prepareSession({
        repoPath,
        worktreeRoot,
        correlationId: "corr",
        baseRef: "main",
        ...(bound.prBranch ? { branchName: bound.prBranch } : {}),
      });
    });
    const settledAt = yield* prepare();
    const edit = NodePath.join(settledAt.workspacePath, "half-built.txt");
    NodeFS.writeFileSync(edit, "not committed");
    yield* book.updateCorrelation("corr", { status: "cancelled" });
    yield* book.updateCorrelation("corr", restartWorkspaceBinding("corr", "run-2"));

    const reopenedAt = yield* prepare();
    assert.notStrictEqual(reopenedAt.workspacePath, settledAt.workspacePath);
    const branchOf = (path: string) => git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
    assert.notStrictEqual(branchOf(reopenedAt.workspacePath), branchOf(settledAt.workspacePath));
    assert.strictEqual(NodeFS.readFileSync(edit, "utf8"), "not committed");
    assert.isFalse(NodeFS.existsSync(NodePath.join(reopenedAt.workspacePath, "half-built.txt")));
    assert.include(git(settledAt.workspacePath, ["status", "--porcelain"]), "half-built.txt");
  }).pipe(Effect.scoped, Effect.provide(services));
});
