import "../../index.css";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { FactoryIntakeError } from "@t3tools/contracts/factoryIntake";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";

import { userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import {
  factoryIntakeEnvironment,
  submitManualPmPush,
  triggerIntakePollNow,
} from "../intake/intakeRpc";
import { FactoryC2Panels } from "./FactoryC2Panels";
import { cancelWorkflowNode, factoryWorkflowCompEnvironment } from "./workflowRpc";

const mock = vi.hoisted(() => ({
  role: "pm",
  activeVersion: 2,
  revision: 1,
  openQuestion: false,
  actor: "alice",
  session: vi.fn(() => "session"),
  listDefinitions: vi.fn(() => "definitions"),
  submit: vi.fn(),
  poll: vi.fn(),
  cancel: vi.fn(),
  listWorkItems: vi.fn(() => "workItems"),
  getCompositionTree: vi.fn(() => "tree"),
  failedQuery: null as string | null,
  refreshing: null as string | null,
  loadingQueue: false,
  refresh: vi.fn(),
  responses: new Map<unknown, unknown>(),
}));
vi.mock(import("../ideation/ideationRpc"), async (original) => ({
  ...(await original()),
  factoryIdeationEnvironment: { getSession: mock.session } as never,
}));
vi.mock(import("../fleet/fleetRpc"), async (original) => ({
  ...(await original()),
  factoryRolesEnvironment: { whoami: () => "whoami", listProjectMembers: () => "access" } as never,
}));
const allowed = Atom.make(true);
const denied = Atom.make(false);
function permissionAtom(id: EnvironmentId) {
  return id === "read-only" ? denied : allowed;
}
vi.mock(import("../intake/intakeRpc"), async (original) => ({
  ...(await original()),
  submitManualPmPush: mock.submit,
  triggerIntakePollNow: mock.poll,
  factoryIntakeEnvironment: {
    ...(await original()).factoryIntakeEnvironment,
    submitManualPush: { permissionAtom },
    triggerPollNow: { permissionAtom },
    listWorkItems: mock.listWorkItems,
    listCursors: () => "cursors",
  } as never,
}));
vi.mock(import("./workflowRpc"), async (original) => ({
  ...(await original()),
  cancelWorkflowNode: mock.cancel,
  factoryWorkflowCompEnvironment: {
    ...(await original()).factoryWorkflowCompEnvironment,
    getCompositionTree: mock.getCompositionTree,
    listPilotWorkflows: () => "pilots",
    cancelNode: { permissionAtom },
  } as never,
}));
vi.mock(import("../activity/state"), async (original) => ({
  ...(await original()),
  factoryActivityEnvironment: { activity: () => "activity" } as never,
}));
vi.mock(import("../authoring/authoringRpc"), async (original) => ({
  ...(await original()),
  factoryAuthoringEnvironment: { listDefinitions: mock.listDefinitions } as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    data:
      query === "whoami"
        ? {
            principal: {
              actorId: mock.actor,
              rolesByProject: mock.role ? { "project-alpha": [mock.role] } : {},
            },
          }
        : query === "access"
          ? { submission: { actorId: mock.actor, projectId: "project-alpha", access: "allowed" } }
          : query === "session"
            ? {
                session: {
                  requestId: "req:pin",
                  projectId: "project-alpha",
                  ownerActorId: "alice",
                  stage: "ready_for_build",
                  questions: mock.openQuestion ? [{ status: "open", audience: "product" }] : [],
                  intentRevision: mock.revision,
                  frozenCriteriaSha256: "c".repeat(64),
                  frozenCriteria: [
                    {
                      criterionId: "one",
                      title: "Update checkout",
                      platform: "ios",
                      expectedObservations: ["Show the total before payment"],
                    },
                  ],
                },
              }
            : query === "definitions"
              ? {
                  definitions: [
                    {
                      projectId: "project-alpha",
                      workflowId: "new-flow",
                      name: "Demo",
                      activeVersion: mock.activeVersion,
                      latestVersion: 3,
                      canonicalSha256: "a".repeat(64),
                    },
                    {
                      projectId: "project-alpha",
                      workflowId: "unpublished",
                      activeVersion: null,
                      latestVersion: 0,
                      canonicalSha256: null,
                    },
                    {
                      projectId: "foreign",
                      workflowId: "other",
                      activeVersion: 1,
                      latestVersion: 1,
                      canonicalSha256: "b".repeat(64),
                    },
                    {
                      projectId: "project-alpha",
                      workflowId: "bad-hash",
                      activeVersion: 2,
                      latestVersion: 2,
                      canonicalSha256: "invalid",
                    },
                  ],
                }
              : (mock.responses.get(query) ?? null),
    failure: null,
    isPending:
      (query === "workItems" && mock.loadingQueue) ||
      (mock.refreshing !== null && query === mock.refreshing),
    error: mock.failedQuery && mock.failedQuery === query ? "private permission detail" : null,
    refresh: () => mock.refresh(query),
  })) as never,
}));

describe("FactoryC2Panels (Wave 2 drop-in composite)", () => {
  it("links a source ticket to its starter request in a full project reply", async () => {
    const projectId = ProjectId.make("project-alpha");
    const requestId = FactoryRequestId.make("starter");
    const item = {
      projectId,
      requestId: null,
      workItemId: "source",
      workflowRunId: "starter",
      source: "sentry",
      severity: "high",
      trigger: "first_seen",
      externalPayloadRef: { redactedFieldCount: 0 },
      sourceRecordUrl: null,
      occurrenceCount: 1,
      lastSeenAtMs: 0,
    };
    mock.responses.set("workItems", {
      workItems: [item, { ...item, workItemId: "other", workflowRunId: "another" }],
      operations: [
        {
          projectId,
          requestId,
          workItemId: "source",
          runId: "inner",
          intake: "dispatched",
          execution: "running",
        },
      ],
    });
    try {
      await using screen = await render(
        <FactoryC2Panels
          environmentId={EnvironmentId.make("env:1")}
          requestId={requestId}
          projectId={projectId}
        />,
      );
      await expect.element(screen.getByTestId("work-item-source")).toBeVisible();
      expect(screen.getByTestId("work-item-other").query()).toBeNull();
      expect(mock.getCompositionTree).toHaveBeenCalledWith({
        environmentId: "env:1",
        input: { rootRunId: "inner" },
      });
    } finally {
      mock.responses.delete("workItems");
    }
  });

  it("waits for queue history before reporting an empty queue or tree", async () => {
    const panels = () => (
      <FactoryC2Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:pin")}
        projectId={ProjectId.make("project-alpha")}
      />
    );
    mock.loadingQueue = true;
    try {
      await using screen = await render(panels());
      for (const history of [null, { workItems: [] }]) {
        mock.responses.set("workItems", history);
        await screen.rerender(panels());
        expect(screen.getByTestId("work-item-empty").query()).toBeNull();
        expect(screen.getByTestId("workflow-tree-empty").query()).toBeNull();
        await expect.element(screen.getByText("Loading history…")).toBeVisible();
      }
      mock.loadingQueue = false;
      await screen.rerender(panels());
      await expect
        .element(screen.getByTestId("work-item-empty"))
        .toHaveTextContent("Request · No tickets yet");
      await expect.element(screen.getByTestId("workflow-tree-empty")).toBeVisible();
      const refresh = screen.getByRole("button", { name: "Refresh", exact: true });
      expect(refresh.query()).not.toBeNull();
      mock.refresh.mockClear();
      await userEvent.click(refresh);
      expect(mock.refresh).toHaveBeenCalledWith("workItems");
      expect(mock.refresh).toHaveBeenCalledWith("cursors");
      mock.responses.set("pilots", {
        workflows: [
          { workflowName: "old-blueprint", version: 1, title: "Old", calls: [], detachedTasks: [] },
        ],
      });
      mock.failedQuery = "pilots";
      await screen.rerender(panels());
      expect.soft(screen.getByTestId("workflow-pilot-list").query()).toBeNull();
      expect
        .soft(screen.container.textContent)
        .toContain("Pilot workflow blueprints · Status unavailable");
      expect.soft(screen.getByTestId("work-item-empty").query()).not.toBeNull();
      mock.refresh.mockClear();
      await userEvent.click(refresh);
      expect.soft(mock.refresh).toHaveBeenCalledWith("pilots");
      mock.failedQuery = null;
      await screen.rerender(panels());
      expect(screen.getByTestId("workflow-pilot-list").query()).not.toBeNull();
      expect(mock.poll).not.toHaveBeenCalled();
      expect(mock.submit).not.toHaveBeenCalled();
    } finally {
      mock.loadingQueue = false;
      mock.failedQuery = null;
      mock.responses.delete("pilots");
      mock.responses.delete("workItems");
    }
  });

  it("offers a first manual work item even without previous intake or workflows", async () => {
    mock.role = "pm";
    mock.listDefinitions.mockClear();
    mock.getCompositionTree.mockClear();
    await using screen = await render(
      <FactoryC2Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:empty")}
        projectId={ProjectId.make("project-alpha")}
      />,
    );

    await expect.element(screen.getByTestId("manual-push-toggle")).toBeVisible();
    await userEvent.click(screen.getByTestId("manual-push-toggle"));
    expect(mock.listDefinitions).not.toHaveBeenCalled();
    expect(mock.getCompositionTree).not.toHaveBeenCalled();
    expect(screen.container.querySelector('[data-testid="manual-push-workflow"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="manual-push-submit-button"]')).toBeNull();
    expect(typeof factoryIntakeEnvironment.getWorkItem).toBe("function");
    expect(typeof submitManualPmPush).toBe("function");
    expect(typeof triggerIntakePollNow).toBe("function");
    expect(typeof factoryWorkflowCompEnvironment.getCompositionTree).toBe("function");
    expect(typeof cancelWorkflowNode).toBe("function");
  });

  it.each([-300_000, 300_000])(
    "checks the poll deadline on the environment clock (%i ms)",
    async (offset) => {
      const environmentId = EnvironmentId.make("env:clock");
      const projectId = ProjectId.make("project-alpha");
      const requestId = FactoryRequestId.make("req:clock");
      const now = 1_800_000_000_000;
      using _clock = fakeTimers({ now });
      const serverTimeMs = now + offset;
      const sample = { requestedAtMs: now, receivedAtMs: now };
      recordServerClock(environmentId, { ...sample, serverTimeMs });
      mock.responses.set("workItems", {
        workItems: [],
        controls: { actorId: "alice", projectId, canPoll: true, canSteer: false },
      });
      mock.responses.set("cursors", {
        cursors: [
          {
            projectId,
            pluginName: "sentry",
            enabled: true,
            backoffAttempt: 1,
            lastPolledAtMs: serverTimeMs - 120_000,
            rateLimitResetAtMs: serverTimeMs + (offset < 0 ? 60_000 : -60_000),
          },
        ],
      });
      try {
        await using screen = await render(
          <FactoryC2Panels {...{ environmentId, projectId, requestId }} />,
        );
        const poll = screen.getByTestId("intake-poll-now-sentry").element();
        expect(poll.hasAttribute("disabled")).toBe(offset < 0);
        if (offset < 0) {
          await act(() => vi.advanceTimersByTimeAsync(60_000));
          expect(poll.hasAttribute("disabled")).toBe(false);
        }
      } finally {
        mock.responses.delete("workItems");
        mock.responses.delete("cursors");
        recordServerClock(environmentId, { ...sample, serverTimeMs: undefined });
      }
    },
  );

  it("shows dispatch guidance and requires matching poll and cancellation receipts", async () => {
    const projectId = ProjectId.make("project-alpha");
    const environmentId = EnvironmentId.make("env:1");
    const cursor = {
      projectId,
      pluginName: "sentry",
      enabled: true,
      backoffAttempt: 0,
      rateLimitResetAtMs: null,
      lastPolledAtMs: null,
    };
    mock.responses.set("cursors", { cursors: [cursor] });
    const linked = {
      projectId,
      requestId: "req:pin",
      source: "manual",
      trigger: "manual",
      severity: "medium",
      externalPayloadRef: { redactedFieldCount: 0 },
      sourceRecordUrl: null,
      occurrenceCount: 1,
      lastSeenAtMs: 0,
    };
    const queue = {
      controls: { actorId: "alice", projectId, canPoll: true, canSteer: true },
      workItems: [
        // Replaying the old submission moves it to the front of the queue.
        { ...linked, workItemId: "old", workflowRunId: "run:old", updatedAtMs: 3 },
        { ...linked, workItemId: "current", workflowRunId: "c2-run:outer", updatedAtMs: 2 },
        {
          projectId,
          workItemId: "wi:1",
          workflowRunId: null,
          source: "sentry",
          severity: "critical",
          trigger: "first_seen",
          externalPayloadRef: { redactedFieldCount: 0 },
          sourceRecordUrl: null,
          occurrenceCount: 1,
          lastSeenAtMs: 0,
        },
      ],
      operations: [
        { projectId, workItemId: "old", execution: "superseded" },
        {
          projectId,
          workItemId: "current",
          requestId: "req:pin",
          runId: "interp-run:current",
          execution: "running",
        },
        { projectId, workItemId: "wi:1", intake: "failed", attempts: 3 },
      ],
    };
    mock.responses.set("workItems", queue);
    const tree = {
      rootRunId: "interp-run:current",
      nodes: [
        {
          parentRunId: "interp-run:current",
          runId: "run:child",
          edgeId: "edge:child",
          edgeKind: "call",
          status: "running",
          workflowName: "validate",
          version: 1,
          slotHandoff: "none",
          budget: null,
          cancellationPolicy: null,
        },
      ],
    };
    mock.responses.set("tree", tree);
    const failure = { _tag: "Failure", cause: "private credential" };
    mock.poll
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce({
        _tag: "Success",
        value: { cursor: { ...cursor, projectId: "foreign" } },
      })
      .mockResolvedValue({ _tag: "Success", value: { cursor } });
    mock.cancel
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce({ _tag: "Success", value: { cancelledRunIds: [] } })
      .mockResolvedValue({ _tag: "Success", value: { cancelledRunIds: ["run:child"] } });
    try {
      await using screen = await render(
        <FactoryC2Panels
          environmentId={environmentId}
          requestId={FactoryRequestId.make("req:pin")}
          projectId={projectId}
        />,
      );
      expect(mock.listWorkItems).toHaveBeenCalledWith({
        environmentId,
        input: { projectId, requestId: "req:pin", includeOperations: true, controlsFor: "alice" },
      });
      expect(screen.getByTestId("work-item-wi:1").query()).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Project", exact: true }));
      expect(mock.listWorkItems).toHaveBeenCalledWith({
        environmentId,
        input: { projectId, includeOperations: true, controlsFor: "alice", limit: 201 },
      });
      await expect.element(screen.getByText(/Build failed to start. Attempts: 3\./)).toBeVisible();
      expect
        .soft(screen.getByTestId("work-item-old").element().textContent)
        .toContain("Replaced by a later run");
      expect(screen.getByTestId("work-item-current").element().textContent).not.toContain(
        "Replaced by a later run",
      );
      expect(mock.getCompositionTree).toHaveBeenLastCalledWith({
        environmentId,
        input: { rootRunId: "interp-run:current" },
      });
      expect(screen.getByTestId("work-item-current").element().textContent).toContain(
        "c2-run:outer",
      );
      expect(screen.getByTestId("workflow-root-run-id").element().textContent).toContain(
        "interp-run:current",
      );
      const poll = screen.getByTestId("intake-poll-now-sentry");
      mock.refresh.mockClear();
      await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));
      expect(mock.refresh).toHaveBeenCalledWith("tree");
      expect(screen.getByTestId("workflow-cancel-root-button").query()).toBeNull();
      await userEvent.click(screen.getByTestId("workflow-cancel-node-run:child"));
      const confirm = screen.getByRole("button", { name: "Confirm cancellation" });
      for (let i = 0; i < 2; i++) {
        await userEvent.click(poll);
        await expect.element(screen.getByText(/Poll unconfirmed/)).toBeVisible();
        await userEvent.click(confirm);
        await expect.element(screen.getByText(/Cancellation unconfirmed/)).toBeVisible();
        expect(screen.container.textContent).not.toContain("private credential");
      }
      await userEvent.click(poll);
      await userEvent.click(confirm);
      await expect.element(screen.getByText(/Check the refreshed run status/)).toBeVisible();
      expect(screen.container.textContent).not.toContain("Poll unconfirmed");
      expect(screen.container.textContent).not.toContain("Cancellation unconfirmed");
      mock.responses.set("tree", {
        rootRunId: "run:old",
        nodes: [{ ...tree.nodes[0], runId: "run:other", parentRunId: "run:old" }],
      });
      await screen.rerender(
        <FactoryC2Panels
          environmentId={environmentId}
          requestId={FactoryRequestId.make("req:pin")}
          projectId={projectId}
        />,
      );
      expect(
        screen.container.querySelector('[data-testid="workflow-cancel-node-run:other"]'),
      ).toBeNull();
      expect(screen.getByTestId("workflow-tree-empty").query()).toBeNull();
      const panels = (id = environmentId) => (
        <FactoryC2Panels
          environmentId={id}
          requestId={FactoryRequestId.make("req:pin")}
          projectId={projectId}
        />
      );
      for (const extra of [
        { runId: "run:other", parentRunId: "run:old" },
        { runId: "run:child", parentRunId: tree.rootRunId },
        { runId: tree.rootRunId, parentRunId: "run:child" },
      ]) {
        mock.responses.set("tree", {
          ...tree,
          nodes: [...tree.nodes, { ...tree.nodes[0], edgeId: "edge:other", ...extra }],
        });
        await screen.rerender(panels());
        expect
          .soft(
            screen.container.querySelectorAll('[data-testid^="workflow-cancel-"]').length,
            extra.runId,
          )
          .toBe(0);
        expect
          .soft(screen.container.textContent)
          .toContain("Could not verify this project’s history");
        expect(screen.getByRole("button", { name: "Refresh", exact: true }).query()).not.toBeNull();
      }
      mock.responses.set("tree", tree);
      const current = queue.operations[1]!;
      mock.responses.set("workItems", {
        ...queue,
        workItems: queue.workItems.map((item) =>
          item.workItemId === "current" ? { ...item, workflowRunId: null } : item,
        ),
        operations: [queue.operations[0], { ...current, intake: "claimed" }, queue.operations[2]],
      });
      mock.getCompositionTree.mockClear();
      await screen.rerender(panels());
      expect.soft(mock.getCompositionTree).toHaveBeenCalledWith({
        environmentId,
        input: { rootRunId: tree.rootRunId },
      });
      const starting = screen.getByTestId("work-item-current").element().textContent;
      expect.soft(starting).not.toContain("Check the board for a run");
      expect.soft(starting).toContain(tree.rootRunId);
      expect.soft(screen.container.textContent).toContain("No run linked (1)");
      expect(screen.getByTestId("workflow-cancel-root-button").query()).toBeNull();
      const held = {
        ...current,
        intake: "retry_pending",
        budgetHoldScope: "project",
        budgetHold: "max_turns",
        budgetHoldRunId: "c2-run:outer",
      };
      const heldQueue = {
        ...queue,
        workItems: [{ ...queue.workItems[1], workflowRunId: null }],
        operations: [held],
      };
      mock.responses.set("tree", { rootRunId: held.budgetHoldRunId, nodes: [] });
      mock.responses.set("workItems", {
        ...heldQueue,
        controls: { ...queue.controls, canSteer: false },
      });
      await screen.rerender(panels());
      const cancelHeld = screen.getByTestId("workflow-cancel-root-button");
      expect(cancelHeld.query()).toBeNull();
      mock.responses.set("workItems", heldQueue);
      await screen.rerender(panels());
      expect(cancelHeld.query()).not.toBeNull();
      mock.responses.set("workItems", {
        ...heldQueue,
        operations: [{ ...held, runId: null }],
      });
      await screen.rerender(panels());
      expect(cancelHeld.query()).not.toBeNull();
      expect.soft(screen.container.textContent).not.toContain("No run linked (1)");
      expect
        .soft(screen.getByTestId("work-item-current").element().textContent)
        .toContain("Dispatch run c2-run:outer");
      mock.responses.set("workItems", {
        ...heldQueue,
        workItems: [queue.workItems[1]],
        operations: [{ ...held, budgetHoldRunId: "other" }],
      });
      await screen.rerender(panels());
      expect(mock.getCompositionTree).toHaveBeenLastCalledWith({
        environmentId,
        input: { rootRunId: tree.rootRunId },
      });
      const resumed = { ...held, intake: "dispatched", run: "waiting_approval" };
      mock.responses.set("workItems", {
        ...heldQueue,
        workItems: [queue.workItems[1]],
        operations: [{ ...resumed, budgetHoldRunId: "other" }],
      });
      await screen.rerender(panels());
      expect(cancelHeld.query()).toBeNull();
      mock.responses.set("workItems", {
        ...heldQueue,
        workItems: [queue.workItems[1]],
        operations: [resumed],
      });
      await screen.rerender(panels());
      expect(cancelHeld.query()).not.toBeNull();
      expect(screen.getByTestId("work-item-current").element().textContent).toContain(
        "The build then goes ahead by itself",
      );
      mock.responses.set("workItems", {
        ...heldQueue,
        workItems: [queue.workItems[1]],
        operations: [{ ...resumed, controlHold: "freeze" }],
      });
      await screen.rerender(panels());
      expect(cancelHeld.query()).not.toBeNull();
      const frozen = screen.getByTestId("work-item-current").element().textContent;
      expect(frozen).toContain("Factory frozen");
      expect(frozen).toContain("Project budget");
      expect(frozen).toContain("Turn limit reached");
      expect(frozen).not.toContain("The build then goes ahead by itself");
      mock.cancel.mockResolvedValueOnce({
        _tag: "Success",
        value: { cancelledRunIds: [held.budgetHoldRunId] },
      });
      await userEvent.click(cancelHeld);
      await userEvent.click(confirm);
      expect(mock.cancel.mock.calls.at(-1)?.[2]).toMatchObject({
        runId: held.budgetHoldRunId,
        reviewedDescendantIds: [],
      });
      mock.responses.set("tree", tree);
      for (const [state, message] of [
        [{ run: "completed" }, "Finished"],
        [{ execution: "merged" }, "Merged"],
        [{ run: "waiting_approval", pendingApprovals: 1, approver: "role:owner" }, "role:owner"],
        [{ run: "waiting_approval", pendingApprovals: 0 }, "No decision is listed for you"],
        [{ execution: "cancelled" }, "Cancelled"],
        [{ execution: "timed_out" }, "Check the failed step"],
        [{ execution: "budget_exceeded", intake: "dispatched" }, "Ask the project owner to review"],
        [{ execution: "remote_unknown_parked", intake: "dispatched" }, "Confirm the remote branch"],
        [{ execution: "pr_changes_requested", intake: "dispatched" }, "Changes requested"],
        [
          { intake: "dispatched", verification: "blocked", webVerifierHold: "disabled" },
          "Ask a project owner to enable the browser check.",
        ],
        [{ intake: "dispatched", repositoryHold: true }, "restore the original repository"],
        [
          { verification: "blocked" },
          "Open Review build to see why verification stopped and what to do next.",
        ],
        [
          { verification: "failed" },
          "A check failed. Your project wasn’t changed. Open Review build to see what’s wrong.",
        ],
        [{ verification: "superseded" }, "Find the latest request revision"],
      ] as const) {
        mock.responses.set("workItems", {
          ...queue,
          operations: [queue.operations[0], { ...current, ...state }, queue.operations[2]],
        });
        await screen.rerender(panels());
        expect
          .soft(screen.getByTestId("work-item-current").element().textContent)
          .toContain(message);
      }
      mock.responses.set("workItems", {
        ...queue,
        operations: [
          queue.operations[0],
          { ...current, intake: "quarantined" },
          { ...queue.operations[2], intake: "settled" },
        ],
      });
      await screen.rerender(panels());
      expect
        .soft(screen.getByTestId("work-item-current").element().textContent)
        .toContain("A project owner can rebuild it");
      const settled = screen.getByTestId("work-item-wi:1").element().textContent;
      expect.soft(settled).toContain("A project owner can reopen this build");
      expect.soft(settled).not.toContain("before queuing again");
      mock.responses.set("workItems", {
        ...queue,
        operations: [
          queue.operations[0],
          current,
          { ...queue.operations[2], intake: "pending", webVerifierHold: "disabled" },
        ],
      });
      await screen.rerender(panels());
      expect(screen.getByTestId("work-item-wi:1").element().textContent).toContain(
        "Ask a project owner to enable the browser check.",
      );
      expect(screen.getByTestId("work-item-wi:1").element().textContent).toContain(
        "This build will resume automatically",
      );
      mock.responses.set("workItems", {
        ...queue,
        operations: [
          queue.operations[0],
          current,
          { ...queue.operations[2], intake: "brief_changed" },
        ],
      });
      await screen.rerender(panels());
      expect(screen.getByTestId("work-item-wi:1").element().textContent).toContain(
        "The brief changed. Review it before starting a new submission.",
      );
      for (const operations of [
        [...queue.operations, { ...current, runId: "interp-run:other" }],
        [queue.operations[0], { ...current, chatId: "other-chat" }],
        [queue.operations[0]],
        [current],
        [{ ...current, workItemId: "old", runId: "interp-run:prior" }, current],
      ]) {
        mock.responses.set("workItems", { ...queue, operations });
        mock.getCompositionTree.mockClear();
        await screen.rerender(panels());
        expect.soft(mock.getCompositionTree).not.toHaveBeenCalled();
        expect(screen.getByTestId("workflow-composition-tree").query()).toBeNull();
        await expect
          .element(screen.getByRole("button", { name: "Refresh", exact: true }))
          .toBeVisible();
      }
      mock.responses.set("workItems", {
        ...queue,
        operations: [...queue.operations, { ...queue.operations[2], attempts: 99 }],
      });
      await screen.rerender(panels());
      expect(screen.container.textContent).not.toContain("Attempts: 99");
      expect(screen.container.textContent).toContain(
        "No build is showing for this yet. Check the board before queuing again.",
      );
      mock.responses.set("workItems", queue);
      mock.failedQuery = "tree";
      mock.refresh.mockClear();
      await screen.rerender(panels());
      await expect.element(screen.getByTestId("work-item-current")).toBeVisible();
      expect(screen.getByTestId("workflow-composition-tree").query()).toBeNull();
      expect(screen.container.textContent).not.toContain("private permission detail");
      await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));
      expect(mock.refresh).toHaveBeenCalledWith("tree");

      for (const query of ["workItems", "whoami", "cursors"]) {
        mock.failedQuery = query;
        mock.refresh.mockClear();
        await screen.rerender(panels());
        expect(screen.container.textContent).not.toContain("private permission detail");
        expect(screen.container.querySelector('[data-testid="intake-poll-now-sentry"]')).toBeNull();
        expect(screen.container.querySelector('[data-testid="work-item-current"]')).toBeNull();
        expect(
          screen.container.querySelector('[data-testid="workflow-cancel-node-run:child"]'),
        ).toBeNull();
        await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));
        expect(mock.refresh).toHaveBeenCalledWith(query);
      }
      mock.failedQuery = null;
      for (const query of ["whoami", "workItems", "tree", "cursors"]) {
        mock.refreshing = query;
        await screen.rerender(panels());
        expect(screen.getByTestId("work-item-current").query()).not.toBeNull();
        if (query !== "tree") expect.soft(poll.query(), query).toBeNull();
        if (query !== "cursors") {
          expect
            .soft(screen.getByTestId("workflow-cancel-node-run:child").query(), query)
            .toBeNull();
        }
      }
      mock.refreshing = null;
      for (const [role, canRead, canPoll, canCancel] of [
        ["", false, false, false],
        ["gate_approver", true, false, false],
        ["developer", true, true, false],
        ["operator", true, true, false],
        ["pm", true, false, true],
        ["pm", true, true, true],
      ] as const) {
        mock.role = role;
        mock.responses.set("workItems", {
          ...queue,
          controls: { ...queue.controls, canPoll, canSteer: canCancel },
        });
        await screen.rerender(panels());
        expect(!!screen.getByTestId("work-item-current").query(), role).toBe(canRead);
        expect(!!screen.getByTestId("workflow-composition-tree").query(), role).toBe(canRead);
        expect.soft(!!poll.query(), role).toBe(canPoll);
        expect
          .soft(!!screen.getByTestId("workflow-cancel-node-run:child").query(), role)
          .toBe(canCancel);
      }
      for (const stale of [{ actorId: "bob" }, { projectId: "other" }]) {
        mock.responses.set("workItems", {
          ...queue,
          controls: { ...queue.controls, ...stale },
          operations: [
            { ...current, run: "waiting_approval", pendingApprovals: 1, approver: "role:owner" },
          ],
        });
        await screen.rerender(panels());
        expect.soft(!!screen.getByTestId("work-item-current").query()).toBe(false);
        expect.soft(!!screen.getByTestId("workflow-composition-tree").query()).toBe(false);
        expect
          .soft(
            !!screen
              .getByText("Could not verify this project’s history.", { exact: false })
              .query(),
          )
          .toBe(true);
        expect.soft(poll.query()).toBeNull();
        expect.soft(screen.getByTestId("workflow-cancel-node-run:child").query()).toBeNull();
      }
      mock.responses.set("workItems", queue);
      await screen.rerender(panels(EnvironmentId.make("read-only")));
      await expect.element(screen.getByTestId("work-item-current")).toBeVisible();
      expect.soft(poll.query()).toBeNull();
      expect.soft(screen.getByTestId("workflow-cancel-node-run:child").query()).toBeNull();
      await screen.rerender(panels());
      await expect.element(screen.getByTestId("work-item-current")).toBeVisible();
      await expect.element(poll).toBeVisible();
      await expect.element(screen.getByTestId("workflow-cancel-node-run:child")).toBeVisible();
    } finally {
      mock.role = "pm";
      mock.failedQuery = null;
      mock.refreshing = null;
      mock.responses.clear();
    }
  });

  it("offers owners only active project versions and submits the reviewed pin after explicit queueing", async () => {
    mock.role = "owner";
    mock.submit.mockResolvedValue({ _tag: "Initial" });
    const env = EnvironmentId.make("env:1");
    const requestId = FactoryRequestId.make("req:pin");
    const projectId = ProjectId.make("project-alpha");
    const draftKey = JSON.stringify(["factory-manual-push", env, projectId, requestId, "alice"]);
    window.sessionStorage.removeItem(draftKey);
    const panels = () => (
      <FactoryC2Panels
        environmentId={env}
        requestId={requestId}
        projectId={projectId}
        defaultOpen
      />
    );
    await using screen = await render(panels());
    await userEvent.click(screen.getByTestId("manual-use-brief"));
    await expect.element(screen.getByTestId("manual-push-submit-button")).toBeDisabled();
    await expect
      .element(screen.getByTestId("manual-push-title-input"))
      .toHaveValue("Update checkout");
    await expect
      .element(screen.getByTestId("manual-push-summary-input"))
      .toHaveValue("Show the total before payment");
    await expect.element(screen.getByTestId("manual-push-platforms-input")).toHaveValue("ios");
    await expect.element(screen.getByTestId("manual-push-platforms-input")).toBeDisabled();
    const select = screen.getByTestId("manual-push-workflow");
    await expect.element(select).toHaveValue("");
    expect(select.element().querySelectorAll("option")).toHaveLength(2);
    const workflow = { workflowId: "new-flow", version: 2, canonicalSha256: "a".repeat(64) };
    await userEvent.selectOptions(select, JSON.stringify(workflow));
    expect(mock.submit).not.toHaveBeenCalled();
    mock.failedQuery = "definitions";
    try {
      await screen.rerender(panels());
      expect(screen.getByTestId("manual-push-submit-button").element()).toBeDisabled();
    } finally {
      mock.failedQuery = null;
    }
    await screen.rerender(panels());
    await userEvent.click(screen.getByTestId("manual-push-submit-button"));
    expect(mock.submit).toHaveBeenCalledWith(
      expect.anything(),
      env,
      expect.objectContaining({
        projectId,
        requestId,
        workflow,
        clientSubmissionId: expect.stringMatching(/^brief-v1:1:c{64}:/),
      }),
    );
    const original = mock.submit.mock.calls[0]![2];
    try {
      mock.refreshing = "definitions";
      await screen.rerender(panels());
      expect.soft(select.element()).toBeDisabled();
      expect(screen.getByTestId("manual-push-submit-button").element()).toBeDisabled();
      mock.refreshing = null;
      mock.failedQuery = "definitions";
      await screen.rerender(panels());
      expect.soft(select.element()).toBeDisabled();
      expect.soft(screen.container.textContent).not.toContain("The saved version is unavailable.");
      expect(screen.container.textContent).toContain("Could not load published workflows.");
    } finally {
      mock.refreshing = null;
      mock.failedQuery = null;
    }
    mock.openQuestion = true;
    try {
      await screen.rerender(panels());
      expect(
        screen.container.querySelector('[data-testid="manual-push-submit-button"]'),
      ).toBeNull();
      await expect.element(screen.getByText("Answer pending questions")).toBeVisible();
    } finally {
      mock.openQuestion = false;
    }
    mock.failedQuery = "definitions";
    try {
      await screen.rerender(panels());
      const retry = screen.getByTestId("manual-push-submit-button");
      expect(retry.element()).not.toBeDisabled();
      expect(retry.element().textContent).toBe("Retry");
      expect(select.element()).toBeDisabled();
      await userEvent.click(retry);
      expect(mock.submit.mock.calls[1]![2]).toEqual(original);
    } finally {
      mock.failedQuery = null;
    }
    mock.activeVersion = 3;
    try {
      await screen.rerender(panels());
      const retry = screen.getByTestId("manual-push-submit-button");
      expect(retry.element()).not.toBeDisabled();
      expect(retry.element().textContent).toBe("Retry");
      expect(select.element().querySelector("option:checked")?.textContent).toContain(
        "new-flow · v2",
      );
      await userEvent.click(retry);
      expect(mock.submit.mock.calls[2]![2]).toEqual(original);
      await userEvent.fill(screen.getByTestId("manual-push-title-input"), "Changed checkout");
      expect(retry.element()).toBeDisabled();
    } finally {
      mock.activeVersion = 2;
    }
    mock.revision = 2;
    await screen.rerender(panels());
    await expect
      .element(screen.getByRole("alert").filter({ hasText: "The brief changed" }))
      .toBeVisible();
    expect(screen.container.querySelector('[data-testid="manual-push-submit-button"]')).toBeNull();
    await userEvent.click(screen.getByTestId("manual-use-brief"));
    await userEvent.click(screen.getByTestId("manual-push-submit-button"));
    expect(mock.submit.mock.calls[3]![2].clientSubmissionId).toMatch(/^brief-v1:2:c{64}:/);
    mock.actor = "bob";
    await screen.rerender(panels());
    expect(screen.container.querySelector('[data-testid="manual-push-title-input"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="manual-push-workflow"]')).toBeNull();
    mock.actor = "alice";
    mock.role = "pm";
    await screen.rerender(panels());
    await expect.element(screen.getByTestId("manual-push-submit-button")).toBeDisabled();
    await userEvent.click(
      screen.getByRole("button", { name: "Start over with the project default" }),
    );
    await userEvent.click(screen.getByTestId("manual-push-submit-button"));
    expect(mock.submit.mock.calls[4]![2].workflow).toBeUndefined();
    expect(mock.submit.mock.calls[4]![2].clientSubmissionId).not.toBe(
      mock.submit.mock.calls[3]![2].clientSubmissionId,
    );
    // Granting owner access between retries must not force a fresh submission.
    mock.role = "owner";
    await screen.rerender(panels());
    expect(screen.getByTestId("manual-push-submit-button").element()).not.toBeDisabled();
    await userEvent.click(screen.getByTestId("manual-push-submit-button"));
    expect(mock.submit.mock.calls[5]![2]).toEqual(mock.submit.mock.calls[4]![2]);
    await userEvent.fill(screen.getByTestId("manual-push-title-input"), "New request");
    await expect.element(screen.getByTestId("manual-push-submit-button")).toBeDisabled();
    mock.role = "pm";
    mock.revision = 1;
    window.sessionStorage.removeItem(draftKey);
  });

  it("keeps the approved draft and retry ID until a matching chat submission is acknowledged", async () => {
    mock.role = "pm";
    mock.actor = "alice";
    mock.revision = 1;
    mock.submit.mockReset().mockResolvedValueOnce({ _tag: "Initial" });
    const environmentId = EnvironmentId.make("env:receipt");
    const requestId = FactoryRequestId.make("req:pin");
    const projectId = ProjectId.make("project-alpha");
    const key = JSON.stringify([
      "factory-manual-push",
      environmentId,
      projectId,
      requestId,
      "alice",
    ]);
    window.sessionStorage.removeItem(key);
    try {
      await using screen = await render(
        <FactoryC2Panels
          environmentId={environmentId}
          requestId={requestId}
          projectId={projectId}
          defaultOpen
        />,
      );
      await userEvent.click(screen.getByTestId("manual-use-brief"));
      const submit = screen.getByTestId("manual-push-submit-button");
      await userEvent.click(submit);
      const original = mock.submit.mock.calls[0]![2];
      expect(screen.getByTestId("manual-push-form").element().textContent).toContain(
        original.clientSubmissionId,
      );
      const draft = JSON.parse(window.sessionStorage.getItem(key) ?? "null");
      expect(draft.pendingAttempt).toEqual(expect.any(String));
      const expectedDraft = { ...draft, pendingAttempt: expect.any(String) };
      mock.submit.mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(
          new FactoryIntakeError({ reason: "repository_required", message: "Missing workspace" }),
        ),
      });
      await userEvent.click(submit);
      const error = screen.getByTestId("manual-push-error").element();
      expect(error.textContent).toMatch(/project owner.*Project folder and branch/i);
      const location = new URL(error.querySelector("a")!.href);
      expect(location.hash).toBe("#factory-repository");
      expect(location.searchParams.get("factoryProject")).toBe(projectId);
      expect(location.searchParams.get("env")).toBe(environmentId);
      expect(JSON.parse(window.sessionStorage.getItem(key) ?? "null")).toEqual(expectedDraft);
      mock.submit.mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(
          new FactoryIntakeError({ reason: "plugin_disabled", message: "Web verifier disabled" }),
        ),
      });
      await userEvent.click(submit);
      expect(screen.getByTestId("manual-push-error").element().textContent).toMatch(
        /browser check.*server administrator.*retry/i,
      );
      const verifier = screen.getByTestId("manual-push-error").element().querySelector("a");
      expect(verifier?.hash).toBe("#factory-web-verifier");
      expect(new URL(verifier!.href).searchParams.get("factoryProject")).toBe(projectId);
      expect(JSON.parse(window.sessionStorage.getItem(key) ?? "null")).toEqual(expectedDraft);
      const denied = new FactoryIntakeError({
        reason: "not_permitted",
        message: "Ask a project owner for intake access.",
      });
      mock.submit.mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(denied) });
      await userEvent.click(submit);
      await expect
        .element(screen.getByTestId("manual-push-error"))
        .toHaveTextContent(denied.message);
      mock.submit
        .mockRejectedValueOnce(new Error("private connection detail"))
        .mockResolvedValueOnce({
          _tag: "Failure",
          cause: Cause.die(new Error("private connection detail")),
        })
        .mockResolvedValueOnce({
          _tag: "Failure",
          cause: Cause.fail(
            new FactoryIntakeError({ reason: "store", message: "private database detail" }),
          ),
        });
      for (let i = 0; i < 3; i++) {
        await userEvent.click(submit);
        expect(JSON.parse(window.sessionStorage.getItem(key) ?? "null")).toEqual(expectedDraft);
        expect(screen.container.textContent).not.toContain("private");
        await expect
          .element(screen.getByTestId("manual-push-error"))
          .toHaveTextContent(
            "We couldn't confirm this was queued. It may or may not be queued. Check the queue, or submit again without editing: that never queues it twice. Edits start a new submission.",
          );
      }
      const workItem = {
        projectId,
        requestId,
        workItemId: "wi:original",
        pmActorId: "alice",
        incidentKey: original.clientSubmissionId,
        source: "manual",
        trigger: "manual",
        occurrenceKey: "v1",
      };
      for (const mismatch of [
        { requestId: "other-chat" },
        { pmActorId: "bob" },
        { pmActorId: undefined },
        { projectId: "other-project" },
        { incidentKey: "other-submission" },
        { occurrenceKey: "another-occurrence" },
        { source: "sentry" },
      ]) {
        mock.submit.mockResolvedValueOnce({
          _tag: "Success",
          value: { workItem: { ...workItem, ...mismatch }, deduplicated: true },
        });
        await userEvent.click(submit);
        expect(JSON.parse(window.sessionStorage.getItem(key) ?? "null")).toEqual(expectedDraft);
        await expect
          .element(screen.getByTestId("manual-push-error"))
          .toHaveTextContent(
            "We couldn't confirm this was queued. It may or may not be queued. Check the queue, or submit again without editing: that never queues it twice. Edits start a new submission.",
          );
        expect(screen.container.textContent).not.toContain("wi:original");
      }
      mock.submit.mockResolvedValueOnce({
        _tag: "Success",
        value: { workItem, deduplicated: true },
      });
      await userEvent.click(submit);
      expect(
        mock.submit.mock.calls.every(
          (call) => call[2].clientSubmissionId === original.clientSubmissionId,
        ),
      ).toBe(true);
      await expect
        .element(screen.getByTestId("manual-push-receipt"))
        .toHaveTextContent("Matched existing work item wi:original (deduplicated).");
      expect(window.sessionStorage.getItem(key)).toBeNull();
      mock.revision++;
      await screen.rerender(
        <FactoryC2Panels
          environmentId={environmentId}
          requestId={requestId}
          projectId={projectId}
          defaultOpen
        />,
      );
      expect(screen.getByTestId("manual-push-receipt").query()).toBeNull();
      await expect.element(screen.getByTestId("manual-use-brief")).toBeVisible();
    } finally {
      mock.revision = 1;
      window.sessionStorage.removeItem(key);
    }
  });
  it("refetches the queue when the request's activity opens a decision", async () => {
    const panels = () => (
      <FactoryC2Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:pin")}
        projectId={ProjectId.make("project-alpha")}
      />
    );
    const activity = (decision: number | null) => ({
      projection: {
        cursor: decision ?? 1,
        activeTurns: {},
        lastUseful: null,
        lastEvidence: null,
        lastDecision: decision === null ? null : { seq: decision },
      },
    });
    mock.responses.set("workItems", { workItems: [] });
    mock.responses.set("activity", activity(null));
    try {
      await using screen = await render(panels());
      await screen.rerender(panels());
      mock.refresh.mockClear();
      mock.responses.set("activity", activity(5));
      await screen.rerender(panels());
      await vi.waitFor(() => expect(mock.refresh).toHaveBeenCalledWith("workItems"));
    } finally {
      mock.responses.delete("activity");
      mock.responses.delete("workItems");
    }
  });
});
