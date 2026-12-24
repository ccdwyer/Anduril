import { assert, describe, it } from "@effect/vitest";
import { PositiveInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryTurnEpoch,
} from "@t3tools/contracts/factory";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import { formatIntakeIdempotencyKey } from "@t3tools/contracts/factoryIntake";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import type { WorkflowCallSpec, WorkflowSendTaskSpec } from "@t3tools/contracts/factoryWorkflows";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeFakeLeaseStore,
  makeFakeProjectRoleStore,
  makeFakeScheduler,
  makeFakeWorkerRegistry,
} from "../fleet/fakes/FakeFleetPorts.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { SchedulerPort } from "../fleet/scheduler/SchedulerPort.ts";
import * as FleetMigrations from "../fleet/registry/FleetMigrations.ts";
import * as SchedulerMigrations from "../fleet/scheduler/SchedulerMigrations.ts";
import * as IntakeMigrations from "../intake/core/IntakeMigrations.ts";
import * as IntakeOutboxWorker from "../intake/core/IntakeOutboxWorker.ts";
import * as IntakeStore from "../intake/core/IntakeStore.ts";
import * as PayloadRedactor from "../intake/redaction/PayloadRedactor.ts";
import * as RolesMigrations from "../roles/RolesMigrations.ts";
import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";
import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";
import * as OutboundEffectSender from "../steering/OutboundEffectSender.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import * as ReplaySafeEffect from "./ReplaySafeEffect.ts";
import * as WorkflowCall from "./WorkflowCall.ts";
import * as WorkflowCompositionMigrations from "./WorkflowCompositionMigrations.ts";
import * as WorkflowCompositionService from "./WorkflowCompositionService.ts";
import * as WorkflowResourceManager from "./WorkflowResourceManager.ts";
import * as WorkflowSendTask from "./WorkflowSendTask.ts";
import * as C2Runtime from "../intake/IntakeRuntime.ts";
import { makeFakeWorkflowStarter } from "../intake/fakes/FakeIntakePorts.ts";
import { IntakeStorePort } from "../intake/core/IntakeStorePort.ts";
import { WorkflowCompositionPort } from "./WorkflowCompositionPort.ts";
import {
  makeWorkflowExecutionBridgeLayer,
  WorkflowStarterError,
  WorkflowStarterPort,
  type InvokeChildWorkflowInput,
} from "./WorkflowStarterPort.ts";

const PROJECT_A = ProjectId.make("project-alpha");
const PROJECT_B = ProjectId.make("project-beta");

describe("Fable Slice 2 Remediation — Milestone C2 Workflows (S2-09..S2-12, S2-21, S2-22, S2-26)", () => {
  it.effect(
    "never falls back to cached status, cancellation or child launch on storage loss",
    () => {
      let launches = 0;
      const handler = { version: 1, execute: () => ++launches };
      const services = C2Runtime.makeInProcessWorkflowStarterLayer({
        childHandlers: new Map([["wf.child", new Map([[1, handler]])]]),
      }).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            NodeSqliteClient.layer({ filename: ":memory:" }),
            makeWorkflowExecutionBridgeLayer(),
          ),
        ),
      );
      return Effect.gen(function* () {
        yield* WorkflowCompositionMigrations.runWorkflowCompositionMigrations();
        const sql = yield* SqlClient.SqlClient;
        const starter = yield* WorkflowStarterPort;
        const runId = FactoryRunId.make("root");
        yield* starter.startWorkflow({
          runId,
          workflowName: "external",
          projectId: PROJECT_A,
          idempotencyKey: "external",
          input: {},
        });
        yield* sql`ALTER TABLE factory_workflow_starter_runs RENAME COLUMN output_json TO offline_output`;
        const unreadable = yield* Effect.isFailure(starter.getRunStatus(runId));
        yield* sql`ALTER TABLE factory_workflow_starter_runs RENAME COLUMN offline_output TO output_json`;
        yield* sql`ALTER TABLE factory_workflow_starter_runs RENAME TO offline`;
        const status = yield* Effect.isFailure(starter.getRunStatus(runId));
        const cancel = yield* Effect.isFailure(starter.cancelRun(runId, "stop"));
        const invoke = yield* Effect.isFailure(
          starter.invokeChildWorkflow({
            parentRunId: runId,
            parentStepId: FactoryStepId.make("step"),
            projectId: PROJECT_A,
            child: {
              workflowName: TrimmedNonEmptyString.make("wf.child"),
              version: PositiveInt.make(1),
            },
            input: {},
            timeoutMs: 5000,
            idempotencyKey: "child",
          }),
        );
        assert.deepStrictEqual(
          { unreadable, status, cancel, invoke, launches },
          { unreadable: true, status: true, cancel: true, invoke: true, launches: 0 },
        );
        yield* sql`ALTER TABLE offline RENAME TO factory_workflow_starter_runs`;
        yield* starter.cancelRun(runId, "stop");
        assert.strictEqual(
          Option.getOrThrow(yield* starter.getRunStatus(runId)).status,
          "cancelled",
        );
      }).pipe(Effect.provide(services));
    },
  );

  it.effect(
    "shares one child claim across starters and scopes its receipt to the original parent",
    () =>
      Effect.gen(function* () {
        yield* WorkflowCompositionMigrations.runWorkflowCompositionMigrations();
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        let launches = 0;
        const handler = {
          version: 1,
          execute: () =>
            Effect.gen(function* () {
              if (++launches === 1) {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(finish);
              }
              return "private child output";
            }),
        };
        const input = {
          parentRunId: FactoryRunId.make("parent"),
          parentStepId: FactoryStepId.make("step"),
          projectId: PROJECT_A,
          child: {
            workflowName: TrimmedNonEmptyString.make("wf.child"),
            version: PositiveInt.make(1),
          },
          input: {},
          timeoutMs: 5_000,
          idempotencyKey: "child-key",
        };
        const create = WorkflowStarterPort.pipe(
          Effect.provide(
            C2Runtime.makeInProcessWorkflowStarterLayer({
              childHandlers: new Map([[input.child.workflowName, new Map([[1, handler]])]]),
            }),
          ),
        );
        const first = yield* create;
        const other = yield* create;
        const running = yield* Effect.forkChild(first.invokeChildWorkflow(input));
        yield* Deferred.await(started);
        const concurrent = yield* Effect.isFailure(other.invokeChildWorkflow(input));
        yield* Deferred.succeed(finish, undefined);
        const receipt = yield* Fiber.join(running);
        assert.strictEqual(receipt.status, "completed");
        assert.deepStrictEqual(yield* other.invokeChildWorkflow(input), receipt);
        const rootReplay = yield* Effect.flip(
          other.startWorkflow({
            projectId: input.projectId,
            workflowName: input.child.workflowName,
            idempotencyKey: input.idempotencyKey,
            input: input.input,
          }),
        );
        assert.strictEqual(rootReplay.reason, "invalid_input");
        const denied = yield* Effect.forEach(
          [
            { ...input, projectId: ProjectId.make("other") },
            { ...input, parentRunId: FactoryRunId.make("other") },
            { ...input, childRunId: FactoryRunId.make("other") },
            { ...input, parentStepId: FactoryStepId.make("other") },
            { ...input, input: { changed: true } },
          ],
          (request) => Effect.isFailure(other.invokeChildWorkflow(request)),
        );
        assert.deepStrictEqual(
          { launches, concurrent, denied },
          { launches: 1, concurrent: true, denied: [true, true, true, true, true] },
        );
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE factory_workflow_starter_runs SET admission_digest=NULL`;
        assert.strictEqual(
          (yield* Effect.flip(other.invokeChildWorkflow(input))).reason,
          "invalid_input",
        );
        yield* sql`INSERT INTO factory_workflow_calls
          (edge_id, parent_run_id, parent_step_id, project_id, child_run_id, child_workflow_name,
           child_version, idempotency_key, input_json, timeout_ms, slot_handoff, status, started_at_ms)
          VALUES ('edge', 'parent', 'step', ${PROJECT_A}, ${receipt.runId}, 'wf.child', 1,
            'child-key', '{}', 5000, 'none', 'completed', 1)`;
        assert.deepStrictEqual(yield* other.invokeChildWorkflow(input), receipt);
        assert.strictEqual(
          (yield* Effect.flip(other.invokeChildWorkflow({ ...input, input: { changed: true } })))
            .reason,
          "invalid_input",
        );
        assert.strictEqual(launches, 1);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(["cancelled", "lost receipt", "failed"])(
    "reports the durable child outcome after the handler returns (%s)",
    (scenario) =>
      Effect.gen(function* () {
        yield* WorkflowCompositionMigrations.runWorkflowCompositionMigrations();
        const sql = yield* SqlClient.SqlClient;
        const childRunId = FactoryRunId.make("child");
        const second = yield* WorkflowStarterPort.pipe(
          Effect.provide(C2Runtime.makeInProcessWorkflowStarterLayer()),
        );
        if (scenario === "lost receipt")
          yield* sql`CREATE TRIGGER fail_child_save BEFORE UPDATE OF output_json ON factory_workflow_starter_runs
            BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END`;
        const handler = {
          version: 1,
          execute: () =>
            Effect.gen(function* () {
              if (scenario === "cancelled") yield* second.cancelRun(childRunId, "PM cancelled");
              if (scenario === "failed")
                return yield* new WorkflowStarterError({
                  reason: "engine",
                  message: "child failed",
                });
              return "late output";
            }),
        };
        const starter = yield* WorkflowStarterPort.pipe(
          Effect.provide(
            C2Runtime.makeInProcessWorkflowStarterLayer({
              childHandlers: new Map([["wf.child", new Map([[1, handler]])]]),
            }),
          ),
        );
        const invoke = starter.invokeChildWorkflow({
          childRunId,
          parentRunId: FactoryRunId.make("parent"),
          parentStepId: FactoryStepId.make("step"),
          projectId: PROJECT_A,
          child: {
            workflowName: TrimmedNonEmptyString.make("wf.child"),
            version: PositiveInt.make(1),
          },
          input: {},
          timeoutMs: 5_000,
          idempotencyKey: "child-key",
        });
        if (scenario === "cancelled") {
          const result = yield* invoke;
          assert.strictEqual(result.status, "cancelled");
          assert.isNull(result.output);
        } else {
          assert.isTrue(yield* Effect.isFailure(invoke));
        }
        const saved = Option.getOrThrow(yield* second.getRunStatus(childRunId));
        assert.strictEqual(saved.status, scenario === "lost receipt" ? "running" : scenario);
        assert.isTrue(yield* Effect.isFailure(invoke));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "S2-09: cancelNode and getCompositionTree fail closed for cross-project root runs with no composition edges and when ProjectRolePort is absent",
    () =>
      Effect.gen(function* () {
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const registry = makeFakeWorkerRegistry();
        const leaseStore = makeFakeLeaseStore({ workerRegistry: registry });
        const scheduler = makeFakeScheduler({ workerRegistry: registry });
        const fakeStarter = makeFakeWorkflowStarter();
        const roles = makeFakeProjectRoleStore();

        const runB = FactoryRunId.make("run:project-b-root-only");
        const stepB = FactoryStepId.make("step:project-b-1");

        const withRolesLayer = WorkflowCompositionService.layer.pipe(
          Layer.provideMerge(Layer.succeed(WorkflowStarterPort, fakeStarter.service)),
          Layer.provideMerge(Layer.succeed(SchedulerPort, scheduler.service)),
          Layer.provideMerge(Layer.succeed(LeasePort, leaseStore.service)),
          Layer.provideMerge(Layer.succeed(ProjectRolePort, roles.service)),
          Layer.provideMerge(
            Layer.effectDiscard(WorkflowCompositionMigrations.runWorkflowCompositionMigrations()),
          ),
          Layer.provideMerge(Layer.effectDiscard(FleetMigrations.runFleetMigrations())),
          Layer.provideMerge(Layer.effectDiscard(SchedulerMigrations.runSchedulerMigrations())),
          Layer.provideMerge(Layer.effectDiscard(RolesMigrations.runRolesMigrations())),
          Layer.provideMerge(Layer.effectDiscard(IntakeMigrations.runIntakeMigrations())),
          Layer.provideMerge(sqlite),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rpc = yield* WorkflowCompositionService.WorkflowCompositionRpc;

          roles.registerPrincipal({
            subject: "subj-alice",
            actorId: SteeringAuthorId.make("pm-alice"),
            displayName: "Alice",
          });
          yield* roles.service.setRole({
            projectId: PROJECT_A,
            actorId: SteeringAuthorId.make("pm-alice"),
            role: "pm",
          });

          const wB = yield* registry.service.enroll({
            workerId: WorkerId.make("worker-b-1"),
            hostName: "worker-b.local",
            os: "linux",
            capabilities: ["os.linux"],
            interactiveSlotsTotal: 0,
            headlessSlotsTotal: 1,
          });
          const leaseB = yield* leaseStore.service.acquire({
            workerId: wB.worker.workerId,
            projectId: PROJECT_B,
            requestId: FactoryRequestId.make("req:proj-b"),
            runId: runB,
            stepId: stepB,
            attemptId: FactoryAttemptId.make("att:proj-b"),
            slotId: "worker-b-1:headless:1" as never,
            poolKind: "headless",
            emitterId: FactoryEmitterId.make("runner:b"),
            emitterEpoch: FactoryEmitterEpoch.make(1),
            ttlMs: 60_000,
          });
          yield* sql`
            INSERT INTO factory_workflow_starter_runs (
              run_id, workflow_name, version, idempotency_key, project_id, parent_run_id,
              status, output_json, error_message, started_at_ms, ended_at_ms
            ) VALUES (
              ${runB}, 'factory.root', 1, 'idem:b-root', ${PROJECT_B}, NULL,
              'running', NULL, NULL, 1000, NULL
            )
          `;

          const aliceSession = {
            subject: "subj-alice",
            scopes: ["orchestration:read", "orchestration:operate"] as const,
          };

          const treeErr = yield* Effect.flip(
            rpc.getCompositionTree({ rootRunId: runB }, aliceSession),
          );
          assert.strictEqual(treeErr.reason, "not_permitted");

          const cancelErr = yield* Effect.flip(
            rpc.cancelNode({ runId: runB, reason: "cross-tenant cancel" }, aliceSession),
          );
          assert.strictEqual(cancelErr.reason, "not_permitted");

          const unknownErr = yield* Effect.flip(
            rpc.cancelNode(
              { runId: FactoryRunId.make("run:completely-unknown"), reason: "probe" },
              aliceSession,
            ),
          );
          assert.strictEqual(unknownErr.reason, "not_permitted");

          // Verify PROJECT_B's lease is STILL active!
          const stillActive = yield* leaseStore.service.getActiveLease(stepB);
          assert.strictEqual(stillActive._tag, "Some");
          if (stillActive._tag === "Some") {
            assert.strictEqual(stillActive.value.leaseId, leaseB.leaseId);
          }
        }).pipe(Effect.provide(withRolesLayer));

        // When ProjectRolePort is absent, RPC MUST fail closed!
        const withoutRolesLayer = WorkflowCompositionService.layer.pipe(
          Layer.provideMerge(Layer.succeed(WorkflowStarterPort, fakeStarter.service)),
          Layer.provideMerge(Layer.succeed(SchedulerPort, scheduler.service)),
          Layer.provideMerge(Layer.succeed(LeasePort, leaseStore.service)),
          Layer.provideMerge(
            Layer.effectDiscard(WorkflowCompositionMigrations.runWorkflowCompositionMigrations()),
          ),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        );
        yield* Effect.gen(function* () {
          const rpc = yield* WorkflowCompositionService.WorkflowCompositionRpc;
          const absentRolesErr = yield* Effect.flip(
            rpc.cancelNode(
              { runId: runB, reason: "no-roles" },
              { subject: "subj-alice", scopes: ["orchestration:operate"] },
            ),
          );
          assert.strictEqual(absentRolesErr.reason, "not_permitted");
        }).pipe(Effect.provide(withoutRolesLayer));
      }),
  );

  it.effect(
    "S2-10, S2-11, S2-12, S2-22: restart-safe IDs, replay dedup, timeout & cascade cancel target real childRunId, scoped SendTask dedup, atomic concurrent budget updates, and cycle/depth rejection",
    () =>
      Effect.gen(function* () {
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const registry = makeFakeWorkerRegistry();
        const leaseStore = makeFakeLeaseStore({ workerRegistry: registry });
        const scheduler = makeFakeScheduler({ workerRegistry: registry });

        yield* registry.service.enroll({
          workerId: WorkerId.make("w-wf-1"),
          hostName: "w-wf-1.local",
          os: "linux",
          capabilities: ["os.linux"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 2,
        });

        const cancelledRunIds: Array<FactoryRunId> = [];
        const startedChildRunIds: Array<FactoryRunId> = [];
        let childGate: Deferred.Deferred<Schema.Json, WorkflowStarterError> | null = null;

        let fallbackSeq = 0;
        const baseStarter = makeFakeWorkflowStarter();
        const instrumentedStarter: WorkflowStarterPort["Service"] = {
          ...baseStarter.service,
          invokeChildWorkflow: (input: InvokeChildWorkflowInput) =>
            Effect.gen(function* () {
              const runId = input.childRunId ?? FactoryRunId.make(`run:fallback-${++fallbackSeq}`);
              startedChildRunIds.push(runId);
              if (input.child.workflowName === "factory.slow.child" && childGate !== null) {
                const output = yield* Deferred.await(childGate);
                return {
                  runId,
                  version: input.child.version,
                  output,
                  status: "completed" as const,
                };
              }
              return {
                runId,
                version: input.child.version,
                output: { ok: true },
                status: "completed" as const,
              };
            }),
          cancelRun: (runId, reason) =>
            Effect.sync(() => {
              cancelledRunIds.push(runId);
            }).pipe(Effect.andThen(baseStarter.service.cancelRun(runId, reason))),
        };

        const buildLayer = () => {
          const resLayer = WorkflowResourceManager.layer.pipe(
            Layer.provideMerge(Layer.succeed(SchedulerPort, scheduler.service)),
            Layer.provideMerge(Layer.succeed(LeasePort, leaseStore.service)),
          );
          const callLayer = WorkflowCall.layerWith({ maxDepth: 2 }).pipe(
            Layer.provideMerge(resLayer),
          );
          const sendTaskLayer = WorkflowSendTask.layerWith({ maxDepth: 2 }).pipe(
            Layer.provideMerge(resLayer),
          );
          const compLayer = WorkflowCompositionService.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(resLayer, callLayer, sendTaskLayer)),
          );
          return Layer.mergeAll(compLayer, resLayer, callLayer, sendTaskLayer).pipe(
            Layer.provideMerge(Layer.succeed(WorkflowStarterPort, instrumentedStarter)),
            Layer.provideMerge(Layer.succeed(SchedulerPort, scheduler.service)),
            Layer.provideMerge(Layer.succeed(LeasePort, leaseStore.service)),
            Layer.provideMerge(
              Layer.effectDiscard(WorkflowCompositionMigrations.runWorkflowCompositionMigrations()),
            ),
            Layer.provideMerge(sqlite),
          );
        };

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const call = yield* WorkflowCall.WorkflowCall;
          const sendTask = yield* WorkflowSendTask.WorkflowSendTask;
          const composition = yield* WorkflowCompositionPort;

          const parentRun = FactoryRunId.make("run:parent-s2");
          const step1 = FactoryStepId.make("step:call-1");
          const spec: WorkflowCallSpec = {
            parentRunId: parentRun,
            parentStepId: step1,
            projectId: PROJECT_A,
            child: {
              workflowName: TrimmedNonEmptyString.make("factory.fast.child"),
              version: PositiveInt.make(1),
            },
            input: { hello: "world" },
            timeoutMs: PositiveInt.make(500),
            slotHandoff: "none",
            slotId: null,
          };

          // S2-10: Replay same parent step twice -> strictly 1 child invocation & identical childRunId.
          const first = yield* call.callChild(spec);
          const replay = yield* call.callChild(spec);
          assert.strictEqual(replay.childRunId, first.childRunId);
          assert.strictEqual(replay.edgeId, first.edgeId);
          assert.strictEqual(startedChildRunIds.length, 1);

          // S2-11: Timeout cancels the REAL childRunId and frees transferred slot cleanly.
          childGate = yield* Deferred.make<Schema.Json, WorkflowStarterError>();
          const parentSlot = yield* scheduler.service.requestSlot({
            requestId: FactoryRequestId.make("req:s2-timeout"),
            runId: parentRun,
            stepId: FactoryStepId.make("step:timeout"),
            projectId: PROJECT_A,
            requiredPool: "interactive",
            requiredCapabilities: ["os.linux"],
          });
          assert.strictEqual(parentSlot._tag, "Assigned");
          const timeoutSpec: WorkflowCallSpec = {
            parentRunId: parentRun,
            parentStepId: FactoryStepId.make("step:timeout"),
            projectId: PROJECT_A,
            child: {
              workflowName: TrimmedNonEmptyString.make("factory.slow.child"),
              version: PositiveInt.make(1),
            },
            input: {},
            timeoutMs: PositiveInt.make(100),
            slotHandoff: "transfer_to_child",
            slotId: parentSlot._tag === "Assigned" ? parentSlot.slot.slotId : null,
          };
          const timeoutFiber = yield* Effect.forkChild(Effect.flip(call.callChild(timeoutSpec)));
          yield* TestClock.adjust(Duration.millis(250));
          const timeoutErr = yield* Fiber.join(timeoutFiber);
          assert.strictEqual(timeoutErr.reason, "timeout");
          const timedOutChildId = startedChildRunIds[1]!;
          assert.include(cancelledRunIds, timedOutChildId);
          const slotsAfterTimeout = yield* scheduler.service.listSlots({ occupiedOnly: true });
          assert.isFalse(slotsAfterTimeout.some((s) => s.occupiedByRunId === timedOutChildId));

          // S2-11: cancelRunCascade mid-Call cancels the REAL childRunId and late child completion does NOT overwrite status='cancelled'!
          childGate = yield* Deferred.make<Schema.Json, WorkflowStarterError>();
          const cascadeParent = FactoryRunId.make("run:cascade-parent");
          const cascadeFiber = yield* Effect.forkChild(
            Effect.exit(
              call.callChild({
                parentRunId: cascadeParent,
                parentStepId: FactoryStepId.make("step:cascade"),
                projectId: PROJECT_A,
                child: {
                  workflowName: TrimmedNonEmptyString.make("factory.slow.child"),
                  version: PositiveInt.make(1),
                },
                input: {},
                timeoutMs: PositiveInt.make(5_000),
                slotHandoff: "none",
                slotId: null,
              }),
            ),
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const cascadeChildId = startedChildRunIds[2]!;
          assert.isDefined(cascadeChildId);

          yield* composition.cancelRunCascade(cascadeParent, "operator stop");
          assert.include(cancelledRunIds, cascadeChildId);
          yield* Deferred.succeed(childGate, { late: true });
          yield* Fiber.join(cascadeFiber);
          const [edgeRow] = yield* sql<{ readonly status: string }>`
            SELECT status FROM factory_workflow_calls WHERE child_run_id = ${cascadeChildId}
          `;
          assert.strictEqual(edgeRow?.status, "cancelled");

          // S2-12: SendTask dedupKey is scoped per (project_id, parent_run_id, dedup_key).
          const makeTaskSpec = (
            projectId: ProjectId,
            parentRunId: FactoryRunId,
          ): WorkflowSendTaskSpec => ({
            parentRunId,
            parentStepId: FactoryStepId.make("step:send"),
            projectId,
            correlationId: TrimmedNonEmptyString.make(`corr:${projectId}`),
            dedupKey: TrimmedNonEmptyString.make("shared-dedup-key"),
            target: {
              workflowName: TrimmedNonEmptyString.make("factory.task.notes"),
              version: PositiveInt.make(1),
            },
            input: {},
            budget: {
              maxTurns: PositiveInt.make(100),
              maxDurationMs: PositiveInt.make(60_000),
              maxCostUsd: 10,
            },
            cancellationPolicy: "independent",
          });
          const taskA = yield* sendTask.sendTask(
            makeTaskSpec(PROJECT_A, FactoryRunId.make("run:parent-a")),
          );
          const taskB = yield* sendTask.sendTask(
            makeTaskSpec(PROJECT_B, FactoryRunId.make("run:parent-b")),
          );
          assert.isFalse(taskA.deduplicated);
          assert.isFalse(taskB.deduplicated);
          assert.notStrictEqual(taskA.taskId, taskB.taskId);

          // S2-12: 50 concurrent +1 turns_used updates total strictly 50 (atomic SQL increment).
          yield* Effect.all(
            Array.from({ length: 50 }, () =>
              sendTask.recordBudgetUsage(taskA.childRunId, {
                turns: 1,
                durationMs: 10,
                costUsd: 0.01,
              }),
            ),
            { concurrency: "unbounded" },
          );
          const budget = yield* sendTask.getBudget(taskA.childRunId);
          assert.strictEqual(budget._tag, "Some");
          if (budget._tag === "Some") {
            assert.strictEqual(budget.value.turnsUsed, 50);
          }

          // S2-22: self-Call / ancestor cycle and exceeding maxDepth fail with invalid_input.
          const selfCycleErr = yield* Effect.flip(
            call.callChild({
              parentRunId: FactoryRunId.make("run:self-cycle"),
              parentStepId: FactoryStepId.make("step:cycle"),
              projectId: PROJECT_A,
              child: {
                workflowName: TrimmedNonEmptyString.make("factory.self"),
                version: PositiveInt.make(1),
              },
              input: {},
              timeoutMs: PositiveInt.make(1_000),
              slotHandoff: "none",
              slotId: null,
              ancestors: [
                {
                  workflowName: TrimmedNonEmptyString.make("factory.self"),
                  version: PositiveInt.make(1),
                },
              ],
            }),
          );
          assert.strictEqual(selfCycleErr.reason, "invalid_input");

          const d0 = FactoryRunId.make("run:d0");
          const d1 = FactoryRunId.make("run:d1");
          const d2 = FactoryRunId.make("run:d2");
          yield* sql`
            INSERT INTO factory_workflow_calls (
              edge_id, parent_run_id, parent_step_id, project_id, child_run_id,
              child_workflow_name, child_version, idempotency_key, input_json,
              timeout_ms, slot_handoff, slot_id, slot_transferred, status, started_at_ms
            ) VALUES
              ('edge:d0-d1', ${d0}, 'step:0', ${PROJECT_A}, ${d1}, 'wf.a', 1, 'k0', '{}', 1000, 'none', NULL, 0, 'running', 1000),
              ('edge:d1-d2', ${d1}, 'step:1', ${PROJECT_A}, ${d2}, 'wf.b', 1, 'k1', '{}', 1000, 'none', NULL, 0, 'running', 1001)
          `;
          const depthErr = yield* Effect.flip(
            call.callChild({
              parentRunId: d2,
              parentStepId: FactoryStepId.make("step:2"),
              projectId: PROJECT_A,
              child: {
                workflowName: TrimmedNonEmptyString.make("wf.c"),
                version: PositiveInt.make(1),
              },
              input: {},
              timeoutMs: PositiveInt.make(1_000),
              slotHandoff: "none",
              slotId: null,
            }),
          );
          assert.strictEqual(depthErr.reason, "invalid_input");

          const cycleErr = yield* Effect.flip(
            call.callChild({
              parentRunId: d1,
              parentStepId: FactoryStepId.make("step:back-to-a"),
              projectId: PROJECT_A,
              child: {
                workflowName: TrimmedNonEmptyString.make("wf.a"),
                version: PositiveInt.make(1),
              },
              input: {},
              timeoutMs: PositiveInt.make(1_000),
              slotHandoff: "none",
              slotId: null,
            }),
          );
          assert.strictEqual(cycleErr.reason, "invalid_input");
        }).pipe(Effect.provide(buildLayer()));
      }),
  );

  it.effect(
    "S2-21 & S2-10: C2Runtime durable starter fails not_found for unregistered child workflows, deduplicates across rebuilds, and background outbox fiber drains automatically",
    () =>
      Effect.gen(function* () {
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });

        yield* Effect.gen(function* () {
          yield* WorkflowCompositionMigrations.runWorkflowCompositionMigrations();
          yield* IntakeMigrations.runIntakeMigrations();

          const starter1 = yield* WorkflowStarterPort.pipe(
            Effect.provide(C2Runtime.makeInProcessWorkflowStarterLayer()),
          );

          // S2-21: unregistered child workflow MUST fail not_found (never { echoedInput }).
          const missingChild = yield* Effect.flip(
            starter1.invokeChildWorkflow({
              parentRunId: FactoryRunId.make("run:p1"),
              parentStepId: FactoryStepId.make("step:1"),
              projectId: PROJECT_A,
              child: {
                workflowName: TrimmedNonEmptyString.make("factory.unregistered.workflow"),
                version: PositiveInt.make(1),
              },
              input: { test: 1 },
              timeoutMs: 5_000,
              idempotencyKey: "idem-unreg-1",
            }),
          );
          assert.strictEqual(missingChild.reason, "not_found");

          // Start a workflow under starter #1.
          const started1 = yield* starter1.startWorkflow({
            workflowName: "factory.intake.triage",
            version: 1,
            projectId: PROJECT_A,
            idempotencyKey: "durable-idem-key-1",
            input: { issue: "SENTRY-1" },
          });

          // Rebuild starter #2 (simulating process restart) against the SAME SQLite database.
          const starter2 = yield* WorkflowStarterPort.pipe(
            Effect.provide(C2Runtime.makeInProcessWorkflowStarterLayer()),
          );
          const started2 = yield* starter2.startWorkflow({
            workflowName: "factory.intake.triage",
            version: 1,
            projectId: PROJECT_A,
            idempotencyKey: "durable-idem-key-1",
            input: { issue: "SENTRY-1" },
          });
          assert.strictEqual(started2.runId, started1.runId);
          assert.isTrue(started2.deduplicated);

          // S2-10: scoped background fiber drains pending outbox row automatically.
          const storeLayer = IntakeStore.layer.pipe(Layer.provide(PayloadRedactor.layer));
          const workerLayer = IntakeOutboxWorker.layer.pipe(
            Layer.provideMerge(storeLayer),
            Layer.provideMerge(C2Runtime.makeInProcessWorkflowStarterLayer()),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const store = yield* IntakeStorePort;
              const outboxWorker = yield* IntakeOutboxWorker.IntakeOutboxWorker;
              yield* store.ingestBatchAtomic({
                projectId: PROJECT_A,
                pluginName: "factory.intake.sentry",
                items: [
                  {
                    projectId: PROJECT_A,
                    source: "sentry",
                    incidentKey: "SENTRY-BG-1",
                    occurrenceKey: "initial:bg-1",
                    trigger: "first_seen",
                    idempotencyKey: formatIntakeIdempotencyKey({
                      installationId: TrimmedNonEmptyString.make("inst-bg"),
                      projectId: PROJECT_A,
                      source: TrimmedNonEmptyString.make("sentry"),
                      incidentKey: TrimmedNonEmptyString.make("SENTRY-BG-1"),
                      occurrenceKey: TrimmedNonEmptyString.make("initial:bg-1"),
                      trigger: "first_seen",
                    }),
                    redactedSummary: "Background drain test",
                    sourceRecordUrl: null,
                    externalPayloadRef: {
                      digestSha256: "a".repeat(64),
                      redactedFieldCount: 0,
                      vendorEventId: TrimmedNonEmptyString.make("evt-bg-1"),
                    },
                    severity: "high",
                    observedAtMs: 1_700_000_000_000,
                  },
                ],
                nowMs: 1_700_000_000_000,
              });
              yield* Effect.forkScoped(
                Effect.sleep(Duration.millis(50)).pipe(Effect.andThen(outboxWorker.drainOnce())),
              );
              yield* TestClock.adjust(Duration.millis(100));
              const items = yield* store.listWorkItems({ projectId: PROJECT_A });
              assert.strictEqual(items.length, 1);
              assert.isNotNull(items[0]!.workflowRunId);
            }).pipe(Effect.provide(workerLayer)),
          );
        }).pipe(Effect.provide(sqlite));
      }),
  );

  it.effect(
    "S2-26: ReplaySafeEffect encodes segments to prevent delimiter collisions and re-dispatches crashed claimed-but-undispatched rows",
    () =>
      Effect.gen(function* () {
        const key1 = ReplaySafeEffect.buildCompositeEffectKey({
          runId: FactoryRunId.make("a:b"),
          stepId: FactoryStepId.make("c"),
          logicalEffectName: "notify",
          attemptIntentRevision: FactoryIntentRevision.make(0),
        });
        const key2 = ReplaySafeEffect.buildCompositeEffectKey({
          runId: FactoryRunId.make("a"),
          stepId: FactoryStepId.make("b:c"),
          logicalEffectName: "notify",
          attemptIntentRevision: FactoryIntentRevision.make(0),
        });
        assert.notStrictEqual(key1, key2);

        const requestId = FactoryRequestId.make("req:crash-recovery");
        const stepId = FactoryStepId.make("step:crash-recovery");
        const attemptId = FactoryAttemptId.make("att:crash-recovery");
        const pm = SteeringAuthorId.make("pm:alice");
        const intentRevision = FactoryIntentRevision.make(0);
        const fence: OutboundDispatcher.OutboundFence = {
          leaseFence: FactoryLeaseFence.make(1),
          emitterId: FactoryEmitterId.make("runner:mac-01"),
          emitterEpoch: FactoryEmitterEpoch.make(1),
          turnEpoch: FactoryTurnEpoch.make(1),
        };

        let sendCount = 0;
        const senderLayer = Layer.succeed(
          OutboundEffectSender.OutboundEffectSender,
          OutboundEffectSender.OutboundEffectSender.of({
            capabilities: () => ({ readback: false, idempotent: true }),
            send: () =>
              Effect.sync(() => {
                sendCount += 1;
                return { _tag: "Confirmed" as const, remoteRef: `remote:${sendCount}` };
              }),
            readback: () => Effect.succeed({ _tag: "Unknown" as const }),
          }),
        );

        const layer = ReplaySafeEffect.layer.pipe(
          Layer.provideMerge(
            OutboundDispatcher.layerWith({
              sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS,
            }),
          ),
          Layer.provideMerge(senderLayer),
          Layer.provideMerge(FactoryDrainControl.layer),
          Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
          Layer.provideMerge(
            FakeSteeringCoordinator.layer({
              step: { _tag: "Active", currentAttemptId: attemptId },
              pm,
              attempt: { requestId, stepId, intentRevision },
            }),
          ),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const replay = yield* ReplaySafeEffect.ReplaySafeEffect;
          const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;

          const runId = FactoryRunId.make("run:crash-recovery");
          const input = {
            runId,
            requestId,
            stepId,
            attemptId,
            attemptIntentRevision: intentRevision,
            logicalEffectName: "pr_comment",
            effectType: "pr_comment" as const,
            fence,
            payload: { body: "hello" },
          };
          const effectKey = ReplaySafeEffect.buildCompositeEffectKey(input);

          // Simulate crash between claim and dispatch: claim row directly in OutboundDispatcher.
          const claim = yield* dispatcher.claim({
            effectKey,
            requestId,
            stepId,
            attemptId,
            effectType: input.effectType,
            payload: JSON.stringify(input.payload),
            fence,
          });
          assert.strictEqual(claim._tag, "Claimed");
          const [before] = yield* sql<{ readonly state: string }>`
            SELECT state FROM factory_steering_effects WHERE effect_key = ${effectKey}
          `;
          assert.strictEqual(before?.state, "claimed");

          // ReplaySafeEffect.executeEffect MUST re-dispatch the claimed row cleanly!
          const recovered = yield* replay.executeEffect(input);
          assert.strictEqual(recovered._tag, "Dispatched");
          assert.strictEqual(sendCount, 1);

          // Subsequent replay after dispatch MUST NOT re-dispatch (0 second dispatches)!
          const replayed = yield* replay.executeEffect(input);
          assert.strictEqual(replayed._tag, "ReplayedDuplicate");
          assert.strictEqual(sendCount, 1);
        }).pipe(Effect.provide(layer));
      }),
  );
});
