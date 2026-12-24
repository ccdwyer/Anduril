import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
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

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { makeFakeOrgRolePolicyPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { makeFakeFPorts } from "../fakes/FakeImprovementPorts.ts";
import { CanaryVersionOverridePort } from "../canary/CanaryVersionOverridePort.ts";
import { DataSplitPort } from "../splits/DataSplitPort.ts";
import { FailureMiningPort } from "../mining/FailureMiningPort.ts";
import { ProposalStorePort } from "../proposals/ProposalStorePort.ts";
import { layer as canaryControllerLayer } from "../canary/CanaryController.ts";
import { runEvaluationMigrations } from "../evaluation/EvaluationMigrations.ts";
import {
  type MatchedCaseOutcome,
  makeLayer as makeOfflineEvaluatorLayer,
} from "../evaluation/OfflineEvaluator.ts";
import {
  ImprovementRpc,
  layer as improvementRpcLayer,
  layerWith as improvementRpcLayerWith,
  makeImprovementRpcHandlers,
} from "./ImprovementRpc.ts";
import { layer as outcomeReporterLayer } from "./OutcomeReporter.ts";
import { makeFakeDatasetCaseEvaluator } from "../fakes/FakeCaseEvaluators.ts";

const PROJECT_MAIN = ProjectId.make("proj-rpc-main");
const PROJECT_CANARY = ProjectId.make("proj-rpc-canary");
const OWNER_SUBJECT = "owner-rpc-1";
const AUTHOR_SUBJECT = "wfadmin-rpc-1";
const CANARY_OWNER_SUBJECT = "canary-owner-rpc-1";
const OWNER_SESSION = { subject: OWNER_SUBJECT, scopes: [AuthOrchestrationReadScope] };
const AUTHOR_SESSION = { subject: AUTHOR_SUBJECT, scopes: [AuthOrchestrationReadScope] };
const CANARY_OWNER_SESSION = {
  subject: CANARY_OWNER_SUBJECT,
  scopes: [AuthOrchestrationReadScope],
};
const MCP_SESSION = { subject: MCP_CLIENT_SUBJECT, scopes: [AuthOrchestrationReadScope] };
const SHA_V1 = "a".repeat(64) as Sha256Hex;

const makeOutcome = (
  runId: string,
  signature: string,
  completedAtMs: number,
): AttributableRunOutcome => ({
  outcomeId: RunOutcomeId.make(`out-${runId}`),
  runId: FactoryRunId.make(runId),
  projectId: PROJECT_MAIN,
  requestId: FactoryRequestId.make(`req-${runId}`),
  workflowId: WorkflowDefId.make("wf-rpc"),
  workflowVersion: 1,
  harnessFamily: "openai_codex",
  modelId: TrimmedNonEmptyString.make("gpt-5-codex"),
  effortLevel: null,
  verdictCounts: { pass: 0, fail: 1, blocked: 0, exception: 0 },
  totalCostUsd: 1.0,
  totalDurationMs: 10_000,
  failureSignatures: [TrimmedNonEmptyString.make(signature)],
  completedAtMs,
});

describe("ImprovementRpc (F-4..F-10 WS RPC handlers)", () => {
  it.effect(
    "drives all 9 factory.improvement.* RPC methods end-to-end across live Builder 3 SQLite layers and rejects MCP tokens",
    () => {
      const casesByProposal = new Map<ProposalId, ReadonlyArray<MatchedCaseOutcome>>();
      const fakes = makeFakeFPorts();
      fakes.seedRunOutcomes([
        makeOutcome("run-rpc-1", "builder.patch.import_cycle", 1_000),
        makeOutcome("run-rpc-2", "builder.patch.import_cycle", 2_000),
      ]);

      const orgPolicy = makeFakeOrgRolePolicyPort();
      orgPolicy.setActorRoles(PROJECT_MAIN, SteeringAuthorId.make(OWNER_SUBJECT), ["owner"]);
      orgPolicy.setActorRoles(PROJECT_MAIN, SteeringAuthorId.make(AUTHOR_SUBJECT), [
        "workflow_admin",
      ]);
      orgPolicy.setActorRoles(PROJECT_CANARY, SteeringAuthorId.make(OWNER_SUBJECT), ["owner"]);
      orgPolicy.setActorRoles(PROJECT_CANARY, SteeringAuthorId.make(CANARY_OWNER_SUBJECT), [
        "owner",
      ]);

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
      const outcomeLayer = Layer.provideMerge(outcomeReporterLayer, canaryLayer);
      const fullLayer = Layer.provideMerge(improvementRpcLayer, outcomeLayer);

      return Effect.gen(function* () {
        yield* runEvaluationMigrations();
        const mining = yield* FailureMiningPort;
        const canary = yield* CanaryVersionOverridePort;
        const rpc = yield* ImprovementRpc;

        // MCP tokens are unconditionally refused.
        const mcpErr = yield* Effect.flip(
          rpc.listFailureClusters({ projectId: PROJECT_MAIN }, MCP_SESSION),
        );
        assert.strictEqual(mcpErr.reason, "not_permitted");

        // 1 & 2: listFailureClusters auto-clusters outcomes on demand (R2-S4-05) + getClusterRuns
        void mining;
        const listed = yield* rpc.listFailureClusters({ projectId: PROJECT_MAIN }, OWNER_SESSION);
        assert.strictEqual(listed.clusters.length, 1);
        const cluster = listed.clusters[0]!;

        const clusterRuns = yield* rpc.getClusterRuns(
          { projectId: PROJECT_MAIN, clusterId: cluster.clusterId },
          OWNER_SESSION,
        );
        assert.strictEqual(clusterRuns.runs.length, 2);

        const authorSplit = yield* Effect.flip(
          rpc.createDataSplit(
            {
              projectId: PROJECT_MAIN,
              proposalFormationRunIds: [FactoryRunId.make("run-rpc-1")],
              heldOutEvalRunIds: [FactoryRunId.make("run-rpc-2")],
              canaryProjectIds: [PROJECT_CANARY],
            },
            AUTHOR_SESSION,
          ),
        );
        assert.strictEqual(authorSplit.reason, "not_permitted");

        // 3: createDataSplit
        const splitResult = yield* rpc.createDataSplit(
          {
            projectId: PROJECT_MAIN,
            proposalFormationRunIds: [
              FactoryRunId.make("run-rpc-1"),
              FactoryRunId.make("run-rpc-2"),
            ],
            heldOutEvalRunIds: [
              FactoryRunId.make("run-eval-1"),
              FactoryRunId.make("run-eval-2"),
              FactoryRunId.make("run-eval-3"),
              FactoryRunId.make("run-eval-4"),
              FactoryRunId.make("run-eval-5"),
            ],
            canaryProjectIds: [PROJECT_CANARY],
          },
          OWNER_SESSION,
        );
        assert.strictEqual(splitResult.manifest.canaryProjectIds[0], PROJECT_CANARY);

        // 4: createProposal (authored by distinct workflow_admin so independent owner approval succeeds)
        const proposalResult = yield* rpc.createProposal(
          {
            projectId: PROJECT_MAIN,
            clusterId: cluster.clusterId,
            splitManifestId: splitResult.manifest.splitManifestId,
            targetKind: "prompt_template",
            targetRef: TrimmedNonEmptyString.make("builder"),
            title: TrimmedNonEmptyString.make("Avoid circular imports in builder patches"),
            candidatePatchJson: { checkCycles: true },
            sourceRunIds: [FactoryRunId.make("run-rpc-1")],
            requestedScope: "cross_project_sanitized",
          },
          AUTHOR_SESSION,
        );
        const proposal = proposalResult.proposal;

        // 5: runOfflineEval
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
          {
            caseId: "run-eval-3",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-eval-4",
            baselinePassed: false,
            candidatePassed: false,
            groundTruthPassed: false,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-eval-5",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
        ]);
        const evalResult = yield* rpc.runOfflineEval(
          { projectId: PROJECT_MAIN, proposalId: proposal.proposalId },
          OWNER_SESSION,
        );
        assert.strictEqual(evalResult.report.verdict, "pass");
        assert.deepStrictEqual(evalResult.report.caseDiffs, []);

        // 6: recordOwnerDecision
        const decisionResult = yield* rpc.recordOwnerDecision(
          {
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            evalId: evalResult.report.evalId,
            decision: "approve",
            allowedScope: "cross_project_sanitized",
            rationale: TrimmedNonEmptyString.make("Passing held-out eval with 0 false passes"),
          },
          OWNER_SESSION,
        );
        assert.strictEqual(decisionResult.ownerDecision.decision, "approve");

        // 7: startCanary (defaults candidateVersion & candidateContentSha256 when omitted)
        const canaryResult = yield* rpc.startCanary(
          {
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            canaryProjectId: PROJECT_CANARY,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("builder"),
              previousVersion: 1,
              previousContentSha256: SHA_V1,
            },
          },
          OWNER_SESSION,
        );
        assert.strictEqual(canaryResult.rollout.status, "active");
        assert.strictEqual(canaryResult.rollout.candidateVersion, 2);

        // S4-18: Read outcome report while rollout is active (0 runs), then record 2 verdicts, and confirm report regenerates!
        const activeReportAt0 = yield* rpc.getOutcomeReport(
          {
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            rolloutId: canaryResult.rollout.rolloutId,
          },
          OWNER_SESSION,
        );
        assert.strictEqual(activeReportAt0.report.promotedRunCount, 0);

        // R2-S4-19: Repeated reads at unchanged verdict count return cached report without inserting new rows!
        const activeReportAt0Cached = yield* rpc.getOutcomeReport(
          {
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            rolloutId: canaryResult.rollout.rolloutId,
          },
          OWNER_SESSION,
        );
        assert.strictEqual(activeReportAt0Cached.report.reportId, activeReportAt0.report.reportId);

        // Record 2 canary verdicts before manual rollback & outcome report
        yield* canary.recordCanaryVerdict({
          rolloutId: canaryResult.rollout.rolloutId,
          runId: FactoryRunId.make("run-can-1"),
          isFalsePass: false,
          costUsd: 0.85,
          failureSignatureRecurred: false,
        });
        yield* canary.recordCanaryVerdict({
          rolloutId: canaryResult.rollout.rolloutId,
          runId: FactoryRunId.make("run-can-2"),
          isFalsePass: false,
          costUsd: 0.95,
          failureSignatureRecurred: false,
        });

        const activeReportAt2 = yield* rpc.getOutcomeReport(
          {
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            rolloutId: canaryResult.rollout.rolloutId,
          },
          OWNER_SESSION,
        );
        assert.strictEqual(activeReportAt2.report.promotedRunCount, 2);

        // 8: rollbackCanary (R2-S4-23: rejects unrelated projectId; canary-project owner can roll back!)
        const unrelatedProjectId = ProjectId.make("proj-rpc-unrelated");
        orgPolicy.setActorRoles(unrelatedProjectId, SteeringAuthorId.make(OWNER_SUBJECT), [
          "owner",
        ]);
        const wrongProjectRollbackErr = yield* Effect.flip(
          rpc.rollbackCanary(
            {
              projectId: unrelatedProjectId,
              rolloutId: canaryResult.rollout.rolloutId,
              reason: TrimmedNonEmptyString.make("Wrong project attempt"),
            },
            OWNER_SESSION,
          ),
        );
        assert.strictEqual(wrongProjectRollbackErr.reason, "not_found");

        const rollbackResult = yield* rpc.rollbackCanary(
          {
            projectId: PROJECT_CANARY,
            rolloutId: canaryResult.rollout.rolloutId,
            reason: TrimmedNonEmptyString.make("Completing controlled rollback drill"),
          },
          CANARY_OWNER_SESSION,
        );
        assert.strictEqual(rollbackResult.rollout.status, "manual_rolled_back");
        assert.isDefined(improvementRpcLayerWith);

        // 9: getOutcomeReport (frozen once terminal and matching rollout runCount)
        const outcomeResult = yield* rpc.getOutcomeReport(
          {
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            rolloutId: canaryResult.rollout.rolloutId,
          },
          OWNER_SESSION,
        );
        assert.strictEqual(outcomeResult.report.baselineRunCount, 2);
        assert.strictEqual(outcomeResult.report.promotedRunCount, 2);
        assert.strictEqual(outcomeResult.report.promotedRecurrenceRate, 0);

        const secondFetch = yield* rpc.getOutcomeReport(
          {
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            rolloutId: canaryResult.rollout.rolloutId,
          },
          OWNER_SESSION,
        );
        assert.strictEqual(secondFetch.report.reportId, outcomeResult.report.reportId);

        // S4-04: Principal with NO role on PROJECT_MAIN gets not_permitted from ALL 9 RPC methods!
        const outsiderSession = {
          subject: "outsider-no-role",
          scopes: [AuthOrchestrationReadScope],
        };
        const outsiderExits = [
          yield* Effect.flip(rpc.listFailureClusters({ projectId: PROJECT_MAIN }, outsiderSession)),
          yield* Effect.flip(
            rpc.getClusterRuns(
              { projectId: PROJECT_MAIN, clusterId: cluster.clusterId },
              outsiderSession,
            ),
          ),
          yield* Effect.flip(
            rpc.createDataSplit(
              {
                projectId: PROJECT_MAIN,
                proposalFormationRunIds: [FactoryRunId.make("run-x1")],
                heldOutEvalRunIds: [FactoryRunId.make("run-x2")],
                canaryProjectIds: [PROJECT_CANARY],
              },
              outsiderSession,
            ),
          ),
          yield* Effect.flip(
            rpc.createProposal(
              {
                projectId: PROJECT_MAIN,
                clusterId: cluster.clusterId,
                splitManifestId: splitResult.manifest.splitManifestId,
                targetKind: "prompt_template",
                targetRef: TrimmedNonEmptyString.make("builder"),
                candidatePatchJson: { ok: true },
                sourceRunIds: [FactoryRunId.make("run-rpc-1")],
                requestedScope: "single_project",
              },
              outsiderSession,
            ),
          ),
          yield* Effect.flip(
            rpc.runOfflineEval(
              { projectId: PROJECT_MAIN, proposalId: proposal.proposalId },
              outsiderSession,
            ),
          ),
          yield* Effect.flip(
            rpc.recordOwnerDecision(
              {
                projectId: PROJECT_MAIN,
                proposalId: proposal.proposalId,
                evalId: evalResult.report.evalId,
                decision: "approve",
                allowedScope: "single_project",
                rationale: TrimmedNonEmptyString.make("Unauthorized"),
              },
              outsiderSession,
            ),
          ),
          yield* Effect.flip(
            rpc.startCanary(
              {
                projectId: PROJECT_MAIN,
                proposalId: proposal.proposalId,
                canaryProjectId: PROJECT_CANARY,
                rollbackPointer: {
                  targetKind: "prompt_template",
                  targetRef: TrimmedNonEmptyString.make("builder"),
                  previousVersion: 1,
                  previousContentSha256: SHA_V1,
                },
              },
              outsiderSession,
            ),
          ),
          yield* Effect.flip(
            rpc.rollbackCanary(
              {
                projectId: PROJECT_MAIN,
                rolloutId: canaryResult.rollout.rolloutId,
                reason: TrimmedNonEmptyString.make("Unauthorized rollback"),
              },
              outsiderSession,
            ),
          ),
          yield* Effect.flip(
            rpc.getOutcomeReport(
              {
                projectId: PROJECT_MAIN,
                proposalId: proposal.proposalId,
                rolloutId: canaryResult.rollout.rolloutId,
              },
              outsiderSession,
            ),
          ),
        ];
        for (const err of outsiderExits) {
          assert.strictEqual(err.reason, "not_permitted");
        }

        // S4-03: Passing minRequiredCases: 1 with only 2 held-out outcomes still returns inconclusive!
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
        const clampedEval = yield* rpc.runOfflineEval(
          { projectId: PROJECT_MAIN, proposalId: proposal.proposalId, minRequiredCases: 1 },
          OWNER_SESSION,
        );
        assert.strictEqual(clampedEval.report.verdict, "inconclusive");
        assert.isAtLeast(clampedEval.report.minRequiredCases, 5);

        assert.isDefined(makeImprovementRpcHandlers);
      }).pipe(Effect.provide(fullLayer));
    },
  );
});
