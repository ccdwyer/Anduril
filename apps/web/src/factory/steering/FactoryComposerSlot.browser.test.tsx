import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CommandId,
  EnvironmentId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  SteeringAuthorId,
  type SteeringSend,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import type { FactoryComposerTarget } from "./factoryComposerModel";
import { FactoryComposerSlot, type FactoryComposerConnection } from "./FactoryComposerSlot";
import { FactoryStopHolds } from "./FactoryStopHolds";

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
    controlReason: null,
    controlSetAtMs: null,
    liftIncomplete: null,
    unconfirmedContinuations: null,
    targets,
    rootNotRunning: false,
    records: [],
    unheldSends: [],
    unrecordedAgentMessages: [],
    detectionGaps: [],
    stopHolds: [],
    failedStops: [],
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
    releaseStop: async () => "released",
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

// Steering H4: the server lists a failed Stop under its id and a later delivery of that id never
// clears the notice, so pressing Stop after a failure sends a new Stop.
it("starts a new Stop after one that failed", async () => {
  const calls: Array<CommandId> = [];
  const stop: FactoryComposerConnection["transport"]["stop"] = async (call) => {
    calls.push(call.commandId);
    return calls.length === 1 ? "failed" : "delivered";
  };
  await using screen = await render(slot(web, [root, web, ios], [], stop));
  const stopButton = screen.getByRole("button", { name: "Stop Web builder" }).first();
  await expect.element(stopButton).toBeVisible();
  toastAdd.mockClear();

  await userEvent.click(stopButton);
  await vi.waitFor(() => expect(toastAdd).toHaveBeenCalled());
  await userEvent.click(stopButton);
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]).not.toBe(calls[0]);
});

// Fable 02:44 UTC, conditions 6 and 7: a Send written before the Stop stops going on its own, and
// a Send the PM makes to the stopped step names its Stop, as the buttons say.
it("parks an earlier unsent Send when its step is stopped, and names the Stop on a new one", async () => {
  const sends: Array<SteeringSend> = [];
  const stopId = CommandId.make("stop:web");
  const held = (stopped: boolean) => {
    const base = connection([root, web], sends);
    const stopHoldsConnection: FactoryComposerConnection = {
      ...base,
      snapshot: {
        ...base.snapshot,
        stopHolds: stopped
          ? [
              {
                commandId: stopId,
                stepId: web.stepId,
                label: web.label,
                stoppedAtMs: 5,
                settledBy: "turn_end",
                state: "holding",
                reapplied: [],
                notHoldingAtMs: null,
                runLive: false,
                released: null,
                escalation: null,
              },
            ]
          : [],
      },
    };
    const stopRequestId = FactoryRequestId.make("request-stop-hold");
    // Parking lives with the request's Stopped steps, beside either composer.
    return (
      <>
        <FactoryStopHolds
          connection={stopHoldsConnection}
          environmentId={environmentId}
          requestId={stopRequestId}
        />
        <FactoryComposerSlot
          connection={stopHoldsConnection}
          environmentId={environmentId}
          requestId={stopRequestId}
          viewedThreadId={web.threadId}
          draftTarget={scopeThreadRef(environmentId, web.threadId)}
          offline={false}
        />
      </>
    );
  };
  await using screen = await render(held(false));
  await userEvent.type(screen.getByRole("textbox"), "Use the red icon");
  await userEvent.click(screen.getByRole("button", { name: "Steer Web builder" }));
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  const first = sends[0]!;
  expect(first.releasesStop).toBeUndefined();
  await expect
    .element(screen.getByTestId("factory-command-status"))
    .toHaveTextContent("Unsent: the factory has not received this yet");

  await screen.rerender(held(true));
  // Parked, it moves from the composer's list to the request's Stopped steps (Fable 04:47 UTC).
  await expect
    .element(screen.getByTestId("factory-parked-send"))
    .toHaveTextContent(
      "To Web builder: Use the red iconNot sent: you stopped this step after writing itSend it anyway and let the step run againWithdraw it",
    );
  await expect.element(screen.getByTestId("factory-command-status")).not.toBeInTheDocument();

  await userEvent.type(screen.getByRole("textbox"), "Try again");
  await userEvent.click(
    screen.getByRole("button", { name: "Steer Web builder and let it run again" }),
  );
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  expect(sends[1]!.releasesStop).toBe(stopId);

  await userEvent.click(
    screen.getByRole("button", { name: "Send it anyway and let the step run again" }),
  );
  await vi.waitFor(() => expect(sends).toHaveLength(3));
  expect(sends[2]).toEqual({ ...first, releasesStop: stopId });
});
