import "../../index.css";
import { ChatIntake } from "../intake/ChatIntake";
import { createContext, use } from "react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import { FactoryIntakeError } from "@t3tools/contracts/factoryIntake";
import { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Cause from "effect/Cause";
import { StartFactoryRequest } from "../ideation/StartFactoryRequest";
import { expect, it, vi } from "vite-plus/test";
import { fakeTimers, render as renderInTab } from "../../../test/render";
import { FactoryC2Slot } from "../c2/FactoryC2Slot";
import { FactoryIdeationSlot } from "../ideation/FactoryIdeationSlot";
import { clearUnsentInputEnvironment } from "../ideation/unsentInput";

// Each render is a fresh tab: unsent text typed in one case must not appear in the next.
const render: typeof renderInTab = (...args) => {
  clearUnsentInputEnvironment(EnvironmentId.make("local"));
  return renderInTab(...args);
};

const state = vi.hoisted(() => ({
  step: 0,
  platform: "web",
  readiness: undefined as object | undefined,
  observations: ["Welcome back"],
  brief: null as string | null,
  create: vi.fn(),
  chatId: "chat",
  openChat: null as string | null,
  sessionId: "ideation:chat",
  access: "allowed",
  role: "pm",
  revision: 0,
  items: [] as unknown[],
  operations: [] as unknown[],
  controls: undefined as { actorId: string; projectId: string } | undefined,
  queueError: false,
  checkingQueue: false,
  activity: null as unknown,
  health: undefined as
    | undefined
    | {
        remoteChecks: "none" | "ready" | "unavailable";
        thisServer: string;
        held?: { workerId: string; jobs: number; untilMs: number }[];
      },
  workers: [] as unknown[],
  members: [] as unknown[],
  listWorkItems: vi.fn(() => "queue"),
  submit: vi.fn(),
  restart: vi.fn(),
  advance: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: () => state.create as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() => new Map([["local", { settings: DEFAULT_SERVER_SETTINGS }]])) as never,
  readThreadShell: ({ threadId }) =>
    threadId === state.openChat ? ({ archivedAt: null } as never) : null,
}));
vi.mock("../activity/state", () => ({
  factoryActivityEnvironment: { activity: () => "activity" },
}));
vi.mock("../fleet/fleetRpc", () => ({
  factoryRolesEnvironment: { whoami: () => "identity", listProjectMembers: () => "access" },
  factoryFleetEnvironment: { listWorkers: () => "workers" },
}));
vi.mock("../ideation/ideationRpc", () => ({
  factoryIdeationEnvironment: { getSession: () => "brief" },
  startFactoryIdeationSession: state.advance,
  submitFactoryIdeationAnswers: state.advance,
  acceptFactoryIdeationVersion: state.advance,
  approveFactoryIdeationDrafts: state.advance,
}));
vi.mock(import("../intake/intakeRpc"), async (original) => ({
  ...(await original()),
  factoryIntakeEnvironment: {
    ...(await original()).factoryIntakeEnvironment,
    listWorkItems: state.listWorkItems,
    submitManualPush: { permissionAtom: () => allowed },
  } as never,
  submitManualPmPush: state.submit,
  restartIntakeWorkItem: state.restart,
}));
const allowed = Atom.make(true);
// Verifier changes must notify subscribers even when React reuses the parent’s JSX.
const Verifier = createContext<"server" | "invalid" | "loading" | "offline" | null>("server");
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: string) => {
    const common = { refresh: state.refresh, isPending: false, error: null };
    if (query === "queue")
      return {
        ...common,
        error: state.queueError ? new Error("Offline") : null,
        isPending: state.checkingQueue,
        data: { workItems: state.items, operations: state.operations, controls: state.controls },
      };
    if (query === "activity") return { ...common, data: state.activity };
    if (query === "workers")
      return {
        ...common,
        data: { workers: state.workers, ...(state.health ? { health: state.health } : {}) },
      };
    if (query === "identity")
      return {
        ...common,
        data: {
          principal: {
            actorId: "alice",
            rolesByProject: { alpha: [state.role] },
          },
        },
      };
    if (query === "access") {
      const verifier = use(Verifier);
      return {
        ...common,
        isPending: verifier === "loading",
        error: verifier === "offline" ? "offline" : null,
        data: {
          members: state.members,
          mobileVerifiers: { ios: verifier, android: verifier },
          ...(state.readiness ? { readiness: state.readiness } : {}),
          submission: {
            actorId: "alice",
            projectId: "alpha",
            access: state.access,
          },
        },
      };
    }
    if (query !== "brief") return { ...common, data: null };
    if (!state.step) return { ...common, data: null, failure: { reason: "not_found" } };
    const stage = state.step === 4 ? "ready_for_build" : state.step === 3 ? "draft" : "discuss";
    const currentVersion = Math.max(0, state.step - 1);
    return {
      ...common,
      data: {
        session: {
          projectId: "alpha",
          requestId: state.chatId,
          sessionId: state.sessionId,
          ownerActorId: "alice",
          intentRevision: state.revision,
          stage,
          currentVersion,
          updatedAtMs: state.step,
          engineerNotes: [],
          annotations: [],
          yoloSensitive: [],
          questions: [
            {
              questionId: "visible-" + state.platform + "-" + state.revision,
              audience: "product",
              ownerDecides: true,
              text: "Which wording?",
              whyItMatters: state.brief,
              status: state.step === 1 ? "open" : "answered",
            },
          ],
          versions: [
            {
              sessionId: state.sessionId,
              stage,
              versionNumber: currentVersion,
              content: {
                summary: "Show welcome",
                drafts: [{ id: "welcome", title: "Welcome banner" }],
              },
            },
          ],
          frozenCriteriaSha256: state.step === 4 ? "a".repeat(64) : null,
          frozenCriteria:
            state.step === 4
              ? [
                  {
                    criterionId: "welcome",
                    platform: state.platform,
                    title: "Welcome banner",
                    expectedObservations: state.observations,
                  },
                ]
              : null,
        },
      },
    };
  }) as never,
}));
const chat = {
  environmentId: EnvironmentId.make("local"),
  projectId: ProjectId.make("alpha"),
  requestId: FactoryRequestId.make("chat"),
};
function prepare() {
  state.platform = "web";
  state.readiness = undefined;
  state.observations = ["Welcome back"];
  state.brief = null;
  state.items = [];
  state.operations = [];
  state.controls = undefined;
  state.health = undefined;
  state.workers = [];
  state.members = [];
  state.queueError = false;
  state.checkingQueue = false;
  state.activity = null;
  state.refresh.mockClear();
  state.listWorkItems.mockClear();
  state.chatId = "chat";
  state.sessionId = "ideation:chat";
  state.create.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.step = 0;
  state.access = "allowed";
  state.role = "pm";
  state.revision = 0;
  state.advance.mockReset().mockImplementation(() => {
    state.step++;
    return Promise.resolve(AsyncResult.success({}));
  });
  state.submit.mockReset().mockImplementation((_registry, _environment, input) =>
    Promise.resolve(
      AsyncResult.success({
        deduplicated: state.submit.mock.calls.length > 1,
        workItem: {
          ...input,
          source: "manual",
          trigger: "manual",
          occurrenceKey: "v1",
          incidentKey: input.clientSubmissionId,
          pmActorId: "alice",
          workItemId: "wi:one",
        },
      }),
    ),
  );
}

it.for([
  { brief: "Greet returning customers", button: null, actions: 7 },
  // QA-02: the label of the button to click is the one extra action.
  { brief: 'After clicking "Save", show "Saved"', button: "Save", actions: 8 },
])(
  "counts $actions actions for $brief, from a new chat to the approved web receipt",
  async ({ brief, button, actions: expected }) => {
    prepare();
    state.brief = brief;
    const project = {
      ...OrchestrationProjectShell.make({
        id: chat.projectId,
        title: "Checkout",
        workspaceRoot: "/work/checkout",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "test-model",
        },
        scripts: [],
        createdAt: "2026-12-12T00:00:00.000Z",
        updatedAt: "2026-12-12T00:00:00.000Z",
      }),
      environmentId: chat.environmentId,
    };
    await using screen = await render(<StartFactoryRequest project={project} actorId="alice" />);
    let actions = 0;
    const act = async (id: string, value?: string) => {
      const target = screen.getByTestId(id);
      if (value) await target.fill(value);
      else await target.click();
      actions++;
    };
    await screen.getByRole("button", { name: "New request" }).click();
    actions++;
    expect(state.create).toHaveBeenCalledTimes(1);
    const created = state.create.mock.calls[0]![0].input;
    expect(created.message).toBeUndefined();
    state.chatId = created.threadId;
    const requestId = FactoryRequestId.make(state.chatId);
    await vi.waitFor(() =>
      expect(screen.router?.state.location.href).toBe(`/local/${requestId}#factory-plan-change`),
    );
    await screen.rerender(
      <>
        <FactoryIdeationSlot {...chat} requestId={requestId} />
        <FactoryC2Slot {...chat} requestId={requestId} />
      </>,
    );
    await act("factory-ideation-brief", brief);
    await act("factory-ideation-start-btn");
    await act("question-input-visible-web-0", "Welcome back");
    if (button) await act("question-button-visible-web-0", button);
    await act("submit-answers-btn");
    expect(state.advance.mock.calls[1]?.[2].answers).toEqual([
      {
        questionId: "visible-web-0",
        answerText: button ? `Welcome back\n${button}\n` : "Welcome back",
      },
    ]);
    await act("accept-version-btn");
    await act("approve-drafts-btn");
    expect(state.submit).not.toHaveBeenCalled();
    expect(actions).toBe(expected);
    expect(screen.getByTestId("queue-approved-work").query()?.textContent).toBe("Queue this work");
    const panel = screen.getByTestId("factory-ideation-empty").element();
    expect(panel.textContent).toContain("Choose “Queue this work” to send it for building.");
    expect(panel.querySelector("button, summary")).toBe(
      screen.getByTestId("queue-approved-work").element(),
    );
    await act("queue-approved-work");
    expect(panel.textContent).not.toContain("Choose “Queue this work”");
    await expect
      .element(screen.getByTestId("approved-work-receipt"))
      .toHaveTextContent("Queued for a build.");
    expect(actions).toBe(expected + 1);
    expect(state.listWorkItems).toHaveBeenLastCalledWith({
      environmentId: chat.environmentId,
      input: {
        projectId: chat.projectId,
        requestId,
        includeOperations: true,
        controlsFor: "alice",
      },
    });
    expect(state.submit).toHaveBeenCalledTimes(1);
    expect(state.submit.mock.calls[0]?.[2]).toEqual({
      projectId: "alpha",
      requestId,
      clientSubmissionId: expect.stringMatching(/^brief-v1:0:a{64}:/),
      severity: "medium",
      title: "Welcome banner",
      summary: "Welcome back",
      targetPlatforms: ["web"],
    });
  },
);

it("keeps a confirmed submission out of the queue form while the list catches up", async () => {
  prepare();
  state.step = 4;
  const approved = (
    <ChatIntake
      {...chat}
      quick={{
        sessionId: state.sessionId,
        revision: state.revision,
        hash: "a".repeat(64),
        queuedWorkItemId: "wi:one",
      }}
    />
  );
  await using screen = await render(approved);
  expect(screen.getByTestId("queue-approved-work").query()).toBeNull();
  await expect
    .element(screen.getByTestId("approved-work-receipt"))
    .toHaveTextContent("Queued for a build.");
  expect(state.submit).not.toHaveBeenCalled();
});

it("says before queuing that This server is paused or remote checks are unavailable", async () => {
  prepare();
  state.step = 4;
  await using screen = await render(<FactoryIdeationSlot {...chat} defaultOpen />);
  const panel = () => screen.getByTestId("factory-ideation-empty").element().textContent;
  await expect.element(screen.getByTestId("queue-approved-work")).toBeEnabled();
  // An older server sends no health: unknown, so nothing claims the workers are ready.
  expect(panel()).not.toMatch(/This server is|Remote checks|ready/);
  state.health = { remoteChecks: "none", thisServer: "paused" };
  await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
  await expect
    .element(screen.getByText(/This server is paused, so this work waits after you queue it/))
    .toBeVisible();
  expect(panel()).toContain(
    "A project owner or operator can choose Resume in Connections → Workers → This server.",
  );
  expect(screen.getByRole("link", { name: "Connections → Workers" }).query()).toBeNull();
  state.role = "owner";
  state.health = { remoteChecks: "unavailable", thisServer: "running" };
  await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
  await expect
    .element(
      screen.getByText(
        /Remote checks are unavailable, so this build cannot be verified until a worker is back/,
      ),
    )
    .toBeVisible();
  expect(panel()).not.toContain("This server is paused");
  const workers = screen.getByRole("link", { name: "Connections → Workers" });
  expect(workers.element().getAttribute("href")).toContain("section=connections");
  expect(workers.element().getAttribute("href")).toContain("#factory-workers");
  state.health = { remoteChecks: "ready", thisServer: "running" };
  await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
  expect(panel()).not.toMatch(/This server is|Remote checks are/);
  state.health = undefined;
  state.operations = [];
});

it("says what holds a waiting build instead of pointing at the intake worker", async () => {
  prepare();
  state.step = 4;
  await using screen = await render(<FactoryIdeationSlot {...chat} defaultOpen />);
  await screen.getByTestId("queue-approved-work").click();
  const {
    value: { workItem },
  } = await state.submit.mock.results[0]!.value;
  state.items = [workItem];
  const receipt = screen.getByTestId("approved-work-receipt");
  const pending = {
    workItemId: workItem.workItemId,
    projectId: chat.projectId,
    requestId: chat.requestId,
    intake: "pending",
  };
  for (const [health, text] of [
    [
      { remoteChecks: "none", thisServer: "paused" },
      "Waiting for dispatch. This server is paused, so no new build starts. A project owner or operator can choose Resume in Connections → Workers → This server.",
    ],
    [
      { remoteChecks: "none", thisServer: "draining" },
      "Waiting for dispatch. This server is finishing its current step and starts no new build until it is resumed.",
    ],
    [
      { remoteChecks: "none", thisServer: "running" },
      "Waiting for dispatch. This server is running and starts queued builds in order.",
    ],
  ] as const) {
    state.health = health;
    state.operations = [pending];
    await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
    expect(receipt.element().textContent).toContain(text);
    expect(receipt.element().textContent).not.toContain("intake worker");
    state.operations = [{ ...pending, queueWait: { building: "Blue sky" } }];
    await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
    expect(receipt.element().textContent).toContain(
      health.thisServer === "running"
        ? "“Blue sky” is building in this project. This waits its turn and starts automatically."
        : text,
    );
    const question = { threadId: "builder", askedAtMs: 1 };
    state.operations = [{ ...pending, queueWait: { building: "Blue sky", question } }];
    await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
    expect(receipt.getByRole("link", { name: "Answer" }).elements()).toHaveLength(
      health.thisServer === "running" ? 1 : 0,
    );
    state.operations = [{ ...pending, queueWait: { running: 8, workerSlotsFull: true } }];
    await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
    expect(receipt.element().textContent).toContain(
      health.thisServer === "running" ? "All worker slots on this computer are in use (8)." : text,
    );
  }
  for (const [reason, action] of [
    ["away", "reconnect"],
    ["setup", "confirm"],
    ["model", "different model"],
    ["removed", "was removed"],
  ]) {
    state.operations = [{ ...pending, waitingForBuilder: { name: "Workshop", reason } }];
    await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
    expect(receipt.element().textContent).toContain("Workshop");
    expect(receipt.element().textContent).toContain(action);
  }
});

it("names a paused worker holding queued remote jobs, until their deadline in this client's time", async () => {
  prepare();
  state.step = 4;
  state.role = "pm";
  const now = 1_800_000_000_000;
  using _clock = fakeTimers({ now });
  const hour = 3_600_000;
  // The server's clock runs an hour ahead of this client.
  recordServerClock(chat.environmentId, {
    serverTimeMs: now + hour,
    requestedAtMs: now,
    receivedAtMs: now,
  });
  try {
    await using screen = await render(<FactoryIdeationSlot {...chat} defaultOpen />);
    await screen.getByTestId("queue-approved-work").click();
    const {
      value: { workItem },
    } = await state.submit.mock.results[0]!.value;
    state.items = [workItem];
    state.operations = [
      {
        workItemId: workItem.workItemId,
        projectId: chat.projectId,
        requestId: chat.requestId,
        intake: "pending",
      },
    ];
    state.workers = [{ workerId: "w:mac", hostName: "mac-mini-2" }];
    const receipt = () => screen.getByTestId("approved-work-receipt").element().textContent;
    const until = new Date(now + 30 * 60_000).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    state.health = {
      remoteChecks: "ready",
      thisServer: "running",
      held: [{ workerId: "w:mac", jobs: 2, untilMs: now + hour + 30 * 60_000 }],
    };
    await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
    await vi.waitFor(() =>
      expect(receipt()).toContain(
        `mac-mini-2 is paused. Queued remote jobs waiting for it: 2. A project owner or operator can choose Resume in Connections → Workers. Otherwise they stop waiting at ${until}.`,
      ),
    );
    state.role = "owner";
    await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
    await vi.waitFor(() =>
      expect(receipt()).toContain(
        `Choose Resume in Connections → Workers. Otherwise they stop waiting at ${until}.`,
      ),
    );
    expect(
      screen.getByRole("link", { name: "Connections → Workers" }).first().element(),
    ).toBeVisible();
    // Past its deadline on the server's clock, though still ahead on this client's.
    state.health = {
      ...state.health,
      held: [{ workerId: "w:mac", jobs: 2, untilMs: now + hour - 60_000 }],
    };
    await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
    await vi.waitFor(() => expect(receipt()).toContain("Waiting for dispatch"));
    expect(receipt()).not.toContain("Queued remote jobs");
    const { held: _held, ...withoutHeld } = state.health;
    state.health = withoutHeld;
    await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
    expect(receipt()).not.toContain("Queued remote jobs");
  } finally {
    recordServerClock(chat.environmentId, {
      serverTimeMs: undefined,
      requestedAtMs: now,
      receivedAtMs: now,
    });
    state.role = "pm";
    state.operations = [];
  }
});

it("pauses the previous approval during a correction without losing its receipt", async () => {
  prepare();
  state.step = 4;
  await using screen = await render(<FactoryIdeationSlot {...chat} defaultOpen />);
  const submit = screen.getByTestId("queue-approved-work");
  const revise = screen.getByText("Change the request", { exact: true }).first();
  const brief = screen.getByTestId("factory-ideation-brief");
  await revise.click();
  await expect.element(submit).toBeEnabled();
  await brief.fill("Correct the banner");
  expect(submit.element()).toBeDisabled();
  await expect.element(screen.getByText(/Finish or cancel the correction/)).toBeVisible();
  const discard = screen.getByRole("button", { name: "Discard changes" });
  const panel = screen.getByTestId("factory-ideation-empty").element();
  expect(discard.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    panel.getBoundingClientRect().bottom,
  );
  await revise.click();
  expect(submit.element()).toBeDisabled();
  await discard.click();
  await expect.element(submit).toBeEnabled();
  await revise.click();
  await expect.element(brief).toHaveValue("");
  await screen.getByRole("radio", { name: "iOS" }).click();
  expect(submit.element()).toBeDisabled();
  await screen.getByRole("radio", { name: "Web" }).click();
  await submit.click();
  const receipt = screen.getByTestId("approved-work-receipt");
  await expect.element(receipt).toHaveTextContent("Queued for a build.");
  await brief.fill("Correct the banner");
  await expect.element(receipt).toHaveTextContent("Queued for a build.");
  expect(state.submit).toHaveBeenCalledOnce();
});

it("restores only the current author's approved receipt when the chat reopens", async () => {
  prepare();
  state.step = 4;
  const view = () => <FactoryIdeationSlot {...chat} defaultOpen />;
  await using first = await render(view());
  await first.getByTestId("queue-approved-work").click();
  const {
    value: { workItem },
  } = await state.submit.mock.results[0]!.value;
  await first.unmount();
  state.items = [
    { ...workItem, pmActorId: "bob" },
    { ...workItem, requestId: "another" },
    { ...workItem, incidentKey: "other-command" },
  ];
  await using screen = await render(view());
  expect(screen.getByTestId("approved-work-receipt").query()).toBeNull();
  state.items = [workItem];
  await screen.rerender(view());
  expect(screen.getByTestId("approved-work-receipt").query()?.textContent).not.toContain("wi:one");
  state.refresh.mockClear();
  await screen.getByTestId("refresh-approved-work").click();
  expect(state.refresh).toHaveBeenCalledOnce();
  const skipped = { execution: "merged", rollback: "verified_restored", rollbackCheck: "skipped" };
  // The chat names who skipped the check from the roster, never by account id.
  state.members = [
    { projectId: chat.projectId, actorId: "owner-1", displayName: "Olive Owner", roles: ["owner"] },
  ];
  state.operations = [
    {
      workItemId: workItem.workItemId,
      projectId: chat.projectId,
      requestId: chat.requestId,
      intake: "dispatched",
      runId: "run:one",
      ...skipped,
      checkSkippedBy: "owner-1",
    },
  ];
  await screen.rerender(view());
  expect(screen.getByTestId("approved-work-receipt").element().textContent).toContain(
    "Rollback merged with the build check skipped by Olive Owner",
  );
  state.members = [];
  await screen.rerender(view());
  expect(screen.getByTestId("approved-work-receipt").element().textContent).not.toContain(
    "owner-1",
  );
  for (const [status, label] of [
    [{ run: "running" }, "Working on it"],
    [{ run: "running", currentNode: "build" }, "Building"],
    [{ run: "running", currentNode: "verify" }, "Verifying build"],
    [{ run: "running", currentNode: "spec_review" }, "Reviewing spec"],
    [{ run: "running", currentNode: "custom_lint_42" }, "Working on it"],
    [{ verification: "pending" }, "See Review build for the latest check results."],
    [{ verification: "running" }, "See Review build for the latest check results."],
    [{ run: "waiting_approval", reviewedAtMs: 1 }, "Review submitted"],
    [{ verification: "verified" }, "See Review build for the latest check results."],
    [{ execution: "pr_opened" }, "Pull request open"],
    [{ run: "completed" }, "Finished"],
    [
      {
        run: "completed",
        releaseAction: "approve",
        head: "abc",
        reviewedAtMs: 1,
        verification: "verified",
        prNumber: null,
      },
      "Approved",
    ],
    [
      {
        run: "completed",
        releaseAction: "approve",
        head: "abc",
        verification: "verified",
        prNumber: null,
        reviewedAtMs: 1,
        deliveryTarget: "local",
      },
      "Approved · not yet added to your project",
    ],
    [
      {
        run: "completed",
        releaseAction: "approve",
        head: "abc",
        verification: "verified",
        prNumber: null,
        reviewedAtMs: 1,
        deliveryTarget: "github",
      },
      "Approved · not yet merged on GitHub",
    ],
    [{ execution: "merged" }, "Merged"],
    [{ execution: "merged", deliveryKind: "local" }, "Added to your project"],
    [
      { execution: "merged", deliveryKind: "local", deliveryUndone: true },
      "Undone in your project",
    ],
    [{ execution: "merged", rollback: "merged" }, "Merge recorded · verification pending"],
    [
      { execution: "merged", rollback: "verified_restored", rollbackCheck: "skipped" },
      "Rollback merged with the build check skipped",
    ],
    [{ execution: "merged", rollback: "verified_restored" }, "Rollback verified"],
  ] as const) {
    state.operations = [
      {
        workItemId: workItem.workItemId,
        projectId: chat.projectId,
        requestId: chat.requestId,
        intake: "dispatched",
        runId: "run:one",
        ...status,
      },
    ];
    await screen.rerender(view());
    const text = screen.getByTestId("approved-work-receipt").element().textContent;
    expect.soft(text).toContain(label);
    expect.soft(text).not.toContain("wi:one");
    expect.soft(text).not.toContain("Queued for a build");
    if ("currentNode" in status) expect.soft(text).not.toContain(status.currentNode);
  }
  expect(screen.getByTestId("queue-approved-work").query()).toBeNull();
  expect(state.submit).toHaveBeenCalledTimes(1);
  state.checkingQueue = true;
  await screen.rerender(view());
  const receipt = screen.getByTestId("approved-work-receipt");
  expect.soft(receipt.element().textContent).not.toContain("wi:one");
  // A refetch keeps the last status instead of flashing a loading line between states.
  expect.soft(receipt.element().textContent).toContain("Rollback verified");
  expect.soft(receipt.element().textContent).not.toContain("Loading history");
  expect.soft(screen.getByTestId("refresh-approved-work").element()).toBeDisabled();
  state.items = [];
  await screen.rerender(view());
  expect.soft(receipt.element().textContent).toContain("Loading history");
  state.items = [workItem];
  expect.soft(screen.getByTestId("queue-approved-work").query()).toBeNull();
  state.checkingQueue = false;
  state.queueError = true;
  state.items = [];
  await screen.rerender(view());
  expect(receipt.query()?.textContent).not.toContain("wi:one");
  expect(receipt.element().textContent).toContain("Status unavailable");
  expect(receipt.element().textContent).not.toContain("Rollback verified");
  expect(screen.getByTestId("queue-approved-work").query()).toBeNull();
  state.queueError = false;
  state.items = [workItem];
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain("Rollback verified");
  state.access = "role_required";
  await screen.rerender(view());
  expect(screen.getByTestId("approved-work-receipt").query()).toBeNull();
});

it("shows a stopped dispatch on the approved receipt and clears the warning after recovery", async () => {
  prepare();
  state.step = 4;
  const view = () => <FactoryIdeationSlot {...chat} defaultOpen />;
  await using screen = await render(view());
  await screen.getByTestId("queue-approved-work").click();
  const {
    value: { workItem },
  } = await state.submit.mock.results[0]!.value;
  state.items = [workItem];
  const stopped = {
    workItemId: workItem.workItemId,
    projectId: chat.projectId,
    requestId: chat.requestId,
    intake: "failed",
    attempts: 5,
  };
  state.operations = [
    { ...stopped, projectId: "other" },
    { ...stopped, requestId: "another" },
  ];
  const receipt = screen.getByTestId("approved-work-receipt");
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain("Queued for a build.");
  for (const rows of [
    [{ ...stopped, chatId: "another-chat" }],
    [{ ...stopped, intake: "dispatched" }, stopped],
  ]) {
    state.operations = rows;
    await screen.rerender(view());
    // Refresh cannot clear mismatched rows, so name who can look into it.
    expect
      .soft(receipt.element().textContent)
      .toContain(
        "Status unavailable · If status stays unavailable, ask a project operator to check this request on the board.",
      );
    expect.soft(receipt.element().textContent).not.toContain("Attempts: 5");
  }
  state.operations = [stopped];
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain("Build failed to start. Attempts: 5.");
  expect(receipt.element().textContent).not.toContain("Queued for a build");
  for (const [intake, guidance] of [
    [
      "pending",
      "Worker status could not be read. Ask a project owner to check Connections → Workers.",
    ],
    ["claimed", "Starting the build. Wait for it to appear on the board before queuing again."],
    ["dispatched", "No build is showing for this yet. Check the board before queuing again."],
  ] as const) {
    state.operations = [{ ...stopped, intake }];
    await screen.rerender(view());
    expect.soft(receipt.element().textContent).toContain(guidance);
    expect.soft(receipt.element().textContent).not.toContain("Queued for a build");
  }
  state.operations = [{ ...stopped, intake: "claimed", runId: "run:one", run: "running" }];
  await screen.rerender(view());
  expect.soft(receipt.element().textContent).toContain("Working on it");
  expect.soft(receipt.element().textContent).not.toContain("Starting the build");
  state.operations = [{ ...stopped, intake: "dispatched", runId: "run:one" }];
  await screen.rerender(view());
  expect
    .soft(receipt.element().textContent)
    .toContain("ask a project operator to check this request on the board");
  expect.soft(receipt.element().textContent).not.toMatch(/Queued work item|No run linked/);
  const waiting = { ...stopped, intake: "dispatched", runId: "run:one", run: "waiting_approval" };
  state.operations = [{ ...waiting, reviewedAtMs: 123, approvalResumeFailedAtMs: 456 }];
  await screen.rerender(view());
  expect.soft(receipt.element().textContent).toContain("Could not resume after review");
  expect.soft(receipt.element().textContent).toContain("check the run and provider receipts");
  expect.soft(receipt.element().textContent).not.toContain("Review submitted");
  for (const [hold, label] of [
    [{ intake: "pending", controlHold: "drain" }, "New requests paused"],
    [{ ...waiting, reviewedAtMs: 123, controlHold: "freeze" }, "Factory frozen"],
  ] as const) {
    state.operations = [{ ...stopped, ...hold }];
    await screen.rerender(view());
    expect.soft(receipt.element().textContent).toContain(label);
    expect.soft(receipt.element().textContent).toContain("You do not need to submit again");
  }
  for (const [dispatchHold, label, action] of [
    [
      "outcome_unknown",
      "Build result unknown",
      "Factory lost contact with the provider, so the result is unknown. It may already have been charged. A project owner can open Run detail, accept the estimated cost, then start again. Starting again can cost a second time.",
    ],
    ["debit_pending", "Budget charge pending", "check the run and provider receipts"],
  ] as const) {
    state.operations = [{ ...waiting, reviewedAtMs: 123, dispatchHold }];
    await screen.rerender(view());
    expect.soft(receipt.element().textContent).toContain(label);
    expect.soft(receipt.element().textContent).toContain(action);
    expect.soft(receipt.element().textContent).not.toMatch(/Review submitted|Could not resume/);
  }
  state.operations = [{ ...waiting, pendingApprovals: 1, approver: "role:owner" }];
  await screen.rerender(view());
  expect.soft(receipt.element().textContent).toContain("Approval needed");
  expect.soft(receipt.element().textContent).toContain("role:owner");
  expect.soft(receipt.element().textContent).toContain("Check the run evidence");
  for (const [setup, hash] of [
    [{ webVerifierHold: "disabled" }, "#factory-web-verifier"],
    [{ mobileVerifierPlatform: "ios", mobileVerifierHold: "server" }, "#factory-ios-verifier"],
  ] as const) {
    state.operations = [
      {
        ...waiting,
        verification: "blocked",
        pendingApprovals: 1,
        approver: "role:owner",
        ...setup,
      },
    ];
    await screen.rerender(view());
    expect.soft(receipt.element().textContent).toContain("Approval needed");
    expect.soft(receipt.element().textContent).toContain("role:owner");
    expect.soft(receipt.element().textContent).not.toContain("resume automatically");
    expect.soft(receipt.element().querySelector("a")?.hash).toBe(hash);
  }
  for (const controls of [
    { actorId: "bob", projectId: chat.projectId },
    { actorId: "alice", projectId: "other" },
  ]) {
    state.controls = controls;
    await screen.rerender(view());
    expect.soft(receipt.element().textContent).toContain("Status unavailable");
    expect.soft(receipt.element().textContent).not.toMatch(/Approval needed|role:owner/);
  }
  state.controls = { actorId: "alice", projectId: chat.projectId };
  state.operations = [{ ...waiting, pendingApprovals: 0, approver: null }];
  await screen.rerender(view());
  expect.soft(receipt.element().textContent).toContain("No decision is listed for you");
  expect
    .soft(receipt.element().textContent)
    .not.toMatch(/Approval needed|role:owner|Queued work item/);
  for (const [run, label] of [
    [{ intake: "dispatched", execution: "superseded" }, "Replaced by a later run"],
    [{ intake: "dispatched", run: "timed_out" }, "Check the failed step"],
    [{ intake: "dispatched", execution: "failed" }, "Check the failed step"],
    [{ intake: "retry_pending", run: "timed_out" }, "Check the failed step"],
    [{ intake: "retry_pending", execution: "failed" }, "Workflow failed"],
    [{ intake: "retry_pending", execution: "failed", checkNotRun: true }, "Check couldn’t run"],
    [
      {
        intake: "dispatched",
        run: "running",
        checkPause: {
          runId: "run",
          nodeId: "check",
          check: "lint",
          waiting: true,
          presses: 0,
          pressesLeft: 10,
          endsAtMs: 1,
          hostName: "Studio",
          reason: "check_tool_missing",
          program: "pnpm",
          approvalWaiting: true,
          canRerun: false,
        },
      },
      "The approval opens after this check has passed. The build waits until",
    ],
    [{ intake: "retry_pending", execution: "cancelled" }, "Cancelled"],
    [{ intake: "dispatched", run: "budget_exceeded" }, "Ask the project owner to review"],
    [{ intake: "dispatched", execution: "budget_exceeded" }, "Budget reached"],
    [
      { intake: "retry_pending", budgetHoldScope: "member", budgetHold: "max_cost_usd" },
      "Member limit",
    ],
    [
      { intake: "retry_pending", budgetHoldScope: "member", budgetHold: "settlement_pending" },
      "Inspect run → Accept estimated cost",
    ],
    [
      { intake: "dispatched", budgetHoldScope: "request", budgetHold: "reserved" },
      "Budget reserved",
    ],
    [
      { intake: "retry_pending", budgetHoldScope: "project", budgetHold: "max_turns" },
      "The build then goes ahead by itself",
    ],
    [
      {
        intake: "dispatched",
        run: "waiting_approval",
        budgetHoldScope: "project",
        budgetHold: "max_turns",
      },
      "The build then goes ahead by itself",
    ],
    [
      { intake: "dispatched", verification: "blocked" },
      "Open Review build to see why verification stopped and what to do next.",
    ],
    [
      { intake: "dispatched", verification: "failed" },
      "A check failed. Your project wasn’t changed. Open Review build to see what’s wrong.",
    ],
    [{ intake: "dispatched", verification: "superseded" }, "Find the latest request revision"],
    [{ intake: "dispatched", execution: "pr_changes_requested" }, "A reviewer requested changes"],
    [{ intake: "dispatched", execution: "pr_ci_failed" }, "GitHub · Checks failed"],
    [{ intake: "dispatched", execution: "pr_conflict" }, "Resolve conflicts on this pull request"],
    [
      { intake: "dispatched", execution: "pr_conflict", prCorrections: 1 },
      "One correction has already been published",
    ],
    [{ intake: "dispatched", execution: "pr_closed" }, "Reopen this pull request"],
    [{ intake: "dispatched", execution: "pr_blocked" }, "Confirm the remote branch"],
    [{ intake: "dispatched", execution: "remote_unknown_parked" }, "Remote state unconfirmed"],
    [{ intake: "dispatched", rollback: "conflict_parked" }, "Revert it by hand"],
  ] as const) {
    state.operations = [{ ...stopped, ...run }];
    await screen.rerender(view());
    expect.soft(receipt.element().textContent).toContain(label);
    expect
      .soft(receipt.element().textContent)
      .not.toMatch(/Queued work item|Factory retries it automatically/);
  }
  for (const [hold, reason, target] of [
    [{ repositoryHold: true }, "restore the original repository", "#factory-repository"],
    [{ webVerifierHold: "disabled" }, "enable the browser check", "#factory-web-verifier"],
    [
      { mobileVerifierPlatform: "ios", mobileVerifierHold: "missing", verification: "blocked" },
      "factory.verifier.ios",
      "#factory-ios-verifier",
    ],
  ] as const) {
    state.operations = [{ ...stopped, intake: "pending", ...hold }];
    await screen.rerender(view());
    expect(receipt.element().textContent).toContain(reason);
    expect(receipt.element().textContent).not.toContain("wi:one");
    const link = receipt.element().querySelector("a");
    expect.soft(link?.hash).toBe(target);
    if (link) {
      const url = new URL(link.href);
      expect(url.searchParams.get("factoryProject")).toBe(chat.projectId);
      expect(url.searchParams.get("env")).toBe(chat.environmentId);
    }
  }
  state.refresh.mockClear();
  await screen.getByTestId("refresh-approved-work").click();
  expect(state.refresh).toHaveBeenCalledTimes(1);
  state.queueError = true;
  await screen.rerender(view());
  expect(receipt.element().textContent).not.toContain("wi:one");
  expect(receipt.element().textContent).toContain(
    "Status unavailable · If status stays unavailable, ask a project operator to check this request on the board.",
  );
  expect(receipt.element().textContent).not.toContain("Queued for a build");
  expect(screen.getByTestId("queue-approved-work").query()).toBeNull();
  state.refresh.mockClear();
  await screen.getByTestId("refresh-approved-work").click();
  expect(state.refresh).toHaveBeenCalledTimes(1);
  state.queueError = false;
  state.operations = [{ ...stopped, intake: "dispatched" }];
  await screen.rerender(view());
  expect(receipt.element().textContent).not.toContain("restore the original repository");
  expect(receipt.element().textContent).not.toContain("Status unavailable");
  expect(receipt.element().querySelector("a")).toBeNull();
  expect(screen.getByTestId("queue-approved-work").query()).toBeNull();
  expect(state.submit).toHaveBeenCalledTimes(1);
});

it.each(["pm", "owner"])(
  "explains an unpublished default to the %s and links only authors to Designer",
  async (role) => {
    prepare();
    state.step = 4;
    state.role = role;
    const refusal = {
      reason: "invalid_input" as const,
      requiredWorkflowId: WorkflowDefId.make("factory.intake.triage"),
      message: "Workflow unavailable",
    };
    state.submit.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new FactoryIntakeError(refusal))),
    );
    await using screen = await render(<FactoryIdeationSlot {...chat} defaultOpen />);
    const submit = screen.getByTestId("queue-approved-work");
    await submit.click();
    const alert = screen.getByRole("alert").element();
    // The setup checklist's words, never the workflow's internal id.
    expect(alert.textContent).toContain("publish the recommended workflow");
    expect(alert.textContent).not.toContain("factory.intake.triage");
    const link = alert.querySelector("a");
    if (role === "pm") {
      expect(alert.textContent).toBe(
        "Ask a project owner to publish the recommended workflow in Project setup.",
      );
      expect(link).toBeNull();
    } else {
      const url = new URL(link!.href);
      expect(url.searchParams.get("section")).toBe("designer");
      expect(url.hash).toBe("#factory-default-workflow");
      expect(url.searchParams.get("factoryProject")).toBe(chat.projectId);
      expect(url.searchParams.get("env")).toBe(chat.environmentId);
      state.role = "pm";
      await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
      expect(screen.getByRole("alert").element().querySelector("a")).toBeNull();
      expect(screen.getByRole("alert").element().textContent).toContain("Ask a project owner");
      state.role = "owner";
      await screen.rerender(<FactoryIdeationSlot {...chat} defaultOpen />);
      expect(screen.getByRole("alert").element().querySelector("a")?.hash).toBe(
        "#factory-default-workflow",
      );
      expect(state.submit).toHaveBeenCalledTimes(1);
    }
    const child = {
      ...refusal,
      requiredWorkflowId: WorkflowDefId.make("checkout-child"),
      requiredWorkflowVersion: 3,
    };
    state.submit.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new FactoryIntakeError(child))),
    );
    await submit.click();
    expect(screen.getByRole("alert").element().textContent).toContain(
      "publish checkout-child · v3",
    );
    if (role === "owner") {
      expect(screen.getByRole("alert").element().querySelector("a")?.hash).toBe("");
    }
    await submit.click();
    expect(state.submit.mock.calls[2]?.[2]).toEqual(state.submit.mock.calls[0]?.[2]);
    expect(screen.getByTestId("approved-work-receipt").query()?.textContent).not.toContain(
      "wi:one",
    );
  },
);

it("moves an owner's receipt with the request's activity and keeps it through a refetch", async () => {
  prepare();
  state.step = 4;
  state.role = "owner";
  const view = () => <FactoryIdeationSlot {...chat} defaultOpen />;
  await using screen = await render(view());
  await screen.getByTestId("queue-approved-work").click();
  const {
    value: { workItem },
  } = await state.submit.mock.results[0]!.value;
  state.items = [workItem];
  const ticket = {
    workItemId: workItem.workItemId,
    projectId: chat.projectId,
    requestId: chat.requestId,
  };
  state.operations = [{ ...ticket, intake: "pending" }];
  await screen.rerender(view());
  const receipt = screen.getByTestId("approved-work-receipt");
  expect(receipt.element().textContent).toContain("Waiting for dispatch");
  expect(receipt.element().textContent).not.toContain("Ask a project owner");
  const activity = (cursor: number, turns: string[], useful: number) => ({
    projection: {
      cursor,
      activeTurns: Object.fromEntries(turns.map((turn) => [turn, { emitterId: "runner" }])),
      lastUseful: useful ? { seq: useful } : null,
      lastEvidence: null,
      lastDecision: null,
    },
  });
  state.activity = activity(1, [], 0);
  await screen.rerender(view());
  state.refresh.mockClear();
  state.activity = activity(2, ["attempt:build"], 2);
  await screen.rerender(view());
  await vi.waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(1));
  // A tool call inside the same turn is not a new state for the ticket.
  state.activity = activity(3, ["attempt:build"], 3);
  await screen.rerender(view());
  expect(state.refresh).toHaveBeenCalledTimes(1);
  state.checkingQueue = true;
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain("Waiting for dispatch");
  expect(receipt.element().textContent).not.toContain("Loading history");
  state.checkingQueue = false;
  state.operations = [{ ...ticket, intake: "dispatched", runId: "run:one", run: "running" }];
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain("Working on it");
  state.role = "pm";
  state.operations = [{ ...ticket, intake: "pending" }];
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain(
    "Ask a project owner to check Connections → Workers.",
  );
});

it("says why the server refused to start a build again", async () => {
  prepare();
  state.step = 4;
  state.role = "owner";
  const view = () => <FactoryIdeationSlot {...chat} defaultOpen />;
  await using screen = await render(view());
  await screen.getByTestId("queue-approved-work").click();
  const {
    value: { workItem },
  } = await state.submit.mock.results[0]!.value;
  state.items = [workItem];
  state.operations = [
    {
      workItemId: workItem.workItemId,
      projectId: chat.projectId,
      requestId: chat.requestId,
      intake: "failed",
      attempts: 5,
      restartable: "start",
    },
  ];
  await screen.rerender(view());
  const refusal = (reason: string, message: string) =>
    AsyncResult.failure(Cause.fail(new FactoryIntakeError({ reason, message } as never)));
  for (const [answer, text] of [
    [
      refusal("not_permitted", "Only a project owner can start this build again."),
      "Only a project owner can start this build again.",
    ],
    [
      refusal("store", "Intake storage or the audit log is unavailable. Nothing was restarted."),
      "Intake storage or the audit log is unavailable. Nothing was restarted.",
    ],
    [
      refusal(
        "invalid_input",
        "Only a build that failed to start, or whose run failed, can be started again.",
      ),
      "This build is no longer failed, so it was not started again. Someone may already have started it.",
    ],
    [
      refusal(
        "invalid_input",
        "This request already has a pull request; continue from the build review.",
      ),
      "This request already has a pull request; continue from the build review.",
    ],
    [refusal("not_found", 'Work item "wi:one" not found.'), "This build no longer exists."],
    [
      refusal("not_permitted", "Sign in with the configured identity provider to access Factory."),
      "Sign in with SSO to check your project access.",
    ],
  ] as const) {
    state.restart.mockReset().mockResolvedValue(answer);
    await screen.getByRole("button", { name: "Try starting again" }).click();
    await expect.element(screen.getByRole("alert").getByText(text, { exact: true })).toBeVisible();
  }
  // No answer at all: whether it restarted is unknown.
  state.restart.mockReset().mockRejectedValue(new Error("offline"));
  await screen.getByRole("button", { name: "Try starting again" }).click();
  await expect
    .element(screen.getByText("Check the build's latest state before trying again."))
    .toBeVisible();
});

it("lets an owner start a failed build again from the receipt, once per click", async () => {
  prepare();
  state.step = 4;
  state.role = "owner";
  state.restart.mockReset().mockResolvedValue(AsyncResult.success({}));
  const view = () => <FactoryIdeationSlot {...chat} defaultOpen />;
  await using screen = await render(view());
  await screen.getByTestId("queue-approved-work").click();
  const {
    value: { workItem },
  } = await state.submit.mock.results[0]!.value;
  state.items = [workItem];
  const ticket = {
    workItemId: workItem.workItemId,
    projectId: chat.projectId,
    requestId: chat.requestId,
  };
  const receipt = screen.getByTestId("approved-work-receipt");
  const again = screen.getByRole("button", { name: "Try starting again" });
  state.operations = [
    {
      ...ticket,
      intake: "failed",
      attempts: 5,
      startError: "Builder offline.",
      restartable: "start",
    },
  ];
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain("Build failed to start. Attempts: 5.");
  expect(receipt.element().textContent).toContain("Fix the cause, then start it again.");
  state.refresh.mockClear();
  await again.click();
  expect(state.restart).toHaveBeenCalledOnce();
  expect(state.restart.mock.calls[0]?.slice(1)).toEqual([
    chat.environmentId,
    { projectId: chat.projectId, workItemId: workItem.workItemId },
  ]);
  expect(state.refresh).toHaveBeenCalled();

  const failedRun = { ...ticket, intake: "dispatched", runId: "run:one", run: "failed" };
  state.operations = [{ ...failedRun, restartable: "run", buildNotice: "remote_unknown" }];
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain("Result unknown.");
  expect(again.query()).toBeNull();
  await screen.getByRole("button", { name: "Review restart" }).click();
  expect(state.restart).toHaveBeenCalledOnce();
  await expect
    .element(screen.getByRole("button", { name: "I checked. Start a new run" }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(state.restart).toHaveBeenCalledOnce();
  state.operations = [
    {
      ...failedRun,
      restartable: "run",
      runError:
        'Step "build" stopped: Factory has no price for the codex model "gpt-50", so it sent no turn and charged nothing. Ask the server administrator to choose a model with a known price, then start again. (code pricing_unknown)',
    },
  ];
  await screen.rerender(view());
  // The reason already says what to do next; the wrapper must not repeat it.
  expect(receipt.element().textContent).toContain(
    'Workflow failed · Reason: Factory has no price for the codex model "gpt-50", so it sent no turn and charged nothing. Ask the server administrator to choose a model with a known price, then start again.',
  );
  expect(receipt.element().textContent).not.toContain("Fix the cause");
  await expect
    .element(
      screen.getByText("Starts a new run of the same approved request. This may incur charges."),
    )
    .toBeVisible();
  await expect.element(again).toBeEnabled();

  // A stopped build says where the next one goes, since that computer gets the project's files.
  const stopped = "The build computer changed before this build started. Nothing was charged.";
  for (const [restartsOn, where] of [
    [null, "It will build on this server."],
    ["Workshop", "It will build on Workshop."],
  ] as const) {
    state.operations = [{ ...failedRun, restartable: "run", runError: stopped, restartsOn }];
    await screen.rerender(view());
    expect(receipt.element().textContent).toContain(stopped);
    await expect.element(screen.getByText(where)).toBeVisible();
  }

  state.operations = [
    {
      ...failedRun,
      restartable: "run",
      runError: 'Candidate finalization failed after step "build" (no_commit_advance): internal',
      builderNote: "<b>Conflicting checks</b>",
    },
  ];
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain("<b>Conflicting checks</b>");
  expect(receipt.element().textContent).toContain("Change the request");
  expect(receipt.element().textContent).not.toContain("no_commit_advance");
  await expect
    .element(screen.getByRole("button", { name: "Retry unchanged (paid build)" }))
    .toBeVisible();
  state.operations = [
    {
      ...failedRun,
      restartable: "run",
      runError: 'Candidate finalization failed after step "build" (no_commit_advance): internal',
    },
  ];
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain("The builder stopped without saving a change.");
  expect(receipt.element().textContent).not.toContain("Builder’s note:");
  state.operations = [{ ...failedRun, prNumber: 7, restartable: "pull_request" }];
  await screen.rerender(view());
  await expect
    .element(
      screen.getByText("This request already has a pull request; continue from the build review."),
    )
    .toBeVisible();
  expect(again.query()).toBeNull();

  // The server offers the action to owners only.
  state.role = "pm";
  state.operations = [failedRun];
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain("Workflow failed");
  expect(receipt.element().textContent).toContain("A project owner can start it again.");
  expect(receipt.element().textContent).not.toContain("before retrying");
  expect(again.query()).toBeNull();
  // A fresh install with no provider: the PM learns why and who can fix it, not a bare failure.
  state.readiness = { actorId: "alice", projectId: "alpha", defaultProvider: "unavailable" };
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain(
    "Workflow failed · Builds can't run until the server administrator sets up a model provider for this project. Then a project owner can start it again.",
  );
  expect(receipt.element().textContent).not.toContain("Check the failed step");
  state.readiness = undefined;
  state.operations = [{ ...failedRun, prNumber: 7 }];
  await screen.rerender(view());
  expect(receipt.element().textContent).not.toContain("can start it again");
  state.operations = [{ ...ticket, intake: "failed", attempts: 5 }];
  await screen.rerender(view());
  expect(receipt.element().textContent).toContain(
    "A project owner can see why on the project board and start it again.",
  );
  expect(again.query()).toBeNull();
});

it("opens the chat with an unsent first brief again from New request, until the chat is gone", async () => {
  prepare();
  const project = {
    ...OrchestrationProjectShell.make({
      id: chat.projectId,
      title: "Checkout",
      workspaceRoot: "/work/checkout",
      defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
      scripts: [],
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    }),
    environmentId: chat.environmentId,
  };
  const start = (actorId: string) => <StartFactoryRequest project={project} actorId={actorId} />;
  await using screen = await render(<FactoryIdeationSlot {...chat} defaultOpen />);
  await screen.getByTestId("factory-ideation-brief").fill("Half a sentence");
  try {
    state.openChat = chat.requestId;
    await screen.rerender(start("alice"));
    await screen.getByRole("button", { name: "New request" }).click();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.href).toBe("/local/chat#factory-plan-change"),
    );
    expect(state.create).not.toHaveBeenCalled();
    await screen.rerender(start("bob"));
    await screen.getByRole("button", { name: "New request" }).click();
    expect(state.create).toHaveBeenCalledTimes(1);
    state.openChat = null;
    await screen.rerender(start("alice"));
    await screen.getByRole("button", { name: "New request" }).click();
    expect(state.create).toHaveBeenCalledTimes(2);
  } finally {
    state.openChat = null;
  }
});

it("directs a PM with an excluded chat to New request in the same project", async () => {
  prepare();
  state.step = 4;
  const refusal = { reason: "not_permitted", excludedChat: true, message: "Unavailable" } as const;
  state.submit.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new FactoryIntakeError(refusal))),
  );
  await using screen = await render(<FactoryIdeationSlot {...chat} defaultOpen />);
  await screen.getByTestId("queue-approved-work").click();
  const alert = screen.getByRole("alert");
  expect(alert.element().textContent).toContain(
    "This chat was created while Factory was stopped, so it can never be queued. Copy your approved brief, then start a new request.",
  );
  const link = alert.getByRole("link", { name: "New request" }).element();
  const url = new URL(link.getAttribute("href")!, window.location.href);
  expect(url.hash).toBe("#factory-new-request");
  expect(url.searchParams.get("section")).toBe("board");
  expect(url.searchParams.get("factoryProject")).toBe(chat.projectId);
  expect(url.searchParams.get("env")).toBe(chat.environmentId);
  expect(state.create).not.toHaveBeenCalled();
});

it.each(["ios", "android"] as const)(
  "shows the %s mobile verifier fix before approval and on refusal",
  async (platform) => {
    prepare();
    const label = platform === "ios" ? "iOS" : "Android";
    const view = (value: React.ContextType<typeof Verifier> = "server") => (
      <Verifier value={value}>
        <FactoryIdeationSlot {...chat} defaultOpen />
      </Verifier>
    );
    await using screen = await render(view());
    await screen.getByRole("radio", { name: label }).click();
    const check = (reason: string) => {
      const link = screen.container.querySelector<HTMLAnchorElement>(
        `a[href*="#factory-${platform}-verifier"]`,
      );
      expect(link?.parentElement?.textContent).toContain(label);
      expect(link?.parentElement?.textContent).toContain(reason);
      expect(new URL(link!.href).searchParams.get("factoryProject")).toBe(chat.projectId);
      expect(screen.container.querySelector('a[href*="#factory-web-verifier"]')).toBeNull();
    };
    check("server administrator");
    state.platform = platform;
    state.step = 3;
    await screen.rerender(view("invalid"));
    check("factory.verifier." + platform);
    state.refresh.mockClear();
    const refresh = screen.getByRole("button", { name: "Refresh", exact: true });
    expect(refresh.query()).not.toBeNull();
    await refresh.click();
    expect(state.refresh).toHaveBeenCalledOnce();
    expect(state.advance).not.toHaveBeenCalled();
    expect(state.submit).not.toHaveBeenCalled();
    await screen.rerender(view(null));
    expect(screen.container.querySelector('a[href*="-verifier"]')).toBeNull();
    expect(refresh.query()).toBeNull();
    await screen.rerender(view("loading"));
    expect(screen.container.textContent).toContain(label + " · Loading…");
    await screen.rerender(view("offline"));
    check("Status unavailable");
    state.refresh.mockClear();
    await screen.getByRole("button", { name: "Refresh", exact: true }).click();
    expect(state.refresh).toHaveBeenCalledOnce();
    expect(state.submit).not.toHaveBeenCalled();
    state.step = 4;
    state.submit.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new FactoryIntakeError({
            reason: "plugin_disabled",
            mobileVerifierPlatform: platform,
            mobileVerifierHold: "server",
            message: "disabled",
          }),
        ),
      ),
    );
    await screen.rerender(view());
    const guidance = screen.getByRole("link", { name: label + " · Project setup" });
    expect(guidance.query()).not.toBeNull();
    expect(guidance.element()).toBeVisible();
    await screen.getByTestId("queue-approved-work").click();
    check("server administrator");
    expect(screen.container.querySelectorAll('a[href*="-verifier"]')).toHaveLength(1);
    await screen.getByTestId("queue-approved-work").click();
    expect(state.submit.mock.calls[1]?.[2]).toEqual(state.submit.mock.calls[0]?.[2]);
    expect(screen.getByTestId("approved-work-receipt").query()?.textContent).not.toContain(
      "wi:one",
    );
    expect(guidance.query()).toBeNull();
  },
);

it("links a refused approved request to this project's web verifier and retains the same retry", async () => {
  prepare();
  state.step = 4;
  const refusal = {
    reason: "invalid_input" as const,
    webVerifierHold: "disabled" as const,
    message: "Web setup unavailable",
  };
  state.submit.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new FactoryIntakeError(refusal))),
  );
  await using screen = await render(<FactoryIdeationSlot {...chat} defaultOpen />);
  const submit = screen.getByTestId("queue-approved-work");
  await submit.click();
  const alert = screen.getByRole("alert").element();
  expect(alert.textContent).toContain("Ask a project owner to enable the browser check");
  const url = new URL(alert.querySelector("a")!.href);
  expect(url.hash).toBe("#factory-web-verifier");
  expect(url.searchParams.get("factoryProject")).toBe(chat.projectId);
  expect(url.searchParams.get("env")).toBe(chat.environmentId);
  await submit.click();
  expect(state.submit.mock.calls[1]?.[2]).toEqual(state.submit.mock.calls[0]?.[2]);
  expect(screen.getByTestId("approved-work-receipt").query()?.textContent).not.toContain("wi:one");
});

it("checks personal submission access before offering either queue path", async () => {
  prepare();
  state.step = 4;
  state.access = "role_required";
  await using screen = await render(
    <>
      <FactoryIdeationSlot {...chat} defaultOpen />
      <FactoryC2Slot {...chat} />
    </>,
  );
  expect(screen.container.textContent).toContain(
    "Ask a project owner for permission to submit work",
  );
  expect(screen.getByTestId("queue-approved-work").query()).toBeNull();
  const location = new URL(
    screen.getByRole("link", { name: "Project setup" }).element().getAttribute("href")!,
    window.location.href,
  );
  expect(location.hash).toBe("#factory-submit-access");
  expect(location.searchParams.get("factoryProject")).toBe(chat.projectId);
  expect(location.searchParams.get("env")).toBe(chat.environmentId);
  await screen.getByTestId("factory-start-intake").click();
  expect(screen.getByTestId("manual-use-brief").query()).toBeNull();
  expect(state.submit).not.toHaveBeenCalled();
});

it("queues a long approved brief in one action without changing the approved criteria", async () => {
  prepare();
  state.step = 4;
  state.observations = Array.from(
    { length: 32 },
    (_, i) => `Welcome back is visible to returning customers in region ${i} after signing in`,
  );
  await using screen = await render(<FactoryIdeationSlot {...chat} defaultOpen />);
  await screen.getByTestId("queue-approved-work").click();
  expect(state.submit).toHaveBeenCalledTimes(1);
  const submission = state.submit.mock.calls[0]![2];
  expect(submission.clientSubmissionId).toMatch(/^brief-v1:0:a{64}:approved:ideation:chat$/);
  expect(submission.summary.length).toBeLessThanOrEqual(2048);
  expect(submission.summary).toContain("Welcome back");
  expect(submission.summary).toMatch(/\.\.\.$/);
  expect(screen.container.textContent).toContain(state.observations[31]);
  expect(screen.getByTestId("approved-work-receipt").query()?.textContent).not.toContain("wi:one");
});

it("keeps long session IDs distinct and retryable within the server's intake limit", async () => {
  prepare();
  state.step = 4;
  const prefix = "ideation:" + "a".repeat(240);
  state.sessionId = prefix + "1";
  state.submit.mockRejectedValueOnce(new Error("Disconnected"));
  const view = () => <FactoryIdeationSlot {...chat} defaultOpen />;
  await using first = await render(view());
  await first.getByTestId("queue-approved-work").click();
  const original = state.submit.mock.calls[0]![2];
  expect(original.clientSubmissionId.length).toBeLessThanOrEqual(256);
  expect(original.clientSubmissionId).toMatch(/^brief-v1:0:a{64}:/);
  await first.unmount();
  await using screen = await render(view());
  await screen.getByTestId("queue-approved-work").click();
  expect(state.submit.mock.calls[1]![2]).toEqual(original);
  state.sessionId = prefix + "2";
  await screen.rerender(view());
  await screen.getByTestId("queue-approved-work").click();
  const next = state.submit.mock.calls[2]![2].clientSubmissionId;
  expect(next.length).toBeLessThanOrEqual(256);
  expect(next).not.toBe(original.clientSubmissionId);
});

it("retries the same approved revision after a lost reply and drops the receipt on revision", async () => {
  prepare();
  state.step = 4;
  state.submit.mockRejectedValueOnce(new Error("Disconnected"));
  const view = () => <FactoryIdeationSlot {...chat} defaultOpen />;
  await using first = await render(view());
  const submit = first.getByTestId("queue-approved-work");
  expect(submit.query()).not.toBeNull();
  await submit.click();
  expect(first.container.textContent).toContain("we couldn't confirm it was queued");
  expect(first.container.textContent).not.toMatch(/unknown/i);
  // Nothing here can be edited and there is no queue view, so name the safe retry instead.
  expect(first.container.textContent).toContain(
    "Pressing Queue this work again is safe: it never queues it twice.",
  );
  expect(first.container.textContent).not.toContain("Edits start a new submission");
  await first.unmount();
  state.queueError = true;
  await using screen = await render(view());
  expect(screen.container.textContent).toContain("Status unavailable");
  expect(screen.container.textContent).toContain("Queuing again never adds a second work item.");
  expect(screen.getByTestId("refresh-approved-work").query()).not.toBeNull();
  state.queueError = false;
  await screen.rerender(view());
  await screen.getByTestId("queue-approved-work").click();
  expect(state.submit.mock.calls[1]?.[2]).toEqual(state.submit.mock.calls[0]?.[2]);
  expect(screen.container.textContent).toContain(
    "Already queued. This matches an earlier submission.",
  );
  expect(screen.getByTestId("queue-approved-work").query()).toBeNull();
  state.revision++;
  state.step = 1;
  await screen.rerender(view());
  expect(screen.getByTestId("queue-approved-work").query()).toBeNull();
  expect(screen.container.textContent).not.toContain("Already queued");
  state.step = 4;
  await screen.rerender(view());
  await screen.getByTestId("queue-approved-work").click();
  expect(state.submit.mock.calls[2]?.[2].clientSubmissionId).toMatch(/^brief-v1:1:a{64}:/);
});
