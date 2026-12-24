import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAuthoringError,
  WorkflowDefId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { FactoryIntakeError } from "@t3tools/contracts/factoryIntake";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  WorkflowInterpreterPort,
  type InterpretedRunRecord,
} from "../interpreter/WorkflowInterpreterPort.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import * as DurableApprovalResumeService from "./DurableApprovalResumeService.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import { VerifierSetupHold } from "./ProviderMeteredDispatcher.ts";
import { mobileRefusal } from "../intake/manual/MobileVerifierReadiness.ts";

describe("DurableApprovalResumeService", () => {
  it.effect.each([
    ...[
      "waiting_approval",
      "pr_opened",
      "pr_pending_review",
      "pr_pending_checks",
      "pr_blocked",
      "pr_closed",
      "pr_conflict",
      "remote_unknown_parked",
      "merged",
    ].map((deliveryStatus) => ({
      deliveryStatus,
      runStatus: "completed" as const,
      expected: deliveryStatus === "waiting_approval" ? "completed" : deliveryStatus,
    })),
    { deliveryStatus: "pr_opened", runStatus: "cancelled", expected: "cancelled" },
    { deliveryStatus: "pr_pending_review", runStatus: "failed", expected: "failed" },
    { deliveryStatus: "pr_blocked", runStatus: "budget_exceeded", expected: "budget_exceeded" },
    { deliveryStatus: "remote_unknown_parked", runStatus: "cancelled", expected: "cancelled" },
    {
      deliveryStatus: "remote_unknown_parked",
      runStatus: "failed",
      pending: "merge",
      expected: "remote_unknown_parked",
    },
    {
      deliveryStatus: "remote_unknown_parked",
      runStatus: "budget_exceeded",
      pending: "create",
      expected: "budget_exceeded",
    },
    { deliveryStatus: "merged", runStatus: "cancelled", expected: "merged" },
  ] as const)(
    "settles a retried wakeup after delivery advances (T4, $deliveryStatus, $runStatus)",
    (scenario) =>
      Effect.gen(function* () {
        const { deliveryStatus, runStatus, expected } = scenario;
        const pending = "pending" in scenario ? scenario.pending : null;
        const resumeCalls: Array<string> = [];
        const syncedOuterRuns: Array<DurableApprovalResumeService.OuterRunSyncPayload> = [];

        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const interpreter = Layer.succeed(
          WorkflowInterpreterPort,
          WorkflowInterpreterPort.of({
            startInterpretedRun: () => Effect.die("unused"),
            resumeRun: (runId) =>
              Effect.sync(() => {
                resumeCalls.push(runId);
                return {
                  runId,
                  pin: {
                    runId,
                    projectId: ProjectId.make("proj-1"),
                    workflowId: WorkflowDefId.make("wf-web"),
                    version: 1,
                    canonicalSha256: "a".repeat(64) as never,
                    pinnedTemplates: {},
                    nodeIds: [WorkflowNodeId.make("gate-1")],
                    pinnedAtMs: 1_000,
                  },
                  status: runStatus,
                  currentNodeId: null,
                  completedNodeIds: [WorkflowNodeId.make("gate-1")],
                  idempotencyKey: "idem-1",
                  startedAtMs: 1_000,
                  updatedAtMs: 3_000,
                  failureReason: null,
                } satisfies InterpretedRunRecord;
              }),
            getRunNodePin: () => Effect.succeedNone,
          }),
        );
        const coordinator = FactoryCoordinator.layer.pipe(Layer.provide(sqlite));
        const resumerLayer = DurableApprovalResumeService.layerWith({
          onOuterRunSynced: (payload) =>
            Effect.sync(() => {
              syncedOuterRuns.push(payload);
            }),
        }).pipe(Layer.provide(Layer.mergeAll(sqlite, ledger, interpreter, coordinator)));

        yield* Effect.gen(function* () {
          yield* runFactoryExecutionMigrations();
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const resumer = yield* DurableApprovalResumeService.DurableApprovalResumeService;
          const changes = yield* (yield* FactoryCoordinator.FactoryCoordinator).openBoardChanges;

          yield* store.createCorrelation({
            correlationId: "corr-res-1",
            projectId: "proj-1",
            requestId: "req-res-1",
            outerRunId: "c2-outer-1",
            interpretedRunId: "interp-run-1",
            status: "waiting_approval",
            intentRevision: 1,
          });

          // First approval notification creates durable wakeup
          const first = yield* resumer.notifyDecisionApproved({
            decisionId: "dec-approve-1",
            correlationId: "corr-res-1",
            interpretedRunId: "interp-run-1",
            gateId: "gate-pr",
            intentRevision: 1,
            nowMs: 2_000,
          });
          assert.isTrue(first.created);

          // Duplicate approval notification (T4 crash/retry) is an idempotent no-op!
          const dup = yield* resumer.notifyDecisionApproved({
            decisionId: "dec-approve-1",
            correlationId: "corr-res-1",
            interpretedRunId: "interp-run-1",
            gateId: "gate-pr",
            intentRevision: 1,
            nowMs: 2_100,
          });
          assert.isFalse(dup.created);
          assert.strictEqual(dup.wakeup.wakeupId, first.wakeup.wakeupId);

          const sql = yield* SqlClient.SqlClient;
          yield* runWorkflowCompositionMigrations();
          yield* sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms) VALUES ('c2-outer-1','wf-web',1,'idem-1','proj-1','running',1000)`;
          const outerStatus = sql<{
            status: string;
          }>`SELECT status FROM factory_workflow_starter_runs WHERE run_id='c2-outer-1'`;
          yield* sql`CREATE TRIGGER fail_ack BEFORE UPDATE ON factory_approval_wakeups WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT,'internal database detail'); END`;
          const [failure] = yield* resumer.processPendingWakeups({ nowMs: 2500, maxAttempts: 1 });
          assert.strictEqual(failure?.status, "failed");
          assert.notInclude(failure?.errorMessage ?? "", "internal database detail");
          assert.strictEqual(
            Option.getOrThrow(yield* store.getCorrelationById("corr-res-1")).status,
            "waiting_approval",
          );
          assert.strictEqual((yield* outerStatus)[0]?.status, "running");
          assert.strictEqual(syncedOuterRuns.length, 0);
          yield* sql`DROP TRIGGER fail_ack`;

          if (deliveryStatus !== "waiting_approval") {
            yield* store.updateCorrelation("corr-res-1", {
              status: deliveryStatus,
              prNumber: pending === "create" ? null : 42,
              pendingDelivery: pending,
              ...(deliveryStatus === "merged"
                ? { mergeCommitSha: "confirmed", mergeMethod: "squash" }
                : {}),
            });
          }
          // Retry after rollback re-reads the terminal interpreter receipt.
          const outcomes1 = yield* resumer.processPendingWakeups({
            claimerId: "worker-1",
            nowMs: 3_000,
            maxAttempts: 1,
          });
          assert.strictEqual(outcomes1.length, 1);
          assert.strictEqual(outcomes1[0]!.status, "completed");
          assert.strictEqual(outcomes1[0]!.interpretedStatus, runStatus);
          assert.isTrue(outcomes1[0]!.outerRunUpdated);
          assert.deepStrictEqual(resumeCalls, ["interp-run-1", "interp-run-1"]);
          const outer = runStatus === "budget_exceeded" ? "failed" : runStatus;
          assert.strictEqual((yield* outerStatus)[0]?.status, outer);
          assert.strictEqual(syncedOuterRuns.length, 1);
          assert.strictEqual(syncedOuterRuns[0]!.outerRunId, "c2-outer-1");
          assert.strictEqual(syncedOuterRuns[0]!.mappedOuterStatus, outer);
          // An open Board learns about the saved receipt without waiting for its fallback read.
          const tick = yield* changes.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.timeoutOption("1 second"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("1 second");
          assert.deepStrictEqual(
            yield* Fiber.join(tick),
            Option.some([{ projectId: ProjectId.make("proj-1") }]),
          );

          // Second processPendingWakeups after restart / duplicate scan does NOTHING
          const outcomes2 = yield* resumer.processPendingWakeups({
            claimerId: "worker-2",
            nowMs: 4_000,
          });
          assert.strictEqual(outcomes2.length, 0);
          assert.strictEqual(resumeCalls.length, 2);

          const corr = yield* store.getCorrelationById("corr-res-1");
          if (Option.isNone(corr)) {
            assert.fail("Expected correlation corr-res-1 to exist");
          }
          assert.strictEqual(corr.value.status, expected);
          assert.strictEqual(corr.value.pendingDelivery, pending);
          if (deliveryStatus !== "waiting_approval")
            assert.strictEqual(corr.value.prNumber, pending === "create" ? null : 42);
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.mergeAll(sqlite, ledger, interpreter, coordinator, resumerLayer)),
        );
      }),
  );

  it.effect("refuses stale revisions and rebound runs before invoking the interpreter", () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
      Layer.provide(sqlite),
    );
    let calls = 0;
    const interpreter = Layer.succeed(
      WorkflowInterpreterPort,
      WorkflowInterpreterPort.of({
        startInterpretedRun: () => Effect.die("unused"),
        getRunNodePin: (runId) =>
          Effect.succeedSome({
            runId,
            projectId: ProjectId.make(runId === "superseded" ? "p" : "other-project"),
            workflowId: WorkflowDefId.make("wf"),
            version: 1,
            canonicalSha256: Sha256Hex.make("a".repeat(64)),
            pinnedTemplates: {},
            nodeIds: [],
            pinnedAtMs: 1000,
          }),
        resumeRun: () => {
          calls++;
          return Effect.die("unexpected resume");
        },
      }),
    );
    const layer = DurableApprovalResumeService.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(sqlite, ledger, interpreter)),
    );
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const service = yield* DurableApprovalResumeService.DurableApprovalResumeService;
      yield* store.createCorrelation({
        correlationId: "c",
        projectId: "p",
        requestId: "r",
        interpretedRunId: "current",
        intentRevision: 2,
      });
      for (const [decisionId, interpretedRunId, intentRevision] of [
        ["stale", "current", 1],
        ["bound", "old", 2],
        ["wrong-project", "current", 2],
      ] as const) {
        yield* service.notifyDecisionApproved({
          decisionId,
          interpretedRunId,
          intentRevision,
          correlationId: "c",
          gateId: "gate",
        });
      }
      const blank = yield* Effect.flip(service.processPendingWakeups({ projectId: " " }));
      assert.strictEqual(blank.reason, "invalid_input");
      yield* store.createCorrelation({
        correlationId: "old-correlation",
        projectId: "p",
        requestId: "older",
        interpretedRunId: "superseded",
        status: "superseded",
      });
      yield* service.notifyDecisionApproved({
        decisionId: "old-approval",
        interpretedRunId: "superseded",
        intentRevision: 0,
        correlationId: "old-correlation",
        gateId: "gate",
      });
      const outcomes = yield* service.processPendingWakeups({ projectId: "p" });
      assert.strictEqual(calls, 0);
      assert.strictEqual(outcomes.length, 4);
      for (const outcome of outcomes) {
        assert.strictEqual(outcome.status, "failed");
        assert.include(outcome.errorMessage ?? "", "current request");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("marks wakeup failed when interpreter resume fails", () =>
    Effect.gen(function* () {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
        Layer.provide(sqlite),
      );
      const interpreter = Layer.succeed(
        WorkflowInterpreterPort,
        WorkflowInterpreterPort.of({
          startInterpretedRun: () => Effect.die("unused"),
          resumeRun: () =>
            Effect.fail(
              new FactoryAuthoringError({
                reason: "not_found",
                message: "Pinned run missing",
              }),
            ),
          getRunNodePin: () => Effect.succeedNone,
        }),
      );
      const resumerLayer = DurableApprovalResumeService.layer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, ledger, interpreter)),
      );

      yield* Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const resumer = yield* DurableApprovalResumeService.DurableApprovalResumeService;

        yield* store.createCorrelation({
          correlationId: "corr-missing",
          projectId: "proj-1",
          requestId: "req-missing",
          interpretedRunId: "interp-missing",
          intentRevision: 1,
        });
        yield* resumer.notifyDecisionApproved({
          decisionId: "dec-fail-1",
          correlationId: "corr-missing",
          interpretedRunId: "interp-missing",
          gateId: "gate-1",
          intentRevision: 1,
        });

        const outcomes = yield* resumer.processPendingWakeups({ claimerId: "worker-1" });
        assert.strictEqual(outcomes.length, 1);
        assert.strictEqual(outcomes[0]!.status, "failed");

        const wk = yield* store.getWakeupByDecisionId("dec-fail-1");
        if (Option.isNone(wk)) {
          assert.fail("Expected wakeup for dec-fail-1 to exist");
        }
        assert.strictEqual(wk.value.status, "failed");
        assert.strictEqual(wk.value.attemptCount, 1);
      }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, interpreter, resumerLayer)));
    }),
  );

  it.effect(
    "scopes wakeups by projectId, recovers stale claimed rows after TTL, and bounds retries to maxAttempts (H-9)",
    () =>
      Effect.gen(function* () {
        let attemptsForA = 0;
        let disabled = false;
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
          Layer.provide(sqlite),
        );
        const interpreter = Layer.succeed(
          WorkflowInterpreterPort,
          WorkflowInterpreterPort.of({
            startInterpretedRun: () => Effect.die("unused"),
            resumeRun: (runId) => {
              if (runId === "interp-a") {
                if (disabled)
                  return Effect.fail(
                    VerifierSetupHold.fromRefusal(
                      new FactoryIntakeError({
                        reason: "invalid_input",
                        mobileVerifierHold: "disabled",
                        mobileVerifierPlatform: "ios",
                        message: mobileRefusal("ios", "disabled"),
                      }),
                    ),
                  );
                attemptsForA += 1;
                if (attemptsForA < 2) {
                  return Effect.fail(
                    new FactoryAuthoringError({
                      reason: "store",
                      message: "Transient DB lock",
                    }),
                  );
                }
              }
              return Effect.succeed({
                runId,
                pin: {
                  runId,
                  projectId: ProjectId.make(runId === "interp-a" ? "proj-a" : "proj-b"),
                  workflowId: WorkflowDefId.make("wf-a"),
                  version: 1,
                  canonicalSha256: "b".repeat(64) as never,
                  pinnedTemplates: {},
                  nodeIds: [WorkflowNodeId.make("gate-1")],
                  pinnedAtMs: 1_000,
                },
                status: "completed",
                currentNodeId: null,
                completedNodeIds: [WorkflowNodeId.make("gate-1")],
                idempotencyKey: "idem-a",
                startedAtMs: 1_000,
                updatedAtMs: 5_000,
                failureReason: null,
              } satisfies InterpretedRunRecord);
            },
            getRunNodePin: () => Effect.succeedNone,
          }),
        );
        const resumerLayer = DurableApprovalResumeService.layer.pipe(
          Layer.provide(Layer.mergeAll(sqlite, ledger, interpreter)),
        );

        yield* Effect.gen(function* () {
          yield* runFactoryExecutionMigrations();
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const resumer = yield* DurableApprovalResumeService.DurableApprovalResumeService;

          yield* store.createCorrelation({
            correlationId: "corr-a",
            projectId: "proj-a",
            requestId: "req-a",
            interpretedRunId: "interp-a",
            status: "waiting_approval",
            intentRevision: 1,
          });
          yield* store.createCorrelation({
            correlationId: "corr-b",
            projectId: "proj-b",
            requestId: "req-b",
            interpretedRunId: "interp-b",
            status: "waiting_approval",
            intentRevision: 1,
          });

          yield* resumer.notifyDecisionApproved({
            decisionId: "dec-a",
            correlationId: "corr-a",
            interpretedRunId: "interp-a",
            gateId: "gate-a",
            intentRevision: 1,
            nowMs: 1_000,
          });
          yield* resumer.notifyDecisionApproved({
            decisionId: "dec-b",
            correlationId: "corr-b",
            interpretedRunId: "interp-b",
            gateId: "gate-b",
            intentRevision: 1,
            nowMs: 1_000,
          });

          // Scoped drain for proj-a MUST NOT touch proj-b! First attempt fails transiently.
          const pass1 = yield* resumer.processPendingWakeups({
            projectId: "proj-a",
            claimerId: "worker-a-1",
            nowMs: 2_000,
          });
          assert.strictEqual(pass1.length, 1);
          assert.strictEqual(pass1[0]!.decisionId, "dec-a");
          assert.strictEqual(pass1[0]!.status, "failed");
          assert.notInclude(pass1[0]!.errorMessage ?? "", "Transient DB lock");

          // Project B wakeup is STILL pending!
          const wkB = yield* store.getWakeupByDecisionId("dec-b");
          assert.isTrue(Option.isSome(wkB) && wkB.value.status === "pending");

          disabled = true;
          for (let i = 0; i < 4; i++) {
            const [blocked] = yield* resumer.processPendingWakeups({
              projectId: "proj-a",
              nowMs: 2_100 + i,
            });
            assert.strictEqual(blocked?.errorMessage, mobileRefusal("ios", "disabled"));
            const held = Option.getOrThrow(yield* store.getWakeupByDecisionId("dec-a"));
            assert.strictEqual(held.attemptCount, 1);
            assert.strictEqual(held.status, "pending");
          }
          disabled = false;
          const pass2 = yield* resumer.processPendingWakeups({
            projectId: "proj-a",
            claimerId: "worker-a-2",
            nowMs: 3_000,
          });
          assert.strictEqual(pass2.length, 1);
          assert.strictEqual(pass2[0]!.status, "completed");

          // Simulate crashed claimer holding proj-b wakeup, then recover after staleClaimTtlMs!
          const claimedB = yield* store.claimPendingWakeups({
            claimerId: "crashed-worker",
            projectId: "proj-b",
            nowMs: 10_000,
          });
          assert.strictEqual(claimedB.length, 1);
          // The last allowed claim persisted the terminal run but died before acknowledgement.
          yield* runInterpreterMigrations();
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO factory_interpreter_runs
            (run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,
             definition_snapshot_json,input_json,idempotency_key,status,completed_node_ids_json,
             execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
            VALUES ('interp-b','proj-b','wf-a',1,${"b".repeat(64)},'{}','["gate-1"]','{}','{}',
              'idem-b','completed','["gate-1"]','{}',1000,1000,11000)`;
          // Before TTL expires -> not reclaimed
          const beforeTtl = yield* resumer.processPendingWakeups({
            projectId: "proj-b",
            claimerId: "recovery-worker",
            maxAttempts: 1,
            nowMs: 20_000,
            staleClaimTtlMs: 60_000,
          });
          assert.strictEqual(beforeTtl.length, 0);
          // After TTL expires -> reclaimed and completed!
          const afterTtl = yield* resumer.processPendingWakeups({
            projectId: "proj-b",
            claimerId: "recovery-worker",
            maxAttempts: 1,
            nowMs: 80_000,
            staleClaimTtlMs: 60_000,
          });
          assert.strictEqual(afterTtl.length, 1);
          assert.strictEqual(afterTtl[0]!.status, "completed");
          const acknowledged = Option.getOrThrow(yield* store.getWakeupByDecisionId("dec-b"));
          assert.strictEqual(acknowledged.attemptCount, 1);
          assert.strictEqual(acknowledged.status, "completed");
          assert.strictEqual(
            Option.getOrThrow(yield* store.getCorrelationById("corr-b")).status,
            "completed",
          );
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, interpreter, resumerLayer)));
      }),
  );

  it.effect.each(["held", "reclaimed"] as const)(
    "refreshes claimed_at_ms heartbeat during long resumeRun and stops on claim loss (%s)",
    (claim) =>
      Effect.gen(function* () {
        let nowMs = 1_000;
        let continued = false;
        let activeResumes = 0;
        let maxConcurrentResumes = 0;
        let totalResumeCalls = 0;
        const enteredResume = yield* Deferred.make<void>();
        const releaseResume = yield* Deferred.make<void>();

        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({
          checkBuilds: false,
          now: () => nowMs,
        }).pipe(Layer.provide(sqlite));
        const interpreter = Layer.succeed(
          WorkflowInterpreterPort,
          WorkflowInterpreterPort.of({
            startInterpretedRun: () => Effect.die("unused"),
            resumeRun: (runId) =>
              Effect.gen(function* () {
                totalResumeCalls += 1;
                activeResumes += 1;
                maxConcurrentResumes = Math.max(maxConcurrentResumes, activeResumes);
                if (runId === "interp-long-1") {
                  yield* Deferred.succeed(enteredResume, undefined).pipe(Effect.ignore);
                  yield* Deferred.await(releaseResume);
                  continued = true;
                }
                activeResumes -= 1;
                return {
                  runId,
                  pin: {
                    runId,
                    projectId: ProjectId.make("proj-1"),
                    workflowId: WorkflowDefId.make("wf-long"),
                    version: 1,
                    canonicalSha256: "d".repeat(64) as never,
                    pinnedTemplates: {},
                    nodeIds: [WorkflowNodeId.make("step-long")],
                    pinnedAtMs: 1_000,
                  },
                  status: "completed",
                  currentNodeId: null,
                  completedNodeIds: [WorkflowNodeId.make("step-long")],
                  idempotencyKey: "idem-long",
                  startedAtMs: 1_000,
                  updatedAtMs: nowMs,
                  failureReason: null,
                } satisfies InterpretedRunRecord;
              }),
            getRunNodePin: () => Effect.succeedNone,
          }),
        );
        const resumerLayer = DurableApprovalResumeService.layerWith({
          now: () => nowMs,
          claimHeartbeatIntervalMs: 50,
        }).pipe(Layer.provide(Layer.mergeAll(sqlite, ledger, interpreter)));

        yield* Effect.gen(function* () {
          yield* runFactoryExecutionMigrations();
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const resumer = yield* DurableApprovalResumeService.DurableApprovalResumeService;

          yield* store.createCorrelation({
            correlationId: "corr-long-1",
            projectId: "proj-1",
            requestId: "req-long-1",
            interpretedRunId: "interp-long-1",
            status: "waiting_approval",
            intentRevision: 1,
          });
          yield* resumer.notifyDecisionApproved({
            decisionId: "dec-long-1",
            correlationId: "corr-long-1",
            interpretedRunId: "interp-long-1",
            gateId: "gate-long",
            intentRevision: 1,
            nowMs: 1_000,
          });

          yield* store.createCorrelation({
            correlationId: "corr-next",
            projectId: "proj-1",
            requestId: "req-next",
            interpretedRunId: "interp-next",
            status: "waiting_approval",
            intentRevision: 1,
          });
          yield* resumer.notifyDecisionApproved({
            decisionId: "dec-next",
            correlationId: "corr-next",
            interpretedRunId: "interp-next",
            gateId: "gate-next",
            intentRevision: 1,
            nowMs: 1_001,
          });

          // Start first drain fiber (blocks inside interpreter.resumeRun)
          const drain1 = yield* Effect.forkChild(
            resumer.processPendingWakeups({
              claimerId: "drainer-1",
              staleClaimTtlMs: 60_000,
              maxAttempts: 1,
            }),
          );
          yield* Deferred.await(enteredResume);

          // Advance synthetic clock by 80s (> 60s stale TTL) and advance TestClock so heartbeat fires!
          nowMs = 81_000;
          yield* TestClock.adjust(Duration.millis(120));

          // Verify heartbeat refreshed `claimed_at_ms` past initial 1_000!
          const wkMid = yield* store.getWakeupByDecisionId("dec-long-1");
          assert.isTrue(Option.isSome(wkMid));
          if (Option.isSome(wkMid)) {
            assert.strictEqual(wkMid.value.claimedAtMs, 81_000);
          }

          // Overlapping drain (even with tiny staleClaimTtlMs) MUST NOT concurrently resume the same run!
          const overlapping = yield* resumer.processPendingWakeups({
            claimerId: "drainer-2",
            nowMs: 200_000,
            staleClaimTtlMs: 1_000,
            maxAttempts: 1,
          });
          // The next request must not exhaust an attempt waiting for the first one.
          assert.deepStrictEqual(
            overlapping.map((item) => [item.decisionId, item.status]),
            [["dec-next", "completed"]],
          );
          assert.strictEqual(maxConcurrentResumes, 2);

          if (claim === "reclaimed") {
            nowMs = 200_000;
            const [replacement] = yield* store.claimPendingWakeups({
              claimerId: "replacement",
              nowMs,
              staleClaimTtlMs: 60_000,
            });
            assert.strictEqual(replacement?.decisionId, "dec-long-1");
            yield* TestClock.adjust(Duration.millis(120));
          } else {
            yield* resumer.notifyDecisionApproved({
              decisionId: "dec-during-resume",
              correlationId: "corr-long-1",
              interpretedRunId: "interp-long-1",
              gateId: "gate-after-restart",
              intentRevision: 1,
            });
          }
          yield* Deferred.succeed(releaseResume, undefined);
          const outcomes1 = yield* Fiber.join(drain1);
          assert.strictEqual(outcomes1.length, 1);
          assert.strictEqual(outcomes1[0]!.decisionId, "dec-long-1");
          assert.strictEqual(continued, claim === "held");
          assert.strictEqual(outcomes1[0]!.status, claim === "held" ? "completed" : "failed");
          if (claim === "reclaimed") {
            const saved = Option.getOrThrow(yield* store.getWakeupByDecisionId("dec-long-1"));
            assert.strictEqual(saved.claimedBy, "replacement");
            assert.strictEqual(saved.status, "claimed");
          }
          assert.strictEqual(totalResumeCalls, 2);
          if (claim === "held") {
            const next = Option.getOrThrow(yield* store.getWakeupByDecisionId("dec-during-resume"));
            assert.strictEqual(next.attemptCount, 0);
            const retry = yield* resumer.processPendingWakeups({ claimerId: "next-drain" });
            assert.deepStrictEqual(
              retry.map((item) => item.decisionId),
              ["dec-during-resume"],
            );
          }
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, interpreter, resumerLayer)));
      }),
  );
});
