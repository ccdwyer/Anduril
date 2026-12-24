import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SteeringAuthorId, type SteeringSend } from "@t3tools/contracts/factorySteering";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import type { FactoryComposerTarget } from "./factoryComposerModel";
import { FactoryComposerSlot, type FactoryComposerConnection } from "./FactoryComposerSlot";
import { FactoryStopHolds } from "./FactoryStopHolds";
import { TicketStop } from "../workspace/FeatureTickets";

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
  scopedRequest = requestId,
) => (
  <FactoryComposerSlot
    connection={connection(targets, sends, stop)}
    environmentId={environmentId}
    requestId={scopedRequest}
    viewedThreadId={viewed.threadId}
    draftTarget={scopeThreadRef(environmentId, viewed.threadId)}
    offline={false}
  />
);

const addressIos = async (screen: Awaited<ReturnType<typeof render>>, text: string) => {
  await userEvent.click(screen.getByRole("button", { name: "Change" }));
  const iosOption = screen.getByRole("radio", { name: /iOS builder/ });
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

it("keeps pending Stop retries separate for each server, request and PM", async () => {
  const calls: CommandId[] = [];
  const stop: FactoryComposerConnection["transport"]["stop"] = async ({ commandId }) => {
    calls.push(commandId);
    return "unanswered";
  };
  const show = (server: string, request: string, pm: string) => {
    const environment = EnvironmentId.make(server);
    return (
      <FactoryComposerSlot
        connection={{ ...connection([root, web], [], stop), author: SteeringAuthorId.make(pm) }}
        environmentId={environment}
        requestId={FactoryRequestId.make(request)}
        viewedThreadId={web.threadId}
        draftTarget={scopeThreadRef(environment, web.threadId)}
        offline={false}
      />
    );
  };
  await using screen = await render(show("local", "first", "alice"));
  const press = () =>
    userEvent.click(screen.getByRole("button", { name: "Stop Web builder" }).first());
  await press();
  await press();
  expect(calls[1]).toBe(calls[0]);
  await screen.rerender(show("remote", "first", "alice"));
  await press();
  await screen.rerender(show("remote", "second", "alice"));
  await press();
  await screen.rerender(show("remote", "second", "bob"));
  await press();
  await screen.rerender(show("local", "first", "alice"));
  await press();
  expect(calls).toHaveLength(6);
  expect(calls[5]).toBe(calls[0]);
  expect(new Set(calls).size).toBe(4);
});

it("uses a new Stop if the builder has moved to a new attempt", async () => {
  const calls: CommandId[] = [];
  const stop: FactoryComposerConnection["transport"]["stop"] = async ({ commandId }) => {
    calls.push(commandId);
    return "unanswered";
  };
  const show = (target: FactoryComposerTarget) =>
    slot(target, [root, target], [], stop, FactoryRequestId.make("replacement-attempt"));
  await using screen = await render(show(web));
  const press = () =>
    userEvent.click(screen.getByRole("button", { name: "Stop Web builder" }).first());
  await press();
  await screen.rerender(show({ ...web, attemptId: FactoryAttemptId.make("attempt:web-2") }));
  await press();
  expect(new Set(calls).size).toBe(2);
});

it("retries the same unanswered Stop from the failed notice and the builder's composer", async () => {
  const calls: CommandId[] = [];
  const base = connection([root, web], [], async ({ commandId }) => {
    calls.push(commandId);
    return calls.length === 2 ? "delivered" : "unanswered";
  });
  const props = {
    environmentId,
    requestId: FactoryRequestId.make("shared-stop"),
    connection: {
      ...base,
      snapshot: {
        ...base.snapshot,
        failedStops: [
          {
            commandId: CommandId.make("failed-stop"),
            stepId: web.stepId,
            label: web.label,
            failedAtMs: 1,
            settledBy: "startup" as const,
          },
        ],
      },
    },
  };
  await using screen = await render(
    <>
      <FactoryStopHolds {...props} />
      <FactoryComposerSlot
        {...props}
        viewedThreadId={web.threadId}
        draftTarget={scopeThreadRef(environmentId, web.threadId)}
        offline={false}
      />
    </>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Stop again" }));
  await userEvent.click(screen.getByRole("button", { name: "Stop Web builder" }).first());
  await userEvent.click(screen.getByRole("button", { name: "Stop again" }));
  expect(calls).toHaveLength(3);
  expect(calls[0]).not.toBe("failed-stop");
  expect(calls[1]).toBe(calls[0]);
  expect(calls[2]).not.toBe(calls[0]);
});

// Sol W8/W9: once a Stop is delivered, a late timeout of an earlier call under the same id never
// brings that id back or asks the PM to press Stop again, so the next press is a new Stop.
it("starts a new Stop after delivery even if earlier calls time out or reject later", async () => {
  const calls: Array<{
    readonly commandId: CommandId;
    readonly resolve: (outcome: "delivered" | "unanswered") => void;
    readonly reject: (error: Error) => void;
  }> = [];
  const stop: FactoryComposerConnection["transport"]["stop"] = (call) =>
    new Promise((resolve, reject) => calls.push({ commandId: call.commandId, resolve, reject }));
  await using screen = await render(slot(web, [root, web, ios], [], stop));
  const stopButton = screen.getByRole("button", { name: "Stop Web builder" }).first();
  await expect.element(stopButton).toBeVisible();

  await act(() => (stopButton.element() as HTMLElement).click());
  await act(() => (stopButton.element() as HTMLElement).click());
  await act(() => (stopButton.element() as HTMLElement).click());
  await act(() => calls[2]?.resolve("delivered"));
  toastAdd.mockClear();
  await act(() => calls[0]?.resolve("unanswered"));
  await act(() => calls[1]?.reject(new Error("Older connection closed")));
  expect(toastAdd).not.toHaveBeenCalled();
  await act(() => (stopButton.element() as HTMLElement).click());

  expect(calls[1]?.commandId).toBe(calls[0]?.commandId);
  expect(calls[2]?.commandId).toBe(calls[0]?.commandId);
  expect(calls[3]?.commandId).not.toBe(calls[0]?.commandId);
  await act(() => calls[3]?.reject(new Error("Current connection closed")));
  expect(toastAdd).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ description: "Current connection closed" }),
  );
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

it("retires an unanswered Stop when a refresh reports that it failed", async () => {
  const calls: CommandId[] = [];
  const base = connection([root, web], [], async ({ commandId }) => {
    calls.push(commandId);
    return "unanswered";
  });
  const show = (failed?: CommandId) => (
    <FactoryComposerSlot
      connection={{
        ...base,
        snapshot: {
          ...base.snapshot,
          failedStops: failed
            ? [
                {
                  commandId: failed,
                  stepId: web.stepId,
                  label: web.label,
                  failedAtMs: 1,
                  settledBy: "startup",
                },
              ]
            : [],
        },
      }}
      environmentId={environmentId}
      requestId={requestId}
      viewedThreadId={web.threadId}
      draftTarget={scopeThreadRef(environmentId, web.threadId)}
      offline={false}
    />
  );
  await using screen = await render(show());
  const press = () =>
    userEvent.click(screen.getByRole("button", { name: "Stop Web builder" }).first());
  await press();
  await screen.rerender(show(CommandId.make("another-stop")));
  await press();
  expect(calls[1]).toBe(calls[0]);
  await screen.rerender(show(calls[0]));
  await screen.rerender(show());
  await press();
  expect(calls).toHaveLength(3);
  expect(calls[2]).not.toBe(calls[0]);
});

// Fable 02:44 UTC, conditions 6 and 7: a Send written before the Stop stops going on its own, and
// a Send the PM makes to the stopped step names its Stop, as the buttons say.
it("parks an earlier unsent Send when its step is stopped, and names the Stop on a new one", async () => {
  const sends: Array<SteeringSend> = [];
  const stopId = CommandId.make("stop:web");
  const held = (stopped: boolean, canStop = true) => {
    const base = connection([root, web], sends);
    const stopHoldsConnection: FactoryComposerConnection = {
      ...base,
      snapshot: {
        ...base.snapshot,
        canStop,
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
  await using screen = await render(held(false, false));
  await expect
    .element(screen.getByRole("button", { name: "Stop Web builder" }).first())
    .not.toBeInTheDocument();
  await userEvent.type(screen.getByRole("textbox"), "Use the red icon");
  await userEvent.click(screen.getByRole("button", { name: "Steer Web builder" }));
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  const first = sends[0]!;
  expect(first.releasesStop).toBeUndefined();
  await expect
    .element(screen.getByTestId("factory-command-status"))
    .toHaveTextContent("No receipt yet. The factory may already have this correction.");

  await screen.rerender(held(true, false));
  await expect
    .element(screen.getByTestId("factory-send-releases"))
    .toHaveTextContent(
      "Web builder is stopped. Only the request's PM or the project owner can let the step run again, so it is still stopped",
    );
  await expect
    .element(screen.getByRole("button", { name: /let .*run again/i }).first())
    .not.toBeInTheDocument();
  await userEvent.type(screen.getByRole("textbox"), "Wait{Enter}");
  await expect.element(screen.getByRole("button", { name: "Steer Web builder" })).toBeDisabled();
  await expect.element(screen.getByRole("textbox")).toHaveValue("Wait");
  expect(sends).toHaveLength(1);
  await userEvent.clear(screen.getByRole("textbox"));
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

it("requires a fresh choice on every restart, even with only one remaining target", async () => {
  const first = child("restart", "Builder");
  const second = { ...first, attemptId: FactoryAttemptId.make("attempt:restart-2") };
  const sends: SteeringSend[] = [];
  const show = (target: FactoryComposerTarget) =>
    slot(first, [target], sends, undefined, FactoryRequestId.make("request-restart"));
  await using screen = await render(show(first));
  await userEvent.type(screen.getByRole("textbox"), "Keep the footer");
  await screen.rerender(show(second));
  expect(screen.getByRole("alert").element().textContent).toContain("restarted");
  await userEvent.keyboard("{Enter}");
  expect(sends).toHaveLength(0);
  await expect.element(screen.getByRole("button", { name: "Steer", exact: true })).toBeDisabled();
  (screen.getByRole("radio", { name: /Builder/ }).element() as HTMLElement).focus();
  await userEvent.keyboard(" ");
  await userEvent.click(screen.getByRole("button", { name: "Steer Builder" }));
  expect(sends.map((send) => send.target)).toEqual([
    { stepId: first.stepId, seenAttemptId: second.attemptId },
  ]);
});

it("restores a refused correction once alongside new text and forces a pick", async () => {
  const target = child("restore", "Restore builder");
  const base = connection([target]);
  const send = vi.fn<FactoryComposerConnection["transport"]["send"]>(async () => ({
    type: "rejected",
    reason: "future_revision",
  }));
  await using screen = await render(
    <FactoryComposerSlot
      connection={{ ...base, transport: { ...base.transport, send } }}
      environmentId={environmentId}
      requestId={FactoryRequestId.make("request-restore")}
      viewedThreadId={target.threadId}
      draftTarget={scopeThreadRef(environmentId, target.threadId)}
      offline={false}
    />,
  );
  const box = screen.getByRole("textbox");
  await userEvent.type(box, "First correction{Enter}");
  await userEvent.type(box, "New text");
  const restore = screen.getByRole("button", { name: "Restore to draft" });
  await userEvent.click(restore);
  await userEvent.click(restore);
  await expect.element(box).toHaveValue("New text\n\nFirst correction");
  await expect.element(screen.getByRole("radio", { name: /Restore builder/ })).toBeInTheDocument();
  await userEvent.type(box, "{Enter}");
  expect(send).toHaveBeenCalledTimes(1);
});

it("leaves carried-over draft text unaddressed on a viewed child", async () => {
  const target = child("carry", "Viewed builder");
  const draft = scopeThreadRef(environmentId, target.threadId);
  const sends: SteeringSend[] = [];
  useComposerDraftStore.getState().setPrompt(draft, "Draft from the previous session");
  await using screen = await render(
    slot(target, [target], sends, undefined, FactoryRequestId.make("request-carry")),
  );
  const box = screen.getByRole("textbox");
  await expect.element(box).toHaveValue("Draft from the previous session");
  await userEvent.type(box, "{Enter}");
  expect(sends).toHaveLength(0);
  await expect.element(screen.getByRole("radio", { name: /Viewed builder/ })).toBeInTheDocument();
});

const ticketConnection = vi.hoisted(() => vi.fn());
vi.mock(import("./useFactoryComposerConnection"), () => ({
  useFactoryComposerConnection: ticketConnection,
}));

it("offers Stop only for the resumed ticket's authorized live attempt", async () => {
  const stop = vi.fn<FactoryComposerConnection["transport"]["stop"]>(async () => "delivered");
  const current = connection([ios, web], [], stop);
  const view = (canStop: boolean, restartAttemptId: FactoryAttemptId) => {
    ticketConnection.mockReturnValue({ ...current, snapshot: { ...current.snapshot, canStop } });
    return (
      <TicketStop
        environmentId={environmentId}
        ticket={{ id: "A", title: "Checkout", requestId, state: "building", restartAttemptId }}
      />
    );
  };
  await using screen = await render(view(false, web.attemptId));
  expect(screen.getByRole("button").query()).toBeNull();
  await screen.rerender(view(true, FactoryAttemptId.make("expired")));
  expect(screen.getByRole("button").query()).toBeNull();
  await screen.rerender(view(true, web.attemptId));
  await userEvent.click(screen.getByRole("button", { name: "Stop Checkout" }));
  expect(ticketConnection).toHaveBeenCalledWith({ environmentId, requestId });
  expect(stop).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ requestId, stepId: web.stepId }),
    expect.any(AbortSignal),
  );
});
