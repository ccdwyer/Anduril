import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../../persistence/Migrations.ts";
import * as FactoryAdmission from "../FactoryAdmission.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { ingestStoredEvent } from "../FactoryIngestor.ts";
import * as FactoryTurnHooks from "../FactoryTurnHooks.ts";
import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { recordCreatedThread } from "../builder/ThreadRoles.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { readChecks, retryCheck } from "../verification/ProjectChecks.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";

const makeTestLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const store = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));
  return Layer.mergeAll(sqlite, store);
};

describe("ExecutionLedgerStore", () => {
  it.effect.each(["reserved", "accepted", "debited"] as const)(
    "charges one dispatch when the ingestor sees its turn while %s",
    (phase) =>
      Effect.gen(function* () {
        const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          directory: "/tmp",
          prefix: "m2-spend-",
        });
        const projectId = ProjectId.make("project");
        const requestId = FactoryRequestId.make("chat");
        const dispatchId = "dispatch";
        const threadId = "factory:" + sha256Hex("factory-exec:dispatch:corr:refine");
        const reservation = (budget: BudgetEnforcementPort["Service"]) => ({
          dispatchId,
          correlationId: "corr",
          nodeId: "refine",
          stepId: "refine",
          attemptId: "attempt",
          providerFamily: "codex" as const,
          model: "gpt-5-codex",
          metering: {
            projectId,
            requestId,
            budget,
            inputDigest: "a".repeat(64),
            continuationThreadId: null,
          },
        });
        const event = (sequence: number, type: string, payload: unknown) =>
          ingestStoredEvent(
            {
              sequence,
              commandId: null,
              event: { type, threadId, occurredAt: DateTime.makeUnsafe(100), payload },
            } as unknown as OrchestrationV2StoredEvent,
            { replayed: true },
          );
        const turn = { id: "native", runAttemptId: "attempt", startedAt: null, completedAt: null };
        const end = event(4, "provider-turn.updated", { ...turn, status: "completed" });
        const layer = () =>
          Layer.mergeAll(
            FactoryCoordinator.layer,
            Layer.succeed(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({ T3CODE_FACTORY: true }),
            ),
            FactoryTurnHooks.layerNoop,
            FactoryAdmission.layerAdmitAll,
            Layer.mock(ProjectRolePort, {
              getProjectForRequest: () => Effect.succeedSome(projectId),
            }),
            ExecutionLedgerStore.layerWith({ checkBuilds: false }),
            BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer)),
          ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: dir + "/test.db" })));
        yield* Effect.gen(function* () {
          yield* runMigrations();
          yield* runFactoryExecutionMigrations();
          yield* runOrgPolicyMigrations();
          const sql = yield* SqlClient.SqlClient;
          const budget = yield* BudgetEnforcementPort;
          const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          yield* budget.setBudgetCap({
            projectId,
            scopeKind: "project",
            scopeId: projectId,
            cap: { maxTurns: 1, maxCostUsd: 1 },
          });
          yield* ledger.reserveDispatch(reservation(budget));
          yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
          VALUES ('run',${threadId},0,'codex','completed','now',json_object('userMessageId',${threadId}))`;
          const asRoot = (id: string) => ({
            id: ThreadId.make(id),
            projectId,
            lineage: {
              rootThreadId: ThreadId.make(id),
              parentThreadId: null,
              relationshipToParent: null,
            },
          });
          const builder = {
            ...asRoot(threadId),
            createdBy: "system",
            creationSource: "server",
          } as const;
          yield* recordCreatedThread({
            ...asRoot(requestId),
            createdBy: "user",
            creationSource: "web",
          });
          yield* recordCreatedThread(builder);
          yield* event(1, "thread.created", builder);
          const [step] = yield* sql<{ request_id: string; parent_step_id: string | null }>`
            SELECT request_id,parent_step_id FROM factory_threads WHERE thread_id=${threadId}
          `;
          assert.deepStrictEqual(
            [step?.request_id, step?.parent_step_id],
            [requestId, "step:chat"],
          );
          yield* event(2, "run-attempt.created", {
            id: "attempt",
            runId: "run",
            status: "running",
          });
          yield* event(3, "provider-turn.updated", { ...turn, status: "running" });
          if (phase === "reserved") yield* end;
          yield* ledger.markDispatched({ dispatchId, threadId, turnId: "run" });
          if (phase === "accepted") yield* end;
          yield* ledger.settleDispatchOnce({
            dispatchId,
            status: "completed",
            durationMs: 29,
            costUsd: 0.00015,
          });
          if (phase === "debited") yield* ledger.applyDispatchDebit(dispatchId, budget);
        }).pipe(Effect.provide(layer()), Effect.scoped);
        yield* Effect.gen(function* () {
          const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const budget = yield* BudgetEnforcementPort;
          yield* ledger.applyDispatchDebit(dispatchId, budget);
          yield* end;
          yield* end;
          yield* ledger.applyDispatchDebit(dispatchId, budget);
          const { projectBudget } = yield* budget.getBudgetUsage({ projectId, requestId });
          assert.strictEqual(projectBudget?.spentCostUsd, 0.00015);
          assert.strictEqual(projectBudget?.spentTurns, 1);
          assert.strictEqual(projectBudget?.spentDurationMs, 29);
          assert.strictEqual(projectBudget?.exceededReason, "max_turns");
          const denied = yield* Effect.flip(
            ledger.reserveDispatch({
              ...reservation(budget),
              dispatchId: "build",
              attemptId: "build",
            }),
          );
          assert.strictEqual(denied.reason, "budget_cap_reached");
          if (phase !== "accepted") return;
          yield* budget.setBudgetCap({
            projectId,
            scopeKind: "project",
            scopeId: projectId,
            cap: { maxTurns: 3, maxCostUsd: 1 },
          });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
          VALUES ('restart',${threadId},1,'codex','completed','now',
            json_object('userMessageId','message:restart-continuation:run','restartContinuationOfRunId','run'))`;
          for (const [index, runId] of ["restart", "ordinary"].entries()) {
            const id = "attempt-" + runId;
            const base = 5 + index * 3;
            yield* event(base, "run-attempt.created", { id, runId, status: "running" });
            yield* event(base + 1, "provider-turn.updated", {
              ...turn,
              id: runId,
              runAttemptId: id,
              status: "running",
            });
            yield* event(base + 2, "run-attempt.updated", { id, runId, status: "cancelled" });
            const usage = yield* budget.getBudgetUsage({ projectId, requestId });
            assert.strictEqual(usage.projectBudget?.spentTurns, index + 1);
            assert.strictEqual(usage.projectBudget?.spentCostUsd, 0.00015);
          }
        }).pipe(Effect.provide(layer()), Effect.scoped);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves concurrent patches and rejects stale revisions and duplicate run owners",
    () =>
      Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const binding = {
          projectId: "p",
          requestId: "r",
          interpretedRunId: "run",
          intentRevision: 2,
        };
        const { correlationId } = yield* store.createCorrelation(binding);
        yield* Effect.all(
          [
            store.updateCorrelation(correlationId, { prNumber: 12 }),
            store.updateCorrelation(correlationId, { workspacePath: "/workspace" }),
            store.markBuiltModes({ correlationId, yoloEnabled: true, yoloBuilt: true }),
          ],
          { concurrency: "unbounded" },
        );
        const current = Option.getOrThrow(yield* store.getCorrelationById(correlationId));
        assert.strictEqual(current.prNumber, 12);
        assert.strictEqual(current.workspacePath, "/workspace");
        assert.isTrue(current.yoloEnabled);
        assert.isTrue(current.yoloBuilt);
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              store.updateCorrelation(correlationId, { intentRevision: 1, status: "merged" }),
            ),
          ),
        );
        const collision = yield* Effect.flip(
          store.createCorrelation({ ...binding, requestId: "other" }),
        );
        assert.strictEqual(collision.reason, "conflict");
        const cleared = yield* store.updateCorrelation(correlationId, { workspacePath: null });
        assert.isNull(cleared.workspacePath);
        assert.strictEqual(cleared.status, "admitted");
        assert.strictEqual(cleared.intentRevision, 2);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "rejects changed decision bindings and parks expired final claims without starving eligible work",
    () =>
      Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const input = {
          decisionId: "d",
          correlationId: "c",
          interpretedRunId: "run",
          gateId: "gate",
          intentRevision: 1,
          nowMs: 1,
        };
        yield* store.createCorrelation({
          projectId: "p",
          requestId: "r",
          correlationId: "c",
          interpretedRunId: "run",
        });
        yield* store.enqueueApprovalWakeup(input);
        for (const patch of [
          { correlationId: "other" },
          { interpretedRunId: "other" },
          { gateId: "other" },
          { intentRevision: 2 },
        ]) {
          const error = yield* Effect.flip(store.enqueueApprovalWakeup({ ...input, ...patch }));
          assert.strictEqual(error.reason, "conflict");
        }
        yield* store.enqueueApprovalWakeup({
          ...input,
          decisionId: "d2",
          interpretedRunId: "run2",
          nowMs: 2,
        });
        const claim = {
          claimerId: "worker",
          nowMs: 10,
          limit: 1,
          maxAttempts: 1,
          staleClaimTtlMs: 1000,
        };
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(store.claimPendingWakeups({ ...claim, projectId: " " })),
          ),
        );
        const [eligible] = yield* store.claimPendingWakeups({ ...claim, excludeRunIds: ["run"] });
        assert.strictEqual(eligible?.decisionId, "d2");
        yield* store.claimPendingWakeups({ ...claim, projectId: "other", nowMs: 2000 });
        const read = store.getWakeupByDecisionId("d2").pipe(Effect.map(Option.getOrThrow));
        assert.strictEqual((yield* read).status, "claimed");
        yield* store.claimPendingWakeups({ ...claim, projectId: "p", nowMs: 2000 });
        const parked = yield* read;
        assert.strictEqual(parked.status, "failed");
        assert.include(parked.lastError ?? "", "checkpoint");
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              store.completeWakeup({ wakeupId: parked.wakeupId, claimerId: "worker" }),
            ),
          ),
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );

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
        baselineFindings: [],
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

      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE factory_plugin_project_bindings(project_id TEXT,plugin_name TEXT,enabled INTEGER,requires_review INTEGER,config_json TEXT)`;
      yield* sql`INSERT INTO factory_plugin_project_bindings VALUES('proj-1','factory.project-checks',1,0,'{"test":true,"lint":false,"custom":true}')`;
      const m2 = yield* store.recordCandidateManifest({
        baselineFindings: [],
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

      assert.deepEqual(yield* readChecks(sql, m1.candidateId), []);
      assert.deepEqual(yield* readChecks(sql, m2.candidateId), [
        {
          script: "test",
          command: "npm test",
          head: "head0002",
          status: "pending",
          changed: [],
          log: "",
        },
      ]);
      const retry = retryCheck(sql, m2.candidateId, "test");
      for (const status of ["restore", "isolation", "tool", "snapshot", "error", "restarted"]) {
        yield* sql`UPDATE factory_project_checks SET status=${status}, log='old', changed_json='["old.test.js"]'`;
        assert.lengthOf(yield* retry, 1, status);
        assert.deepEqual(yield* readChecks(sql, m2.candidateId), [
          {
            script: "test",
            command: "npm test",
            head: "head0002",
            status: "pending",
            changed: [],
            log: "",
          },
        ]);
        assert.lengthOf(yield* retry, 0);
      }
      for (const status of [
        "passed",
        "failed",
        "missing",
        "limit",
        "cancelled",
        "pending",
        "running",
      ]) {
        yield* sql`UPDATE factory_project_checks SET status=${status}`;
        assert.lengthOf(yield* retry, 0, status);
      }
      yield* sql`UPDATE factory_project_checks SET status='restore'`;
      yield* sql`UPDATE factory_plugin_project_bindings SET config_json='{"test":false,"lint":true}'`;
      assert.lengthOf(yield* retry, 0);
      yield* sql`UPDATE factory_plugin_project_bindings SET enabled=0, config_json='{"test":true}'`;
      assert.lengthOf(yield* retry, 0);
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
      assert.deepStrictEqual(yield* ExecutionLedgerStore.readUnresolvedDispatches(1000), []);
      assert.deepStrictEqual(
        (yield* ExecutionLedgerStore.readUnresolvedDispatches(1001)).map((row) => ({ ...row })),
        [{ dispatchId: "disp-1", recovery: "legacy" }],
      );

      const dispatched = yield* store.markDispatched({
        dispatchId: "disp-1",
        threadId: "thr-1",
        turnId: "turn-1",
        nowMs: 1_500,
      });
      assert.strictEqual(dispatched.status, "dispatched");
      assert.strictEqual(dispatched.threadId, "thr-1");

      const replay = yield* store.markDispatched({
        dispatchId: "disp-1",
        threadId: "thr-1",
        turnId: "turn-1",
        nowMs: 1600,
      });
      assert.strictEqual(replay.updatedAtMs, 1500);
      const conflicting = yield* Effect.flip(
        store.markDispatched({ dispatchId: "disp-1", threadId: "thr-1", turnId: "other" }),
      );
      assert.strictEqual(conflicting.reason, "conflict");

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
      assert.deepStrictEqual(yield* ExecutionLedgerStore.readUnresolvedDispatches(5000), []);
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

      yield* runFactorySteeringMigrations();
      const sql = yield* SqlClient.SqlClient;
      const control = (mode: "freeze" | "drain") =>
        sql`INSERT INTO factory_steering_control_changes (mode,previous_mode,set_by,role,set_at,reason)
            VALUES (${mode},${mode === "freeze" ? "drain" : "freeze"},'owner','owner','now','test')`;
      yield* control("freeze");
      assert.isEmpty(yield* store.claimPendingWakeups({ claimerId: "paused", nowMs: 1_500 }));
      assert.strictEqual(
        Option.getOrThrow(yield* store.getWakeupByDecisionId("dec-1")).attemptCount,
        0,
      );
      yield* control("drain");
      const claimed1 = yield* store.claimPendingWakeups({ claimerId: "worker-A", nowMs: 2_000 });
      assert.strictEqual(claimed1.length, 1);
      assert.strictEqual(claimed1[0]!.claimedBy, "worker-A");

      const next = yield* store.enqueueApprovalWakeup({
        decisionId: "dec-2",
        correlationId: "corr-1",
        interpretedRunId: "irun-1",
        gateId: "gate-merge",
        intentRevision: 2,
        nowMs: 2_050,
      });
      // The next gate can be approved before the previous resume is acknowledged.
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

      yield* control("freeze");
      const completed = yield* store.completeWakeup({
        wakeupId: first.wakeup.wakeupId,
        claimerId: "worker-A",
        nowMs: 2_300,
      });
      assert.strictEqual(completed.status, "completed");
      assert.strictEqual(completed.completedAtMs, 2_300);
      assert.isEmpty(yield* store.claimPendingWakeups({ claimerId: "paused", nowMs: 2_350 }));
      yield* runInterpreterMigrations();
      yield* sql`INSERT INTO factory_interpreter_runs
        (run_id,project_id,workflow_id,version,canonical_sha256,template_pins_json,node_ids_json,
         definition_snapshot_json,input_json,idempotency_key,status,completed_node_ids_json,
         execution_context_json,pinned_at_ms,started_at_ms,updated_at_ms)
        VALUES ('finished','p','wf',1,${"a".repeat(64)},'{}','[]','{}','{}','key','completed','[]','{}',1,1,2)`;
      yield* store.enqueueApprovalWakeup({
        decisionId: "ack",
        correlationId: "corr-finished",
        interpretedRunId: "finished",
        gateId: "gate-ack",
        intentRevision: 1,
        nowMs: 2_351,
      });
      const acks = yield* store.claimPendingWakeups({ claimerId: "paused", nowMs: 2_352 });
      assert.deepStrictEqual(
        acks.map((row) => row.decisionId),
        ["ack"],
      );
      yield* control("drain");
      const [ready] = yield* store.claimPendingWakeups({ claimerId: "worker-B", nowMs: 2_400 });
      assert.strictEqual(ready?.wakeupId, next.wakeup.wakeupId);
      assert.strictEqual(ready?.attemptCount, 1);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect.each(["planned", "failed", "published"] as const)(
    "admits at most one rollback after a %s attempt, even with equal timestamps",
    (scenario) =>
      Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const source = {
          sourceCorrelationId: "corr-1",
          sourceMergeSha: "landed",
          sourceMergeMethod: "squash" as const,
          actorId: "operator",
          reason: "Rollback",
          nowMs: 1_000,
        };
        yield* store.recordRevertOperation({
          ...source,
          revertId: "rev-z",
          revertBranch: "factory/revert-z",
          status: scenario === "planned" ? "planned" : "failed",
          revertPrNumber: scenario === "published" ? 70 : null,
        });
        const claim = (id: string) =>
          store
            .recordRevertOperation({
              ...source,
              revertId: id,
              revertBranch: "factory/" + id,
            })
            .pipe(Effect.result);
        const claims = yield* Effect.all([claim("rev-a"), claim("rev-b")], { concurrency: 2 });
        const admitted = claims.filter((result) => result._tag === "Success");
        const latest = Option.getOrThrow(yield* store.findRevertBySourceCorrelation("corr-1"));
        assert.strictEqual(admitted.length, scenario === "failed" ? 1 : 0);
        assert.strictEqual(latest.revertId, admitted[0]?.success.revertId ?? "rev-z");
        for (const result of claims) {
          if (result._tag === "Failure") assert.strictEqual(result.failure.reason, "conflict");
        }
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
      const stale = yield* Effect.flip(
        store.updateRevertOperation("rev-1", {
          expectedOperation: rev,
          status: "checking",
          errorMessage: "late response",
        }),
      );
      assert.strictEqual(stale.reason, "conflict");

      const found = yield* store.findRevertBySourceCorrelation("corr-1");
      if (Option.isNone(found)) assert.fail("Expected revert operation");
      assert.strictEqual(found.value.revertId, "rev-1");
      assert.strictEqual(found.value.revertPrNumber, 43);
    }).pipe(Effect.provide(makeTestLayer())),
  );
});
