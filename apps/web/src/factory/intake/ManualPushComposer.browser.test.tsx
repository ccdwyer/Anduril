import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  Sha256Hex,
  TrimmedNonEmptyString,
  WorkItemId,
  type FactoryIntakeSubmitManualPushResult,
} from "@t3tools/contracts";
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

    const onSubmitManualPush = vi.fn().mockResolvedValue(result);

    await using screen = await render(
      <ManualPushComposer
        projectId={PROJECT_ALPHA}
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
      .element(screen.getByTestId("manual-push-receipt"))
      .toHaveTextContent("Queued work item wi:manual-42.");
  });
});
