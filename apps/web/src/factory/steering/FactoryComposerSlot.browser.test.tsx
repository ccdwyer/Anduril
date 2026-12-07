import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  SteeringAuthorId,
  type SteeringSend,
  ThreadId,
} from "@t3tools/contracts";
import type { CommandId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import type { FactoryComposerTarget } from "./factoryComposerModel";
import { FactoryComposerSlot, type FactoryComposerConnection } from "./FactoryComposerSlot";

const toastAdd = vi.hoisted(() => vi.fn());
vi.mock(import("../../components/ui/toast"), async (original) => ({
  ...(await original()),
  toastManager: { add: toastAdd } as never,
}));

const environmentId = EnvironmentId.make("environment-local");
const requestId = FactoryRequestId.make("request-s15");

const child = (name: string, label: string): FactoryComposerTarget => ({
  stepId: FactoryStepId.make(`step:${name}`),
  attemptId: FactoryAttemptId.make(`attempt:${name}-1`),
  parentStepId: FactoryStepId.make("step:root"),
  label,
  threadId: ThreadId.make(`thread-${name}`),
  role: "child",
  harness: "codex",
  capabilities: { sameTurn: true, nextTurn: false },
  unavailable: null,
});
const root: FactoryComposerTarget = {
  ...child("root", "Main agent"),
  parentStepId: null,
  role: "root",
};
const web = child("web", "Web builder");
const ios = child("ios", "iOS builder");

const connection = (
  targets: ReadonlyArray<FactoryComposerTarget>,
  sends: Array<SteeringSend> = [],
  stop: FactoryComposerConnection["transport"]["stop"] = async () => "delivered",
): FactoryComposerConnection => ({
  snapshot: {
    active: true,
    intentRevision: FactoryIntentRevision.make(0),
    controlMode: "open",
    targets,
    rootNotRunning: false,
    records: [],
    unheldSends: [],
    unrecordedAgentMessages: [],
    detectionGaps: [],
  },
  author: SteeringAuthorId.make("pm:test"),
  transport: {
    send: async (send) => {
      sends.push(send);
      return { type: "unknown" };
    },
    confirm: async () => {},
    withdraw: async () => {},
    clarify: async () => {},
    stop,
    escalate: async () => {},
  },
  formatServerTime: (ms) => String(ms),
  formatServerDateTime: (ms) => String(ms),
});

const slot = (
  viewed: FactoryComposerTarget,
  targets: ReadonlyArray<FactoryComposerTarget>,
  sends?: Array<SteeringSend>,
  stop?: FactoryComposerConnection["transport"]["stop"],
) => (
  <FactoryComposerSlot
    connection={connection(targets, sends, stop)}
    environmentId={environmentId}
    requestId={requestId}
    viewedThreadId={viewed.threadId}
    draftTarget={scopeThreadRef(environmentId, viewed.threadId)}
    offline={false}
  />
);

const addressIos = async (screen: Awaited<ReturnType<typeof render>>, text: string) => {
  await userEvent.click(screen.getByRole("button", { name: "Change" }));
  const iosOption = screen.getByRole("radio", { name: "iOS builder" });
  await expect.element(iosOption).toBeInTheDocument();
  (iosOption.element() as HTMLElement).focus();
  await userEvent.keyboard(" ");
  await expect.element(screen.getByTestId("factory-steer-target")).toHaveTextContent("iOS builder");
  await userEvent.type(screen.getByRole("textbox"), text);
};

// Sol S15: a recipient picked on a thread stays with that thread's draft across a thread switch.
it("keeps a draft's ended recipient when the PM returns, never re-pinning to the viewed child", async () => {
  await using screen = await render(slot(web, [root, web, ios]));

  // Viewing the Web builder's thread, the PM addresses the iOS builder instead and types.
  await addressIos(screen, "Rebuild the icons");

  // The PM views the root's thread; the iOS builder's run ends while they are away.
  await screen.rerender(slot(root, [root, web, ios]));
  await screen.rerender(slot(root, [root, web]));

  // Back on the Web builder's thread: the draft is kept and still addressed to the iOS builder.
  await screen.rerender(slot(web, [root, web]));
  await expect.element(screen.getByRole("textbox")).toHaveValue("Rebuild the icons");
  await expect
    .element(screen.getByText("iOS builder has ended. Choose who receives this instead."))
    .toBeVisible();
  await expect.element(screen.getByTestId("factory-steer-target")).not.toBeInTheDocument();
});

// Sol S16: the recipient belongs to its draft, so a sent correction never asks to be readdressed.
it("starts the next draft afresh after a Send, even if the old recipient ends meanwhile", async () => {
  const sends: Array<SteeringSend> = [];
  await using screen = await render(slot(web, [root, web, ios], sends));
  await addressIos(screen, "Rebuild the icons");
  await userEvent.click(screen.getByRole("button", { name: "Steer iOS builder" }));
  await vi.waitFor(() => expect(sends.map((send) => send.target.stepId)).toEqual([ios.stepId]));

  await screen.rerender(slot(root, [root, web, ios], sends));
  await screen.rerender(slot(root, [root, web], sends));
  await screen.rerender(slot(web, [root, web], sends));
  await expect.element(screen.getByTestId("factory-steer-target")).toHaveTextContent("Web builder");
  await expect.element(screen.getByText(/has ended/)).not.toBeInTheDocument();
  // Retries of the unanswered Send reuse its command id: still one correction.
  expect(new Set(sends.map((send) => send.commandId)).size).toBe(1);
});

// Sol W4: a second press while a Stop has no reply retries the same Stop, and a Stop with no
// reply is given up at a deadline, so it ends as unanswered instead of waiting forever.
it("retries a pending Stop under its command id and gives up on it at the deadline", async () => {
  const calls: Array<{ readonly commandId: CommandId; readonly signal: AbortSignal | undefined }> =
    [];
  const stop: FactoryComposerConnection["transport"]["stop"] = (call, signal) =>
    new Promise((resolve) => {
      calls.push({ commandId: call.commandId, signal });
      signal?.addEventListener("abort", () => resolve("unanswered"));
    });
  await using screen = await render(slot(web, [root, web, ios], [], stop));
  const stopButton = screen.getByRole("button", { name: "Stop Web builder" }).first();
  await expect.element(stopButton).toBeVisible();
  using _timers = fakeTimers();

  await act(() => (stopButton.element() as HTMLElement).click());
  await act(() => (stopButton.element() as HTMLElement).click());
  expect(calls).toHaveLength(2);
  expect(calls[1]?.commandId).toBe(calls[0]?.commandId);

  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(calls.every((call) => call.signal?.aborted === true)).toBe(true);
});

// Sol W8/W9: once a Stop is delivered, a late timeout of an earlier call under the same id never
// brings that id back or asks the PM to press Stop again, so the next press is a new Stop.
it("starts a new Stop after delivery even if an earlier call with that id times out later", async () => {
  const calls: Array<{
    readonly commandId: CommandId;
    readonly resolve: (outcome: "delivered" | "unanswered") => void;
  }> = [];
  const stop: FactoryComposerConnection["transport"]["stop"] = (call) =>
    new Promise((resolve) => calls.push({ commandId: call.commandId, resolve }));
  await using screen = await render(slot(web, [root, web, ios], [], stop));
  const stopButton = screen.getByRole("button", { name: "Stop Web builder" }).first();
  await expect.element(stopButton).toBeVisible();

  await act(() => (stopButton.element() as HTMLElement).click());
  await act(() => (stopButton.element() as HTMLElement).click());
  await act(() => calls[1]?.resolve("delivered"));
  toastAdd.mockClear();
  await act(() => calls[0]?.resolve("unanswered"));
  expect(toastAdd).not.toHaveBeenCalled();
  await act(() => (stopButton.element() as HTMLElement).click());

  expect(calls[1]?.commandId).toBe(calls[0]?.commandId);
  expect(calls[2]?.commandId).not.toBe(calls[0]?.commandId);
});
