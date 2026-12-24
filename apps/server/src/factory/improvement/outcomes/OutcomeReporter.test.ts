import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { ProposalId } from "@t3tools/contracts/factoryImprovement";
import { type AttributableRunOutcome, RunOutcomeId } from "@t3tools/contracts/factoryOrg";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakeOrgRolePolicyPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { makeFakeFPorts } from "../fakes/FakeImprovementPorts.ts";
import { CanaryVersionOverridePort } from "../canary/CanaryVersionOverridePort.ts";
import { DataSplitPort } from "../splits/DataSplitPort.ts";
import { FailureMiningPort } from "../mining/FailureMiningPort.ts";
import { OfflineEvalPort } from "../evaluation/OfflineEvalPort.ts";
import { OutcomeReportPort } from "./OutcomeReportPort.ts";
import { ProposalStorePort } from "../proposals/ProposalStorePort.ts";
import { layer as canaryControllerLayer } from "../canary/CanaryController.ts";
import { runEvaluationMigrations } from "../evaluation/EvaluationMigrations.ts";
import {
  type MatchedCaseOutcome,
  makeLayer as makeOfflineEvaluatorLayer,
} from "../evaluation/OfflineEvaluator.ts";
import {
  layer as outcomeReporterLayer,
  layerWith as outcomeReporterLayerWith,
} from "./OutcomeReporter.ts";
import { makeFakeDatasetCaseEvaluator } from "../fakes/FakeCaseEvaluators.ts";

const PROJECT_MAIN = ProjectId.make("proj-outcome-main");
const PROJECT_CANARY = ProjectId.make("proj-outcome-canary");
const OWNER = SteeringAuthorId.make("owner-1");
const SHA_V1 = "1".repeat(64) as Sha256Hex;
const SHA_V2 = "2".repeat(64) as Sha256Hex;

const makeRunOutcome = (
  runId: string,
  costUsd: number,
  signatures: ReadonlyArray<string>,
  completedAtMs: number,
): AttributableRunOutcome => ({
  outcomeId: RunOutcomeId.make(`out-${runId}`),
  runId: FactoryRunId.make(runId),
  projectId: PROJECT_MAIN,
  requestId: FactoryRequestId.make(`req-${runId}`),
  workflowId: WorkflowDefId.make("wf-default"),
  workflowVersion: 1,
  harnessFamily: "anthropic_claude_code",
  modelId: TrimmedNonEmptyString.make("claude-sonnet-4-5"),
  effortLevel: null,
  verdictCounts: {
    pass: signatures.length === 0 ? 1 : 0,
    fail: signatures.length > 0 ? 1 : 0,
    blocked: 0,
    exception: 0,
  },
  totalCostUsd: costUsd,
  totalDurationMs: 12_000,
  failureSignatures: signatures.map((sig) => TrimmedNonEmptyString.make(sig)),
  completedAtMs,
});

describe("OutcomeReporter (F-10)", () => {
  it.effect(
    "computes and persists PromotionOutcomeReport comparing exact baseline vs promoted canary runs",
    () => {
      const casesByProposal = new Map<ProposalId, ReadonlyArray<MatchedCaseOutcome>>();
      const fakes = makeFakeFPorts();
      fakes.seedRunOutcomes([
        makeRunOutcome("run-base-1", 1.2, ["verifier.timeout.selector_wait"], 1_000),
        makeRunOutcome("run-base-2", 1.4, ["verifier.timeout.selector_wait"], 2_000),
        makeRunOutcome("run-base-3", 1.0, ["verifier.timeout.selector_wait"], 3_000),
      ]);

      const orgPolicy = makeFakeOrgRolePolicyPort();
      orgPolicy.setActorRoles(PROJECT_MAIN, OWNER, ["owner"]);
      orgPolicy.setActorRoles(PROJECT_CANARY, OWNER, ["owner"]);

      const baseLayer = Layer.mergeAll(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        Layer.succeed(FailureMiningPort, fakes.failureMining),
        Layer.succeed(DataSplitPort, fakes.dataSplit),
        Layer.succeed(ProposalStorePort, fakes.proposalStore),
        orgPolicy.layer,
      );
      const evalLayer = Layer.provideMerge(
        makeOfflineEvaluatorLayer(makeFakeDatasetCaseEvaluator(casesByProposal)),
        baseLayer,
      );
      const canaryLayer = Layer.provideMerge(canaryControllerLayer, evalLayer);
      const fullLayer = Layer.provideMerge(outcomeReporterLayer, canaryLayer);

      return Effect.gen(function* () {
        yield* runEvaluationMigrations();

        const mining = yield* FailureMiningPort;
        const dataSplit = yield* DataSplitPort;
        const proposalStore = yield* ProposalStorePort;
        const evaluator = yield* OfflineEvalPort;
        const canary = yield* CanaryVersionOverridePort;
        const reporter = yield* OutcomeReportPort;

        const clusters = yield* mining.clusterFailures(PROJECT_MAIN);
        assert.strictEqual(clusters.length, 1);
        const cluster = clusters[0]!;

        const split = yield* dataSplit.createDisjointSplit({
          projectId: PROJECT_MAIN,
          proposalFormationRunIds: [
            FactoryRunId.make("run-base-1"),
            FactoryRunId.make("run-base-2"),
            FactoryRunId.make("run-base-3"),
          ],
          heldOutEvalRunIds: [
            FactoryRunId.make("run-eval-1"),
            FactoryRunId.make("run-eval-2"),
            FactoryRunId.make("run-eval-3"),
            FactoryRunId.make("run-eval-4"),
            FactoryRunId.make("run-eval-5"),
          ],
          canaryProjectIds: [PROJECT_CANARY],
          nowMs: 4_000,
        });

        const proposal = yield* proposalStore.createProposal({
          projectId: PROJECT_MAIN,
          clusterId: cluster.clusterId,
          splitManifestId: split.splitManifestId,
          targetKind: "prompt_template",
          targetRef: "builder",
          candidatePatchJson: { selectorWaitMs: 3_000 },
          sourceRunIds: [FactoryRunId.make("run-base-1"), FactoryRunId.make("run-base-2")],
          requestedScope: "cross_project_sanitized",
          createdBy: SteeringAuthorId.make("wfadmin-1"),
          nowMs: 5_000,
        });

        casesByProposal.set(proposal.proposalId, [
          {
            caseId: "run-eval-1",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.2,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-eval-2",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.2,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-eval-3",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.85,
          },
          {
            caseId: "run-eval-4",
            baselinePassed: false,
            candidatePassed: false,
            groundTruthPassed: false,
            baselineCostUsd: 1.1,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-eval-5",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.85,
          },
        ]);

        const evalReport = yield* evaluator.evaluateProposal({
          proposalId: proposal.proposalId,
          nowMs: 6_000,
        });
        assert.strictEqual(evalReport.verdict, "pass");

        yield* canary.recordOwnerDecision({
          projectId: PROJECT_MAIN,
          proposalId: proposal.proposalId,
          evalId: evalReport.evalId,
          ownerId: OWNER,
          decision: "approve",
          allowedScope: "cross_project_sanitized",
          rationale: "Verified held-out eval",
          nowMs: 7_000,
        });

        const rollout = yield* canary.startCanary({
          projectId: PROJECT_MAIN,
          proposalId: proposal.proposalId,
          canaryProjectId: PROJECT_CANARY,
          rollbackPointer: {
            targetKind: "prompt_template",
            targetRef: TrimmedNonEmptyString.make("builder"),
            previousVersion: 1,
            previousContentSha256: SHA_V1,
          },
          candidateVersion: 2,
          candidateContentSha256: SHA_V2,
          actorId: OWNER,
          nowMs: 8_000,
        });

        // Record 4 clean canary runs (1 recurrence, 1 false failure, 0 false passes).
        yield* canary.recordCanaryVerdict({
          rolloutId: rollout.rolloutId,
          runId: FactoryRunId.make("run-can-1"),
          isFalsePass: false,
          isFalseFailure: false,
          costUsd: 0.8,
          failureSignatureRecurred: false,
          nowMs: 9_000,
        });
        yield* canary.recordCanaryVerdict({
          rolloutId: rollout.rolloutId,
          runId: FactoryRunId.make("run-can-2"),
          isFalsePass: false,
          isFalseFailure: false,
          costUsd: 1.0,
          failureSignatureRecurred: false,
          nowMs: 10_000,
        });
        yield* canary.recordCanaryVerdict({
          rolloutId: rollout.rolloutId,
          runId: FactoryRunId.make("run-can-3"),
          isFalsePass: false,
          isFalseFailure: true,
          costUsd: 0.9,
          failureSignatureRecurred: true,
          nowMs: 11_000,
        });
        yield* canary.recordCanaryVerdict({
          rolloutId: rollout.rolloutId,
          runId: FactoryRunId.make("run-can-4"),
          isFalsePass: false,
          isFalseFailure: false,
          costUsd: 0.9,
          failureSignatureRecurred: false,
          nowMs: 12_000,
        });

        const report = yield* reporter.generateReport({
          proposalId: proposal.proposalId,
          rolloutId: rollout.rolloutId,
          nowMs: 13_000,
        });

        assert.strictEqual(report.baselineRunCount, 3);
        assert.strictEqual(report.promotedRunCount, 4);
        assert.strictEqual(report.baselineRecurrenceRate, 1);
        assert.strictEqual(report.promotedRecurrenceRate, 0.25);
        assert.strictEqual(report.baselineFalsePasses, 0);
        assert.strictEqual(report.promotedFalsePasses, 0);
        assert.strictEqual(report.baselineFalseFailures, 2);
        assert.strictEqual(report.promotedFalseFailures, 1);
        assert.closeTo(report.baselineMeanCostUsd, 1.2, 0.0001);
        assert.closeTo(report.promotedMeanCostUsd, 0.9, 0.0001);

        const loadedById = yield* reporter.getReport(report.reportId);
        assert.isTrue(Option.isSome(loadedById));
        assert.deepStrictEqual(Option.getOrThrow(loadedById), report);

        const loadedByRollout = yield* reporter.getReportByRollout(
          proposal.proposalId,
          rollout.rolloutId,
        );
        assert.isTrue(Option.isSome(loadedByRollout));
        assert.deepStrictEqual(Option.getOrThrow(loadedByRollout), report);
        // A missing verdict must not replace the last complete report with partial metrics.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          DELETE FROM factory_canary_verdicts
          WHERE rollout_id = ${rollout.rolloutId} AND run_id = 'run-can-3'
        `;
        const incomplete = yield* Effect.flip(
          reporter.generateReport({
            proposalId: proposal.proposalId,
            rolloutId: rollout.rolloutId,
            nowMs: 14_000,
          }),
        );
        assert.strictEqual(incomplete.reason, "store");
        assert.include(incomplete.message, "3 of 4");
        assert.deepStrictEqual(
          yield* reporter.getReportByRollout(proposal.proposalId, rollout.rolloutId),
          loadedByRollout,
        );
        assert.isDefined(outcomeReporterLayerWith);
      }).pipe(Effect.provide(fullLayer));
    },
  );
});
