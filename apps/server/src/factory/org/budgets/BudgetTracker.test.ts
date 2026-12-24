import { assert, describe, it } from "@effect/vitest";
import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import { RunOutcomeId } from "@t3tools/contracts/factoryOrg";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { BudgetEnforcementPort } from "./BudgetEnforcementPort.ts";
import * as ExecutionLedgerStore from "../../execution/ExecutionLedgerStore.ts";
import { runExecutionLedgerMigrations } from "../../execution/testkit/LedgerMigrations.ts";
import { runInterpreterMigrations } from "../../interpreter/InterpreterMigrations.ts";
import { runFactoryPluginMigrations } from "../../plugins/host/PluginMigrations.ts";
import { runOrgPolicyMigrations } from "../policies/OrgPolicyMigrations.ts";
import * as BudgetTracker from "./BudgetTracker.ts";
import * as RunOutcomeLedger from "./RunOutcomeLedger.ts";

const PROJ_A = ProjectId.make("project-alpha");
const PROJ_B = ProjectId.make("project-beta");
const REQ_1 = FactoryRequestId.make("req-budget-1");
const REQ_2 = FactoryRequestId.make("req-budget-2");

describe("BudgetTracker (E-7)", () => {
  it.effect(
    "enforces per-request and per-project caps on turns, duration, and USD cost and halts with budget_cap_reached",
    () => {
      const notifications: Array<BudgetTracker.BudgetBreachNotification> = [];
      let nowMs = 1_000;
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const ledgerLayer = RunOutcomeLedger.layer.pipe(Layer.provide(sqliteLayer));
      const trackerLayer = BudgetTracker.layerWith({
        now: () => nowMs,
        onBudgetBreached: (notification) =>
          Effect.sync(() => {
            notifications.push(notification);
          }),
      }).pipe(Layer.provide(Layer.mergeAll(sqliteLayer, ledgerLayer)));

      return Effect.gen(function* () {
        yield* runOrgPolicyMigrations();
        const tracker = yield* BudgetTracker.BudgetTracker;
        const port = yield* BudgetEnforcementPort;

        // Set project cap ($5.00, 10 turns, 60s) and tighter request cap ($1.00, 2 turns, 10s).
        yield* port.setBudgetCap({
          scopeKind: "project",
          scopeId: PROJ_A,
          projectId: PROJ_A,
          cap: {
            maxTurns: PositiveInt.make(10),
            maxDurationMs: PositiveInt.make(60_000),
            maxCostUsd: 5.0,
          },
        });
        yield* port.setBudgetCap({
          scopeKind: "request",
          scopeId: REQ_1,
          projectId: PROJ_A,
          requestId: REQ_1,
          cap: {
            maxTurns: PositiveInt.make(2),
            maxDurationMs: PositiveInt.make(10_000),
            maxCostUsd: 1.0,
          },
        });

        assert.isTrue(
          (yield* port.checkCanProceed({ projectId: PROJ_A, requestId: REQ_1 })).allowed,
        );

        // Within cap (1 < 2 turns)
        nowMs = 2_000;
        const r1 = yield* port.recordUsage({
          projectId: PROJ_A,
          requestId: REQ_1,
          turnsDelta: 1,
          durationMsDelta: 5_000,
          costUsdDelta: 0.8,
        });
        assert.isFalse(r1.breached);
        assert.isTrue(
          (yield* port.checkCanProceed({ projectId: PROJ_A, requestId: REQ_1 })).allowed,
        );

        // Reaching request turns cap (2 >= 2) -> halts cleanly before turn 3 with budget_cap_reached (R2-S3-07)!
        nowMs = 3_000;
        const r2 = yield* port.recordUsage({
          projectId: PROJ_A,
          requestId: REQ_1,
          turnsDelta: 1,
          durationMsDelta: 1_000,
          costUsdDelta: 0.1,
        });
        assert.isTrue(r2.breached);
        assert.strictEqual(r2.breachReason, "max_turns");

        const decision1 = yield* port.checkCanProceed({ projectId: PROJ_A, requestId: REQ_1 });
        assert.isFalse(decision1.allowed);
        if (!decision1.allowed) {
          assert.strictEqual(decision1.scopeKind, "request");
          assert.strictEqual(decision1.reason, "max_turns");
          assert.isTrue(decision1.message.includes("budget_cap_reached"));
        }

        const haltExit = yield* Effect.exit(
          tracker.assertCanProceedOrFail({ projectId: PROJ_A, requestId: REQ_1 }),
        );
        assert.isTrue(Exit.isFailure(haltExit));
        if (Exit.isFailure(haltExit)) {
          const pretty = String(haltExit.cause);
          assert.isTrue(pretty.includes("budget_cap_reached"));
        }

        // Another request in the same project can still proceed until project USD cap is breached.
        assert.isTrue(
          (yield* port.checkCanProceed({ projectId: PROJ_A, requestId: REQ_2 })).allowed,
        );

        nowMs = 4_000;
        const r3 = yield* port.recordUsage({
          projectId: PROJ_A,
          requestId: REQ_2,
          turnsDelta: 1,
          durationMsDelta: 2_000,
          costUsdDelta: 4.5,
        });
        assert.isTrue(r3.breached);
        assert.strictEqual(r3.breachReason, "max_cost_usd");

        const decision2 = yield* port.checkCanProceed({ projectId: PROJ_A, requestId: REQ_2 });
        assert.isFalse(decision2.allowed);
        if (!decision2.allowed) {
          assert.strictEqual(decision2.scopeKind, "project");
          assert.strictEqual(decision2.reason, "max_cost_usd");
        }

        // Both breach notifications fired with haltReason="budget_cap_reached".
        assert.strictEqual(notifications.length, 2);
        assert.strictEqual(notifications[0]?.haltReason, "budget_cap_reached");
        assert.strictEqual(notifications[0]?.breachReason, "max_turns");
        assert.strictEqual(notifications[1]?.breachReason, "max_cost_usd");

        // Cross-project getBudgetUsage never leaks REQ_1 into PROJ_B.
        const usageB = yield* port.getBudgetUsage({ projectId: PROJ_B, requestId: REQ_1 });
        assert.isNull(usageB.projectBudget);
        assert.isNull(usageB.requestBudget);

        // Events recorded in factory_org_budget_events.
        const events = yield* tracker.listBudgetEvents({ projectId: PROJ_A });
        assert.isTrue(events.some((e) => e.eventKind === "budget_cap_reached"));

        // Delegates attributable run outcomes to RunOutcomeLedger cleanly.
        yield* port.recordRunOutcome({
          outcomeId: RunOutcomeId.make("out-budget-1"),
          runId: FactoryRunId.make("run-budget-1"),
          projectId: PROJ_A,
          requestId: REQ_1,
          workflowId: WorkflowDefId.make("wf-1"),
          workflowVersion: PositiveInt.make(1),
          harnessFamily: "anthropic_claude_code",
          modelId: TrimmedNonEmptyString.make("claude-sonnet-4-5"),
          effortLevel: null,
          verdictCounts: {
            pass: NonNegativeInt.make(1),
            fail: NonNegativeInt.make(0),
            blocked: NonNegativeInt.make(1),
            exception: NonNegativeInt.make(0),
          },
          totalCostUsd: 0.9,
          totalDurationMs: NonNegativeInt.make(6_000),
          failureSignatures: [TrimmedNonEmptyString.make("budget_cap_reached:max_turns")],
          completedAtMs: NonNegativeInt.make(4_500),
        });
        const listedOutcomes = yield* port.listRunOutcomes({ projectId: PROJ_A });
        assert.strictEqual(listedOutcomes.length, 1);
      }).pipe(Effect.provide(Layer.mergeAll(sqliteLayer, ledgerLayer, trackerLayer)));
    },
  );

  it.effect("rejects unrepresentable usage before writing either budget ledger", () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const ledger = RunOutcomeLedger.layer.pipe(Layer.provide(sqlite));
    const tracker = BudgetTracker.layer.pipe(Layer.provide(Layer.merge(sqlite, ledger)));
    return Effect.gen(function* () {
      yield* runOrgPolicyMigrations();
      const budget = yield* BudgetTracker.BudgetTracker;
      const scope = { projectId: PROJ_A, requestId: REQ_1 };
      yield* budget.setBudgetCap({
        ...scope,
        scopeKind: "request",
        scopeId: REQ_1,
        cap: { maxCostUsd: 0.000001 },
      });
      for (const costUsdDelta of [0.0000001, Number.MAX_VALUE]) {
        const error = yield* Effect.flip(budget.recordUsage({ ...scope, costUsdDelta }));
        assert.strictEqual(error.reason, "invalid_input");
      }
      const events = yield* budget.listBudgetEvents(scope);
      assert.deepStrictEqual(
        events.map((event) => event.eventKind),
        ["cap_set"],
      );
      const result = yield* budget.recordUsage({ ...scope, costUsdDelta: 0.000001 });
      assert.strictEqual(result.requestBudget?.spentCostUsd, 0.000001);
      assert.strictEqual(result.breachReason, "max_cost_usd");
    }).pipe(Effect.provide(Layer.merge(sqlite, tracker)));
  });

  it.effect("a breach alerts the operator, and a failing hook never undoes the breach", () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const ledger = RunOutcomeLedger.layer.pipe(Layer.provide(sqlite));
    const scope = { projectId: PROJ_A, requestId: REQ_1 };
    const breach = Effect.gen(function* () {
      const budget = yield* BudgetTracker.BudgetTracker;
      yield* budget.setBudgetCap({
        ...scope,
        scopeKind: "request",
        scopeId: REQ_1,
        cap: { maxCostUsd: 0.25 },
      });
      const result = yield* budget.recordUsage({ ...scope, costUsdDelta: 0.5 });
      assert.strictEqual(result.breachReason, "max_cost_usd");
      assert.isFalse((yield* budget.checkCanProceed(scope)).allowed);
    });
    return Effect.gen(function* () {
      yield* runOrgPolicyMigrations();
      yield* runFactoryPluginMigrations();
      yield* runInterpreterMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* breach.pipe(
        Effect.provide(BudgetTracker.layer.pipe(Layer.provide(Layer.merge(sqlite, ledger)))),
      );
      assert.deepStrictEqual(
        yield* sql`SELECT project_id, kind, subject, reason, request_id, delivery
          FROM factory_operator_alerts`,
        [
          {
            project_id: PROJ_A,
            kind: "budget_breached",
            subject: `request ${REQ_1}`,
            reason:
              "Budget cap reached ($0.50 of $0.25). Work in this request is held until someone raises the cap.",
            request_id: REQ_1,
            delivery: "no_channel",
          },
        ],
      );
      yield* sql`DELETE FROM factory_org_request_budgets`;
      yield* breach.pipe(
        Effect.provide(
          BudgetTracker.layerWith({ onBudgetBreached: () => Effect.die("webhook down") }).pipe(
            Layer.provide(Layer.merge(sqlite, ledger)),
          ),
        ),
      );
    }).pipe(Effect.provide(sqlite));
  });

  it.effect("enforces max_duration_ms cap and rejects negative usage deltas", () => {
    const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
    const ledgerLayer = RunOutcomeLedger.layer.pipe(Layer.provide(sqliteLayer));
    const trackerLayer = BudgetTracker.layer.pipe(
      Layer.provide(Layer.mergeAll(sqliteLayer, ledgerLayer)),
    );

    return Effect.gen(function* () {
      yield* runOrgPolicyMigrations();
      const port = yield* BudgetEnforcementPort;

      yield* port.setBudgetCap({
        scopeKind: "request",
        scopeId: REQ_1,
        projectId: PROJ_A,
        requestId: REQ_1,
        cap: {
          maxDurationMs: PositiveInt.make(5_000),
          maxCostUsd: 100,
        },
      });

      const foreign = { projectId: PROJ_B, requestId: REQ_1 };
      assert.strictEqual(
        (yield* Effect.flip(port.checkCanProceed(foreign))).reason,
        "invalid_input",
      );
      assert.strictEqual(
        (yield* Effect.flip(port.recordUsage({ ...foreign, turnsDelta: 1 }))).reason,
        "invalid_input",
      );
      assert.strictEqual(
        (yield* Effect.flip(
          port.setBudgetCap({
            scopeKind: "project",
            scopeId: PROJ_A,
            projectId: PROJ_B,
            cap: { maxCostUsd: 1 },
          }),
        )).reason,
        "invalid_input",
      );
      const negExit = yield* Effect.exit(
        port.recordUsage({
          projectId: PROJ_A,
          requestId: REQ_1,
          costUsdDelta: -1,
        }),
      );
      assert.isTrue(Exit.isFailure(negExit));

      const res = yield* port.recordUsage({
        projectId: PROJ_A,
        requestId: REQ_1,
        durationMsDelta: 5_001,
      });
      assert.isTrue(res.breached);
      assert.strictEqual(res.breachReason, "max_duration_ms");

      // Pure helper coverage including R2-S3-07 exact-cap `>=` boundaries
      assert.strictEqual(
        BudgetTracker.evaluateBudgetBreach(
          { maxTurns: 3, maxDurationMs: 5_000, maxCostUsd: 2 },
          { turns: 2, durationMs: 4_999, costUsd: 1.99 },
        ),
        null,
      );
      assert.strictEqual(
        BudgetTracker.evaluateBudgetBreach(
          { maxTurns: 3, maxCostUsd: 10 },
          { turns: 3, durationMs: 100, costUsd: 0.5 },
        ),
        "max_turns",
      );
      assert.strictEqual(
        BudgetTracker.evaluateBudgetBreach(
          { maxDurationMs: 5_000, maxCostUsd: 10 },
          { turns: 1, durationMs: 5_000, costUsd: 0.5 },
        ),
        "max_duration_ms",
      );
      assert.strictEqual(
        BudgetTracker.evaluateBudgetBreach(
          { maxCostUsd: 2 },
          { turns: 1, durationMs: 100, costUsd: 2 },
        ),
        "max_cost_usd",
      );
    }).pipe(Effect.provide(Layer.mergeAll(sqliteLayer, ledgerLayer, trackerLayer)));
  });

  it.effect(
    "S3-06 & S3-19: persists pre-cap usage into durable ledger and folds it into newly created caps",
    () => {
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const ledgerLayer = RunOutcomeLedger.layer.pipe(Layer.provide(sqliteLayer));
      const trackerLayer = BudgetTracker.layer.pipe(
        Layer.provide(Layer.mergeAll(sqliteLayer, ledgerLayer)),
      );

      return Effect.gen(function* () {
        yield* runOrgPolicyMigrations();
        const port = yield* BudgetEnforcementPort;

        // Record usage BEFORE any cap row exists
        yield* port.recordUsage({
          projectId: PROJ_A,
          requestId: REQ_1,
          turnsDelta: 3,
          durationMsDelta: 2_000,
          costUsdDelta: 1.5,
        });

        // Now set a cap of 2 turns -> pre-cap usage (3 turns) MUST immediately trip the cap!
        const capped = yield* port.setBudgetCap({
          scopeKind: "request",
          scopeId: REQ_1,
          projectId: PROJ_A,
          requestId: REQ_1,
          cap: { maxTurns: PositiveInt.make(2), maxCostUsd: 10 },
        });
        assert.strictEqual(capped.spentTurns, 3);
        assert.isTrue(capped.exceeded);
        assert.strictEqual(capped.exceededReason, "max_turns");

        const check = yield* port.checkCanProceed({ projectId: PROJ_A, requestId: REQ_1 });
        assert.isFalse(check.allowed);
      }).pipe(Effect.provide(Layer.mergeAll(sqliteLayer, ledgerLayer, trackerLayer)));
    },
  );

  it.effect(
    "serializes project holds, recovers failed debits once and reopens only above spend",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const ledger = RunOutcomeLedger.layer.pipe(Layer.provide(sqlite));
      const tracker = BudgetTracker.layer.pipe(Layer.provide(Layer.merge(sqlite, ledger)));
      const execution = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
        Layer.provide(sqlite),
      );
      return Effect.gen(function* () {
        yield* runOrgPolicyMigrations();
        yield* runExecutionLedgerMigrations();
        const budget = yield* BudgetEnforcementPort;
        const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const cap = (maxCostUsd: number) =>
          budget.setBudgetCap({
            scopeKind: "project",
            scopeId: PROJ_A,
            projectId: PROJ_A,
            cap: { maxCostUsd },
          });
        const reserve = (dispatchId: string, requestId = REQ_1) =>
          store.reserveDispatch({
            dispatchId,
            correlationId: dispatchId,
            nodeId: "build",
            stepId: "build",
            attemptId: dispatchId,
            providerFamily: "codex",
            model: "fixture",
            metering: {
              budget,
              projectId: PROJ_A,
              requestId,
              inputDigest: "a".repeat(64),
              continuationThreadId: null,
            },
          });
        assert.strictEqual((yield* Effect.flip(cap(0.0000001))).reason, "invalid_input");
        assert.isTrue((yield* cap(0)).exceeded);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE factory_org_project_budgets SET exceeded = 0, exceeded_reason = NULL WHERE project_id = ${PROJ_A}`;
        assert.isTrue(
          (yield* budget.getBudgetUsage({ projectId: PROJ_A })).projectBudget?.exceeded,
        );
        assert.strictEqual((yield* Effect.flip(reserve("zero"))).reason, "budget_cap_reached");
        yield* cap(1);
        const results = yield* Effect.all(
          [Effect.exit(reserve("a")), Effect.exit(reserve("b", REQ_2))],
          { concurrency: 2 },
        );
        assert.strictEqual(results.filter(Exit.isSuccess).length, 1);
        const holds = yield* store.listRecoverableDispatches();
        assert.strictEqual(holds.length, 1);
        const dispatchId = holds[0]!.dispatchId;
        yield* store.markDispatched({ dispatchId, threadId: "thread", turnId: "turn" });
        yield* store.settleDispatchOnce({
          dispatchId,
          status: "completed",
          costUsd: 1,
          durationMs: 50,
          pricingSource: "provider_reported",
        });
        yield* Effect.flip(
          store.applyDispatchDebit(dispatchId, {
            ...budget,
            recordUsage: (delta) => budget.recordUsage({ ...delta, turnsDelta: -1 }),
          }),
        );
        assert.strictEqual((yield* Effect.flip(reserve("pending"))).reason, "budget_cap_reached");
        yield* Effect.all(
          [
            store.applyDispatchDebit(dispatchId, budget),
            store.applyDispatchDebit(dispatchId, budget),
          ],
          { concurrency: 2 },
        );
        assert.strictEqual((yield* store.listRecoverableDispatches()).length, 0);
        assert.strictEqual((yield* Effect.flip(reserve("full"))).reason, "budget_cap_reached");
        const reopened = yield* cap(2);
        assert.strictEqual(reopened.spentCostUsd, 1);
        assert.strictEqual(reopened.spentTurns, 1);
        assert.strictEqual((yield* reserve("retry")).status, "reserved");
      }).pipe(Effect.provide(Layer.mergeAll(sqlite, tracker, execution)));
    },
  );
});
