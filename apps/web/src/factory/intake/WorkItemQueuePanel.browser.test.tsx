import "../../index.css";
import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  FACTORY_INTAKE_WS_METHODS,
  WorkItemId,
  type FactoryWorkItem,
  type IntakeCursorState,
} from "@t3tools/contracts/factoryIntake";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { useEnvironmentQuery } from "~/state/query";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../test/render";
import { factoryIntakeEnvironment } from "./intakeRpc";
import { WorkItemQueuePanel } from "./WorkItemQueuePanel";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const settings = vi.hoisted(() => ({ timestampFormat: "locale" }));
vi.mock("../../hooks/useSettings", () => ({ useClientSettings: () => settings.timestampFormat }));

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
  it.each(["12-hour", "24-hour"])(
    "uses the %s clock for receipts, polls and retry times",
    async (format) => {
      const item = makeWorkItem({});
      const cursor = {
        projectId: PROJECT_ALPHA,
        pluginName: TrimmedNonEmptyString.make("sentry"),
        enabled: true,
        backoffAttempt: NonNegativeInt.make(1),
        cursorToken: null,
        lastPolledAtMs: NonNegativeInt.make(1_700_000_060_000),
        rateLimitResetAtMs: NonNegativeInt.make(2_000_000_000_000),
      };
      settings.timestampFormat = format;
      try {
        await using screen = await render(
          <WorkItemQueuePanel projectId={PROJECT_ALPHA} workItems={[item]} cursors={[cursor]} />,
        );
        for (const at of [item.createdAtMs, cursor.lastPolledAtMs, cursor.rateLimitResetAtMs])
          expect
            .soft(screen.container.textContent)
            .toContain(new Date(at).toLocaleString(undefined, { hour12: format === "12-hour" }));
      } finally {
        settings.timestampFormat = "locale";
      }
    },
  );

  it("isolates project data, blocks rate-limited polls and recovers from an unconfirmed poll", async () => {
    const foreign = ProjectId.make("foreign");
    const cursor: IntakeCursorState = {
      projectId: PROJECT_ALPHA,
      pluginName: TrimmedNonEmptyString.make("sentry"),
      enabled: true,
      backoffAttempt: NonNegativeInt.make(0),
      cursorToken: null,
      lastPolledAtMs: null,
      rateLimitResetAtMs: null,
    };
    const poll = vi
      .fn()
      .mockRejectedValueOnce(new Error("private credential"))
      .mockResolvedValue(undefined);
    const item = makeWorkItem({
      workflowRunId: null,
      sourceRecordUrl: TrimmedNonEmptyString.make("https://user:password@example.org"),
    });
    await using screen = await render(
      <WorkItemQueuePanel
        projectId={PROJECT_ALPHA}
        workItems={[
          item,
          makeWorkItem({
            workItemId: WorkItemId.make("foreign"),
            projectId: foreign,
            redactedSummary: "foreign incident",
          }),
          makeWorkItem({ workItemId: WorkItemId.make("linked") }),
        ]}
        cursors={[
          cursor,
          { ...cursor, pluginName: TrimmedNonEmptyString.make("factory.intake.manual") },
          { ...cursor, pluginName: TrimmedNonEmptyString.make("foreign"), projectId: foreign },
          {
            ...cursor,
            pluginName: TrimmedNonEmptyString.make("bugsnag"),
            rateLimitResetAtMs: NonNegativeInt.make(2_000_000_000_000),
            backoffAttempt: NonNegativeInt.make(2),
          },
        ]}
        operations={[
          {
            workItemId: item.workItemId,
            projectId: PROJECT_ALPHA,
            requestId: item.requestId,
            chatId: null,
            workflow: "triage",
            runId: null,
            currentNode: null,
            intake: "failed",
            attempts: NonNegativeInt.make(5),
            run: null,
            execution: null,
            verification: null,
            pendingApprovals: NonNegativeInt.make(0),
            approver: null,
            requester: null,
            head: null,
            prNumber: null,
            rollback: null,
            spendUsd: null,
            capUsd: null,
            budgetHold: null,
            updatedAtMs: item.updatedAtMs,
          },
        ]}
        onTriggerPollNow={poll}
      />,
    );
    expect(screen.container.textContent).not.toContain("foreign");
    expect(screen.container.textContent).not.toContain("factory.intake.manual");
    await expect.element(screen.getByTestId("intake-poll-now-bugsnag")).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "No run linked (1)" }));
    expect(screen.container.querySelector("a")).toBeNull();
    expect(screen.container.textContent).toContain("Build failed to start");
    expect(screen.container.textContent).toContain("Attempts: 5");
    await expect.element(screen.getByTestId("work-item-count")).toHaveTextContent("1");
    await userEvent.click(screen.getByTestId("intake-poll-now-sentry"));
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(screen.container.textContent).not.toContain("private credential");
    const readback = (lastPolledAtMs: IntakeCursorState["lastPolledAtMs"]) => (
      <WorkItemQueuePanel
        projectId={PROJECT_ALPHA}
        workItems={[item]}
        cursors={[{ ...cursor, lastPolledAtMs }]}
        onTriggerPollNow={poll}
      />
    );
    await screen.rerender(readback(null));
    expect(screen.getByRole("alert").query()).not.toBeNull();
    await screen.rerender(readback(NonNegativeInt.make(1_800_000_000_000)));
    expect(screen.getByRole("alert").query()).toBeNull();
    expect(poll).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByTestId("intake-poll-now-sentry"));
    expect(screen.container.querySelector('[role="alert"]')).toBeNull();
    expect(poll).toHaveBeenCalledTimes(2);
  });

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
    expect(screen.getByTestId("work-item-wi:manual").element().textContent).toContain("wi:manual");
    const details = screen
      .getByTestId("work-item-wi:manual")
      .element()
      .querySelector("details:not([open])");
    expect(details?.textContent).toContain("pm-push-7");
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

    // A source can drop out of the queue window and reappear after the next poll.
    const queue = (workItems: FactoryWorkItem[]) => (
      <WorkItemQueuePanel projectId={PROJECT_ALPHA} workItems={workItems} />
    );
    await screen.rerender(queue(items.filter((item) => item.source === "sentry")));
    expect.soft(screen.getByTestId("work-item-filter-all").query()).not.toBeNull();
    await screen.rerender(queue(items.filter((item) => item.source !== "sentry")));
    expect
      .soft(screen.getByTestId("work-item-filter-all").element())
      .toHaveAttribute("aria-pressed", "true");
    await screen.rerender(queue([...items]));
    expect.soft(screen.getByTestId("work-item-count").element().textContent).toBe("3");
    expect.soft(screen.getByTestId("work-item-wi:manual").query()).not.toBeNull();
  });

  it("says a build failed to start, with the reason only where the server sent one", async () => {
    const item = makeWorkItem({
      source: TrimmedNonEmptyString.make("manual"),
      workflowRunId: null,
    });
    const reason = "Setup required: publish factory.intake.triage in this project.";
    const operation = (intake: "retry_pending" | "failed", startError: string | null) => ({
      workItemId: item.workItemId,
      projectId: PROJECT_ALPHA,
      requestId: item.requestId,
      chatId: null,
      workflow: "triage",
      runId: null,
      currentNode: null,
      intake,
      attempts: NonNegativeInt.make(intake === "failed" ? 5 : 2),
      startError,
      run: null,
      execution: null,
      verification: null,
      pendingApprovals: NonNegativeInt.make(0),
      approver: null,
      requester: null,
      head: null,
      prNumber: null,
      rollback: null,
      spendUsd: null,
      capUsd: null,
      budgetHold: null,
      updatedAtMs: item.updatedAtMs,
    });
    const queue = (intake: "retry_pending" | "failed", startError: string | null) => (
      <WorkItemQueuePanel
        projectId={PROJECT_ALPHA}
        workItems={[item]}
        operations={[operation(intake, startError)]}
      />
    );
    await using screen = await render(queue("retry_pending", reason));
    const text = () => screen.container.textContent;
    expect(text()).toContain("Build failed to start. Factory retries it automatically.");
    expect(text()).toContain(`Reason: ${reason}`);
    expect(text()).toContain("Fix the cause and the next retry picks it up.");
    await screen.rerender(queue("retry_pending", null));
    expect(text()).not.toContain("Reason:");
    expect(text()).toContain(
      "If it keeps failing, a project owner can see why on the project board.",
    );
    await screen.rerender(queue("failed", reason));
    expect(text()).toContain("Build failed to start. Attempts: 5.");
    expect(text()).toContain(`Reason: ${reason}`);
    expect(text()).toContain("Fix the cause, then ask the requester to submit again.");
    await screen.rerender(queue("failed", null));
    expect(text()).not.toContain("Reason:");
    expect(text()).toContain(
      "A project owner can see why on the project board and start it again.",
    );
    expect(text()).not.toMatch(/Waiting|waiting/);
    await screen.rerender(
      <WorkItemQueuePanel
        projectId={PROJECT_ALPHA}
        workItems={[item]}
        operations={[{ ...operation("retry_pending", null), workerPaused: true }]}
      />,
    );
    expect(text()).toContain(
      "Paused on this server · A project owner or operator can choose Resume in Connections → Workers → This server. Queued builds then start on their own.",
    );
    expect(text()).not.toMatch(/failed to start|Reason:|Fix the cause/);
    for (const [dispatchHold, action] of [
      ["second_review", "Check the pinned Claude model"],
      ["review_builds", "Check the builds switch"],
      ["review_started", "The second review may already have started."],
    ] as const) {
      await screen.rerender(
        <WorkItemQueuePanel
          projectId={PROJECT_ALPHA}
          workItems={[item]}
          operations={[{ ...operation("retry_pending", null), dispatchHold }]}
        />,
      );
      expect(text()).toContain(action);
      if (dispatchHold !== "second_review")
        expect(text()).not.toMatch(/Claude|nothing was run|nothing was charged/i);
    }
    await screen.rerender(
      <WorkItemQueuePanel
        projectId={PROJECT_ALPHA}
        workItems={[item]}
        operations={[
          {
            ...operation("failed", reason),
            stoppedStartAction: "resubmit",
            run: "failed",
            execution: "failed",
            spendUsd: 1.25,
          },
        ]}
      />,
    );
    expect(text()).toContain(
      "The build stopped. Review the workflow and any charges, then submit a new request.",
    );
    expect(text()).toContain(reason);
    expect(text()).not.toMatch(/failed to start|nothing was charged|automatically/i);
    for (const owner of [true, false]) {
      await screen.rerender(
        <WorkItemQueuePanel
          projectId={PROJECT_ALPHA}
          workItems={[item]}
          operations={[
            {
              ...operation("failed", owner ? reason : null),
              stoppedStartAction: "retry",
              run: "failed",
              execution: "failed",
              restartable: owner ? "start" : null,
            },
          ]}
        />,
      );
      expect(text()).toContain(
        owner
          ? "Fix the cause, then start it again."
          : "A project owner can see why on the project board and start it again.",
      );
      expect(text().includes(reason)).toBe(owner);
      expect(text()).not.toContain("submit a new request");
    }
  });

  it("picks up the dispatched run in a request chat without a reload", async () => {
    using _environment = installFakeEnvironment([]);
    const requestId = FactoryRequestId.make("req:triage-1");
    const item = makeWorkItem({
      requestId,
      source: TrimmedNonEmptyString.make("manual"),
      workflowRunId: null,
    });
    const pending = {
      workItemId: item.workItemId,
      projectId: PROJECT_ALPHA,
      requestId: item.requestId,
      chatId: null,
      workflow: "triage",
      runId: null,
      currentNode: null,
      intake: "pending" as const,
      attempts: NonNegativeInt.make(0),
      run: null,
      execution: null,
      verification: null,
      pendingApprovals: NonNegativeInt.make(0),
      approver: null,
      requester: null,
      head: null,
      prNumber: null,
      rollback: null,
      spendUsd: null,
      capUsd: null,
      budgetHold: null,
      updatedAtMs: item.updatedAtMs,
    };
    let dispatched = false;
    using _queue = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, () =>
      Effect.succeed(
        dispatched
          ? {
              workItems: [{ ...item, workflowRunId: FactoryRunId.make("run:outer-1") }],
              operations: [
                {
                  ...pending,
                  runId: FactoryRunId.make("run:interpreted-1"),
                  intake: "dispatched" as const,
                  attempts: NonNegativeInt.make(1),
                  run: "waiting_approval" as const,
                  execution: "waiting_approval" as const,
                  verification: "verified" as const,
                },
              ],
            }
          : { workItems: [item], operations: [pending] },
      ),
    );
    function ChatQueue() {
      const queue = useEnvironmentQuery(
        factoryIntakeEnvironment.listWorkItems({
          environmentId: ENVIRONMENT_ID,
          input: { projectId: PROJECT_ALPHA, requestId, includeOperations: true },
        }),
      );
      return (
        <WorkItemQueuePanel
          projectId={PROJECT_ALPHA}
          workItems={queue.data?.workItems ?? []}
          {...(queue.data?.operations ? { operations: queue.data.operations } : {})}
        />
      );
    }
    using _timers = fakeTimers();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ChatQueue />
      </AppAtomRegistryProvider>,
    );
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Waiting for dispatch"));
    expect(screen.container.textContent).toContain("No run linked (1)");
    dispatched = true;
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(screen.container.textContent).toContain("Waiting for dispatch");
    await act(() => vi.advanceTimersByTimeAsync(49_000));
    expect(screen.container.textContent).not.toContain("Waiting for dispatch");
    expect(screen.container.textContent).not.toContain("No run linked");
    expect(screen.container.textContent).toContain("Workflow run run:interpreted-1");
  });
});
