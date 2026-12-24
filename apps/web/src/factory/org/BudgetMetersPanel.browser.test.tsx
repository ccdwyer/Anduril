import "../../index.css";
import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import {
  OrgBudgetId,
  RunOutcomeId,
  type AttributableRunOutcome,
  type BudgetUsageView,
} from "@t3tools/contracts/factoryOrg";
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
  it("shows a blocking zero limit without assigning a percentage to zero spend", async () => {
    await using screen = await render(
      <BudgetMetersPanel
        projectId={PROJECT_A}
        projectBudget={{
          ...PROJECT_BUDGET,
          cap: { maxCostUsd: 0 },
          spentCostUsd: 0,
          exceeded: true,
          exceededReason: "max_cost_usd",
        }}
        requestBudget={null}
        outcomes={[{ ...OUTCOME_1, totalCostUsd: 0.000001 }]}
      />,
    );
    const meter = screen.getByTestId("org-budget-project-meter").element().textContent;
    expect(meter).toContain("Cost limit reached");
    expect(meter).toContain("$0.00 / $0.00 (zero cost limit)");
    expect(meter).not.toContain("100%");
    expect(screen.getByTestId("org-outcome-row-run-1").element().textContent).toContain(
      "$0.000001",
    );
  });

  it("renders project & breached request meters, attributable run outcomes, and cap editor", async () => {
    const onSetBudgetCap = vi
      .fn()
      .mockResolvedValue({ ...PROJECT_BUDGET, cap: { ...PROJECT_BUDGET.cap, maxCostUsd: 50 } });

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
    expect(breachText).toContain("Turn limit reached");
    await expect.element(screen.getByTestId("org-outcome-row-run-1")).toBeVisible();
    await expect
      .element(
        screen.getByTestId("org-outcome-row-run-1").getByText("claude-sonnet-4-5 · Effort: high"),
      )
      .toBeVisible();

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
        maxDurationMs: 60_000,
      },
    });
    await expect.element(screen.getByTestId("org-budget-status")).toBeVisible();
  });

  it("rejects fractional turns and keeps request edits recoverable after unconfirmed saves", async () => {
    const save = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({
        ...BREACHED_REQUEST_BUDGET,
        cap: { ...BREACHED_REQUEST_BUDGET.cap, maxTurns: 4 },
      });
    await using screen = await render(
      <BudgetMetersPanel
        projectId={PROJECT_A}
        requestId={REQ_1}
        projectBudget={PROJECT_BUDGET}
        requestBudget={BREACHED_REQUEST_BUDGET}
        outcomes={[]}
        canManageBudgets
        onSetBudgetCap={save}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Request", exact: true }));
    const turns = screen.getByTestId("org-budget-max-turns");
    const submit = screen.getByTestId("org-budget-save-cap");
    await expect.element(turns).toHaveValue("3");
    await userEvent.fill(turns, "3.9");
    await userEvent.click(submit);
    expect(save).not.toHaveBeenCalled();
    await userEvent.fill(turns, "4");
    for (const message of [/permissions/, /connection/]) {
      await userEvent.click(submit);
      expect(screen.getByRole("alert").element().textContent).toMatch(message);
      expect(screen.container.querySelector('[role="status"]')).toBeNull();
    }
    await userEvent.click(submit);
    expect(save).toHaveBeenLastCalledWith({
      projectId: PROJECT_A,
      scopeId: REQ_1,
      requestId: REQ_1,
      scopeKind: "request",
      cap: { maxCostUsd: 2, maxTurns: 4 },
    });
    expect(screen.getByRole("status").element().textContent).toContain("still at its limit");
  });
});
