import "../../index.css";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  CanaryRolloutId,
  type CanaryRolloutState,
  FailureClusterId,
  type FailureClusterView,
  type ImprovementProposal,
  OfflineEvalId,
  type OfflineEvalReport,
  OutcomeReportId,
  type PromotionOutcomeReport,
  ProposalId,
  SplitManifestId,
} from "@t3tools/contracts/factoryImprovement";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ImprovementDashboardPanel } from "./ImprovementDashboardPanel";
import {
  createImprovementDataSplit,
  createImprovementProposal,
  factoryImprovementEnvironment,
  recordImprovementOwnerDecision,
  rollbackImprovementCanary,
  runImprovementOfflineEval,
  startImprovementCanary,
} from "./improvementRpc";

const PROJECT_MAIN = ProjectId.make("project-alpha");
const PROJECT_CANARY = ProjectId.make("project-canary");
const CLUSTER_ID = FailureClusterId.make("cluster-timeout-1");
const PROPOSAL_ID = ProposalId.make("proposal-1");
const EVAL_ID = OfflineEvalId.make("eval-1");
const ROLLOUT_ID = CanaryRolloutId.make("canary-1");
const SHA_V1 = "a".repeat(64) as Sha256Hex;
const SHA_V2 = "b".repeat(64) as Sha256Hex;

const CLUSTERS: ReadonlyArray<FailureClusterView> = [
  {
    clusterId: CLUSTER_ID,
    projectId: PROJECT_MAIN,
    signature: TrimmedNonEmptyString.make("verifier.timeout.selector_wait"),
    normalizedCategory: TrimmedNonEmptyString.make("verifier.timeout"),
    runCount: 4,
    sourceRunIds: [
      FactoryRunId.make("run-1"),
      FactoryRunId.make("run-2"),
      FactoryRunId.make("run-3"),
      FactoryRunId.make("run-4"),
    ],
    sampleSummary: "Timed out waiting for interactive locator across 4 runs.",
    firstSeenAtMs: 1_000,
    lastSeenAtMs: 4_000,
  },
];

const PROPOSAL: ImprovementProposal = {
  proposalId: PROPOSAL_ID,
  projectId: PROJECT_MAIN,
  clusterId: CLUSTER_ID,
  splitManifestId: SplitManifestId.make("split-1"),
  targetKind: "prompt_template",
  targetRef: TrimmedNonEmptyString.make("verifier"),
  title: TrimmedNonEmptyString.make("Use explicit locator wait strategy"),
  candidatePatchJson: { waitStrategy: "explicit_locator" },
  sourceRunIds: [FactoryRunId.make("run-1"), FactoryRunId.make("run-2")],
  requestedScope: "cross_project_sanitized",
  sanitizationVerified: true,
  createdBy: SteeringAuthorId.make("owner-alpha"),
  createdAtMs: 5_000,
};

const PASS_EVAL: OfflineEvalReport = {
  evalId: EVAL_ID,
  proposalId: PROPOSAL_ID,
  splitManifestId: SplitManifestId.make("split-1"),
  matchedCaseCount: 6,
  minRequiredCases: 5,
  baselineFalsePasses: 0,
  candidateFalsePasses: 0,
  baselineFalseFailures: 2,
  candidateFalseFailures: 0,
  baselineMedianCostUsd: 1.2,
  candidateMedianCostUsd: 0.95,
  verdict: "pass",
  caseDiffs: [],
  completedAtMs: 6_000,
};

const ACTIVE_ROLLOUT: CanaryRolloutState = {
  rolloutId: ROLLOUT_ID,
  proposalId: PROPOSAL_ID,
  canaryProjectId: PROJECT_CANARY,
  status: "active",
  rollbackPointer: {
    targetKind: "prompt_template",
    targetRef: TrimmedNonEmptyString.make("verifier"),
    previousVersion: 1,
    previousContentSha256: SHA_V1,
  },
  candidateVersion: 2,
  candidateContentSha256: SHA_V2,
  falsePassCount: 0,
  runCount: 3,
  rollbackReason: null,
  startedAtMs: 7_000,
  endedAtMs: null,
};

const OUTCOME_REPORT: PromotionOutcomeReport = {
  reportId: OutcomeReportId.make("outcome-1"),
  proposalId: PROPOSAL_ID,
  rolloutId: ROLLOUT_ID,
  baselineRunCount: 4,
  promotedRunCount: 3,
  baselineRecurrenceRate: 0.75,
  promotedRecurrenceRate: 0.0,
  baselineFalsePasses: 0,
  promotedFalsePasses: 0,
  baselineFalseFailures: 2,
  promotedFalseFailures: 0,
  baselineMeanCostUsd: 1.2,
  promotedMeanCostUsd: 0.92,
  generatedAtMs: 9_000,
};

describe("ImprovementDashboardPanel (F-4..F-10)", () => {
  it("renders all 5 governance sections and submits owner approval with scope plus manual canary rollback", async () => {
    const onRecordOwnerDecision = vi.fn().mockResolvedValue({
      proposalId: PROPOSAL_ID,
      evalId: EVAL_ID,
      decision: "approve",
      allowedScope: "single_project",
      rationale: "Verified 0 false passes on held-out eval",
      ownerId: "independent-owner",
      decidedAtMs: 7000,
    });
    const onRollbackCanary = vi
      .fn()
      .mockResolvedValue({ ...ACTIVE_ROLLOUT, status: "manual_rolled_back", endedAtMs: 9000 });

    await using screen = await render(
      <ImprovementDashboardPanel
        projectId={PROJECT_MAIN}
        clusters={CLUSTERS}
        proposal={PROPOSAL}
        evalReport={PASS_EVAL}
        rollout={ACTIVE_ROLLOUT}
        outcomeReport={OUTCOME_REPORT}
        canApprove={true}
        canRollback={true}
        onRecordOwnerDecision={onRecordOwnerDecision}
        onRollbackCanary={onRollbackCanary}
      />,
    );

    await expect.element(screen.getByTestId("improvement-dashboard-panel")).toBeVisible();
    await expect
      .element(screen.getByTestId(`improvement-cluster-runs-${CLUSTER_ID}`))
      .toHaveTextContent("4 runs");
    await expect
      .element(screen.getByTestId("improvement-eval-verdict-badge"))
      .toHaveAttribute("data-verdict", "pass");
    await expect
      .element(screen.getByTestId("canary-rollback-pointer"))
      .toHaveTextContent("prompt_template:verifier@v1");
    await expect.element(screen.getByTestId("outcome-baseline-run-count")).toHaveTextContent("4");
    await expect.element(screen.getByTestId("outcome-promoted-run-count")).toHaveTextContent("3");

    // Submit typed owner approval with explicit scope.
    await expect
      .element(screen.getByTestId("improvement-scope-select"))
      .toHaveValue("single_project");
    await expect.element(screen.getByText("Use explicit locator wait strategy")).toBeVisible();
    await userEvent.click(screen.getByText("Inspect patch and source runs"));
    await expect.element(screen.getByText(/explicit_locator/)).toBeVisible();
    await userEvent.fill(
      screen.getByTestId("improvement-decision-rationale"),
      "Verified 0 false passes on held-out eval",
    );
    await userEvent.click(screen.getByTestId("improvement-approve-button"));

    expect(onRecordOwnerDecision).toHaveBeenCalledTimes(1);
    expect(onRecordOwnerDecision).toHaveBeenCalledWith({
      projectId: PROJECT_MAIN,
      proposalId: PROPOSAL_ID,
      evalId: EVAL_ID,
      decision: "approve",
      allowedScope: "single_project",
      rationale: "Verified 0 false passes on held-out eval",
    });
    await expect.element(screen.getByTestId("improvement-decision-status")).toBeVisible();

    // Trigger manual canary rollback with reason.
    await userEvent.fill(
      screen.getByTestId("improvement-rollback-reason-input"),
      "Reverting after latency anomaly",
    );
    await userEvent.click(screen.getByTestId("improvement-rollback-button"));

    expect(onRollbackCanary).toHaveBeenCalledTimes(1);
    expect(onRollbackCanary).toHaveBeenCalledWith({
      projectId: PROJECT_MAIN,
      rolloutId: ROLLOUT_ID,
      reason: "Reverting after latency anomaly",
    });
    await expect.element(screen.getByTestId("improvement-rollback-status")).toBeVisible();
  });

  it("hides mismatched evidence and never treats missing receipts as success", async () => {
    const props = {
      projectId: PROJECT_MAIN,
      clusters: CLUSTERS,
      proposal: PROPOSAL,
      rollout: ACTIVE_ROLLOUT,
      canApprove: true,
      canRollback: true,
      onRecordOwnerDecision: vi.fn(),
      onRollbackCanary: vi.fn(),
    };
    await using screen = await render(
      <ImprovementDashboardPanel
        {...props}
        evalReport={{ ...PASS_EVAL, splitManifestId: SplitManifestId.make("old-split") }}
        outcomeReport={{ ...OUTCOME_REPORT, promotedRunCount: 0 }}
      />,
    );
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByTestId("improvement-approve-button").query()).toBeNull();
    expect(screen.getByTestId("improvement-outcome-table").query()).toBeNull();
    await screen.rerender(<ImprovementDashboardPanel {...props} evalReport={PASS_EVAL} />);
    await userEvent.fill(screen.getByTestId("improvement-decision-rationale"), "Checked report");
    await userEvent.click(screen.getByTestId("improvement-approve-button"));
    await expect
      .element(screen.getByTestId("improvement-decision-error"))
      .toHaveTextContent(
        "Decision unconfirmed. Refresh and check the owner record before retrying.",
      );
    await userEvent.fill(screen.getByTestId("improvement-rollback-reason-input"), "Latency");
    await userEvent.click(screen.getByTestId("improvement-rollback-button"));
    await expect
      .element(screen.getByTestId("improvement-rollback-error"))
      .toHaveTextContent(
        "Rollback unconfirmed. Refresh and check the canary version before retrying.",
      );
    await screen.rerender(
      <ImprovementDashboardPanel
        {...props}
        evalReport={{ ...PASS_EVAL, evalId: OfflineEvalId.make("new-eval") }}
      />,
    );
    await expect.element(screen.getByTestId("improvement-decision-rationale")).toHaveValue("");
    await expect.element(screen.getByTestId("improvement-approve-button")).toBeDisabled();
  });

  it("shows reviewable cluster runs and hides foreign records after switching projects", async () => {
    await using screen = await render(
      <ImprovementDashboardPanel projectId={PROJECT_MAIN} clusters={CLUSTERS} />,
    );
    await userEvent.click(screen.getByText(CLUSTERS[0]!.signature));
    await expect.element(screen.getByText("run-4")).toBeVisible();
    await screen.rerender(
      <ImprovementDashboardPanel
        projectId={ProjectId.make("another-project")}
        clusters={CLUSTERS}
        proposal={PROPOSAL}
        evalReport={PASS_EVAL}
        rollout={ACTIVE_ROLLOUT}
        canRollback
        onRollbackCanary={vi.fn()}
      />,
    );
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByTestId("improvement-canary-status-badge").query()).toBeNull();
    expect(screen.getByTestId("improvement-rollback-button").query()).toBeNull();
    expect(screen.getByText("run-4").query()).toBeNull();
  });

  it("translates invalid-comparison reason codes and shows stored sentences unchanged", async () => {
    const invalidEval: OfflineEvalReport = {
      ...PASS_EVAL,
      verdict: "invalid",
      invalidReasons: [
        { code: "models_differ", models: ["model-a", "model-b"] },
        { code: "trials_unrecorded", trials: [{ caseId: "case-1", side: "candidate" }] },
        "An older report kept this sentence.",
      ],
    };
    const props = {
      projectId: PROJECT_MAIN,
      clusters: CLUSTERS,
      proposal: PROPOSAL,
      evalReport: invalidEval,
    };

    await using screen = await render(<ImprovementDashboardPanel {...props} />);
    const reasons = screen.getByTestId("improvement-eval-invalid-reasons");
    await expect
      .element(reasons)
      .toMatchTextContent("Trials were answered by different models (model-a, model-b).");
    await expect
      .element(reasons)
      .toMatchTextContent("No record of how these trials ran: case-1 (candidate).");
    await expect.element(reasons).toMatchTextContent("An older report kept this sentence.");

    await using german = await render(<ImprovementDashboardPanel {...props} />, { locale: "de" });
    const germanReasons = german.getByTestId("improvement-eval-invalid-reasons");
    await expect
      .element(germanReasons)
      .toMatchTextContent(
        "Die Versuche wurden von unterschiedlichen Modellen beantwortet (model-a, model-b).",
      );
    await expect
      .element(germanReasons)
      .toMatchTextContent("Kein Nachweis, wie diese Versuche liefen: case-1 (Kandidat).");
    await expect.element(germanReasons).toMatchTextContent("An older report kept this sentence.");
  });

  it("blocks owner approval and displays advisory-only warning for inconclusive and fail_false_pass_increase verdicts", async () => {
    const falsePassEval: OfflineEvalReport = {
      ...PASS_EVAL,
      candidateFalsePasses: 1,
      candidateMedianCostUsd: 0.5,
      verdict: "fail_false_pass_increase",
    };

    await using screen = await render(
      <ImprovementDashboardPanel
        projectId={PROJECT_MAIN}
        clusters={CLUSTERS}
        proposal={PROPOSAL}
        evalReport={falsePassEval}
        canApprove={true}
        onRecordOwnerDecision={vi.fn()}
      />,
    );

    await expect
      .element(screen.getByTestId("improvement-eval-verdict-badge"))
      .toHaveAttribute("data-verdict", "fail_false_pass_increase");
    await expect.element(screen.getByTestId("improvement-advisory-only-notice")).toBeVisible();

    await userEvent.fill(
      screen.getByTestId("improvement-decision-rationale"),
      "Cannot approve false pass increase",
    );
    await expect.element(screen.getByTestId("improvement-approve-button")).toBeDisabled();
    await expect.element(screen.getByTestId("improvement-reject-button")).toBeEnabled();

    const inconclusiveEval: OfflineEvalReport = {
      ...PASS_EVAL,
      matchedCaseCount: 2,
      minRequiredCases: 5,
      verdict: "inconclusive",
    };

    await using screenSparse = await render(
      <ImprovementDashboardPanel
        projectId={PROJECT_MAIN}
        clusters={CLUSTERS}
        proposal={PROPOSAL}
        evalReport={inconclusiveEval}
        canApprove={true}
        onRecordOwnerDecision={vi.fn()}
      />,
    );

    await expect
      .element(screenSparse.getByTestId("improvement-eval-verdict-badge"))
      .toHaveAttribute("data-verdict", "inconclusive");
    await expect.element(screenSparse.getByTestId("improvement-approve-button")).toBeDisabled();

    // Verify typed browser RPC client exposes all 12 Milestone F improvement endpoints and command helpers.
    expect(Object.keys(factoryImprovementEnvironment)).toHaveLength(12);
    expect(typeof createImprovementDataSplit).toBe("function");
    expect(typeof createImprovementProposal).toBe("function");
    expect(typeof runImprovementOfflineEval).toBe("function");
    expect(typeof recordImprovementOwnerDecision).toBe("function");
    expect(typeof startImprovementCanary).toBe("function");
    expect(typeof rollbackImprovementCanary).toBe("function");
  });

  it("renders explicit error alerts and no success status when owner decision or rollback callbacks reject (S4-21)", async () => {
    const onRecordOwnerDecision = vi
      .fn()
      .mockRejectedValue(new Error("Owner role required to approve"));
    const onRollbackCanary = vi.fn().mockRejectedValue(new Error("Rollback failed on server"));

    await using screen = await render(
      <ImprovementDashboardPanel
        projectId={PROJECT_MAIN}
        clusters={CLUSTERS}
        proposal={PROPOSAL}
        evalReport={PASS_EVAL}
        rollout={ACTIVE_ROLLOUT}
        canApprove={true}
        canRollback={true}
        onRecordOwnerDecision={onRecordOwnerDecision}
        onRollbackCanary={onRollbackCanary}
      />,
    );

    await userEvent.fill(
      screen.getByTestId("improvement-decision-rationale"),
      "Should surface failure",
    );
    await userEvent.click(screen.getByTestId("improvement-approve-button"));

    await expect.element(screen.getByTestId("improvement-decision-error")).toBeVisible();
    expect(screen.getByTestId("improvement-decision-error").element().textContent).toContain(
      "Owner role required to approve",
    );
    expect(screen.getByTestId("improvement-decision-status").query()).toBeNull();

    await userEvent.fill(
      screen.getByTestId("improvement-rollback-reason-input"),
      "Should surface rollback error",
    );
    await userEvent.click(screen.getByTestId("improvement-rollback-button"));

    await expect.element(screen.getByTestId("improvement-rollback-error")).toBeVisible();
    expect(screen.getByTestId("improvement-rollback-error").element().textContent).toContain(
      "Rollback failed on server",
    );
    expect(screen.getByTestId("improvement-rollback-status").query()).toBeNull();
  });
});
