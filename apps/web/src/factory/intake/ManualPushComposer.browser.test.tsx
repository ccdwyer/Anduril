import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  WorkItemId,
  FactoryIntakeError,
  type FactoryIntakeSubmitManualPushResult,
} from "@t3tools/contracts/factoryIntake";
import { approvedSubmitInput } from "@t3tools/shared/factoryApprovedSubmission";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ManualPushComposer } from "./ManualPushComposer";

const PROJECT_ALPHA = ProjectId.make("project-alpha");

describe("ManualPushComposer (C2-2)", () => {
  it("validates required inputs and submits a typed ManualPmPushInput producing a unified work-item receipt", async () => {
    const result: FactoryIntakeSubmitManualPushResult = {
      deduplicated: false,
      workItem: {
        workItemId: WorkItemId.make("wi:manual-42"),
        projectId: PROJECT_ALPHA,
        source: TrimmedNonEmptyString.make("manual"),
        incidentKey: TrimmedNonEmptyString.make("pm-push-1-checkout-button"),
        occurrenceKey: TrimmedNonEmptyString.make("v1"),
        trigger: "manual",
        idempotencyKey: TrimmedNonEmptyString.make(
          "inst/project-alpha/manual/pm-push-1-checkout-button/v1/manual",
        ),
        redactedSummary: "Fix checkout button spacing on iOS Safari",
        sourceRecordUrl: null,
        externalPayloadRef: {
          digestSha256: Sha256Hex.make("c".repeat(64)),
          redactedFieldCount: NonNegativeInt.make(0),
          vendorEventId: null,
        },
        severity: "high",
        firstSeenAtMs: NonNegativeInt.make(1_700_000_000_000),
        lastSeenAtMs: NonNegativeInt.make(1_700_000_000_000),
        occurrenceCount: PositiveInt.make(1),
        workflowRunId: null,
        requestId: null,
        createdAtMs: NonNegativeInt.make(1_700_000_000_000),
        updatedAtMs: NonNegativeInt.make(1_700_000_000_000),
      },
    };

    const onSubmitManualPush = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(result);
    const draftKey = "manual-push-test";
    window.sessionStorage.removeItem(draftKey);

    await using screen = await render(
      <ManualPushComposer
        projectId={PROJECT_ALPHA}
        draftKey={draftKey}
        defaultOpen
        onSubmitManualPush={onSubmitManualPush}
      />,
    );

    // Empty submit shows validation error.
    await userEvent.click(screen.getByTestId("manual-push-submit-button"));
    await expect
      .element(screen.getByTestId("manual-push-error"))
      .toHaveTextContent("Title is required.");
    expect(onSubmitManualPush).not.toHaveBeenCalled();

    // Fill out form and submit.
    await userEvent.fill(screen.getByTestId("manual-push-title-input"), "Checkout button");
    await userEvent.selectOptions(screen.getByTestId("manual-push-severity-select"), "high");
    await userEvent.fill(
      screen.getByTestId("manual-push-summary-input"),
      "Fix checkout button spacing on iOS Safari",
    );
    await userEvent.clear(screen.getByTestId("manual-push-platforms-input"));
    await userEvent.fill(screen.getByTestId("manual-push-platforms-input"), "web, ios");
    await userEvent.click(screen.getByTestId("manual-push-submit-button"));

    await expect.element(screen.getByTestId("manual-push-error")).toBeVisible();
    const firstId = onSubmitManualPush.mock.calls[0]![0].clientSubmissionId;
    await screen.unmount();
    await using retry = await render(
      <ManualPushComposer
        projectId={PROJECT_ALPHA}
        draftKey={draftKey}
        defaultOpen
        onSubmitManualPush={onSubmitManualPush}
      />,
    );
    await expect
      .element(retry.getByTestId("manual-push-title-input"))
      .toHaveValue("Checkout button");
    await expect
      .element(retry.getByTestId("manual-push-error"))
      .toHaveTextContent(
        "We couldn't confirm this was queued. It may or may not be queued. Check the queue, or submit again without editing: that never queues it twice. Edits start a new submission.",
      );
    expect(retry.container.textContent).not.toMatch(/unknown/i);
    expect(retry.container.textContent).toContain(firstId);
    await userEvent.fill(retry.getByTestId("manual-push-title-input"), " Checkout button ");
    await userEvent.fill(
      retry.getByTestId("manual-push-summary-input"),
      "Fix checkout button spacing on iOS Safari\n",
    );
    await userEvent.fill(retry.getByTestId("manual-push-platforms-input"), "web,ios, ");
    expect.soft(retry.container.textContent).toContain(firstId);
    await userEvent.click(retry.getByTestId("manual-push-submit-button"));
    expect.soft(onSubmitManualPush.mock.calls[1]![0]).toEqual(onSubmitManualPush.mock.calls[0]![0]);
    expect(onSubmitManualPush.mock.calls[1]![0].clientSubmissionId).toBe(firstId);
    expect(window.sessionStorage.getItem(draftKey)).toBeNull();
    expect(onSubmitManualPush).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_ALPHA,
        title: "Checkout button",
        summary: "Fix checkout button spacing on iOS Safari",
        severity: "high",
        targetPlatforms: ["web", "ios"],
      }),
    );

    await expect
      .element(retry.getByTestId("manual-push-receipt"))
      .toHaveTextContent("Queued work item wi:manual-42.");
    await userEvent.fill(retry.getByTestId("manual-push-title-input"), "Checkout button");
    await userEvent.fill(retry.getByTestId("manual-push-summary-input"), "Second change");
    await userEvent.click(retry.getByTestId("manual-push-submit-button"));
    expect(onSubmitManualPush.mock.calls[2]![0].clientSubmissionId).not.toBe(firstId);
  });

  it("recovers the pending draft after storage fills up and the PM reopens the chat", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const props = {
      projectId: PROJECT_ALPHA,
      draftKey: "manual-push-quota",
      defaultOpen: true,
      onSubmitManualPush: submit,
    };
    window.sessionStorage.removeItem(props.draftKey);
    await using first = await render(<ManualPushComposer {...props} />);
    await userEvent.fill(first.getByTestId("manual-push-title-input"), "Checkout");
    const write = Storage.prototype.setItem;
    const unavailable = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key === props.draftKey) throw new DOMException("Full", "QuotaExceededError");
      write.call(this, key, value);
    });
    try {
      await userEvent.fill(first.getByTestId("manual-push-summary-input"), "Confirm price");
      await userEvent.click(first.getByTestId("manual-push-submit-button"));
    } finally {
      unavailable.mockRestore();
    }
    await first.unmount();
    await using retry = await render(<ManualPushComposer {...props} />);
    expect(retry.getByTestId("manual-push-error").query()?.textContent).toContain(
      "We couldn't confirm this was queued.",
    );
    await userEvent.click(retry.getByTestId("manual-push-submit-button"));
    expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
    window.sessionStorage.removeItem(props.draftKey);
  });

  it("warns during an interrupted submit and keeps a newer draft after late refusal", async () => {
    const response = Promise.withResolvers<void>();
    const props = {
      projectId: PROJECT_ALPHA,
      draftKey: "manual-push-interrupted",
      defaultOpen: true,
      onSubmitManualPush: () => response.promise,
    };
    window.sessionStorage.removeItem(props.draftKey);
    await using first = await render(<ManualPushComposer {...props} />);
    await userEvent.fill(first.getByTestId("manual-push-title-input"), "Checkout");
    await userEvent.fill(first.getByTestId("manual-push-summary-input"), "Old intent");
    await userEvent.click(first.getByTestId("manual-push-submit-button"));
    await first.unmount();
    await using next = await render(<ManualPushComposer {...props} />);
    expect(next.getByTestId("manual-push-error").query()?.textContent ?? "").toContain(
      "We couldn't confirm this was queued.",
    );
    await userEvent.fill(next.getByTestId("manual-push-summary-input"), "New intent");
    response.reject(new Error("Rejected"));
    await response.promise.catch(() => undefined);
    await next.unmount();
    await using reopened = await render(<ManualPushComposer {...props} />);
    await expect
      .element(reopened.getByTestId("manual-push-summary-input"))
      .toHaveValue("New intent");
    expect(reopened.getByTestId("manual-push-error").query()).toBeNull();
    window.sessionStorage.removeItem(props.draftKey);
  });

  it("retains a failed pin, blocks stale retries and generates new IDs only for an explicit change", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const draftKey = "owner-workflow-test";
    window.sessionStorage.removeItem(draftKey);
    const props = {
      projectId: PROJECT_ALPHA,
      draftKey,
      defaultOpen: true,
      onSubmitManualPush: submit,
    };
    const workflow = {
      workflowId: WorkflowDefId.make("ship"),
      version: 2,
      canonicalSha256: Sha256Hex.make("a".repeat(64)),
    };
    const summary = {
      workflowId: workflow.workflowId,
      projectId: PROJECT_ALPHA,
      activeVersion: 2,
      latestVersion: 2,
      name: null,
      updatedAtMs: 0,
      canonicalSha256: workflow.canonicalSha256,
    };
    await using screen = await render(<ManualPushComposer {...props} workflows={[summary]} />);
    await userEvent.fill(screen.getByTestId("manual-push-title-input"), "Title");
    await userEvent.fill(screen.getByTestId("manual-push-summary-input"), "Details");
    await userEvent.selectOptions(
      screen.getByTestId("manual-push-workflow"),
      JSON.stringify(workflow),
    );
    await userEvent.click(screen.getByTestId("manual-push-submit-button"));
    await userEvent.click(screen.getByTestId("manual-push-submit-button"));
    expect(submit.mock.calls[0]![0]).toEqual(submit.mock.calls[1]![0]);
    expect(submit.mock.calls[0]![0].workflow).toEqual(workflow);
    await screen.unmount();
    const changed = { ...summary, canonicalSha256: Sha256Hex.make("b".repeat(64)) };
    await using retry = await render(<ManualPushComposer {...props} workflows={[changed]} />);
    await expect.element(retry.getByTestId("manual-push-submit-button")).toBeDisabled();
    await expect.element(retry.getByTestId("manual-push-title-input")).toHaveValue("Title");
    await userEvent.selectOptions(
      retry.getByTestId("manual-push-workflow"),
      JSON.stringify({ ...workflow, canonicalSha256: changed.canonicalSha256 }),
    );
    await userEvent.click(retry.getByTestId("manual-push-submit-button"));
    expect(submit.mock.calls[2]![0].clientSubmissionId).not.toBe(
      submit.mock.calls[0]![0].clientSubmissionId,
    );
    expect(submit.mock.calls[2]![0].workflow.canonicalSha256).toBe(changed.canonicalSha256);
    expect(
      retry
        .getByTestId("manual-push-workflow")
        .element()
        .querySelector('option[value=""]')
        ?.hasAttribute("disabled"),
    ).toBe(true);
    window.sessionStorage.removeItem(draftKey);
  });

  it("shows why Accept and queue did not queue, and retries that same submission", async () => {
    const brief = {
      revision: 2,
      hash: "d".repeat(64),
      criteria: [
        {
          criterionId: "c1",
          platform: "web" as const,
          title: "Banner",
          setup: "Open the candidate build.",
          steps: ["Inspect the start screen."],
          expectedObservations: ["Hi"],
        },
      ],
    };
    const submit = vi.fn(async () => undefined);
    const composer = (queueFailure: FactoryIntakeError | "unknown") => (
      <ManualPushComposer
        key={JSON.stringify(queueFailure)}
        projectId={PROJECT_ALPHA}
        approval={{ ...brief, refresh: vi.fn() }}
        renderSetupHelp={(error) => `Help: ${error.reason}`}
        quick={{
          sessionId: "session-9",
          findReceipt: () => undefined,
          statusUnavailable: false,
          statusPending: false,
          statusUnanswered: false,
          refresh: vi.fn(),
          queueFailure,
        }}
        onSubmitManualPush={submit}
      />
    );
    await using screen = await render(composer("unknown"));
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "The brief is accepted, but we couldn't confirm it was queued. It may or may not be queued. Pressing Queue this work again is safe: it never queues it twice.",
      );
    expect(screen.container.textContent).not.toMatch(/unknown|Queued for a build/i);
    await screen.getByTestId("queue-approved-work").click();
    expect(submit).toHaveBeenCalledWith(approvedSubmitInput(PROJECT_ALPHA, "session-9", brief));
    await screen.rerender(
      composer(new FactoryIntakeError({ reason: "repository_required", message: "raw" })),
    );
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Help: repository_required");
  });
});
