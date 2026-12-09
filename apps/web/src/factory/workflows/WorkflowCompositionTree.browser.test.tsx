import {
  FactoryRunId,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  WorkflowEdgeId,
  type PilotWorkflowSummary,
  type WorkflowCompositionNode,
} from "@t3tools/contracts";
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

    const onCancelNode = vi.fn();

    await using screen = await render(
      <WorkflowCompositionTree
        rootRunId={rootRunId}
        nodes={nodes}
        pilotWorkflows={pilotWorkflows}
        onCancelNode={onCancelNode}
      />,
    );

    await expect.element(screen.getByTestId("workflow-node-count")).toHaveTextContent("2");
    await expect
      .element(screen.getByTestId("workflow-node-slot-run:call-verify"))
      .toHaveTextContent("slot transferred");
    await expect
      .element(screen.getByTestId("workflow-node-policy-run:task-notes"))
      .toHaveTextContent("independent");
    expect(
      screen.getByTestId("workflow-node-budget-run:task-notes").element().textContent,
    ).toContain("8 turns");
    expect(
      screen.getByTestId("workflow-node-budget-run:task-notes").element().textContent,
    ).toContain("$1.50");
    await expect
      .element(screen.getByTestId("pilot-workflow-feature-verified-preview"))
      .toBeVisible();

    // Cancel the running detached task.
    await userEvent.click(screen.getByTestId("workflow-cancel-node-run:task-notes"));
    expect(onCancelNode).toHaveBeenCalledWith({
      runId: "run:task-notes",
      reason: "cancelled_from_ui",
    });
  });
});
