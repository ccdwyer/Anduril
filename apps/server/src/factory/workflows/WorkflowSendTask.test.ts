import { assert, describe, it } from "@effect/vitest";
import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import {
  createIntakeWorkflow,
  FactoryAuthoringError,
  WorkflowDefId,
} from "@t3tools/contracts/factoryAuthoring";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import { formatIntakeIdempotencyKey } from "@t3tools/contracts/factoryIntake";
import type { WorkflowSendTaskSpec } from "@t3tools/contracts/factoryWorkflows";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeFakeLeaseStore,
  makeFakeScheduler,
  makeFakeWorkerRegistry,
} from "../fleet/fakes/FakeFleetPorts.ts";
import { LeasePort, LeasePortError } from "../fleet/leases/LeasePort.ts";
import { SchedulerPort } from "../fleet/scheduler/SchedulerPort.ts";
import { makeFakeWorkflowStarter } from "../intake/fakes/FakeIntakePorts.ts";
import { makeInProcessWorkflowStarterLayer } from "../intake/IntakeRuntime.ts";
import {
  makeWorkflowExecutionBridgeLayer,
  WorkflowExecutionBridge,
  WorkflowStarterError,
  WorkflowStarterPort,
} from "./WorkflowStarterPort.ts";
import { makeFakeWorkflowDefinitionStore } from "../authoring/fakes/FakeAuthoringPorts.ts";
import { checkDetachedBudget, recordDetachedTurn } from "./DetachedTaskBudget.ts";
import { runWorkflowCompositionMigrations } from "./WorkflowCompositionMigrations.ts";
import * as WorkflowResourceManager from "./WorkflowResourceManager.ts";
import * as WorkflowSendTask from "./WorkflowSendTask.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");

const makeEnv = (
  beforeStart?: (id: FactoryRunId) => Effect.Effect<void>,
  beforeCancel?: (id: FactoryRunId) => Effect.Effect<void, WorkflowStarterError>,
) => {
  const registry = makeFakeWorkerRegistry();
  const leaseStore = makeFakeLeaseStore({ workerRegistry: registry });
  const scheduler = makeFakeScheduler({ workerRegistry: registry });
  const fakeStarter = makeFakeWorkflowStarter();

  let startCallCount = 0;
  const countingStarter: WorkflowStarterPort["Service"] = {
    ...fakeStarter.service,
    cancelRun: (id, reason) =>
      Effect.andThen(beforeCancel?.(id) ?? Effect.void, fakeStarter.service.cancelRun(id, reason)),
    startWorkflow: (input) =>
      Effect.sync(() => {
        startCallCount += 1;
      }).pipe(
        Effect.andThen(beforeStart && input.runId ? beforeStart(input.runId) : Effect.void),
        Effect.andThen(fakeStarter.service.startWorkflow(input)),
      ),
  };

  let cleanupOffline = false;
  const resourceLayer = WorkflowResourceManager.layer.pipe(
    Layer.provideMerge(Layer.succeed(SchedulerPort, SchedulerPort.of(scheduler.service))),
    Layer.provideMerge(
      Layer.succeed(
        LeasePort,
        LeasePort.of({
          ...leaseStore.service,
          listLeases: (filter) =>
            cleanupOffline
              ? Effect.fail(new LeasePortError({ reason: "store", message: "offline" }))
              : leaseStore.service.listLeases(filter),
        }),
      ),
    ),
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
    resourceLayer,
    getStartCallCount: () => startCallCount,
    setCleanupOffline: (offline: boolean) => {
      cleanupOffline = offline;
    },
    layer,
  };
};

describe("WorkflowSendTask (C2-10)", () => {
  it.effect(
    "never starts a different publication or acknowledges an unpublished detached target",
    () => {
      const services = WorkflowSendTask.layer.pipe(
        Layer.provideMerge(makeEnv().resourceLayer),
        Layer.provideMerge(makeInProcessWorkflowStarterLayer()),
        Layer.provideMerge(makeWorkflowExecutionBridgeLayer()),
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      );
      return Effect.gen(function* () {
        yield* runWorkflowCompositionMigrations();
        const bridge = yield* WorkflowExecutionBridge;
        const tasks = yield* WorkflowSendTask.WorkflowSendTask;
        const workflowId = WorkflowDefId.make("factory.refine");
        const published = makeFakeWorkflowDefinitionStore().seedPublished({
          ...createIntakeWorkflow(PROJECT_ALPHA),
          workflowId,
          version: 2,
        });
        const starts: number[] = [];
        let available = true;
        bridge.setDelegate({
          resolveEffectiveVersion: () =>
            Effect.succeed(available ? Option.some(published) : Option.none()),
          startInterpretedRun: (input) => {
            starts.push(input.version!);
            return Effect.fail(
              new FactoryAuthoringError({ reason: "store", message: "interpreter boundary" }),
            );
          },
          getRunNodePin: () => Effect.die("unused"),
        });
        const spec: WorkflowSendTaskSpec = {
          parentRunId: FactoryRunId.make("run:refine"),
          parentStepId: FactoryStepId.make("step:refine"),
          projectId: PROJECT_ALPHA,
          correlationId: "refinement",
          dedupKey: "draft",
          target: { workflowName: workflowId, version: 1 },
          input: {},
          budget: { maxTurns: 3 },
          cancellationPolicy: "cancel_with_parent",
        };
        const mismatch = yield* Effect.flip(tasks.sendTask(spec));
        assert.isEmpty(starts);
        assert.strictEqual(mismatch.reason, "version_mismatch");
        available = false;
        const current = {
          ...spec,
          dedupKey: "review",
          target: { workflowName: workflowId, version: 2 },
        };
        assert.strictEqual((yield* Effect.flip(tasks.sendTask(current))).reason, "not_found");
        available = true;
        assert.include(
          (yield* Effect.flip(tasks.sendTask(current))).message,
          "interpreter boundary",
        );
        assert.deepStrictEqual(starts, [2]);
      }).pipe(Effect.provide(services));
    },
  );

  it.effect.each(["cancelled", "failed", "timed_out"] as const)(
    "stops a late starter after a task is %s during dispatch",
    (status) =>
      Effect.gen(function* () {
        const dispatched = yield* Deferred.make<FactoryRunId>();
        const resume = yield* Deferred.make<void>();
        const env = makeEnv((id) =>
          Deferred.succeed(dispatched, id).pipe(Effect.andThen(Deferred.await(resume))),
        );
        yield* Effect.gen(function* () {
          const tasks = yield* WorkflowSendTask.WorkflowSendTask;
          const spec: WorkflowSendTaskSpec = {
            parentRunId: FactoryRunId.make("run:race"),
            parentStepId: FactoryStepId.make("step:race"),
            projectId: PROJECT_ALPHA,
            correlationId: TrimmedNonEmptyString.make("corr:race"),
            dedupKey: TrimmedNonEmptyString.make("dedup:race"),
            target: {
              workflowName: TrimmedNonEmptyString.make("factory.race"),
              version: PositiveInt.make(1),
            },
            input: {},
            budget: { maxTurns: PositiveInt.make(3), maxDurationMs: PositiveInt.make(500) },
            cancellationPolicy: "cancel_with_parent",
          };
          const fiber = yield* Effect.forkChild(Effect.flip(tasks.sendTask(spec)));
          const id = yield* Deferred.await(dispatched);
          if (status === "cancelled") {
            yield* tasks.cancelTask(id, "operator stop");
          } else {
            const usage = status === "failed" ? { turns: 4 } : { durationMs: 501 };
            const error = yield* Effect.flip(tasks.recordBudgetUsage(id, usage));
            assert.strictEqual(error.reason, "budget_exceeded");
          }
          yield* Deferred.succeed(resume, undefined);
          yield* Fiber.await(fiber);
          assert.strictEqual(
            Option.getOrThrow(yield* env.fakeStarter.service.getRunStatus(id)).status,
            "cancelled",
          );
          assert.strictEqual(
            (yield* Fiber.join(fiber)).reason,
            status === "cancelled" ? "cancelled" : "budget_exceeded",
          );
          assert.strictEqual(Option.getOrThrow(yield* tasks.getTaskByRunId(id)).status, status);
          assert.isTrue((yield* tasks.sendTask(spec)).deduplicated);
          assert.strictEqual(env.getStartCallCount(), 1);
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect("refuses a detached task's next turn once its turn limit is used", () =>
    Effect.gen(function* () {
      const tasks = yield* WorkflowSendTask.WorkflowSendTask;
      const sql = yield* SqlClient.SqlClient;
      const { childRunId } = yield* tasks.sendTask({
        parentRunId: FactoryRunId.make("run:limits"),
        parentStepId: FactoryStepId.make("step:limits"),
        projectId: PROJECT_ALPHA,
        correlationId: "limits",
        dedupKey: "limits",
        target: { workflowName: "limits", version: 1 },
        input: {},
        budget: { maxTurns: PositiveInt.make(1), maxCostUsd: 0 },
        cancellationPolicy: "independent",
      });
      assert.isNull(yield* checkDetachedBudget(sql, childRunId));
      yield* recordDetachedTurn(sql, childRunId, { turns: 1 }, 1000);
      assert.strictEqual(yield* checkDetachedBudget(sql, childRunId), "max_turns");
      assert.strictEqual(
        Option.getOrThrow(yield* tasks.getTaskByRunId(childRunId)).status,
        "running",
      );
      yield* recordDetachedTurn(sql, childRunId, { turns: 1, costUsd: 0.01 }, 2000);
      const budget = Option.getOrThrow(yield* tasks.getBudget(childRunId));
      assert.deepInclude(budget, { turnsUsed: 2, costUsdUsed: 0.01, exceededReason: "max_turns" });
      assert.strictEqual(
        Option.getOrThrow(yield* tasks.getTaskByRunId(childRunId)).status,
        "failed",
      );
      assert.isNull(yield* checkDetachedBudget(sql, "run:not-a-task"));
      assert.isUndefined(yield* recordDetachedTurn(sql, "run:not-a-task", { turns: 1 }, 3000));
    }).pipe(Effect.provide(makeEnv().layer)),
  );

  it.effect.each(["complete", "cancel", "completed", "failed", "timed_out"] as const)(
    "retries cleanup after the ledger records a detached task as %s",
    (action) => {
      let stops = 0;
      const env = makeEnv(undefined, (id) =>
        Effect.sync(() => {
          stops++;
          if (action !== "complete" && action !== "cancel") {
            const runs = env.fakeStarter.runsById;
            runs.set(id, { ...runs.get(id)!, status: action, endedAtMs: 1000 });
          }
        }),
      );
      return Effect.gen(function* () {
        const tasks = yield* WorkflowSendTask.WorkflowSendTask;
        const resources = yield* WorkflowResourceManager.WorkflowResourceManager;
        const parentRunId = FactoryRunId.make("run:parent");
        const { childRunId } = yield* tasks.sendTask({
          parentRunId,
          parentStepId: FactoryStepId.make("step:review"),
          projectId: PROJECT_ALPHA,
          correlationId: "review",
          dedupKey: "check",
          target: { workflowName: "check", version: 1 },
          input: {},
          budget: { maxTurns: 2 },
          cancellationPolicy: "cancel_with_parent",
        });
        let releases = 0;
        yield* resources.registerHold(childRunId, {
          holdId: "review-hold",
          kind: "resource",
          release: () =>
            Effect.sync(() => {
              releases++;
            }),
        });
        const finish =
          action === "complete"
            ? tasks.completeTask(childRunId)
            : tasks.handleParentCancelled(parentRunId, "stop").pipe(Effect.asVoid);
        env.setCleanupOffline(true);
        const interrupted = yield* finish.pipe(
          Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "success" }),
        );
        assert.strictEqual(interrupted, "store");
        assert.strictEqual(releases, 0);
        env.setCleanupOffline(false);
        yield* finish;
        yield* finish;
        assert.strictEqual(releases, 1);
        assert.strictEqual(stops, action === "complete" ? 0 : 1);
        assert.strictEqual(
          Option.getOrThrow(yield* tasks.getTaskByRunId(childRunId)).status,
          action === "cancel" ? "cancelled" : action === "complete" ? "completed" : action,
        );
      }).pipe(Effect.provide(env.layer));
    },
  );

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

        const invalid = yield* Effect.flip(
          sendSvc.sendTask({ ...independentSpec, input: { featureId: NaN } }),
        );
        assert.strictEqual(invalid.reason, "invalid_input");
        for (const dedupKey of ["draft-\ud800", "draft\0other"]) {
          const badKey = yield* Effect.flip(sendSvc.sendTask({ ...independentSpec, dedupKey }));
          assert.strictEqual(badKey.reason, "invalid_input");
        }
        assert.deepStrictEqual(yield* sendSvc.listTasksForParent(parentRunId), []);
        assert.strictEqual(env.getStartCallCount(), 0);

        const first = yield* sendSvc.sendTask(independentSpec);
        assert.isFalse(first.deduplicated);
        assert.strictEqual(env.getStartCallCount(), 1);

        // Resending with the identical dedupKey returns existing childRunId and starts NOTHING.
        const second = yield* sendSvc.sendTask(independentSpec);
        assert.isTrue(second.deduplicated);
        assert.strictEqual(second.childRunId, first.childRunId);
        assert.strictEqual(second.taskId, first.taskId);
        assert.strictEqual(
          (yield* Effect.flip(sendSvc.sendTask({ ...independentSpec, depth: Number.NaN }))).reason,
          "invalid_input",
        );
        assert.strictEqual(
          (yield* Effect.flip(sendSvc.recordBudgetUsage(first.childRunId, { costUsd: Infinity })))
            .reason,
          "invalid_input",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            sendSvc.sendTask({
              ...independentSpec,
              parentRunId: first.childRunId,
              projectId: ProjectId.make("other"),
            }),
          )).reason,
          "not_permitted",
        );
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
      let beforeStop: Effect.Effect<void, WorkflowStarterError> = Effect.fail(
        new WorkflowStarterError({ reason: "engine", message: "Stop unavailable" }),
      );
      const env = makeEnv(undefined, () => beforeStop);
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
            maxCostUsd: 0.3,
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
          costUsd: 0.1,
        });
        assert.strictEqual(ok.turnsUsed, 2);
        assert.strictEqual(ok.exceededReason, null);
        const atLimit = yield* sendSvc.recordBudgetUsage(dispatched.childRunId, { costUsd: 0.2 });
        assert.strictEqual(atLimit.costUsdUsed, 0.3);
        assert.strictEqual(atLimit.exceededReason, null);

        const offline = yield* Effect.flip(
          sendSvc.recordBudgetUsage(dispatched.childRunId, {
            turns: 0,
            durationMs: 1_000,
            costUsd: 0.000001,
          }),
        );
        const retained = yield* resources.inspectActiveResources(dispatched.childRunId);
        assert.deepStrictEqual(
          [offline.reason, retained.activeSlots.length, retained.activeHolds.length],
          ["store", 1, 1],
        );
        beforeStop = sendSvc.completeTask(dispatched.childRunId).pipe(Effect.orDie);
        const exceeded = yield* Effect.flip(sendSvc.recordBudgetUsage(dispatched.childRunId, {}));
        assert.strictEqual(exceeded.reason, "budget_exceeded");
        assert.strictEqual(
          Option.getOrThrow(yield* sendSvc.getTaskByRunId(dispatched.childRunId)).status,
          "failed",
        );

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

        const replay: WorkflowSendTaskSpec = {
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
          budget: {
            maxTurns: PositiveInt.make(5),
            maxDurationMs: PositiveInt.make(60000),
            maxCostUsd: 1,
          },
          cancellationPolicy: "independent",
        };
        for (const change of [
          { input: { changed: true } },
          { budget: { maxCostUsd: 100 } },
          { cancellationPolicy: "cancel_with_parent" as const },
          { target: { ...replay.target, version: PositiveInt.make(2) } },
        ]) {
          assert.strictEqual(
            (yield* Effect.flip(sendSvc.sendTask({ ...replay, ...change }))).reason,
            "invalid_input",
          );
        }
        assert.strictEqual(env.getStartCallCount(), 0);
        const recovered = yield* sendSvc.sendTask(replay);
        assert.strictEqual(env.getStartCallCount(), 1);
        assert.strictEqual(recovered.taskId, "detached-task:crashed-1");
        assert.isFalse(recovered.deduplicated);

        const taskOpt = yield* sendSvc.getTaskByRunId(recovered.childRunId);
        assert.isTrue(Option.isSome(taskOpt));
        assert.strictEqual(Option.getOrThrow(taskOpt).status, "running");
        yield* sql`UPDATE factory_workflow_detached_tasks SET parent_run_id=child_run_id WHERE task_id=${recovered.taskId}`;
        const cycle = yield* Effect.flip(
          sendSvc.sendTask({
            ...replay,
            parentRunId: recovered.childRunId,
            target: { ...replay.target, version: PositiveInt.make(2) },
          }),
        );
        assert.strictEqual(cycle.reason, "invalid_input");
        assert.strictEqual(env.getStartCallCount(), 1);
      }).pipe(Effect.provide(env.layer));
    },
  );
});
