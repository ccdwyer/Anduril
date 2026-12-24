import "../../index.css";
import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  WorkflowEdgeId,
  type PilotWorkflowSummary,
  type WorkflowCompositionNode,
} from "@t3tools/contracts/factoryWorkflows";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { WorkflowCompositionTree } from "./WorkflowCompositionTree";

describe("WorkflowCompositionTree (C2-9 / C2-10 / C2-11 / C2-12)", () => {
  it("renders version-pinned Calls with slot handoff badges, detached Send Tasks with budgets and policies, pilot workflows, and invokes cancel controls", async () => {
    const rootRunId = FactoryRunId.make("run:root-1");
    const nodes: ReadonlyArray<WorkflowCompositionNode> = [
      {
        edgeId: WorkflowEdgeId.make("edge:call-1"),
        runId: FactoryRunId.make("run:call-verify"),
        parentRunId: rootRunId,
        edgeKind: "call",
        workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
        version: PositiveInt.make(1),
        status: "completed",
        correlationId: null,
        dedupKey: null,
        cancellationPolicy: null,
        budget: null,
        slotHandoff: "transfer_to_child",
        slotTransferred: true,
        startedAtMs: NonNegativeInt.make(1_700_000_000_000),
        endedAtMs: NonNegativeInt.make(1_700_000_010_000),
      },
      {
        edgeId: WorkflowEdgeId.make("edge:task-1"),
        runId: FactoryRunId.make("run:task-notes"),
        parentRunId: rootRunId,
        edgeKind: "send_task",
        workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
        version: PositiveInt.make(1),
        status: "running",
        correlationId: TrimmedNonEmptyString.make("corr:feat-1"),
        dedupKey: TrimmedNonEmptyString.make("inst/proj/manual/feat-1/v1/manual"),
        cancellationPolicy: "independent",
        budget: {
          maxTurns: PositiveInt.make(8),
          maxDurationMs: PositiveInt.make(120_000),
          maxCostUsd: 1.5,
        },
        slotHandoff: "none",
        slotTransferred: false,
        startedAtMs: NonNegativeInt.make(1_700_000_011_000),
        endedAtMs: null,
      },
    ];

    const pilotWorkflows: ReadonlyArray<PilotWorkflowSummary> = [
      {
        workflowName: TrimmedNonEmptyString.make("feature-verified-preview"),
        version: PositiveInt.make(1),
        title: TrimmedNonEmptyString.make("Feature -> Validation Call -> Release Notes Send Task"),
        description: "Pilot feature composition.",
        calls: [
          {
            workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
            version: PositiveInt.make(1),
          },
        ],
        detachedTasks: [
          {
            workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
            version: PositiveInt.make(1),
          },
        ],
        requiresInteractiveSlot: true,
      },
    ];

    const onCancelNode = vi
      .fn()
      .mockRejectedValueOnce(new Error("internal details"))
      .mockResolvedValue(undefined);
    const nested = {
      ...nodes[1]!,
      edgeId: WorkflowEdgeId.make("edge:nested"),
      runId: FactoryRunId.make("run:nested"),
      parentRunId: nodes[1]!.runId,
      workflowName: TrimmedNonEmptyString.make("factory.release.check-links"),
      cancellationPolicy: "cancel_with_parent" as const,
      budget: { maxDurationMs: PositiveInt.make(250), maxCostUsd: 0.00015 },
    };

    const view = (child: typeof nested, canCancel = true) => (
      <WorkflowCompositionTree
        rootRunId={rootRunId}
        nodes={[child, ...nodes]}
        pilotWorkflows={pilotWorkflows}
        {...(canCancel ? { onCancelNode } : {})}
      />
    );
    await using screen = await render(view(nested));

    await expect.element(screen.getByTestId("workflow-node-count")).toHaveTextContent("3");
    await expect
      .element(screen.getByTestId("workflow-node-slot-run:call-verify"))
      .toHaveTextContent("slot transferred");
    await expect
      .element(screen.getByTestId("workflow-node-policy-run:task-notes"))
      .toHaveTextContent("independent");
    expect(screen.getByTestId("workflow-node-budget-run:task-notes").element().textContent).toMatch(
      /^Budget: .*8 turns/,
    );
    expect(
      screen.getByTestId("workflow-node-budget-run:task-notes").element().textContent,
    ).toContain("$1.50");
    const nestedLimit = screen.getByTestId("workflow-node-budget-run:nested").element().textContent;
    expect.soft(nestedLimit).toContain("$0.00015");
    expect.soft(nestedLimit).toContain("0.25s");
    await expect
      .element(screen.getByTestId("pilot-workflow-feature-verified-preview"))
      .toBeVisible();

    // Cancel the running detached task.
    await userEvent.click(screen.getByTestId("workflow-cancel-node-run:task-notes"));
    expect(onCancelNode).not.toHaveBeenCalled();
    await expect.element(screen.getByText("Parent: run:task-notes")).toBeVisible();
    expect(screen.getByTestId("workflow-cancel-root-button").query()).toBeNull();
    await expect.element(screen.getByText(/Active descendants to stop: 1/)).toBeVisible();
    await userEvent.click(screen.getByText("Show affected run IDs"));
    const review = screen.getByRole("group", { name: "Review cancellation" });
    await expect.element(review.getByRole("listitem")).toHaveTextContent("run:nested");
    const replacement = { ...nested, runId: FactoryRunId.make("run:replacement") };
    await screen.rerender(view(replacement));
    expect(screen.getByRole("button", { name: "Confirm cancellation" }).query()).toBeNull();
    await screen.rerender(view(nested));
    expect(review.query(), "Previously replaced descendants").toBeNull();
    await screen.rerender(view(replacement));
    await userEvent.click(screen.getByTestId("workflow-cancel-node-run:task-notes"));
    await screen.rerender(view(replacement, false));
    expect(review.query()).toBeNull();
    await screen.rerender(view(replacement));
    expect(review.query(), "Restored steering access").toBeNull();
    await userEvent.click(screen.getByTestId("workflow-cancel-node-run:task-notes"));
    await userEvent.click(screen.getByText("Show affected run IDs"));
    await expect.element(review.getByRole("listitem")).toHaveTextContent("run:replacement");
    await userEvent.click(screen.getByRole("button", { name: "Keep running" }));
    expect(onCancelNode).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId("workflow-cancel-node-run:task-notes"));
    await userEvent.click(screen.getByRole("button", { name: "Confirm cancellation" }));
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Cancellation unconfirmed. Check the latest run status and your permissions before retrying.",
      );
    await screen.rerender(view(replacement, false));
    await screen.rerender(view(replacement));
    expect(review.query()).toBeNull();
    expect(screen.getByRole("alert").query()?.textContent).toContain("Cancellation unconfirmed");
    await userEvent.click(screen.getByTestId("workflow-cancel-node-run:task-notes"));
    await userEvent.click(screen.getByRole("button", { name: "Confirm cancellation" }));
    expect(onCancelNode).toHaveBeenCalledTimes(2);
    expect(onCancelNode).toHaveBeenCalledWith({
      runId: "run:task-notes",
      reason: "cancelled_from_ui",
      reviewedDescendantIds: ["run:replacement"],
    });
  });
});
