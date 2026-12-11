import { assert, describe, it } from "@effect/vitest";
import {
  FactoryAuthoringError,
  ProjectId,
  WorkflowDefId,
  WorkflowNodeId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  WorkflowInterpreterPort,
  type InterpretedRunRecord,
} from "../d/ports/WorkflowInterpreterPort.ts";
import * as DurableApprovalResumeService from "./DurableApprovalResumeService.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";

describe("DurableApprovalResumeService", () => {
  it.effect(
    "enqueues idempotently, claims atomically, resumes interpreter exactly once, and updates outer run status (T4)",
    () =>
      Effect.gen(function* () {
        const resumeCalls: Array<string> = [];
        const syncedOuterRuns: Array<DurableApprovalResumeService.OuterRunSyncPayload> = [];

        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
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
                  status: "completed",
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
        const resumerLayer = DurableApprovalResumeService.layerWith({
          onOuterRunSynced: (payload) =>
            Effect.sync(() => {
              syncedOuterRuns.push(payload);
            }),
        }).pipe(Layer.provide(Layer.mergeAll(sqlite, ledger, interpreter)));

        yield* Effect.gen(function* () {
          yield* runFactoryExecutionMigrations();
          const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const resumer = yield* DurableApprovalResumeService.DurableApprovalResumeService;

          yield* store.createCorrelation({
            correlationId: "corr-res-1",
            projectId: "proj-1",
            requestId: "req-res-1",
            outerRunId: "c2-outer-1",
            interpretedRunId: "interp-run-1",
            status: "waiting_approval",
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

          // First processPendingWakeups resumes interpreter exactly once
          const outcomes1 = yield* resumer.processPendingWakeups({
            claimerId: "worker-1",
            nowMs: 3_000,
          });
          assert.strictEqual(outcomes1.length, 1);
          assert.strictEqual(outcomes1[0]!.status, "completed");
          assert.strictEqual(outcomes1[0]!.interpretedStatus, "completed");
          assert.isTrue(outcomes1[0]!.outerRunUpdated);
          assert.deepStrictEqual(resumeCalls, ["interp-run-1"]);
          assert.strictEqual(syncedOuterRuns.length, 1);
          assert.strictEqual(syncedOuterRuns[0]!.outerRunId, "c2-outer-1");
          assert.strictEqual(syncedOuterRuns[0]!.mappedOuterStatus, "completed");

          // Second processPendingWakeups after restart / duplicate scan does NOTHING
          const outcomes2 = yield* resumer.processPendingWakeups({
            claimerId: "worker-2",
            nowMs: 4_000,
          });
          assert.strictEqual(outcomes2.length, 0);
          assert.strictEqual(resumeCalls.length, 1);

          const corr = yield* store.getCorrelationById("corr-res-1");
          if (Option.isNone(corr)) {
            assert.fail("Expected correlation corr-res-1 to exist");
          }
          assert.strictEqual(corr.value.status, "completed");
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, interpreter, resumerLayer)));
      }),
  );

  it.effect("marks wakeup failed when interpreter resume fails", () =>
    Effect.gen(function* () {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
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
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
        const interpreter = Layer.succeed(
          WorkflowInterpreterPort,
          WorkflowInterpreterPort.of({
            startInterpretedRun: () => Effect.die("unused"),
            resumeRun: (runId) => {
              if (runId === "interp-a") {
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
                  projectId: ProjectId.make("proj-a"),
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
          });
          yield* store.createCorrelation({
            correlationId: "corr-b",
            projectId: "proj-b",
            requestId: "req-b",
            interpretedRunId: "interp-b",
            status: "waiting_approval",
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

          // Project B wakeup is STILL pending!
          const wkB = yield* store.getWakeupByDecisionId("dec-b");
          assert.isTrue(Option.isSome(wkB) && wkB.value.status === "pending");

          // Second attempt for proj-a retries transient failure and succeeds!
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
          // Before TTL expires -> not reclaimed
          const beforeTtl = yield* resumer.processPendingWakeups({
            projectId: "proj-b",
            claimerId: "recovery-worker",
            nowMs: 20_000,
            staleClaimTtlMs: 60_000,
          });
          assert.strictEqual(beforeTtl.length, 0);
          // After TTL expires -> reclaimed and completed!
          const afterTtl = yield* resumer.processPendingWakeups({
            projectId: "proj-b",
            claimerId: "recovery-worker",
            nowMs: 80_000,
            staleClaimTtlMs: 60_000,
          });
          assert.strictEqual(afterTtl.length, 1);
          assert.strictEqual(afterTtl[0]!.status, "completed");
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, interpreter, resumerLayer)));
      }),
  );

  it.effect(
    "refreshes claimed_at_ms heartbeat during long resumeRun and prevents concurrent double-resume (N-1)",
    () =>
      Effect.gen(function* () {
        let nowMs = 1_000;
        let activeResumes = 0;
        let maxConcurrentResumes = 0;
        let totalResumeCalls = 0;
        const enteredResume = yield* Deferred.make<void>();
        const releaseResume = yield* Deferred.make<void>();

        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const ledger = ExecutionLedgerStore.layerWith({ now: () => nowMs }).pipe(
          Layer.provide(sqlite),
        );
        const interpreter = Layer.succeed(
          WorkflowInterpreterPort,
          WorkflowInterpreterPort.of({
            startInterpretedRun: () => Effect.die("unused"),
            resumeRun: (runId) =>
              Effect.gen(function* () {
                totalResumeCalls += 1;
                activeResumes += 1;
                maxConcurrentResumes = Math.max(maxConcurrentResumes, activeResumes);
                yield* Deferred.succeed(enteredResume, undefined).pipe(Effect.ignore);
                yield* Deferred.await(releaseResume);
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
          });
          yield* resumer.notifyDecisionApproved({
            decisionId: "dec-long-1",
            correlationId: "corr-long-1",
            interpretedRunId: "interp-long-1",
            gateId: "gate-long",
            intentRevision: 1,
            nowMs: 1_000,
          });

          // Start first drain fiber (blocks inside interpreter.resumeRun)
          const drain1 = yield* Effect.forkChild(
            resumer.processPendingWakeups({
              claimerId: "drainer-1",
              staleClaimTtlMs: 60_000,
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
          });
          assert.strictEqual(overlapping.length, 0);
          assert.strictEqual(maxConcurrentResumes, 1);

          // Unblock drain1 and verify clean single completion
          yield* Deferred.succeed(releaseResume, undefined);
          const outcomes1 = yield* Fiber.join(drain1);
          assert.strictEqual(outcomes1.length, 1);
          assert.strictEqual(outcomes1[0]!.status, "completed");
          assert.strictEqual(totalResumeCalls, 1);
        }).pipe(Effect.provide(Layer.mergeAll(sqlite, ledger, interpreter, resumerLayer)));
      }),
  );
});
