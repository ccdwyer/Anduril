import "../../index.css";
import {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  SteeringAuthorId,
  SteeringDecisionId,
  ThreadId,
  TrimmedNonEmptyString,
  type DecisionRecordView,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { createRef } from "react";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { DecisionDraftProvider, DecisionRecordDrawer } from "./DecisionRecordDrawer";

const requestId = FactoryRequestId.make("req:dec-1");
const stepId = FactoryStepId.make("step:ios");
const owner = SteeringAuthorId.make("environment-owner");
const threadId = ThreadId.make("thread:root");

const supersededDecision: DecisionRecordView = {
  decisionId: SteeringDecisionId.make("dec:1"),
  requestId,
  project: TrimmedNonEmptyString.make("demo-app"),
  stepId,
  title: TrimmedNonEmptyString.make("Ship OTA update vs fresh iOS binary"),
  owner,
  permittedActions: ["approve", "reject"],
  rationale: "Initially attempted JS-only OTA update before native plugin diff was spotted.",
  alternativesConsidered: ["Full EAS ad-hoc build", "Defer iOS preview"],
  scopeStepIds: [stepId],
  sourceThreadId: threadId,
  intentRevision: FactoryIntentRevision.make(1),
  headRevision: TrimmedNonEmptyString.make("head1111"),
  build: TrimmedNonEmptyString.make("build-1"),
  supersedes: null,
  supersededBy: SteeringDecisionId.make("dec:2"),
  state: "closed",
  action: "superseded",
  openedAtMs: 1_700_000_000_000,
  decidedAt: 1_700_000_010_000,
  approvalValid: false,
};

const openDecision: DecisionRecordView = {
  decisionId: SteeringDecisionId.make("dec:2"),
  requestId,
  project: TrimmedNonEmptyString.make("demo-app"),
  stepId,
  title: TrimmedNonEmptyString.make("Approve fresh EAS device build"),
  owner,
  permittedActions: ["approve", "reject"],
  rationale: null,
  alternativesConsidered: [],
  scopeStepIds: [stepId],
  sourceThreadId: threadId,
  intentRevision: FactoryIntentRevision.make(2),
  headRevision: TrimmedNonEmptyString.make("head2222"),
  build: TrimmedNonEmptyString.make("build-2"),
  supersedes: SteeringDecisionId.make("dec:1"),
  supersededBy: null,
  state: "open",
  action: null,
  openedAtMs: 1_700_000_020_000,
  decidedAt: null,
  approvalValid: false,
};

describe("DecisionRecordDrawer (B2-11)", () => {
  it("keeps the approval destination when the review remounts", async () => {
    const actionRef = createRef<HTMLButtonElement>();
    await using screen = await render(
      <DecisionDraftProvider enabled>
        <DecisionRecordDrawer decisions={[openDecision]} onDecide={vi.fn()} />
      </DecisionDraftProvider>,
    );
    await userEvent.fill(screen.getByTestId("decision-rationale-input-dec:2"), "Checked");
    await userEvent.click(screen.getByTestId("decision-approve-button-dec:2"));
    await screen.rerender(
      <DecisionDraftProvider enabled>
        <button ref={actionRef}>Add</button>
        <DecisionRecordDrawer
          key="reviewed"
          decisions={[{ ...openDecision, action: "approve", state: "closed", approvalValid: true }]}
          nextStep={{ decisionId: openDecision.decisionId, content: "Approved", actionRef }}
        />
      </DecisionDraftProvider>,
    );
    expect(actionRef.current).toHaveFocus();
  });

  it("keeps an unsent note apart from the accepted reason and the next decision", async () => {
    const onDecide = vi.fn();
    const answered = {
      ...openDecision,
      state: "closed",
      action: "approve",
      approvalValid: true,
      rationale: "Looks good.",
    } as const;
    const next = { ...openDecision, decisionId: SteeringDecisionId.make("dec:3") };
    await using screen = await render(
      <DecisionRecordDrawer decisions={[openDecision]} onDecide={onDecide} />,
    );
    await userEvent.fill(
      screen.getByTestId("decision-rationale-input-dec:2"),
      "Please make the heading",
    );
    await screen.rerender(
      <DecisionRecordDrawer decisions={[answered, next]} onDecide={onDecide} />,
    );
    await expect.element(screen.getByText("Someone answered while you were writing")).toBeVisible();
    await expect
      .element(screen.getByTestId("decision-rationale-dec:2"))
      .toHaveTextContent("Looks good.");
    await expect.element(screen.getByText("Please make the heading")).toBeVisible();
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    try {
      await screen.getByRole("button", { name: "Copy" }).click();
      expect(copy).toHaveBeenCalledExactlyOnceWith("Please make the heading");
    } finally {
      copy.mockRestore();
    }
    await screen.getByTestId("decision-toggle-dec:3").click();
    await expect.element(screen.getByTestId("decision-rationale-input-dec:3")).toHaveValue("");
    await screen.getByTestId("decision-toggle-dec:2").click();
    await screen.getByRole("button", { name: "Dismiss" }).click();
    expect(screen.container.textContent).not.toContain("Please make the heading");
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("keeps Stop here available when a ticket correction is over budget", async () => {
    const onDecide = vi.fn();
    const sendBack = {
      candidateId: "build",
      tickets: [
        { id: "a", title: "Heading", rebuilds: 2 },
        { id: "b", title: "List", rebuilds: 1 },
      ],
      version: 2,
      previousNote: "Change the title",
      blocked: "This request has used its budget.",
    };
    await using screen = await render(
      <DecisionRecordDrawer
        decisions={[
          { ...supersededDecision, sentBackNote: sendBack.previousNote },
          { ...openDecision, sendBack },
        ]}
        onDecide={onDecide}
      />,
    );
    await expect.element(screen.getByTestId("decision-badge-dec:1")).toHaveTextContent("Sent back");
    await expect.element(screen.getByText("Change the title", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("Version 2, after your note: Change the title"))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Approve this build" })).toBeDisabled();
    await userEvent.fill(
      screen.getByTestId("decision-rationale-input-dec:2"),
      "Use a shorter list",
    );
    expect(screen.container.textContent).toContain("1 open");
    const fix = screen.getByRole("button", { name: "Send back with a note" });
    await expect.element(fix).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Stop here" })).toBeEnabled();
    await screen.rerender(
      <DecisionRecordDrawer
        decisions={[{ ...openDecision, sendBack: { ...sendBack, blocked: null } }]}
        onDecide={onDecide}
      />,
    );
    await expect.element(fix).toBeDisabled();
    await expect.element(screen.getByRole("radio", { name: "Heading" })).not.toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: "List" }));
    expect(screen.container.textContent).toContain("1 open");
    await userEvent.click(fix);
    expect(onDecide).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "send_back",
        correction: { candidateId: "build", ticketId: "b" },
        rationale: "Use a shorter list",
      }),
    );
  });
  it("clears the previous ticket when a general note replaces a linked fix", async () => {
    const fill = createRef<(decision: DecisionRecordView, note: string, ticket?: string) => void>();
    const decision = {
      ...openDecision,
      sendBack: {
        candidateId: "build",
        tickets: [
          { id: "a", title: "Heading", rebuilds: 1 },
          { id: "b", title: "List", rebuilds: 1 },
        ],
        version: 1,
        previousNote: null,
        blocked: null,
      },
    };
    const onDecide = vi.fn();
    await using screen = await render(
      <DecisionRecordDrawer decisions={[decision]} fillCorrection={fill} onDecide={onDecide} />,
    );
    const fix = screen.getByRole("button", { name: "Send back with a note" });
    const list = screen.getByRole("radio", { name: "List" });
    fill.current?.(decision, "Shorter list", "b");
    await expect.element(list).toBeChecked();
    await expect.element(fix).toBeEnabled();
    fill.current?.(decision, "More space");
    await expect.element(list).not.toBeChecked();
    await expect.element(fix).toBeDisabled();
    await screen.rerender(
      <DecisionRecordDrawer
        decisions={[
          {
            ...decision,
            sendBack: { ...decision.sendBack, tickets: decision.sendBack.tickets.slice(0, 1) },
          },
        ]}
        fillCorrection={fill}
        onDecide={onDecide}
      />,
    );
    await expect.element(screen.getByRole("radio", { name: "Heading" })).toBeChecked();
    await userEvent.click(fix);
    expect(onDecide).toHaveBeenCalledWith(
      expect.objectContaining({ correction: { candidateId: "build", ticketId: "a" } }),
    );
  });
  it("shows rationale, rejected alternatives, superseded-by link, and invokes typed Approve/Reject", async () => {
    const onDecide = vi.fn();

    await using screen = await render(
      <DecisionRecordDrawer decisions={[supersededDecision, openDecision]} onDecide={onDecide} />,
    );

    await expect.element(screen.getByTestId("decision-approve-button-dec:2")).toBeDisabled();
    expect(screen.getByTestId("decision-details-dec:2").element().textContent).toContain(
      "head1111",
    );
    await userEvent.click(screen.getByTestId("decision-toggle-dec:1"));
    await expect
      .element(screen.getByTestId("decision-badge-dec:1"))
      .toHaveTextContent("Superseded");
    expect(screen.getByTestId("decision-rationale-dec:1").element().textContent).toContain(
      "Initially attempted JS-only OTA update",
    );
    expect(screen.getByTestId("decision-alternatives-dec:1").element().textContent).toContain(
      "Full EAS ad-hoc build",
    );
    expect(screen.getByTestId("decision-details-dec:1").element().textContent).toContain(
      "head1111",
    );

    // Click Superseded-by link to jump directly to dec:2.
    await userEvent.click(screen.getByTestId("decision-superseded-link-dec:1"));

    expect(screen.getByTestId("decision-details-dec:2").element().textContent).toContain(
      "head2222",
    );

    await userEvent.type(
      screen.getByTestId("decision-rationale-input-dec:2"),
      "Native camera plugin requires a fresh device binary.",
    );
    await userEvent.type(
      screen.getByTestId("decision-alternatives-input-dec:2"),
      "Skip device testing\nForce incompatible OTA",
    );
    await userEvent.click(screen.getByTestId("decision-approve-button-dec:2"));

    expect(onDecide).toHaveBeenCalledWith({
      decisionId: openDecision.decisionId,
      action: "approve",
      seenBinding: {
        intentRevision: openDecision.intentRevision,
        headRevision: openDecision.headRevision,
        build: openDecision.build,
      },
      rationale: "Native camera plugin requires a fresh device binary.",
      alternativesConsidered: ["Skip device testing", "Force incompatible OTA"],
    });
    await screen.rerender(
      <DecisionRecordDrawer
        decisions={[
          {
            ...openDecision,
            action: "approve",
            state: "closed",
            approvalValid: true,
            rationale: "Native camera plugin requires a fresh device binary.",
          },
        ]}
        onDecide={onDecide}
      />,
    );
    expect(screen.container.textContent).not.toContain("Someone answered while you were writing");
  });

  it("says why approval waits until a rationale is written", async () => {
    await using screen = await render(
      <DecisionRecordDrawer decisions={[openDecision]} onDecide={vi.fn()} />,
    );
    const approve = screen.getByTestId("decision-approve-button-dec:2");
    await expect.element(approve).toBeDisabled();
    await expect.element(approve).toHaveAccessibleDescription("Write a short note first.");
    await expect.element(screen.getByText("Write a short note first.")).toBeVisible();
    await userEvent.type(screen.getByTestId("decision-rationale-input-dec:2"), "  ");
    await expect.element(screen.getByText("Write a short note first.")).toBeVisible();
    await userEvent.type(screen.getByTestId("decision-rationale-input-dec:2"), "Verified");
    await expect.element(approve).toBeEnabled();
    expect(screen.container.textContent).not.toContain("Write a short note first.");
  });
  it("asks for a note only to reject when the build passed every check", async () => {
    const onDecide = vi.fn();
    await using screen = await render(
      <DecisionRecordDrawer
        decisions={[{ ...openDecision, approvalNoteOptional: true }]}
        onDecide={onDecide}
      />,
    );
    const reject = screen.getByTestId("decision-reject-button-dec:2");
    await expect.element(reject).toBeDisabled();
    await expect
      .element(reject)
      .toHaveAccessibleDescription("Anything other than approving needs a short note first.");
    await userEvent.click(screen.getByTestId("decision-approve-button-dec:2"));
    expect(onDecide).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: "approve", rationale: "" }),
    );
  });

  it("moves keyboard focus to the linked decision in both directions", async () => {
    await using screen = await render(
      <DecisionRecordDrawer decisions={[supersededDecision, openDecision]} />,
    );

    screen.getByRole("button", { name: "Supersedes dec:1" }).element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByTestId("decision-toggle-dec:1")).toHaveFocus();
    await userEvent.keyboard("{Tab}");
    await expect.element(screen.getByTestId("decision-superseded-link-dec:1")).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByTestId("decision-toggle-dec:2")).toHaveFocus();
  });

  it("keeps a rationale on failure but never carries it to a different build", async () => {
    const onDecide = vi.fn().mockRejectedValue(new Error("disconnected"));
    await using screen = await render(
      <DecisionRecordDrawer decisions={[openDecision]} onDecide={onDecide} />,
    );
    const input = screen.getByTestId("decision-rationale-input-dec:2");
    await userEvent.type(input, "Missing screenshots");
    await userEvent.click(screen.getByTestId("decision-reject-button-dec:2"));
    await expect.element(screen.getByRole("alert")).toBeVisible();
    await expect.element(input).toHaveValue("Missing screenshots");
    expect(onDecide).toHaveBeenCalledWith(
      expect.objectContaining({ action: "reject", rationale: "Missing screenshots" }),
    );
    await screen.rerender(
      <DecisionRecordDrawer
        decisions={[{ ...openDecision, build: TrimmedNonEmptyString.make("new-build") }]}
        onDecide={onDecide}
      />,
    );
    await expect.element(input).toHaveValue("");
    expect(screen.container.textContent).toContain("1 open");
    await expect.element(screen.getByTestId("decision-reject-button-dec:2")).toBeDisabled();
    await screen.rerender(
      <DecisionRecordDrawer
        decisions={[openDecision]}
        canDecide={() => false}
        onDecide={onDecide}
      />,
    );
    expect(screen.container.textContent).not.toContain("1 open");
    expect(screen.getByTestId("decision-approve-button-dec:2").query()).toBeNull();
    expect(screen.getByTestId("decision-reject-button-dec:2").query()).toBeNull();
  });
});
