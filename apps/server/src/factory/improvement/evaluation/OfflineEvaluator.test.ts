import {
  FactoryRunId,
  FailureClusterId,
  ProjectId,
  type ProposalId,
  SteeringAuthorId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { makeFakeFPorts } from "../../f/fakes/FakeFPorts.ts";
import { DataSplitPort } from "../../f/ports/DataSplitPort.ts";
import { OfflineEvalPort } from "../../f/ports/OfflineEvalPort.ts";
import { ProposalStorePort } from "../../f/ports/ProposalStorePort.ts";
import { runEvaluationMigrations } from "./EvaluationMigrations.ts";
import {
  DEFAULT_MIN_REQUIRED_CASES,
  type MatchedCaseOutcome,
  computeOfflineEvalVerdict,
  layer as offlineEvaluatorLayer,
  layerWith as offlineEvaluatorLayerWith,
  layerWithDefaultCaseRunner,
  makeDatasetCaseEvaluator,
  makeDefaultMatchedCaseRunner,
  makeDeterministicTestCaseEvaluator,
  makeLayer as makeOfflineEvaluatorLayer,
} from "./OfflineEvaluator.ts";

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
        makeOfflineEvaluatorLayer(makeDatasetCaseEvaluator(casesByProposal)),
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
        makeOfflineEvaluatorLayer(makeDatasetCaseEvaluator(casesByProposal)),
        baseLayer,
      );

      return Effect.gen(function* () {
        yield* runEvaluationMigrations();
        const evaluator = yield* OfflineEvalPort;
        const { proposal } = yield* setupProposalAndSplit;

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
            assert.isDefined(makeDeterministicTestCaseEvaluator);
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
                  offlineEvaluatorLayerWith({ caseRunner: makeDeterministicTestCaseEvaluator() }),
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
        Effect.andThen(
          Effect.gen(function* () {
            yield* runEvaluationMigrations();
            const evaluator = yield* OfflineEvalPort;
            const proposalStore = yield* ProposalStorePort;
            const { split, proposal } = yield* setupProposalAndSplit;

            // R2-S4-04: Built-in default replay runner yields real pass/fail verdicts!
            const replayPass = yield* evaluator.evaluateProposal({
              proposalId: proposal.proposalId,
              nowMs: 11_000,
            });
            assert.strictEqual(replayPass.verdict, "pass");
            assert.strictEqual(replayPass.matchedCaseCount, 6);
            assert.strictEqual(replayPass.candidateFalsePasses, 0);

            // Empty candidate patch fails with fail_regression rather than passing blindly.
            const emptyPatchProposal = yield* proposalStore.createProposal({
              projectId: PROJECT_MAIN,
              clusterId: CLUSTER_ID,
              splitManifestId: split.splitManifestId,
              targetKind: "prompt_template",
              targetRef: "verifier",
              title: "Empty patch regression check",
              candidatePatchJson: {},
              sourceRunIds: [FactoryRunId.make("run-form-1")],
              requestedScope: "single_project",
              createdBy: AUTHOR,
              nowMs: 11_100,
            });
            const replayFail = yield* evaluator.evaluateProposal({
              proposalId: emptyPatchProposal.proposalId,
              nowMs: 11_200,
            });
            assert.strictEqual(replayFail.verdict, "fail_regression");
            assert.isDefined(makeDefaultMatchedCaseRunner);
          }).pipe(
            Effect.provide(
              (() => {
                const replayFakes = makeFakeFPorts();
                return Layer.provideMerge(
                  layerWithDefaultCaseRunner(),
                  Layer.mergeAll(
                    NodeSqliteClient.layer({ filename: ":memory:" }),
                    Layer.succeed(DataSplitPort, replayFakes.dataSplit),
                    Layer.succeed(ProposalStorePort, replayFakes.proposalStore),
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
