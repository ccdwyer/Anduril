import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";

const makeTestLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const store = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));
  return Layer.mergeAll(sqlite, store);
};

describe("ExecutionLedgerStore", () => {
  it.effect("manages correlations and keeps yoloBuilt/yeetBuilt sticky when modes turn off", () =>
    Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;

      const created = yield* store.createCorrelation({
        correlationId: "corr-1",
        projectId: "proj-1",
        requestId: "req-1",
        pmThreadId: "thread-pm-1",
        pmActorId: "pm-alice",
        outerRunId: "outer-1",
        interpretedRunId: "interp-1",
        workflowId: "wf-web",
        workflowVersion: 2,
        workflowDigest: "a".repeat(64),
        intentRevision: 1,
        yoloEnabled: true,
        yeetEnabled: false,
        nowMs: 1_000,
      });
      assert.strictEqual(created.correlationId, "corr-1");
      assert.isTrue(created.yoloEnabled);
      assert.isFalse(created.yoloBuilt);

      const byReq = yield* store.getCorrelationByRequest("req-1");
      if (Option.isNone(byReq)) assert.fail("Expected correlation by request");
      assert.strictEqual(byReq.value.correlationId, "corr-1");

      const byInterp = yield* store.getCorrelationByInterpretedRun("interp-1");
      if (Option.isNone(byInterp)) assert.fail("Expected correlation by interpreted run");
      assert.strictEqual(byInterp.value.requestId, "req-1");

      // Mark yoloBuilt & yeetBuilt, then turn both modes OFF — built flags must remain TRUE!
      const marked = yield* store.markBuiltModes({
        correlationId: "corr-1",
        yoloBuilt: true,
        yeetBuilt: true,
        yoloEnabled: true,
        yeetEnabled: true,
        nowMs: 2_000,
      });
      assert.isTrue(marked.yoloBuilt);
      assert.isTrue(marked.yeetBuilt);

      const turnedOff = yield* store.markBuiltModes({
        correlationId: "corr-1",
        yoloBuilt: false,
        yeetBuilt: false,
        yoloEnabled: false,
        yeetEnabled: false,
        nowMs: 3_000,
      });
      assert.isFalse(turnedOff.yoloEnabled);
      assert.isFalse(turnedOff.yeetEnabled);
      assert.isTrue(turnedOff.yoloBuilt);
      assert.isTrue(turnedOff.yeetBuilt);

      // Ordinary updateCorrelation must also preserve sticky built flags
      const updated = yield* store.updateCorrelation("corr-1", {
        prNumber: 42,
        prUrl: "https://github.com/org/repo/pull/42",
        mergeCommitSha: "deadbeef",
        mergeMethod: "squash",
        status: "merged",
        nowMs: 4_000,
      });
      assert.strictEqual(updated.prNumber, 42);
      assert.strictEqual(updated.mergeMethod, "squash");
      assert.isTrue(updated.yoloBuilt);
      assert.isTrue(updated.yeetBuilt);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("records immutable candidate manifests and returns latest by correlation", () =>
    Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;

      const m1 = yield* store.recordCandidateManifest({
        candidateId: "cand-1",
        correlationId: "corr-1",
        projectId: "proj-1",
        requestId: "req-1",
        runId: "run-1",
        stepId: "step-build",
        attemptId: "att-1",
        workerId: "worker-1",
        leaseId: "lease-1",
        leaseFence: 1,
        baseSha: "base0001",
        headSha: "head0001",
        branchName: "factory/req-1",
        workspacePath: "/tmp/wt-1",
        buildId: "build-1",
        buildDigest: "digest-1",
        changedPaths: ["src/a.ts"],
        sensitiveClearedBy: "yolo",
        sensitivePaths: ["src/auth.ts"],
        nowMs: 1_000,
      });

      const m2 = yield* store.recordCandidateManifest({
        candidateId: "cand-2",
        correlationId: "corr-1",
        projectId: "proj-1",
        requestId: "req-1",
        runId: "run-1",
        stepId: "step-build",
        attemptId: "att-2",
        workerId: "worker-1",
        leaseId: "lease-1",
        leaseFence: 2,
        baseSha: "base0001",
        headSha: "head0002",
        branchName: "factory/req-1",
        workspacePath: "/tmp/wt-1",
        buildId: "build-2",
        buildDigest: "digest-2",
        changedPaths: ["src/a.ts", "src/b.ts"],
        testReport: { passed: 10, failed: 0 },
        nowMs: 2_000,
      });

      assert.deepStrictEqual(m1.sensitivePaths, ["src/auth.ts"]);
      assert.strictEqual(m1.sensitiveClearedBy, "yolo");
      assert.deepStrictEqual(m2.testReport, { passed: 10, failed: 0 });

      const latest = yield* store.getLatestCandidateManifest("corr-1");
      if (Option.isNone(latest)) assert.fail("Expected latest candidate manifest");
      assert.strictEqual(latest.value.candidateId, "cand-2");

      const byId = yield* store.getCandidateManifestById("cand-1");
      if (Option.isNone(byId)) assert.fail("Expected candidate manifest by id");
      assert.strictEqual(byId.value.headSha, "head0001");
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("enforces atomic CAS dispatch transitions and exact-once settlement", () =>
    Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;

      const reserved = yield* store.reserveDispatch({
        dispatchId: "disp-1",
        correlationId: "corr-1",
        nodeId: "node-build",
        stepId: "step-build",
        attemptId: "att-1",
        providerFamily: "codex",
        model: "gpt-5-codex",
        pricingSource: "tariff_estimate",
        nowMs: 1_000,
      });
      assert.strictEqual(reserved.status, "reserved");

      const dispatched = yield* store.markDispatched({
        dispatchId: "disp-1",
        threadId: "thr-1",
        turnId: "turn-1",
        nowMs: 1_500,
      });
      assert.strictEqual(dispatched.status, "dispatched");
      assert.strictEqual(dispatched.threadId, "thr-1");

      // First settlement succeeds
      const firstSettle = yield* store.settleDispatchOnce({
        dispatchId: "disp-1",
        status: "completed",
        structuredOutput: { summary: "done" },
        usage: { inputTokens: 100, outputTokens: 50 },
        costUsd: 0.0125,
        durationMs: 2_500,
        pricingSource: "provider_reported",
        nowMs: 4_000,
      });
      assert.isTrue(firstSettle.settled);
      assert.strictEqual(firstSettle.record.costUsd, 0.0125);
      assert.strictEqual(firstSettle.record.settledAtMs, 4_000);

      // Duplicate settlement is an idempotent no-op preserving the original record
      const secondSettle = yield* store.settleDispatchOnce({
        dispatchId: "disp-1",
        status: "failed",
        costUsd: 9.99,
        durationMs: 99_999,
        errorMessage: "duplicate",
        nowMs: 5_000,
      });
      assert.isFalse(secondSettle.settled);
      assert.strictEqual(secondSettle.record.status, "completed");
      assert.strictEqual(secondSettle.record.costUsd, 0.0125);

      // Cannot re-dispatch a settled dispatch
      const redispatch = yield* Effect.exit(
        store.markDispatched({
          dispatchId: "disp-1",
          threadId: "thr-2",
          turnId: "turn-2",
        }),
      );
      assert.isTrue(Exit.isFailure(redispatch));
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("enforces idempotent approval wakeup enqueue and single-claim CAS", () =>
    Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;

      const first = yield* store.enqueueApprovalWakeup({
        decisionId: "dec-1",
        correlationId: "corr-1",
        interpretedRunId: "irun-1",
        gateId: "gate-pr",
        intentRevision: 2,
        nowMs: 1_000,
      });
      assert.isTrue(first.created);

      const dup = yield* store.enqueueApprovalWakeup({
        decisionId: "dec-1",
        correlationId: "corr-1",
        interpretedRunId: "irun-1",
        gateId: "gate-pr",
        intentRevision: 2,
        nowMs: 1_100,
      });
      assert.isFalse(dup.created);
      assert.strictEqual(dup.wakeup.wakeupId, first.wakeup.wakeupId);

      const claimed1 = yield* store.claimPendingWakeups({ claimerId: "worker-A", nowMs: 2_000 });
      assert.strictEqual(claimed1.length, 1);
      assert.strictEqual(claimed1[0]!.claimedBy, "worker-A");

      // Second claimer gets nothing
      const claimed2 = yield* store.claimPendingWakeups({ claimerId: "worker-B", nowMs: 2_100 });
      assert.strictEqual(claimed2.length, 0);

      // Wrong claimer cannot complete
      const wrongComplete = yield* Effect.exit(
        store.completeWakeup({
          wakeupId: first.wakeup.wakeupId,
          claimerId: "worker-B",
          nowMs: 2_200,
        }),
      );
      assert.isTrue(Exit.isFailure(wrongComplete));

      const completed = yield* store.completeWakeup({
        wakeupId: first.wakeup.wakeupId,
        claimerId: "worker-A",
        nowMs: 2_300,
      });
      assert.strictEqual(completed.status, "completed");
      assert.strictEqual(completed.completedAtMs, 2_300);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("records, updates, and finds revert operations by source correlation", () =>
    Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;

      const rev = yield* store.recordRevertOperation({
        revertId: "rev-1",
        sourceCorrelationId: "corr-1",
        sourcePrNumber: 42,
        sourceMergeSha: "merge123",
        sourceMergeMethod: "squash",
        preRunTreeSha: "tree000",
        revertBranch: "factory/revert-rev-1",
        actorId: "op-chris",
        reason: "Regression in production",
        nowMs: 1_000,
      });
      assert.strictEqual(rev.status, "planned");

      const updated = yield* store.updateRevertOperation("rev-1", {
        revertCommitSha: "revsha999",
        revertPrNumber: 43,
        revertPrUrl: "https://github.com/org/repo/pull/43",
        postRevertTreeSha: "tree000",
        exactTreeMatch: true,
        status: "verified_restored",
        completedAtMs: 5_000,
      });
      assert.strictEqual(updated.status, "verified_restored");
      assert.isTrue(updated.exactTreeMatch);

      const found = yield* store.findRevertBySourceCorrelation("corr-1");
      if (Option.isNone(found)) assert.fail("Expected revert operation");
      assert.strictEqual(found.value.revertId, "rev-1");
      assert.strictEqual(found.value.revertPrNumber, 43);
    }).pipe(Effect.provide(makeTestLayer())),
  );
});
