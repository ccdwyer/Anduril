import { createMemoryHistory } from "@tanstack/react-router";
import {
  MessageId,
  NodeId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { FactoryAttemptId, FactoryIntentRevision, FactoryStepId } from "@t3tools/contracts/factory";
import { SteeringAuthorId, type SteeringSend } from "@t3tools/contracts/factorySteering";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import type { FactoryComposerConnection } from "~/factory/steering/FactoryComposerSlot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  type FakeThread,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// The app-wide retry of unsent Sends gets no answer either, as with the composer's transport.
vi.mock(import("~/factory/steering/steeringRpc"), () => ({
  sendSteering: (async () => ({ type: "unknown" })) as never,
}));

// The steering RPCs are Steering's; this test drives the composer state the hook reports.
const connection = vi.hoisted(() => {
  let value: unknown = null;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next: unknown) => {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});
vi.mock(import("~/factory/steering/useFactoryComposerConnection"), async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useFactoryComposerConnection: (() =>
      useSyncExternalStore(connection.subscribe, connection.get)) as never,
  };
});

const factoryConnection = (
  threadId: ThreadId,
  active: boolean,
  sends: Array<SteeringSend>,
  unheldSends: FactoryComposerConnection["snapshot"]["unheldSends"] = [],
): FactoryComposerConnection => ({
  snapshot: {
    active,
    intentRevision: FactoryIntentRevision.make(0),
    controlMode: "open",
    controlReason: null,
    controlSetAtMs: null,
    liftIncomplete: null,
    unconfirmedContinuations: null,
    targets: [
      {
        stepId: FactoryStepId.make("step:root"),
        attemptId: FactoryAttemptId.make("attempt:root-1"),
        parentStepId: null,
        label: "Main agent",
        threadId,
        role: "root",
        harness: "codex",
        capabilities: { sameTurn: true, nextTurn: false },
        unavailable: null,
      },
      {
        stepId: FactoryStepId.make("step:ui"),
        attemptId: FactoryAttemptId.make("attempt:ui-1"),
        parentStepId: FactoryStepId.make("step:root"),
        label: "UI builder",
        threadId: ThreadId.make("thread-factory-ui"),
        role: "child",
        harness: "claudeAgent",
        capabilities: { sameTurn: false, nextTurn: false },
        unavailable: "harness_cannot_take_corrections",
      },
    ],
    rootNotRunning: false,
    records: [],
    unheldSends,
    unrecordedAgentMessages: [],
    detectionGaps: [],
    stopHolds: [],
    failedStops: [],
  },
  author: SteeringAuthorId.make("pm:alice"),
  transport: {
    send: async (send) => {
      sends.push(send);
      // No answer: the composer must keep it as unsent rather than guess.
      return { type: "unknown" };
    },
    confirm: async () => {},
    withdraw: async () => {},
    clarify: async () => {},
    stop: async () => "delivered",
    escalate: async () => {},
    releaseStop: async () => "released",
  },
  formatServerTime: (ms) => String(ms),
  formatServerDateTime: (ms) => String(ms),
});

/** A builder's thread whose last turn asked one question. */
const askingThread = (
  name: string,
  status: "pending" | "cancelled",
  runStatus: "running" | "interrupted",
): FakeThread => {
  const thread = threadWithHistory(name, 1);
  const last = thread.items.at(-1)!;
  const requestId = RuntimeRequestId.make(`${name}-question`);
  const nodeId = NodeId.make(`${name}-node`);
  return {
    ...thread,
    runs: thread.runs.map((run) => ({ ...run, status: runStatus })),
    items: [
      ...thread.items,
      {
        ...last,
        id: TurnItemId.make(`${name}-ask`),
        nodeId,
        ordinal: 2,
        type: "user_input_request",
        requestId,
        questions: [
          {
            id: "colour",
            header: "Colour",
            question: "Which colour should the button be?",
            options: [{ label: "Blue", description: "Like the header" }],
            multiSelect: false,
          },
        ],
      } as FakeThread["items"][number],
    ],
    runtimeRequests: [
      {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status,
        responseCapability: { type: "live" } as never,
        createdAt: last.updatedAt,
        resolvedAt: status === "pending" ? null : last.updatedAt,
      },
    ],
  };
};

// Its own file: the app's shell subscription outlives a test, and it must list this thread.
it("swaps the stock composer for the factory composer only while the request is active", async () => {
  const thread = threadWithHistory("thread-factory-composer", 1);
  const asking = askingThread("builder-asking", "pending", "running");
  const lapsed = askingThread("builder-lapsed", "cancelled", "interrupted");
  using _environment = installFakeEnvironment([thread, asking, lapsed], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  connection.set(null);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("Answer 0 for thread-factory-composer.")).toBeVisible();

  // Stock: no factory state, the stock composer as always.
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "Factory steering" }))
    .not.toBeInTheDocument();
  await userEvent.click(editor);
  await userEvent.keyboard("Fix the header");

  // Sol W1: before the first answer, a factory run may be active, so the stock composer cannot send.
  connection.set("checking");
  await expect
    .element(page.getByRole("button", { name: "Checking for a factory run" }))
    .toBeDisabled();

  // A request that reports state but no active run keeps the stock composer.
  const sends: Array<SteeringSend> = [];
  connection.set(factoryConnection(ThreadId.make(thread.id), false, sends));
  await expect.element(editor).toBeVisible();

  // Active: the factory composer replaces it, and the typed text carries over.
  connection.set(factoryConnection(ThreadId.make(thread.id), true, sends));
  const factory = page.getByRole("region", { name: "Factory steering" });
  await expect.element(factory).toBeVisible();
  await expect.element(page.getByTestId("composer-editor")).not.toBeInTheDocument();
  const box = factory.getByRole("textbox");
  await expect.element(box).toHaveValue("Fix the header");

  // Viewing the root with a child running: no default, the PM picks (only a viewed child is one).
  const pickRoot = async () => {
    const root = factory.getByRole("radio", { name: "Main agent Codex" });
    await expect.element(root).toBeInTheDocument();
    (root.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await expect
      .element(factory.getByTestId("factory-steer-target"))
      .toHaveTextContent("Main agent");
  };
  await pickRoot();
  // Change opens the picker again rather than keeping or defaulting a recipient.
  await userEvent.click(factory.getByRole("button", { name: "Change" }));
  await pickRoot();

  await userEvent.click(factory.getByRole("button", { name: "Steer Main agent" }));
  await vi.waitFor(() => expect(sends.map((send) => send.content)).toEqual(["Fix the header"]));
  expect(sends[0]?.target.stepId).toBe("step:root");
  expect(sends[0]?.requestId).toBe(thread.id);
  await expect
    .element(factory.getByTestId("factory-command-status"))
    .toHaveTextContent("No receipt yet. The factory may already have this correction.");

  // Q10: a stock Send that went in during the run shows above the factory composer...
  await userEvent.type(box, "Keep the footer");
  const unheld = [
    { threadId: ThreadId.make(thread.id), messageId: MessageId.make("message:stock"), atMs: 5 },
  ];
  connection.set(factoryConnection(ThreadId.make(thread.id), true, sends, unheld));
  const outside = page.getByRole("region", { name: "Outside steering" });
  await expect.element(outside).toBeVisible();
  expect(outside.element().textContent).toContain("1 message went in without a receipt or hold");
  await expect.element(factory).toBeVisible();

  // ...and stays after the run ends, while the typed text carries back to the stock composer.
  connection.set(factoryConnection(ThreadId.make(thread.id), false, sends, unheld));
  await expect.element(page.getByTestId("composer-editor")).toHaveTextContent("Keep the footer");
  await expect.element(outside).toBeVisible();
  expect(outside.element().textContent).toContain("1 message went in without a receipt or hold");

  // Fable 06:08 UTC: an unfinished freeze lift shows with the stock composer too, here under drain.
  const ended = factoryConnection(ThreadId.make(thread.id), false, sends, unheld);
  connection.set({
    ...ended,
    snapshot: {
      ...ended.snapshot,
      controlMode: "drain",
      liftIncomplete: { sends: 1, continuations: 0 },
      unconfirmedContinuations: null,
    },
  });
  await expect
    .element(page.getByRole("region", { name: "Freeze lift" }))
    .toHaveTextContent(
      "Lift not finished; the factory keeps retrying1 correction is still held by the freeze",
    );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  // A builder can have its own upstream root. A correction still belongs to the PM request.
  const parent = ThreadId.make("pm-chat");
  connection.set({ ...factoryConnection(parent, true, sends), requestId: parent });
  await expect.element(box).toHaveValue("Keep the footer");
  await pickRoot();
  await userEvent.click(factory.getByRole("button", { name: "Steer Main agent" }));
  const corrections = sends.filter((send) => send.content === "Keep the footer");
  expect(corrections.map((send) => send.requestId)).toEqual([parent]);

  // The builder asks: its choices replace the factory composer, which cannot answer them.
  connection.set({ ...factoryConnection(asking.id, true, sends), requestId: parent });
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: asking.id },
  });
  await expect.element(page.getByText("Which colour should the button be?")).toBeVisible();
  await expect.element(factory).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: /Blue/ }));
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "runtime-request.respond",
        threadId: asking.id,
        requestId: "builder-asking-question",
      }),
    ),
  );

  // Its build ended first: the chat says so instead of taking an answer that goes nowhere.
  connection.set({ ...factoryConnection(lapsed.id, false, sends), requestId: parent });
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: lapsed.id },
  });
  const notice = page.getByTestId("factory-question-lapsed");
  await expect
    .element(notice.getByText(/^This build stopped before the builder’s question was answered\./))
    .toBeVisible();
  expect(
    notice.getByRole("link", { name: "Factory board" }).element().getAttribute("href"),
  ).toContain("request=pm-chat");
});
