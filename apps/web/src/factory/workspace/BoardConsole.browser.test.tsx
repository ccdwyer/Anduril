import "~/index.css";
import { FactoryIntakeListWorkItemsResult, ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { BoardConsole } from "./BoardConsole";
import { projectTickets } from "./operationsModel";

const decodeBoard = Schema.decodeSync(FactoryIntakeListWorkItemsResult);

it("shows recovery guidance for the selected unavailable, stale, waiting or budget-held ticket", async () => {
  const projectId = ProjectId.make("alpha");
  const ids = ["Outdated", "Capped", "After approval", "Mobile", "Waiting", "Healthy"];
  const data = decodeBoard({
    workItems: ["Missing", ...ids].map((workItemId) => ({
      workItemId,
      projectId,
      source: "manual",
      incidentKey: workItemId,
      occurrenceKey: workItemId,
      trigger: "manual",
      idempotencyKey: workItemId,
      redactedSummary: workItemId,
      sourceRecordUrl: null,
      externalPayloadRef: {
        digestSha256: "a".repeat(64),
        redactedFieldCount: 0,
        vendorEventId: null,
      },
      severity: "high",
      firstSeenAtMs: 1,
      lastSeenAtMs: 1,
      occurrenceCount: 1,
      workflowRunId: null,
      requestId: null,
      createdAtMs: 1,
      updatedAtMs: 2,
    })),
    operations: ids.map((workItemId) => ({
      workItemId,
      projectId,
      requestId: null,
      chatId: null,
      workflow: "build",
      runId: workItemId,
      currentNode: null,
      intake: workItemId === "Capped" ? "retry_pending" : "dispatched",
      attempts: 1,
      run:
        workItemId === "Capped"
          ? "running"
          : ["After approval", "Mobile", "Waiting"].includes(workItemId)
            ? "waiting_approval"
            : "completed",
      execution: null,
      verification: workItemId === "Outdated" ? "superseded" : "verified",
      pendingApprovals: 0,
      approver: null,
      requester: null,
      head: null,
      prNumber: null,
      rollback: null,
      spendUsd: null,
      capUsd: null,
      budgetHold: workItemId === "Capped" ? "max_duration_ms" : null,
      budgetHoldScope: workItemId === "Capped" ? "project" : null,
      ...(workItemId === "After approval"
        ? { budgetHold: "max_turns", budgetHoldScope: "request" }
        : {}),
      ...(workItemId === "Mobile"
        ? { verification: "blocked", mobileVerifierPlatform: "ios", mobileVerifierHold: "server" }
        : {}),
      ...(workItemId === "Healthy"
        ? {
            feature: {
              tickets: [{ ticket: "Address", state: "Waiting for Checkout" }],
              notice: "Review the combined build.",
            },
          }
        : {}),
      updatedAtMs: 3,
    })),
  });
  await using screen = await render(
    <BoardConsole
      tickets={projectTickets(data, projectId)}
      describe={(ticket) => ticket.reason}
      open={vi.fn()}
    />,
  );
  const guidance = screen.getByRole("status");
  await expect.element(screen.getByText(/Refresh the board/)).toBeVisible();
  await userEvent.click(screen.getByRole("option", { name: /Outdated/ }));
  await expect.element(screen.getByText(/Find the latest request revision/)).toBeVisible();
  await userEvent.click(screen.getByRole("option", { name: /Capped/ }));
  expect(guidance.element().textContent).toContain("Project budget · Time limit reached");
  expect(guidance.element().textContent).toContain("project owner or operator");
  await userEvent.click(screen.getByRole("option", { name: /After approval/ }));
  expect.soft(guidance.query()?.textContent ?? "").toContain("Request cap · Turn limit reached");
  expect.soft(guidance.query()?.textContent ?? "").toContain("same run resumes automatically");
  await userEvent.click(screen.getByRole("option", { name: /Mobile/ }));
  expect.soft(guidance.query()?.textContent ?? "").toContain("enable the iOS verifier");
  await userEvent.click(screen.getByRole("option", { name: /Waiting/ }));
  expect(guidance.query()?.textContent ?? "").toContain(
    "Ask a project owner to check who can review",
  );
  await userEvent.click(screen.getByRole("option", { name: /Healthy/ }));
  await expect.element(screen.getByText("Waiting for Checkout")).toBeVisible();
  await expect.element(screen.getByText("Review the combined build.")).toBeVisible();
  await expect.element(guidance).not.toBeInTheDocument();
});
