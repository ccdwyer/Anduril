import "~/index.css";
import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  FactoryIntakeListWorkItemsInput,
  type FactoryFeatureProgress,
} from "@t3tools/contracts/factoryIntake";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import * as Schema from "effect/Schema";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { StartFactoryRequest, StartFactoryRequestLink } from "../ideation/StartFactoryRequest";
import { OperationsBoard } from "./OperationsBoard";

const state = vi.hoisted(() => ({
  queueUnavailable: undefined as "unreachable" | "restart" | undefined,
  query: vi.fn(),
  create: vi.fn(),
  queue: "allowed",
  steer: "allowed",
  hasProjectOwner: true,
  members: [] as Array<{
    projectId: string;
    actorId: string;
    displayName: string;
    roles: string[];
  }>,
  offerOwnership: false,
  canOperate: true,
  scopeChecking: false,
  configured: true,
  actor: "alice",
  atom: null as unknown,
  reviewed: false,
  recentDelivery: false,
  queued: null as null | {
    intake: string;
    feature?: FactoryFeatureProgress;
    requester?: string;
    controlHold?: "drain" | "freeze";
    workerPaused?: true;
    reopenQueuesBuild?: boolean;
    stepsLeftAfterPr?: "review" | "merged";
    deferral?: { untilMs: number | null };
    settlementRevision: number | null;
    pendingCharges?: number;
    estimatedCharges?: number;
    verification?: string;
    webVerifierHold?: string;
    mobileVerifierHold?: string;
    mobileVerifierPlatform?: string;
    repositoryHold?: boolean;
    budgetHold?: string;
    budgetHoldScope?: string;
    budgetHoldRunId?: string;
    holdSinceMs?: number;
    blockedEscalationAtMs?: number;
    stopEscalationAtMs?: number;
    ownerEscalationDueAtMs?: number;
    run?: string;
    runId?: string;
    spendUsd?: number | null;
    spendAtLeastUsd?: number;
    settlementMayStop?: boolean;
    restartable?: string;
    runError?: string;
    finishing?: boolean;
    deliveryKind?: string;
    execution?: string;
    prNumber?: number;
    prUrl?: string;
    rollback?: string;
    revertPrNumber?: number;
    revertPrUrl?: string;
  },
  refresh: vi.fn(),
  restart: vi.fn(),
  rerun: vi.fn(),
  setKind: vi.fn(),
  error: null as string | null,
  rosters: new Set<string>(),
  empty: false,
  control: "open",
  canLift: false,
  verify: false,
  only: null as string | null,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => state.canOperate,
  useEnvironmentScopeDenied: () => !state.canOperate && !state.scopeChecking,
}));
vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: () => state.create as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    state.configured
      ? new Map([["env:board", { settings: DEFAULT_SERVER_SETTINGS }]])
      : new Map()) as never,
}));
vi.mock(import("../steering/steeringRpc"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    factorySteeringEnvironment: { ...actual.factorySteeringEnvironment, control: () => "control" },
  } as never;
});
vi.mock("../fleet/fleetRpc", () => ({
  factoryRolesEnvironment: {
    listProjectMembers: ({ input }: { input: { projectId: string } }) => {
      state.rosters.add(input.projectId);
      return "requestAccess";
    },
  },
}));
const http = vi.hoisted(() => vi.fn<typeof import("../factoryHttp").fetchFactoryHttp>());
vi.mock(import("../factoryHttp"), () => ({ fetchFactoryHttp: http }));
vi.mock(import("../execution/executionRpc"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  return {
    ...actual,
    rerunFactoryWorkerCheck: state.rerun,
    factoryExecutionEnvironment: {
      ...actual.factoryExecutionEnvironment,
      rerunWorkerCheck: { permissionAtom: () => allowed },
      verifyHead: { permissionAtom: () => (state.verify ? allowed : denied) },
    },
  } as never;
});
vi.mock(import("../intake/intakeRpc"), async (original) => ({
  ...(await original()),
  restartIntakeWorkItem: state.restart,
  setIntakeWorkItemKind: state.setKind,
}));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const runtime = await original();
  return {
    ...runtime,
    createEnvironmentRpcQueryAtomFamily: ((
      ...args: Parameters<typeof runtime.createEnvironmentRpcQueryAtomFamily>
    ) => {
      const family = runtime.createEnvironmentRpcQueryAtomFamily(...args);
      return (...target: Parameters<typeof family>) => {
        state.query(...target);
        return family(...target);
      };
    }) as typeof runtime.createEnvironmentRpcQueryAtomFamily,
  };
});
const alpha = ProjectId.make("alpha");
const env = EnvironmentId.make("env:board");
const root = FactoryRequestId.make("root");
const items = [
  {
    workItemId: "checkout",
    projectId: alpha,
    source: "manual",
    redactedSummary: "Add checkout banner",
    requestId: root,
    severity: "high",
  },
  {
    workItemId: "queued",
    projectId: alpha,
    source: "sentry",
    redactedSummary: "[web] Repair avatar upload: The preview stays blank",
    name: "Repair avatar upload",
    severity: "low",
  },
  {
    workItemId: "blocked",
    projectId: alpha,
    source: "manual",
    redactedSummary: "Change invoice",
    severity: "critical",
  },
  {
    workItemId: "private",
    projectId: "other-project",
    source: "manual",
    redactedSummary: "Outside this project",
    severity: "low",
  },
];
const operations = [
  {
    workItemId: "checkout",
    projectId: alpha,
    runId: "run-1",
    workflow: "checkout",
    currentNode: "review",
    requestId: root,
    chatId: root,
    run: "waiting_approval",
    verification: "verified",
    pendingApprovals: 1,
    approvalOpenedAtMs: Date.parse("2026-12-11T18:25:00Z"),
    approver: "Casey",
    spendUsd: 4.32,
  },
  { workItemId: "queued", projectId: alpha, intake: "pending", pendingApprovals: 0 },
  { workItemId: "blocked", projectId: alpha, verification: "blocked", pendingApprovals: 0 },
  {
    workItemId: "private",
    projectId: "other-project",
    requestId: "other-root",
    runId: "other-run",
    requester: "Original PM",
    assignee: "Morgan",
    run: "failed",
    pendingApprovals: 0,
  },
];
// The factory control has its own suite; here it would read the board's query mock.
vi.mock(import("./FactoryControlStatus"), () => ({ FactoryControlStatus: () => null }));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => {
    if (atom === "control") return { data: { mode: state.control, canLift: state.canLift } };
    if (atom === "requestAccess")
      return {
        data: {
          canBecomeOwner: state.offerOwnership,
          requestAccess: { steer: state.steer, approve: "allowed" },
          members: [
            ...(state.hasProjectOwner ? [{ projectId: "beta", roles: ["owner"] }] : []),
            ...state.members,
          ],
          readiness: {
            actorId: state.actor,
            projectId: "beta",
            actions: { queueBuild: state.queue },
          },
        },
        error: null,
        isPending: false,
        refresh: state.refresh,
      };
    state.atom = atom;
    return {
      data: {
        queueUnavailable: state.queueUnavailable,
        workItems: (state.empty
          ? []
          : items.filter((item) => !state.only || item.workItemId === state.only)
        ).map((item) => ({
          ...item,
          ...(state.queued && item.workItemId === "queued"
            ? { source: "manual", requestId: root }
            : {}),
          updatedAtMs: Date.parse(
            state.recentDelivery && item.workItemId === "queued"
              ? "2026-12-11T18:34:00Z"
              : "2026-12-11T18:30:00Z",
          ),
          createdAtMs: Date.parse(
            state.recentDelivery && item.workItemId === "queued"
              ? "2026-12-10"
              : item.workItemId === "private"
                ? "2026-12-09"
                : "2026-12-11T18:00:00Z",
          ),
        })),
        operations: state.queued
          ? operations.map((op) =>
              op.workItemId === "queued"
                ? { ...op, ...state.queued, requestId: root, chatId: root, attempts: 0 }
                : op,
            )
          : state.reviewed
            ? operations.map((op) =>
                op.workItemId === "checkout"
                  ? { ...op, pendingApprovals: 0, approver: null, reviewedAtMs: 123 }
                  : op,
              )
            : operations,
      },
      dataUpdatedAt: Date.parse("2026-12-11T18:35:00Z"),
      isSuccess: !state.error,
      error: state.error,
      refresh: state.refresh,
    };
  }) as never,
}));

// The default test viewport is phone-sized, where search and filters fold away.
async function desktopViewport(): Promise<AsyncDisposable> {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
}

describe("Factory operations board", () => {
  const project = {
    ...OrchestrationProjectShell.make({
      id: ProjectId.make("beta"),
      title: "Checkout",
      workspaceRoot: "/work/checkout",
      defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
      scripts: [],
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    }),
    environmentId: env,
  };
  const emptyBoard = (startRequestId: string | undefined, actorId = "alice") => (
    <StartFactoryRequest
      project={project}
      actorId={startRequestId ? actorId : undefined}
      startRequestId={startRequestId}
    >
      <div id={startRequestId}>
        {startRequestId && <StartFactoryRequestLink startRequestId={startRequestId} primary />}
      </div>
      <OperationsBoard
        environmentId={env}
        projectId={project.id}
        actorId={SteeringAuthorId.make(actorId)}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
        startRequestId={startRequestId}
      />
    </StartFactoryRequest>
  );
  it.each(["freeze", "drain"])(
    "does not suggest an unqueueable request during %s",
    async (mode) => {
      state.control = mode;
      onTestFinished(() => {
        state.control = "open";
        state.canLift = false;
      });
      await using screen = await render(emptyBoard("factory-new-request"));
      await expect.element(screen.getByText(/Wait until Factory resumes/)).toBeVisible();
      expect(screen.getByText(/Choose “New request” above/).query()).toBeNull();
      expect(screen.getByText(/Choose “Resume” above/).query()).toBeNull();
      state.canLift = true;
      await screen.rerender(emptyBoard("factory-new-request"));
      await expect.element(screen.getByText(/Choose “Resume” above/)).toBeVisible();
      expect(screen.getByText(/Wait until Factory resumes/).query()).toBeNull();
    },
  );
  it.each(["unreachable", "restart"] as const)(
    "shows a remote queue outage (%s) and clears it on recovery",
    async (problem) => {
      state.queueUnavailable = problem;
      try {
        await using screen = await render(emptyBoard("factory-new-request"));
        const warning = screen.getByText(
          problem === "restart"
            ? /Remote work is stopped until this server restarts.*results.*unknown/
            : /The remote job queue is unavailable/,
        );
        await expect.element(warning).toBeVisible();
        state.queueUnavailable = undefined;
        await screen.rerender(emptyBoard("factory-new-request"));
        expect(warning.query()).toBeNull();
      } finally {
        state.queueUnavailable = undefined;
      }
    },
  );

  it("starts one chat from an empty project in one action without a provider message", async () => {
    state.create.mockReset().mockResolvedValue(AsyncResult.success({}));
    await using screen = await render(emptyBoard("factory-new-request"));
    const actions = vi.fn();
    screen.container.addEventListener("click", actions);
    const empty = screen.getByText("No requests yet").element().parentElement!;
    await vi.waitFor(() => expect(empty.textContent).toContain("Choose “New request” above"));
    expect(empty.querySelector("button")).toBeNull();
    const start = screen.getByRole("button", { name: "New request" }).element();
    expect(start.textContent).toBe("New request");
    await userEvent.click(start);
    expect(actions).toHaveBeenCalledTimes(1);
    expect(state.create).toHaveBeenCalledTimes(1);
    const created = state.create.mock.calls[0]![0].input;
    expect(created.projectId).toBe(project.id);
    expect(created.message).toBeUndefined();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.href).toContain(
        `/${created.threadId}#factory-plan-change`,
      ),
    );
  });

  it("resumes the same empty project chat from the header after a lost keyboard submission", async () => {
    using _storage = { [Symbol.dispose]: () => window.sessionStorage.clear() };
    state.create
      .mockReset()
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValue(AsyncResult.success({}));
    await using screen = await render(emptyBoard("factory-new-request"));
    const empty = screen.getByText("No requests yet").element().parentElement!;
    const header = screen.container.querySelector<HTMLElement>("#factory-new-request")!;
    await vi.waitFor(() => expect(empty.querySelector("button")).toBeNull());
    header.style.transform = "translateY(-200vh)";
    await vi.waitFor(() => expect(empty.querySelector("button")).toBeVisible());
    const link = empty.querySelector("button")!;
    link.focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(link.textContent).toContain("Resume request"));
    await screen.rerender(<div>Project list</div>);
    await screen.rerender(emptyBoard("factory-new-request"));
    expect(screen.container.querySelector("#factory-new-request button")?.textContent).toBe(
      "Resume request",
    );
    await userEvent.click(
      screen.container.querySelector<HTMLButtonElement>("#factory-new-request button")!,
    );
    expect(state.create).toHaveBeenCalledTimes(2);
    expect(state.create.mock.calls[1]).toEqual(state.create.mock.calls[0]);
  });

  it("says who can act when the server refuses a new chat, and keeps the retry for lost replies", async () => {
    using _storage = { [Symbol.dispose]: () => window.sessionStorage.clear() };
    const refuse = (error: unknown) => AsyncResult.failure(Cause.fail(error));
    state.create
      .mockReset()
      .mockResolvedValueOnce(
        refuse(
          new EnvironmentAuthorizationError({
            message: "denied",
            requiredScope: AuthOrchestrationOperateScope,
          }),
        ),
      )
      .mockResolvedValueOnce(
        refuse(new OrchestrationDispatchCommandError({ message: "Project is archived." })),
      )
      .mockRejectedValueOnce(new Error("response lost"));
    await using screen = await render(emptyBoard("factory-new-request"));
    const start = () =>
      screen.container.querySelector<HTMLButtonElement>("#factory-new-request button")!;
    const alert = () => screen.container.querySelector("#factory-new-request [role=alert]");
    for (const copy of [
      "This connection cannot start chats. Ask the administrator for permission to operate.",
      "The server refused the new chat: Project is archived. If this keeps happening, tell the server administrator.",
      "Could not open the request. Try again to resume the same chat.",
    ]) {
      await userEvent.click(start());
      await vi.waitFor(() => expect(alert()?.textContent).toBe(copy));
    }
  });

  it("resumes the same empty project chat after a full reload", async () => {
    using _storage = { [Symbol.dispose]: () => window.sessionStorage.clear() };
    state.create
      .mockReset()
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValue(AsyncResult.success({}));
    {
      await using before = await render(emptyBoard("factory-new-request"));
      const start = before.container.querySelector<HTMLButtonElement>(
        "#factory-new-request button",
      )!;
      await userEvent.click(start);
      await vi.waitFor(() => expect(start.textContent).toBe("Resume request"));
    }
    // A new router history stands in for the reloaded tab; session storage survives.
    await using screen = await render(emptyBoard("factory-new-request"));
    const resume = screen.container.querySelector<HTMLButtonElement>(
      "#factory-new-request button",
    )!;
    expect(resume.textContent).toBe("Resume request");
    await userEvent.click(resume);
    expect(state.create).toHaveBeenCalledTimes(2);
    expect(state.create.mock.calls[1]).toEqual(state.create.mock.calls[0]);
    const { threadId } = state.create.mock.calls[0]![0].input;
    await vi.waitFor(() =>
      expect(screen.router?.state.location.href).toContain(`/${threadId}#factory-plan-change`),
    );
    await screen.rerender(<div>Project list</div>);
    await screen.rerender(emptyBoard("factory-new-request"));
    expect(screen.container.querySelector("#factory-new-request button")?.textContent).toBe(
      "New request",
    );
  });

  it("keeps independent chat retries when two PMs lose their response on the same Board", async () => {
    using _storage = { [Symbol.dispose]: () => window.sessionStorage.clear() };
    state.create.mockReset().mockRejectedValue(new Error("response lost"));
    await using screen = await render(emptyBoard("factory-new-request"));
    for (const actor of ["alice", "bob", "alice", "bob"]) {
      await screen.rerender(emptyBoard("factory-new-request", actor));
      const button = screen.container.querySelector<HTMLButtonElement>(
        "#factory-new-request button",
      )!;
      expect(button.textContent).toBe(
        state.create.mock.calls.length < 2 ? "New request" : "Resume request",
      );
      await userEvent.click(button);
      await vi.waitFor(() => expect(button.textContent).toBe("Resume request"));
    }
    const [alice, bob, aliceRetry, bobRetry] = state.create.mock.calls;
    expect(alice![0].input.threadId).not.toBe(bob![0].input.threadId);
    expect(aliceRetry).toEqual(alice);
    expect(bobRetry).toEqual(bob);
  });

  it("points the first operator to the existing consent above the empty board", async () => {
    state.hasProjectOwner = false;
    state.offerOwnership = true;
    try {
      await using screen = await render(emptyBoard(undefined));
      const empty = screen.getByText("No requests yet").element().parentElement!;
      expect(empty.textContent).toContain("Confirm ownership first.");
      expect(empty.querySelector("a")?.getAttribute("href")).toBe("#factory-confirm-owner");
      expect(empty.textContent).not.toContain("Ask a project owner");
      expect(empty.querySelector('a[href*="factory-submit-access"]')).toBeNull();
      state.offerOwnership = false;
      await screen.rerender(emptyBoard(undefined));
      expect(empty.textContent).toContain("Ask a global operator");
      expect(empty.textContent).not.toContain("Confirm ownership first.");
      state.hasProjectOwner = true;
      await screen.rerender(emptyBoard("factory-new-request"));
      expect(empty.textContent).toContain("New request");
    } finally {
      state.offerOwnership = false;
      state.hasProjectOwner = true;
    }
  });

  it("points to role policies when a PM cannot start a brief even with submission access", async () => {
    state.steer = "role_required";
    try {
      await using screen = await render(emptyBoard("factory-new-request"));
      const empty = screen.getByText("No requests yet").element().parentElement!;
      expect(empty.querySelector('a[href*="factory-request-permissions"]')?.textContent).toContain(
        "Role Policies",
      );
      expect(empty.querySelector("button")).toBeNull();
      state.queue = "role_required";
      await screen.rerender(emptyBoard("factory-new-request"));
      expect(empty.textContent).not.toContain("You can draft a brief");
    } finally {
      state.steer = "allowed";
      state.queue = "allowed";
    }
  });

  it("explains how to get access on an empty project and rejects stale permissions", async () => {
    state.queue = "role_required";
    try {
      await using screen = await render(emptyBoard("factory-new-request"));
      const empty = screen.getByText("No requests yet").element().parentElement!;
      expect(empty.textContent).toContain("Ask a project owner for permission to submit work");
      expect(empty.querySelector('a[href*="factory-submit-access"]')).toBeTruthy();
      state.hasProjectOwner = false;
      await screen.rerender(emptyBoard("factory-new-request"));
      expect(empty.textContent).not.toContain("Ask a project owner");
      expect(empty.textContent).toContain("global operator");
      state.hasProjectOwner = true;
      state.queue = "allowed";
      state.canOperate = false;
      await screen.rerender(emptyBoard("factory-new-request"));
      expect(empty.textContent).toContain("read-only connection");
      // Access that is still loading is not a denial.
      state.scopeChecking = true;
      await screen.rerender(emptyBoard("factory-new-request"));
      expect(empty.textContent).toContain("Checking access…");
      expect(empty.textContent).not.toContain("read-only connection");
      state.scopeChecking = false;
      state.canOperate = true;
      state.configured = false;
      await screen.rerender(emptyBoard("factory-new-request"));
      expect(empty.querySelector('a[href*="/settings/providers"]')?.textContent).toContain(
        "Enable a provider",
      );
      state.configured = true;
      state.actor = "bob";
      await screen.rerender(emptyBoard("factory-new-request"));
      expect(empty.textContent).toContain("Permission check unavailable");
      expect(empty.textContent).not.toContain("New request");
      await screen.rerender(emptyBoard(undefined));
      expect(empty.textContent).toContain("Ask a project owner for intake access.");
    } finally {
      state.canOperate = true;
      state.configured = true;
      state.hasProjectOwner = true;
      state.queue = "allowed";
      state.actor = "alice";
    }
  });

  it("surfaces an escalated hold and its deadline across projects until release", async () => {
    const chat = vi.fn();
    const view = () => (
      <OperationsBoard
        environmentId={env}
        projectId={ProjectId.make("beta")}
        actorId={SteeringAuthorId.make("alice")}
        onInspect={vi.fn()}
        onOpenChat={chat}
      />
    );
    const running = {
      intake: "dispatched",
      settlementRevision: null,
      run: "running",
      runId: "run",
    };
    const since = Date.parse("2026-12-11T18:10:00Z");
    const due = since + 420000;
    state.queued = { ...running, holdSinceMs: since, ownerEscalationDueAtMs: due };
    try {
      await using screen = await render(view());
      await userEvent.click(screen.getByRole("button", { name: "Board tools" }));
      onTestFinished(() => window.localStorage.removeItem("factory.board.tools"));
      await userEvent.click(screen.getByRole("button", { name: "All projects" }));
      const row = screen.getByTestId("board-item-queued");
      expect(row.query()?.textContent ?? "").toContain("Owner escalation due");
      expect(row.element().textContent).toContain(new Date(due).toLocaleString());
      await userEvent.click(screen.getByRole("button", { name: "Console" }));
      const option = screen.getByRole("option", { name: /Repair avatar upload$/ });
      expect(option.element().textContent).toContain("alpha · Hold");
      await userEvent.click(screen.getByRole("button", { name: "List", exact: true }));
      expect(row.element().textContent).not.toContain("The preview stays blank");
      await userEvent.click(row);
      const ticket = page.getByTestId("board-ticket");
      expect(ticket.element().textContent).toContain("The preview stays blank");
      expect(ticket.element().textContent).toContain("Hold escalated to you");
      expect(ticket.element().textContent).toContain(new Date(since).toLocaleString());
      await userEvent.click(page.getByRole("button", { name: "Open chat" }));
      expect(chat).toHaveBeenCalledExactlyOnceWith(root, alpha, undefined);
      state.queued = { ...running, blockedEscalationAtMs: since, stopEscalationAtMs: due };
      await screen.rerender(view());
      expect(row.query()?.textContent ?? "").toContain("Blocked command");
      expect(row.element().textContent).toContain("Work restarted after Stop");
      await userEvent.click(row);
      expect(ticket.element().textContent).toContain("Review it in chat");
      expect(ticket.element().textContent).toContain("Check the step in chat");
      state.queued = { ...running, stopEscalationAtMs: due };
      await screen.rerender(view());
      expect(ticket.element().textContent).not.toContain("Blocked command");
      expect(ticket.element().textContent).toContain("Check the step in chat");
      state.queued = running;
      await screen.rerender(view());
      expect(row.query()).toBeNull();
      expect(ticket.query()).toBeNull();
    } finally {
      state.queued = null;
    }
  });

  it("shows ticket progress without a false owner or run link and names a ticket stop", async () => {
    const feature: FactoryFeatureProgress = {
      id: "checkout",
      generation: 0,
      notice: null,
      tickets: [
        { id: "A", title: "Cart", state: "verified" },
        { id: "B", title: "Address", state: "building" },
      ],
    };
    state.queued = {
      intake: "claimed",
      settlementRevision: null,
      run: "pending",
      requester: "alice",
      feature,
    };
    const view = () => (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("alice")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    try {
      await using screen = await render(view());
      await userEvent.click(screen.getByRole("button", { name: "All projects" }));
      expect(screen.getByTestId("board-item-queued").query()).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: /Needs attention/ }));
      const row = screen.getByTestId("board-item-queued");
      expect(row.element().textContent).toContain("Building tickets · 1/2");
      state.queued = { ...state.queued, feature: { ...feature, tickets: [] } };
      await screen.rerender(view());
      expect(row.element().textContent).not.toContain("0/0");
      state.queued = { ...state.queued, feature };
      await screen.rerender(view());
      expect(row.element().textContent).not.toMatch(/alice|Start failed|Status unavailable/i);
      await userEvent.click(row);
      expect(page.getByTestId("board-ticket").element().textContent).not.toMatch(
        /Inspect run|Start failed/,
      );
      state.queued = { ...state.queued, feature: { ...feature, notice: { code: "builds_off" } } };
      await screen.rerender(view());
      expect(row.element().textContent).toContain("Ask an owner to turn builds on.");
      state.queued = {
        ...state.queued,
        intake: "dispatched",
        runId: "combined",
        verification: "blocked",
        feature: { ...feature, notice: { code: "verification" } },
      };
      await screen.rerender(view());
      const detail = page.getByTestId("board-ticket").element().textContent;
      expect(detail).toContain(
        "Open Review build to see why verification stopped and what to do next.",
      );
      expect(detail).not.toContain("Rebuild the affected ticket");
    } finally {
      state.queued = null;
    }
  });

  it("routes a budget stop to the owner and removes it after the limit is raised", async () => {
    const view = () => (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("alice")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    const running = {
      intake: "retry_pending",
      settlementRevision: null,
      run: "running",
      runId: "pinned",
    };
    state.queued = {
      ...running,
      budgetHold: "max_turns",
      budgetHoldScope: "project",
      budgetHoldRunId: "outer-budget-run",
    };
    try {
      await using screen = await render(view());
      await userEvent.click(screen.getByRole("button", { name: "All projects" }));
      const row = screen.getByTestId("board-item-queued");
      await userEvent.click(row);
      const ticket = page.getByTestId("board-ticket");
      expect(row.element().textContent).toContain("Waiting on a project owner");
      expect(ticket.element().textContent).toContain("Project budget");
      expect(ticket.element().textContent).toContain("Turn limit reached");
      expect(ticket.element().textContent).toContain("pinned");
      expect(ticket.element().textContent).toContain("outer-budget-run");
      expect(ticket.element().textContent).toContain("The build then goes ahead by itself");
      state.queued = { ...state.queued, intake: "dispatched", run: "waiting_approval" };
      await screen.rerender(view());
      expect(ticket.element().textContent).toContain("Project budget");
      expect(ticket.element().textContent).toContain("The build then goes ahead by itself");
      state.queued = { ...running, budgetHold: "max_cost_usd", budgetHoldScope: "request" };
      await screen.rerender(view());
      expect(ticket.element().textContent).toContain("Request spending limit reached");
      expect(ticket.element().textContent).not.toContain("Project budget");
      state.queued = { ...running, budgetHold: "max_cost_usd", budgetHoldScope: "member" };
      await screen.rerender(view());
      expect.soft(ticket.element().textContent).toContain("Member limit");
      expect.soft(ticket.element().textContent).toContain("raise the limit");
      for (const [scope, hold] of [
        ["member", "settlement_pending"],
        ["project", "reserved"],
      ] as const) {
        state.queued = { ...running, budgetHold: hold, budgetHoldScope: scope };
        await screen.rerender(view());
        expect.soft(row.element().textContent).toContain("Waiting on a project owner");
        expect.soft(ticket.element().textContent).toContain("Inspect run → Accept estimated cost");
        expect.soft(ticket.element().textContent).not.toContain("raise the limit");
      }
      state.queued = { ...running, budgetHold: "owner_required", budgetHoldScope: "member" };
      await screen.rerender(view());
      expect(row.element().textContent).toContain("Waiting on a project owner");
      expect(ticket.element().textContent).toContain("confirm who requested this work");
      state.queued = { ...running, intake: "dispatched" };
      await screen.rerender(view());
      expect(row.query()).toBeNull();
    } finally {
      state.queued = null;
    }
  });

  it("routes held builds to the right verifier owner until dispatch can resume", async () => {
    const view = () => (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("alice")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    const pending = { intake: "pending", settlementRevision: null };
    state.queued = { ...pending, verification: "blocked", webVerifierHold: "disabled" };
    try {
      await using screen = await render(view());
      await userEvent.click(screen.getByRole("button", { name: "All projects" }));
      const row = screen.getByTestId("board-item-queued");
      await userEvent.click(row);
      const ticket = page.getByTestId("board-ticket");
      expect(ticket.element().textContent).toContain(
        "Ask a project owner to enable the browser check",
      );
      expect(ticket.element().textContent).toContain("This build will resume automatically");
      expect(ticket.element().querySelector('a[href$="#factory-web-verifier"]')).not.toBeNull();
      expect(ticket.element().textContent).not.toContain("can be verified again");
      expect(row.element().textContent).toContain("Waiting on a project owner");
      state.queued = { ...state.queued, webVerifierHold: "server" };
      await screen.rerender(view());
      expect(ticket.element().textContent).toContain(
        "enable the web verifier and restart the server",
      );
      expect(row.element().textContent).toContain("Waiting on a server administrator");
      state.queued = {
        ...pending,
        verification: "blocked",
        mobileVerifierPlatform: "android",
        mobileVerifierHold: "server",
      };
      await screen.rerender(view());
      expect(ticket.element().textContent).toContain("Android");
      expect(row.element().textContent).toContain("Waiting on a server administrator");
      const setup = ticket
        .element()
        .querySelector<HTMLAnchorElement>('a[href$="#factory-android-verifier"]');
      expect(setup?.search).toContain("factoryProject=alpha");
      expect(setup?.search).toContain("env=env%3Aboard");
      await userEvent.click(ticket.getByRole("link", { name: "Project setup" }));
      await expect.element(ticket).not.toBeInTheDocument();
      expect(screen.router?.state.location.hash).toBe("factory-android-verifier");
      await userEvent.click(row);
      state.queued = { ...pending, repositoryHold: true };
      await screen.rerender(view());
      expect(row.query()?.textContent).toContain("Waiting on a project owner");
      expect(ticket.query()?.textContent).toContain("restore the original repository");
      for (const [controlHold, reason] of [
        ["drain", "New requests paused"],
        ["freeze", "Factory frozen"],
      ] as const) {
        state.queued = { ...pending, controlHold };
        await screen.rerender(view());
        expect(row.query()?.textContent).toContain(reason);
        expect(row.element().textContent).toContain("Waiting on a project owner");
        // Only a global operator can lift a drain or freeze (SteeringRpc.setControl).
        expect(ticket.element().textContent).toContain(
          "A global operator resumes Factory for every project on this server",
        );
        expect(ticket.element().textContent).not.toContain("Ask the project owner");
      }
      state.queued = { ...pending, intake: "retry_pending", workerPaused: true };
      await screen.rerender(view());
      expect(row.query()?.textContent).toContain("Paused on this server");
      expect(row.element().textContent).not.toContain("Start failed");
      expect(ticket.element().textContent).toContain(
        "A project owner or operator can choose Resume in Connections → Workers → This server. Queued builds then start on their own.",
      );
      expect(ticket.element().textContent).not.toMatch(/Reason:|Fix the cause|global operator/);
      state.queued = pending;
      await screen.rerender(view());
      expect(row.query()).toBeNull();
      expect(ticket.query()).toBeNull();
    } finally {
      state.queued = null;
    }
  });

  it("keeps finished builds with a pending budget charge in the inbox until recorded", async () => {
    const view = () => (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("alice")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    state.queued = {
      intake: "dispatched",
      settlementRevision: null,
      run: "completed",
      runId: "finished",
      pendingCharges: 1,
      spendUsd: 0,
    };
    try {
      await using screen = await render(view());
      await userEvent.click(screen.getByRole("button", { name: "All projects" }));
      const row = screen.getByTestId("board-item-queued");
      expect(row.query()?.textContent ?? "").toContain("Budget charge pending");
      await userEvent.click(row);
      const ticket = page.getByTestId("board-ticket");
      expect(ticket.element().textContent).toContain(
        "Ask a project operator to check the dispatch",
      );
      state.queued = { ...state.queued, pendingCharges: 0, spendUsd: 1.25, estimatedCharges: 1 };
      await screen.rerender(view());
      expect(row.query()).toBeNull();
      expect(ticket.query()).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "All projects" }));
      expect(row.element().textContent).toContain("$1.25 (includes estimates)");
      expect(screen.getByText(/reported spend \(includes estimates\)/).query()).not.toBeNull();
      await userEvent.click(row);
      expect(ticket.element().textContent).toContain("$1.25 (includes estimates)");
    } finally {
      state.queued = null;
    }
  });

  it("repairs the held request from the all-project inbox and clears it on both boards", async () => {
    const view = () => (
      <>
        {["alice", "bob"].map((actor) => (
          <OperationsBoard
            key={actor}
            actorId={SteeringAuthorId.make(actor)}
            environmentId={env}
            projectId={alpha}
            onInspect={vi.fn()}
            onOpenChat={vi.fn()}
          />
        ))}
      </>
    );
    state.queued = { intake: "quarantined", settlementRevision: 0 };
    const released: unknown[] = [];
    http.mockReset().mockImplementation(async (_env, _route, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.action === "release") released.push(body);
      return Response.json({
        projectId: alpha,
        requestId: root,
        actorId: "alice",
        canEditShared: true,
        members: [{ actorId: "alice", displayName: "Alice" }],
        present: [],
        locations: [],
        revision: 0,
        assigneeId: null,
        note: "",
        privateNote: "",
        privateRevision: 0,
        events: [],
        readThrough: 0,
        quarantine: released.length ? undefined : { failedSequence: 9, canRelease: true },
      });
    });
    try {
      await using screen = await render(view());
      const boards = screen.getByTestId("factory-operations");
      await userEvent.click(boards.first().getByRole("button", { name: "All projects" }));
      await userEvent.click(boards.last().getByRole("button", { name: /Needs attention/ }));
      const rows = () => screen.container.querySelectorAll('[data-testid="board-item-queued"]');
      expect(rows()).toHaveLength(2);
      expect(rows()[0]?.textContent).toContain("Activity paused");
      expect(rows()[0]?.textContent).toContain("Waiting on a project owner");
      await userEvent.click(boards.first().getByTestId("board-item-queued"));
      await userEvent.click(page.getByRole("button", { name: "Repair and release" }));
      expect(released).toEqual([
        {
          action: "release",
          failedSequence: 9,
          projectId: alpha,
          requestId: root,
          expectedActorId: "alice",
        },
      ]);
      expect(state.refresh).toHaveBeenCalledOnce();
      state.queued = { intake: "pending", settlementRevision: 0 };
      await screen.rerender(view());
      expect(rows()).toHaveLength(0);
      expect(page.getByTestId("board-ticket").query()).toBeNull();
    } finally {
      state.queued = null;
      state.refresh.mockClear();
    }
  });

  it.each([
    ["https://github.com/Org/App/pull/12", true],
    ["javascript:alert(1)", false],
  ])("links the ticket's pull request only to a web address (%s)", async (prUrl, linked) => {
    state.queued = { intake: "dispatched", settlementRevision: 0, prNumber: 12, prUrl };
    onTestFinished(() => {
      state.queued = null;
    });
    await using screen = await render(
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("alice")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByTestId("board-item-queued"));
    const ticket = page.getByTestId("board-ticket");
    await expect.element(ticket.getByText("#12").first()).toBeVisible();
    const link = ticket.getByRole("link", { name: "#12" }).first();
    if (linked) {
      expect(link.element().getAttribute("href")).toBe(prUrl);
      expect(link.element().getAttribute("rel")).toBe("noreferrer");
    } else expect(link.query()).toBeNull();
  });

  it.each([
    ["verified_restored", true],
    ["remote_unknown_parked", false],
  ])(
    "links the rollback pull request unless the server doubts it (%s)",
    async (rollback, linked) => {
      const revertPrUrl = "https://github.com/Org/App/pull/101";
      state.queued = {
        intake: "dispatched",
        settlementRevision: 0,
        rollback,
        revertPrNumber: 101,
        revertPrUrl,
      };
      onTestFinished(() => {
        state.queued = null;
      });
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          actorId={SteeringAuthorId.make("alice")}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      await userEvent.click(screen.getByTestId("board-item-queued"));
      const ticket = page.getByTestId("board-ticket");
      await userEvent.click(ticket.getByText("Details", { exact: true }));
      onTestFinished(() => window.localStorage.removeItem("factory.ticket.details"));
      await expect.element(ticket.getByText("#101")).toBeVisible();
      const link = ticket.getByRole("link", { name: "#101" });
      if (linked) expect(link.element().getAttribute("href")).toBe(revertPrUrl);
      else expect(link.query()).toBeNull();
    },
  );

  it("retires a conflicting queue action until the other client's revision arrives", async () => {
    const board = () => (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("alice")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    state.queued = { intake: "settled", settlementRevision: 1 };
    http.mockReset().mockResolvedValue(new Response(null, { status: 409 }));
    try {
      await using screen = await render(board());
      await userEvent.click(screen.getByTestId("board-item-queued"));
      const ticket = page.getByTestId("board-ticket");
      const reopen = ticket.getByRole("button", { name: "Reopen build" });
      await userEvent.click(reopen);
      await expect
        .element(ticket.getByText("Check the latest queue state before trying again."))
        .toBeVisible();
      expect(state.refresh).toHaveBeenCalledOnce();
      expect(reopen.element()).toBeDisabled();
      state.queued = { intake: "pending", settlementRevision: 2 };
      await screen.rerender(board());
      await expect.element(ticket.getByRole("button", { name: "Settle build" })).toBeEnabled();
      expect(ticket.getByRole("alert").query()).toBeNull();
      expect(http).toHaveBeenCalledOnce();
    } finally {
      state.queued = null;
      state.refresh.mockClear();
    }
  });

  it("shows incomplete feature spend and explains settlement after local delivery or failure", async () => {
    const view = () => (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("alice")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    state.only = "queued";
    state.queued = {
      intake: "dispatched",
      settlementRevision: 2,
      run: "completed",
      execution: "merged",
      deliveryKind: "local",
      spendUsd: null,
      spendAtLeastUsd: 0.0006,
      settlementMayStop: false,
      feature: {
        id: "avatar",
        generation: 1,
        notice: null,
        tickets: [
          { id: "one", title: "Select a photo", state: "verified", revision: 2 },
          { id: "two", title: "Upload the photo", state: "verified", revision: 2 },
        ],
      },
      estimatedCharges: 1,
    };
    try {
      await using screen = await render(view());
      const row = screen.getByTestId("board-item-queued");
      expect(row.element().textContent).toContain("At least $0.0006 (includes estimates)");
      expect(
        screen.getByText("At least $0.0006 reported spend (includes estimates)").query(),
      ).not.toBeNull();
      await userEvent.click(row);
      const ticket = page.getByTestId("board-ticket");
      expect(ticket.element().textContent).toContain("Undo this change");
      expect(ticket.element().textContent).not.toContain("Settling stops");
      // The run failed before its starter saved the receipt that a restart needs.
      state.queued = {
        intake: "claimed",
        settlementRevision: null,
        run: "failed",
        execution: "failed",
        runError: 'Step "build" stopped.',
        finishing: true,
      };
      await screen.rerender(view());
      await expect
        .element(ticket.getByText('Reason: Step "build" stopped. Finishing up…'))
        .toBeVisible();
      expect(ticket.getByRole("button", { name: "Try starting again" }).query()).toBeNull();
      state.queued = {
        intake: "dispatched",
        settlementRevision: 2,
        run: "failed",
        execution: "failed",
        settlementMayStop: false,
        restartable: "run",
      };
      await screen.rerender(view());
      await expect
        .element(ticket.getByRole("button", { name: "Try starting again" }))
        .toBeVisible();
      expect(ticket.element().textContent).not.toContain("Settling stops");
      expect(ticket.element().textContent).toContain("reminders");
      http.mockReset().mockResolvedValueOnce(new Response(null, { status: 204 }));
      await userEvent.click(ticket.getByRole("button", { name: "Mark as settled" }));
      expect(JSON.parse(String(http.mock.calls[0]?.[2]?.body))).toMatchObject({
        expectedStarted: false,
      });
    } finally {
      state.only = null;
      state.queued = null;
    }
  });

  it("refreshes a stale settle and requires another click with the stop warning", async () => {
    const view = () => (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("alice")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    state.queued = { intake: "pending", settlementRevision: 2 };
    http
      .mockReset()
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    try {
      await using screen = await render(view());
      await userEvent.click(screen.getByTestId("board-item-queued"));
      const ticket = page.getByTestId("board-ticket");
      const settle = ticket.getByRole("button", { name: "Settle build" });
      await userEvent.click(settle);
      expect(state.refresh).toHaveBeenCalledOnce();
      await expect.element(settle).toBeDisabled();
      state.queued = { intake: "dispatched", settlementRevision: 2 };
      await screen.rerender(view());
      expect(ticket.element().textContent).toContain("charged for what it used");
      expect(http).toHaveBeenCalledOnce();
      await expect.element(settle).toBeEnabled();
      await userEvent.click(settle);
      const sent = http.mock.calls.map((call) => JSON.parse(String(call[2]?.body)));
      expect(sent.map((change) => change.expectedStarted)).toEqual([false, true]);
      expect(sent[0].mutationId).not.toBe(sent[1].mutationId);
    } finally {
      state.queued = null;
    }
  });

  it("settles a started build, saying what stops, and replays a lost reply as the same change", async () => {
    const view = () => (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("alice")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    const stops =
      "Settling stops this build. A turn that is already running stops within seconds and is charged for what it used.";
    state.queued = { intake: "dispatched", settlementRevision: 2 };
    http
      .mockReset()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(new Response(null, { status: 204 }));
    try {
      await using screen = await render(view());
      await userEvent.click(screen.getByTestId("board-item-queued"));
      const ticket = page.getByTestId("board-ticket");
      await expect.element(ticket.getByText(stops, { exact: true })).toBeVisible();
      expect(ticket.element().textContent).not.toContain("pull request stays");
      const settle = ticket.getByRole("button", { name: "Settle build" });
      await userEvent.click(settle);
      await expect.element(settle).toBeEnabled();
      await userEvent.click(settle);
      const sent = http.mock.calls.map((call) => JSON.parse(String(call[2]?.body)));
      expect(sent).toHaveLength(2);
      expect(sent[0]).toMatchObject({ action: "settle", revision: 2 });
      expect(sent[1].mutationId).toBe(sent[0].mutationId);
      state.queued = { intake: "dispatched", settlementRevision: 2, prNumber: 8 };
      await screen.rerender(view());
      expect(ticket.element().textContent).toContain("Its pull request stays as it is.");
      // Settled while its run is still live: no reopen until the server offers one.
      state.queued = { intake: "settled", settlementRevision: null };
      await screen.rerender(view());
      expect(ticket.getByRole("button", { name: /Settle build|Reopen build/ }).query()).toBeNull();
      state.queued = { intake: "settled", settlementRevision: 3, reopenQueuesBuild: true };
      await screen.rerender(view());
      await expect.element(ticket.getByRole("button", { name: "Reopen build" })).toBeEnabled();
      expect(ticket.element().textContent).not.toContain("Settling stops this build");
      expect(ticket.element().textContent).toContain("may incur charges");
      state.queued = { intake: "settled", settlementRevision: 3, reopenQueuesBuild: false };
      await screen.rerender(view());
      expect(ticket.element().textContent).toContain("without starting another build");
      expect(ticket.element().textContent).not.toContain("may incur charges");
      // Settled past its pull request: reopen says it will not run the later steps, in words
      // true for an open pull request and for a merged one.
      state.queued = { intake: "settled", settlementRevision: 3, stepsLeftAfterPr: "review" };
      await screen.rerender(view());
      expect(ticket.element().textContent).toContain("sends the pull request back to review");
      state.queued = { intake: "settled", settlementRevision: 3, stepsLeftAfterPr: "merged" };
      await screen.rerender(view());
      expect(ticket.element().textContent).toContain("keeps the merge as it is");
      expect(ticket.element().textContent).toContain("settled after its changes were merged");
      expect(ticket.element().textContent).not.toContain("back to review");
    } finally {
      state.queued = null;
      state.refresh.mockClear();
    }
  });

  it("settles and reopens the displayed queue revision and retires the control on claim", async () => {
    const view = () => (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("alice")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    state.queued = { intake: "pending", settlementRevision: 0 };
    http.mockReset().mockImplementation(async () => new Response(null, { status: 204 }));
    try {
      await using screen = await render(view());
      await userEvent.click(screen.getByTestId("board-item-queued"));
      const ticket = page.getByTestId("board-ticket");
      await userEvent.click(ticket.getByRole("button", { name: "Settle build" }));
      const body = {
        workItemId: "queued",
        requestId: root,
        expectedActorId: "alice",
        projectId: alpha,
      };
      expect(http.mock.calls[0]?.[1]).toBe("/api/factory/collaboration");
      expect(JSON.parse(String(http.mock.calls[0]?.[2]?.body))).toEqual({
        ...body,
        action: "settle",
        expectedStarted: false,
        revision: 0,
        mutationId: expect.any(String),
      });
      expect(state.refresh).toHaveBeenCalledOnce();
      state.queued = { intake: "settled", settlementRevision: 1 };
      await screen.rerender(view());
      await expect.element(ticket.getByText("Build settled")).toBeVisible();
      await userEvent.click(ticket.getByRole("button", { name: "Reopen build" }));
      expect(JSON.parse(String(http.mock.calls[1]?.[2]?.body))).toEqual({
        ...body,
        action: "reopen",
        revision: 1,
        mutationId: expect.any(String),
      });
      expect(state.refresh).toHaveBeenCalledTimes(2);
      state.queued = { intake: "brief_changed", settlementRevision: null };
      await screen.rerender(view());
      expect(ticket.element().textContent).toContain(
        "The brief changed. Review it before starting a new submission.",
      );
      expect(ticket.getByRole("button", { name: "Reopen build" }).query()).toBeNull();
      state.queued = { intake: "claimed", settlementRevision: null };
      await screen.rerender(view());
      await expect.element(ticket.getByText("Starting", { exact: true })).toBeVisible();
      expect(ticket.getByRole("button", { name: /Settle build|Reopen build/ }).query()).toBeNull();
    } finally {
      state.queued = null;
      state.refresh.mockClear();
    }
  });
  it.each([
    [
      "pr_changes_requested",
      "GitHub · Changes requested",
      "A reviewer requested changes on GitHub, or a review conversation is still open. Once the reviewer approves or dismisses the request and the conversations are resolved, check the pull request again.",
    ],
    [
      "pr_changes_requested",
      "Changes requested",
      "One correction has already been published. Resolve the feedback on this build or start a new request for further changes.",
      1,
    ],
    ["pr_opened", "Pull request open", "A project approver must deliver this build."],
    ["pr_closed", "Closed", "Reopen this pull request on GitHub before retrying delivery."],
    [
      "pr_closed",
      "Build superseded",
      "Find the latest request revision and check its build before reviewing.",
      0,
      "superseded",
    ],
    [
      "pr_pending_review",
      "Build superseded",
      "Find the latest request revision and check its build before reviewing.",
      0,
      "superseded",
    ],
    ["pr_pending_review", "Awaiting review", "Check again when GitHub review and CI finish."],
    ["pr_pending_checks", "Checks pending", "Check again when GitHub review and CI finish."],
    [
      "remote_unknown_parked",
      "Remote state unconfirmed",
      "Confirm the remote branch and pull request state before retrying delivery.",
    ],
    [
      "pr_ci_failed",
      "GitHub · Checks failed",
      "A GitHub check failed on this pull request. Fix it or run it again on GitHub, then check the pull request again.",
    ],
  ] as const)("owner and action for %s %#", async (execution, reason, next, ...options) => {
    const [count, verification] = options;
    const index = operations.findIndex((op) => op.workItemId === "checkout");
    const original = operations[index]!;
    operations[index] = Object.assign({}, original, {
      execution,
      verification: verification ?? original.verification,
      rollback: execution === "remote_unknown_parked" ? "verified_restored" : null,
      prCorrections: count ?? 0,
      requester:
        execution === "pr_closed" || execution === "remote_unknown_parked" ? null : "Morgan",
      prNumber: 8,
    });
    state.reviewed = true;
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      const card = screen.getByTestId("board-item-checkout");
      expect(card.element().textContent).toContain(reason);
      const owner = operations[index]?.requester ? "Requester" : "Project manager";
      expect(card.element().textContent).not.toContain("Morgan");
      if (execution === "pr_pending_checks")
        // Nobody has to act, so an account without a name adds nothing.
        expect(card.element().textContent).not.toMatch(/Requester|Waiting on/);
      else
        expect(card.element().textContent).toContain(
          owner === "Requester" ? "Waiting on the requester" : "Waiting on a project manager",
        );
      await userEvent.click(card);
      const detail = page.getByTestId("board-ticket").element().textContent;
      expect(detail).toContain(next);
      expect(detail).toContain("Waiting on" + owner);
    } finally {
      operations[index] = original;
      state.reviewed = false;
    }
  });
  it("names the requester from the project roster instead of the account id", async () => {
    const index = operations.findIndex((op) => op.workItemId === "checkout");
    const original = operations[index]!;
    operations[index] = Object.assign({}, original, { requester: "member-a598" });
    state.reviewed = true;
    state.members = [
      { projectId: alpha, actorId: "member-a598", displayName: "Pat PM", roles: ["pm"] },
    ];
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      const card = screen.getByTestId("board-item-checkout");
      await vi.waitFor(() => expect(card.element().textContent).toContain("Pat PM"));
      await userEvent.click(card);
      const detail = page.getByTestId("board-ticket");
      await vi.waitFor(() => expect(detail.element().textContent).toContain("Requested byPat PM"));
      expect(detail.element().textContent).not.toContain("member-a598");
    } finally {
      operations[index] = original;
      state.reviewed = false;
      state.members = [];
    }
  });
  it.each(["remote_unknown_parked", "conflict_parked", "failed", "pr_opened", "merged"])(
    "routes a %s rollback to an operator",
    async (rollback) => {
      const index = operations.findIndex((op) => op.workItemId === "checkout");
      const original = operations[index]!;
      const revertPrNumber =
        rollback === "pr_opened" || rollback === "remote_unknown_parked" || rollback === "merged"
          ? 101
          : null;
      operations[index] = Object.assign({}, original, {
        execution: "merged",
        rollback,
        prNumber: 8,
        revertPrNumber,
      });
      try {
        await using screen = await render(
          <OperationsBoard
            environmentId={env}
            projectId={alpha}
            onInspect={vi.fn()}
            onOpenChat={vi.fn()}
          />,
        );
        const card = screen.getByTestId("board-item-checkout");
        expect(card.element().textContent).not.toContain("#8");
        if (revertPrNumber) expect(card.element().textContent).toContain("#101");
        expect(card.element().textContent).toContain(
          rollback === "remote_unknown_parked"
            ? "Remote outcome unconfirmed"
            : rollback === "pr_opened"
              ? "Pull request open"
              : rollback === "merged"
                ? "Merge recorded · verification pending"
                : rollback === "conflict_parked"
                  ? "Rollback · Stopped by a conflict"
                  : "Rollback · No pull request opened",
        );
        expect(card.element().textContent).toContain("Waiting on an operator");
        await userEvent.click(card);
        const detail = page.getByTestId("board-ticket").element().textContent;
        expect(detail).toContain("Waiting onOperator");
        expect(detail).toContain("Pull request#8");
        if (revertPrNumber) expect(detail).toContain("Rollback · Pull request#101");
        expect(detail).toContain(
          "Rollback" +
            {
              remote_unknown_parked: "Rollback · Remote outcome unconfirmed",
              conflict_parked: "Rollback · Stopped by a conflict",
              failed: "Rollback · No pull request opened",
              pr_opened: "Rollback · Pull request open",
              merged: "Rollback · Merge recorded · verification pending",
            }[rollback],
        );
        expect(detail).toContain(
          rollback === "pr_opened"
            ? "Check again when GitHub review and CI finish."
            : rollback === "conflict_parked"
              ? "Revert it by hand in a separate pull request and resolve the conflicting files with the branch owner."
              : rollback === "failed"
                ? "Nothing was published. Fix the cause, then choose Review retry in the build review."
                : "Have an operator verify the target branch and rollback result before retrying.",
        );
        if (rollback === "conflict_parked" || rollback === "failed")
          expect(detail).not.toMatch(/before retrying|Blocked/);
      } finally {
        operations[index] = original;
      }
    },
  );
  it.each([null, "skipped"] as const)(
    "shows permanently when a rollback was published without its build check (%s)",
    async (rollbackCheck) => {
      const index = operations.findIndex((op) => op.workItemId === "checkout");
      const original = operations[index]!;
      operations[index] = Object.assign({}, original, {
        execution: "merged",
        rollback: "verified_restored",
        prNumber: 8,
        revertPrNumber: 101,
        rollbackCheck,
        checkSkippedBy: rollbackCheck ? "member-a598" : null,
      });
      state.members = [
        { projectId: alpha, actorId: "member-a598", displayName: "Pat PM", roles: ["owner"] },
      ];
      try {
        await using screen = await render(
          <OperationsBoard
            environmentId={env}
            projectId={alpha}
            onInspect={vi.fn()}
            onOpenChat={vi.fn()}
          />,
        );
        const card = screen.getByTestId("board-item-checkout");
        // Nothing reads "verified" for a check that was skipped.
        await expect
          .element(
            card.getByText(
              rollbackCheck
                ? "Rollback merged with the build check skipped by Pat PM"
                : "Rollback verified",
              { exact: true },
            ),
          )
          .toBeVisible();
        if (rollbackCheck) expect(card.element().textContent).not.toContain("Rollback verified");
        await userEvent.click(card);
        const detail = page.getByTestId("board-ticket").element().textContent;
        expect(detail?.includes("Rollback build checkPublished without build check")).toBe(
          rollbackCheck === "skipped",
        );
        expect(detail).toContain(
          rollbackCheck
            ? "RollbackRollback merged with the build check skipped by Pat PM"
            : "RollbackRollback verified",
        );
        if (rollbackCheck) expect(detail).not.toContain("Rollback verified");
        // Without a roster name the account id is never printed.
        state.members = [];
        await screen.rerender(
          <OperationsBoard
            environmentId={env}
            projectId={alpha}
            onInspect={vi.fn()}
            onOpenChat={vi.fn()}
          />,
        );
        expect(document.body.textContent).not.toContain("member-a598");
      } finally {
        operations[index] = original;
        state.members = [];
      }
    },
  );
  it.each([
    ["verified", "Verified build"],
    ["pending", "Verification queued"],
    ["running", "Checking build"],
    ["failed", "Failed"],
    ["blocked", "Blocked"],
    ["superseded", "Build superseded"],
    ["waived", "Status unavailable"],
  ] as const)("words the ticket's %s verification", async (verification, label) => {
    const index = operations.findIndex((op) => op.workItemId === "checkout");
    const original = operations[index]!;
    operations[index] = Object.assign({}, original, { verification });
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      await userEvent.click(screen.getByTestId("board-item-checkout"));
      const detail = page.getByTestId("board-ticket").element().textContent;
      expect(detail).toContain("Verification" + label + "Open decisions");
      if (verification !== "verified") expect(detail).not.toContain("Verified build");
    } finally {
      operations[index] = original;
    }
  });
  it("shows a completed local undo instead of an added change", async () => {
    const index = operations.findIndex((op) => op.workItemId === "checkout");
    const original = operations[index]!;
    operations[index] = Object.assign({}, original, {
      execution: "merged",
      deliveryKind: "local",
      deliveryUndone: true,
    });
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      const item = screen.getByTestId("board-item-checkout");
      expect(item.element().textContent).toContain("Undone in your project");
      expect(item.element().textContent).not.toContain("Added to your project");
    } finally {
      operations[index] = original;
    }
  });
  it("reports a rollback's own state when another hold outranks it on the ticket", async () => {
    const index = operations.findIndex((op) => op.workItemId === "checkout");
    const original = operations[index]!;
    operations[index] = Object.assign({}, original, {
      execution: "remote_unknown_parked",
      rollback: "verified_restored",
      prNumber: 8,
      revertPrNumber: 101,
      rollbackCheck: null,
      checkSkippedBy: null,
    });
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      const card = screen.getByTestId("board-item-checkout");
      await expect
        .element(card.getByText("Remote state unconfirmed", { exact: true }))
        .toBeVisible();
      await userEvent.click(card);
      const detail = page.getByTestId("board-ticket").element().textContent;
      expect(detail).toContain("RollbackRollback verified");
      expect(detail).not.toContain("Rollback needs attention");
    } finally {
      operations[index] = original;
    }
  });
  it("explains a review wait when the viewer has no open decision", async () => {
    const checkout = operations[0]!;
    checkout.pendingApprovals = 0;
    try {
      const board = () => (
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />
      );
      await using screen = await render(board());
      const card = screen.getByTestId("board-item-checkout");
      expect(card.element().textContent).toContain("Waiting for approval");
      await userEvent.click(card);
      const ticket = page.getByTestId("board-ticket");
      expect(ticket.element().textContent).toContain(
        "No decision is listed for you. Ask a project owner to check who can review this run.",
      );
      expect(ticket.element().textContent).not.toContain("Casey");
      checkout.pendingApprovals = 1;
      await screen.rerender(board());
      expect(ticket.element().textContent).not.toContain("No decision is listed");
      expect(ticket.element().textContent).toContain("Approver");
      expect(ticket.element().textContent).not.toContain("Casey");
    } finally {
      checkout.pendingApprovals = 1;
    }
  });
  it("puts a builder's question on its ticket, with the way to answer for those who may", async () => {
    const op = operations.find((op) => op.workItemId === "queued")! as Record<string, unknown>;
    const before = { ...op };
    Object.assign(op, {
      intake: "claimed",
      run: "running",
      question: {
        threadId: "builder",
        askedAtMs: 1,
        answerByMs: new Date(2026, 11, 20, 20, 17).getTime(),
      },
    });
    const board = (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    try {
      await using screen = await render(board);
      const card = screen.getByTestId("board-item-queued");
      expect(card.element().textContent).toContain("The builder has a question");
      await userEvent.click(card);
      const ticket = page.getByTestId("board-ticket");
      await expect
        .element(ticket.getByText(/^Answer by .*8:17.*\. After that, this build stops if/))
        .toBeVisible();
      const answer = ticket.getByRole("link", { name: "Answer" });
      expect(answer.element().getAttribute("href")).toBe("/env%3Aboard/builder");
      state.canOperate = false;
      await screen.rerender(<div>{board}</div>);
      await userEvent.click(screen.getByTestId("board-item-queued"));
      await expect.element(ticket.getByText("The builder has a question")).toBeVisible();
      expect(ticket.element().textContent).not.toContain("Answer");
    } finally {
      state.canOperate = true;
      for (const key of Object.keys(op)) delete op[key];
      Object.assign(op, before);
    }
  });
  it("answers the build ahead from the ticket that waits for it", async () => {
    const op = operations.find((op) => op.workItemId === "queued")! as Record<string, unknown>;
    const before = { ...op };
    const question = { threadId: "builder", askedAtMs: 1 };
    const answerByMs = new Date(2026, 11, 20, 20, 17).getTime();
    op.queueWait = { building: "Blue sky", question: { ...question, answerByMs } };
    const board = (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    const waits = "“Blue sky” is waiting for an answer to its builder’s question.";
    try {
      await using screen = await render(board);
      const card = screen.getByTestId("board-item-queued");
      expect(card.element().textContent).toContain(waits);
      expect(card.element().textContent).not.toContain("Answer");
      await userEvent.click(card);
      const ticket = page.getByTestId("board-ticket");
      const answer = ticket.getByRole("link", { name: "Answer" });
      await expect.element(answer).toBeVisible();
      expect(ticket.element().textContent).toMatch(
        /Answer by .*8:17.*\. After that, “Blue sky” stops if/,
      );
      expect(answer.element().getAttribute("href")).toBe("/env%3Aboard/builder");
      op.queueWait = { building: "Blue sky", question };
      await screen.rerender(<div key="no-deadline">{board}</div>);
      await userEvent.click(screen.getByTestId("board-item-queued"));
      await expect.element(answer).toBeVisible();
      expect(ticket.element().textContent).not.toContain("Answer by");
      state.canOperate = false;
      await screen.rerender(<div key="reader">{board}</div>);
      await userEvent.click(screen.getByTestId("board-item-queued"));
      await expect.element(ticket).toBeVisible();
      expect(ticket.element().textContent).toContain(waits);
      expect(ticket.element().textContent).not.toContain("Answer");
    } finally {
      state.canOperate = true;
      for (const key of Object.keys(op)) delete op[key];
      Object.assign(op, before);
    }
  });
  it("offers a check that couldn’t run again to an owner, and to others only says who can", async () => {
    const checkout = operations.find((op) => op.workItemId === "checkout")! as Record<
      string,
      unknown
    >;
    const saved = { ...checkout };
    const checkPause = {
      runId: "run-1",
      nodeId: "check",
      check: "lint",
      waiting: true,
      presses: 0,
      pressesLeft: 10,
      endsAtMs: 0,
      hostName: "Studio",
      reason: "check_tool_missing",
      approvalWaiting: false,
      canRerun: true,
    };
    state.rerun.mockReset().mockResolvedValue(AsyncResult.success({}));
    try {
      for (const [pause, words, offered] of [
        [checkPause, "It uses the same build and costs nothing.", true],
        [
          { ...checkPause, canRerun: false },
          "A project owner can fix this and run the check again.",
          false,
        ],
        [{ ...checkPause, presses: 3, pressesLeft: 7 }, "Tried again: 3 of 10.", true],
        [
          { ...checkPause, presses: 10, pressesLeft: 0 },
          "That was the last try, so the build ends.",
          false,
        ],
        [{ ...checkPause, waiting: false }, "Waiting for a computer to run the check again", false],
      ] as const) {
        Object.assign(checkout, {
          run: "running",
          intake: "dispatched",
          verification: "verified",
          pendingApprovals: 0,
          checkPause: pause,
        });
        await using screen = await render(
          <OperationsBoard
            environmentId={env}
            projectId={alpha}
            onInspect={vi.fn()}
            onOpenChat={vi.fn()}
          />,
        );
        await userEvent.click(screen.getByTestId("board-item-checkout"));
        const ticket = page.getByTestId("board-ticket");
        await expect.element(ticket).toMatchTextContent(words);
        // The build's own proof came first. It is not the result of the check that waits.
        expect(ticket.element().textContent).toContain(
          "VerificationThe build’s own checks passed. A later check has not run yet.",
        );
        expect(ticket.element().textContent).not.toContain("Verified build");
        const button = ticket.getByRole("button", { name: "Run the check again" });
        expect(button.all()).toHaveLength(offered ? 1 : 0);
        if (offered) await userEvent.click(button);
      }
      expect(state.rerun.mock.calls.map((call) => call[2])).toEqual([
        { runId: "run-1", nodeId: "check", presses: 0 },
        { runId: "run-1", nodeId: "check", presses: 3 },
      ]);
    } finally {
      for (const key of Object.keys(checkout)) delete checkout[key];
      Object.assign(checkout, saved);
    }
  });

  it("directs a failed build to changes rather than approval", async () => {
    const checkout = operations.find((op) => op.workItemId === "checkout")!;
    checkout.verification = "failed";
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      const card = screen.getByTestId("board-item-checkout");
      expect(card.element().textContent).toContain("Verification failed");
      await userEvent.click(card);
      expect(page.getByTestId("board-ticket").element().textContent).toContain(
        "A check failed. Your project wasn’t changed. Open Review build to see what’s wrong.",
      );
    } finally {
      checkout.verification = "verified";
    }
  });
  it("says what happened to a stopped or waiting build and offers the one next step", async () => {
    const checkout = operations.find((op) => op.workItemId === "checkout")! as Record<
      string,
      unknown
    >;
    const saved = { ...checkout };
    const chat = vi.fn();
    state.restart.mockReset().mockResolvedValue(AsyncResult.success({}));
    const failed = { run: "failed", intake: "dispatched", verification: null, pendingApprovals: 0 };
    const stopped = { ...failed, restartable: "run", runError: "Rejected by olga: Not this one." };
    const limits = { run: null, verification: null, pendingApprovals: 0, intake: "claimed" };
    try {
      for (const [fields, words, main] of [
        [
          { reviewOpen: true },
          "The build is ready. Open Review build, try it, then approve it or send it back with a note.",
          "Review build",
        ],
        [
          { reviewOpen: true, fixesRequested: 1 },
          "The updated build is ready. Open Review build, try it, then approve it or send it back with a note.",
          "Review build",
        ],
        [
          { reviewOpen: true, verification: "failed" },
          "A check failed. Your project wasn’t changed. Open Review build to see what’s wrong and ask for a fix.",
          "Review build",
        ],
        [
          { reviewOpen: true, verification: "failed", fixesRequested: 1 },
          "A check failed after 1 requested fix. Your project wasn’t changed. Open Review build to see what’s wrong and ask for another fix.",
          "Review build",
        ],
        [
          { verification: "failed", fixesRequested: 2 },
          "A check failed after 2 requested fixes. Your project wasn’t changed. Open Review build to see what’s wrong.",
          null,
        ],
        [
          { ...stopped, reviewStopped: { note: "Not this one." } },
          "A reviewer stopped this request. Your project wasn’t changed. Note: Not this one.",
          "Try starting again",
        ],
        [
          { ...failed, prNumber: 7, reviewStopped: { note: null } },
          "A reviewer stopped this request.",
          null,
        ],
        [
          { ...limits, budgetHold: "max_cost_usd", budgetHoldScope: "project" },
          "A project owner or operator can raise the limit above what has been used. The build then goes ahead by itself, usually within a minute.",
          null,
        ],
        [
          { ...limits, intake: "retry_pending", costAccepted: true },
          "Cost accepted. A project owner can start this again in a moment.",
          null,
        ],
        [
          { ...failed, dispatchHold: "outcome_unknown" },
          "Factory lost contact with the provider, so the result is unknown. It may already have been charged. A project owner can open Run detail, accept the estimated cost, then start again. Starting again can cost a second time.",
          null,
        ],
      ] as const) {
        for (const key of Object.keys(checkout)) delete checkout[key];
        Object.assign(checkout, saved, fields);
        await using screen = await render(
          <OperationsBoard
            environmentId={env}
            projectId={alpha}
            onInspect={vi.fn()}
            onOpenChat={chat}
          />,
        );
        await userEvent.click(screen.getByTestId("board-item-checkout"));
        const ticket = page.getByTestId("board-ticket");
        await expect.element(ticket).toBeVisible();
        const text = ticket.element().textContent ?? "";
        expect.soft(text).toContain(words);
        if (words === "A reviewer stopped this request.")
          expect.soft(text).not.toContain("wasn’t changed");
        expect
          .soft(ticket.getByRole("button", { name: "Review build" }).all())
          .toHaveLength(main === "Review build" ? 1 : 0);
        if (main) await userEvent.click(ticket.getByRole("button", { name: main }));
        if (main === "Review build")
          expect.soft(chat).toHaveBeenLastCalledWith(root, alpha, "factory-review-build");
      }
      expect(chat).toHaveBeenCalledTimes(4);
    } finally {
      for (const key of Object.keys(checkout)) delete checkout[key];
      Object.assign(checkout, saved);
    }
  });
  it("never shows a verified build the review would send back as verified", async () => {
    const checkout = operations.find((op) => op.workItemId === "checkout")! as Record<
      string,
      unknown
    >;
    Object.assign(checkout, { verification: "blocked", reverify: "settings_changed" });
    try {
      const board = () => (
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />
      );
      await using screen = await render(board());
      const card = screen.getByTestId("board-item-checkout");
      expect(card.element().textContent).toContain("Verify again");
      expect(card.element().textContent).not.toContain("Verified build");
      await userEvent.click(card);
      const ticket = page.getByTestId("board-ticket");
      expect(ticket.element().textContent).toContain(
        "Verifier settings changed since this build was verified. Verify the build again before approving.",
      );
      checkout.reverify = "verifier_off";
      await screen.rerender(board());
      expect(card.element().textContent).toContain("Verification blocked");
      expect(ticket.element().textContent).toContain(
        "Verification this build needs is turned off for this project.",
      );
    } finally {
      delete checkout.reverify;
      checkout.verification = "verified";
    }
  });

  it("says a person still has to look at a website, then who judged it, and never verified", async () => {
    const checkout = operations.find((op) => op.workItemId === "checkout")! as Record<
      string,
      unknown
    >;
    Object.assign(checkout, { verification: "project_checks_passed", personLook: {} });
    try {
      const board = () => (
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />
      );
      await using screen = await render(board());
      await userEvent.click(screen.getByTestId("board-item-checkout"));
      const ticket = page.getByTestId("board-ticket");
      expect(ticket.element().textContent).toContain(
        "The page opens without errors. Nobody has checked the change yet.",
      );
      checkout.personLook = { judgedBy: "someone-who-left" };
      await screen.rerender(board());
      expect(ticket.element().textContent).toContain("Judged by a person");
      expect(ticket.element().textContent).not.toMatch(/Verified|checks passed/i);
    } finally {
      delete checkout.personLook;
      checkout.verification = "verified";
    }
  });
  it("warns on the Board that a passed check was already true, and never says verified alone", async () => {
    const checkout = operations.find((op) => op.workItemId === "checkout")! as Record<
      string,
      unknown
    >;
    const change = (alreadyTrue: boolean, judgedBy?: string) => {
      checkout.unprovenChange = {
        candidateId: "candidate",
        checks: [{ criterionId: "visible", alreadyTrue }],
        ...(judgedBy && { judgedBy }),
      };
    };
    try {
      const board = () => (
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />
      );
      change(false);
      await using screen = await render(board());
      await userEvent.click(screen.getByTestId("board-item-checkout"));
      const ticket = page.getByTestId("board-ticket");
      for (const [alreadyTrue, judgedBy, text] of [
        [false, undefined, "Factory is still checking whether this was already true"],
        [true, undefined, "The check passed, but this was already true before the build."],
        [true, "someone-who-left", "Judged by a person"],
      ] as const) {
        change(alreadyTrue, judgedBy);
        await screen.rerender(board());
        expect(ticket.element().textContent).toContain(text);
        expect(ticket.element().textContent).not.toMatch(/Verified|checks passed/i);
      }
    } finally {
      delete checkout.unprovenChange;
    }
  });
  it("lets an owner choose automatic, bug or not a bug, and shows why it is a bug", async () => {
    const checkout = operations.find((op) => op.workItemId === "checkout")! as Record<
      string,
      unknown
    >;
    const item = items.find((entry) => entry.workItemId === "checkout")! as Record<string, unknown>;
    state.setKind.mockReset().mockResolvedValue(AsyncResult.success({}));
    const board = () => (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    const call = (index: number) => state.setKind.mock.calls[index]?.slice(1);
    const chosen = (kind: string | null) => [
      env,
      { projectId: alpha, workItemId: "checkout", kind },
    ];
    try {
      checkout.bugTicket = "github_label";
      await using screen = await render(board());
      await userEvent.click(screen.getByTestId("board-item-checkout"));
      const ticket = page.getByTestId("board-ticket");
      // Everyone sees why it is a bug; only owners get the choice.
      expect(ticket.element().textContent).toContain("Ticket typeBug (GitHub label)");
      expect(ticket.getByRole("button", { name: "Not a bug" }).query()).toBeNull();

      checkout.kindEditable = true;
      await screen.rerender(board());
      await userEvent.click(ticket.getByText("Details", { exact: true }));
      onTestFinished(() => window.localStorage.removeItem("factory.ticket.details"));
      await expect
        .element(ticket.getByText(/tests fail without the fix and pass with it/))
        .toBeVisible();
      expect(ticket.getByRole("status").last().element().textContent).toBe("Bug (GitHub label)");
      expect(ticket.getByRole("button", { name: "Automatic" }).element()).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await userEvent.click(ticket.getByRole("button", { name: "Not a bug" }));
      expect(call(0)).toEqual(chosen("not_bug"));

      item.kind = "not_bug";
      checkout.bugTicket = "not_bug";
      await screen.rerender(board());
      expect(ticket.element().textContent).toContain("Not a bug (owner's choice)");
      await userEvent.click(ticket.getByRole("button", { name: "Bug", exact: true }));
      expect(call(1)).toEqual(chosen("bug"));

      item.kind = "bug";
      checkout.bugTicket = "marked";
      await screen.rerender(board());
      expect(ticket.element().textContent).toContain("Bug (marked by an owner)");
      await userEvent.click(ticket.getByRole("button", { name: "Automatic" }));
      expect(call(2)).toEqual(chosen(null));
    } finally {
      delete checkout.kindEditable;
      delete checkout.bugTicket;
      delete item.kind;
    }
  });

  it("keeps a lost builder on hold and opens Run detail for settlement", async () => {
    const checkout = operations[0]!;
    const inspect = vi.fn();
    operations[0] = Object.assign({}, checkout, {
      run: "running",
      intake: "dispatched",
      verification: null,
      pendingApprovals: 0,
      dispatchHold: "outcome_unknown",
      buildNotice: "remote_unknown",
      restartable: "run",
    });
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={inspect}
          onOpenChat={vi.fn()}
        />,
      );
      await userEvent.click(screen.getByTestId("board-item-checkout"));
      const ticket = page.getByTestId("board-ticket");
      expect(ticket.element().textContent).toContain("Build result unknown");
      expect(ticket.element().textContent).toContain("It may already have been charged.");
      expect(ticket.element().textContent).toContain("Starting again can cost a second time.");
      expect(ticket.element().textContent).not.toContain("Review restart");
      await userEvent.click(ticket.getByRole("button", { name: "Inspect run" }));
      expect(inspect).toHaveBeenCalledWith(root);
    } finally {
      operations[0] = checkout;
    }
  });

  it("requires an owner to check an unknown result before starting another run", async () => {
    const checkout = operations.find((op) => op.workItemId === "checkout")! as Record<
      string,
      unknown
    >;
    const saved = { ...checkout };
    Object.assign(checkout, {
      runId: "current",
      run: "failed",
      verification: null,
      pendingApprovals: 0,
      intake: "dispatched",
      restartable: "run",
      buildNotice: "remote_unknown",
    });
    state.restart.mockReset().mockResolvedValue(AsyncResult.success({}));
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      const card = screen.getByTestId("board-item-checkout");
      expect(card.element().textContent).toContain("Result unknown.");
      await userEvent.click(card);
      const ticket = page.getByTestId("board-ticket");
      expect(ticket.element().textContent).not.toContain("Workflow failed");
      await userEvent.click(ticket.getByRole("button", { name: "Review restart" }));
      expect(state.restart).not.toHaveBeenCalled();
      await expect
        .element(
          ticket.getByText(
            "The earlier run may already have been charged. A new run can cost a second time.",
          ),
        )
        .toBeVisible();
      await userEvent.click(ticket.getByRole("button", { name: "I checked. Start a new run" }));
      expect(state.restart).toHaveBeenCalledOnce();
    } finally {
      for (const key of Object.keys(checkout)) delete checkout[key];
      Object.assign(checkout, saved);
    }
  });
  it("lets an owner start a failed run again from its ticket, unless a pull request exists", async () => {
    const checkout = operations.find((op) => op.workItemId === "checkout")! as Record<
      string,
      unknown
    >;
    const saved = { ...checkout };
    Object.assign(checkout, {
      run: "failed",
      verification: null,
      pendingApprovals: 0,
      intake: "dispatched",
      restartable: "run",
      runError:
        'Step "build" stopped: Factory has no price for the codex model "gpt-50", so it sent no turn and charged nothing. Ask the server administrator to choose a model with a known price, then start again. (code pricing_unknown)',
    });
    state.restart.mockReset().mockResolvedValue(AsyncResult.success({}));
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      await userEvent.click(screen.getByTestId("board-item-checkout"));
      const ticket = page.getByTestId("board-ticket");
      await expect
        .element(
          ticket.getByText(
            "Starts a new run of the same approved request. This may incur charges.",
          ),
        )
        .toBeVisible();
      expect(ticket.element().textContent).toContain(
        'Reason: Factory has no price for the codex model "gpt-50", so it sent no turn and charged nothing. Ask the server administrator to choose a model with a known price, then start again.',
      );
      expect(ticket.element().textContent).not.toContain("Fix the cause");
      await userEvent.click(ticket.getByRole("button", { name: "Try starting again" }));
      expect(state.restart).toHaveBeenCalledOnce();
      expect(state.restart.mock.calls[0]?.slice(1)).toEqual([
        env,
        { projectId: alpha, workItemId: "checkout" },
      ]);
    } finally {
      for (const key of Object.keys(checkout)) delete checkout[key];
      Object.assign(checkout, saved);
    }
    Object.assign(checkout, {
      run: "failed",
      verification: null,
      pendingApprovals: 0,
      intake: "dispatched",
      prNumber: 7,
      restartable: "pull_request",
    });
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      await userEvent.click(screen.getByTestId("board-item-checkout"));
      const ticket = page.getByTestId("board-ticket");
      await expect
        .element(
          ticket.getByText(
            "This request already has a pull request; continue from the build review.",
          ),
        )
        .toBeVisible();
      expect(ticket.getByRole("button", { name: "Try starting again" }).query()).toBeNull();
    } finally {
      for (const key of Object.keys(checkout)) delete checkout[key];
      Object.assign(checkout, saved);
    }
  });

  it("keeps an actionable pre-build decision in the project and inbox while verification is unavailable", async () => {
    await using _viewport = await desktopViewport();
    const checkout = operations[0]!;
    if (!checkout.approver) throw new Error("Expected a pending approval");
    const view = () => (
      <OperationsBoard
        actorId={SteeringAuthorId.make("operator")}
        environmentId={env}
        projectId={alpha}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    try {
      const hold = { mobileVerifierPlatform: "ios", mobileVerifierHold: "server" };
      operations[0] = { ...checkout, ...hold, verification: "blocked" };
      await using screen = await render(view());
      const decisions = screen.getByRole("button", { name: "Open decisions 1" });
      expect.soft(decisions.query()).not.toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "All projects" }));
      expect.soft(decisions.query()).not.toBeNull();
      state.reviewed = true;
      await screen.rerender(view());
      expect(screen.getByRole("button", { name: "Open decisions 0" }).query()).not.toBeNull();
    } finally {
      operations[0] = checkout;
      state.reviewed = false;
    }
  });

  it("clears both readers' attention lists when a review lands before the run resumes", async () => {
    await using _viewport = await desktopViewport();
    const view = () => (
      <>
        {["operator", "teammate"].map((actor) => (
          <OperationsBoard
            key={actor}
            actorId={SteeringAuthorId.make(actor)}
            environmentId={env}
            projectId={alpha}
            onInspect={vi.fn()}
            onOpenChat={vi.fn()}
          />
        ))}
      </>
    );
    await using screen = await render(view());
    const boards = screen.getByTestId("factory-operations");
    await userEvent.click(boards.first().getByRole("button", { name: "Needs attention 2" }));
    await userEvent.click(boards.last().getByRole("button", { name: "All projects" }));
    expect(screen.container.querySelectorAll('[data-testid="board-item-checkout"]')).toHaveLength(
      2,
    );
    const checkout = operations[0]!;
    try {
      delete checkout.verification;
      await screen.rerender(view());
      for (const board of [boards.first(), boards.last()]) {
        await expect.element(board.getByRole("button", { name: "Open decisions 1" })).toBeVisible();
      }
      state.reviewed = true;
      await screen.rerender(view());
      for (const board of [boards.first(), boards.last()]) {
        await expect.element(board.getByRole("button", { name: "Open decisions 0" })).toBeVisible();
      }
      expect(screen.container.querySelectorAll('[data-testid="board-item-checkout"]')).toHaveLength(
        0,
      );
      expect(screen.container.querySelectorAll('[data-testid="board-item-blocked"]')).toHaveLength(
        2,
      );
      await userEvent.click(boards.first().getByRole("button", { name: "Needs attention 1" }));
      await expect
        .element(boards.first().getByTestId("board-item-checkout").getByText("Review submitted"))
        .toBeVisible();
      operations[0] = Object.assign({}, checkout, { dispatchHold: "outcome_unknown" });
      await screen.rerender(view());
      for (const board of [boards.first(), boards.last()]) {
        const card = board.getByTestId("board-item-checkout");
        expect(card.query()?.textContent).toContain("Build result unknown");
        expect(card.element().textContent).toContain("Waiting on a project owner");
      }
      operations[0] = Object.assign({}, checkout, { approvalResumeFailedAtMs: 456 });
      await screen.rerender(view());
      for (const board of [boards.first(), boards.last()]) {
        const card = board.getByTestId("board-item-checkout");
        expect(card.query()?.textContent).toContain("Could not resume after review");
        expect(card.element().textContent).toContain("Waiting on an operator");
        expect(board.getByRole("button", { name: "Open decisions 0" }).query()).not.toBeNull();
      }
      await boards.first().getByTestId("board-item-checkout").click();
      const details = page.getByTestId("board-ticket").element().textContent;
      expect(details).toContain("Waiting onOperator");
      expect(details).toContain("check the run and provider receipts");
    } finally {
      operations[0] = checkout;
      checkout.verification = "verified";
      state.reviewed = false;
    }
  });

  it("names inbox cards from each listed project's roster and labels people it cannot see by role", async () => {
    const saved = [...operations];
    operations[2] = { ...saved[2]!, assignee: "member-b1" } as (typeof operations)[number];
    operations[3] = { ...saved[3]!, assignee: null } as unknown as (typeof operations)[number];
    state.members = [
      { projectId: alpha, actorId: "member-b1", displayName: "Bo Dev", roles: ["developer"] },
      { projectId: "other-project", actorId: "Original PM", displayName: "Pat PM", roles: ["pm"] },
    ];
    state.rosters.clear();
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          actorId={SteeringAuthorId.make("operator")}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: "All projects" }));
      const card = (id: string) => screen.getByTestId(`board-item-${id}`).element().textContent;
      await vi.waitFor(() => expect(card("private")).toContain("Pat PM"));
      expect(card("private")).not.toContain("Original PM");
      expect(card("blocked")).toContain("Bo Dev");
      expect(card("checkout")).toContain("Waiting on an approver");
      expect(card("checkout")).not.toContain("Casey");
      expect([...state.rosters].toSorted()).toEqual([alpha, "other-project"]);
    } finally {
      operations.splice(0, operations.length, ...saved);
      state.members = [];
    }
  });

  it("shows a ticket in a late lane on a phone without scrolling past empty lanes", async () => {
    const { innerWidth, innerHeight } = window;
    await page.viewport(390, 844);
    state.only = "blocked";
    onTestFinished(async () => {
      state.only = null;
      await page.viewport(innerWidth, innerHeight);
    });
    await using screen = await render(
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    );
    const card = screen.getByTestId("board-item-blocked");
    await expect.element(card).toBeVisible();
    const { left, right } = card.element().getBoundingClientRect();
    expect([left >= 0, right <= 390]).toEqual([true, true]);
    expect(screen.getByTestId("board-lane-queued").query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Board tools" }));
    onTestFinished(() => window.localStorage.removeItem("factory.board.tools"));
    await expect.element(screen.getByTestId("board-lane-queued")).not.toBeVisible();
  });

  it("folds search and filters behind one Filters control on a phone", async () => {
    const { innerWidth, innerHeight } = window;
    await page.viewport(390, 844);
    state.only = "blocked";
    onTestFinished(async () => {
      state.only = null;
      await page.viewport(innerWidth, innerHeight);
    });
    await using screen = await render(
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    );
    const card = screen.getByTestId("board-item-blocked");
    await expect.element(card).toBeVisible();
    expect(card.element().getBoundingClientRect().top).toBeLessThan(844 / 2);
    const filters = screen.getByRole("button", { name: "Filters" });
    expect(filters.element().getAttribute("aria-expanded")).toBe("false");
    const search = () =>
      screen.container.querySelector<HTMLElement>('[aria-label="Search tickets"]')!;
    const status = () =>
      screen.container.querySelector<HTMLElement>('[aria-label="Filter by status"]')!;
    expect([search().checkVisibility(), status().checkVisibility()]).toEqual([false, false]);
    await userEvent.click(filters);
    expect(filters.element().getAttribute("aria-expanded")).toBe("true");
    await expect.element(search()).toBeVisible();
    await expect.element(status()).toBeVisible();
    const button = filters.element();
    await page.viewport(1280, 800);
    await vi.waitFor(() => expect(button.checkVisibility()).toBe(false));
    await expect.element(search()).toBeVisible();
  });

  it("keeps the view switch to one row of labelled icons on a phone", async () => {
    const { innerWidth, innerHeight } = window;
    await page.viewport(390, 844);
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await using screen = await render(
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    );
    const tools = screen.getByRole("button", { name: "Board tools" });
    await expect.element(tools).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "Console" }).query()).toBeNull();
    await userEvent.click(tools);
    onTestFinished(() => window.localStorage.removeItem("factory.board.tools"));
    await expect.element(screen.getByLabelText("Filter by severity")).toBeVisible();
    await expect.element(screen.getByLabelText("Filter by source")).toBeVisible();
    const views = ["Board", "Workflow steps", "List", "Console"].map((name) =>
      screen.getByRole("button", { name, exact: true }).element(),
    );
    await expect.element(views[0]!).toBeVisible();
    const tops = views.map((view) => Math.round(view.getBoundingClientRect().top));
    expect(new Set(tops).size).toBe(1);
    for (const view of views) expect(view.getBoundingClientRect().width).toBeLessThan(48);
    const toolbar = views[0]!.closest("section")!.firstElementChild!;
    expect(toolbar.getBoundingClientRect().height).toBeLessThan(100);
  });

  it("keeps focus on Board tools until Tab when a completed request arrives", async () => {
    state.empty = true;
    onTestFinished(() => {
      state.empty = false;
      state.only = null;
      state.queued = null;
    });
    const view = () => (
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    await using screen = await render(view());
    const toggle = screen.getByRole("button", { name: "Board tools" });
    toggle.element().focus();
    state.empty = false;
    state.only = "queued";
    state.queued = { intake: "settled", settlementRevision: 1 };
    await screen.rerender(view());
    expect(document.activeElement).toBe(toggle.element());
    await expect.element(screen.getByRole("button", { name: "Refresh board" })).toBeVisible();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).not.toBe(toggle.element());
    await expect.element(toggle).toBeVisible();
  });
  it.each(["focus", "draft"])(
    "reveals the first teammate request without losing %s",
    async (scenario) => {
      await using _viewport = await desktopViewport();
      state.empty = true;
      state.verify = scenario === "draft";
      onTestFinished(() => {
        state.verify = false;
        state.empty = false;
        window.localStorage.removeItem("factory.board.tools");
      });
      const board = () => (
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />
      );
      await using screen = await render(board());
      const toggle = screen.getByRole("button", { name: "Board tools" });
      const search = screen.container.querySelector<HTMLInputElement>("input")!;
      expect(search).not.toBeVisible();
      toggle.element().focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      await screen.rerender(<div />);
      await screen.rerender(board());
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      const field = screen.container.querySelector<HTMLInputElement>("input")!;
      field.focus();
      if (scenario === "draft") {
        await userEvent.click(screen.getByRole("button", { name: "Verify a branch or PR…" }));
        await userEvent.fill(
          page.getByLabelText("Branch, commit or pull request"),
          "feature/in-progress",
        );
      }
      const focused = document.activeElement;
      state.empty = false;
      await screen.rerender(board());
      expect(screen.getByTestId("board-item-checkout").query()).not.toBeNull();
      expect(document.activeElement).toBe(focused);
      if (scenario === "draft") {
        await expect
          .element(page.getByLabelText("Branch, commit or pull request"))
          .toHaveValue("feature/in-progress");
        await userEvent.keyboard("{Escape}");
      } else expect(document.activeElement).toBe(field);
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    },
  );

  it("keeps the full Board for links, errors and active filters", async () => {
    await using _viewport = await desktopViewport();
    state.empty = true;
    onTestFinished(() => {
      state.empty = false;
      state.error = null;
      window.localStorage.removeItem("factory.board.tools");
    });
    const board = (linked = false) => (
      <OperationsBoard
        linked={linked}
        environmentId={env}
        projectId={alpha}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    );
    await using screen = await render(board(true));
    const toggle = screen.getByRole("button", { name: "Board tools" });
    await expect.element(toggle).toBeVisible();
    state.error = "Board unavailable";
    await screen.rerender(board());
    await expect.element(toggle).toBeVisible();
    await expect.element(screen.getByText("Board unavailable")).toBeVisible();
    state.error = null;
    await screen.rerender(board());
    await userEvent.click(toggle);
    await userEvent.fill(screen.container.querySelector<HTMLInputElement>("input")!, "teammate");
    await expect.element(toggle).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Clear filters" })).toBeVisible();
  });

  it("says the inbox has no open work instead of no tickets at all", async () => {
    state.empty = true;
    onTestFinished(() => {
      state.empty = false;
    });
    await using screen = await render(
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("operator")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Board tools" }));
    onTestFinished(() => window.localStorage.removeItem("factory.board.tools"));
    await userEvent.click(screen.getByRole("button", { name: "All projects" }));
    await expect
      .element(screen.getByText("No open tickets in projects you can read."))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("No tickets yet");
    await userEvent.click(screen.getByRole("button", { name: /Needs attention/ }));
    await expect.element(screen.getByText("No tickets yet")).toBeVisible();
  });

  it("limits pasted history searches to the 200 characters the server accepts", async () => {
    await using _viewport = await desktopViewport();
    const prefix = "checkout ".repeat(22) + "ba";
    const valid = Schema.is(FactoryIntakeListWorkItemsInput);
    expect(valid({ historySearch: prefix })).toBe(true);
    expect(valid({ historySearch: prefix + "x" })).toBe(false);
    await using screen = await render(
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("operator")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "All projects" }));
    await userEvent.click(screen.getByRole("button", { name: /Needs attention/ }));
    await userEvent.fill(screen.getByRole("searchbox"), prefix + "xyz");
    await vi.waitFor(() =>
      expect(state.query).toHaveBeenLastCalledWith({
        environmentId: env,
        input: {
          historyActorId: "operator",
          historySearch: prefix,
          includeOperations: true,
          limit: 201,
        },
      }),
    );
    await expect.element(screen.getByTestId("board-item-checkout")).toBeVisible();
  });

  it("finds the oldest blocked ticket across projects, opens its own run and resets on account change", async () => {
    await using _viewport = await desktopViewport();
    state.recentDelivery = true;
    state.queued = {
      intake: "dispatched",
      run: "completed",
      execution: "merged",
      deliveryKind: "local",
      settlementRevision: null,
    };
    state.members = [
      {
        projectId: "other-project",
        actorId: "Morgan",
        displayName: "Morgan Lee",
        roles: ["developer"],
      },
    ];
    onTestFinished(() => {
      state.members = [];
      state.recentDelivery = false;
      state.queued = null;
    });
    const inspect = vi.fn();
    const view = (actor: string, projectId = alpha) => (
      <OperationsBoard
        environmentId={env}
        projectId={projectId}
        actorId={SteeringAuthorId.make(actor)}
        onInspect={inspect}
        onOpenChat={vi.fn()}
      />
    );
    await using screen = await render(view("operator"));
    const operatorBoard = state.atom;
    await screen.rerender(view("operator", ProjectId.make("beta")));
    expect(state.atom).not.toBe(operatorBoard);
    expect(state.query).toHaveBeenLastCalledWith({
      environmentId: env,
      input: expect.objectContaining({ projectId: "beta" }),
    });
    await screen.rerender(view("operator"));
    expect(state.atom).toBe(operatorBoard);
    await screen.rerender(<></>);
    await screen.rerender(view("operator"));
    expect(state.atom).toBe(operatorBoard);
    await userEvent.click(screen.getByRole("button", { name: "All projects" }));
    expect(state.query).toHaveBeenLastCalledWith({
      environmentId: env,
      input: { inboxActorId: "operator", includeOperations: true, limit: 201 },
    });
    await expect.element(screen.getByText("Oldest first")).toBeVisible();
    const rows = () => screen.container.querySelectorAll('[data-testid^="board-item-"]');
    expect(rows()[0]?.textContent).toContain("Outside this project");
    expect(rows()[0]?.textContent).toContain("2d ago");
    expect(screen.getByTestId("board-item-blocked").element().textContent).toContain("35m ago");
    await userEvent.click(screen.getByRole("button", { name: /Needs attention/ }));
    await expect.element(screen.getByText("Newest first")).toBeVisible();
    expect(rows()[0]?.textContent).toContain("Repair avatar upload");
    expect(rows()[0]?.textContent).toContain("1m ago");
    expect(state.query).toHaveBeenLastCalledWith({
      environmentId: env,
      input: { historyActorId: "operator", includeOperations: true, limit: 201 },
    });
    await userEvent.click(screen.getByRole("button", { name: "Blocked 2" }));
    expect(rows()[0]?.textContent).toContain("Change invoice");
    expect(rows()[1]?.textContent).toContain("other-project");
    expect(rows()[1]?.textContent).toContain("Outside this project");
    expect(rows()[1]?.textContent).toContain("Morgan");
    expect(rows()[1]?.textContent).not.toContain("Original PM");
    expect(rows()[1]?.textContent).toContain("5m ago");
    await userEvent.fill(screen.getByRole("searchbox"), "Morgan");
    await vi.waitFor(() =>
      expect(state.query).toHaveBeenCalledWith({
        environmentId: env,
        input: {
          historyActorId: "operator",
          historySearch: "Morgan",
          includeOperations: true,
          limit: 201,
        },
      }),
    );
    await expect.element(screen.getByTestId("board-item-blocked")).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId("board-item-private"));
    await expect
      .element(page.getByTestId("board-ticket").getByText("Morgan Lee").first())
      .toBeVisible();
    // An account the roster does not list has no name to show on top, only a row in Details.
    expect(
      page.getByTestId("board-ticket").getByText("Account", { exact: true }).all(),
    ).toHaveLength(1);
    expect(page.getByTestId("board-ticket").element().textContent).not.toContain("Original PM");
    await userEvent.click(page.getByRole("button", { name: "Inspect run" }));
    expect(inspect).toHaveBeenCalledWith("other-root", "other-project");
    await userEvent.click(screen.getByTestId("board-item-private"));
    await screen.rerender(view("different-account"));
    expect(state.atom).not.toBe(operatorBoard);
    await expect.element(page.getByTestId("board-ticket")).not.toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("Outside this project");
  });
  it("keeps a handoff and its project visible in the digest and triage console", async () => {
    state.members = [
      {
        projectId: "other-project",
        actorId: "Morgan",
        displayName: "Morgan Lee",
        roles: ["developer"],
      },
    ];
    onTestFinished(() => {
      state.members = [];
    });
    await using screen = await render(
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        actorId={SteeringAuthorId.make("operator")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "All projects" }));
    await userEvent.click(screen.getByText("Board digest"));
    const digest = screen.getByRole("button", { name: /other-project · Outside this project/ });
    expect.soft(digest.element().textContent).toContain("Morgan");
    expect.soft(digest.element().textContent).not.toContain("Original PM");
    await userEvent.click(screen.getByRole("button", { name: "Board tools" }));
    onTestFinished(() => window.localStorage.removeItem("factory.board.tools"));
    await userEvent.click(screen.getByRole("button", { name: "Console" }));
    const detail = screen.getByRole("article").element();
    expect.soft(detail.textContent).toContain("Assigned to · Morgan");
    expect(detail.textContent).toContain("other-project");
  });
  it("shows a deferred build as deferred, with when it starts by itself", async () => {
    await using _viewport = await desktopViewport();
    state.error = null;
    const untilMs = Date.UTC(2026, 11, 14, 9, 30);
    state.queued = { intake: "pending", settlementRevision: 0, deferral: { untilMs } };
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      const lane = screen.getByTestId("board-lane-queued");
      const when = new Date(untilMs).toLocaleString();
      await expect
        .element(lane.getByText(`Deferred until ${when}. It starts by itself then.`))
        .toBeVisible();
      expect(lane.element().textContent).not.toContain("Waiting to start");
      state.queued = { intake: "pending", settlementRevision: 0, deferral: { untilMs: null } };
      await screen.rerender(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      await expect.element(lane.getByText("Deferred until someone resumes it.")).toBeVisible();
    } finally {
      state.queued = null;
    }
  });
  it("uses one scoped query, filters tickets and opens the linked run and chat", async () => {
    await using _viewport = await desktopViewport();
    const inspect = vi.fn(),
      chat = vi.fn();
    state.error = null;
    await using screen = await render(
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        onInspect={inspect}
        onOpenChat={chat}
      />,
    );
    expect(state.query).toHaveBeenCalledWith({
      environmentId: env,
      input: { projectId: alpha, includeOperations: true, limit: 201 },
    });
    await expect
      .element(screen.getByTestId("board-lane-review").getByText("Add checkout banner"))
      .toBeVisible();
    await expect
      .element(screen.getByTestId("board-lane-blocked").getByText("Verification blocked"))
      .toBeVisible();
    await expect
      .element(screen.getByTestId("board-lane-queued").getByText("Repair avatar upload"))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("Outside this project");
    await userEvent.click(screen.getByRole("button", { name: "Board tools" }));
    onTestFinished(() => window.localStorage.removeItem("factory.board.tools"));
    await userEvent.click(screen.getByRole("button", { name: "Workflow steps" }));
    await expect
      .element(
        screen.getByRole("region", { name: "checkout · review" }).getByText("Add checkout banner"),
      )
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /Needs attention/ }));
    expect(screen.container.textContent).not.toContain("Repair avatar");
    await userEvent.click(screen.getByRole("button", { name: "List" }));
    await userEvent.fill(screen.getByRole("searchbox"), "Casey");
    expect(screen.container.textContent).not.toContain("Change invoice");
    await userEvent.click(screen.getByTestId("board-item-checkout"));
    await expect.element(page.getByTestId("board-ticket").getByText(/4.32/).first()).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Inspect run" }));
    expect(inspect).toHaveBeenCalledWith(root);
    await userEvent.click(screen.getByTestId("board-item-checkout"));
    await userEvent.click(page.getByRole("button", { name: "Open chat" }));
    expect(chat).toHaveBeenCalledWith(root);
    await userEvent.click(screen.getByRole("button", { name: "Refresh board" }));
    expect(state.refresh).toHaveBeenCalledOnce();
  });
  it("matches every search word on the same ticket across people, runs and severity", async () => {
    await using _viewport = await desktopViewport();
    await using screen = await render(
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    );
    const search = screen.getByRole("searchbox");
    await userEvent.fill(search, "  HIGH  casey run-1 banner  ");
    await expect.element(screen.getByTestId("board-item-checkout")).toBeVisible();
    await expect.element(screen.getByText("Showing 1 of 3 loaded tickets")).toBeVisible();
    await userEvent.fill(search, "Casey invoice");
    await expect.element(screen.getByText("No tickets match these filters.")).toBeVisible();
  });
  it("navigates the triage queue by keyboard and opens the selected decision", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(
      <OperationsBoard
        environmentId={env}
        projectId={alpha}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Blocked 1" }));
    await expect.element(screen.getByText("Showing 1 of 3 loaded tickets")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Add checkout banner");
    await userEvent.click(screen.getByRole("button", { name: "Open decisions 1" }));
    await expect.element(screen.getByTestId("board-item-checkout")).toBeVisible();
    expect(screen.getByTestId("board-item-checkout").element().textContent).toContain(
      "Approval requested · 10m ago",
    );
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await userEvent.click(screen.getByText("Board digest"));
    await userEvent.click(screen.getByRole("button", { name: "Board tools" }));
    onTestFinished(() => window.localStorage.removeItem("factory.board.tools"));
    await userEvent.click(screen.getByRole("button", { name: "Console" }));
    await userEvent.click(screen.getByRole("option", { name: /Change invoice/ }));
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .element(screen.getByRole("option", { name: /Add checkout banner/ }))
      .toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{Enter}");
    await userEvent.click(page.getByTestId("board-ticket").getByText("Details", { exact: true }));
    onTestFinished(() => window.localStorage.removeItem("factory.ticket.details"));
    await expect.element(page.getByTestId("board-ticket").getByText(/4.32/).first()).toBeVisible();
    await expect
      .element(
        page
          .getByTestId("board-ticket")
          .getByText(new Date("2026-12-11T18:25:00Z").toLocaleString()),
      )
      .toBeVisible();
    await expect.element(page.getByText(/Check the run evidence/)).toBeVisible();
    await screen.rerender(
      <OperationsBoard
        environmentId={env}
        projectId={ProjectId.make("beta")}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />,
    );
    await expect.element(page.getByTestId("board-ticket")).not.toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("Casey");
  });
  it("fills one button at most, for the next step a ticket has", async () => {
    const question = { threadId: "builder", askedAtMs: 0, answerByMs: 1 };
    const checkPause = {
      runId: "run-1",
      nodeId: "check",
      check: "lint",
      waiting: true,
      presses: 0,
      pressesLeft: 10,
      endsAtMs: 0,
      hostName: "Studio",
      reason: "check_tool_missing",
      approvalWaiting: false,
      canRerun: true,
    };
    const wait = "You don’t need to do anything now.";
    const running = { run: "running", intake: "dispatched", verification: null, approver: null };
    const quiet = { ...running, pendingApprovals: 0, settlementRevision: 0 };
    const reopen = { reviewOpen: true, restartable: "run" };
    const checkout = operations[0]! as Record<string, unknown>;
    const saved = { ...checkout };
    onTestFinished(() => {
      for (const key of Object.keys(checkout)) delete checkout[key];
      Object.assign(checkout, saved);
    });
    for (const [state, filled, alone] of [
      [{ ...quiet, intake: "pending", run: null, runId: null }, [], false],
      [quiet, [], true],
      [{ ...quiet, verification: "running" }, [], true],
      [{ ...quiet, reviewedAtMs: 1 }, [], false],
      [{ ...quiet, question, ...reopen }, ["Answer"], false],
      [{ ...quiet, checkPause, ...reopen }, ["Run the check again"], false],
      [{ ...saved, settlementRevision: 0, reviewOpen: true }, ["Review build"], false],
      [{ ...quiet, run: "failed", ...reopen }, ["Review build"], false],
      [{ ...quiet, run: "failed", restartable: "run" }, ["Try starting again"], false],
      [{ ...quiet, intake: "settled" }, [], false],
      [{ ...quiet, run: "completed", execution: "merged" }, [], false],
    ] as const) {
      for (const key of Object.keys(checkout)) delete checkout[key];
      Object.assign(checkout, saved, state);
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          actorId={SteeringAuthorId.make("alice")}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      await userEvent.click(screen.getByTestId("board-item-checkout"));
      const ticket = page.getByTestId("board-ticket");
      await expect.element(ticket.getByRole("button", { name: "Open chat" })).toBeVisible();
      const actions = [...ticket.element().querySelectorAll("a, button")];
      expect(
        actions
          .filter((node) => node.classList.contains("bg-primary"))
          .map((node) => node.textContent),
        JSON.stringify(state),
      ).toEqual(filled);
      expect(ticket.element().textContent.includes(wait), JSON.stringify(state)).toBe(alone);
    }
  });

  it("keeps the plain facts on top and every other row in Details, which stays as it was left", async () => {
    onTestFinished(() => window.localStorage.removeItem("factory.ticket.details"));
    const checkout = operations[0]!;
    operations[0] = Object.assign({}, checkout, { requester: "Morgan" });
    state.members = [
      { projectId: alpha, actorId: "Morgan", displayName: "Morgan Lee", roles: ["developer"] },
      { projectId: alpha, actorId: "Casey", displayName: "Casey Ray", roles: ["owner"] },
    ];
    onTestFinished(() => {
      operations[0] = checkout;
      state.members = [];
    });
    const labels = (root: Element | null) =>
      [...(root?.querySelectorAll("dt") ?? [])].map((node) => node.textContent);
    for (const open of [false, true, false]) {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          actorId={SteeringAuthorId.make("Casey")}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      // Its own words for the reader, and nothing for an ordinary source or priority.
      const card = (id: string) => screen.getByTestId(`board-item-${id}`).element().textContent;
      expect(card("checkout")).toContain("Waiting on you");
      expect(card("checkout")).toContain("High priority");
      expect(card("checkout")).not.toContain("manual");
      expect(card("queued")).toMatch(/^SentryRepair avatar upload/);

      await userEvent.click(screen.getByTestId("board-item-checkout"));
      const ticket = page.getByTestId("board-ticket");
      const details = ticket.element().querySelector("details");
      expect(details?.open).toBe(open);
      expect(labels(ticket.element().querySelector("dl"))).toEqual([
        "Waiting on",
        "Requested by",
        "Last activity",
        "Request spend",
      ]);
      expect(ticket.element().querySelector("dl")?.textContent).toBe(
        "Waiting onYouRequested byMorgan LeeLast activity5m agoRequest spend$4.32",
      );
      expect(labels(details)).toEqual([
        "Ticket",
        "Project",
        "Source",
        "Request",
        "Workflow status",
        "Priority",
        "Received",
        "Last activity",
        "Requested by",
        "Workflow",
        "Run",
        "Step",
        "Verification",
        "Open decisions",
        "Approval requested",
        "Waiting on",
        "Request spend",
      ]);
      await userEvent.click(ticket.getByText("Details", { exact: true }));
      await vi.waitFor(() => expect(details?.open).toBe(!open));
    }
  });

  it("hides retained results on an authorization failure", async () => {
    state.error = "Access revoked";
    try {
      await using screen = await render(
        <OperationsBoard
          environmentId={env}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />,
      );
      await expect.element(screen.getByRole("alert")).toHaveTextContent("Access revoked");
      expect(screen.container.textContent).not.toContain("checkout banner");
    } finally {
      state.error = null;
    }
  });
});
