import "~/index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  FactoryExecutionError,
  type FactoryExecutionGetRunTraceResult,
} from "@t3tools/contracts/factoryExecution";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, it, expect, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { RunExplorer } from "./RunExplorer";

const state = vi.hoisted(() => ({
  trace: null as FactoryExecutionGetRunTraceResult | null,
  refresh: vi.fn(),
  openChat: vi.fn(),
  traceQuery: vi.fn(),
  queries: new Map<string, unknown>(),
  roles: ["owner"] as string[],
  ownerName: "Olga Owner" as string | null,
  settle: vi.fn(),
}));
const allowed = Atom.make(true);
vi.mock(import("../execution/executionRpc"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    settleFactoryUnresolvedDispatch: state.settle,
    factoryExecutionEnvironment: {
      ...actual.factoryExecutionEnvironment,
      settleUnresolvedDispatch: { permissionAtom: () => allowed },
    } as never,
  };
});
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const runtime = await original();
  return {
    ...runtime,
    createEnvironmentRpcQueryAtomFamily: ((
      ...args: Parameters<typeof runtime.createEnvironmentRpcQueryAtomFamily>
    ) => {
      const family = runtime.createEnvironmentRpcQueryAtomFamily(...args);
      return (...target: Parameters<typeof family>) => {
        const atom = family(...target);
        const label = args[1].label;
        if (label === "environment-data:factory:run-trace") state.traceQuery(...target);
        state.queries.set(label, atom);
        return atom;
      };
    }) as typeof runtime.createEnvironmentRpcQueryAtomFamily,
  };
});
vi.mock(import("../activity/FactoryActivityPanel"), () => ({
  FactoryActivityPanel: () => <div>Request activity</div>,
}));
vi.mock(import("../preview/FactoryB2Panels"), () => ({
  FactoryB2Panels: ({ runId, waitsForCheck }) => (
    <div data-testid="review" data-waits-for-check={waitsForCheck}>
      {runId}
    </div>
  ),
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((q: unknown) => ({
    refresh: state.refresh,
    error: null,
    isPending: false,
    data:
      q === state.queries.get("environment-data:factory:run-trace")
        ? state.trace
        : q === state.queries.get("environment-data:factory:roles-whoami")
          ? {
              principal: {
                actorId: "viewer",
                globalOperator: false,
                rolesByProject: { alpha: state.roles },
              },
            }
          : q === state.queries.get("environment-data:factory:roles-list-project-members")
            ? {
                members: [
                  {
                    actorId: "olga",
                    displayName: state.ownerName,
                    projectId: "alpha",
                    roles: ["owner"],
                    updatedAtMs: 1,
                  },
                  {
                    actorId: "pat",
                    displayName: "Pat PM",
                    projectId: "alpha",
                    roles: ["pm"],
                    updatedAtMs: 1,
                  },
                ],
              }
            : q === state.queries.get("environment-data:factory:evidence-list-artifacts")
              ? { artifacts: [] }
              : {
                  criteria: [{ criterionId: "visible", scopeStepIds: ["build"] }],
                  verdicts: [
                    {
                      requestId: "root",
                      runId: "run-1",
                      verdictId: "v",
                      criterionId: "visible",
                      valid: true,
                      verdict: "pass",
                      observedSummary: "Checkout rendered.",
                    },
                    {
                      requestId: "other-root",
                      runId: "run-1",
                      verdictId: "old",
                      criterionId: "visible",
                      valid: true,
                      verdict: "pass",
                      observedSummary: "Cross-scope output.",
                    },
                  ],
                },
  })) as never,
}));
const props = {
  environmentId: EnvironmentId.make("env"),
  projectId: ProjectId.make("alpha"),
  requestId: FactoryRequestId.make("root"),
  onOpenChat: state.openChat,
};
const trace: FactoryExecutionGetRunTraceResult = {
  projectId: props.projectId,
  requestId: props.requestId,
  runId: FactoryRunId.make("run-1"),
  workflowId: "Checkout workflow",
  version: 2,
  startedAtMs: 20,
  nodes: [
    { nodeId: "build", label: "Build checkout", kind: "step", role: "builder" },
    { nodeId: "review", label: "Confirm build", kind: "approval_gate", role: null },
  ],
  edges: [{ edgeId: "a", fromNodeId: "build", toNodeId: "review", route: "success" }],
  completed: ["build"],
  checkpoints: [
    { seq: 1, nodeId: "build", status: "running", atMs: 20, completedCount: 0 },
    { seq: 9, nodeId: "review", status: "waiting_approval", atMs: 1000, completedCount: 1 },
  ],
  truncated: false,
  dispatches: [
    {
      nodeId: "build",
      attemptId: "run-1:build",
      status: "completed",
      provider: "codex",
      model: "fixture-model",
      effort: "high",
      pricingSource: "provider_reported",
      costUsd: 0.42,
      durationMs: 800,
      updatedAtMs: 1000,
    },
  ],
  activity: [{ seq: 1, atMs: 300, stepId: "build", kind: "action", label: "Compiled checkout" }],
};

describe("Factory run explorer", () => {
  it("isolates run trace and step evidence caches when the operator changes", async () => {
    state.trace = trace;
    state.queries.clear();
    const view = (actor: string) => <RunExplorer {...props} expectedActorId={actor} />;
    await using screen = await render(view("alice"));
    await userEvent.click(screen.getByTestId("trace-node-build"));
    await expect.element(screen.getByText("Checkout rendered.")).toBeVisible();
    const first = new Map(state.queries);
    state.queries.clear();
    await screen.rerender(view("bob"));
    await userEvent.click(screen.getByTestId("trace-node-build"));
    await expect.element(screen.getByText("Checkout rendered.")).toBeVisible();
    for (const key of ["run-trace", "evidence-list-artifacts", "evidence-get-run-report"]) {
      const label = "environment-data:factory:" + key;
      expect(state.queries.get(label)).toBeDefined();
      expect.soft(state.queries.get(label) === first.get(label), key).toBe(false);
    }
  });
  it("shows the active gate, drills into scoped proof and opens existing review and chat controls", async () => {
    state.trace = trace;
    await using screen = await render(<RunExplorer {...props} />);
    await expect
      .element(screen.getByTestId("trace-node-review").getByText("Awaiting approval"))
      .toBeVisible();
    expect(state.traceQuery).toHaveBeenCalledWith({
      environmentId: props.environmentId,
      input: { projectId: props.projectId, requestId: props.requestId },
    });
    await userEvent.click(screen.getByTestId("trace-node-build"));
    await expect
      .poll(() => screen.getByTestId("trace-inspector").element().textContent)
      .toContain("fixture-model · Effort: high");
    expect(screen.container.textContent).toContain("Checkout rendered.");
    expect(screen.container.textContent).not.toContain("Cross-scope output.");
    expect(screen.container.textContent).toContain("Compiled checkout");
    await userEvent.click(screen.getByRole("button", { name: "Show blocker" }));
    await expect
      .element(screen.getByRole("button", { name: "View pending decision" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Review build & approvals" }));
    await expect.element(screen.getByTestId("review")).toHaveTextContent("run-1");
    await userEvent.click(screen.getByRole("button", { name: "Steer in chat" }));
    expect(state.openChat).toHaveBeenCalledWith(props.requestId);
  });
  it("lists a failed run and its restart in order, marking the run shown", async () => {
    const restart = {
      ...trace,
      runs: [
        { runId: FactoryRunId.make("run-0"), status: "failed" as const, startedAtMs: 10 },
        { runId: FactoryRunId.make("run-1"), status: "running" as const, startedAtMs: 20 },
      ],
    };
    state.trace = restart;
    const view = () => <RunExplorer {...props} />;
    await using screen = await render(view());
    const runs = screen.getByRole("list", { name: "Runs for this request" });
    await expect.element(runs).toBeVisible();
    const items = runs.getByRole("listitem").elements();
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringMatching(/Failed.*run-0/),
      expect.stringMatching(/Running.*run-1.*Current run/),
    ]);
    expect(items.map((item) => item.getAttribute("aria-current"))).toEqual([null, "true"]);
    state.trace = { ...restart, runs: restart.runs.slice(1) };
    await screen.rerender(view());
    expect(runs.query()).toBeNull();
  });
  it("shows a paused check as not run, and only while live", async () => {
    state.trace = {
      ...trace,
      pausedCheck: "build",
      waitsForCheck: true,
      completed: [],
      checkpoints: [
        { seq: 1, nodeId: "build", status: "running", atMs: 20, completedCount: 0 },
        { seq: 2, nodeId: "review", status: "running", atMs: 30, completedCount: 0 },
      ],
    };
    await using screen = await render(<RunExplorer {...props} />);
    const check = screen.getByTestId("trace-node-build");
    await expect.element(check.getByText("Check couldn’t run")).toBeVisible();
    await userEvent.click(check);
    await expect
      .element(screen.getByText(/^This check could not run, so it has not checked/))
      .toBeVisible();
    const review = screen.getByTestId("review");
    const openReview = screen.getByRole("button", { name: "Review build & approvals" });
    await userEvent.click(openReview);
    await expect.element(review).toHaveAttribute("data-waits-for-check", "true");
    await userEvent.click(screen.getByRole("button", { name: "Previous checkpoint" }));
    await expect.element(check.getByText("Running")).toBeVisible();

    // The check runs again. An approval beside it still can't be given.
    const { pausedCheck: _paused, ...again } = state.trace;
    state.trace = again;
    await screen.rerender(<RunExplorer {...props} key="again" />);
    await expect.element(check.getByText("Check couldn’t run")).not.toBeInTheDocument();
    await userEvent.click(openReview);
    await expect.element(review).toHaveAttribute("data-waits-for-check", "true");
  });
  it("opens the matching step from activity and leaves unknown step IDs as text", async () => {
    state.trace = {
      ...trace,
      activity: [
        ...trace.activity,
        { ...trace.activity[0]!, seq: 2, stepId: "removed", label: "Archived activity" },
      ],
    };
    await using screen = await render(<RunExplorer {...props} />);
    await expect.element(screen.getByText("removed")).toBeVisible();
    expect(screen.getByRole("button", { name: "removed" }).elements()).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Build checkout", exact: true }));
    await expect.element(screen.getByTestId("trace-inspector")).toHaveFocus();
    await expect
      .element(screen.getByTestId("trace-inspector").getByText("Checkout rendered."))
      .toBeVisible();
    await expect
      .element(screen.getByTestId("trace-node-build"))
      .toHaveAttribute("aria-pressed", "true");
  });
  it("seeks through durable checkpoints and hides live evidence and actions during replay", async () => {
    state.trace = {
      ...trace,
      dispatches: [{ ...trace.dispatches[0]!, pendingDebitDispatchId: "disp:unposted" }],
    };
    await using screen = await render(<RunExplorer {...props} />);
    expect(screen.container.textContent).toContain("disp:unposted");
    expect(screen.container.textContent).toContain("Ask a project operator");
    await userEvent.click(screen.getByRole("button", { name: "Previous checkpoint" }));
    await expect
      .poll(() => screen.getByTestId("trace-node-build").element().textContent)
      .toContain("Running");
    await expect
      .poll(() => screen.getByTestId("trace-node-review").element().textContent)
      .toContain("Pending");
    expect(screen.container.textContent).not.toContain("Review build & approvals");
    expect(screen.container.textContent).not.toContain("Checkout rendered.");
    expect(screen.container.textContent).not.toContain("fixture-model");
    expect(screen.container.textContent).not.toContain("disp:unposted");
    expect(screen.container.textContent).not.toContain("Compiled checkout");
    await userEvent.click(screen.getByRole("button", { name: "Replay" }));
    await expect
      .element(screen.getByTestId("trace-node-review").getByText("Awaiting approval"))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Return to latest" }));
    await expect
      .element(screen.getByRole("button", { name: "Review build & approvals" }))
      .toBeVisible();
    expect(state.refresh).toHaveBeenCalled();
    expect(screen.container.textContent).toContain("disp:unposted");
    state.trace = {
      ...trace,
      dispatches: [
        {
          ...trace.dispatches[0]!,
          status: "reserved",
          costUsd: null,
          unconfirmedDispatchId: "disp:unknown",
        },
      ],
    };
    await screen.rerender(<RunExplorer {...props} />);
    expect(screen.container.textContent).toContain("disp:unknown");
    expect(screen.container.textContent).toContain("The result and cost of this turn are unknown.");
    expect(screen.container.textContent).not.toContain("disp:unposted");
    state.trace = trace;
    await screen.rerender(<RunExplorer {...props} />);
    expect(screen.container.textContent).not.toContain("disp:unknown");
  });
  it("keeps historical branch progress and identity pinned across a correction", async () => {
    state.trace = {
      ...trace,
      truncated: true,
      nodes: [
        { nodeId: "parallel", kind: "fanout", role: null, label: "Parallel checks" },
        ...trace.nodes,
      ],
      edges: [
        { edgeId: "b", fromNodeId: "parallel", toNodeId: "build", route: null },
        ...trace.edges,
      ],
      checkpoints: [
        { seq: 12, atMs: 50, status: "running", nodeId: "parallel", completedCount: 0 },
        { seq: 18, atMs: 100, status: "running", nodeId: "parallel", completedCount: 1 },
        { ...trace.checkpoints[1]!, seq: 22 },
      ],
      dispatches: [
        ...trace.dispatches,
        { ...trace.dispatches[0]!, attemptId: "run-1:build:tiny", costUsd: 0.000001 },
        {
          ...trace.dispatches[0]!,
          attemptId: "run-1:build:repair",
          pricingSource: "unknown",
          costUsd: 20,
        },
      ],
    };
    await using screen = await render(<RunExplorer {...props} />);
    expect(screen.container.textContent).toContain("$0.420001");
    expect(screen.container.textContent).toContain("1 unpriced");
    await userEvent.click(screen.getByText("Checkpoint history"));
    await userEvent.click(screen.getByText("#18"));
    await expect
      .poll(() => screen.getByTestId("trace-node-build").element().textContent)
      .toContain("Completed");
    await userEvent.click(screen.getByRole("button", { name: "Previous checkpoint" }));
    await expect
      .poll(() => screen.getByTestId("trace-node-build").element().textContent)
      .toContain("Pending");
    state.trace = { ...trace, runId: FactoryRunId.make("run-2"), workflowId: "Replacement" };
    await screen.rerender(<RunExplorer {...props} />);
    expect(screen.container.textContent).toContain("run-1");
    expect(screen.container.textContent).not.toContain("Replacement");
    expect(screen.container.textContent).not.toContain("Steer in chat");
    expect(screen.container.textContent).not.toContain("Recorded cost");
    await userEvent.click(screen.getByRole("button", { name: "Return to latest" }));
    await expect
      .poll(() => screen.getByTestId("run-explorer").element().textContent)
      .toContain("run-2");
    expect(screen.container.textContent).not.toContain("run-1");
  });
  it("never displays a run returned for another project", async () => {
    state.trace = { ...trace, projectId: ProjectId.make("beta") };
    await using screen = await render(<RunExplorer {...props} />);
    await expect
      .poll(() => screen.getByRole("status").element().textContent)
      .toContain("No workflow run");
    expect(screen.container.textContent).not.toContain("Checkout workflow");
  });
  describe("an unresolved provider turn", () => {
    const unresolved = (
      extra: Partial<FactoryExecutionGetRunTraceResult["dispatches"][number]>,
    ): FactoryExecutionGetRunTraceResult => ({
      ...trace,
      dispatches: [
        {
          ...trace.dispatches[0]!,
          status: "dispatched",
          costUsd: null,
          pricingSource: "unknown",
          unconfirmedDispatchId: "disp:lost",
          ...extra,
        },
      ],
    });
    const refused = (
      settleRefusal: FactoryExecutionError["settleRefusal"],
      settleDetail?: FactoryExecutionError["settleDetail"],
    ) =>
      AsyncResult.failure(
        Cause.fail(
          new FactoryExecutionError({
            reason: "eligibility_failed",
            message: "refused",
            settleRefusal,
            ...(settleDetail ? { settleDetail } : {}),
          }),
        ),
      );
    it("lets an owner settle it at the estimate shown, then keeps who settled it", async () => {
      state.roles = ["owner"];
      state.settle.mockReset();
      state.refresh.mockClear();
      state.trace = unresolved({ estimatedCostUsd: 0.37 });
      await using screen = await render(<RunExplorer {...props} />);
      const text = () => screen.container.textContent;
      expect(text()).toContain(
        "The result and cost of this turn are unknown. It may already have been charged. Accepting the estimated cost lets this build be started again, which can cost a second time.",
      );
      expect(text()).toContain("Estimated charge: $0.37.");
      await userEvent.click(screen.getByRole("button", { name: "Accept estimated cost" }));
      expect(text()).toContain(
        "This charges $0.37 to the request. The amount is an estimate from the pinned price, not a provider receipt.",
      );
      const confirm = screen.getByRole("button", { name: "Accept $0.37 (estimate)" });
      await expect.element(confirm).toBeDisabled();
      await userEvent.fill(
        screen.getByRole("textbox", { name: "Reason" }),
        "Worker crashed mid-turn",
      );
      for (const [refusal, copy] of [
        ["active", "Still running on this server."],
        [
          "readback_available",
          "The provider still has this turn: it is running or its result is being read. It cannot be settled yet.",
        ],
        ["not_unresolved", "This turn no longer needs settling. Refresh to see how it ended."],
        [
          "pricing_unknown",
          "No price estimate is set for this model, so the turn cannot be settled at an estimate. Ask the server administrator to add a tariff for it.",
        ],
      ] as const) {
        state.settle.mockResolvedValueOnce(refused(refusal));
        await userEvent.click(confirm);
        await vi.waitFor(() => expect(text()).toContain(copy));
      }
      state.settle.mockResolvedValueOnce(refused("readback_available", "still_running"));
      await userEvent.click(confirm);
      await vi.waitFor(() =>
        expect(text()).toContain(
          "The provider reports this turn is still running. It cannot be settled until it finishes.",
        ),
      );
      state.settle.mockResolvedValueOnce(
        AsyncResult.success({
          resolution: {
            dispatchId: "disp:lost",
            projectId: "alpha",
            requestId: "root",
            actorId: "olga",
            reason: "Worker crashed mid-turn",
            outcome: "settled_estimate",
            costUsd: 0.37,
            pricingSource: "tariff_estimate",
            createdAtMs: 5,
          },
        }),
      );
      await userEvent.click(confirm);
      expect(state.settle).toHaveBeenLastCalledWith(expect.anything(), props.environmentId, {
        projectId: "alpha",
        dispatchId: "disp:lost",
        reason: "Worker crashed mid-turn",
      });
      await vi.waitFor(() => expect(state.refresh).toHaveBeenCalled());
      state.trace = unresolved({
        status: "failed",
        unconfirmedDispatchId: null,
        costUsd: 0.37,
        pricingSource: "tariff_estimate",
        resolution: {
          actorId: "olga",
          outcome: "settled_estimate",
          costUsd: 0.37,
          createdAtMs: Date.UTC(2026, 11, 12, 23, 0),
        },
      });
      await screen.rerender(<RunExplorer {...props} />);
      await vi.waitFor(() => expect(text()).toContain("Settled by Olga Owner"));
      expect(text()).toContain("at an estimated $0.37");
      expect(text()).not.toContain("A provider turn has no confirmed outcome");
      expect(screen.getByRole("button", { name: "Accept estimated cost" }).query()).toBeNull();
    });
    it("says a reserved turn may be released for nothing, and reports the release", async () => {
      state.roles = ["owner"];
      state.settle.mockReset();
      state.trace = unresolved({ status: "reserved", estimatedCostUsd: 0.37 });
      await using screen = await render(<RunExplorer {...props} />);
      expect(screen.container.textContent).toContain("Estimated charge: up to $0.37.");
      await userEvent.click(screen.getByRole("button", { name: "Accept estimated cost" }));
      expect(screen.container.textContent).toContain(
        "This charges up to $0.37 to the request, or nothing if the provider confirms it never received the turn.",
      );
      await userEvent.fill(screen.getByRole("textbox", { name: "Reason" }), "Lost before send");
      state.settle.mockResolvedValueOnce(
        AsyncResult.success({
          resolution: {
            dispatchId: "disp:lost",
            projectId: "alpha",
            requestId: "root",
            actorId: "olga",
            reason: "Lost before send",
            outcome: "released",
            costUsd: 0,
            pricingSource: "tariff_estimate",
            createdAtMs: 5,
          },
        }),
      );
      await userEvent.click(screen.getByRole("button", { name: "Accept $0.37 (estimate)" }));
      state.trace = trace;
      await screen.rerender(<RunExplorer {...props} />);
      await vi.waitFor(() =>
        expect(screen.container.textContent).toContain(
          "Released. The provider never received this turn, so nothing was charged.",
        ),
      );
    });
    it("offers no settlement when no price estimate is set", async () => {
      state.roles = ["owner"];
      state.settle.mockReset();
      state.trace = unresolved({ estimatedCostUsd: null });
      await using screen = await render(<RunExplorer {...props} />);
      expect(screen.container.textContent).toContain(
        "No price estimate is set for this model, so the turn cannot be settled at an estimate. Ask the server administrator to add a tariff for it.",
      );
      expect(screen.getByRole("button", { name: "Accept estimated cost" }).query()).toBeNull();
      expect(state.settle).not.toHaveBeenCalled();
    });
    it("offers settlement while the step shows Running and leaves the refusal to the server", async () => {
      state.roles = ["owner"];
      state.settle.mockReset();
      // The run stays at its step while a turn is unresolved, so it can resume once settled.
      state.trace = {
        ...unresolved({ estimatedCostUsd: 0.37 }),
        checkpoints: trace.checkpoints.slice(0, 1),
      };
      await using screen = await render(<RunExplorer {...props} />);
      expect(screen.container.textContent).toContain("Estimated charge: $0.37.");
      await userEvent.click(screen.getByRole("button", { name: "Accept estimated cost" }));
      await userEvent.fill(screen.getByRole("textbox", { name: "Reason" }), "Worker crashed");
      state.settle.mockResolvedValueOnce(refused("active"));
      await userEvent.click(screen.getByRole("button", { name: "Accept $0.37 (estimate)" }));
      await vi.waitFor(() =>
        expect(screen.container.textContent).toContain("Still running on this server."),
      );
    });
    it("names no owner when the roster has no name for one", async () => {
      state.roles = ["pm"];
      state.ownerName = null;
      state.trace = unresolved({ estimatedCostUsd: 0.37 });
      await using screen = await render(<RunExplorer {...props} />);
      await vi.waitFor(() =>
        expect(screen.container.textContent).toContain(
          "Only a project owner can accept the estimated cost.",
        ),
      );
      expect(screen.container.textContent).not.toContain("Project owner.");
    });
    it("tells a non-owner who can settle it", async () => {
      state.roles = ["pm"];
      state.ownerName = "Olga Owner";
      state.trace = unresolved({ estimatedCostUsd: 0.37 });
      await using screen = await render(<RunExplorer {...props} />);
      await vi.waitFor(() =>
        expect(screen.container.textContent).toContain(
          "Only a project owner can accept the estimated cost: Olga Owner.",
        ),
      );
      expect(screen.getByRole("button", { name: "Accept estimated cost" }).query()).toBeNull();
    });
  });
});
