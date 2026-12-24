import "../../index.css";
import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import type { FactoryEvent } from "@t3tools/contracts/factory";
import {
  FACTORY_TURN_ENDED,
  FACTORY_TURN_STARTED,
  FACTORY_UNCLASSIFIED_WARN_MS,
  FACTORY_WAIT_THRESHOLDS,
  foldFactoryEvents,
} from "@t3tools/shared/factoryActivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { render } from "../../../test/render";
import { FactoryActivityPanel } from "./FactoryActivityPanel";
import { FactoryActivityPanelView } from "./FactoryActivityPanelView";

const live = vi.hoisted(() => ({
  session: null as object | null,
  reason: "not_found" as string | null,
  subscriptions: 0,
  reopen: vi.fn(),
  activity: { data: null as unknown, error: null as string | null, isPending: false },
  queries: {} as Record<string, unknown>,
}));
vi.mock("../fleet/fleetRpc", () => ({
  factoryRolesEnvironment: { whoami: () => "whoami", listProjectMembers: () => "members" },
}));
vi.mock("../decisions/decisionRpc", () => ({
  factoryDecisionEnvironment: { listForRequest: () => "decisions" },
}));
vi.mock("./state", () => ({ factoryActivityEnvironment: { activity: () => "activity" } }));
vi.mock("../ideation/ideationRpc", () => ({
  factoryIdeationEnvironment: { getSession: () => "ideation" },
}));
vi.mock(import("../../state/presentation"), () => ({
  useEnvironmentPresentation: (() => ({
    presentation: { connection: { phase: "connected" } },
  })) as never,
}));
vi.mock(import("../../state/query"), () => ({
  useEnvironmentQuery: ((atom: unknown) => {
    const common = { refresh: vi.fn(), isPending: false, dataUpdatedAt: 0 };
    if (atom === "ideation")
      return live.session
        ? { ...common, data: { session: live.session }, error: null, failure: null }
        : live.reason
          ? { ...common, data: null, error: live.reason, failure: { reason: live.reason } }
          : { ...common, data: null, error: null, failure: null };
    if (atom === "activity") {
      live.subscriptions++;
      return { ...common, refresh: live.reopen, ...live.activity, failure: null };
    }
    if (typeof atom === "string" && atom in live.queries)
      return { ...common, data: live.queries[atom], error: null, failure: null };
    return { ...common, data: null, error: null, failure: null };
  }) as never,
}));

const T0 = 1_700_000_000_000;

let seq = 0;
function ev(partial: {
  readonly kind: FactoryEvent["kind"];
  readonly receivedAt: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly label?: string;
}): FactoryEvent {
  return {
    eventId: `panel-test-${++seq}`,
    requestId: "req-1",
    runId: "run-1",
    stepId: "step-1",
    attemptId: "attempt-1",
    turnEpoch: 1,
    leaseFence: 1,
    emitterId: "runner-1",
    emitterEpoch: 1,
    sourceSeq: seq,
    observedAt: partial.receivedAt,
    replayed: false,
    label: partial.label ?? partial.kind,
    intentRevision: 0,
    late: false,
    seq,
    ...partial,
  } as unknown as FactoryEvent;
}

function clientState(
  events: ReadonlyArray<FactoryEvent>,
  receivedAt: number,
): FactoryActivityClientState {
  return {
    projection: foldFactoryEvents(events),
    serverOffsetMs: 0,
    receivedAt,
  };
}

describe("FactoryActivityPanel in a new request chat", () => {
  const panel = () => (
    <FactoryActivityPanel
      environmentId={EnvironmentId.make("local")}
      requestId={FactoryRequestId.make("chat")}
      waitForBinding
    />
  );
  const refused = "not_permitted: Principal pm is not permitted to read request chat.";

  it("waits quietly until the brief binds the request, then streams without a reload", async () => {
    // Other factory queries open the shared subscription early, so it already holds the refusal.
    Object.assign(live, { session: null, reason: null, subscriptions: 0 });
    live.reopen.mockReset();
    live.reopen.mockImplementation(() => {
      live.activity = { ...live.activity, isPending: true };
    });
    live.activity = { data: null, error: refused, isPending: false };
    try {
      await using screen = await render(panel());
      expect(live.subscriptions).toBe(0);
      live.reason = "not_found";
      await screen.rerender(panel());
      expect(live.subscriptions).toBe(0);
      expect(screen.container.textContent).not.toContain("Live updates unavailable");
      const events = [
        ev({
          kind: "action",
          receivedAt: T0,
          label: "Build started",
          payload: { type: "action", itemKind: "command_execution" },
        }),
      ];
      live.session = { sessionId: "session" };
      await screen.rerender(panel());
      expect(screen.container.textContent).not.toContain("Live updates unavailable");
      await vi.waitFor(() => expect(live.reopen).toHaveBeenCalledOnce());
      await screen.rerender(panel());
      expect(screen.container.textContent).toBe("");
      live.activity = { data: clientState(events, T0), error: null, isPending: false };
      await screen.rerender(panel());
      expect(live.subscriptions).toBeGreaterThan(0);
      await expect.element(screen.getByText("Recent activity")).toBeVisible();
      expect(screen.container.textContent).not.toContain("Live updates unavailable");
    } finally {
      Object.assign(live, { session: null, reason: "not_found" });
    }
  });

  it("still says so when the person may not read the request", async () => {
    Object.assign(live, { session: null, reason: "not_permitted", subscriptions: 0 });
    live.activity = { data: null, error: refused, isPending: false };
    try {
      await using screen = await render(panel());
      await expect
        .element(screen.getByText("You do not have access to this request"))
        .toBeVisible();
      expect(screen.container.querySelector("button")).toBeNull();
      // Bound, reopened once, and still refused: the refusal is real.
      live.session = { sessionId: "session" };
      live.reopen.mockReset();
      live.reopen.mockImplementation(() => {
        live.activity = { ...live.activity, isPending: true };
      });
      await screen.rerender(panel());
      await vi.waitFor(() => expect(live.reopen).toHaveBeenCalledOnce());
      await screen.rerender(panel());
      live.activity = { data: null, error: refused, isPending: false };
      await screen.rerender(panel());
      await expect
        .element(screen.getByText("You do not have access to this request"))
        .toBeVisible();
    } finally {
      Object.assign(live, { session: null, reason: "not_found" });
    }
  });

  it("says access was removed, with no retry, when a revoke cuts the stream", async () => {
    Object.assign(live, { session: { sessionId: "session" }, reason: null, subscriptions: 0 });
    const events = [
      ev({
        kind: "action",
        receivedAt: T0,
        label: "Build started",
        payload: { type: "action", itemKind: "command_execution" },
      }),
    ];
    live.activity = {
      data: clientState(events, T0),
      error: "not_permitted: Access to request chat was removed.",
      isPending: false,
    };
    try {
      await using screen = await render(panel());
      await expect
        .element(screen.getByText("You no longer have access to this request"))
        .toBeVisible();
      expect(screen.container.textContent).not.toContain("Live updates unavailable");
      expect(screen.container.textContent).not.toContain("Retry live updates");
    } finally {
      Object.assign(live, { session: null, reason: "not_found" });
      live.activity = { data: null, error: null, isPending: false };
    }
  });
});

describe("FactoryActivityPanel (R17 G1, G2, G3)", () => {
  it("shows the Board status before the first activity and hides it on disconnect", async () => {
    await using screen = await render(
      <FactoryActivityPanelView data={null} now={T0} progress="building" />,
    );
    expect(screen.getByTestId("factory-activity-panel").query()?.textContent).toBe("Building");
    await screen.rerender(
      <FactoryActivityPanelView data={null} now={T0} progress="building" offline />,
    );
    expect(screen.container.textContent).not.toContain("Building");
    await screen.rerender(
      <FactoryActivityPanelView data={null} now={T0} progress="building" failed refused />,
    );
    expect(screen.container.textContent).not.toContain("Building");
    expect(screen.container.textContent).toContain("You do not have access");
  });

  it.each([
    ["added", "Added to your project"],
    ["undone", "Undone in your project"],
    ["pullRequest", "Pull request open"],
    ["merged", "Merged"],
    ["revising", "Updating the build after the review note"],
    ["stopped", "Build stopped"],
  ] as const)(
    "replaces a stale decision prompt when the request is %s",
    async (progress, label) => {
      const data = clientState(
        [
          ev({
            kind: "decision",
            receivedAt: T0,
            label: "Decision needed",
            payload: {
              type: "decision.opened",
              decisionId: "gate:older:review:release",
              owner: "role:owner",
              permittedActions: ["approve", "reject"],
            },
          }),
        ],
        T0,
      );
      await using screen = await render(
        <FactoryActivityPanelView data={data} now={T0} progress="approval" />,
      );
      await expect
        .element(screen.getByTestId("factory-activity-state"))
        .toHaveTextContent("Needs you: Decision needed");
      await screen.rerender(<FactoryActivityPanelView data={data} now={T0} progress={progress} />);
      await expect.element(screen.getByTestId("factory-activity-state")).toHaveTextContent(label);
      expect(screen.container.querySelector("details ol")?.textContent).toBe("Review requested");
      expect(screen.getByTestId("factory-activity-next-actor").query()).toBeNull();
      expect(screen.container.textContent).not.toContain("review the pending request");
    },
  );

  it("uses request recovery over a finished turn and keeps offline status first", async () => {
    const data = clientState(
      [
        ev({
          kind: "action",
          receivedAt: T0,
          label: "Turn finished",
          payload: { type: "action", itemKind: "command_execution" },
        }),
      ],
      T0,
    );
    await using screen = await render(
      <FactoryActivityPanelView data={data} now={T0} progress="resuming" />,
    );
    expect(screen.getByTestId("factory-activity-state").element().textContent).toContain(
      "Picking up where it left off",
    );
    expect(screen.getByTestId("factory-activity-last-action").query()).toBeNull();
    await screen.rerender(
      <FactoryActivityPanelView data={data} now={T0} progress="resuming" offline />,
    );
    await expect.element(screen.getByText("You are offline")).toBeVisible();
    expect(screen.getByTestId("factory-activity-state").query()).toBeNull();
  });
  it("keeps recent activity open and focused across connection changes", async () => {
    const events = [
      ev({
        kind: "action",
        receivedAt: T0,
        label: "Build started",
        payload: { type: "action", itemKind: "command_execution" },
      }),
    ];
    const state = clientState(events, T0);
    await using screen = await render(<FactoryActivityPanelView data={state} now={T0} />);
    const summary = screen.getByText("Recent activity");
    await userEvent.click(summary);
    await screen.rerender(<FactoryActivityPanelView data={state} now={T0} offline />);
    await expect.element(summary).toHaveFocus();
    await expect.element(screen.getByRole("listitem")).toHaveTextContent("Build started");

    const fresh = clientState(events, T0 + 1000);
    await screen.rerender(<FactoryActivityPanelView data={fresh} now={T0 + 1000} />);
    await expect.element(summary).toHaveFocus();
    await expect.element(screen.getByRole("listitem")).toBeVisible();
  });

  it("keeps stale guidance out of reconnect announcements until a fresh snapshot arrives", async () => {
    const events = [
      ev({
        kind: "liveness",
        receivedAt: T0,
        payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
      ev({
        kind: "action",
        receivedAt: T0,
        label: "Turn started",
        payload: { type: "action", itemKind: FACTORY_TURN_STARTED },
      }),
    ];
    const state = clientState(events, T0);
    const retry = vi.fn();
    const now = T0 + 120_000;
    await using screen = await render(<FactoryActivityPanelView data={state} offline now={now} />);
    const region = screen.container.querySelector('[aria-live="polite"]');
    expect(region?.getAttribute("aria-atomic")).toBe("true");
    expect(region?.textContent).toBe("You are offline");
    await screen.rerender(<FactoryActivityPanelView data={state} now={now} onRetry={retry} />);
    expect(region?.textContent).toBe("Waiting for a fresh update");
    expect(screen.container.textContent).not.toContain("Contact lost");
    expect(screen.container.textContent).not.toContain("Next:");
    expect(screen.container.textContent).not.toContain("Working");
    expect(screen.container.textContent).not.toContain("just now");
    expect(screen.container.textContent).toContain("Last recorded action: Turn started");
    await screen.rerender(
      <FactoryActivityPanelView data={state} now={now} failed onRetry={retry} />,
    );
    expect(region?.textContent).toBe("Live updates unavailable");
    await userEvent.click(screen.getByRole("button", { name: "Retry live updates" }));
    expect(retry).toHaveBeenCalledOnce();
    const fresh = clientState(
      [
        ...events,
        ev({
          kind: "liveness",
          receivedAt: now,
          payload: { type: "check_in", clockOffsetMs: 0, clockUncertaintyMs: 0 },
        }),
      ],
      now,
    );
    await screen.rerender(<FactoryActivityPanelView data={fresh} now={now} />);
    expect(region?.textContent).toContain("No recent action reported");
    expect(screen.container.textContent).not.toContain("Working");
    expect(screen.container.textContent).not.toContain("Retry live updates");
    const spoken = region?.firstChild;
    await screen.rerender(<FactoryActivityPanelView data={fresh} now={now + 1000} />);
    expect(region?.firstChild).toBe(spoken);
    await screen.rerender(<FactoryActivityPanelView data={null} now={now} />);
    expect(region?.textContent).toBe("");
  });

  it("renders wait duration and builder next-actor cue for a quiet-build wait (G1, G3)", async () => {
    const events: FactoryEvent[] = [
      ev({
        kind: "liveness",
        receivedAt: T0,
        label: "check-in",
        payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
      ev({
        kind: "action",
        receivedAt: T0 + 1_000,
        label: "build: Xcode build started",
        payload: { type: "action", itemKind: "command_execution" },
      }),
      ev({
        kind: "wait_opened",
        receivedAt: T0 + 1_000,
        label: "wait: Xcode build",
        payload: {
          type: "wait_opened",
          waitId: "xcode-build",
          waitClass: "build_link",
          unblocker: "Xcode build",
          ...FACTORY_WAIT_THRESHOLDS.build_link,
        },
      }),
      ev({
        kind: "liveness",
        receivedAt: T0 + 120_000,
        label: "check-in",
        payload: { type: "check_in", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
    ];

    const state = clientState(events, T0 + 121_000);
    await using screen = await render(<FactoryActivityPanelView data={state} now={T0 + 121_000} />);

    await expect
      .element(screen.getByTestId("factory-activity-state"))
      .toHaveTextContent("Waiting on Xcode build (2m 0s)");
    await expect
      .element(screen.getByTestId("factory-activity-wait-duration"))
      .toHaveTextContent("2m 0s");
    await expect
      .element(screen.getByTestId("factory-activity-next-actor"))
      .toHaveTextContent("Next: builder, no intervention needed");
    await expect
      .element(screen.getByTestId("factory-activity-last-action"))
      .toHaveTextContent("Last action: build: Xcode build started, 2m ago");

    // Spoken live region omits ticking durations and announces state + next actor only.
    const liveRegion = screen.container.querySelector('[aria-live="polite"]');
    expect(liveRegion?.textContent).toContain("Waiting on Xcode build");
    expect(liveRegion?.textContent).toContain("Next: builder, no intervention needed");
    expect(liveRegion?.textContent).not.toContain("2m 0s");
  });

  it("renders longer_than_usual wait duration and builder cue without false intervention (G1, G3)", async () => {
    const events: FactoryEvent[] = [
      ev({
        kind: "liveness",
        receivedAt: T0,
        label: "check-in",
        payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
      ev({
        kind: "action",
        receivedAt: T0 + 1_000,
        label: "build: Xcode build started",
        payload: { type: "action", itemKind: "command_execution" },
      }),
      ev({
        kind: "wait_opened",
        receivedAt: T0 + 1_000,
        label: "wait: Xcode build",
        payload: {
          type: "wait_opened",
          waitId: "xcode-build",
          waitClass: "build_link",
          unblocker: "Xcode build",
          ...FACTORY_WAIT_THRESHOLDS.build_link,
        },
      }),
      ev({
        kind: "liveness",
        receivedAt: T0 + 185_000,
        label: "check-in",
        payload: { type: "check_in", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
    ];

    const state = clientState(events, T0 + 186_000);
    await using screen = await render(<FactoryActivityPanelView data={state} now={T0 + 186_000} />);

    await expect
      .element(screen.getByTestId("factory-activity-state"))
      .toHaveTextContent("Longer than usual: waiting on Xcode build (3m 5s)");
    await expect
      .element(screen.getByTestId("factory-activity-next-actor"))
      .toHaveTextContent("Next: builder, no intervention needed");
  });

  it("retains wait detail alongside Contact lost, check-in gap, last action, and PM/operator intervene cue for dead-worker (G2, G3)", async () => {
    const events: FactoryEvent[] = [
      ev({
        kind: "liveness",
        receivedAt: T0,
        label: "check-in",
        payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
      ev({
        kind: "action",
        receivedAt: T0 + 50,
        label: "install: started",
        payload: { type: "action", itemKind: "command_execution" },
      }),
      ev({
        kind: "wait_opened",
        receivedAt: T0 + 50,
        label: "wait: dependency install",
        payload: {
          type: "wait_opened",
          waitId: "expo-install",
          waitClass: "dependency_install",
          unblocker: "dependency install",
          warnMs: FACTORY_UNCLASSIFIED_WARN_MS,
          deadlineMs: null,
        },
      }),
    ];

    const state = clientState(events, T0 + 130_000);
    await using screen = await render(<FactoryActivityPanelView data={state} now={T0 + 130_000} />);

    await expect
      .element(screen.getByTestId("factory-activity-state"))
      .toHaveTextContent("Contact lost: waiting on dependency install");
    await expect
      .element(screen.getByTestId("factory-activity-checkin-gap"))
      .toHaveTextContent("No check-in for 2m");
    await expect
      .element(screen.getByTestId("factory-activity-next-actor"))
      .toHaveTextContent("Next: PM/operator, intervene (check runner, stop, or escalate)");
    await expect
      .element(screen.getByTestId("factory-activity-last-action"))
      .toHaveTextContent("Last action: install: started, 2m ago");
  });

  it("renders plain Contact lost without open wait and a request outcome cue when idle (G2, G3)", async () => {
    const lostEvents: FactoryEvent[] = [
      ev({
        kind: "liveness",
        receivedAt: T0,
        label: "check-in",
        payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
      ev({
        kind: "action",
        receivedAt: T0 + 1_000,
        label: "Turn started",
        payload: { type: "action", itemKind: FACTORY_TURN_STARTED },
      }),
    ];

    await using screen = await render(
      <FactoryActivityPanelView data={clientState(lostEvents, T0 + 45_000)} now={T0 + 45_000} />,
    );
    await expect
      .element(screen.getByTestId("factory-activity-state"))
      .toHaveTextContent("Contact lost");
    expect(screen.getByTestId("factory-activity-state").element().textContent).toBe("Contact lost");
    await expect
      .element(screen.getByTestId("factory-activity-next-actor"))
      .toHaveTextContent("Next: PM/operator, intervene (check runner, stop, or escalate)");

    const idleEvents: FactoryEvent[] = [
      ...lostEvents,
      ev({
        kind: "action",
        receivedAt: T0 + 2_000,
        label: "Turn finished",
        payload: { type: "action", itemKind: FACTORY_TURN_ENDED },
      }),
    ];
    await screen.rerender(
      <FactoryActivityPanelView data={clientState(idleEvents, T0 + 5_000)} now={T0 + 5_000} />,
    );
    await expect
      .element(screen.getByTestId("factory-activity-state"))
      .toHaveTextContent("Idle · No active turn or wait reported");
    await expect
      .element(screen.getByTestId("factory-activity-next-actor"))
      .toHaveTextContent("Check the request for its outcome");
  });
});

describe("FactoryActivityPanel for someone who cannot make the pending decision", () => {
  const release = "gate:run-1:review:release";
  const principal = (actorId: string, roles: string[]) => ({
    principal: {
      actorId,
      displayName: actorId,
      rolesByProject: { shop: roles },
      globalOperator: false,
    },
  });
  it.each([
    [
      "a PM, routed to the owner",
      principal("pat", ["pm"]),
      "alice",
      "Waiting on Alice Owner: Decision needed",
      "Next: nothing is needed from you",
    ],
    [
      "a PM, routed to the owner role",
      principal("pat", ["pm"]),
      "role:owner",
      "Waiting on the project owner: Decision needed",
      "Next: nothing is needed from you",
    ],
    [
      "the owner",
      principal("alice", ["owner"]),
      "alice",
      "Needs you: Decision needed",
      "Next: review the pending request and respond",
    ],
    [
      "another owner",
      principal("bob", ["owner"]),
      "alice",
      "Waiting on Alice Owner: Decision needed",
      "Next: you can also decide",
    ],
  ])("says who decides instead of Needs you (%s)", async (_case, whoami, owner, state, next) => {
    live.queries = {
      whoami,
      decisions: {
        decisions: [
          {
            decisionId: release,
            requestId: "req-1",
            project: "shop",
            owner,
            state: "open",
            permittedActions: ["approve", "reject"],
          },
        ],
      },
      members: {
        members: [
          { projectId: "shop", actorId: "alice", displayName: "Alice Owner", roles: ["owner"] },
        ],
      },
    };
    live.activity = {
      data: clientState(
        [
          ev({
            kind: "decision",
            receivedAt: T0,
            label: "Decision needed",
            payload: {
              type: "decision.opened",
              decisionId: release,
              owner,
              permittedActions: ["approve", "reject"],
            },
          }),
        ],
        T0,
      ),
      error: null,
      isPending: false,
    };
    try {
      await using screen = await render(
        <FactoryActivityPanel
          environmentId={EnvironmentId.make("local")}
          requestId={FactoryRequestId.make("req-1")}
        />,
      );
      await expect.element(screen.getByTestId("factory-activity-state")).toHaveTextContent(state);
      await expect
        .element(screen.getByTestId("factory-activity-next-actor"))
        .toHaveTextContent(next);
    } finally {
      live.queries = {};
      live.activity = { data: null, error: null, isPending: false };
    }
  });
});
