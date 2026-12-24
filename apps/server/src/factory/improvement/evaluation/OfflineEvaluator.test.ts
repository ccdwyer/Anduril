import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import { FailureClusterId, type ProposalId } from "@t3tools/contracts/factoryImprovement";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakeFPorts } from "../fakes/FakeImprovementPorts.ts";
import { DataSplitPort } from "../splits/DataSplitPort.ts";
import { OfflineEvalPort } from "./OfflineEvalPort.ts";
import { ProposalStorePort } from "../proposals/ProposalStorePort.ts";
import { runEvaluationMigrations } from "./EvaluationMigrations.ts";
import {
  DEFAULT_MIN_REQUIRED_CASES,
  type MatchedCaseOutcome,
  checkReplayIntegrity,
  computeCaseSetSha256,
  computeOfflineEvalVerdict,
  layer as offlineEvaluatorLayer,
  layerWith as offlineEvaluatorLayerWith,
  makeLayer as makeOfflineEvaluatorLayer,
} from "./OfflineEvaluator.ts";
import {
  fakeSoundTrials,
  makeFakeDatasetCaseEvaluator,
  makeFakeHeldOutCaseEvaluator,
} from "../fakes/FakeCaseEvaluators.ts";

const PROJECT_MAIN = ProjectId.make("proj-eval-main");
const PROJECT_CANARY = ProjectId.make("proj-eval-canary");
const CLUSTER_ID = FailureClusterId.make("cluster:timeout");
const AUTHOR = SteeringAuthorId.make("author-1");

const setupProposalAndSplit = Effect.gen(function* () {
  const dataSplit = yield* DataSplitPort;
  const proposalStore = yield* ProposalStorePort;

  const split = yield* dataSplit.createDisjointSplit({
    projectId: PROJECT_MAIN,
    proposalFormationRunIds: [FactoryRunId.make("run-form-1"), FactoryRunId.make("run-form-2")],
    heldOutEvalRunIds: [
      FactoryRunId.make("run-eval-1"),
      FactoryRunId.make("run-eval-2"),
      FactoryRunId.make("run-eval-3"),
    ],
    heldOutEvalFixtureIds: ["fix-eval-4", "fix-eval-5", "fix-eval-6"],
    canaryProjectIds: [PROJECT_CANARY],
    nowMs: 1_000,
  });

  const proposal = yield* proposalStore.createProposal({
    projectId: PROJECT_MAIN,
    clusterId: CLUSTER_ID,
    splitManifestId: split.splitManifestId,
    targetKind: "prompt_template",
    targetRef: "verifier",
    title: "Tighten verifier timeout guidance",
    candidatePatchJson: { waitStrategy: "explicit_locator" },
    sourceRunIds: [FactoryRunId.make("run-form-1"), FactoryRunId.make("run-form-2")],
    requestedScope: "single_project",
    createdBy: AUTHOR,
    nowMs: 2_000,
  });

  return { split, proposal };
});

describe("OfflineEvaluator (F-7)", () => {
  it.effect(
    "evaluates all 4 verdicts on exact matched held-out cases and rejects 50%-cheaper false-pass increases",
    () => {
      const casesByProposal = new Map<ProposalId, ReadonlyArray<MatchedCaseOutcome>>();
      const fakes = makeFakeFPorts();
      const baseLayer = Layer.mergeAll(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        Layer.succeed(DataSplitPort, fakes.dataSplit),
        Layer.succeed(ProposalStorePort, fakes.proposalStore),
      );
      const testLayer = Layer.provideMerge(
        makeOfflineEvaluatorLayer(makeFakeDatasetCaseEvaluator(casesByProposal)),
        baseLayer,
      );

      return Effect.gen(function* () {
        yield* runEvaluationMigrations();
        const evaluator = yield* OfflineEvalPort;
        const { proposal } = yield* setupProposalAndSplit;

        // 1. PASS: 6 matched cases (>= 5), 0 false-pass increase, false failures reduced 2 -> 0.
        casesByProposal.set(proposal.proposalId, [
          {
            caseId: "run-eval-1",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-eval-2",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.2,
            candidateCostUsd: 1.0,
          },
          {
            caseId: "run-eval-3",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 0.8,
            candidateCostUsd: 0.8,
          },
          {
            caseId: "fix-eval-4",
            baselinePassed: false,
            candidatePassed: false,
            groundTruthPassed: false,
            baselineCostUsd: 0.6,
            candidateCostUsd: 0.6,
          },
          {
            caseId: "fix-eval-5",
            baselinePassed: false,
            candidatePassed: false,
            groundTruthPassed: false,
            baselineCostUsd: 0.7,
            candidateCostUsd: 0.65,
          },
          {
            caseId: "fix-eval-6",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 0.9,
            candidateCostUsd: 0.85,
          },
        ]);

        const passReport = yield* evaluator.evaluateProposal({
          proposalId: proposal.proposalId,
          minRequiredCases: 5,
          nowMs: 10_000,
        });
        assert.strictEqual(passReport.verdict, "pass");
        assert.strictEqual(passReport.matchedCaseCount, 6);
        assert.strictEqual(passReport.baselineFalsePasses, 0);
        assert.strictEqual(passReport.candidateFalsePasses, 0);
        assert.strictEqual(passReport.baselineFalseFailures, 2);
        assert.strictEqual(passReport.candidateFalseFailures, 0);
        assert.strictEqual(passReport.caseDiffs.length, 6);

        // Persisted and retrievable via getReport.
        const loadedPass = yield* evaluator.getReport(passReport.evalId);
        assert.isTrue(Option.isSome(loadedPass));
        assert.deepStrictEqual(Option.getOrThrow(loadedPass), passReport);

        // 2. FAIL_FALSE_PASS_INCREASE: candidate cuts cost by 50% and drops false failures 3 -> 0,
        //    but introduces 1 false pass (0 -> 1). MUST fail unconditionally!
        casesByProposal.set(proposal.proposalId, [
          {
            caseId: "run-eval-1",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 2.0,
            candidateCostUsd: 1.0,
          },
          {
            caseId: "run-eval-2",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 2.0,
            candidateCostUsd: 1.0,
          },
          {
            caseId: "run-eval-3",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 2.0,
            candidateCostUsd: 1.0,
          },
          {
            caseId: "fix-eval-4",
            baselinePassed: false,
            candidatePassed: true, // FALSE PASS!
            groundTruthPassed: false,
            baselineCostUsd: 2.0,
            candidateCostUsd: 1.0,
          },
          {
            caseId: "fix-eval-5",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 2.0,
            candidateCostUsd: 1.0,
          },
        ]);

        const falsePassReport = yield* evaluator.evaluateProposal({
          proposalId: proposal.proposalId,
          minRequiredCases: 5,
          nowMs: 20_000,
        });
        assert.strictEqual(falsePassReport.verdict, "fail_false_pass_increase");
        assert.strictEqual(falsePassReport.baselineFalsePasses, 0);
        assert.strictEqual(falsePassReport.candidateFalsePasses, 1);
        assert.strictEqual(falsePassReport.baselineFalseFailures, 3);
        assert.strictEqual(falsePassReport.candidateFalseFailures, 0);
        assert.strictEqual(falsePassReport.baselineMedianCostUsd, 2.0);
        assert.strictEqual(falsePassReport.candidateMedianCostUsd, 1.0);

        // 3. FAIL_REGRESSION: 0 false passes, >= 5 cases, but candidate increases false failures 0 -> 2.
        casesByProposal.set(proposal.proposalId, [
          {
            caseId: "run-eval-1",
            baselinePassed: true,
            candidatePassed: false,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-eval-2",
            baselinePassed: true,
            candidatePassed: false,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-eval-3",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "fix-eval-4",
            baselinePassed: false,
            candidatePassed: false,
            groundTruthPassed: false,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "fix-eval-5",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
        ]);

        const regressionReport = yield* evaluator.evaluateProposal({
          proposalId: proposal.proposalId,
          minRequiredCases: 5,
          nowMs: 30_000,
        });
        assert.strictEqual(regressionReport.verdict, "fail_regression");
        assert.strictEqual(regressionReport.baselineFalseFailures, 0);
        assert.strictEqual(regressionReport.candidateFalseFailures, 2);

        // 4. INCONCLUSIVE: sparse matched data (3 < 5) NEVER returns "pass".
        casesByProposal.set(proposal.proposalId, [
          {
            caseId: "run-eval-1",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.5,
          },
          {
            caseId: "run-eval-2",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.5,
          },
          {
            caseId: "run-eval-3",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.5,
          },
        ]);

        const inconclusiveReport = yield* evaluator.evaluateProposal({
          proposalId: proposal.proposalId,
          minRequiredCases: 5,
          nowMs: 40_000,
        });
        assert.strictEqual(inconclusiveReport.verdict, "inconclusive");
        assert.strictEqual(inconclusiveReport.matchedCaseCount, 3);
        assert.strictEqual(inconclusiveReport.minRequiredCases, 5);

        // getLatestReportForProposal returns the latest completed report.
        const latest = yield* evaluator.getLatestReportForProposal(proposal.proposalId);
        assert.isTrue(Option.isSome(latest));
        assert.strictEqual(Option.getOrThrow(latest).evalId, inconclusiveReport.evalId);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect("rejects stored passes with mismatched or missing case evidence", () => {
    const fakes = makeFakeFPorts();
    const testLayer = Layer.provideMerge(
      makeOfflineEvaluatorLayer(makeFakeHeldOutCaseEvaluator()),
      Layer.mergeAll(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        Layer.succeed(DataSplitPort, fakes.dataSplit),
        Layer.succeed(ProposalStorePort, fakes.proposalStore),
      ),
    );

    return Effect.gen(function* () {
      yield* runEvaluationMigrations();
      const sql = yield* SqlClient.SqlClient;
      const evaluator = yield* OfflineEvalPort;
      const { proposal } = yield* setupProposalAndSplit;
      const report = yield* evaluator.evaluateProposal({ proposalId: proposal.proposalId });
      assert.strictEqual(report.verdict, "pass");

      yield* sql`
        UPDATE factory_offline_eval_case_pairs SET case_id = 'wrong-case'
        WHERE eval_id = ${report.evalId} AND case_id = 'run-eval-1'
      `;
      const mismatched = yield* Effect.flip(evaluator.getReport(report.evalId));
      assert.strictEqual(mismatched.reason, "store");

      yield* sql`
        DELETE FROM factory_offline_eval_case_pairs
        WHERE eval_id = ${report.evalId} AND case_id = 'wrong-case'
      `;
      const partial = yield* Effect.flip(evaluator.getLatestReportForProposal(proposal.proposalId));
      assert.strictEqual(partial.reason, "store");
    }).pipe(Effect.provide(testLayer));
  });

  it.effect(
    "rejects any case outside held_out_eval via DataSplitPort.assertEntityInRole and works with default layer",
    () => {
      const casesByProposal = new Map<ProposalId, ReadonlyArray<MatchedCaseOutcome>>();
      const fakes = makeFakeFPorts();
      const baseLayer = Layer.mergeAll(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        Layer.succeed(DataSplitPort, fakes.dataSplit),
        Layer.succeed(ProposalStorePort, fakes.proposalStore),
      );
      const customLayer = Layer.provideMerge(
        makeOfflineEvaluatorLayer(makeFakeDatasetCaseEvaluator(casesByProposal)),
        baseLayer,
      );

      return Effect.gen(function* () {
        yield* runEvaluationMigrations();
        const evaluator = yield* OfflineEvalPort;
        const { proposal } = yield* setupProposalAndSplit;

        const ambiguous = yield* fakes.dataSplit.createDisjointSplit({
          projectId: PROJECT_MAIN,
          proposalFormationRunIds: [FactoryRunId.make("formation")],
          heldOutEvalRunIds: [FactoryRunId.make("shared")],
          heldOutEvalFixtureIds: ["shared"],
          canaryProjectIds: [PROJECT_CANARY],
        });
        const legacy = yield* fakes.proposalStore.createProposal({
          projectId: PROJECT_MAIN,
          clusterId: CLUSTER_ID,
          splitManifestId: ambiguous.splitManifestId,
          targetKind: "prompt_template",
          targetRef: "builder",
          candidatePatchJson: { retry: true },
          sourceRunIds: [FactoryRunId.make("formation")],
          requestedScope: "single_project",
          createdBy: AUTHOR,
        });
        const overlap = yield* Effect.flip(
          evaluator.evaluateProposal({ proposalId: legacy.proposalId }),
        );
        assert.strictEqual(overlap.reason, "split_overlap_rejected");

        // Contaminated case from proposal_formation MUST be rejected with split_role_mismatch.
        casesByProposal.set(proposal.proposalId, [
          {
            caseId: "run-form-1",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.5,
          },
        ]);

        const err = yield* Effect.flip(
          evaluator.evaluateProposal({
            proposalId: proposal.proposalId,
            minRequiredCases: 1,
            nowMs: 5_000,
          }),
        );
        assert.strictEqual(err.reason, "split_role_mismatch");

        // S4-19: Returning fewer outcomes than held-out descriptors yields inconclusive (never pass).
        casesByProposal.set(proposal.proposalId, [
          {
            caseId: "run-eval-1",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-eval-2",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
        ]);
        const partialReport = yield* evaluator.evaluateProposal({
          proposalId: proposal.proposalId,
          minRequiredCases: 2,
          nowMs: 6_000,
        });
        assert.strictEqual(partialReport.verdict, "inconclusive");
      }).pipe(
        Effect.provide(customLayer),
        Effect.andThen(
          Effect.gen(function* () {
            yield* runEvaluationMigrations();
            const evaluator = yield* OfflineEvalPort;
            const { proposal } = yield* setupProposalAndSplit;
            // S4-03: Default production offlineEvaluatorLayer (no caseRunner) MUST fail closed as inconclusive!
            const prodReport = yield* evaluator.evaluateProposal({
              proposalId: proposal.proposalId,
              minRequiredCases: 1,
              nowMs: 9_000,
            });
            assert.strictEqual(prodReport.verdict, "inconclusive");
            assert.strictEqual(prodReport.matchedCaseCount, 0);
            assert.strictEqual(
              computeOfflineEvalVerdict({
                matchedCaseCount: 6,
                minRequiredCases: DEFAULT_MIN_REQUIRED_CASES,
                baselineFalsePasses: 0,
                candidateFalsePasses: 0,
                baselineFalseFailures: 1,
                candidateFalseFailures: 0,
              }),
              "pass",
            );
            assert.isDefined(makeFakeHeldOutCaseEvaluator);
            assert.isDefined(offlineEvaluatorLayerWith);
          }).pipe(
            Effect.provide(
              (() => {
                const defaultFakes = makeFakeFPorts();
                return Layer.provideMerge(
                  offlineEvaluatorLayer,
                  Layer.mergeAll(
                    NodeSqliteClient.layer({ filename: ":memory:" }),
                    Layer.succeed(DataSplitPort, defaultFakes.dataSplit),
                    Layer.succeed(ProposalStorePort, defaultFakes.proposalStore),
                  ),
                );
              })(),
            ),
          ),
        ),
        Effect.andThen(
          Effect.gen(function* () {
            yield* runEvaluationMigrations();
            const evaluator = yield* OfflineEvalPort;
            const { proposal } = yield* setupProposalAndSplit;
            // Explicit deterministic test helper passes when wired via layerWith({ caseRunner }).
            const testReport = yield* evaluator.evaluateProposal({
              proposalId: proposal.proposalId,
              nowMs: 9_500,
            });
            assert.strictEqual(testReport.verdict, "pass");
            assert.strictEqual(testReport.matchedCaseCount, 6);
            assert.strictEqual(testReport.minRequiredCases, DEFAULT_MIN_REQUIRED_CASES);
          }).pipe(
            Effect.provide(
              (() => {
                const helperFakes = makeFakeFPorts();
                return Layer.provideMerge(
                  offlineEvaluatorLayerWith({ caseRunner: makeFakeHeldOutCaseEvaluator() }),
                  Layer.mergeAll(
                    NodeSqliteClient.layer({ filename: ":memory:" }),
                    Layer.succeed(DataSplitPort, helperFakes.dataSplit),
                    Layer.succeed(ProposalStorePort, helperFakes.proposalStore),
                  ),
                );
              })(),
            ),
          ),
        ),
      );
    },
  );
});

describe("OfflineEvaluator replay integrity", () => {
  const sound = fakeSoundTrials();
  const baseline = sound.baselineTrial!;
  const candidate = sound.candidateTrial!;
  const otherSha = "b".repeat(64);

  it.each([
    {
      name: "a model fallback on the candidate side",
      trials: {
        baselineTrial: baseline,
        candidateTrial: { ...candidate, observedModel: "small-fallback-model" },
      },
      reason: { code: "models_differ", models: ["small-fallback-model", "test-model"] },
    },
    {
      name: "a different tool set",
      trials: {
        baselineTrial: baseline,
        candidateTrial: { ...candidate, toolSetSha256: otherSha },
      },
      reason: { code: "tool_sets_differ", count: 2 },
    },
    {
      name: "a different fixture",
      trials: {
        baselineTrial: { ...baseline, fixtureSha256: otherSha },
        candidateTrial: candidate,
      },
      reason: { code: "fixtures_differ", caseIds: ["case-1"] },
    },
    {
      name: "a candidate the trial ignored",
      trials: {
        baselineTrial: baseline,
        candidateTrial: { ...candidate, candidateApplied: false },
      },
      reason: { code: "candidate_not_applied", caseIds: ["case-1"] },
    },
    {
      name: "a baseline that already had the candidate",
      trials: { baselineTrial: { ...baseline, candidateApplied: true }, candidateTrial: candidate },
      reason: { code: "baseline_has_candidate", caseIds: ["case-1"] },
    },
    {
      name: "a trial with no record",
      trials: { baselineTrial: baseline },
      reason: { code: "trials_unrecorded", trials: [{ caseId: "case-1", side: "candidate" }] },
    },
    {
      name: "a trial that did not report its model",
      trials: { baselineTrial: { ...baseline, observedModel: null }, candidateTrial: candidate },
      reason: { code: "model_unreported", trials: [{ caseId: "case-1", side: "baseline" }] },
    },
  ] as const)("marks $name invalid", ({ trials, reason }) => {
    assert.deepStrictEqual(checkReplayIntegrity([{ caseId: "case-1", ...trials } as never]), [
      reason,
    ]);
  });

  it("compares the model across cases, not only within one", () => {
    assert.deepStrictEqual(checkReplayIntegrity([{ caseId: "case-1", ...sound }]), []);
    assert.deepStrictEqual(
      checkReplayIntegrity([
        { caseId: "case-1", ...sound },
        {
          caseId: "case-2",
          baselineTrial: { ...baseline, observedModel: "model-b" as never },
          candidateTrial: { ...candidate, observedModel: "model-b" as never },
        },
      ]),
      [{ code: "models_differ", models: ["model-b", "test-model"] }],
    );
  });

  it.effect("records the case set hash and reports an invalid comparison with its reasons", () => {
    const casesByProposal = new Map<ProposalId, ReadonlyArray<MatchedCaseOutcome>>();
    const fakes = makeFakeFPorts();
    const testLayer = Layer.provideMerge(
      makeOfflineEvaluatorLayer(makeFakeDatasetCaseEvaluator(casesByProposal)),
      Layer.mergeAll(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        Layer.succeed(DataSplitPort, fakes.dataSplit),
        Layer.succeed(ProposalStorePort, fakes.proposalStore),
      ),
    );
    const improved = (caseId: string): MatchedCaseOutcome => ({
      caseId,
      baselinePassed: false,
      candidatePassed: true,
      groundTruthPassed: true,
      baselineCostUsd: 1,
      candidateCostUsd: 0.5,
    });
    const caseIds = [
      "run-eval-1",
      "run-eval-2",
      "run-eval-3",
      "fix-eval-4",
      "fix-eval-5",
      "fix-eval-6",
    ];

    return Effect.gen(function* () {
      yield* runEvaluationMigrations();
      const evaluator = yield* OfflineEvalPort;
      const { proposal } = yield* setupProposalAndSplit;
      const expectedHash = computeCaseSetSha256([
        { caseId: "run-eval-3", entityKind: "run" },
        { caseId: "run-eval-1", entityKind: "run" },
        { caseId: "run-eval-2", entityKind: "run" },
        { caseId: "fix-eval-4", entityKind: "fixture" },
        { caseId: "fix-eval-5", entityKind: "fixture" },
        { caseId: "fix-eval-6", entityKind: "fixture" },
      ]);

      casesByProposal.set(proposal.proposalId, caseIds.map(improved));
      const soundReport = yield* evaluator.evaluateProposal({
        proposalId: proposal.proposalId,
        nowMs: 10_000,
      });
      assert.strictEqual(soundReport.verdict, "pass");
      assert.strictEqual(soundReport.caseSetSha256, expectedHash);
      assert.isUndefined(soundReport.invalidReasons);

      // Every case "improved", but the candidate side fell back to another model on one case.
      casesByProposal.set(
        proposal.proposalId,
        caseIds.map((caseId, index) => ({
          ...improved(caseId),
          ...(index === 0
            ? {
                baselineTrial: baseline,
                candidateTrial: { ...candidate, observedModel: "small-fallback-model" as never },
              }
            : {}),
        })),
      );
      const invalidReport = yield* evaluator.evaluateProposal({
        proposalId: proposal.proposalId,
        nowMs: 11_000,
      });
      assert.strictEqual(invalidReport.verdict, "invalid");
      assert.deepStrictEqual(invalidReport.invalidReasons, [
        { code: "models_differ", models: ["small-fallback-model", "test-model"] },
      ]);

      const stored = yield* evaluator.getReport(invalidReport.evalId);
      assert.isTrue(Option.isSome(stored));
      if (Option.isSome(stored)) {
        assert.strictEqual(stored.value.verdict, "invalid");
        assert.strictEqual(stored.value.caseSetSha256, expectedHash);
        assert.deepStrictEqual(stored.value.invalidReasons, invalidReport.invalidReasons);
        assert.deepStrictEqual(
          stored.value.caseDiffs.find((diff) => diff.caseId === "run-eval-1")?.candidateTrial,
          { ...candidate, observedModel: "small-fallback-model" },
        );
      }

      // Reports stored before reason codes kept English sentences; they still load as written.
      const sql = yield* SqlClient.SqlClient;
      const legacyReason = "Trials were answered by different models (model-a, model-b).";
      yield* sql`
        UPDATE factory_offline_eval_runs
        SET invalid_reasons_json = ${JSON.stringify([legacyReason])}
        WHERE eval_id = ${invalidReport.evalId}
      `;
      const legacy = yield* evaluator.getReport(invalidReport.evalId);
      assert.deepStrictEqual(Option.getOrThrow(legacy).invalidReasons, [legacyReason]);
    }).pipe(Effect.provide(testLayer));
  });
});
