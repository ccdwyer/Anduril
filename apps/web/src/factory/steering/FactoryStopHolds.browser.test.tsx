import "../../index.css";
import { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SteeringAuthorId, type SteeringSend } from "@t3tools/contracts/factorySteering";
import type {
  SteeringFailedStopView,
  SteeringStopHoldView,
} from "@t3tools/contracts/factorySteeringRpc";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import type { FactoryComposerConnection } from "./FactoryComposerSlot";
import { FactoryStopHolds } from "./FactoryStopHolds";
import { SteeringRefusal } from "./steeringConnection";
import {
  claimSteeringResend,
  enqueueSteeringSend,
  parkSteeringSends,
  settleSteeringSend,
} from "./steeringOutbox";
import {
  selectSteeringOutbox,
  steeringOutboxKey,
  useSteeringOutboxStore,
} from "./steeringOutboxStore";

const stopId = CommandId.make("stop:1");
const ids = {
  environmentId: EnvironmentId.make("environment-local"),
  requestId: FactoryRequestId.make("request-strip"),
};
const pm = SteeringAuthorId.make("pm:alice");

const hold = (overrides: Partial<SteeringStopHoldView> = {}): SteeringStopHoldView => ({
  commandId: stopId,
  stepId: FactoryStepId.make("step:ios"),
  label: "iOS build",
  stoppedAtMs: 5,
  settledBy: "interrupt_requested",
  state: "holding",
  reapplied: [],
  notHoldingAtMs: null,
  runLive: false,
  released: null,
  escalation: null,
  ...overrides,
});

const connection = (
  stopHolds: ReadonlyArray<SteeringStopHoldView>,
  transport: Partial<FactoryComposerConnection["transport"]> = {},
  author: SteeringAuthorId | null = pm,
  failedStops: ReadonlyArray<SteeringFailedStopView> = [],
): FactoryComposerConnection => ({
  snapshot: {
    // Q1: the strip shows while nothing runs.
    active: false,
    intentRevision: FactoryIntentRevision.make(0),
    controlMode: "open",
    controlReason: null,
    controlSetAtMs: null,
    liftIncomplete: null,
    unconfirmedContinuations: null,
    targets: [],
    rootNotRunning: false,
    records: [],
    unheldSends: [],
    unrecordedAgentMessages: [],
    detectionGaps: [],
    stopHolds,
    failedStops,
  },
  author,
  transport: {
    send: async () => ({ type: "unknown" }),
    confirm: async () => {},
    withdraw: async () => {},
    clarify: async () => {},
    stop: async () => "delivered",
    escalate: async () => {},
    releaseStop: async () => "released",
    ...transport,
  },
  formatServerTime: (ms) => `t${ms}`,
  formatServerDateTime: (ms) => `t${ms}`,
});

it("shows nothing when no step was stopped", async () => {
  await using screen = await render(<FactoryStopHolds {...ids} connection={connection([])} />);
  await expect
    .element(screen.getByRole("region", { name: "Stopped steps" }))
    .not.toBeInTheDocument();
});

// Fable 04:19 UTC: "Stopped" comes only from runLive, never from how the Stop settled.
it("says Stop sent while a run is live and Stopped once none is, and lets the step run again", async () => {
  const releaseStop = vi.fn(async () => "released" as const);
  await using live = await render(
    <FactoryStopHolds
      {...ids}
      connection={connection([hold({ runLive: true })], { releaseStop })}
    />,
  );
  await expect
    .element(live.getByTestId("factory-stop-hold"))
    .toHaveTextContent(
      "Stop sent at t5: the factory asked the run to stop. Corrections to this step are held",
    );
  await userEvent.click(live.getByRole("button", { name: "Let this step run again" }));
  expect(releaseStop).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Keep Stop" }));
  expect(releaseStop).not.toHaveBeenCalled();
  await userEvent.click(live.getByRole("button", { name: "Let this step run again" }));
  await userEvent.click(page.getByRole("button", { name: "Release Stop" }));
  expect(releaseStop).toHaveBeenCalledWith(stopId);
  await expect
    .element(live.getByRole("button", { name: "Let this step run again" }))
    .toBeDisabled();
  await live.unmount();

  await using stopped = await render(
    <FactoryStopHolds {...ids} connection={connection([hold({ settledBy: "no_open_turn" })])} />,
  );
  await expect
    .element(stopped.getByTestId("factory-stop-hold"))
    .toHaveTextContent(
      "Stopped. The Stop was sent at t5; it stays stopped until it is releasedThe agent had no turn open when the Stop arrived",
    );
});

it("lets the original author escalate a failed hold after losing release access", async () => {
  const escalate = vi.fn(async () => {});
  const original = connection([hold({ state: "not_holding", canEscalate: true })], { escalate });
  await using screen = await render(
    <FactoryStopHolds
      {...ids}
      connection={{ ...original, snapshot: { ...original.snapshot, canStop: false } }}
    />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Let this step run again" }))
    .not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Escalate to the project owner" }));
  expect(escalate).toHaveBeenCalledWith(stopId);
});

it("offers Escalate for a Stop that is not holding, once, and names the factory's own stops", async () => {
  const escalate = vi.fn(async () => {});
  const reapplied = [
    { attemptId: FactoryAttemptId.make("attempt:2"), atMs: 6, inferredInFlight: true },
    { attemptId: FactoryAttemptId.make("attempt:3"), atMs: 9, inferredInFlight: false },
  ];
  await using screen = await render(
    <FactoryStopHolds
      {...ids}
      connection={connection([hold({ state: "not_holding", notHoldingAtMs: 9, reapplied })], {
        escalate,
      })}
    />,
  );
  await expect
    .element(screen.getByTestId("factory-stop-hold"))
    .toHaveTextContent(
      "Stop is not holding: the run restarted, or kept running, after the factory asked it to stop" +
        "A message sent before the Stop likely restarted the step; the factory asked it to stop again at t6" +
        "A run restarted after the Stop; the factory asked it to stop again at t9",
    );
  await userEvent.click(screen.getByRole("button", { name: "Escalate to the project owner" }));
  expect(escalate).toHaveBeenCalledWith(stopId);
  await screen.unmount();

  const owner = SteeringAuthorId.make("environment-owner");
  await using escalated = await render(
    <FactoryStopHolds
      {...ids}
      connection={connection([
        hold({ state: "not_holding", escalation: { by: pm, recipient: owner, atMs: 11 } }),
      ])}
    />,
  );
  await expect
    .element(escalated.getByTestId("factory-stop-hold"))
    .toHaveTextContent(
      "Stop is not holding: the run restarted, or kept running, after the factory asked it to stopEscalated to the project owner at t11",
    );
  await expect
    .element(escalated.getByRole("button", { name: "Escalate to the project owner" }))
    .not.toBeInTheDocument();
});

// Known limit (Fable 02:47 UTC): a release does not cancel an interrupt already under way.
it("keeps a released Stop listed, with a factory stop that landed after the release", async () => {
  await using screen = await render(
    <FactoryStopHolds
      {...ids}
      connection={connection([
        hold({
          state: "released",
          released: { by: pm, sendCommandId: null, atMs: 7 },
          reapplied: [
            { attemptId: FactoryAttemptId.make("attempt:2"), atMs: 8, inferredInFlight: false },
          ],
        }),
      ])}
    />,
  );
  await expect
    .element(screen.getByTestId("factory-stop-hold"))
    .toHaveTextContent(
      "Released by you at t7; the step can run againThe factory had already asked it to stop at t8",
    );
  await expect
    .element(screen.getByRole("button", { name: "Let this step run again" }))
    .not.toBeInTheDocument();
});

it("offers no action to a session that cannot steer", async () => {
  await using screen = await render(
    <FactoryStopHolds {...ids} connection={connection([hold()], {}, null)} />,
  );
  await expect.element(screen.getByTestId("factory-stop-hold")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Let this step run again" }))
    .not.toBeInTheDocument();
});

// Fable 04:47 UTC (S9): a parked correction is listed here with both actions, also while the stock
// composer is shown (the request has no active run).
it("lists a parked correction with Send it anyway and Withdraw it under the stock composer", async () => {
  const requestId = FactoryRequestId.make("request-strip-parked");
  const key = steeringOutboxKey(ids.environmentId, requestId);
  const parkedSend = (id: string): SteeringSend => ({
    commandId: CommandId.make(id),
    author: pm,
    requestId,
    target: { stepId: hold().stepId, seenAttemptId: FactoryAttemptId.make("attempt:1") },
    expectedIntentRevision: FactoryIntentRevision.make(0),
    kind: "steer",
    content: `Use the red icon (${id})`,
  });
  useSteeringOutboxStore.getState().update(key, () =>
    parkSteeringSends(
      [parkedSend("command:a"), parkedSend("command:b")].reduce(
        (outbox, send) => enqueueSteeringSend(outbox, { send, targetLabel: "iOS build", now: 1 }),
        [] as ReturnType<typeof enqueueSteeringSend>,
      ),
      new Map([[hold().stepId as string, stopId]]),
    ),
  );
  const sends: Array<SteeringSend> = [];
  const send = vi.fn(async (sent: SteeringSend) => {
    sends.push(sent);
    return { type: "unknown" as const };
  });
  const withdraw = vi.fn(async () => {});
  await using other = await render(
    <FactoryStopHolds
      {...ids}
      requestId={requestId}
      connection={connection([hold()], { send, withdraw }, SteeringAuthorId.make("another-pm"))}
    />,
  );
  await expect.element(other.getByTestId("factory-parked-send").first()).not.toBeInTheDocument();
  await other.unmount();
  await using screen = await render(
    <FactoryStopHolds
      {...ids}
      requestId={requestId}
      connection={connection([hold()], { send, withdraw })}
    />,
  );
  const rows = screen.getByTestId("factory-parked-send");
  await expect
    .element(rows.first())
    .toHaveTextContent(
      "To iOS build: Use the red icon (command:a)Not sent: you stopped this step after writing itSend it anyway and let the step run againWithdraw it",
    );

  await userEvent.click(
    rows.first().getByRole("button", { name: "Send it anyway and let the step run again" }),
  );
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  expect(sends[0]).toEqual({ ...parkedSend("command:a"), releasesStop: stopId });

  await userEvent.click(screen.getByRole("button", { name: "Withdraw it" }));
  await vi.waitFor(() =>
    expect(
      selectSteeringOutbox(key)(useSteeringOutboxStore.getState()).map(
        (entry) => entry.send.commandId,
      ),
    ).toEqual([CommandId.make("command:a")]),
  );
  // A Send never attempted is dropped here alone: nothing is sent or withdrawn (F3/F4).
  expect(sends).toHaveLength(1);
  expect(withdraw).not.toHaveBeenCalled();
});

// Sol confirm S1/S9: under the stock composer the list reads the server's records itself, so a
// parked Send the server already has shows its receipt, and a step_stopped one can be withdrawn.
it("settles a parked Send from the server's record and offers Withdraw on its step_stopped row", async () => {
  const requestId = FactoryRequestId.make("request-strip-settled");
  const key = steeringOutboxKey(ids.environmentId, requestId);
  const commandId = CommandId.make("command:settled");
  const sent: SteeringSend = {
    commandId,
    author: pm,
    requestId,
    target: { stepId: hold().stepId, seenAttemptId: FactoryAttemptId.make("attempt:1") },
    expectedIntentRevision: FactoryIntentRevision.make(0),
    kind: "steer",
    content: "Use the red icon",
  };
  useSteeringOutboxStore
    .getState()
    .update(key, () =>
      parkSteeringSends(
        enqueueSteeringSend([], { send: sent, targetLabel: "iOS build", now: 1 }),
        new Map([[hold().stepId as string, stopId]]),
      ),
    );
  const withdraw = vi.fn(async () => {});
  const send = vi.fn(async () => ({ type: "unknown" as const }));
  const base = connection([hold()], { withdraw, send });
  const settled: FactoryComposerConnection = {
    ...base,
    snapshot: {
      ...base.snapshot,
      records: [
        {
          send: sent,
          receipt: {
            commandId,
            requestId,
            kind: "steer",
            receiptOrder: 0,
            deliveryState: "blocked",
            targetAttemptId: FactoryAttemptId.make("attempt:1"),
            retargetedFromAttemptId: null,
            currentIntentRevision: null,
            undeliverableReason: null,
            holds: [],
            stopRelease: { outcome: "missing", named: null, heldBy: stopId },
          },
          status: {
            blockedReason: "step_stopped",
            toolWait: null,
            deliveryLevel: null,
            continued: false,
            notApplied: null,
            verified: null,
            escalation: null,
            escalationRecipient: null,
            escalationRecipientMissingReason: null,
            blockedEscalation: null,
            duplicateAtMs: null,
            stoppedBy: null,
            withdrawnTooLate: false,
          },
          confirmation: null,
        },
      ],
    },
  };
  await using screen = await render(
    <FactoryStopHolds {...ids} requestId={requestId} connection={settled} />,
  );
  await expect
    .element(screen.getByTestId("factory-blocked-send"))
    .toHaveTextContent(
      "To iOS build: Use the red iconBlocked, not sent: the step is stoppedWithdraw",
    );
  await expect.element(screen.getByTestId("factory-parked-send")).not.toBeInTheDocument();
  await screen.rerender(
    <FactoryStopHolds
      {...ids}
      requestId={requestId}
      connection={{
        ...settled,
        snapshot: {
          ...settled.snapshot,
          stopHolds: [
            hold({ state: "released", released: { by: pm, sendCommandId: null, atMs: 7 } }),
          ],
        },
      }}
    />,
  );
  await expect
    .element(screen.getByTestId("factory-blocked-send"))
    .toHaveTextContent(
      "To iOS build: Use the red iconThe step was stopped. This correction was blocked and will not be sent automatically.Withdraw",
    );
  await userEvent.click(screen.getByRole("button", { name: "Withdraw", exact: true }));
  // Fable 04:56 UTC: a correction the server holds is withdrawn on the server, never only here.
  expect(withdraw).toHaveBeenCalledWith(commandId);
  expect(
    selectSteeringOutbox(key)(useSteeringOutboxStore.getState()).map((entry) => [
      entry.send.commandId,
      entry.transport,
    ]),
  ).toEqual([[commandId, "received"]]);
  await expect.element(screen.getByRole("button", { name: "Withdraw it" })).not.toBeInTheDocument();
  // Fable 05:06 UTC: a correction the server holds shows only buttons that do something.
  await expect
    .element(screen.getByRole("button", { name: /Send it anyway/ }))
    .not.toBeInTheDocument();
  expect(send).not.toHaveBeenCalled();
});

// Fable 04:19 UTC: a Stop that did not take is listed until the server closes it; Stop again is a
// new Stop, since a later delivery under the failed Stop's id never closes the notice (Steering H4).
it("lists a Stop that did not take and sends Stop again as a new Stop", async () => {
  const failedStop: SteeringFailedStopView = {
    commandId: CommandId.make("stop:failed"),
    stepId: hold().stepId,
    label: "iOS build",
    failedAtMs: 5,
    settledBy: "startup",
  };
  const calls: Array<Parameters<FactoryComposerConnection["transport"]["stop"]>[0]> = [];
  const stop = vi.fn(async (call: (typeof calls)[number]) => {
    calls.push(call);
    return calls.length === 2 ? ("delivered" as const) : ("unanswered" as const);
  });
  await using screen = await render(
    <FactoryStopHolds {...ids} connection={connection([], { stop }, pm, [failedStop])} />,
  );
  await expect
    .element(screen.getByTestId("factory-failed-stop"))
    .toHaveTextContent(
      "iOS buildThe Stop did not take at t5: the step may still be runningThe factory restarted before the Stop reached the runStop again",
    );
  await userEvent.click(screen.getByRole("button", { name: "Stop again" }));
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]).toMatchObject({ requestId: ids.requestId, stepId: failedStop.stepId });
  expect(calls[0]?.commandId).not.toBe(failedStop.commandId);
  await userEvent.click(screen.getByRole("button", { name: "Stop again" }));
  expect(calls[1]).toEqual(calls[0]);
  await userEvent.click(screen.getByRole("button", { name: "Stop again" }));
  expect(calls).toHaveLength(3);
  expect(calls[2]?.commandId).not.toBe(calls[1]?.commandId);
  await screen.rerender(
    <FactoryStopHolds
      {...ids}
      connection={connection([], { stop }, SteeringAuthorId.make("pm:bob"), [failedStop])}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Stop again" }));
  expect(calls).toHaveLength(4);
  expect(calls[3]?.commandId).not.toBe(calls[2]?.commandId);
  await screen.unmount();

  await using viewer = await render(
    <FactoryStopHolds {...ids} connection={connection([], {}, null, [failedStop])} />,
  );
  await expect.element(viewer.getByTestId("factory-failed-stop")).toBeVisible();
  await expect.element(viewer.getByRole("button", { name: "Stop again" })).not.toBeInTheDocument();
});

/** A parked Send that went out once with no reply: the server may have it on record. */
const parkAttempted = (requestId: FactoryRequestId, commandIds: ReadonlyArray<string>) => {
  const sends = commandIds.map((id): SteeringSend => ({
    commandId: CommandId.make(id),
    author: pm,
    requestId,
    target: { stepId: hold().stepId, seenAttemptId: FactoryAttemptId.make("attempt:1") },
    expectedIntentRevision: FactoryIntentRevision.make(0),
    kind: "steer",
    content: `Use the red icon (${id})`,
  }));
  const outbox = sends.reduce(
    (current, send) => {
      const queued = enqueueSteeringSend(current, { send, targetLabel: "iOS build", now: 1 });
      const { outbox: inFlight } = claimSteeringResend(queued, send.commandId);
      return settleSteeringSend(inFlight, send.commandId, { type: "unknown", attempt: 1 });
    },
    [] as ReturnType<typeof enqueueSteeringSend>,
  );
  const key = steeringOutboxKey(ids.environmentId, requestId);
  useSteeringOutboxStore
    .getState()
    .update(key, () => parkSteeringSends(outbox, new Map([[hold().stepId as string, stopId]])));
  return { key, sends };
};

/** The server's record of a Send it blocked because its step is stopped. */
const stepStoppedRecord = (sent: SteeringSend) => ({
  send: sent,
  receipt: {
    commandId: sent.commandId,
    requestId: sent.requestId,
    kind: sent.kind,
    receiptOrder: 0,
    deliveryState: "blocked" as const,
    targetAttemptId: FactoryAttemptId.make("attempt:1"),
    retargetedFromAttemptId: null,
    currentIntentRevision: null,
    undeliverableReason: null,
    holds: [],
    stopRelease: { outcome: "missing" as const, named: null, heldBy: stopId },
  },
  status: {
    blockedReason: "step_stopped" as const,
    toolWait: null,
    deliveryLevel: null,
    continued: false,
    notApplied: null,
    verified: null,
    escalation: null,
    escalationRecipient: null,
    escalationRecipientMissingReason: null,
    blockedEscalation: null,
    duplicateAtMs: null,
    stoppedBy: null,
    withdrawnTooLate: false,
  },
  confirmation: null,
});

it("keeps an expired tool wait visible under the stock composer until it is resolved", async () => {
  const requestId = FactoryRequestId.make("request-strip-expired");
  const { sends } = parkAttempted(requestId, ["command:expired"]);
  const sent = sends[0];
  if (!sent) throw new Error("nothing parked");
  const record = stepStoppedRecord(sent);
  const base = connection([]);
  const strip = (deliveryState: "blocked" | "withdrawn") => (
    <FactoryStopHolds
      {...ids}
      requestId={requestId}
      connection={{
        ...base,
        snapshot: {
          ...base.snapshot,
          records: [
            {
              ...record,
              receipt: { ...record.receipt, deliveryState, stopRelease: null },
              status: { ...record.status, blockedReason: "tool_wait_deadline" },
            },
          ],
        },
      }}
    />
  );
  await using screen = await render(strip("blocked"));
  const region = screen.getByRole("region", { name: "Blocked corrections" });
  await expect
    .element(region)
    .toHaveTextContent(
      "Blocked correctionsTo iOS build: Use the red icon (command:expired)Not sent. The wait for a running tool expired. Review the step before sending this correction again.",
    );
  await expect.element(region.getByRole("button")).not.toBeInTheDocument();
  await screen.rerender(strip("withdrawn"));
  await expect.element(region).not.toBeInTheDocument();
});

// Fable 05:00 UTC (F3/F4), test (i): an attempted Send whose reply was lost, before its record
// loads, is withdrawn on the server; one the server never got is dropped here.
it("withdraws an attempted parked Send on the server before dropping it", async () => {
  const requestId = FactoryRequestId.make("request-strip-attempted");
  const { key } = parkAttempted(requestId, ["command:held", "command:never"]);
  let confirmHeld = () => {};
  const withdraw = vi.fn(async (commandId: CommandId) => {
    if (commandId === CommandId.make("command:never")) {
      throw new SteeringRefusal({ reason: "not_found" });
    }
    await new Promise<void>((resolve) => {
      confirmHeld = resolve;
    });
  });
  const send = vi.fn(async () => ({ type: "unknown" as const }));
  await using screen = await render(
    <FactoryStopHolds
      {...ids}
      requestId={requestId}
      connection={connection([hold()], { withdraw, send })}
    />,
  );
  const outboxIds = () =>
    selectSteeringOutbox(key)(useSteeringOutboxStore.getState()).map(
      (entry) => entry.send.commandId,
    );
  const heldRow = screen.getByTestId("factory-parked-send").first();
  await userEvent.click(heldRow.getByRole("button", { name: "Withdraw it" }));
  expect(withdraw).toHaveBeenCalledWith(CommandId.make("command:held"));
  // Sol S2: until the server answers, neither action can move the row.
  await expect
    .element(heldRow.getByRole("button", { name: "Send it anyway and let the step run again" }))
    .toBeDisabled();
  await expect.element(heldRow.getByRole("button", { name: "Withdraw it" })).toBeDisabled();
  confirmHeld();
  await vi.waitFor(() => expect(outboxIds()).toEqual([CommandId.make("command:never")]));
  await userEvent.click(screen.getByRole("button", { name: "Withdraw it" }));
  expect(withdraw).toHaveBeenLastCalledWith(CommandId.make("command:never"));
  await vi.waitFor(() => expect(outboxIds()).toEqual([]));
  expect(send).not.toHaveBeenCalled();
});

// F3/F4 test (ii): with no answer from the server the row stays and says the withdrawal is not
// confirmed; it is never shown as withdrawn.
it("keeps an attempted parked Send when the server does not confirm its withdrawal", async () => {
  const requestId = FactoryRequestId.make("request-strip-unreachable");
  const {
    key,
    sends: [sent],
  } = parkAttempted(requestId, ["command:unreachable"]);
  const withdraw = vi.fn(async () => {
    throw new SteeringRefusal({ reason: "no_answer" });
  });
  const base = connection([hold()], { withdraw });
  await using screen = await render(
    <FactoryStopHolds {...ids} requestId={requestId} connection={base} />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Withdraw it" }));
  await expect
    .element(screen.getByTestId("factory-parked-send"))
    .toHaveTextContent(
      "To iOS build: Use the red icon (command:unreachable)Not sent: you stopped this step after writing it" +
        "Not withdrawn yet: the factory did not confirm the withdrawal, so it may still have this correction" +
        "Send it anyway and let the step run againWithdraw it",
    );
  expect(
    selectSteeringOutbox(key)(useSteeringOutboxStore.getState()).map((entry) => entry.transport),
  ).toEqual(["parked"]);
  await expect.element(screen.getByRole("button", { name: "Withdraw it" })).toBeEnabled();

  // Sol S3: the server's record arrives; the row shows its state and still says so.
  if (sent === undefined) throw new Error("nothing parked");
  await screen.rerender(
    <FactoryStopHolds
      {...ids}
      requestId={requestId}
      connection={{
        ...base,
        snapshot: { ...base.snapshot, records: [stepStoppedRecord(sent)] },
      }}
    />,
  );
  await expect
    .element(screen.getByTestId("factory-blocked-send"))
    .toHaveTextContent(
      "To iOS build: Use the red icon (command:unreachable)Blocked, not sent: the step is stopped" +
        "Not withdrawn yet: the factory did not confirm the withdrawal, so it may still have this correction" +
        "Withdraw",
    );
});

// Sol S5, S6 and S8: a withdrawal with no reply reads as not confirmed at its deadline and both
// actions come back; a late reply from that attempt never unlocks or marks a newer one, also after
// the strip mounts again, yet a confirmed one still settles.
it("reads a withdrawal with no reply as not confirmed, and lets only the latest attempt unlock", async () => {
  const requestId = FactoryRequestId.make("request-strip-silent");
  const { key } = parkAttempted(requestId, ["command:silent"]);
  const replies: Array<{
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  const withdraw = vi.fn(
    () => new Promise<void>((resolve, reject) => replies.push({ resolve, reject })),
  );
  const strip = () => (
    <FactoryStopHolds
      {...ids}
      requestId={requestId}
      connection={connection([hold()], { withdraw })}
    />
  );
  const first = await render(strip());
  await expect.element(first.getByRole("button", { name: "Withdraw it" })).toBeVisible();
  using _timers = fakeTimers();
  await act(() =>
    (first.getByRole("button", { name: "Withdraw it" }).element() as HTMLElement).click(),
  );
  await first.unmount();

  // The thread is opened again while the withdrawal waits: the row is still locked.
  await using screen = await render(strip());
  const withdrawIt = screen.getByRole("button", { name: "Withdraw it" });
  const sendAnyway = screen.getByRole("button", {
    name: "Send it anyway and let the step run again",
  });
  const note = screen.getByTestId("factory-command-withdraw-unconfirmed");
  await expect.element(withdrawIt).toBeDisabled();
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  await expect.element(note).toBeVisible();
  await expect.element(withdrawIt).toBeEnabled();
  await expect.element(sendAnyway).toBeEnabled();

  // A second attempt; the first one's late failure leaves it locked and unmarked.
  await act(() => (withdrawIt.element() as HTMLElement).click());
  await expect.element(note).not.toBeInTheDocument();
  await act(() => replies[0]?.reject(new SteeringRefusal({ reason: "no_answer" })));
  await expect.element(note).not.toBeInTheDocument();
  await expect.element(withdrawIt).toBeDisabled();
  await expect.element(sendAnyway).toBeDisabled();

  // The second attempt is confirmed: the correction is withdrawn.
  await act(() => replies[1]?.resolve());
  expect(selectSteeringOutbox(key)(useSteeringOutboxStore.getState())).toEqual([]);
});

const RELEASE =
  "Sending it again needs the step released first: let this step run again, then send it";

/** The server's record of a Send its Stop caught on the way to the agent (`stoppedBy`). */
const caughtRecord = (
  requestId: FactoryRequestId,
  id: string,
  blockedReason: "ran_after_turn" | null,
  receiptOrder: number,
) => {
  const sent: SteeringSend = {
    commandId: CommandId.make(id),
    author: pm,
    requestId,
    target: { stepId: hold().stepId, seenAttemptId: FactoryAttemptId.make("attempt:1") },
    expectedIntentRevision: FactoryIntentRevision.make(0),
    kind: "steer",
    content: `Reply BRAVO (${id})`,
  };
  const record = stepStoppedRecord(sent);
  return {
    ...record,
    receipt: {
      ...record.receipt,
      receiptOrder,
      deliveryState: blockedReason === null ? ("delivered" as const) : ("blocked" as const),
      stopRelease: null,
    },
    status: { ...record.status, blockedReason, stoppedBy: stopId },
  };
};

const withRecords = (
  base: FactoryComposerConnection,
  records: FactoryComposerConnection["snapshot"]["records"],
  active = false,
): FactoryComposerConnection => ({ ...base, snapshot: { ...base.snapshot, active, records } });

// Fable 05:48 UTC (observation b of the live recheck): under the stock composer the strip lists
// each correction its Stop caught, including one Claude took up in a restarted run (`ran_after_turn`),
// says only what is known (Sol S1/S2), and that sending it again needs the step released first.
it("lists corrections a Stop caught under that step's Stop while the stock composer is shown", async () => {
  const requestId = FactoryRequestId.make("request-strip-caught");
  const records = [
    caughtRecord(requestId, "command:restarted", "ran_after_turn", 0),
    caughtRecord(requestId, "command:handed", null, 1),
  ];
  const restopped = hold({
    reapplied: [{ attemptId: FactoryAttemptId.make("attempt:2"), atMs: 8, inferredInFlight: true }],
  });
  const strip = (stopHold: SteeringStopHoldView) => (
    <FactoryStopHolds
      {...ids}
      requestId={requestId}
      connection={withRecords(connection([stopHold]), records)}
    />
  );
  await using screen = await render(strip(restopped));
  const rows = screen.getByTestId("factory-caught-send");
  const restarted = "To step:ios: Reply BRAVO (command:restarted)";
  const handed = "To step:ios: Reply BRAVO (command:handed)";
  await expect
    .element(rows.first())
    .toHaveTextContent(
      `${restarted}It reached the agent as the step was being stopped. The step restarted with it, and the factory stopped it again at t8${RELEASE}`,
    );
  // Routed or waiting on a tool is not proof it reached the agent (Sol S1).
  await expect
    .element(rows.nth(1))
    .toHaveTextContent(
      `${handed}Stopped: your Stop caught this on its way to the agent. It is not sent again${RELEASE}`,
    );
  // Nothing here sends it: the server never resends a caught correction.
  await expect.element(screen.getByRole("button", { name: /Send/ })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /Withdraw/ })).not.toBeInTheDocument();

  // While a run of the step is live, the factory has only asked it to stop.
  await screen.rerender(strip({ ...restopped, runLive: true }));
  await expect
    .element(rows.first())
    .toHaveTextContent(
      `${restarted}It reached the agent as the step was being stopped. The step restarted with it, and the factory asked it to stop again at t8${RELEASE}`,
    );
  await expect
    .element(rows.nth(1))
    .toHaveTextContent(
      `${handed}Stop sent: your Stop caught this on its way to the agent. It is not sent again${RELEASE}`,
    );

  // With no record of this Stop stopping the restart, "stopped again" is not said (Sol S2).
  await screen.rerender(strip(hold()));
  await expect
    .element(rows.first())
    .toHaveTextContent(
      `${restarted}It reached the agent as the step was being stopped, and the step restarted with it${RELEASE}`,
    );

  // Once released, the step can run again, so the release line goes from both rows (Sol S4).
  await screen.rerender(
    strip({ ...restopped, state: "released", released: { by: pm, sendCommandId: null, atMs: 9 } }),
  );
  await expect
    .element(rows.first())
    .toHaveTextContent(
      `${restarted}It reached the agent as the step was being stopped. The step restarted with it, and the factory asked it to stop again at t8`,
    );
  await expect
    .element(rows.nth(1))
    .toHaveTextContent(
      `${handed}Stopped: your Stop caught this on its way to the agent. It is not sent again`,
    );
});

// Sol S3: the same caught correction goes from the strip once a factory run is active, where the
// factory composer shows it.
it("leaves caught corrections to the factory composer while a factory run is active", async () => {
  const requestId = FactoryRequestId.make("request-strip-caught-active");
  const records = [caughtRecord(requestId, "command:active", "ran_after_turn", 0)];
  const strip = (active: boolean) => (
    <FactoryStopHolds
      {...ids}
      requestId={requestId}
      connection={withRecords(connection([hold()]), records, active)}
    />
  );
  await using screen = await render(strip(false));
  await expect.element(screen.getByTestId("factory-caught-send")).toBeVisible();
  await screen.rerender(strip(true));
  await expect.element(screen.getByTestId("factory-stop-hold")).toBeVisible();
  await expect.element(screen.getByTestId("factory-caught-send")).not.toBeInTheDocument();
});

it("discards release consent on a replacement Stop and keeps a factory freeze visible after release", async () => {
  const releaseStop = vi.fn(async () => "released" as const);
  const newer = CommandId.make("stop:replacement");
  const strip = (holds: SteeringStopHoldView[], controlMode: "drain" | "freeze" = "freeze") => {
    const base = connection(holds, { releaseStop });
    return (
      <FactoryStopHolds
        {...ids}
        connection={{
          ...base,
          snapshot: {
            ...base.snapshot,
            controlMode,
            controlReason: "Release audit",
            controlSetAtMs: 4,
          },
        }}
      />
    );
  };
  await using screen = await render(strip([hold()]));
  expect(screen.getByRole("region").element().textContent).toContain("Release audit");
  await userEvent.click(screen.getByRole("button", { name: "Review step release" }));
  expect(page.getByRole("alertdialog").element().textContent).toContain("Factory frozen");
  await screen.rerender(strip([hold({ commandId: newer })]));
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(releaseStop).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Review step release" }));
  await userEvent.click(page.getByRole("button", { name: "Release Stop" }));
  expect(releaseStop).toHaveBeenCalledExactlyOnceWith(newer);
  await screen.rerender(
    strip([
      hold({
        commandId: newer,
        state: "released",
        released: { by: pm, sendCommandId: null, atMs: 7 },
      }),
    ]),
  );
  expect(screen.getByTestId("factory-stop-hold").element().textContent).toContain(
    "New turns still wait",
  );
  await screen.rerender(strip([], "drain"));
  expect(screen.getByRole("region", { name: "Factory controls" }).element().textContent).toContain(
    "Existing requests can continue",
  );
});

it("says a global operator lifts a freeze, not the project owner", async () => {
  const base = connection([]);
  await using screen = await render(
    <FactoryStopHolds
      {...ids}
      connection={{
        ...base,
        snapshot: {
          ...base.snapshot,
          controlMode: "freeze",
          controlReason: "Bad deploy",
          controlSetAtMs: 4,
        },
      }}
    />,
  );
  const text = screen.getByRole("region", { name: "Factory controls" }).element().textContent;
  expect(text).toContain(
    "New builds, workflows and tasks due on a schedule wait until a global operator lifts the freeze, or the environment owner where project roles are off. Chats you start during a freeze still run and cost money. Chats from before wait. After a restart, a running build may start another paid turn.",
  );
  expect(text).not.toContain("project owner");
});
