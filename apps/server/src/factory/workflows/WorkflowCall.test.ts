import { assert, describe, it } from "@effect/vitest";
import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import type { WorkflowCallSpec } from "@t3tools/contracts/factoryWorkflows";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeFakeLeaseStore,
  makeFakeScheduler,
  makeFakeWorkerRegistry,
} from "../fleet/fakes/FakeFleetPorts.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { SchedulerPort } from "../fleet/scheduler/SchedulerPort.ts";
import { makeFakeWorkflowStarter } from "../intake/fakes/FakeIntakePorts.ts";
import { WorkflowStarterPort, type InvokeChildWorkflowInput } from "./WorkflowStarterPort.ts";
import * as WorkflowCall from "./WorkflowCall.ts";
import { runWorkflowCompositionMigrations } from "./WorkflowCompositionMigrations.ts";
import * as WorkflowResourceManager from "./WorkflowResourceManager.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");

const VerifyInputSchema = Schema.Struct({
  previewUrl: Schema.String,
  platform: Schema.Literals(["web", "ios"]),
});

const VerifyOutputSchema = Schema.Struct({
  verdict: Schema.Literals(["pass", "fail"]),
  checkedVersion: Schema.NumberFromString,
});

const makeEnv = (options?: {
  readonly starterOverride?: WorkflowStarterPort["Service"];
  readonly callOptions?: WorkflowCall.WorkflowCallOptions;
}) => {
  const registry = makeFakeWorkerRegistry();
  const leaseStore = makeFakeLeaseStore({ workerRegistry: registry });
  const scheduler = makeFakeScheduler({ workerRegistry: registry });
  const fakeStarter = makeFakeWorkflowStarter();

  const starterService = options?.starterOverride ?? fakeStarter.service;
  const callLayer =
    options?.callOptions === undefined
      ? WorkflowCall.layer
      : WorkflowCall.layerWith(options.callOptions);

  const resourceLayer = WorkflowResourceManager.layer.pipe(
    Layer.provideMerge(Layer.succeed(SchedulerPort, SchedulerPort.of(scheduler.service))),
    Layer.provideMerge(Layer.succeed(LeasePort, LeasePort.of(leaseStore.service))),
  );

  const layer = callLayer.pipe(
    Layer.provideMerge(resourceLayer),
    Layer.provideMerge(Layer.succeed(WorkflowStarterPort, WorkflowStarterPort.of(starterService))),
    Layer.provideMerge(Layer.effectDiscard(runWorkflowCompositionMigrations())),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

  return { registry, leaseStore, scheduler, fakeStarter, layer };
};

describe("WorkflowCall (C2-9)", () => {
  it.effect(
    "pins exact child (workflowName, version) without floating to latest and validates typed input/output",
    () => {
      const env = makeEnv();
      env.fakeStarter.registerChildWorkflow("factory.validation.verify-preview", 1, () => ({
        verdict: "pass",
        checkedVersion: "1",
      }));
      env.fakeStarter.registerChildWorkflow("factory.validation.verify-preview", 2, () => ({
        verdict: "pass",
        checkedVersion: "2",
      }));

      return Effect.gen(function* () {
        const callSvc = yield* WorkflowCall.WorkflowCall;
        yield* callSvc.registerContract({
          pin: {
            workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
            version: PositiveInt.make(1),
          },
          inputSchema: VerifyInputSchema,
          outputSchema: VerifyOutputSchema,
        });

        const spec: WorkflowCallSpec = {
          parentRunId: FactoryRunId.make("run:parent-v1"),
          parentStepId: FactoryStepId.make("step:verify"),
          projectId: PROJECT_ALPHA,
          child: {
            workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
            version: PositiveInt.make(1),
          },
          input: { previewUrl: "https://preview.example.test/1", platform: "web" },
          timeoutMs: PositiveInt.make(5_000),
          slotHandoff: "none",
          slotId: null,
        };

        // Invokes pinned v1 even though v2 is registered.
        const result = yield* callSvc.callTyped(spec, {
          inputSchema: VerifyInputSchema,
          outputSchema: VerifyOutputSchema,
        });
        assert.strictEqual(result.version, 1);
        assert.strictEqual(result.output.verdict, "pass");
        assert.strictEqual(result.output.checkedVersion, 1);
        assert.strictEqual(result.status, "completed");
        const replay = yield* callSvc.callTyped(spec, {
          inputSchema: VerifyInputSchema,
          outputSchema: VerifyOutputSchema,
        });
        assert.deepStrictEqual(replay, result);

        // Edge persisted in factory_workflow_calls.
        const calls = yield* callSvc.listCallsForParent(FactoryRunId.make("run:parent-v1"));
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0]?.childVersion, 1);
        assert.strictEqual(calls[0]?.status, "completed");

        // Rejects invalid typed input.
        const badInput = yield* Effect.exit(
          callSvc.callChild({
            ...spec,
            input: { previewUrl: 123, platform: "android" },
          }),
        );
        assert.isTrue(Exit.isFailure(badInput));

        // Rejects unpinned/unregistered version.
        const badVersion = yield* Effect.exit(
          callSvc.callChild({
            ...spec,
            child: {
              workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
              version: PositiveInt.make(3),
            },
          }),
        );
        assert.isTrue(Exit.isFailure(badVersion));
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "recovers typed output after losing the parent receipt without repeating the child",
    () => {
      const starter = makeFakeWorkflowStarter();
      const bothReading = Deferred.makeUnsafe<void>();
      let readers = 0;
      const env = makeEnv({
        starterOverride: {
          ...starter.service,
          getRunStatus: (id) =>
            Effect.gen(function* () {
              if (id.startsWith("child-run:")) {
                if (++readers === 2) yield* Deferred.succeed(bothReading, undefined);
                yield* Deferred.await(bothReading);
              }
              return yield* starter.service.getRunStatus(id);
            }),
        },
      });
      let starts = 0;
      starter.registerChildWorkflow("verify", 1, () => ({
        verdict: "pass",
        checkedVersion: String(++starts),
      }));
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const calls = yield* WorkflowCall.WorkflowCall;
        const parentRunId = FactoryRunId.make("checkout");
        const verify = calls.callTyped(
          {
            parentRunId,
            parentStepId: FactoryStepId.make("step:verify"),
            projectId: PROJECT_ALPHA,
            child: { workflowName: "verify", version: 1 },
            input: { previewUrl: "https://preview.example.test/1", platform: "web" },
            timeoutMs: 1000,
            slotHandoff: "none",
            slotId: null,
          },
          { inputSchema: VerifyInputSchema, outputSchema: VerifyOutputSchema },
        );
        yield* sql`CREATE TEMP TRIGGER reject_completion BEFORE UPDATE ON factory_workflow_calls
        WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`;
        assert.isTrue(Exit.isFailure(yield* Effect.exit(verify)));
        yield* sql`DROP TRIGGER reject_completion`;
        const [recovered, concurrent] = yield* Effect.all([verify, verify], { concurrency: 2 });
        assert.deepStrictEqual(concurrent, recovered);
        assert.deepStrictEqual(recovered.output, { verdict: "pass", checkedVersion: 1 });
        assert.deepStrictEqual(yield* verify, recovered);
        assert.strictEqual(starts, 1);
        assert.deepStrictEqual(
          (yield* calls.listCallsForParent(parentRunId)).map((call) => call.status),
          ["completed"],
        );
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect.each(["completed", "failed"] as const)(
    "retries a failed transfer receipt without running the %s child again",
    (outcome) => {
      const env = makeEnv();
      let starts = 0;
      env.fakeStarter.registerChildWorkflow("verify", 1, () => ({ attempt: ++starts }));
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const calls = yield* WorkflowCall.WorkflowCall;
        yield* env.registry.service.enroll({
          workerId: WorkerId.make("web"),
          hostName: TrimmedNonEmptyString.make("web.local"),
          os: "linux",
          capabilities: ["node.build"],
          interactiveSlotsTotal: NonNegativeInt.make(1),
          headlessSlotsTotal: NonNegativeInt.make(0),
        });
        const parentRunId = FactoryRunId.make("checkout");
        const parentStepId = FactoryStepId.make("step:verify");
        const assigned = yield* env.scheduler.service.requestSlot({
          requestId: FactoryRequestId.make("feature"),
          runId: parentRunId,
          stepId: parentStepId,
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["node.build"],
        });
        assert.strictEqual(assigned._tag, "Assigned");
        if (assigned._tag !== "Assigned") return;
        if (outcome === "failed") {
          yield* calls.registerContract({
            pin: { workflowName: "verify", version: 1 },
            inputSchema: Schema.Json,
            outputSchema: VerifyOutputSchema,
          });
        }
        const verify = calls.callChild({
          parentRunId,
          parentStepId,
          projectId: PROJECT_ALPHA,
          child: { workflowName: "verify", version: 1 },
          input: {},
          timeoutMs: 1000,
          slotHandoff: "transfer_to_child",
          slotId: assigned.slot.slotId,
        });
        yield* sql`CREATE TEMP TRIGGER reject_cleanup BEFORE UPDATE ON factory_workflow_slot_transfers
        BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`;
        const first = yield* verify.pipe(
          Effect.match({ onSuccess: () => "completed", onFailure: (error) => error.reason }),
        );
        yield* sql`DROP TRIGGER reject_cleanup`;
        const replay = yield* verify.pipe(
          Effect.match({
            onSuccess: (result) => result.output,
            onFailure: (error) => error.reason,
          }),
        );
        const [edge] = yield* calls.listCallsForParent(parentRunId);
        const [transfer] = yield* sql<{
          state: string;
        }>`SELECT state FROM factory_workflow_slot_transfers WHERE edge_id=${edge!.edgeId}`;
        assert.deepStrictEqual(
          [first, edge?.status, transfer?.state, replay, starts],
          outcome === "completed"
            ? ["store", "completed", "released", { attempt: 1 }, 1]
            : ["invalid_input", "failed", "released", "store", 1],
        );
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "propagates timeout and parent interruption immediately to child and cleans up transferred slots",
    () => {
      const cancelledRuns: Array<{ readonly runId: FactoryRunId; readonly reason: string }> = [];
      let startedDeferred: Deferred.Deferred<void> | null = null;

      const slowStarter: WorkflowStarterPort["Service"] = {
        startWorkflow: () => Effect.die("unused"),
        invokeChildWorkflow: (_input: InvokeChildWorkflowInput) =>
          Effect.gen(function* () {
            if (startedDeferred !== null) {
              yield* Deferred.succeed(startedDeferred, undefined);
            }
            return yield* Effect.never;
          }),
        cancelRun: (runId, reason) =>
          Effect.sync(() => {
            cancelledRuns.push({ runId, reason });
          }),
        getRunStatus: () => Effect.succeedNone,
      };

      const env = makeEnv({ starterOverride: slowStarter });

      return Effect.gen(function* () {
        yield* env.registry.service.enroll({
          workerId: WorkerId.make("mac-sole-01"),
          hostName: TrimmedNonEmptyString.make("mac-sole-01.local"),
          os: "macos",
          capabilities: ["os.macos", "ios.simulator"],
          interactiveSlotsTotal: NonNegativeInt.make(1),
          headlessSlotsTotal: NonNegativeInt.make(0),
        });

        const parentRunId = FactoryRunId.make("run:parent-timeout");
        const assigned = yield* env.scheduler.service.requestSlot({
          requestId: FactoryRequestId.make("req:timeout"),
          runId: parentRunId,
          stepId: FactoryStepId.make("step:sim"),
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
        });
        assert.strictEqual(assigned._tag, "Assigned");
        if (assigned._tag !== "Assigned") return;

        const callSvc = yield* WorkflowCall.WorkflowCall;
        const resources = yield* WorkflowResourceManager.WorkflowResourceManager;

        // 1. Timeout propagation + slot cleanup.
        const timeoutFiber = yield* Effect.forkChild(
          callSvc.callChild({
            parentRunId,
            parentStepId: FactoryStepId.make("step:sim"),
            projectId: PROJECT_ALPHA,
            child: {
              workflowName: TrimmedNonEmptyString.make("factory.validation.simulator-smoke"),
              version: PositiveInt.make(1),
            },
            input: { case: "timeout" },
            timeoutMs: PositiveInt.make(1_000),
            slotHandoff: "transfer_to_child",
            slotId: assigned.slot.slotId,
          }),
        );
        yield* TestClock.adjust(Duration.millis(1_500));
        const timeoutExit = yield* Fiber.await(timeoutFiber);
        assert.isTrue(Exit.isFailure(timeoutExit));
        assert.isTrue(cancelledRuns.some((c) => c.reason === "call_timeout"));

        const afterTimeout = yield* resources.inspectActiveResources();
        assert.strictEqual(afterTimeout.activeSlots.length, 0);
        assert.strictEqual(afterTimeout.activeLeases.length, 0);
        assert.strictEqual(afterTimeout.activeHolds.length, 0);

        // 2. Parent cancellation propagation + slot cleanup.
        const parentRun2 = FactoryRunId.make("run:parent-cancel");
        const assigned2 = yield* env.scheduler.service.requestSlot({
          requestId: FactoryRequestId.make("req:cancel"),
          runId: parentRun2,
          stepId: FactoryStepId.make("step:sim2"),
          projectId: PROJECT_ALPHA,
          requiredPool: "interactive",
          requiredCapabilities: ["os.macos", "ios.simulator"],
        });
        assert.strictEqual(assigned2._tag, "Assigned");
        if (assigned2._tag !== "Assigned") return;

        startedDeferred = yield* Deferred.make<void>();
        const cancelFiber = yield* Effect.forkChild(
          callSvc.callChild({
            parentRunId: parentRun2,
            parentStepId: FactoryStepId.make("step:sim2"),
            projectId: PROJECT_ALPHA,
            child: {
              workflowName: TrimmedNonEmptyString.make("factory.validation.simulator-smoke"),
              version: PositiveInt.make(1),
            },
            input: { case: "cancel" },
            timeoutMs: PositiveInt.make(60_000),
            slotHandoff: "transfer_to_child",
            slotId: assigned2.slot.slotId,
          }),
        );
        yield* Deferred.await(startedDeferred);
        yield* Fiber.interrupt(cancelFiber);

        assert.isTrue(cancelledRuns.some((c) => c.reason === "parent_cancelled"));
        const calls2 = yield* callSvc.listCallsForParent(parentRun2);
        assert.strictEqual(calls2[0]?.status, "cancelled");

        const afterCancel = yield* resources.inspectActiveResources();
        assert.strictEqual(afterCancel.activeSlots.length, 0);
        assert.strictEqual(afterCancel.activeLeases.length, 0);
        assert.strictEqual(afterCancel.activeHolds.length, 0);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "R2-S2-16: includes input SHA-256 digest in Call idempotency key so loop re-entry with different inputs executes fresh",
    () => {
      let invocations = 0;
      const env = makeEnv();
      env.fakeStarter.registerChildWorkflow("factory.loop.step", 1, (call) => {
        invocations += 1;
        return {
          iteration: (call.input as { readonly item: number }).item * 10,
          callNum: invocations,
        };
      });

      return Effect.gen(function* () {
        const callSvc = yield* WorkflowCall.WorkflowCall;
        const baseSpec: WorkflowCallSpec = {
          parentRunId: FactoryRunId.make("run:loop-parent"),
          parentStepId: FactoryStepId.make("step:loop-call"),
          projectId: PROJECT_ALPHA,
          child: {
            workflowName: TrimmedNonEmptyString.make("factory.loop.step"),
            version: PositiveInt.make(1),
          },
          input: { item: 1 },
          timeoutMs: PositiveInt.make(5_000),
          slotHandoff: "none",
          slotId: null,
        };

        const first = yield* callSvc.callChild(baseSpec);
        const replaySame = yield* callSvc.callChild(baseSpec);
        const secondDifferent = yield* callSvc.callChild({ ...baseSpec, input: { item: 2 } });

        assert.deepStrictEqual(first.output, { iteration: 10, callNum: 1 });
        assert.deepStrictEqual(replaySame.output, { iteration: 10, callNum: 1 });
        assert.deepStrictEqual(secondDifferent.output, { iteration: 20, callNum: 2 });
        const sql = yield* SqlClient.SqlClient;
        const wrongProject = yield* Effect.flip(
          callSvc.callChild({ ...baseSpec, projectId: ProjectId.make("other") }),
        );
        assert.strictEqual(wrongProject.reason, "not_permitted");
        yield* sql`UPDATE factory_workflow_calls SET status = 'cancelled' WHERE edge_id = ${first.edgeId}`;
        assert.strictEqual((yield* Effect.flip(callSvc.callChild(baseSpec))).reason, "cancelled");
        // A cancellation can also land after the edge becomes visible but before handoff completes.
        yield* sql`CREATE TEMP TRIGGER cancel_before_dispatch AFTER INSERT ON factory_workflow_calls
          BEGIN
            UPDATE factory_workflow_calls SET status='cancelled' WHERE edge_id=NEW.edge_id;
          END`;
        const stopped = yield* Effect.flip(callSvc.callChild({ ...baseSpec, input: { item: 3 } }));
        assert.strictEqual(stopped.reason, "cancelled");
        assert.strictEqual(invocations, 2);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("rejects non-JSON inputs before hashing or replaying a null receipt", () => {
    const env = makeEnv();
    let invocations = 0;
    env.fakeStarter.registerChildWorkflow("factory.echo", 1, () => ++invocations);

    return Effect.gen(function* () {
      const callSvc = yield* WorkflowCall.WorkflowCall;
      const spec: WorkflowCallSpec = {
        parentRunId: FactoryRunId.make("run:json-parent"),
        parentStepId: FactoryStepId.make("step:echo"),
        projectId: PROJECT_ALPHA,
        child: {
          workflowName: TrimmedNonEmptyString.make("factory.echo"),
          version: PositiveInt.make(1),
        },
        input: { item: null },
        timeoutMs: PositiveInt.make(5_000),
        slotHandoff: "none",
        slotId: null,
      };
      yield* callSvc.callChild(spec);
      const cycle: Record<string, Schema.Json> = {};
      cycle.self = cycle;
      for (const input of [{ item: NaN }, { item: Infinity }, cycle]) {
        const error = yield* Effect.flip(callSvc.callChild({ ...spec, input }));
        assert.strictEqual(error.reason, "invalid_input");
      }
      for (const step of ["step:\ud800", "step:build\0other"]) {
        const badStep = yield* Effect.flip(
          callSvc.callChild({ ...spec, parentStepId: FactoryStepId.make(step) }),
        );
        assert.strictEqual(badStep.reason, "invalid_input");
      }
      assert.strictEqual(invocations, 1);
      assert.strictEqual((yield* callSvc.listCallsForParent(spec.parentRunId)).length, 1);

      env.fakeStarter.registerChildWorkflow("factory.echo", 1, () => ({ item: Infinity }));
      const invalidOutput = yield* Effect.flip(callSvc.callChild({ ...spec, input: { item: 2 } }));
      assert.strictEqual(invalidOutput.reason, "invalid_input");
      const calls = yield* callSvc.listCallsForParent(spec.parentRunId);
      assert.deepStrictEqual(calls.map((call) => call.status).sort(), ["completed", "failed"]);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect(
    "N-1: rejects non-completed child statuses (failed, waiting/running) as failures instead of returning success",
    () => {
      const baseStarter = makeFakeWorkflowStarter().service;
      const env = makeEnv({
        starterOverride: WorkflowStarterPort.of({
          ...baseStarter,
          invokeChildWorkflow: (input) =>
            Effect.succeed({
              runId: input.childRunId ?? FactoryRunId.make("run:non-completed-child"),
              version: input.child.version,
              output: { partial: true },
              status:
                (input.input as { readonly forcedStatus: string }).forcedStatus === "failed"
                  ? ("failed" as const)
                  : ("waiting" as unknown as "running"),
            }),
        }),
      });

      return Effect.gen(function* () {
        const callSvc = yield* WorkflowCall.WorkflowCall;
        const failedErr = yield* Effect.flip(
          callSvc.callChild({
            parentRunId: FactoryRunId.make("run:n1-parent"),
            parentStepId: FactoryStepId.make("step:n1-failed"),
            projectId: PROJECT_ALPHA,
            child: {
              workflowName: TrimmedNonEmptyString.make("factory.child.fail"),
              version: PositiveInt.make(1),
            },
            input: { forcedStatus: "failed" },
            timeoutMs: PositiveInt.make(5_000),
            slotHandoff: "none",
            slotId: null,
          }),
        );
        assert.strictEqual(failedErr.reason, "store");
        assert.include(failedErr.message, "status=failed");

        const waitingErr = yield* Effect.flip(
          callSvc.callChild({
            parentRunId: FactoryRunId.make("run:n1-parent"),
            parentStepId: FactoryStepId.make("step:n1-waiting"),
            projectId: PROJECT_ALPHA,
            child: {
              workflowName: TrimmedNonEmptyString.make("factory.child.wait"),
              version: PositiveInt.make(1),
            },
            input: { forcedStatus: "waiting" },
            timeoutMs: PositiveInt.make(5_000),
            slotHandoff: "none",
            slotId: null,
          }),
        );
        assert.strictEqual(waitingErr.reason, "store");
        assert.include(waitingErr.message, "status=waiting");
      }).pipe(Effect.provide(env.layer));
    },
  );
});
