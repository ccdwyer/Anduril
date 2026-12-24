import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision, FactoryRunId } from "@t3tools/contracts/factory";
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
import type { DecisionRetrievalResult, ScopedDecisionItem } from "@t3tools/contracts/factoryMemory";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { canRollbackImprovementCanary, FactoryFSlot } from "./FactoryFSlot";

const queryState = vi.hoisted(() => ({
  calls: 0,
  memoryData: null as DecisionRetrievalResult | null,
  clustersData: null as { readonly clusters: ReadonlyArray<FailureClusterView> } | null,
  refresh: vi.fn(),
}));

const improvementRpcMocks = vi.hoisted(() => ({
  recordImprovementOwnerDecision: vi.fn(),
  rollbackImprovementCanary: vi.fn(),
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: { readonly __kind?: string }) => {
    queryState.calls += 1;
    if (atom?.__kind === "clusters") {
      return {
        data: queryState.clustersData,
        failure: null,
        error: null,
        refresh: queryState.refresh,
      };
    }
    return {
      data: queryState.memoryData,
      failure: null,
      error: null,
      refresh: queryState.refresh,
    };
  }) as never,
}));

vi.mock(import("../memory/memoryRpc"), async (original) => ({
  ...(await original()),
  factoryMemoryEnvironment: {
    retrieveDecisions: () => ({ __kind: "memory" }) as never,
  } as never,
}));

vi.mock(import("../improvement/improvementRpc"), async (original) => ({
  ...(await original()),
  factoryImprovementEnvironment: {
    listFailureClusters: () => ({ __kind: "clusters" }) as never,
  } as never,
  recordImprovementOwnerDecision: improvementRpcMocks.recordImprovementOwnerDecision as never,
  rollbackImprovementCanary: improvementRpcMocks.rollbackImprovementCanary as never,
}));

const ENV_ID = EnvironmentId.make("env:f-slot");
const PROJECT_ID = ProjectId.make("project-alpha");
const CANARY_PROJECT_ID = ProjectId.make("project-canary");
const CLUSTER_ID = FailureClusterId.make("cluster-a11y-1");
const PROPOSAL_ID = ProposalId.make("proposal-a11y-1");
const EVAL_ID = OfflineEvalId.make("eval-a11y-1");
const ROLLOUT_ID = CanaryRolloutId.make("canary-a11y-1");
const SHA_V1 = "1".repeat(64) as Sha256Hex;
const SHA_V2 = "2".repeat(64) as Sha256Hex;

const makeDecision = (
  decisionId: string,
  rationale: string,
  protectionLevel: ScopedDecisionItem["protectionLevel"],
): ScopedDecisionItem => ({
  decisionId: SteeringDecisionId.make(decisionId),
  projectId: PROJECT_ID,
  ownerId: SteeringAuthorId.make("owner-alpha"),
  rationale: TrimmedNonEmptyString.make(rationale),
  alternativesConsidered: ["Legacy fallback"],
  scopeKeys: ["verifier", "snackbar"],
  sourceThreadId: ThreadId.make(`thread-${decisionId}`),
  intentRevision: FactoryIntentRevision.make(2),
  protectionLevel,
  state: "current",
  supersededBy: null,
  conflictGroupKey: TrimmedNonEmptyString.make("snackbar-aria-policy"),
  decidedAtMs: NonNegativeInt.make(1_765_000_000_000),
});

const CONFLICT_DECISION_A = makeDecision(
  "dec-f-slot-a",
  "Require explicit aria-label on snackbar action buttons",
  "project_standard",
);

const CONFLICT_DECISION_B = makeDecision(
  "dec-f-slot-b",
  "Allow implicit text content on snackbar actions when button text is unique",
  "project_restricted",
);

const SAMPLE_CLUSTERS: ReadonlyArray<FailureClusterView> = [
  {
    clusterId: CLUSTER_ID,
    projectId: PROJECT_ID,
    signature: TrimmedNonEmptyString.make("verifier.a11y.snackbar_missing_label"),
    normalizedCategory: TrimmedNonEmptyString.make("verifier.a11y"),
    runCount: 4,
    sourceRunIds: [
      FactoryRunId.make("run-1"),
      FactoryRunId.make("run-2"),
      FactoryRunId.make("run-3"),
      FactoryRunId.make("run-4"),
    ],
    sampleSummary: "Snackbar dismiss button missing accessible label across 4 runs.",
    firstSeenAtMs: 1_000,
    lastSeenAtMs: 4_000,
  },
];

const SAMPLE_PROPOSAL: ImprovementProposal = {
  proposalId: PROPOSAL_ID,
  projectId: PROJECT_ID,
  clusterId: CLUSTER_ID,
  splitManifestId: SplitManifestId.make("split-a11y-1"),
  targetKind: "prompt_template",
  targetRef: TrimmedNonEmptyString.make("verifier"),
  title: TrimmedNonEmptyString.make("Enforce snackbar action aria-label guidance"),
  candidatePatchJson: { check: "snackbar_aria_label" },
  sourceRunIds: [FactoryRunId.make("run-1"), FactoryRunId.make("run-2")],
  requestedScope: "single_project",
  sanitizationVerified: true,
  createdBy: SteeringAuthorId.make("owner-alpha"),
  createdAtMs: 5_000,
};

const SAMPLE_EVAL: OfflineEvalReport = {
  evalId: EVAL_ID,
  proposalId: PROPOSAL_ID,
  splitManifestId: SplitManifestId.make("split-a11y-1"),
  matchedCaseCount: 6,
  minRequiredCases: 5,
  baselineFalsePasses: 0,
  candidateFalsePasses: 0,
  baselineFalseFailures: 2,
  candidateFalseFailures: 0,
  baselineMedianCostUsd: 0.44,
  candidateMedianCostUsd: 0.41,
  verdict: "pass",
  caseDiffs: [],
  completedAtMs: 6_000,
};

const SAMPLE_ROLLOUT: CanaryRolloutState = {
  rolloutId: ROLLOUT_ID,
  proposalId: PROPOSAL_ID,
  canaryProjectId: CANARY_PROJECT_ID,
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
  runCount: 2,
  rollbackReason: null,
  startedAtMs: 7_000,
  endedAtMs: null,
};

const SAMPLE_OUTCOME: PromotionOutcomeReport = {
  reportId: OutcomeReportId.make("outcome-a11y-1"),
  proposalId: PROPOSAL_ID,
  rolloutId: ROLLOUT_ID,
  baselineRunCount: 4,
  promotedRunCount: 2,
  baselineRecurrenceRate: 0.75,
  promotedRecurrenceRate: 0.0,
  baselineFalsePasses: 0,
  promotedFalsePasses: 0,
  baselineFalseFailures: 2,
  promotedFalseFailures: 0,
  baselineMeanCostUsd: 0.44,
  promotedMeanCostUsd: 0.41,
  generatedAtMs: 8_000,
};

const resetMockState = () => {
  queryState.calls = 0;
  queryState.memoryData = null;
  queryState.clustersData = null;
  queryState.refresh.mockReset();
  improvementRpcMocks.recordImprovementOwnerDecision.mockReset();
  improvementRpcMocks.rollbackImprovementCanary.mockReset();
};

describe("FactoryFSlot (Wave 2 integration)", () => {
  it("stays collapsed with zero Milestone F RPC queries on mount and handles empty WS data cleanly", async () => {
    resetMockState();
    await using screen = await render(
      <FactoryFSlot environmentId={ENV_ID} projectId={PROJECT_ID} />,
    );

    await expect.element(screen.getByTestId("factory-f-slot")).toBeVisible();
    expect(screen.container.querySelector('[data-testid="factory-f-body"]')).toBeNull();
    expect(queryState.calls).toBe(0);

    // Expanding opens Decision Memory first and handles null WS data cleanly.
    await userEvent.click(
      screen.getByRole("button", { name: "Decision Memory & Reviewed Improvement" }),
    );
    await expect.element(screen.getByTestId("factory-f-body")).toBeVisible();
    await expect.element(screen.getByTestId("decision-memory-panel")).toBeVisible();
    expect(queryState.calls).toBeGreaterThan(0);

    // Switching to Reviewed Improvement with empty WS data stays resilient.
    await userEvent.click(
      screen.getByRole("button", { name: "Reviewed Improvement", pressed: false }),
    );
    await expect
      .element(screen.getByTestId("factory-f-tab-improvement"))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByTestId("improvement-dashboard-panel")).toBeVisible();
  });

  it("renders Decision Memory with dual-card conflict warning and switches to Reviewed Improvement with owner review + rollback wiring", async () => {
    resetMockState();
    queryState.memoryData = {
      projectId: PROJECT_ID,
      currentDecisions: [CONFLICT_DECISION_A, CONFLICT_DECISION_B],
      conflicts: [
        {
          conflictGroupKey: TrimmedNonEmptyString.make("snackbar-aria-policy"),
          scopeSummary: "snackbar, verifier",
          competingDecisions: [CONFLICT_DECISION_A, CONFLICT_DECISION_B],
        },
      ],
      retrievalEnabled: true,
    };
    queryState.clustersData = { clusters: SAMPLE_CLUSTERS };

    improvementRpcMocks.recordImprovementOwnerDecision.mockResolvedValue(
      AsyncResult.success({
        ownerDecision: {
          proposalId: PROPOSAL_ID,
          evalId: EVAL_ID,
          ownerId: SteeringAuthorId.make("owner-alpha"),
          decision: "approve",
          allowedScope: "single_project",
          rationale: TrimmedNonEmptyString.make(
            "Verified held-out eval passed with 0 false passes",
          ),
          decidedAtMs: 6_500,
        },
      }),
    );

    improvementRpcMocks.rollbackImprovementCanary.mockResolvedValue(
      AsyncResult.success({
        rollout: {
          ...SAMPLE_ROLLOUT,
          status: "manual_rolled_back",
          rollbackReason: "Manual owner verification rollback",
          endedAtMs: 7_500,
        },
      }),
    );

    await using screen = await render(
      <FactoryFSlot
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        actorRoles={["owner"]}
        defaultOpen
        proposal={SAMPLE_PROPOSAL}
        evalReport={SAMPLE_EVAL}
        rollout={SAMPLE_ROLLOUT}
        outcomeReport={SAMPLE_OUTCOME}
      />,
    );

    // 1. Decision Memory tab shows both competing cards side-by-side in the conflict warning.
    await expect.element(screen.getByTestId("decision-memory-panel")).toBeVisible();
    await expect.element(screen.getByTestId("memory-conflict-warning")).toBeVisible();
    await expect.element(screen.getByTestId("memory-conflict-card-dec-f-slot-a")).toBeVisible();
    await expect.element(screen.getByTestId("memory-conflict-card-dec-f-slot-b")).toBeVisible();

    // 2. Switch to Reviewed Improvement tab and verify clusters, eval verdict, canary, and outcome report.
    await userEvent.click(screen.getByTestId("factory-f-tab-improvement"));
    await expect.element(screen.getByTestId("improvement-dashboard-panel")).toBeVisible();
    await expect.element(screen.getByTestId(`improvement-cluster-row-${CLUSTER_ID}`)).toBeVisible();
    await expect
      .element(screen.getByTestId("improvement-eval-verdict-badge"))
      .toHaveTextContent("Pass");
    await expect
      .element(screen.getByTestId("improvement-canary-status-badge"))
      .toHaveTextContent("active");
    await expect.element(screen.getByTestId("improvement-outcome-card")).toBeVisible();

    // 3. Submit typed owner approval via wired improvementRpc.
    await userEvent.type(
      screen.getByTestId("improvement-decision-rationale"),
      "Verified held-out eval passed with 0 false passes",
    );
    await userEvent.click(screen.getByTestId("improvement-approve-button"));
    await vi.waitFor(() =>
      expect(improvementRpcMocks.recordImprovementOwnerDecision).toHaveBeenCalledTimes(1),
    );

    // 4. Trigger manual canary rollback via wired improvementRpc.
    await userEvent.type(
      screen.getByTestId("improvement-rollback-reason-input"),
      "Manual owner verification rollback",
    );
    await userEvent.click(screen.getByTestId("improvement-rollback-button"));
    await vi.waitFor(() =>
      expect(improvementRpcMocks.rollbackImprovementCanary).toHaveBeenCalledTimes(1),
    );
    await expect
      .element(screen.getByTestId("improvement-canary-status-badge"))
      .toHaveTextContent("manual_rolled_back");
  });

  it("surfaces explicit error alerts and never shows success messages when owner approval or rollback RPC fails (S4-21)", async () => {
    resetMockState();
    queryState.clustersData = { clusters: SAMPLE_CLUSTERS };

    improvementRpcMocks.recordImprovementOwnerDecision.mockResolvedValue(
      AsyncResult.fail(new Error("Owner approval rejected by server RBAC")),
    );
    improvementRpcMocks.rollbackImprovementCanary.mockResolvedValue(
      AsyncResult.fail(new Error("Canary rollback rejected by server")),
    );

    await using screen = await render(
      <FactoryFSlot
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        actorRoles={["owner"]}
        defaultOpen
        defaultTab="improvement"
        proposal={SAMPLE_PROPOSAL}
        evalReport={SAMPLE_EVAL}
        rollout={SAMPLE_ROLLOUT}
        outcomeReport={SAMPLE_OUTCOME}
      />,
    );

    await userEvent.type(
      screen.getByTestId("improvement-decision-rationale"),
      "Attempt approval that fails",
    );
    await userEvent.click(screen.getByTestId("improvement-approve-button"));

    await expect.element(screen.getByTestId("improvement-decision-error")).toBeVisible();
    expect(screen.getByTestId("improvement-decision-error").element().textContent).toContain(
      "Owner approval rejected by server RBAC",
    );
    expect(screen.getByTestId("improvement-decision-status").query()).toBeNull();
    expect(screen.container.textContent).not.toContain("Owner approval recorded.");

    await userEvent.type(
      screen.getByTestId("improvement-rollback-reason-input"),
      "Attempt rollback that fails",
    );
    await userEvent.click(screen.getByTestId("improvement-rollback-button"));

    await expect.element(screen.getByTestId("improvement-rollback-error")).toBeVisible();
    expect(screen.getByTestId("improvement-rollback-error").element().textContent).toContain(
      "Canary rollback rejected by server",
    );
    expect(screen.getByTestId("improvement-rollback-status").query()).toBeNull();
    expect(screen.container.textContent).not.toContain("Manual canary rollback submitted.");
  });

  it("R2-S4-24 & R2-S4-25: restricts manual rollback to owner/operator and resets local state on projectId change", async () => {
    expect(canRollbackImprovementCanary(["owner"])).toBe(true);
    expect(canRollbackImprovementCanary(["operator"])).toBe(true);
    expect(canRollbackImprovementCanary(["workflow_admin"])).toBe(false);
    expect(canRollbackImprovementCanary(["pm"])).toBe(false);
    expect(canRollbackImprovementCanary(undefined)).toBe(false);

    resetMockState();
    queryState.clustersData = { clusters: SAMPLE_CLUSTERS };
    improvementRpcMocks.rollbackImprovementCanary.mockResolvedValue(
      AsyncResult.success({
        rollout: {
          ...SAMPLE_ROLLOUT,
          status: "manual_rolled_back",
          rollbackReason: "Rolled back on project alpha",
          endedAtMs: 7_500,
        },
      }),
    );

    await using screen = await render(
      <FactoryFSlot
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        actorRoles={["owner"]}
        defaultOpen
        defaultTab="improvement"
        proposal={SAMPLE_PROPOSAL}
        evalReport={SAMPLE_EVAL}
        rollout={SAMPLE_ROLLOUT}
      />,
    );

    await userEvent.type(
      screen.getByTestId("improvement-rollback-reason-input"),
      "Rolled back on project alpha",
    );
    await userEvent.click(screen.getByTestId("improvement-rollback-button"));
    await expect
      .element(screen.getByTestId("improvement-canary-status-badge"))
      .toHaveTextContent("manual_rolled_back");

    // Switching projectId resets updatedRollout so stale project-alpha state does not leak!
    const projectBeta = ProjectId.make("project-beta");
    await screen.rerender(
      <FactoryFSlot
        environmentId={ENV_ID}
        projectId={projectBeta}
        actorRoles={["owner"]}
        defaultOpen
        defaultTab="improvement"
        proposal={SAMPLE_PROPOSAL}
        evalReport={SAMPLE_EVAL}
        rollout={SAMPLE_ROLLOUT}
      />,
    );
    expect(screen.getByTestId("improvement-canary-status-badge").query()).toBeNull();
    expect(screen.getByTestId("improvement-rollback-button").query()).toBeNull();

    await screen.rerender(
      <FactoryFSlot
        environmentId={EnvironmentId.make("other")}
        projectId={PROJECT_ID}
        actorRoles={["owner"]}
        defaultOpen
        defaultTab="improvement"
        proposal={SAMPLE_PROPOSAL}
        evalReport={SAMPLE_EVAL}
        rollout={SAMPLE_ROLLOUT}
      />,
    );
    await expect
      .element(screen.getByTestId("improvement-canary-status-badge"))
      .toHaveTextContent("active");
  });
});
