import {
  CommandId,
  EnvironmentId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  SteeringAuthorId,
  type SteeringSend,
  type SteeringStopHoldView,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { FactoryComposerConnection } from "./FactoryComposerSlot";
import { FactoryStopHolds } from "./FactoryStopHolds";
import { enqueueSteeringSend, parkSteeringSends } from "./steeringOutbox";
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
): FactoryComposerConnection => ({
  snapshot: {
    // Q1: the strip shows while nothing runs.
    active: false,
    intentRevision: FactoryIntentRevision.make(0),
    controlMode: "open",
    targets: [],
    rootNotRunning: false,
    records: [],
    unheldSends: [],
    unrecordedAgentMessages: [],
    detectionGaps: [],
    stopHolds,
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
  expect(releaseStop).toHaveBeenCalledWith(stopId);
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
  await using screen = await render(
    <FactoryStopHolds {...ids} requestId={requestId} connection={connection([hold()], { send })} />,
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
  // Withdrawing sends nothing.
  expect(sends).toHaveLength(1);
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
            blockedEscalation: null,
            duplicateAtMs: null,
            stoppedBy: null,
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
  expect(send).not.toHaveBeenCalled();
});
