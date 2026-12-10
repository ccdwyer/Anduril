import {
  FactoryRequestId,
  FactoryRunId,
  NonNegativeInt,
  OrgBudgetId,
  PositiveInt,
  ProjectId,
  RunOutcomeId,
  TrimmedNonEmptyString,
  WorkflowDefId,
  type AttributableRunOutcome,
  type BudgetUsageView,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { BudgetMetersPanel } from "./BudgetMetersPanel";

const PROJECT_A = ProjectId.make("project-alpha");
const REQ_1 = FactoryRequestId.make("req-101");

const PROJECT_BUDGET: BudgetUsageView = {
  budgetId: OrgBudgetId.make("budget:project:project-alpha"),
  scopeKind: "project",
  scopeId: TrimmedNonEmptyString.make("project-alpha"),
  projectId: PROJECT_A,
  requestId: null,
  cap: { maxTurns: PositiveInt.make(20), maxDurationMs: PositiveInt.make(60_000), maxCostUsd: 10 },
  spentTurns: NonNegativeInt.make(6),
  spentDurationMs: NonNegativeInt.make(15_000),
  spentCostUsd: 3.5,
  exceeded: false,
  exceededReason: null,
  updatedAtMs: NonNegativeInt.make(1000),
};

const BREACHED_REQUEST_BUDGET: BudgetUsageView = {
  budgetId: OrgBudgetId.make("budget:request:req-101"),
  scopeKind: "request",
  scopeId: TrimmedNonEmptyString.make("req-101"),
  projectId: PROJECT_A,
  requestId: REQ_1,
  cap: { maxTurns: PositiveInt.make(3), maxCostUsd: 2 },
  spentTurns: NonNegativeInt.make(4),
  spentDurationMs: NonNegativeInt.make(8_000),
  spentCostUsd: 1.5,
  exceeded: true,
  exceededReason: "max_turns",
  updatedAtMs: NonNegativeInt.make(2000),
};

const OUTCOME_1: AttributableRunOutcome = {
  outcomeId: RunOutcomeId.make("out-1"),
  runId: FactoryRunId.make("run-1"),
  projectId: PROJECT_A,
  requestId: REQ_1,
  workflowId: WorkflowDefId.make("wf-build"),
  workflowVersion: PositiveInt.make(2),
  harnessFamily: "anthropic_claude_code",
  modelId: TrimmedNonEmptyString.make("claude-sonnet-4-5"),
  effortLevel: TrimmedNonEmptyString.make("high"),
  verdictCounts: {
    pass: NonNegativeInt.make(4),
    fail: NonNegativeInt.make(1),
    blocked: NonNegativeInt.make(0),
    exception: NonNegativeInt.make(0),
  },
  totalCostUsd: 1.5,
  totalDurationMs: NonNegativeInt.make(8_000),
  failureSignatures: [],
  completedAtMs: NonNegativeInt.make(2500),
};

describe("BudgetMetersPanel (E-7)", () => {
  it("renders project & breached request meters, attributable run outcomes, and cap editor", async () => {
    const onSetBudgetCap = vi.fn().mockResolvedValue(PROJECT_BUDGET);

    await using screen = await render(
      <BudgetMetersPanel
        projectId={PROJECT_A}
        requestId={REQ_1}
        projectBudget={PROJECT_BUDGET}
        requestBudget={BREACHED_REQUEST_BUDGET}
        outcomes={[OUTCOME_1]}
        canManageBudgets={true}
        onSetBudgetCap={onSetBudgetCap}
      />,
    );

    await expect.element(screen.getByTestId("org-budget-project-meter")).toBeVisible();
    await expect.element(screen.getByTestId("org-budget-request-meter-breach-badge")).toBeVisible();
    const breachText =
      screen.getByTestId("org-budget-request-meter-breach-badge").element().textContent ?? "";
    expect(breachText).toContain("budget_cap_reached");
    expect(breachText).toContain("max_turns");
    await expect.element(screen.getByTestId("org-outcome-row-run-1")).toBeVisible();

    await userEvent.clear(screen.getByTestId("org-budget-max-cost"));
    await userEvent.fill(screen.getByTestId("org-budget-max-cost"), "50");
    await userEvent.click(screen.getByTestId("org-budget-save-cap"));

    expect(onSetBudgetCap).toHaveBeenCalledWith({
      scopeKind: "project",
      scopeId: "project-alpha",
      projectId: PROJECT_A,
      cap: {
        maxCostUsd: 50,
        maxTurns: 20,
        maxDurationMs: 300_000,
      },
    });
    await expect.element(screen.getByTestId("org-budget-status")).toBeVisible();
  });
});
