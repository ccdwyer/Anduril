import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ProjectId, ThreadId } from "./baseSchemas.ts";
import { FactoryIntentRevision, FactoryRunId } from "./factory.ts";
import {
  CanaryRolloutId,
  CanaryRolloutState,
  DataSplitRole,
  FACTORY_IMPROVEMENT_WS_METHODS,
  FailureClusterId,
  FailureClusterView,
  ImprovementProposal,
  OfflineEvalId,
  OfflineEvalReport,
  OfflineEvalVerdict,
  OutcomeReportId,
  OwnerDecisionRecord,
  PromotionOutcomeReport,
  PromotionScope,
  ProposalId,
  ProposalTargetKind,
  RollbackPointer,
  SplitManifestId,
  SplitManifestView,
} from "./factoryImprovement.ts";
import {
  DecisionConflictPair,
  DecisionRetrievalResult,
  FACTORY_MEMORY_WS_METHODS,
  MemoryProtectionLevel,
  ScopedDecisionItem,
} from "./factoryMemory.ts";
import { SteeringAuthorId, SteeringDecisionId } from "./factorySteering.ts";
import { WsRpcGroup } from "./rpc.ts";

const decodeDecisionItem = Schema.decodeUnknownExit(ScopedDecisionItem);
const decodeConflictPair = Schema.decodeUnknownExit(DecisionConflictPair);
const decodeRetrievalResult = Schema.decodeUnknownExit(DecisionRetrievalResult);
const decodeFailureCluster = Schema.decodeUnknownExit(FailureClusterView);
const decodeSplitManifest = Schema.decodeUnknownExit(SplitManifestView);
const decodeProposal = Schema.decodeUnknownExit(ImprovementProposal);
const decodeOfflineEval = Schema.decodeUnknownExit(OfflineEvalReport);
const decodeOwnerDecision = Schema.decodeUnknownExit(OwnerDecisionRecord);
const decodeRollbackPointer = Schema.decodeUnknownExit(RollbackPointer);
const decodeCanaryState = Schema.decodeUnknownExit(CanaryRolloutState);
const decodeOutcomeReport = Schema.decodeUnknownExit(PromotionOutcomeReport);

const isProtectionLevel = Schema.is(MemoryProtectionLevel);
const isDataSplitRole = Schema.is(DataSplitRole);
const isTargetKind = Schema.is(ProposalTargetKind);
const isPromotionScope = Schema.is(PromotionScope);
const isOfflineEvalVerdict = Schema.is(OfflineEvalVerdict);

describe("Milestone F contracts", () => {
  it("validates Milestone F enum literals", () => {
    expect(isProtectionLevel("project_standard")).toBe(true);
    expect(isProtectionLevel("project_restricted")).toBe(true);
    expect(isProtectionLevel("org_public")).toBe(false);

    expect(isDataSplitRole("proposal_formation")).toBe(true);
    expect(isDataSplitRole("held_out_eval")).toBe(true);
    expect(isDataSplitRole("canary_project")).toBe(true);
    expect(isDataSplitRole("mixed")).toBe(false);

    expect(isTargetKind("prompt_template")).toBe(true);
    expect(isTargetKind("workflow_default")).toBe(true);
    expect(isTargetKind("verifier_fixture")).toBe(true);
    expect(isTargetKind("verifier_evaluator")).toBe(false);

    expect(isPromotionScope("single_project")).toBe(true);
    expect(isPromotionScope("cross_project_sanitized")).toBe(true);
    expect(isPromotionScope("cross_project_raw")).toBe(false);

    expect(isOfflineEvalVerdict("pass")).toBe(true);
    expect(isOfflineEvalVerdict("fail_false_pass_increase")).toBe(true);
    expect(isOfflineEvalVerdict("fail_regression")).toBe(true);
    expect(isOfflineEvalVerdict("inconclusive")).toBe(true);
    expect(isOfflineEvalVerdict("invalid")).toBe(true);
    expect(isOfflineEvalVerdict("override_pass")).toBe(false);
  });

  it("decodes scoped memory decisions, dual conflict pairs, and retrieval results", () => {
    const decisionA = {
      decisionId: SteeringDecisionId.make("dec-1"),
      projectId: ProjectId.make("proj-alpha"),
      ownerId: SteeringAuthorId.make("pm:alice"),
      rationale: "Keep snackbar aria-live polite for mobile screen readers.",
      alternativesConsidered: ["assertive banner", "modal dialog"],
      scopeKeys: ["ui.snackbar", "a11y"],
      sourceThreadId: ThreadId.make("thread-1"),
      intentRevision: FactoryIntentRevision.make(2),
      protectionLevel: "project_standard" as const,
      state: "current" as const,
      supersededBy: null,
      conflictGroupKey: "snackbar.dismissal",
      decidedAtMs: 1_700_000_001_000,
    };
    const decisionB = {
      ...decisionA,
      decisionId: SteeringDecisionId.make("dec-2"),
      rationale: "Require explicit dismiss button on warning snackbars.",
      protectionLevel: "project_restricted" as const,
      decidedAtMs: 1_700_000_002_000,
    };

    expect(Exit.isSuccess(decodeDecisionItem(decisionA))).toBe(true);
    expect(Exit.isSuccess(decodeDecisionItem(decisionB))).toBe(true);

    const conflict = {
      conflictGroupKey: "snackbar.dismissal",
      scopeSummary: "ui.snackbar, a11y",
      competingDecisions: [decisionA, decisionB],
    };
    expect(Exit.isSuccess(decodeConflictPair(conflict))).toBe(true);

    expect(
      Exit.isSuccess(
        decodeRetrievalResult({
          projectId: ProjectId.make("proj-alpha"),
          currentDecisions: [decisionA, decisionB],
          conflicts: [conflict],
          retrievalEnabled: true,
        }),
      ),
    ).toBe(true);
  });

  it("decodes failure clusters, 3-way splits, sanitized proposals, evals, canaries, and outcome reports", () => {
    const sha1 = "a".repeat(64);
    const sha2 = "b".repeat(64);
    const projectId = ProjectId.make("proj-alpha");
    const canaryProjectId = ProjectId.make("proj-canary");
    const clusterId = FailureClusterId.make("cluster-1");
    const splitManifestId = SplitManifestId.make("split-1");
    const proposalId = ProposalId.make("prop-1");
    const evalId = OfflineEvalId.make("eval-1");
    const rolloutId = CanaryRolloutId.make("canary-1");
    const reportId = OutcomeReportId.make("report-1");
    const run1 = FactoryRunId.make("run-1");
    const run2 = FactoryRunId.make("run-2");

    expect(
      Exit.isSuccess(
        decodeFailureCluster({
          clusterId,
          projectId,
          signature: "verifier.a11y.snackbar_missing_label",
          normalizedCategory: "verifier.a11y",
          runCount: 2,
          sourceRunIds: [run1, run2],
          sampleSummary: "Snackbar missing accessible label on two pilot runs",
          firstSeenAtMs: 1_700_000_000_000,
          lastSeenAtMs: 1_700_000_010_000,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeSplitManifest({
          splitManifestId,
          projectId,
          proposalFormationRunIds: [run1],
          proposalFormationFixtureIds: ["fix-form-1"],
          heldOutEvalRunIds: [run2],
          heldOutEvalFixtureIds: ["fix-held-1"],
          canaryProjectIds: [canaryProjectId],
          members: [
            { entityKind: "run", entityId: "run-1", role: "proposal_formation" },
            { entityKind: "fixture", entityId: "fix-form-1", role: "proposal_formation" },
            { entityKind: "run", entityId: "run-2", role: "held_out_eval" },
            { entityKind: "fixture", entityId: "fix-held-1", role: "held_out_eval" },
            { entityKind: "project", entityId: "proj-canary", role: "canary_project" },
          ],
          manifestSha256: sha1,
          createdAtMs: 1_700_000_020_000,
        }),
      ),
    ).toBe(true);

    const proposal = {
      proposalId,
      projectId,
      clusterId,
      splitManifestId,
      targetKind: "prompt_template" as const,
      targetRef: "refiner",
      title: "Remind refiner to specify snackbar aria-label criterion",
      candidatePatchJson: { appendSection: "Always specify aria-label for toast/snackbar UI." },
      sourceRunIds: [run1],
      requestedScope: "single_project" as const,
      sanitizationVerified: true as const,
      sanitizationDigestSha256: sha2,
      createdBy: SteeringAuthorId.make("operator:bob"),
      createdAtMs: 1_700_000_030_000,
    };
    expect(Exit.isSuccess(decodeProposal(proposal))).toBe(true);
    // sanitizationVerified must strictly be literal `true`.
    expect(Exit.isFailure(decodeProposal({ ...proposal, sanitizationVerified: false }))).toBe(true);

    expect(
      Exit.isSuccess(
        decodeOfflineEval({
          evalId,
          proposalId,
          splitManifestId,
          matchedCaseCount: 6,
          minRequiredCases: 5,
          baselineFalsePasses: 1,
          candidateFalsePasses: 0,
          baselineFalseFailures: 2,
          candidateFalseFailures: 1,
          baselineMedianCostUsd: 1.5,
          candidateMedianCostUsd: 1.4,
          verdict: "pass",
          caseDiffs: [
            {
              caseId: "fix-held-1",
              baselinePassed: false,
              candidatePassed: true,
              groundTruthPassed: true,
              baselineFalsePass: false,
              candidateFalsePass: false,
              baselineFalseFailure: true,
              candidateFalseFailure: false,
              baselineCostUsd: 1.5,
              candidateCostUsd: 1.4,
            },
          ],
          completedAtMs: 1_700_000_040_000,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeOwnerDecision({
          proposalId,
          evalId,
          ownerId: SteeringAuthorId.make("owner:carol"),
          decision: "approve",
          allowedScope: "single_project",
          rationale: "Zero false passes on held-out cases; approve single-project canary.",
          decidedAtMs: 1_700_000_050_000,
        }),
      ),
    ).toBe(true);

    const rollbackPointer = {
      targetKind: "prompt_template" as const,
      targetRef: "refiner",
      previousVersion: 1,
      previousContentSha256: sha1,
    };
    expect(Exit.isSuccess(decodeRollbackPointer(rollbackPointer))).toBe(true);

    expect(
      Exit.isSuccess(
        decodeCanaryState({
          rolloutId,
          proposalId,
          canaryProjectId,
          status: "active",
          rollbackPointer,
          candidateVersion: 2,
          candidateContentSha256: sha2,
          falsePassCount: 0,
          runCount: 3,
          startedAtMs: 1_700_000_060_000,
          endedAtMs: null,
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeOutcomeReport({
          reportId,
          proposalId,
          rolloutId,
          baselineRunCount: 12,
          promotedRunCount: 8,
          baselineRecurrenceRate: 0.42,
          promotedRecurrenceRate: 0.125,
          baselineFalsePasses: 1,
          promotedFalsePasses: 0,
          baselineFalseFailures: 3,
          promotedFalseFailures: 1,
          baselineMeanCostUsd: 1.65,
          promotedMeanCostUsd: 1.48,
          generatedAtMs: 1_700_000_070_000,
        }),
      ),
    ).toBe(true);
  });

  it("registers all 16 Milestone F RPC methods in WsRpcGroup", () => {
    const fMethods = [
      ...Object.values(FACTORY_MEMORY_WS_METHODS),
      ...Object.values(FACTORY_IMPROVEMENT_WS_METHODS),
    ];
    expect(fMethods).toHaveLength(16);
    const registered = new Set(WsRpcGroup.requests.keys());
    for (const method of fMethods) {
      expect(registered.has(method)).toBe(true);
    }
  });
});
