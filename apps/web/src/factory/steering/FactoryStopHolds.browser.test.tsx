import {
  CommandId,
  EnvironmentId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  SteeringAuthorId,
  type SteeringStopHoldView,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { FactoryComposerConnection } from "./FactoryComposerSlot";
import { FactoryStopHolds } from "./FactoryStopHolds";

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
