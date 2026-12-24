import { assert, it } from "@effect/vitest";
import { PositiveInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import { createIntakeWorkflow, FactoryAuthoringError } from "@t3tools/contracts/factoryAuthoring";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeFakeWorkflowDefinitionStore,
  makeFakeWorkflowInterpreter,
} from "../authoring/fakes/FakeAuthoringPorts.ts";
import { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import * as Dispatcher from "../execution/ProviderMeteredDispatcher.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as Ledger from "../execution/ExecutionLedgerStore.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import { runSchedulerMigrations } from "../fleet/scheduler/SchedulerMigrations.ts";
import {
  LOCAL_COORDINATOR_WORKER_ID,
  LOCAL_COORDINATOR_PAUSED,
} from "../execution/LocalCoordinatorWorker.ts";
import { restartWorkspaceBinding } from "../execution/WorktreeSessionCoordinator.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { runIntakeMigrations } from "./core/IntakeMigrations.ts";
import * as Outbox from "./core/IntakeOutboxWorker.ts";
import * as IntakeStore from "./core/IntakeStore.ts";
import { StepFailed } from "../interpreter/ControlFlowExecutor.ts";
import * as Interpreter from "../interpreter/FactoryWorkflowInterpreter.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import { makeInProcessWorkflowStarterLayer } from "./IntakeRuntime.ts";
import { IntakeStorePort } from "./core/IntakeStorePort.ts";
import {
  makeWorkflowExecutionBridgeLayer,
  WorkflowExecutionBridge,
  WorkflowStarterPort,
} from "../workflows/WorkflowStarterPort.ts";

const enqueue = (store: IntakeStorePort["Service"], projectId: ProjectId, workflowName: string) =>
  store.ingestBatchAtomic({
    projectId,
    pluginName: "bugsnag",
    items: [
      {
        projectId,
        source: "bugsnag",
        incidentKey: "custom",
        occurrenceKey: "first",
        trigger: "first_seen",
        idempotencyKey: `install/${projectId}/bugsnag/custom/first/first_seen`,
        redactedSummary: "Crash",
        sourceRecordUrl: null,
        externalPayloadRef: {
          digestSha256: "a".repeat(64),
          redactedFieldCount: 0,
          vendorEventId: TrimmedNonEmptyString.make("event"),
        },
        severity: "high",
        observedAtMs: 1,
        workflowName,
        outboxPayload: {},
      },
    ],
    nowMs: 1,
  });

const occupyWorker = Effect.fnUntraced(function* (kind: "lease" | "placement") {
  yield* runFleetMigrations();
  yield* runSchedulerMigrations();
  const sql = yield* SqlClient.SqlClient;
  const id = LOCAL_COORDINATOR_WORKER_ID;
  yield* sql`INSERT INTO factory_fleet_workers
    (worker_id,host_name,os,labels_json,capabilities_json,interactive_slots_total,headless_slots_total,status,isolation_mode,enrolled_at_ms)
    VALUES (${id},'fixture','linux','{}','["headless.build"]',0,1,'active','os_user_and_exclusive_slot',1)`;
  if (kind === "lease") {
    yield* sql`INSERT INTO factory_fleet_leases
      (lease_id,worker_id,project_id,request_id,run_id,step_id,attempt_id,slot_id,pool_kind,fence_token,
       emitter_id,emitter_epoch,acquired_at_ms,expires_at_ms,active)
      VALUES ('lease',${id},'feature','ticket','run','step','attempt','slot','headless',1,'worker',1,1,900000,1)`;
  } else {
    yield* sql`INSERT INTO factory_scheduler_slots
      (slot_id,worker_id,pool_kind,occupied_by_request_id,occupied_by_run_id,occupied_by_step_id,occupied_by_project_id,assigned_at_ms)
      VALUES ('slot',${id},'headless','ticket','run','step','feature',1)`;
  }
});

it.effect(
  "keeps a custom intake pending through an offline bridge and an unpublished retry",
  () => {
    const projectId = ProjectId.make("custom");
    const services = Layer.mergeAll(
      IntakeStore.layerWith({ maxOutboxAttempts: 3 }),
      makeInProcessWorkflowStarterLayer(),
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          NodeSqliteClient.layer({ filename: ":memory:" }),
          makeWorkflowExecutionBridgeLayer(),
        ),
      ),
    );
    return Effect.gen(function* () {
      yield* runIntakeMigrations();
      yield* runWorkflowCompositionMigrations();
      const store = yield* IntakeStorePort;
      const worker = yield* Outbox.IntakeOutboxWorker;
      const bridge = yield* WorkflowExecutionBridge;
      yield* enqueue(store, projectId, "factory.custom");
      yield* runFactorySteeringMigrations();
      const sql = yield* SqlClient.SqlClient;
      const mode = (next: string) =>
        sql`INSERT INTO factory_steering_control_changes (mode,previous_mode,set_by,role,set_at,reason)
          VALUES (${next},'open','pm','owner','now','drill')`;
      yield* mode("drain");
      assert.strictEqual((yield* worker.drainOnce({ nowMs: 2 })).claimedCount, 0);
      yield* mode("open");
      const first = yield* worker.drainOnce({ nowMs: 2, limit: 1 });
      assert.strictEqual(first.dispatchedCount, 0);
      assert.include(first.failures[0]?.message ?? "", "workflow service is unavailable");
      const starter = yield* WorkflowStarterPort;
      const direct = yield* Effect.flip(
        starter.startWorkflow({
          projectId,
          workflowName: "factory.custom",
          idempotencyKey: `install/${projectId}/bugsnag/custom/first/first_seen`,
          input: {},
        }),
      );
      assert.strictEqual(direct.reason, "invalid_input");
      // A pre-migration receipt can still be reconciled from the original outbox.
      yield* sql`UPDATE factory_workflow_starter_runs SET admission_digest=NULL`;
      const interpreter = makeFakeWorkflowInterpreter({
        definitionStore: makeFakeWorkflowDefinitionStore().service,
      });
      bridge.setDelegate({
        resolveEffectiveVersion: () => Effect.succeedNone,
        startInterpretedRun: interpreter.service.startInterpretedRun,
        getRunNodePin: interpreter.service.getRunNodePin,
      });
      yield* mode("freeze");
      assert.strictEqual((yield* worker.drainOnce({ nowMs: 100_000 })).claimedCount, 0);
      yield* mode("open");
      const retry = yield* worker.drainOnce({ nowMs: 100_000, limit: 1 });
      assert.strictEqual(retry.dispatchedCount, 0);
      assert.include(retry.failures[0]?.message ?? "", "publish factory.custom");
      assert.deepStrictEqual(
        yield* sql`SELECT s.status, o.attempts, o.dispatched_run_id
          FROM factory_intake_outbox o JOIN factory_workflow_starter_runs s USING (workflow_name, idempotency_key)`,
        [{ status: "pending", attempts: 2, dispatched_run_id: null }],
      );
      yield* runFactoryExecutionMigrations();
      const ledger = yield* Ledger.ExecutionLedgerStore.pipe(
        Effect.provide(Ledger.layerWith({ checkBuilds: false })),
      );
      const [receipt] = yield* sql<{
        run_id: string;
      }>`SELECT run_id FROM factory_workflow_starter_runs`;
      yield* ledger.createCorrelation({
        projectId,
        requestId: "custom",
        outerRunId: receipt!.run_id,
        interpretedRunId: "active",
        status: "running",
      });
      yield* mode("drain");
      const [claim] = yield* store.claimPendingOutbox({ nowMs: 200_000, limit: 1 });
      assert.isDefined(claim);
      yield* mode("freeze");
      yield* store.markOutboxFailed!({
        outboxId: claim!.outboxId,
        expectedClaimedAtMs: 200_000,
        nowMs: 200_001,
      });
      assert.deepStrictEqual(yield* sql`SELECT attempts FROM factory_intake_outbox`, [
        { attempts: 2 },
      ]);
      assert.strictEqual((yield* worker.drainOnce({ nowMs: 300_000 })).claimedCount, 0);
      yield* mode("drain");
      const [lastClaim] = yield* store.claimPendingOutbox({ nowMs: 300_000, limit: 1 });
      assert.strictEqual(lastClaim?.attempts, 3);
      // The last attempt started successfully, but the worker stopped before acknowledgement.
      yield* sql`UPDATE factory_workflow_starter_runs SET status='running', error_message=NULL`;
      yield* mode("freeze");
      yield* occupyWorker("lease");
      const acknowledged = yield* worker.drainOnce({ nowMs: 400_000 });
      assert.strictEqual(acknowledged.deduplicatedCount, 1);
      assert.strictEqual(acknowledged.dispatchedCount, 1);
      assert.deepStrictEqual(
        yield* sql`SELECT status, attempts, dispatched_run_id FROM factory_intake_outbox`,
        [{ status: "dispatched", attempts: 3, dispatched_run_id: receipt!.run_id }],
      );
      yield* mode("open");
      yield* enqueue(store, ProjectId.make("waiting"), "factory.custom");
      yield* enqueue(store, ProjectId.make("expired"), "factory.custom");
      yield* sql`UPDATE factory_intake_outbox SET status='claimed', attempts=3, claimed_at_ms=1
        WHERE project_id='expired'`;
      assert.strictEqual((yield* worker.drainOnce({ nowMs: 400_001 })).claimedCount, 0);
      assert.deepStrictEqual(
        yield* sql`SELECT status, attempts FROM factory_intake_outbox WHERE project_id<>${projectId} ORDER BY project_id`,
        [
          { status: "failed", attempts: 3 },
          { status: "pending", attempts: 0 },
        ],
      );
    }).pipe(Effect.provide(Outbox.layer.pipe(Layer.provideMerge(services))));
  },
);

it.effect.each([
  "lost acceptance",
  "reserved correction at cap",
  "never launched",
  "accepted",
  "failed receipt",
  "settled",
  "debit failed",
  "interrupted",
  "write failed",
  "cap raised before restart",
  "replayed step failure",
  "killed, then restarted",
] as const)(
  "recovers the final intake attempt without launching or charging twice (%s)",
  (failure) => {
    const projectId = ProjectId.make("custom");
    const store = makeFakeWorkflowDefinitionStore();
    const workflow = createIntakeWorkflow(projectId);
    const published = store.seedPublished({
      ...workflow,
      nodes: workflow.nodes.slice(0, 1),
      edges: [],
    });
    const reservedCorrection = failure === "reserved correction at cap";
    let launches = 0;
    let lookups = 0;
    let recovering = false;
    const turn = {
      threadId: "thread",
      turnId: "turn",
      text: "done",
      status: "completed" as const,
      usage: { inputTokens: 5, outputTokens: 1, providerReportedCostUsd: 0.075 },
    };
    const transport = Layer.succeed(Dispatcher.AgentTurnTransportPort, {
      dispatchTurn: (request) =>
        Effect.gen(function* () {
          if (
            failure === "never launched" ||
            (reservedCorrection && !recovering && request.threadId)
          )
            return yield* Effect.interrupt;
          launches++;
          if (failure === "lost acceptance") return yield* Effect.interrupt;
          yield* request.onAccepted!(turn.threadId, turn.turnId);
          if (failure === "accepted" || failure === "killed, then restarted")
            return yield* Effect.interrupt;
          if (failure === "failed receipt") return { ...turn, status: "failed" as const };
          return turn;
        }),
      findReservation: () =>
        Effect.sync(() => {
          lookups++;
          return !reservedCorrection && launches === 1 ? turn : null;
        }),
      // A restart marks the dead process's turn interrupted.
      readAcceptedTurn: () =>
        Effect.succeed(
          failure === "killed, then restarted"
            ? {
                ...turn,
                status: "interrupted" as const,
                usage: { inputTokens: 0, outputTokens: 0, providerReportedCostUsd: 0 },
              }
            : turn,
        ),
    });
    const metering = (
      reservedCorrection ? Dispatcher.layerWith({ now: () => 10 }) : Dispatcher.layer
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          transport,
          Ledger.layerWith({ checkBuilds: false }),
          BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
        ),
      ),
    );
    const hooks = Layer.effect(
      Interpreter.FactoryInterpreterHooks,
      Effect.gen(function* () {
        const dispatcher = yield* Dispatcher.ProviderMeteredDispatcher;
        const ledger = yield* Ledger.ExecutionLedgerStore;
        return Interpreter.FactoryInterpreterHooks.of({
          stepHandler: ({ runId, requestId, node }) =>
            Effect.gen(function* () {
              const correlation = Option.getOrThrow(
                yield* ledger.getCorrelationByRequest(requestId!).pipe(Effect.orDie),
              );
              const result = yield* dispatcher
                .dispatchStep({
                  correlationId: correlation.correlationId,
                  projectId,
                  requestId: requestId!,
                  nodeId: node.nodeId,
                  stepId: node.nodeId,
                  attemptId: runId + ":" + node.nodeId,
                  providerFamily: "codex",
                  model: "gpt-5-codex",
                  prompt: "build",
                  ...(reservedCorrection
                    ? { outputSchema: Schema.Struct({ ok: Schema.Boolean }) }
                    : {}),
                })
                .pipe(
                  Effect.mapError((error) =>
                    // As the production step handler maps a settled receipt.
                    failure === "killed, then restarted" &&
                    Dispatcher.stepRefusalOutcome(error.reason) === "fail"
                      ? new StepFailed({ reason: "store", message: error.message })
                      : new FactoryAuthoringError({ reason: "store", message: error.message }),
                  ),
                );
              if (!recovering && failure === "settled") return yield* Effect.interrupt;
              if (failure === "replayed step failure")
                return yield* new StepFailed({
                  reason: "store",
                  message: "Worktree HEAD did not advance.",
                });
              return { output: result.text };
            }),
        });
      }),
    );
    const services = Layer.mergeAll(
      makeWorkflowExecutionBridgeLayer(),
      IntakeStore.layerWith({ maxOutboxAttempts: failure === "killed, then restarted" ? 5 : 1 }),
      Interpreter.layer.pipe(Layer.provide(Layer.mergeAll(store.layer, hooks))),
    ).pipe(
      Layer.provideMerge(metering),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    return Effect.gen(function* () {
      yield* runIntakeMigrations();
      yield* runWorkflowCompositionMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runInterpreterMigrations();
      yield* runOrgPolicyMigrations();
      const budget = yield* BudgetEnforcementPort;
      yield* budget.setBudgetCap({
        projectId,
        scopeKind: "project",
        scopeId: projectId,
        cap: {
          maxCostUsd: failure === "cap raised before restart" ? 0 : 1,
          maxTurns: reservedCorrection ? 2 : 1,
        },
      });
      const sql = yield* SqlClient.SqlClient;
      const worker = yield* Outbox.IntakeOutboxWorker;
      const interpreter = yield* WorkflowInterpreterPort;
      const bridge = yield* WorkflowExecutionBridge;
      bridge.setDelegate({
        resolveEffectiveVersion: () => Effect.succeedSome(published),
        startInterpretedRun: (input) =>
          interpreter
            .startInterpretedRun(input)
            .pipe(
              Effect.tap(() =>
                !recovering && failure === "interrupted" ? Effect.interrupt : Effect.void,
              ),
            ),
        getRunNodePin: interpreter.getRunNodePin,
      });
      yield* enqueue(yield* IntakeStorePort, projectId, workflow.workflowId);
      if (reservedCorrection) {
        assert.strictEqual((yield* Effect.exit(worker.drainOnce({ nowMs: 2 })))._tag, "Failure");
        assert.deepStrictEqual(
          yield* sql`SELECT status,turn_id FROM factory_dispatch_outbox ORDER BY attempt_id`,
          [
            { status: "completed", turn_id: "turn" },
            { status: "reserved", turn_id: null },
          ],
        );
        // The old process died before the correction launched. A cap was reached meanwhile.
        yield* sql`UPDATE factory_dispatch_outbox SET created_at_ms=1 WHERE status='reserved'`;
        yield* sql`UPDATE factory_workflow_starter_runs SET error_message='[budget_cap_reached]'`;
        yield* budget.setBudgetCap({
          projectId,
          scopeKind: "project",
          scopeId: projectId,
          cap: { maxCostUsd: 1, maxTurns: 1 },
        });
        assert.strictEqual(
          (yield* budget.getBudgetUsage({ projectId })).projectBudget?.exceededReason,
          "max_turns",
        );
        recovering = true;
        const result = yield* worker.drainOnce({ nowMs: 100_000 });
        assert.strictEqual(result.claimedCount, 1);
        assert.strictEqual(lookups, 1);
        assert.strictEqual(result.failedCount, 1);
        assert.include(result.failures[0]?.message ?? "", "[budget_cap_reached]");
        assert.strictEqual(launches, 1);
        const usage = (yield* budget.getBudgetUsage({ projectId })).projectBudget;
        assert.strictEqual(usage?.spentTurns, 1);
        assert.strictEqual(usage?.spentCostUsd, 0.075);
        return;
      }
      if (failure === "failed receipt") {
        const first = yield* worker.drainOnce({ nowMs: 2 });
        assert.include(
          first.failures[0]?.message ?? "",
          "Otherwise check the provider in Settings → Providers, then start again.",
        );
        assert.strictEqual(
          (yield* budget.getBudgetUsage({ projectId })).projectBudget?.exceededReason,
          "max_turns",
        );
        assert.deepStrictEqual(yield* sql`SELECT status FROM factory_intake_outbox`, [
          { status: "failed" },
        ]);
        assert.isEmpty(yield* IntakeStore.admissionBudgetHolds(sql));
        assert.strictEqual((yield* worker.drainOnce({ nowMs: 100_000 })).claimedCount, 0);
        assert.strictEqual(launches, 1);
        return;
      }
      if (failure === "killed, then restarted") {
        assert.strictEqual((yield* Effect.exit(worker.drainOnce({ nowMs: 2 })))._tag, "Failure");
        // The next process boots at 50, long before the claim's 60 s lease runs out.
        yield* occupyWorker("placement");
        yield* enqueue(yield* IntakeStorePort, ProjectId.make("waiting"), workflow.workflowId);
        const boot = { orphanedBeforeMs: 50 };
        assert.strictEqual((yield* worker.drainOnce({ nowMs: 50, ...boot })).claimedCount, 0);
        yield* (yield* Dispatcher.ProviderMeteredDispatcher).reconcileDispatches();
        recovering = true;
        const recovered = yield* worker.drainOnce({ nowMs: 51, ...boot });
        assert.strictEqual(recovered.deduplicatedCount, 1);
        assert.deepStrictEqual(
          yield* sql`SELECT status, attempts FROM factory_intake_outbox WHERE project_id='waiting'`,
          [{ status: "pending", attempts: 0 }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT o.status AS outbox, s.status AS starter, r.status AS interpreter
          FROM factory_intake_outbox o
          JOIN factory_workflow_starter_runs s ON s.idempotency_key=o.idempotency_key
          JOIN factory_execution_correlations c ON c.outer_run_id=s.run_id
          JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id`,
          [{ outbox: "dispatched", starter: "failed", interpreter: "failed" }],
        );
        assert.deepStrictEqual(yield* sql`SELECT status, cost_usd FROM factory_dispatch_outbox`, [
          { status: "interrupted", cost_usd: 0 },
        ]);
        assert.strictEqual(launches, 1);
        return;
      }
      if (failure === "replayed step failure") {
        for (const nowMs of [2, 100_000, 200_000]) yield* worker.drainOnce({ nowMs });
        assert.deepStrictEqual(
          yield* sql`SELECT o.status AS outbox, s.status AS starter, r.status AS interpreter,
            r.failure_reason AS reason FROM factory_intake_outbox o
          JOIN factory_workflow_starter_runs s ON s.idempotency_key=o.idempotency_key
          JOIN factory_execution_correlations c ON c.outer_run_id=s.run_id
          JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id`,
          [
            {
              outbox: "dispatched",
              starter: "failed",
              interpreter: "failed",
              reason: "Worktree HEAD did not advance.",
            },
          ],
        );
        assert.strictEqual(launches, 1);
        assert.strictEqual(
          (yield* budget.getBudgetUsage({ projectId })).projectBudget?.spentTurns,
          1,
        );
        return;
      }
      if (failure === "cap raised before restart") {
        yield* sql`CREATE TRIGGER lose_release BEFORE UPDATE ON factory_intake_outbox
          WHEN OLD.status='claimed' BEGIN SELECT RAISE(ABORT, 'lost claim release'); END`;
        const first = yield* worker.drainOnce({ nowMs: 2 });
        assert.strictEqual(first.failures[0]?.stage, "mark_failed");
        assert.strictEqual(launches, 0);
        assert.strictEqual((yield* IntakeStore.admissionBudgetHolds(sql))[0]?.scope, "project");
        yield* sql`DROP TRIGGER lose_release`;
        yield* budget.setBudgetCap({
          projectId,
          scopeKind: "project",
          scopeId: projectId,
          cap: { maxCostUsd: 1, maxTurns: 1 },
        });
      } else if (failure === "debit failed") {
        yield* sql`CREATE TRIGGER lose_debit AFTER UPDATE ON factory_org_project_budgets
          BEGIN SELECT RAISE(ABORT, 'lost debit'); END`;
        const first = yield* worker.drainOnce({ nowMs: 2 });
        assert.lengthOf(first.failures, 1);
        assert.deepStrictEqual(yield* sql`SELECT debit_pending FROM factory_dispatch_outbox`, [
          { debit_pending: 1 },
        ]);
        yield* sql`DROP TRIGGER lose_debit`;
        yield* (yield* Dispatcher.ProviderMeteredDispatcher).reconcileDispatches();
        assert.strictEqual(
          (yield* budget.getBudgetUsage({ projectId })).projectBudget?.exceededReason,
          "max_turns",
        );
      } else if (failure !== "write failed") {
        assert.strictEqual((yield* Effect.exit(worker.drainOnce({ nowMs: 2 })))._tag, "Failure");
      } else {
        yield* sql`CREATE TRIGGER lose_receipt BEFORE UPDATE OF output_json ON factory_workflow_starter_runs
          BEGIN SELECT RAISE(ABORT, 'lost receipt'); END`;
        const first = yield* worker.drainOnce({ nowMs: 2 });
        assert.include(first.failures[0]?.message ?? "", "Could not save the workflow receipt");
        yield* sql`DROP TRIGGER lose_receipt`;
      }
      assert.deepStrictEqual(
        yield* sql`SELECT s.status AS starter, r.status AS interpreter
        FROM factory_workflow_starter_runs s JOIN factory_execution_correlations c ON c.outer_run_id=s.run_id
        JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id`,
        [
          {
            starter: "pending",
            interpreter:
              failure === "interrupted" || failure === "write failed" ? "completed" : "running",
          },
        ],
      );
      recovering = true;
      const recovered = yield* worker.drainOnce({ nowMs: 100_000 });
      if (failure === "never launched" || failure === "lost acceptance") {
        assert.strictEqual(lookups, 1);
      }
      if (failure === "never launched") {
        assert.strictEqual(launches, 0);
        assert.strictEqual(recovered.dispatchedCount, 0);
        assert.include(recovered.failures[0]?.message ?? "", "Reconcile this dispatch");
        assert.deepStrictEqual(yield* sql`SELECT status FROM factory_intake_outbox`, [
          { status: "failed" },
        ]);
        assert.strictEqual(
          (yield* budget.getBudgetUsage({ projectId })).projectBudget?.spentTurns,
          0,
        );
        return;
      }
      assert.strictEqual(recovered.dispatchedCount, 1);
      assert.strictEqual(recovered.deduplicatedCount, 1);
      assert.strictEqual(launches, 1);
      const usage = yield* budget.getBudgetUsage({ projectId });
      assert.strictEqual(usage.projectBudget?.spentTurns, 1);
      assert.strictEqual(usage.projectBudget?.spentCostUsd, 0.075);
    }).pipe(
      Effect.provide(
        Outbox.layer.pipe(
          Layer.provideMerge(
            makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services)),
          ),
        ),
      ),
    );
  },
);

it.effect.each(["before pin", "before receipt", "after receipt"] as const)(
  "keeps an approval child open until cancellation (%s) and stops its interpreter",
  (when) => {
    const projectId = ProjectId.make("approval-child");
    const store = makeFakeWorkflowDefinitionStore();
    const workflow = createIntakeWorkflow(projectId);
    const published = store.seedPublished({
      ...workflow,
      entryNodeId: workflow.nodes[1]!.nodeId,
      nodes: workflow.nodes.slice(1),
      edges: [],
    });
    const services = Layer.mergeAll(
      makeWorkflowExecutionBridgeLayer(),
      Ledger.layerWith({ checkBuilds: false }),
      Interpreter.layer.pipe(Layer.provide(store.layer)),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    return Effect.gen(function* () {
      yield* runWorkflowCompositionMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runInterpreterMigrations();
      const starter = yield* WorkflowStarterPort;
      const other = yield* WorkflowStarterPort.pipe(
        Effect.provide(makeInProcessWorkflowStarterLayer()),
      );
      const childRunId = FactoryRunId.make("review-child");
      const cancel = other.cancelRun(childRunId, "PM cancelled");
      const interpreter = yield* WorkflowInterpreterPort;
      (yield* WorkflowExecutionBridge).setDelegate({
        resolveEffectiveVersion: () => Effect.succeedSome(published),
        startInterpretedRun: (input) =>
          Effect.gen(function* () {
            if (when === "before pin") yield* cancel.pipe(Effect.orDie);
            const result = yield* interpreter.startInterpretedRun(input);
            if (when === "before receipt") yield* cancel.pipe(Effect.orDie);
            return result;
          }),
        getRunNodePin: interpreter.getRunNodePin,
      });
      const child = yield* starter.invokeChildWorkflow({
        projectId,
        childRunId,
        parentRunId: FactoryRunId.make("parent"),
        parentStepId: FactoryStepId.make("review"),
        child: {
          workflowName: TrimmedNonEmptyString.make(workflow.workflowId),
          version: PositiveInt.make(1),
        },
        idempotencyKey: "child-review",
        input: {},
        timeoutMs: 5000,
      });
      if (when === "after receipt") {
        const waiting = Option.getOrThrow(yield* starter.getRunStatus(child.runId));
        assert.deepStrictEqual([waiting.status, waiting.endedAtMs], ["running", null]);
        yield* cancel;
      } else {
        assert.strictEqual(child.status, "cancelled");
      }
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql<{
        run_id: string;
        status: string;
      }>`SELECT run_id,status FROM factory_interpreter_runs`;
      if (when === "before pin") {
        assert.isUndefined(row);
        return;
      }
      assert.strictEqual(row?.status, "cancelled");
      const stopped = yield* interpreter.resumeRun(FactoryRunId.make(row!.run_id));
      assert.strictEqual(stopped.status, "cancelled");
    }).pipe(Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))));
  },
);

it.effect("recovers an older detached receipt only from its matching task reservation", () =>
  Effect.gen(function* () {
    yield* runWorkflowCompositionMigrations();
    const sql = yield* SqlClient.SqlClient;
    const starter = yield* WorkflowStarterPort;
    yield* sql`INSERT INTO factory_workflow_detached_tasks
      (task_id, edge_id, parent_run_id, parent_step_id, project_id, parent_correlation_id,
       dedup_key, child_run_id, target_workflow_name, target_version, input_json, cancellation_policy, status, started_at_ms)
      VALUES ('task','edge','parent','step','project','corr','key','child','sidecar',1,'{"a":1,"b":2}','independent','pending',1)`;
    yield* sql`INSERT INTO factory_workflow_starter_runs
      (run_id, workflow_name, version, idempotency_key, project_id, parent_run_id, status, started_at_ms)
      VALUES ('child','sidecar',1,'project/parent/key','project','parent','completed',1)`;
    const retry = (b: number) =>
      starter.startWorkflow({
        runId: FactoryRunId.make("child"),
        parentRunId: FactoryRunId.make("parent"),
        projectId: ProjectId.make("project"),
        workflowName: "sidecar",
        version: 1,
        idempotencyKey: "project/parent/key",
        input: { b, a: 1 },
      });
    assert.strictEqual((yield* Effect.flip(retry(3))).reason, "invalid_input");
    assert.isTrue((yield* retry(2)).deduplicated);
  }).pipe(
    Effect.provide(
      makeInProcessWorkflowStarterLayer().pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);

it.effect.each(["current", "superseded", "delivered", "delivering"] as const)(
  "retries a failed builder preflight on its original pin and acknowledges only one launch (%s)",
  (state) => {
    const projectId = ProjectId.make("retry");
    const store = makeFakeWorkflowDefinitionStore();
    const workflow = createIntakeWorkflow(projectId);
    const published = store.seedPublished({
      ...workflow,
      nodes: workflow.nodes.slice(0, 1),
      edges: [],
    });
    const attempts: string[] = [];
    const launches: string[] = [];
    const hooks = Layer.succeed(Interpreter.FactoryInterpreterHooks, {
      stepHandler: ({ runId }) =>
        Effect.gen(function* () {
          attempts.push(runId);
          if (attempts.length <= 2) {
            return yield* new FactoryAuthoringError({
              reason: "store",
              message: "builder unavailable",
            });
          }
          launches.push(runId);
          return { output: null };
        }),
    });
    const services = Layer.mergeAll(
      makeWorkflowExecutionBridgeLayer(),
      Ledger.layerWith({ checkBuilds: false }),
      Interpreter.layer.pipe(Layer.provide(Layer.mergeAll(store.layer, hooks))),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    return Effect.gen(function* () {
      yield* runWorkflowCompositionMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runInterpreterMigrations();
      const starter = yield* WorkflowStarterPort;
      const interpreter = yield* WorkflowInterpreterPort;
      const bridge = yield* WorkflowExecutionBridge;
      bridge.setDelegate({
        resolveEffectiveVersion: () => Effect.succeedSome(published),
        startInterpretedRun: interpreter.startInterpretedRun,
        getRunNodePin: interpreter.getRunNodePin,
      });
      const admit = (requestId: string, pmActorId: string) =>
        starter.startWorkflow({
          projectId,
          workflowName: workflow.workflowId,
          idempotencyKey: "retry-build",
          input: { requestId, pmActorId },
        });
      const start = admit("request", "owner");
      assert.include((yield* Effect.flip(start)).message, "builder unavailable");
      const rejectChangedScope = Effect.gen(function* () {
        for (const changed of [admit("another-request", "owner"), admit("request", "other")]) {
          assert.strictEqual((yield* Effect.flip(changed)).reason, "invalid_input");
        }
        const ledger = yield* Ledger.ExecutionLedgerStore;
        assert.isTrue(Option.isNone(yield* ledger.getCorrelationByRequest("another-request")));
        assert.strictEqual(
          Option.getOrThrow(yield* ledger.getCorrelationByRequest("request")).pmActorId,
          "owner",
        );
      });
      yield* rejectChangedScope;
      assert.include((yield* Effect.flip(start)).message, "builder unavailable");
      assert.isEmpty(launches);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER lose_receipt BEFORE UPDATE OF output_json ON factory_workflow_starter_runs
        BEGIN SELECT RAISE(ABORT, 'lost receipt'); END`;
      assert.include((yield* Effect.flip(start)).message, "Could not save the workflow receipt");
      yield* sql`DROP TRIGGER lose_receipt`;
      assert.lengthOf(launches, 1);
      const updated = store.seedPublished({ ...published.definition, version: 2 });
      const ledger = yield* Ledger.ExecutionLedgerStore;
      const prior = Option.getOrThrow(yield* ledger.getCorrelationByRequest("request"));
      const deliver = ledger.updateCorrelation(prior.correlationId, { status: "pr_opened" });
      if (state === "delivered") yield* deliver;
      let delivered = false;
      bridge.setDelegate({
        resolveEffectiveVersion: () => Effect.succeedSome(updated),
        startInterpretedRun: interpreter.startInterpretedRun,
        getRunNodePin: (runId) =>
          interpreter.getRunNodePin(runId).pipe(
            Effect.tap(() => {
              if (state === "delivering" && !delivered) {
                delivered = true;
                return deliver.pipe(Effect.orDie);
              }
              return state === "superseded"
                ? ledger
                    .updateCorrelation(prior.correlationId, {
                      outerRunId: "newer",
                      interpretedRunId: "interp-run-newer",
                      intentRevision: prior.intentRevision + 1,
                    })
                    .pipe(Effect.orDie)
                : Effect.void;
            }),
          ),
      });
      if (state === "superseded") {
        const failed = yield* Effect.isFailure(start);
        assert.strictEqual(
          Option.getOrThrow(yield* ledger.getCorrelationByRequest("request")).outerRunId,
          "newer",
        );
        assert.isTrue(failed);
        assert.lengthOf(launches, 1);
        return;
      }
      if (state === "delivering") {
        assert.strictEqual((yield* Effect.flip(start)).reason, "engine");
      }
      const admitted = yield* start;
      assert.strictEqual(admitted.version, published.definition.version);
      const binding = Option.getOrThrow(yield* ledger.getCorrelationByRequest("request"));
      assert.strictEqual(binding.workflowVersion, published.definition.version);
      assert.strictEqual(binding.workflowDigest, published.canonicalSha256);
      assert.strictEqual(binding.status, state === "current" ? "completed" : "pr_opened");
      yield* rejectChangedScope;
      const resubmitted = yield* start;
      assert.strictEqual(resubmitted.runId, admitted.runId);
      assert.isTrue(resubmitted.deduplicated);
      const runId = `interp-run-${admitted.runId}`;
      assert.deepStrictEqual(attempts, [runId, runId, runId]);
      assert.deepStrictEqual(launches, [runId]);
      assert.strictEqual(
        Option.getOrThrow(yield* starter.getRunStatus(admitted.runId)).status,
        "completed",
      );
    }).pipe(Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))));
  },
);

it.effect.each(["drain", "freeze"] as const)(
  "defers fresh intake when %s begins during workflow lookup",
  (mode) => {
    const services = Layer.mergeAll(
      makeWorkflowExecutionBridgeLayer(),
      Ledger.layerWith({ checkBuilds: false }),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    return Effect.gen(function* () {
      yield* runWorkflowCompositionMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runFactorySteeringMigrations();
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("control");
      const store = makeFakeWorkflowDefinitionStore();
      const published = store.seedPublished(createIntakeWorkflow(projectId));
      const interpreter = makeFakeWorkflowInterpreter({ definitionStore: store.service });
      const change = (next: string) =>
        sql`INSERT INTO factory_steering_control_changes (mode,previous_mode,set_by,role,set_at,reason)
          VALUES (${next},'open','pm','owner','now','drill')`;
      let first = true;
      let starts = 0;
      (yield* WorkflowExecutionBridge).setDelegate({
        resolveEffectiveVersion: () =>
          Effect.gen(function* () {
            if (first) yield* change(mode).pipe(Effect.orDie);
            first = false;
            return Option.some(published);
          }),
        startInterpretedRun: (input) => {
          starts++;
          return interpreter.service.startInterpretedRun(input);
        },
        getRunNodePin: interpreter.service.getRunNodePin,
      });
      const start = (yield* WorkflowStarterPort).startWorkflow({
        projectId,
        fromIntake: true,
        workflowName: published.definition.workflowId,
        idempotencyKey: "control-key",
        input: { requestId: "control-request" },
      });
      const blocked = yield* Effect.result(start);
      assert.strictEqual(starts, 0);
      assert.isTrue(blocked._tag === "Failure" && blocked.failure.reason === "engine");
      assert.isEmpty(yield* sql`SELECT 1 FROM factory_execution_correlations`);
      yield* change("open");
      const receipt = yield* start;
      yield* change("freeze");
      assert.strictEqual((yield* start).runId, receipt.runId);
      assert.strictEqual(starts, 1);
    }).pipe(Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))));
  },
);

it.effect("keeps a pending start retryable when another claimant binds the same run", () => {
  const projectId = ProjectId.make("overlap");
  const store = makeFakeWorkflowDefinitionStore();
  const published = store.seedPublished(createIntakeWorkflow(projectId));
  const hooks = Layer.succeed(Interpreter.FactoryInterpreterHooks, {
    stepHandler: () =>
      Effect.fail(new FactoryAuthoringError({ reason: "store", message: "builder unavailable" })),
  });
  const services = Layer.mergeAll(
    makeWorkflowExecutionBridgeLayer(),
    Ledger.layerWith({ checkBuilds: false }),
    Interpreter.layer.pipe(Layer.provide(Layer.mergeAll(store.layer, hooks))),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  return Effect.gen(function* () {
    yield* runWorkflowCompositionMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runInterpreterMigrations();
    const starter = yield* WorkflowStarterPort;
    const ledger = yield* Ledger.ExecutionLedgerStore;
    const interpreter = yield* WorkflowInterpreterPort;
    const runId = FactoryRunId.make("overlap");
    const start = starter.startWorkflow({
      runId,
      fromIntake: true,
      projectId,
      workflowName: published.definition.workflowId,
      idempotencyKey: "overlap",
      input: { requestId: "overlap" },
    });
    yield* ledger.createCorrelation({ projectId, requestId: "overlap" });
    assert.include((yield* Effect.flip(start)).message, "workflow service is unavailable");
    let claimed = false;
    (yield* WorkflowExecutionBridge).setDelegate({
      resolveEffectiveVersion: () => Effect.succeedSome(published),
      startInterpretedRun: interpreter.startInterpretedRun,
      getRunNodePin: (id) =>
        Effect.gen(function* () {
          if (!claimed) {
            claimed = true;
            assert.include((yield* Effect.flip(start)).message, "builder unavailable");
          }
          return yield* interpreter.getRunNodePin(id);
        }).pipe(Effect.orDie),
    });
    assert.strictEqual((yield* Effect.flip(start)).reason, "engine");
    assert.isTrue(claimed);
    assert.strictEqual(Option.getOrThrow(yield* starter.getRunStatus(runId)).status, "pending");
    assert.include((yield* Effect.flip(start)).message, "builder unavailable");
  }).pipe(Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))));
});

it.effect(
  "cancels the pending admission, interpreter cursor and request together before a retry",
  () => {
    const projectId = ProjectId.make("cancel");
    const store = makeFakeWorkflowDefinitionStore();
    const published = store.seedPublished(createIntakeWorkflow(projectId));
    const hooks = Layer.succeed(Interpreter.FactoryInterpreterHooks, {
      stepHandler: () =>
        Effect.fail(new FactoryAuthoringError({ reason: "store", message: "builder unavailable" })),
    });
    const services = Layer.mergeAll(
      makeWorkflowExecutionBridgeLayer(),
      Ledger.layerWith({ checkBuilds: false }),
      Interpreter.layer.pipe(Layer.provide(Layer.mergeAll(store.layer, hooks))),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    return Effect.gen(function* () {
      yield* runWorkflowCompositionMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runInterpreterMigrations();
      const starter = yield* WorkflowStarterPort;
      const ledger = yield* Ledger.ExecutionLedgerStore;
      const interpreter = yield* WorkflowInterpreterPort;
      (yield* WorkflowExecutionBridge).setDelegate({
        resolveEffectiveVersion: () => Effect.succeedSome(published),
        startInterpretedRun: interpreter.startInterpretedRun,
        getRunNodePin: interpreter.getRunNodePin,
      });
      const runId = FactoryRunId.make("cancel-pending");
      const start = starter.startWorkflow({
        runId,
        projectId,
        workflowName: published.definition.workflowId,
        idempotencyKey: "cancel",
        input: { requestId: "cancel-request" },
      });
      assert.include((yield* Effect.flip(start)).message, "builder unavailable");
      yield* starter.cancelRun(runId, "operator stop");
      const correlation = Option.getOrThrow(
        yield* ledger.getCorrelationByRequest("cancel-request"),
      );
      const sql = yield* SqlClient.SqlClient;
      const [pin] = yield* sql<{ status: string }>`SELECT status FROM factory_interpreter_runs
        WHERE run_id=${correlation.interpretedRunId}`;
      assert.deepStrictEqual([correlation.status, pin?.status], ["cancelled", "cancelled"]);
      assert.strictEqual((yield* Effect.flip(start)).reason, "cancelled");

      const retryPrior = starter.startWorkflow({
        runId: FactoryRunId.make("prior"),
        projectId,
        workflowName: published.definition.workflowId,
        idempotencyKey: "prior",
        input: { requestId: "superseded" },
      });
      assert.include((yield* Effect.flip(retryPrior)).message, "builder unavailable");
      const prior = Option.getOrThrow(yield* ledger.getCorrelationByRequest("superseded"));
      const current = yield* ledger.updateCorrelation(prior.correlationId, {
        outerRunId: "replacement",
        interpretedRunId: "interp-run-replacement",
        intentRevision: prior.intentRevision + 1,
      });
      const stale = yield* Effect.flip(retryPrior);
      assert.deepStrictEqual(
        Option.getOrThrow(yield* ledger.getCorrelationByRequest("superseded")),
        current,
      );
      assert.strictEqual(stale.reason, "invalid_input");

      const early = FactoryRunId.make("cancel-before-pin");
      (yield* WorkflowExecutionBridge).setDelegate({
        resolveEffectiveVersion: () =>
          starter
            .cancelRun(early, "operator stop")
            .pipe(Effect.orDie, Effect.as(Option.some(published))),
        startInterpretedRun: interpreter.startInterpretedRun,
        getRunNodePin: interpreter.getRunNodePin,
      });
      const error = yield* Effect.flip(
        starter.startWorkflow({
          runId: early,
          projectId,
          workflowName: published.definition.workflowId,
          idempotencyKey: "early",
          input: { requestId: "early-request" },
        }),
      );
      assert.strictEqual(error.reason, "cancelled");
      assert.isTrue(Option.isNone(yield* ledger.getCorrelationByRequest("early-request")));
      assert.isTrue(
        Option.isNone(yield* interpreter.getRunNodePin(FactoryRunId.make(`interp-run-${early}`))),
      );

      const bound = FactoryRunId.make("cancel-after-binding");
      (yield* WorkflowExecutionBridge).setDelegate({
        resolveEffectiveVersion: () => Effect.succeedSome(published),
        startInterpretedRun: (input) =>
          starter
            .cancelRun(bound, "operator stop")
            .pipe(Effect.orDie, Effect.andThen(interpreter.startInterpretedRun(input))),
        getRunNodePin: interpreter.getRunNodePin,
      });
      const cancelled = yield* Effect.flip(
        starter.startWorkflow({
          runId: bound,
          projectId,
          workflowName: published.definition.workflowId,
          idempotencyKey: "bound",
          input: { requestId: "bound-request" },
        }),
      );
      assert.isTrue(
        Option.isNone(yield* interpreter.getRunNodePin(FactoryRunId.make(`interp-run-${bound}`))),
      );
      assert.strictEqual(cancelled.reason, "cancelled");
    }).pipe(Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))));
  },
);

it.effect.each(["completed", "cancelled"] as const)(
  "keeps a %s run when the workflow start receipt arrives late",
  (status) => {
    const services = Layer.mergeAll(
      makeWorkflowExecutionBridgeLayer(),
      Ledger.layerWith({ checkBuilds: false }),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    return Effect.gen(function* () {
      yield* runWorkflowCompositionMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runInterpreterMigrations();
      const starter = yield* WorkflowStarterPort;
      const bridge = yield* WorkflowExecutionBridge;
      const ledger = yield* Ledger.ExecutionLedgerStore;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("approval");
      const store = makeFakeWorkflowDefinitionStore();
      const published = store.seedPublished(createIntakeWorkflow(projectId));
      const interpreter = makeFakeWorkflowInterpreter({ definitionStore: store.service }).service;
      bridge.setDelegate({
        resolveEffectiveVersion: () => Effect.succeedSome(published),
        getRunNodePin: interpreter.getRunNodePin,
        startInterpretedRun: (input) =>
          Effect.gen(function* () {
            const result = yield* interpreter.startInterpretedRun(input);
            const runId = input.runId!;
            const current = Option.getOrThrow(yield* ledger.getCorrelationByInterpretedRun(runId));
            if (status === "cancelled") {
              yield* starter.cancelRun(FactoryRunId.make(current.outerRunId!), "operator stop");
            } else {
              yield* sql`UPDATE factory_workflow_starter_runs SET status='completed',
                output_json='{"status":"completed"}', ended_at_ms=42 WHERE run_id=${current.outerRunId}`;
              yield* ledger.updateCorrelation(current.correlationId, { status: "completed" });
            }
            return {
              ...result,
              runId,
              pin: { ...result.pin, runId },
              status: "waiting_approval" as const,
            };
          }).pipe(Effect.orDie),
      });
      const start = starter.startWorkflow({
        projectId,
        workflowName: published.definition.workflowId,
        idempotencyKey: "approval",
        input: { requestId: "approved" },
      });
      if (status === "cancelled") {
        const error = yield* Effect.flip(start);
        assert.strictEqual(error.reason, "cancelled");
        assert.strictEqual(error.message, "operator stop");
        return;
      }
      const admitted = yield* start;
      const saved = Option.getOrThrow(yield* starter.getRunStatus(admitted.runId));
      const correlation = Option.getOrThrow(yield* ledger.getCorrelationByRequest("approved"));
      assert.deepStrictEqual(
        [saved.status, saved.endedAtMs, correlation.status],
        ["completed", 42, "completed"],
      );
    }).pipe(Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))));
  },
);

it.effect("refuses a sent task under a chat-started request in plain words", () => {
  const services = Layer.mergeAll(
    makeWorkflowExecutionBridgeLayer(),
    Ledger.layerWith({ checkBuilds: false }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  return Effect.gen(function* () {
    yield* runWorkflowCompositionMigrations();
    yield* runFactoryExecutionMigrations();
    const starter = yield* WorkflowStarterPort;
    const projectId = ProjectId.make("chat");
    const published = makeFakeWorkflowDefinitionStore().seedPublished(
      createIntakeWorkflow(projectId),
    );
    let started = 0;
    (yield* WorkflowExecutionBridge).setDelegate({
      resolveEffectiveVersion: () => Effect.succeedSome(published),
      startInterpretedRun: () =>
        Effect.sync(() => started++).pipe(Effect.andThen(Effect.die("unused"))),
      getRunNodePin: () => Effect.die("unused"),
    });
    // Send Task forwards the parent's input, so the child inherits the chat's thread.
    const send = Effect.flip(
      starter.startWorkflow({
        projectId,
        workflowName: published.definition.workflowId,
        idempotencyKey: "sent",
        parentRunId: FactoryRunId.make("interp-run-parent"),
        runId: FactoryRunId.make("sent"),
        input: { pmThreadId: "chat-thread", pmActorId: "owner", requestId: "chat-thread" },
      }),
    );
    // The parent's retry gets the same refusal, never a success for a child that cannot run.
    for (const attempt of [1, 2]) {
      const refused = yield* send;
      assert.strictEqual(refused.reason, "invalid_input", `attempt ${attempt}`);
      assert.strictEqual(
        refused.message,
        "Sent tasks are not available yet in a request started from a chat, so this task did not start.",
      );
    }
    assert.strictEqual(started, 0);
    assert.isEmpty(
      yield* (yield* SqlClient.SqlClient)`SELECT 1 FROM factory_workflow_starter_runs`,
    );
    assert.isTrue(
      Option.isNone(yield* (yield* Ledger.ExecutionLedgerStore).getCorrelationByRequest("sent")),
    );
  }).pipe(Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))));
});

it.effect(
  "binds workflow runs exclusively to server settings and rejects stale request bindings",
  () => {
    const services = Layer.mergeAll(
      makeWorkflowExecutionBridgeLayer(),
      Ledger.layerWith({ checkBuilds: false }),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    return Effect.gen(function* () {
      yield* runWorkflowCompositionMigrations();
      yield* runFactoryExecutionMigrations();
      const starter = yield* WorkflowStarterPort;
      const bridge = yield* WorkflowExecutionBridge;
      const ledger = yield* Ledger.ExecutionLedgerStore;
      const projectId = ProjectId.make("authority");
      const published = makeFakeWorkflowDefinitionStore().seedPublished(
        createIntakeWorkflow(projectId),
      );
      let stop = "stop at interpreter boundary";
      bridge.setDelegate({
        resolveEffectiveVersion: () => Effect.succeedSome(published),
        startInterpretedRun: () =>
          Effect.fail(new FactoryAuthoringError({ reason: "store", message: stop })),
        getRunNodePin: () => Effect.die("unused"),
      });
      const start = (
        requestId: string,
        idempotencyKey: string,
        config: string,
        parentRunId?: FactoryRunId,
      ) =>
        starter
          .startWorkflow({
            projectId,
            workflowName: published.definition.workflowId,
            idempotencyKey,
            ...(parentRunId && { parentRunId, runId: FactoryRunId.make("detached") }),
            input: {
              requestId,
              repo: "other/repo",
              repoPath: "/other",
              worktreeRoot: "/other-trees",
              baseBranch: "other",
              preRunTreeSha: "f".repeat(40),
            },
          })
          .pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({ T3CODE_FACTORY_PROJECT_REPOS_JSON: config }),
            ),
            Effect.flip,
          );
      const config =
        '{"authority":{"repoPath":"/project","worktreeRoot":"/trees","baseBranch":"trunk"}}';
      assert.include(
        (yield* start("bound", "first", config)).message,
        "stop at interpreter boundary",
      );
      const saved = Option.getOrThrow(yield* ledger.getCorrelationByRequest("bound"));
      assert.strictEqual(saved.repoPath, "/project");
      assert.strictEqual(saved.worktreeRoot, "/trees");
      assert.strictEqual(saved.baseBranch, "trunk");
      assert.isNull(saved.repo);
      assert.isNull(saved.preRunTreeSha);
      assert.include(
        (yield* start("bound", "child", config, FactoryRunId.make(saved.interpretedRunId!)))
          .message,
        "stop at interpreter boundary",
      );
      assert.deepStrictEqual(
        Option.getOrThrow(yield* ledger.getCorrelationByRequest("bound")),
        saved,
      );
      const child = Option.getOrThrow(yield* ledger.getCorrelationByRequest("detached"));
      assert.strictEqual(child.interpretedRunId, "interp-run-detached");
      assert.strictEqual(
        (yield* start("bound", "retry", '{"authority":"/moved"}')).reason,
        "invalid_input",
      );
      assert.include(
        (yield* start("unbound", "other", "{}")).message,
        "stop at interpreter boundary",
      );
      const unbound = Option.getOrThrow(yield* ledger.getCorrelationByRequest("unbound"));
      assert.isNull(unbound.repoPath);
      assert.isNull(unbound.worktreeRoot);
      assert.isNull(unbound.baseBranch);
      // Intake holds a start whose error is exactly the paused text until the server resumes.
      stop = LOCAL_COORDINATOR_PAUSED;
      assert.strictEqual((yield* start("paused", "paused", config)).message, stop);
    }).pipe(Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))));
  },
);

it.effect.each(["no pull request", "pull request"] as const)(
  "restarts a failed request in a fresh workspace and never over a pull request (%s)",
  (state) => {
    const projectId = ProjectId.make("restart");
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
            return yield* new StepFailed({ reason: "store", message: "No commit." });
          return { output: null };
        }),
    });
    const services = Layer.mergeAll(
      makeWorkflowExecutionBridgeLayer(),
      Ledger.layerWith({ checkBuilds: false }),
      Interpreter.layer.pipe(Layer.provide(Layer.mergeAll(store.layer, hooks))),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    return Effect.gen(function* () {
      yield* runWorkflowCompositionMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runInterpreterMigrations();
      const starter = yield* WorkflowStarterPort;
      const interpreter = yield* WorkflowInterpreterPort;
      const bridge = yield* WorkflowExecutionBridge;
      const ledger = yield* Ledger.ExecutionLedgerStore;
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
      const failed = Option.getOrThrow(yield* ledger.getCorrelationByRequest("request"));
      assert.strictEqual(failed.status, "failed");
      yield* ledger.updateCorrelation(failed.correlationId, {
        workspacePath: "/worktrees/failed",
        baseSha: "b".repeat(40),
        preRunTreeSha: "c".repeat(40),
        prBranch: `factory/${failed.correlationId}`,
        ...(state === "pull request" ? { prNumber: 7 } : {}),
      });
      const before = Option.getOrThrow(yield* ledger.getCorrelationById(failed.correlationId));
      const restart = admit("build#restart-1");
      if (state === "pull request") {
        assert.strictEqual((yield* Effect.flip(restart)).reason, "invalid_input");
        assert.deepStrictEqual(
          Option.getOrThrow(yield* ledger.getCorrelationById(failed.correlationId)),
          before,
        );
        assert.lengthOf(launches, 1);
        return;
      }
      const restarted = yield* restart;
      const bound = Option.getOrThrow(yield* ledger.getCorrelationById(failed.correlationId));
      assert.strictEqual(bound.outerRunId, restarted.runId);
      assert.notStrictEqual(bound.outerRunId, failed.outerRunId);
      assert.isNull(bound.workspacePath);
      assert.isNull(bound.baseSha);
      assert.isNull(bound.preRunTreeSha);
      assert.strictEqual(
        bound.prBranch,
        restartWorkspaceBinding(failed.correlationId, restarted.runId).prBranch,
      );
      assert.deepStrictEqual(launches, [failed.interpretedRunId, bound.interpretedRunId]);
    }).pipe(Effect.provide(makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(services))));
  },
);
