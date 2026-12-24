import { WorkflowNodeId } from "@t3tools/contracts/factoryAuthoring";
import { it, expect } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { BranchRoutingFields } from "./BranchRoutingFields";

it("shows shadowed routes and a deleted default without suggesting a working fallback", async () => {
  const start = WorkflowNodeId.make("route");
  const review = WorkflowNodeId.make("review");
  const hold = WorkflowNodeId.make("hold");
  await using screen = await render(
    <div className="w-80 bg-background p-3 text-sm text-foreground">
      <BranchRoutingFields
        node={{
          kind: "branch",
          nodeId: start,
          label: "Route",
          conditionExpr: "outputs.review.status",
          defaultEdgeTarget: WorkflowNodeId.make("removed"),
        }}
        targets={[start, review, hold]}
        edges={[
          { edgeId: "first", fromNodeId: start, toNodeId: review, condition: "success" },
          { edgeId: "second", fromNodeId: start, toNodeId: hold, condition: "success" },
        ]}
        onUpdate={() => {}}
      />
    </div>,
  );
  await expect
    .element(screen.getByTestId("inspector-branch-condition-input"))
    .toHaveValue("outputs.review.status");
  await expect.element(screen.getByText(/An earlier route/)).toBeVisible();
  await expect.element(screen.getByTestId("inspector-branch-default")).toHaveValue("removed");
  await expect
    .element(screen.getByTestId("inspector-branch-default"))
    .toHaveAttribute("aria-invalid", "true");
  await userEvent.fill(screen.getByTestId("inspector-branch-condition-input"), "input.ok ===");
  await expect.element(screen.getByText(/after the operator/)).toBeVisible();
});

it("distinguishes quoted operators from comparisons and clears corrected diagnostics", async () => {
  const start = WorkflowNodeId.make("route");
  const review = WorkflowNodeId.make("review");
  await using screen = await render(
    <BranchRoutingFields
      node={{ kind: "branch", nodeId: start, label: "Route", conditionExpr: "input.status" }}
      targets={[start, review]}
      edges={[{ edgeId: "first", fromNodeId: start, toNodeId: review, condition: "success" }]}
      onUpdate={() => {}}
    />,
  );
  const input = screen.getByTestId("inspector-branch-condition-input");
  await userEvent.fill(input, 'input.status = "success"');
  await expect.element(input).toHaveAttribute("aria-invalid", "true");
  await expect.element(screen.getByText(/Use == or ===/)).toBeVisible();
  await userEvent.fill(input, 'input.status === "success');
  await expect.element(screen.getByText(/matching quote/)).toBeVisible();
  await userEvent.fill(input, 'input.status === "success"');
  await expect.element(input).toHaveAttribute("aria-invalid", "false");
  await expect.element(screen.getByText(/returns true or false/)).toBeVisible();
  await userEvent.fill(input, '"a=b && c!"');
  await expect.element(input).toHaveAttribute("aria-invalid", "false");
  await expect.element(screen.getByText(/returns true or false/)).not.toBeInTheDocument();
});
