import "../../index.css";
import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { FACTORY_EXECUTION_WS_METHODS } from "@t3tools/contracts/factoryExecution";
import {
  type FactoryInboxChange,
  FACTORY_INBOX_WS_METHODS,
  type FactoryNeedsYou,
} from "@t3tools/contracts/factoryInbox";
import { FACTORY_INTAKE_WS_METHODS, WorkItemId } from "@t3tools/contracts/factoryIntake";
import { FACTORY_ROLES_WS_METHODS, FactoryRolesError } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { AnyRouter } from "@tanstack/react-router";
import type * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { factoryIntakeEnvironment } from "../intake/intakeRpc";
import { factoryExecutionEnvironment } from "../execution/executionRpc";
import { createWorkItemsQuery } from "./inboxRpc";
import { InboxNavigationCount } from "./InboxBadge";
import { factoryInboxTitleAtom } from "./inboxTitle";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { NeedsYouInbox } from "./NeedsYouInbox";
import { chatListShownAtom } from "./waitingChats";
import { startWaitNotifications } from "./waitNotifications";
import { toastManager } from "../../components/ui/toast";
import { environmentSummaries } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";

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

const principal = (actor: string) => ({
  actorId: SteeringAuthorId.make(actor),
  displayName: TrimmedNonEmptyString.make(actor),
  rolesByProject: {},
  globalOperator: false,
});

const t0 = 1_765_540_800_000;

const waiting = (id: string, projectId: ProjectId, sinceMs: number, owner: string) => {
  const requestId = FactoryRequestId.make(`req-${id}`);
  const item = {
    workItemId: WorkItemId.make(id),
    projectId,
    source: TrimmedNonEmptyString.make("manual"),
    incidentKey: TrimmedNonEmptyString.make(id),
    occurrenceKey: TrimmedNonEmptyString.make(`${id}:1`),
    trigger: "first_seen",
    idempotencyKey: TrimmedNonEmptyString.make(`${projectId}/manual/${id}`),
    redactedSummary: `[web] Summary ${id}: Shows it`,
    name: `Summary ${id}`,
    sourceRecordUrl: null,
    externalPayloadRef: {
      digestSha256: Sha256Hex.make("c".repeat(64)),
      redactedFieldCount: NonNegativeInt.make(0),
      vendorEventId: TrimmedNonEmptyString.make(`evt-${id}`),
    },
    severity: "high",
    firstSeenAtMs: NonNegativeInt.make(sinceMs),
    lastSeenAtMs: NonNegativeInt.make(sinceMs),
    occurrenceCount: PositiveInt.make(1),
    workflowRunId: null,
    requestId,
    createdAtMs: NonNegativeInt.make(sinceMs),
    updatedAtMs: NonNegativeInt.make(sinceMs),
  };
  const operation = {
    workItemId: item.workItemId,
    projectId,
    requestId,
    chatId: requestId,
    workflow: "triage",
    runId: null,
    currentNode: null,
    attempts: NonNegativeInt.make(0),
    settlementRevision: NonNegativeInt.make(0),
    run: null as string | null,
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
    intake: "pending",
    needsYou: {
      kind: "blocked",
      sinceMs,
      also: [],
      owner,
      sla: {
        state: "due_soon",
        ageMs: 12 * 60_000,
        dueAtMs: sinceMs + 30 * 60_000,
        changesAtMs: sinceMs + 30 * 60_000,
      },
    } as FactoryNeedsYou,
  };
  return { item, operation };
};

it("keeps one change subscription while the opening view remounts", async () => {
  using _environment = installFakeEnvironment([]);
  using _timers = fakeTimers();
  using stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  const changes = vi.fn(() => Stream.never);
  using _changes = answerRpc(FACTORY_INBOX_WS_METHODS.subscribeChanges, changes);
  const reads = vi.fn(() => Effect.succeed({ workItems: [], operations: [] }));
  using _list = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, reads);
  const query = createWorkItemsQuery("remount")({
    environmentId: ENVIRONMENT_ID,
    input: { projectId: ProjectId.make("remount"), includeOperations: true },
  });
  const close = registry.mount(query);
  await vi.waitFor(() => expect(changes).toHaveBeenCalledOnce());
  close();
  await act(() => vi.advanceTimersByTimeAsync(1));
  const release = registry.mount(query);
  try {
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(changes).toHaveBeenCalledOnce();
    expect(reads).toHaveBeenCalledOnce();
  } finally {
    release();
  }
});

it("refreshes the Board, chat and unfinished proof on the same tick, then leaves final proof alone", async () => {
  using _environment = installFakeEnvironment([]);
  using _timers = fakeTimers();
  using stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  const subscribers: Array<Queue.Queue<{ readonly serverNow: number }, Cause.Done>> = [];
  using _changes = answerRpc(FACTORY_INBOX_WS_METHODS.subscribeChanges, () =>
    Stream.callback<{ readonly serverNow: number }>((queue) =>
      Effect.sync(() => subscribers.push(queue)),
    ),
  );
  const notify = (serverNow: number) =>
    act(() => {
      expect(subscribers).toHaveLength(1);
      for (const queue of subscribers) Queue.offerUnsafe(queue, { serverNow });
    });
  const reads = vi.fn(() => Effect.succeed({ workItems: [], operations: [] }));
  using _list = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, reads);
  let status = "running";
  const proof = vi.fn(() => Effect.succeed({ verification: { status, detail: null } }));
  using _manifest = answerRpc(FACTORY_EXECUTION_WS_METHODS.getCandidateManifest, proof);
  const target = {
    environmentId: ENVIRONMENT_ID,
    input: { projectId: ProjectId.make("tick"), includeOperations: true },
  };
  const release = [
    registry.mount(createWorkItemsQuery("test-board")(target)),
    registry.mount(
      factoryIntakeEnvironment.listWorkItems({
        environmentId: ENVIRONMENT_ID,
        input: { ...target.input, requestId: FactoryRequestId.make("tick") },
      }),
    ),
    registry.mount(
      factoryExecutionEnvironment.getCandidateManifest({
        environmentId: ENVIRONMENT_ID,
        input: { correlationId: "tick" },
      }),
    ),
  ];
  try {
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    expect(proof).toHaveBeenCalledOnce();
    status = "verified";
    await notify(t0);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(4));
    expect(proof).toHaveBeenCalledTimes(2);
    await notify(t0 + 500);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(6));
    expect(proof).toHaveBeenCalledTimes(2);
  } finally {
    release.forEach((close) => close());
  }
});

it("coalesces matching pushes while a request loads and catches up on resubscribe", async () => {
  using _environment = installFakeEnvironment([]);
  using _timers = fakeTimers();
  using stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  const projectId = ProjectId.make("burst");
  const requestId = FactoryRequestId.make("open");
  let ticks: Queue.Queue<FactoryInboxChange, Cause.Done>;
  using _changes = answerRpc(FACTORY_INBOX_WS_METHODS.subscribeChanges, () =>
    Stream.callback<FactoryInboxChange>((queue) =>
      Effect.sync(() => {
        ticks = queue;
      }),
    ),
  );
  const blocked = Promise.withResolvers<void>();
  const reads = vi.fn(() => Effect.succeed({ workItems: [], operations: [] }));
  reads.mockImplementationOnce(() =>
    Effect.promise(() => blocked.promise).pipe(Effect.as({ workItems: [], operations: [] })),
  );
  using _list = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, reads);
  const query = createWorkItemsQuery("burst")({
    environmentId: ENVIRONMENT_ID,
    input: { projectId, requestId },
  });
  stack.defer(registry.mount(query));
  await vi.waitFor(() => expect(reads).toHaveBeenCalledOnce());
  const push = (serverNow: number, id?: FactoryRequestId) =>
    act(() => {
      Queue.offerUnsafe(ticks, {
        serverNow,
        ...(id ? { changes: [{ projectId, requestId: id }] } : {}),
      });
    });
  await push(1, requestId);
  await push(2, requestId);
  await push(3, requestId);
  expect(reads).toHaveBeenCalledOnce();
  blocked.resolve();
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
  await push(4, FactoryRequestId.make("other"));
  expect(reads).toHaveBeenCalledTimes(2);
  await push(5);
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
});

it("follows the build ahead only while a request waits behind it, one read per burst", async () => {
  using _environment = installFakeEnvironment([]);
  using _timers = fakeTimers();
  using stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  const projectId = ProjectId.make("behind");
  const requestId = FactoryRequestId.make("open");
  let ticks: Queue.Queue<FactoryInboxChange, Cause.Done>;
  using _changes = answerRpc(FACTORY_INBOX_WS_METHODS.subscribeChanges, () =>
    Stream.callback<FactoryInboxChange>((queue) =>
      Effect.sync(() => {
        ticks = queue;
      }),
    ),
  );
  const { item, operation } = waiting("open", projectId, t0, "amy");
  const answer = (queueWait?: { building: string }) => ({
    workItems: [item],
    operations: [{ ...operation, ...(queueWait ? { queueWait } : {}) }],
  });
  const blocked = Promise.withResolvers<void>();
  const reads = vi.fn(() => Effect.succeed(answer()));
  reads.mockImplementationOnce(() => Effect.succeed(answer({ building: "Blue sky" })));
  reads.mockImplementationOnce(() =>
    Effect.promise(() => blocked.promise).pipe(Effect.as(answer({ building: "Blue sky" }))),
  );
  using _list = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, reads);
  const query = createWorkItemsQuery("behind")({
    environmentId: ENVIRONMENT_ID,
    input: { projectId, requestId, includeOperations: true },
  });
  stack.defer(registry.mount(query));
  await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(query))).toBe(true));
  let serverNow = 0;
  const pushAhead = (project = projectId) =>
    act(() => {
      Queue.offerUnsafe(ticks, {
        serverNow: ++serverNow,
        changes: [{ projectId: project, requestId: FactoryRequestId.make("ahead") }],
      });
    });
  await pushAhead(ProjectId.make("elsewhere"));
  expect(reads).toHaveBeenCalledOnce();
  await pushAhead();
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
  for (let tick = 0; tick < 5; tick++) await pushAhead();
  expect(reads).toHaveBeenCalledTimes(2);
  blocked.resolve();
  // The five ticks share one read, which finds that the request no longer waits.
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(registry.get(query).waiting).toBe(false));
  await pushAhead();
  await pushAhead();
  expect(reads).toHaveBeenCalledTimes(3);
});

it("puts the oldest blocked request first and clears it on every client after one commit", async () => {
  using _environment = installFakeEnvironment([]);
  const newer = waiting("a-newer", ProjectId.make("alpha"), t0 + 5 * 60_000, "amy");
  // Amy is in quiet hours: her row stays, shown as held, and is not counted as an alert.
  const asleep = { ...newer.operation.needsYou, heldUntilMs: t0 + 8 * 3_600_000 };
  newer.operation = { ...newer.operation, needsYou: asleep };
  const oldest = waiting("b-oldest", ProjectId.make("beta"), t0, "ben");
  oldest.operation.needsYou = { ...oldest.operation.needsYou, kind: "approval" };
  let resolved = false;
  let unavailable = false;
  const listed: string[] = [];
  using _list = answerRpc(
    FACTORY_INTAKE_WS_METHODS.listWorkItems,
    (input: { readonly inboxActorId?: string }) => {
      listed.push(input.inboxActorId ?? "project");
      if (unavailable) return Effect.fail({ _tag: "Unavailable" } as const);
      const open = resolved ? [newer] : [newer, oldest];
      return Effect.succeed({
        workItems: open.map((row) => row.item),
        operations: open.map((row) => row.operation),
      });
    },
  );
  const subscribers: Array<Queue.Queue<{ readonly serverNow: number }, Cause.Done>> = [];
  using _changes = answerRpc(FACTORY_INBOX_WS_METHODS.subscribeChanges, () =>
    Stream.callback<{ readonly serverNow: number }>((queue) =>
      Effect.sync(() => subscribers.push(queue)),
    ),
  );
  // Time stands still, so the 10-second poll never fires: only the commit tick can clear a row.
  using _timers = fakeTimers();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <nav>
        <InboxNavigationCount
          environmentId={ENVIRONMENT_ID}
          principal={principal("ben")}
          workspace
        />
      </nav>
      {["amy", "ben"].map((actor) => (
        <NeedsYouInbox
          key={actor}
          principal={principal(actor)}
          environmentId={ENVIRONMENT_ID}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />
      ))}
    </AppAtomRegistryProvider>,
  );
  const inboxes = screen.getByTestId("needs-you-inbox");
  const rowIds = (inbox: typeof inboxes) =>
    Array.from(inbox.element().querySelectorAll("[data-testid^='needs-you-']"), (row) =>
      row.getAttribute("data-testid"),
    );
  await vi.waitFor(() => {
    expect(rowIds(inboxes.first())).toEqual(["needs-you-b-oldest", "needs-you-a-newer"]);
    expect(rowIds(inboxes.last())).toEqual(["needs-you-b-oldest", "needs-you-a-newer"]);
    expect(subscribers.length).toBeGreaterThan(0);
  });
  const text = (locator: typeof inboxes) => locator.element().textContent ?? "";
  await expect
    .element(inboxes.first().getByTestId("needs-you-b-oldest").getByText("Waiting 12m"))
    .toHaveAttribute("data-slot", "badge");
  // Each reader sees whether the wait is theirs.
  expect(text(inboxes.last().getByTestId("needs-you-b-oldest"))).toContain("Waiting on you");
  expect(text(inboxes.first().getByTestId("needs-you-b-oldest"))).not.toContain("Waiting on you");
  expect(text(inboxes.first().getByTestId("needs-you-b-oldest"))).not.toContain("Held");
  expect(text(inboxes.first().getByTestId("needs-you-a-newer"))).toContain("Held · Quiet hours");
  expect(text(inboxes.first())).toContain("Open chat to review the build and approve it.");
  expect(text(inboxes.first())).toContain("1 Held · Oldest first");
  expect(text(inboxes.last())).toContain("1 request needs you");

  const navigation = screen.getByRole("navigation");
  expect(text(navigation)).toContain("1 request needs you");
  expect(appAtomRegistry.get(factoryInboxTitleAtom)).toBe("1 request needs you");
  expect(listed.filter((actor) => actor === "ben")).toHaveLength(1);

  resolved = true;
  const before = listed.length;
  await act(() => {
    for (const queue of subscribers) Queue.offerUnsafe(queue, { serverNow: t0 + 13 * 60_000 });
  });
  await vi.waitFor(() => {
    expect(rowIds(inboxes.first())).toEqual(["needs-you-a-newer"]);
    expect(rowIds(inboxes.last())).toEqual(["needs-you-a-newer"]);
  });
  expect(text(inboxes.last())).not.toContain("request needs you");
  expect(text(inboxes.first())).not.toContain("Open chat to review the build and approve it.");
  expect(text(inboxes.first())).not.toContain("Oldest first");
  expect(text(inboxes.first())).toContain("1 request needs you");
  expect(text(navigation)).toBe("");
  expect(appAtomRegistry.get(factoryInboxTitleAtom)).toBeNull();
  expect(listed.length).toBeGreaterThanOrEqual(before + 2);

  unavailable = true;
  await act(() => {
    for (const queue of subscribers) Queue.offerUnsafe(queue, { serverNow: t0 + 14 * 60_000 });
  });
  await expect.element(inboxes.first().getByText("Status unavailable")).toBeVisible();
  expect(text(inboxes.first())).not.toContain("request needs you");
});

it("says when more requests are waiting than one page lists, and only then", async () => {
  using _environment = installFakeEnvironment([]);
  // Waiting requests are listed first, so only more than a page of waits can leave one out.
  const allWaiting = Array.from({ length: 201 }, (_, index) =>
    waiting(`w-${index}`, ProjectId.make("alpha"), t0 + index, "cat"),
  );
  const oneWaiting = Array.from({ length: 201 }, (_, index) => {
    const row = waiting(`q-${index}`, ProjectId.make("alpha"), t0 + index, "dan");
    if (index === 0) return row;
    const { needsYou: _quiet, ...quiet } = row.operation;
    return { ...row, operation: quiet };
  });
  using _list = answerRpc(
    FACTORY_INTAKE_WS_METHODS.listWorkItems,
    (input: { readonly inboxActorId?: string }) => {
      const rows = input.inboxActorId === "cat" ? allWaiting : oneWaiting;
      return Effect.succeed({
        workItems: rows.map((row) => row.item),
        operations: rows.map((row) => row.operation),
      });
    },
  );
  await using screen = await render(
    <AppAtomRegistryProvider>
      {["cat", "dan"].map((actor) => (
        <NeedsYouInbox
          key={actor}
          principal={principal(actor)}
          environmentId={ENVIRONMENT_ID}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />
      ))}
    </AppAtomRegistryProvider>,
  );
  const inboxes = screen.getByTestId("needs-you-inbox");
  await expect.element(inboxes.first().getByText("99+")).toBeVisible();
  expect(inboxes.first().element().textContent).toContain("At least 201 requests need you");
  await expect.element(inboxes.last().getByText("1+")).toBeVisible();
  expect(inboxes.last().element().textContent).toContain("At least 1 request needs you");
  const note = "More than 200 requests are waiting. Some are not listed.";
  await expect.element(inboxes.first().getByText(note)).toBeVisible();
  await expect.element(inboxes.last().getByTestId("needs-you-q-0")).toBeVisible();
  expect(inboxes.last().element().textContent).not.toContain(note);
  // Board states other than waits are not read past the page, and the inbox says so.
  await expect.element(inboxes.last().getByText(pastPage)).toBeVisible();
});

const pastPage = "More than 200 open requests. Blocked builds past the first 200 are not listed.";

it("lists a builder's question with the way to answer it", async () => {
  using _environment = installFakeEnvironment([]);
  const asked = waiting("asked", ProjectId.make("alpha"), t0, "ivy");
  const operation = {
    ...asked.operation,
    intake: "claimed",
    run: "running",
    question: { threadId: "builder", askedAtMs: t0, answerByMs: t0 + 60_000 },
    needsYou: { ...asked.operation.needsYou, kind: "status", reason: "running" },
  };
  using _list = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, () =>
    Effect.succeed({ workItems: [asked.item], operations: [operation] }),
  );
  await using screen = await render(
    <AppAtomRegistryProvider>
      <NeedsYouInbox
        principal={principal("ivy")}
        environmentId={ENVIRONMENT_ID}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    </AppAtomRegistryProvider>,
  );
  const row = screen.getByTestId("needs-you-asked");
  await expect.element(row.getByText("The builder has a question")).toBeVisible();
  const deadline = row.getByText(/^Answer by .*\. After that, this build stops if/);
  await expect.element(deadline).toBeVisible();
  // The deadline is what counts, so the time already waited does not compete with it.
  expect(deadline.element()).toHaveClass("text-warning-foreground", "font-medium");
  expect(row.element().textContent).toContain("Waiting 12m");
  expect(row.element().querySelector("[data-slot=badge]")).toBeNull();
  expect(row.getByRole("link", { name: "Answer" }).element().getAttribute("href")).toBe(
    `/${ENVIRONMENT_ID}/builder`,
  );
});

it("says what to do about a spending limit and a failed build", async () => {
  using _environment = installFakeEnvironment([]);
  const alpha = ProjectId.make("alpha");
  const held = waiting("held", alpha, t0, "kim");
  const capped = {
    ...held.operation,
    budgetHold: "max_cost_usd",
    budgetHoldScope: "project",
    needsYou: { ...held.operation.needsYou, kind: "budget" },
  };
  const member = waiting("member", alpha, t0 + 1, "kim");
  const broken = waiting("broken", alpha, t0 + 2, "kim");
  const failed = {
    ...broken.operation,
    intake: "dispatched",
    run: "failed",
    restartable: "run",
    runError: 'Step "build" stopped: The builder ran out of time. (code timed_out)',
    needsYou: { ...broken.operation.needsYou, kind: "status", reason: "failed" },
  };
  using _list = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, () =>
    Effect.succeed({
      workItems: [held.item, member.item, broken.item],
      operations: [
        capped,
        { ...capped, ...member.item, chatId: member.item.requestId, budgetHoldScope: "member" },
        failed,
      ],
    }),
  );
  const openChat = vi.fn();
  await using screen = await render(
    <AppAtomRegistryProvider>
      {(["operator", "pm"] as const).map((role) => (
        <NeedsYouInbox
          key={role}
          principal={{ ...principal(`kim-${role}`), rolesByProject: { [alpha]: [role] } }}
          environmentId={ENVIRONMENT_ID}
          onInspect={vi.fn()}
          onOpenChat={openChat}
        />
      ))}
    </AppAtomRegistryProvider>,
  );
  const [canRaise, cannot] = [0, 1].map((index) =>
    screen.getByTestId("needs-you-inbox").nth(index),
  ) as [ReturnType<typeof screen.getByTestId>, ReturnType<typeof screen.getByTestId>];
  const row = canRaise.getByTestId("needs-you-held");
  await expect.element(row.getByText("Project spending limit reached")).toBeVisible();
  await expect
    .element(
      row.getByText(
        "A project owner or operator can raise the limit above what has been used. The build then goes ahead by itself, usually within a minute.",
      ),
    )
    .toBeVisible();
  const budgets = { name: "Budgets & Outcomes" };
  await userEvent.click(row.getByRole("button", budgets));
  expect(openChat).toHaveBeenLastCalledWith("req-held", alpha, "factory-budgets");
  await expect.element(cannot.getByText("Project spending limit reached")).toBeVisible();
  // A person's own limit is not set there, and other roles cannot raise either.
  expect(canRaise.getByRole("button", budgets).all()).toHaveLength(1);
  expect(cannot.getByRole("button", budgets).all()).toHaveLength(0);
  await expect
    .element(
      canRaise
        .getByTestId("needs-you-broken")
        .getByText("Reason: The builder ran out of time.", { exact: true }),
    )
    .toBeVisible();
});

it("runs a waiting check again once per offer and shows each answer without a reload", async () => {
  using _environment = installFakeEnvironment([]);
  // Its own registry: the app's keeps the change stream an earlier test opened.
  using stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  const alpha = ProjectId.make("alpha");
  const paused = waiting("paused", alpha, t0, "olga");
  const pause = {
    runId: "run",
    nodeId: "check",
    check: "lint",
    waiting: true,
    presses: 2,
    pressesLeft: 8,
    endsAtMs: t0,
    hostName: "Studio",
    reason: "check_tool_missing",
    program: "pnpm",
    approvalWaiting: true,
    canRerun: true,
  };
  let checkPause = pause;
  using _list = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, () =>
    Effect.succeed({
      workItems: [paused.item],
      operations: [
        {
          ...paused.operation,
          intake: "dispatched",
          run: "running",
          checkPause,
          needsYou: { ...paused.operation.needsYou, kind: "status", reason: "paused" },
        },
      ],
    }),
  );
  const answers = vi
    .fn<(input: unknown) => Effect.Effect<{ readonly refused?: string }>>()
    .mockReturnValueOnce(Effect.succeed({ refused: "frozen" }))
    .mockReturnValueOnce(Effect.succeed({}));
  let ticks!: Queue.Enqueue<FactoryInboxChange>;
  using _changes = answerRpc(FACTORY_INBOX_WS_METHODS.subscribeChanges, () =>
    Stream.callback<FactoryInboxChange>((queue) =>
      Effect.sync(() => {
        ticks = queue;
      }),
    ),
  );
  const serverSends = (next: typeof checkPause) =>
    act(() => {
      checkPause = next;
      Queue.offerUnsafe(ticks, {
        serverNow: next.presses,
        changes: [{ projectId: alpha, requestId: paused.item.requestId }],
      });
    });
  using _rerun = answerRpc(FACTORY_EXECUTION_WS_METHODS.rerunWorkerCheck, answers);
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <NeedsYouInbox
        principal={principal("olga")}
        environmentId={ENVIRONMENT_ID}
        onInspect={vi.fn()}
        onOpenChat={vi.fn()}
      />
    </RegistryContext.Provider>,
  );
  const row = screen.getByTestId("needs-you-paused");
  await expect.element(row.getByText("Check couldn’t run", { exact: true })).toBeVisible();
  await expect
    .element(row.getByText(/could not run on Studio, so it has not checked your code.*“pnpm”/))
    .toBeVisible();
  await expect.element(row.getByText(/There is nothing to approve yet\./)).toBeVisible();
  const button = row.getByRole("button", { name: "Run the check again" });
  await userEvent.click(button);
  await expect
    .element(row.getByRole("alert"))
    .toMatchTextContent(/^Factory is frozen, so nothing was started\./);
  await expect.element(button).toBeEnabled();

  await userEvent.click(button);
  expect(answers.mock.calls.map(([input]) => input)).toEqual(
    Array.from({ length: 2 }, () => ({ runId: "run", nodeId: "check", presses: 2 })),
  );
  // The offer was taken. The list still shows the old one until the server sends the next.
  await expect.element(button).toBeDisabled();
  expect(row.getByRole("alert").query()).toBeNull();
  await serverSends({ ...pause, waiting: false, presses: 3, pressesLeft: 7 });
  await expect.element(button).not.toBeInTheDocument();
  await serverSends({ ...pause, presses: 3, pressesLeft: 7 });
  await expect.element(button).toBeEnabled();
  await serverSends({ ...pause, presses: 3, pressesLeft: 7, canRerun: false });
  await expect.element(button).not.toBeInTheDocument();
  await expect
    .element(row.getByText(/A project owner can fix this and run the check again/))
    .toBeVisible();
});

it("names a blocked build in the board's words, and is empty only when every request was read", async () => {
  using _environment = installFakeEnvironment([]);
  const status = (
    reason: FactoryNeedsYou["reason"],
    role: FactoryNeedsYou["role"],
  ): FactoryNeedsYou => ({
    kind: "status",
    sinceMs: t0,
    also: [],
    owner: null,
    sla: { state: "due_soon", ageMs: 12 * 60_000, dueAtMs: null, changesAtMs: null },
    ...(reason ? { reason } : {}),
    ...(role ? { role } : {}),
  });
  const failed = waiting("failed", ProjectId.make("alpha"), t0, "amy");
  failed.operation = {
    ...failed.operation,
    run: "failed",
    needsYou: status("failed", "project_manager"),
  };
  const quiet = (count: number, prefix: string) =>
    Array.from({ length: count }, (_, index) => {
      const row = waiting(`${prefix}-${index}`, ProjectId.make("alpha"), t0 + index, "dan");
      return { ...row, operation: { ...row.operation, needsYou: null } };
    });
  const blocked = waiting("android", ProjectId.make("alpha"), t0 + 1, "amy");
  const android = {
    item: blocked.item,
    operation: {
      ...blocked.operation,
      mobileVerifierPlatform: "android",
      mobileVerifierHold: "server",
      needsYou: status("verification", "server_administrator"),
    },
  };
  // Its own project: roster queries are cached by input across tests.
  const gated = waiting("gate", ProjectId.make("gamma"), t0 + 2, "alice");
  const gate = {
    item: gated.item,
    operation: {
      ...gated.operation,
      runId: "gate-run",
      run: "waiting_approval",
      pendingApprovals: 1,
      approver: "alice",
      needsYou: {
        ...status(undefined, "approver"),
        kind: "approval",
        deciderRole: "gate_approver",
        deciders: ["dave", "zed", "gone"],
      },
    },
  };
  const owners = waiting("owners", ProjectId.make("gamma"), t0 + 5, "alice");
  const ids = ["one", "two", "three"];
  const ownerGate = {
    item: owners.item,
    operation: {
      ...owners.operation,
      needsYou: { ...gate.operation.needsYou, deciderRole: "owner", deciders: ids },
    },
  };
  using _roster = answerRpc(FACTORY_ROLES_WS_METHODS.listProjectMembers, () =>
    Effect.succeed({
      members: [
        ...ids.map((actorId) => ({
          actorId,
          displayName: actorId,
          projectId: "gamma",
          roles: ["owner"],
          updatedAtMs: t0,
        })),
        ...["dave", "zed"].map((actorId) => ({
          actorId,
          displayName: actorId === "dave" ? "Dave" : "Zed",
          projectId: "gamma",
          roles: ["gate_approver"],
          updatedAtMs: t0,
        })),
      ],
    }),
  );
  const unknown = waiting("unknown", ProjectId.make("alpha"), t0 + 3, "amy");
  unknown.operation = {
    ...unknown.operation,
    intake: "dispatched",
    needsYou: status("unknown", "operator"),
  };
  const ticket = waiting("ticket", ProjectId.make("alpha"), t0 + 4, "amy");
  const stopped = {
    item: ticket.item,
    operation: {
      ...ticket.operation,
      intake: "claimed",
      feature: {
        id: "checkout",
        generation: 0,
        tickets: [{ id: "A", title: "Cart", state: "failed" }],
        notice: null,
      },
      needsYou: status("ticketBlocked", "project_owner"),
    },
  };
  const lists: Record<string, { item: unknown; operation: unknown }[]> = {
    eve: [failed, android, gate, unknown, stopped, ownerGate],
    fay: quiet(3, "few"),
    gil: quiet(201, "full"),
    hal: [],
  };
  using _list = answerRpc(
    FACTORY_INTAKE_WS_METHODS.listWorkItems,
    (input: { readonly inboxActorId?: string }) => {
      const rows = lists[input.inboxActorId ?? ""] ?? [];
      return Effect.succeed({
        workItems: rows.map((row) => row.item),
        operations: rows.map((row) => row.operation),
      });
    },
  );
  await using screen = await render(
    <AppAtomRegistryProvider>
      {Object.keys(lists).map((actor) => (
        <NeedsYouInbox
          key={actor}
          hideEmpty={actor !== "fay"}
          principal={principal(actor)}
          environmentId={ENVIRONMENT_ID}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />
      ))}
    </AppAtomRegistryProvider>,
  );
  const inboxes = screen.getByTestId("needs-you-inbox");
  const row = inboxes.nth(0).getByTestId("needs-you-failed");
  await expect.element(row.getByText("Workflow failed")).toBeVisible();
  await expect.element(row.getByText("Waiting on a project manager")).toBeVisible();
  const mobile = inboxes.nth(0).getByTestId("needs-you-android");
  await expect.element(mobile.getByText("Verification blocked")).toBeVisible();
  await expect
    .element(
      mobile.getByText(
        "Ask the server administrator to enable the Android verifier and restart the server.",
      ),
    )
    .toBeVisible();
  await expect.element(mobile.getByText("Waiting on a server administrator")).toBeVisible();
  // A gate waits on everyone who can decide it now, by name; a departed account is never shown.
  const gateRow = inboxes.nth(0).getByTestId("needs-you-gate");
  await expect
    .poll(() => gateRow.element().textContent, { timeout: 10_000 })
    .toContain("Waiting on an approver: Dave, Zed");
  await expect
    .element(inboxes.nth(0).getByTestId("needs-you-owners").getByText("Any of 3 project owners"))
    .toBeVisible();
  expect(gateRow.element().textContent).not.toMatch(/alice|gone/);
  await expect.element(gateRow.getByText("Approval requested")).toBeVisible();
  expect(gateRow.element().textContent).not.toContain("Status unavailable");
  await expect
    .element(inboxes.nth(0).getByTestId("needs-you-unknown").getByText("Status unavailable"))
    .toBeVisible();
  const ticketRow = inboxes.nth(0).getByTestId("needs-you-ticket");
  expect(
    ticketRow.element().textContent?.match(/Cart · Build failed\. Rebuild this ticket\./g),
  ).toHaveLength(1);
  expect(ticketRow.element().textContent).not.toContain("Status unavailable");
  await expect.poll(() => inboxes.all().length).toBe(3);
  const empty = "No open alerts.";
  await expect.element(inboxes.nth(1).getByText(empty)).toBeVisible();
  await expect.element(inboxes.nth(2).getByText(pastPage)).toBeVisible();
  expect(inboxes.nth(2).element().textContent).not.toContain(empty);
});

it("notifies once when a build waits for my approval or a check couldn't run, in and outside the app", async () => {
  // Chats with this tag are hidden, so "secret" and a chat this window doesn't know stay quiet.
  using _environment = installFakeEnvironment(
    ["later", "asleep", "paused", "open", "inside", "secret"].map((id) => ({
      id: ThreadId.make(`req-${id}`),
      title: id,
      runs: [],
      items: [],
      ...(id === "secret" && { tags: ["private"] }),
    })),
    { settings: { hideTaggedThreads: true, hiddenThreadTags: ["private"] } },
  );
  using stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  const alpha = ProjectId.make("alpha");
  // An operator who also reviews: another person's approval is not theirs to be called for.
  using _whoami = answerRpc(FACTORY_ROLES_WS_METHODS.whoami, () =>
    Effect.succeed({ principal: { ...principal("olga"), globalOperator: true } }),
  );
  const approval = (id: string, needsYou: Partial<FactoryNeedsYou> = {}, project = alpha) => {
    const { item, operation } = waiting(id, project, t0, "olga");
    return {
      item,
      operation: {
        ...operation,
        pendingApprovals: NonNegativeInt.make(1),
        approvalOpenedAtMs: NonNegativeInt.make(t0),
        needsYou: { ...operation.needsYou, kind: "approval" as const, owner: null, ...needsYou },
      },
    };
  };
  const mine = { deciders: ["olga", "zed"] };
  const later = approval("later", mine, PROJECT_ID);
  const paused = waiting("paused", alpha, t0, "olga");
  const check = {
    ...paused,
    operation: {
      ...paused.operation,
      checkPause: {
        runId: "run",
        nodeId: "check",
        check: "lint",
        waiting: true,
        presses: 0,
        pressesLeft: 9,
        endsAtMs: t0,
        hostName: "Studio",
        reason: null,
        approvalWaiting: false,
        canRerun: true,
      },
      needsYou: {
        ...paused.operation.needsYou,
        kind: "status" as const,
        reason: "paused" as const,
      },
    },
  };
  let rows: { item: unknown; operation: unknown }[] = [approval("early", mine)];
  const reads = vi.fn();
  using _list = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, () => {
    reads();
    return Effect.succeed({
      workItems: rows.map((row) => row.item),
      operations: rows.map((row) => row.operation),
    });
  });
  let ticks!: Queue.Enqueue<FactoryInboxChange>;
  using _changes = answerRpc(FACTORY_INBOX_WS_METHODS.subscribeChanges, () =>
    Stream.callback<FactoryInboxChange>((queue) =>
      Effect.sync(() => {
        ticks = queue;
      }),
    ),
  );
  const serverSends = async (next: typeof rows) => {
    rows = next;
    const before = reads.mock.calls.length;
    Queue.offerUnsafe(ticks, { serverNow: NonNegativeInt.make(before) });
    await expect.poll(() => reads.mock.calls.length).toBeGreaterThan(before);
  };

  const sent: { title: string; body: string | undefined; close: () => void; click: () => void }[] =
    [];
  class TestNotification extends EventTarget {
    static permission = "granted";
    close = vi.fn();
    constructor(title: string, options: NotificationOptions) {
      super();
      const click = () => this.dispatchEvent(new Event("click"));
      sent.push({ title, body: options.body, close: this.close, click });
    }
  }
  using _notification = stubGlobal("Notification", TestNotification);
  using focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  using _focusWindow = vi.spyOn(window, "focus").mockImplementation(() => undefined);
  using toast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  using closeToast = vi.spyOn(toastManager, "close").mockImplementation(() => undefined);
  stack.defer(() => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS));
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const navigate = vi.fn();
  const location = { search: {} as Record<string, unknown> };
  const chat = environmentThreadShells.threadShellAtom(
    scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("req-later")),
  );
  stack.defer(registry.mount(chat));
  await expect.poll(() => registry.get(chat)).not.toBeNull();
  stack.defer(
    startWaitNotifications(registry, {
      state: { matches: [], location },
      navigate,
    } as unknown as AnyRouter),
  );
  expect(reads).not.toHaveBeenCalled();
  await persistClientSettingsPatch({ notificationMode: "notifications" }, async () => {});
  await expect.poll(() => reads.mock.calls.length).toBe(1);

  const asleep = approval("asleep", { ...mine, heldUntilMs: NonNegativeInt.make(t0) });
  const others = approval("others", { deciders: ["zed"] });
  const quiet = [approval("secret", mine, PROJECT_ID), approval("unknown", mine)];
  await serverSends([approval("early", mine), ...quiet, later, others, asleep]);
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ title: "Ready to approve", body: "Summary later" });
  sent[0]!.click();
  expect(navigate).toHaveBeenLastCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: "req-later" },
    hash: "factory-review-build",
  });

  // Quiet hours end, and the same approval leaves the list and returns to it.
  await serverSends([approval("asleep", mine)]);
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]?.body).toBe("Summary asleep");
  await serverSends([later]);
  await expect.poll(() => sent[1]?.close).toHaveBeenCalled();
  // The chat list marks that chat, from the read the notifications already make.
  const readsBefore = reads.mock.calls.length;
  expect(registry.get(chat)?.needsYou).toBe(false);
  stack.defer(registry.mount(chatListShownAtom));
  await expect.poll(() => registry.get(chat)?.needsYou).toBe(true);
  expect(reads).toHaveBeenCalledTimes(readsBefore);
  await serverSends([later, check]);
  await expect.poll(() => sent.length).toBe(3);
  expect(sent[2]).toMatchObject({ title: "A check couldn’t run", body: "Summary paused" });
  sent[2]!.click();
  expect(navigate).toHaveBeenLastCalledWith({
    to: "/workflows",
    search: {
      env: ENVIRONMENT_ID,
      factoryProject: "alpha",
      section: "board",
      request: "req-paused",
    },
  });
  expect(toast).not.toHaveBeenCalled();

  // In the open app it is a message there, except on that ticket's own page.
  await persistClientSettingsPatch({ inAppNotificationsEnabled: true }, async () => {});
  focus.mockReturnValue(true);
  location.search = { request: "req-open" };
  await serverSends([approval("open", mine), approval("inside", mine)]);
  await expect.poll(() => toast.mock.calls.length).toBe(1);
  expect(toast.mock.calls[0]?.[0]).toMatchObject({
    title: "Ready to approve",
    description: "Summary inside",
  });
  await serverSends([]);
  await expect.poll(() => closeToast.mock.calls).toEqual([["toast"]]);
  expect(registry.get(chat)?.needsYou).toBe(false);
  expect(sent).toHaveLength(3);
});

it("reminds once, while the app is open, that a builder's question is about to close", async () => {
  using _environment = installFakeEnvironment([]);
  using stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  using _whoami = answerRpc(FACTORY_ROLES_WS_METHODS.whoami, () =>
    Effect.succeed({ principal: { ...principal("olga"), globalOperator: true } }),
  );
  const minute = 60_000;
  const asked = (id: string, remindInMinutes: number | null, owner = "olga", needsYou = {}) => {
    const { item, operation } = waiting(id, ProjectId.make("alpha"), t0, owner);
    const remindAtMs = t0 + (remindInMinutes ?? 5) * minute;
    const question = {
      threadId: `builder-${id}`,
      askedAtMs: t0,
      answerByMs: remindAtMs + 10 * minute,
      ...(remindInMinutes !== null && { remindAtMs }),
    };
    return {
      item,
      operation: {
        ...operation,
        question,
        needsYou: { ...operation.needsYou, kind: "status", reason: "running", ...needsYou },
      },
    };
  };
  const mine = asked("mine", 5);
  let rows: { item: unknown; operation: unknown }[] = [
    mine,
    asked("answered", 5),
    asked("before-opening", -1),
    asked("older-server", null),
    asked("asleep", 5, "olga", { heldUntilMs: t0 + 60 * minute }),
    asked("others", 5, "zed"),
  ];
  let answer = Promise.withResolvers<void>();
  answer.resolve();
  const reads = vi.fn(() =>
    Effect.promise(async () => {
      await answer.promise;
      return {
        workItems: rows.map((row) => row.item),
        operations: rows.map((row) => row.operation),
      };
    }),
  );
  using _list = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, reads);
  using _changes = answerRpc(FACTORY_INBOX_WS_METHODS.subscribeChanges, () => Stream.never);
  const sent: { title: string; body: string | undefined; close: () => void; click: () => void }[] =
    [];
  class TestNotification extends EventTarget {
    static permission = "granted";
    close = vi.fn();
    constructor(title: string, options: NotificationOptions) {
      super();
      const click = () => this.dispatchEvent(new Event("click"));
      sent.push({ title, body: options.body, close: this.close, click });
    }
  }
  using _notification = stubGlobal("Notification", TestNotification);
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  using _focusWindow = vi.spyOn(window, "focus").mockImplementation(() => undefined);
  stack.defer(registry.mount(environmentSummaries.connectedEnvironmentIdsAtom));
  await expect
    .poll(() => registry.get(environmentSummaries.connectedEnvironmentIdsAtom))
    .toEqual([ENVIRONMENT_ID]);
  using _timers = fakeTimers({ now: t0 });
  stack.defer(() => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, notificationMode: "notifications" });
  const navigate = vi.fn();
  stack.defer(
    startWaitNotifications(registry, {
      state: { matches: [], location: { search: {} } },
      navigate,
    } as unknown as AnyRouter),
  );
  await vi.waitFor(() => expect(reads).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(4 * minute + 50_000);
  expect(sent).toEqual([]);

  // Answered just before the reminder is due, and nothing told this app yet.
  rows = rows.filter(({ item }) => (item as typeof mine.item).workItemId !== "answered");
  answer = Promise.withResolvers();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(sent).toEqual([]);
  answer.resolve();
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]?.title).toMatch(/^The builder’s question closes at \d+:\d\d/);
  expect(sent[0]?.body).toBe(
    "Summary mine\nAfter that, the build stops if it still waits for the answer. Starting it again costs another turn.",
  );
  sent[0]!.click();
  expect(navigate).toHaveBeenLastCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: "builder-mine" },
  });
  await vi.advanceTimersByTimeAsync(7 * minute);
  expect(sent).toHaveLength(1);
  rows = [];
  await vi.advanceTimersByTimeAsync(minute);
  expect(sent[0]?.close).toHaveBeenCalled();
});

it("asks who I am once, and again only when a build starts, until I have a role", async () => {
  const builds = ["one", "two"].map((id) => ({
    id: ThreadId.make(`factory:${id}`),
    title: id,
    runs: [],
    items: [],
  }));
  using _older = installFakeEnvironment([], { beforeFactory: true });
  using stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  let identity: Effect.Effect<unknown, FactoryRolesError> = Effect.fail(
    new FactoryRolesError({ reason: "not_found", message: "No Factory principal registered." }),
  );
  const whoami = vi.fn(() => identity);
  using _whoami = answerRpc(FACTORY_ROLES_WS_METHODS.whoami, whoami);
  let rows: ReturnType<typeof waiting>[] = [];
  const reads = vi.fn(() =>
    Effect.succeed({
      workItems: rows.map((row) => row.item),
      operations: rows.map((row) => row.operation),
    }),
  );
  using _list = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, reads);
  let ticks!: Queue.Enqueue<FactoryInboxChange>;
  const changes = vi.fn(() =>
    Stream.callback<FactoryInboxChange>((queue) =>
      Effect.sync(() => {
        ticks = queue;
        Queue.offerUnsafe(queue, { serverNow: NonNegativeInt.make(t0) });
      }),
    ),
  );
  using _changes = answerRpc(FACTORY_INBOX_WS_METHODS.subscribeChanges, changes);
  using toast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  using _close = vi.spyOn(toastManager, "close").mockImplementation(() => undefined);
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  // The app is open and connected before time is faked.
  const config = serverEnvironment.configValueAtom(ENVIRONMENT_ID);
  stack.defer(registry.mount(config));
  stack.defer(registry.mount(environmentSummaries.connectedEnvironmentIdsAtom));
  await expect.poll(() => registry.get(config)).not.toBeNull();
  await expect
    .poll(() => registry.get(environmentSummaries.connectedEnvironmentIdsAtom))
    .toEqual([ENVIRONMENT_ID]);
  using _timers = fakeTimers();
  stack.defer(() => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, inAppNotificationsEnabled: true });
  stack.defer(
    startWaitNotifications(registry, {
      state: { matches: [], location: { search: {} } },
      navigate: vi.fn(),
    } as unknown as AnyRouter),
  );
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(whoami).not.toHaveBeenCalled();

  // The server is updated. Factory is off there, or this person is not in it.
  using _environment = installFakeEnvironment([]);
  await vi.waitFor(() => expect(whoami).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(whoami).toHaveBeenCalledOnce();
  expect(reads).not.toHaveBeenCalled();
  expect(changes).not.toHaveBeenCalled();

  // Known to Factory by the time a build starts, but without a role.
  identity = Effect.succeed({ principal: { ...principal("olga"), rolesByProject: { alpha: [] } } });
  using _first = installFakeEnvironment(builds.slice(0, 1));
  await vi.waitFor(() => expect(whoami).toHaveBeenCalledTimes(2));
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(whoami).toHaveBeenCalledTimes(2);
  expect(reads).not.toHaveBeenCalled();
  expect(changes).not.toHaveBeenCalled();

  // Somebody gives them one, and the next build starts.
  identity = Effect.succeed({
    principal: { ...principal("olga"), rolesByProject: { alpha: ["owner"] } },
  });
  using _second = installFakeEnvironment(builds);
  await vi.waitFor(() => expect(reads).toHaveBeenCalled());
  expect(changes).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(whoami).toHaveBeenCalledTimes(3);
  // The list keeps its own slow refresh, once a minute.
  expect(reads.mock.calls.length).toBeLessThanOrEqual(12);

  // Only the first 200 waits are read. One from before the app opened can move up later.
  const approval = (id: string, sinceMs: number) => {
    const { item, operation } = waiting(id, ProjectId.make("alpha"), sinceMs, "olga");
    const approvalOpenedAtMs = NonNegativeInt.make(sinceMs);
    const needsYou = { ...operation.needsYou, kind: "approval" as const };
    return { item, operation: { ...operation, approvalOpenedAtMs, needsYou } };
  };
  rows = [approval("old", t0 - 1), approval("new", t0 + 1)];
  Queue.offerUnsafe(ticks, { serverNow: NonNegativeInt.make(t0 + 2), changes: [] });
  await vi.waitFor(() => expect(toast).toHaveBeenCalled());
  expect(toast.mock.calls.map(([message]) => message.description)).toEqual(["Summary new"]);
});
