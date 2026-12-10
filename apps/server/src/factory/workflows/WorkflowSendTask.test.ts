import { assert, describe, it } from "@effect/vitest";
import {
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
  WorkerId,
  formatIntakeIdempotencyKey,
  type WorkflowSendTaskSpec,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeFakeLeaseStore,
  makeFakeScheduler,
  makeFakeWorkerRegistry,
} from "../c1/fakes/FakeC1Ports.ts";
import { LeasePort } from "../c1/ports/LeasePort.ts";
import { SchedulerPort } from "../c1/ports/SchedulerPort.ts";
import { makeFakeWorkflowStarter } from "../c2/fakes/FakeC2Ports.ts";
import { WorkflowStarterPort } from "../c2/ports/WorkflowStarterPort.ts";
import { runWorkflowCompositionMigrations } from "./WorkflowCompositionMigrations.ts";
import * as WorkflowResourceManager from "./WorkflowResourceManager.ts";
import * as WorkflowSendTask from "./WorkflowSendTask.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");

const makeEnv = () => {
  const registry = makeFakeWorkerRegistry();
  const leaseStore = makeFakeLeaseStore({ workerRegistry: registry });
  const scheduler = makeFakeScheduler({ workerRegistry: registry });
  const fakeStarter = makeFakeWorkflowStarter();

  let startCallCount = 0;
  const countingStarter: WorkflowStarterPort["Service"] = {
    ...fakeStarter.service,
    startWorkflow: (input) =>
      Effect.sync(() => {
        startCallCount += 1;
      }).pipe(Effect.andThen(fakeStarter.service.startWorkflow(input))),
  };

  const resourceLayer = WorkflowResourceManager.layer.pipe(
    Layer.provideMerge(Layer.succeed(SchedulerPort, SchedulerPort.of(scheduler.service))),
    Layer.provideMerge(Layer.succeed(LeasePort, LeasePort.of(leaseStore.service))),
  );

  const layer = WorkflowSendTask.layer.pipe(
    Layer.provideMerge(resourceLayer),
    Layer.provideMerge(Layer.succeed(WorkflowStarterPort, WorkflowStarterPort.of(countingStarter))),
    Layer.provideMerge(Layer.effectDiscard(runWorkflowCompositionMigrations())),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

  return {
    registry,
    leaseStore,
    scheduler,
    fakeStarter,
    getStartCallCount: () => startCallCount,
    layer,
  };
};

describe("WorkflowSendTask (C2-10)", () => {
  it.effect(
    "deduplicates identical N11 dedupKey without starting a second run and honors independent vs cancel_with_parent policies",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        const sendSvc = yield* WorkflowSendTask.WorkflowSendTask;
        const parentRunId = FactoryRunId.make("run:parent-feature");

        const dedupKey = TrimmedNonEmptyString.make(
          formatIntakeIdempotencyKey({
            installationId: TrimmedNonEmptyString.make("inst-1"),
            projectId: PROJECT_ALPHA,
            source: TrimmedNonEmptyString.make("manual"),
            incidentKey: TrimmedNonEmptyString.make("feat-42"),
            occurrenceKey: TrimmedNonEmptyString.make("v1"),
            trigger: "manual",
          }),
        );

        const independentSpec: WorkflowSendTaskSpec = {
          parentRunId,
          parentStepId: FactoryStepId.make("step:release-notes"),
          projectId: PROJECT_ALPHA,
          correlationId: TrimmedNonEmptyString.make("corr:feat-42"),
          dedupKey,
          target: {
            workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
            version: PositiveInt.make(1),
          },
          input: { featureId: "feat-42" },
          budget: {
            maxTurns: PositiveInt.make(5),
            maxDurationMs: PositiveInt.make(60_000),
            maxCostUsd: 1.0,
          },
          cancellationPolicy: "independent",
        };

        const first = yield* sendSvc.sendTask(independentSpec);
        assert.isFalse(first.deduplicated);
        assert.strictEqual(env.getStartCallCount(), 1);

        // Resending with the identical dedupKey returns existing childRunId and starts NOTHING.
        const second = yield* sendSvc.sendTask(independentSpec);
        assert.isTrue(second.deduplicated);
        assert.strictEqual(second.childRunId, first.childRunId);
        assert.strictEqual(second.taskId, first.taskId);
        assert.strictEqual(env.getStartCallCount(), 1);

        // Dispatch a second task with `cancel_with_parent`.
        const cascading = yield* sendSvc.sendTask({
          ...independentSpec,
          dedupKey: TrimmedNonEmptyString.make("inst-1/project-alpha/manual/feat-42/diag/manual"),
          target: {
            workflowName: TrimmedNonEmptyString.make("factory.telemetry.capture-diagnostics"),
            version: PositiveInt.make(1),
          },
          cancellationPolicy: "cancel_with_parent",
        });
        assert.isFalse(cascading.deduplicated);
        assert.strictEqual(env.getStartCallCount(), 2);

        // Cancel the parent: cascading task is cancelled, independent task survives and completes later!
        const cancelResult = yield* sendSvc.handleParentCancelled(parentRunId, "parent_aborted");
        assert.deepStrictEqual(cancelResult.cancelledRunIds, [cascading.childRunId]);
        assert.deepStrictEqual(cancelResult.preservedIndependentRunIds, [first.childRunId]);

        const cascadingTask = yield* sendSvc.getTaskByRunId(cascading.childRunId);
        assert.isTrue(Option.isSome(cascadingTask));
        if (Option.isSome(cascadingTask)) {
          assert.strictEqual(cascadingTask.value.status, "cancelled");
        }

        // Independent task finishes cleanly after parent ended/cancelled.
        yield* sendSvc.completeTask(first.childRunId);
        const independentTask = yield* sendSvc.getTaskByRunId(first.childRunId);
        assert.isTrue(Option.isSome(independentTask));
        if (Option.isSome(independentTask)) {
          assert.strictEqual(independentTask.value.status, "completed");
        }
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "enforces independent WorkflowBudget limits (turns / duration / cost) and cleans up resources when exceeded",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        yield* env.registry.service.enroll({
          workerId: WorkerId.make("linux-headless-01"),
          hostName: TrimmedNonEmptyString.make("linux-headless-01.local"),
          os: "linux",
          capabilities: ["os.linux", "node.build"],
          interactiveSlotsTotal: NonNegativeInt.make(0),
          headlessSlotsTotal: NonNegativeInt.make(1),
        });

        const sendSvc = yield* WorkflowSendTask.WorkflowSendTask;
        const resources = yield* WorkflowResourceManager.WorkflowResourceManager;

        const dispatched = yield* sendSvc.sendTask({
          parentRunId: FactoryRunId.make("run:parent-budget"),
          parentStepId: FactoryStepId.make("step:bg"),
          projectId: PROJECT_ALPHA,
          correlationId: TrimmedNonEmptyString.make("corr:budget-1"),
          dedupKey: TrimmedNonEmptyString.make("inst-1/project-alpha/manual/budget-1/v1/manual"),
          target: {
            workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
            version: PositiveInt.make(1),
          },
          input: {},
          budget: {
            maxTurns: PositiveInt.make(2),
            maxDurationMs: PositiveInt.make(30_000),
            maxCostUsd: 0.5,
          },
          cancellationPolicy: "independent",
        });

        // Give the detached task a headless slot + hold so we prove budget overrun releases them.
        const slotRes = yield* env.scheduler.service.requestSlot({
          requestId: FactoryRequestId.make("req:bg-1"),
          runId: dispatched.childRunId,
          stepId: FactoryStepId.make("step:bg-exec"),
          projectId: PROJECT_ALPHA,
          requiredPool: "headless",
          requiredCapabilities: ["os.linux", "node.build"],
        });
        assert.strictEqual(slotRes._tag, "Assigned");
        if (slotRes._tag === "Assigned") {
          yield* resources.registerSlot(dispatched.childRunId, slotRes.slot.slotId);
        }
        yield* resources.registerHold(dispatched.childRunId, {
          holdId: "hold:bg-1",
          kind: "resource",
        });

        // Within budget succeeds.
        const ok = yield* sendSvc.recordBudgetUsage(dispatched.childRunId, {
          turns: 2,
          durationMs: 10_000,
          costUsd: 0.4,
        });
        assert.strictEqual(ok.turnsUsed, 2);
        assert.strictEqual(ok.exceededReason, null);

        // Exceeding cost budget fails with budget_exceeded and releases slot + hold.
        const exceeded = yield* Effect.exit(
          sendSvc.recordBudgetUsage(dispatched.childRunId, {
            turns: 0,
            durationMs: 1_000,
            costUsd: 0.2,
          }),
        );
        assert.isTrue(Exit.isFailure(exceeded));

        const budgetOpt = yield* sendSvc.getBudget(dispatched.childRunId);
        assert.isTrue(Option.isSome(budgetOpt));
        if (Option.isSome(budgetOpt)) {
          assert.strictEqual(budgetOpt.value.exceededReason, "max_cost_usd");
        }

        const active = yield* resources.inspectActiveResources(dispatched.childRunId);
        assert.strictEqual(active.activeSlots.length, 0);
        assert.strictEqual(active.activeLeases.length, 0);
        assert.strictEqual(active.activeHolds.length, 0);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "R2-S2-16: recovers a crashed pending SendTask row by starting the child instead of returning fake dedup",
    () => {
      const env = makeEnv();
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sendSvc = yield* WorkflowSendTask.WorkflowSendTask;
        const parentRunId = FactoryRunId.make("run:parent-crash-recovery");
        const dedupKey = TrimmedNonEmptyString.make("crash-recovery-key-1");

        // Simulate a process crash right after reserving the pending row before startWorkflow ran.
        yield* sql`
          INSERT INTO factory_workflow_detached_tasks (
            task_id, edge_id, parent_run_id, parent_step_id, project_id,
            parent_correlation_id, dedup_key, child_run_id, target_workflow_name,
            target_version, input_json, cancellation_policy, status, error_message,
            started_at_ms, ended_at_ms
          ) VALUES (
            'detached-task:crashed-1', 'send-edge:crashed-1', ${parentRunId}, 'step:bg',
            ${PROJECT_ALPHA}, 'corr:crash-1', ${dedupKey}, 'detached-run:crashed-1',
            'factory.release.publish-notes', 1, '{}', 'independent', 'pending', NULL, 1000, NULL
          )
        `;
        yield* sql`
          INSERT INTO factory_workflow_budgets (
            run_id, task_id, project_id, max_turns, max_duration_ms, max_cost_usd,
            turns_used, duration_ms_used, cost_usd_used, exceeded_reason, updated_at_ms
          ) VALUES (
            'detached-run:crashed-1', 'detached-task:crashed-1', ${PROJECT_ALPHA},
            5, 60000, 1.0, 0, 0, 0, NULL, 1000
          )
        `;

        const recovered = yield* sendSvc.sendTask({
          parentRunId,
          parentStepId: FactoryStepId.make("step:bg"),
          projectId: PROJECT_ALPHA,
          correlationId: TrimmedNonEmptyString.make("corr:crash-1"),
          dedupKey,
          target: {
            workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
            version: PositiveInt.make(1),
          },
          input: {},
          budget: { maxTurns: PositiveInt.make(5) },
          cancellationPolicy: "independent",
        });

        assert.strictEqual(env.getStartCallCount(), 1);
        assert.strictEqual(recovered.taskId, "detached-task:crashed-1");
        assert.isFalse(recovered.deduplicated);

        const taskOpt = yield* sendSvc.getTaskByRunId(recovered.childRunId);
        assert.isTrue(Option.isSome(taskOpt));
        assert.strictEqual(Option.getOrThrow(taskOpt).status, "running");
      }).pipe(Effect.provide(env.layer));
    },
  );
});
