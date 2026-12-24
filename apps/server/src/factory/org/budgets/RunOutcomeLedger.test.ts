import { assert, describe, it } from "@effect/vitest";
import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import { type AttributableRunOutcome, RunOutcomeId } from "@t3tools/contracts/factoryOrg";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { runOrgPolicyMigrations } from "../policies/OrgPolicyMigrations.ts";
import * as RunOutcomeLedger from "./RunOutcomeLedger.ts";

const PROJ_A = ProjectId.make("project-alpha");
const PROJ_B = ProjectId.make("project-beta");
const WF_1 = WorkflowDefId.make("wf-build-verify");
const WF_2 = WorkflowDefId.make("wf-release");

const makeOutcome = (
  overrides: Omit<Partial<AttributableRunOutcome>, "outcomeId" | "runId"> & {
    readonly outcomeId: string;
    readonly runId: string;
  },
): AttributableRunOutcome => ({
  projectId: PROJ_A,
  requestId: FactoryRequestId.make("req-1"),
  workflowId: WF_1,
  workflowVersion: PositiveInt.make(1),
  harnessFamily: "anthropic_claude_code",
  modelId: TrimmedNonEmptyString.make("claude-sonnet-4-5"),
  effortLevel: TrimmedNonEmptyString.make("high"),
  verdictCounts: {
    pass: NonNegativeInt.make(3),
    fail: NonNegativeInt.make(0),
    blocked: NonNegativeInt.make(0),
    exception: NonNegativeInt.make(0),
  },
  totalCostUsd: 1.45,
  totalDurationMs: NonNegativeInt.make(18_500),
  failureSignatures: [],
  completedAtMs: NonNegativeInt.make(1_000),
  ...overrides,
  outcomeId: RunOutcomeId.make(overrides.outcomeId),
  runId: FactoryRunId.make(overrides.runId),
});

describe("RunOutcomeLedger (E-7 -> Milestone F handoff)", () => {
  it.effect(
    "persists immutable AttributableRunOutcome rows, rejects duplicates, and supports filtered Milestone F queries",
    () => {
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const ledgerLayer = RunOutcomeLedger.layer.pipe(Layer.provide(sqliteLayer));

      return Effect.gen(function* () {
        yield* runOrgPolicyMigrations();
        const ledger = yield* RunOutcomeLedger.RunOutcomeLedger;

        const out1 = makeOutcome({
          outcomeId: "out-1",
          runId: "run-1",
          projectId: PROJ_A,
          workflowId: WF_1,
          harnessFamily: "anthropic_claude_code",
          totalCostUsd: 1.25,
          totalDurationMs: NonNegativeInt.make(10_000),
          completedAtMs: NonNegativeInt.make(10_000),
        });
        const out2 = makeOutcome({
          outcomeId: "out-2",
          runId: "run-2",
          projectId: PROJ_A,
          workflowId: WF_1,
          workflowVersion: PositiveInt.make(2),
          harnessFamily: "openai_codex",
          modelId: TrimmedNonEmptyString.make("gpt-5.3-codex"),
          effortLevel: null,
          verdictCounts: {
            pass: NonNegativeInt.make(2),
            fail: NonNegativeInt.make(1),
            blocked: NonNegativeInt.make(0),
            exception: NonNegativeInt.make(0),
          },
          totalCostUsd: 0.75,
          totalDurationMs: NonNegativeInt.make(15_000),
          failureSignatures: [TrimmedNonEmptyString.make("lint:unused-import")],
          completedAtMs: NonNegativeInt.make(20_000),
        });
        const out3 = makeOutcome({
          outcomeId: "out-3",
          runId: "run-3",
          projectId: PROJ_B,
          workflowId: WF_2,
          harnessFamily: "google_gemini",
          modelId: TrimmedNonEmptyString.make("gemini-2.5-pro"),
          totalCostUsd: 0.5,
          totalDurationMs: NonNegativeInt.make(8_000),
          completedAtMs: NonNegativeInt.make(30_000),
        });

        yield* ledger.recordRunOutcome(out1);
        yield* ledger.recordRunOutcome(out2);
        yield* ledger.recordRunOutcome(out3);

        // Duplicate runId or outcomeId rejected to preserve immutability.
        const dupExit = yield* Effect.exit(ledger.recordRunOutcome(out1));
        assert.isTrue(Exit.isFailure(dupExit));

        const byProjectA = yield* ledger.listRunOutcomes({ projectId: PROJ_A });
        assert.deepStrictEqual(
          byProjectA.map((item) => item.outcomeId),
          [out1.outcomeId, out2.outcomeId],
        );

        const byHarness = yield* ledger.listRunOutcomes({ harnessFamily: "openai_codex" });
        assert.strictEqual(byHarness.length, 1);
        assert.deepStrictEqual(byHarness[0]?.failureSignatures, ["lint:unused-import"]);

        const sinceLimited = yield* ledger.listRunOutcomes({ sinceMs: 15_000, limit: 1 });
        assert.strictEqual(sinceLimited.length, 1);
        assert.strictEqual(sinceLimited[0]?.outcomeId, out2.outcomeId);

        const byRun = yield* ledger.getRunOutcomeByRunId(FactoryRunId.make("run-2"));
        assert.isTrue(Option.isSome(byRun));
        if (Option.isSome(byRun)) {
          assert.strictEqual(byRun.value.workflowVersion, 2);
          assert.strictEqual(byRun.value.effortLevel, null);
        }

        const summary = yield* ledger.summarizeProjectOutcomes(PROJ_A);
        assert.strictEqual(summary.totalRuns, 2);
        assert.strictEqual(summary.totalCostUsd, 2);
        assert.strictEqual(summary.totalDurationMs, 25_000);
        assert.strictEqual(summary.totalPass, 5);
        assert.strictEqual(summary.totalFail, 1);
        assert.deepStrictEqual(summary.runsByHarnessFamily, {
          anthropic_claude_code: 1,
          openai_codex: 1,
        });
      }).pipe(Effect.provide(Layer.mergeAll(sqliteLayer, ledgerLayer)));
    },
  );
});
