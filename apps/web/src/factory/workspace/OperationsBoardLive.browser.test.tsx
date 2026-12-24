import "../../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRunId, FactoryRequestId } from "@t3tools/contracts/factory";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { FACTORY_EXECUTION_WS_METHODS } from "@t3tools/contracts/factoryExecution";
import { type FactoryInboxChange, FACTORY_INBOX_WS_METHODS } from "@t3tools/contracts/factoryInbox";
import { FACTORY_INTAKE_WS_METHODS, WorkItemId } from "@t3tools/contracts/factoryIntake";
import { FACTORY_ROLES_WS_METHODS } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../test/render";
import { OperationsBoard } from "./OperationsBoard";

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
const http = vi.hoisted(() => vi.fn());
vi.mock(import("../factoryHttp"), () => ({ fetchFactoryHttp: http }));

const alpha = ProjectId.make("alpha");
const root = FactoryRequestId.make("root");

const ticket = (projectId: ProjectId) => {
  const item = {
    workItemId: WorkItemId.make("held"),
    projectId,
    source: TrimmedNonEmptyString.make("manual"),
    incidentKey: TrimmedNonEmptyString.make("held"),
    occurrenceKey: TrimmedNonEmptyString.make("held:1"),
    trigger: "first_seen",
    idempotencyKey: TrimmedNonEmptyString.make("alpha/manual/held"),
    redactedSummary: "Change invoice",
    sourceRecordUrl: null,
    externalPayloadRef: {
      digestSha256: Sha256Hex.make("b".repeat(64)),
      redactedFieldCount: NonNegativeInt.make(0),
      vendorEventId: TrimmedNonEmptyString.make("evt-held"),
    },
    severity: "high",
    firstSeenAtMs: NonNegativeInt.make(1_765_000_000_000),
    lastSeenAtMs: NonNegativeInt.make(1_765_000_000_000),
    occurrenceCount: PositiveInt.make(1),
    workflowRunId: null,
    requestId: root,
    createdAtMs: NonNegativeInt.make(1_765_000_000_000),
    updatedAtMs: NonNegativeInt.make(1_765_000_000_000),
  };
  const operation = {
    workItemId: item.workItemId,
    projectId,
    requestId: root,
    chatId: root,
    workflow: "triage",
    runId: null,
    currentNode: null,
    attempts: NonNegativeInt.make(0),
    settlementRevision: NonNegativeInt.make(0),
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
  return { item, operation };
};

it("clears a released hold on another reader's open board on a push before the fallback poll", async () => {
  using _environment = installFakeEnvironment([]);
  let ticks: Queue.Queue<FactoryInboxChange, Cause.Done>;
  using _changes = answerRpc(FACTORY_INBOX_WS_METHODS.subscribeChanges, () =>
    Stream.callback<FactoryInboxChange>((queue) =>
      Effect.sync(() => {
        ticks = queue;
      }),
    ),
  );
  let released = false;
  const { item, operation } = ticket(alpha);
  const listed: string[] = [];
  using _board = answerRpc(
    FACTORY_INTAKE_WS_METHODS.listWorkItems,
    (input: { readonly inboxActorId?: string }) => {
      listed.push(input.inboxActorId ?? "project");
      return Effect.succeed({
        workItems: [item],
        operations: [{ ...operation, intake: released ? "pending" : "quarantined" }],
      });
    },
  );
  http.mockReset().mockImplementation(async (_env, _route, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.action === "release") released = true;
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
      quarantine: released ? undefined : { failedSequence: 9, canRelease: true },
    });
  });
  using _timers = fakeTimers({ shouldAdvanceTime: true });
  await using screen = await render(
    <AppAtomRegistryProvider>
      {["alice", "bob"].map((actor) => (
        <OperationsBoard
          key={actor}
          actorId={SteeringAuthorId.make(actor)}
          environmentId={ENVIRONMENT_ID}
          projectId={alpha}
          onInspect={vi.fn()}
          onOpenChat={vi.fn()}
        />
      ))}
    </AppAtomRegistryProvider>,
  );
  const boards = screen.getByTestId("factory-operations");
  const paused = (board: typeof boards) => board.element().textContent?.includes("Activity paused");
  await vi.waitFor(() => {
    expect(paused(boards.first())).toBe(true);
    expect(paused(boards.last())).toBe(true);
  });
  await userEvent.click(boards.first().getByTestId("board-item-held"));
  await userEvent.click(page.getByRole("button", { name: "Repair and release" }));
  expect(released).toBe(true);
  expect(paused(boards.last())).toBe(true);
  const bobReads = listed.length;
  await act(() => {
    Queue.offerUnsafe(ticks, { serverNow: 1, changes: [{ projectId: ProjectId.make("other") }] });
  });
  await act(() => vi.advanceTimersByTimeAsync(11_000));
  expect(listed).toHaveLength(bobReads);
  await act(() => {
    Queue.offerUnsafe(ticks, { serverNow: 2, changes: [{ projectId: alpha }] });
  });
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(listed.length).toBeGreaterThan(bobReads);
  expect(paused(boards.first())).toBe(false);
  expect(paused(boards.last())).toBe(false);
});

it("opens a board ticket's run in Run detail through the real Factory route", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const { item, operation } = ticket(PROJECT_ID);
  const runId = FactoryRunId.make("run-1");
  using _access = answerRpc(FACTORY_ROLES_WS_METHODS.whoami, () =>
    Effect.succeed({
      principal: {
        actorId: "alice",
        globalOperator: false,
        rolesByProject: { [PROJECT_ID]: ["developer"] },
      },
    }),
  );
  using _board = answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, () =>
    Effect.succeed({
      workItems: [{ ...item, workflowRunId: runId }],
      operations: [{ ...operation, chatId: null, runId, intake: "pending" }],
    }),
  );
  const traced: string[] = [];
  using _trace = answerRpc(
    FACTORY_EXECUTION_WS_METHODS.getRunTrace,
    (input: { readonly requestId: string }) => {
      traced.push(input.requestId);
      return Effect.succeed({
        projectId: PROJECT_ID,
        requestId: root,
        runId,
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
        dispatches: [],
        activity: [],
      });
    },
  );
  http.mockReset().mockImplementation(async () => new Response(null, { status: 404 }));
  const router = getRouter(
    createMemoryHistory({
      initialEntries: [
        `/workflows?env=${ENVIRONMENT_ID}&factoryProject=${PROJECT_ID}&section=board`,
      ],
    }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await userEvent.click(page.getByTestId("board-item-held"));
  await userEvent.click(page.getByRole("button", { name: "Inspect run" }));
  await expect
    .element(page.getByTestId("trace-node-review").getByText("Awaiting approval"))
    .toBeVisible();
  expect(router.state.location.search).toMatchObject({ section: "run", request: root });
  expect(traced).toContain(root);
  const navigation = page.getByRole("navigation", { name: "Factory workspace" });
  expect(navigation.getByRole("link", { name: "Run detail" }).element()).toHaveAttribute(
    "aria-current",
    "page",
  );
});
