import {
  FactoryRequestId,
  FactoryRunId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  Sha256Hex,
  TrimmedNonEmptyString,
  WorkItemId,
  type FactoryWorkItem,
  type IntakeCursorState,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { WorkItemQueuePanel } from "./WorkItemQueuePanel";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const HASH_64 = Sha256Hex.make("b".repeat(64));

const makeWorkItem = (overrides: Partial<FactoryWorkItem>): FactoryWorkItem => ({
  workItemId: WorkItemId.make("wi:1"),
  projectId: PROJECT_ALPHA,
  source: TrimmedNonEmptyString.make("bugsnag"),
  incidentKey: TrimmedNonEmptyString.make("err-404"),
  occurrenceKey: TrimmedNonEmptyString.make("initial:2026-12-08"),
  trigger: "first_seen",
  idempotencyKey: TrimmedNonEmptyString.make("inst/project-alpha/bugsnag/err-404/v1/first_seen"),
  redactedSummary: "NullPointerException in checkout flow [redacted email]",
  sourceRecordUrl: TrimmedNonEmptyString.make("https://app.bugsnag.example.test/errors/err-404"),
  externalPayloadRef: {
    digestSha256: HASH_64,
    redactedFieldCount: NonNegativeInt.make(3),
    vendorEventId: TrimmedNonEmptyString.make("evt-1"),
  },
  severity: "critical",
  firstSeenAtMs: NonNegativeInt.make(1_700_000_000_000),
  lastSeenAtMs: NonNegativeInt.make(1_700_000_060_000),
  occurrenceCount: PositiveInt.make(4),
  workflowRunId: FactoryRunId.make("run:triage-1"),
  requestId: FactoryRequestId.make("req:triage-1"),
  createdAtMs: NonNegativeInt.make(1_700_000_000_000),
  updatedAtMs: NonNegativeInt.make(1_700_000_060_000),
  ...overrides,
});

describe("WorkItemQueuePanel (C2-1 / C2-2 / C2-4 / C2-5 / C2-8)", () => {
  it("renders unified Manual, Bugsnag, and Sentry work items, filters by source, and triggers connector polling", async () => {
    const items: ReadonlyArray<FactoryWorkItem> = [
      makeWorkItem({
        workItemId: WorkItemId.make("wi:bugsnag"),
        source: TrimmedNonEmptyString.make("bugsnag"),
        severity: "critical",
        occurrenceCount: PositiveInt.make(4),
      }),
      makeWorkItem({
        workItemId: WorkItemId.make("wi:sentry"),
        source: TrimmedNonEmptyString.make("sentry"),
        incidentKey: TrimmedNonEmptyString.make("sentry-991"),
        trigger: "reopened",
        severity: "high",
        redactedSummary: "Hydration mismatch on mobile cart",
        sourceRecordUrl: TrimmedNonEmptyString.make("https://sentry.example.test/issues/991"),
        occurrenceCount: PositiveInt.make(2),
      }),
      makeWorkItem({
        workItemId: WorkItemId.make("wi:manual"),
        source: TrimmedNonEmptyString.make("manual"),
        incidentKey: TrimmedNonEmptyString.make("pm-push-7"),
        trigger: "manual",
        severity: "medium",
        redactedSummary: "Add dark mode contrast toggle to settings",
        sourceRecordUrl: null,
        externalPayloadRef: {
          digestSha256: HASH_64,
          redactedFieldCount: NonNegativeInt.make(0),
          vendorEventId: null,
        },
        occurrenceCount: PositiveInt.make(1),
      }),
    ];

    const cursors: ReadonlyArray<IntakeCursorState> = [
      {
        projectId: PROJECT_ALPHA,
        pluginName: TrimmedNonEmptyString.make("factory.intake.bugsnag"),
        cursorToken: "cursor-abc",
        lastPolledAtMs: NonNegativeInt.make(1_700_000_000_000),
        rateLimitResetAtMs: null,
        backoffAttempt: NonNegativeInt.make(0),
        enabled: true,
      },
      {
        projectId: PROJECT_ALPHA,
        pluginName: TrimmedNonEmptyString.make("factory.intake.sentry"),
        cursorToken: "cursor-def",
        lastPolledAtMs: NonNegativeInt.make(1_700_000_000_000),
        rateLimitResetAtMs: NonNegativeInt.make(1_700_000_090_000),
        backoffAttempt: NonNegativeInt.make(2),
        enabled: true,
      },
    ];

    const onTriggerPollNow = vi.fn();

    await using screen = await render(
      <WorkItemQueuePanel
        projectId={PROJECT_ALPHA}
        workItems={items}
        cursors={cursors}
        onTriggerPollNow={onTriggerPollNow}
      />,
    );

    await expect.element(screen.getByTestId("work-item-count")).toHaveTextContent("3");
    await expect
      .element(screen.getByTestId("work-item-occurrences-wi:bugsnag"))
      .toHaveTextContent("×4");
    await expect
      .element(screen.getByTestId("work-item-redacted-wi:bugsnag"))
      .toHaveTextContent("3 fields redacted");
    await expect.element(screen.getByTestId("work-item-link-wi:bugsnag")).toBeVisible();
    await expect
      .element(screen.getByTestId("intake-cursor-backoff-factory.intake.sentry"))
      .toHaveTextContent("backoff ×2");

    // Filter to Sentry items only.
    await userEvent.click(screen.getByTestId("work-item-filter-sentry"));
    await expect.element(screen.getByTestId("work-item-count")).toHaveTextContent("1");
    expect(screen.container.querySelector('[data-testid="work-item-wi:bugsnag"]')).toBeNull();
    await expect.element(screen.getByTestId("work-item-wi:sentry")).toBeVisible();

    // Trigger immediate poll on Bugsnag connector.
    await userEvent.click(screen.getByTestId("intake-poll-now-factory.intake.bugsnag"));
    expect(onTriggerPollNow).toHaveBeenCalledWith({
      projectId: PROJECT_ALPHA,
      pluginName: "factory.intake.bugsnag",
    });
  });
});
