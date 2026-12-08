import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import type { FactoryEvent } from "@t3tools/contracts";
import {
  FACTORY_TURN_ENDED,
  FACTORY_TURN_STARTED,
  FACTORY_UNCLASSIFIED_WARN_MS,
  FACTORY_WAIT_THRESHOLDS,
  foldFactoryEvents,
} from "@t3tools/shared/factoryActivity";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { FactoryActivityPanelView } from "./FactoryActivityPanelView";

const T0 = 1_700_000_000_000;

let seq = 0;
function ev(partial: {
  readonly kind: FactoryEvent["kind"];
  readonly receivedAt: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly label?: string;
}): FactoryEvent {
  return {
    eventId: `panel-test-${++seq}`,
    requestId: "req-1",
    runId: "run-1",
    stepId: "step-1",
    attemptId: "attempt-1",
    turnEpoch: 1,
    leaseFence: 1,
    emitterId: "runner-1",
    emitterEpoch: 1,
    sourceSeq: seq,
    observedAt: partial.receivedAt,
    replayed: false,
    label: partial.label ?? partial.kind,
    intentRevision: 0,
    late: false,
    seq,
    ...partial,
  } as unknown as FactoryEvent;
}

function clientState(
  events: ReadonlyArray<FactoryEvent>,
  receivedAt: number,
): FactoryActivityClientState {
  return {
    projection: foldFactoryEvents(events),
    serverOffsetMs: 0,
    receivedAt,
  };
}

describe("FactoryActivityPanel (R17 G1, G2, G3)", () => {
  it("renders wait duration and builder next-actor cue for a quiet-build wait (G1, G3)", async () => {
    const events: FactoryEvent[] = [
      ev({
        kind: "liveness",
        receivedAt: T0,
        label: "check-in",
        payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
      ev({
        kind: "action",
        receivedAt: T0 + 1_000,
        label: "build: Xcode build started",
        payload: { type: "action", itemKind: "command_execution" },
      }),
      ev({
        kind: "wait_opened",
        receivedAt: T0 + 1_000,
        label: "wait: Xcode build",
        payload: {
          type: "wait_opened",
          waitId: "xcode-build",
          waitClass: "build_link",
          unblocker: "Xcode build",
          ...FACTORY_WAIT_THRESHOLDS.build_link,
        },
      }),
      ev({
        kind: "liveness",
        receivedAt: T0 + 120_000,
        label: "check-in",
        payload: { type: "check_in", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
    ];

    const state = clientState(events, T0 + 121_000);
    await using screen = await render(<FactoryActivityPanelView data={state} now={T0 + 121_000} />);

    await expect
      .element(screen.getByTestId("factory-activity-state"))
      .toHaveTextContent("Waiting on Xcode build (2m 0s)");
    await expect
      .element(screen.getByTestId("factory-activity-wait-duration"))
      .toHaveTextContent("2m 0s");
    await expect
      .element(screen.getByTestId("factory-activity-next-actor"))
      .toHaveTextContent("Next: builder, no intervention needed");
    await expect
      .element(screen.getByTestId("factory-activity-last-action"))
      .toHaveTextContent("Last action: build: Xcode build started, 2m ago");

    // Spoken live region omits ticking durations and announces state + next actor only.
    const liveRegion = screen.container.querySelector('[aria-live="polite"]');
    expect(liveRegion?.textContent).toContain("Waiting on Xcode build");
    expect(liveRegion?.textContent).toContain("Next: builder, no intervention needed");
    expect(liveRegion?.textContent).not.toContain("2m 0s");
  });

  it("renders longer_than_usual wait duration and builder cue without false intervention (G1, G3)", async () => {
    const events: FactoryEvent[] = [
      ev({
        kind: "liveness",
        receivedAt: T0,
        label: "check-in",
        payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
      ev({
        kind: "action",
        receivedAt: T0 + 1_000,
        label: "build: Xcode build started",
        payload: { type: "action", itemKind: "command_execution" },
      }),
      ev({
        kind: "wait_opened",
        receivedAt: T0 + 1_000,
        label: "wait: Xcode build",
        payload: {
          type: "wait_opened",
          waitId: "xcode-build",
          waitClass: "build_link",
          unblocker: "Xcode build",
          ...FACTORY_WAIT_THRESHOLDS.build_link,
        },
      }),
      ev({
        kind: "liveness",
        receivedAt: T0 + 185_000,
        label: "check-in",
        payload: { type: "check_in", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
    ];

    const state = clientState(events, T0 + 186_000);
    await using screen = await render(<FactoryActivityPanelView data={state} now={T0 + 186_000} />);

    await expect
      .element(screen.getByTestId("factory-activity-state"))
      .toHaveTextContent("Longer than usual: waiting on Xcode build (3m 5s)");
    await expect
      .element(screen.getByTestId("factory-activity-next-actor"))
      .toHaveTextContent("Next: builder, no intervention needed");
  });

  it("retains wait detail alongside Contact lost, check-in gap, last action, and PM/operator intervene cue for dead-worker (G2, G3)", async () => {
    const events: FactoryEvent[] = [
      ev({
        kind: "liveness",
        receivedAt: T0,
        label: "check-in",
        payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
      ev({
        kind: "action",
        receivedAt: T0 + 50,
        label: "install: started",
        payload: { type: "action", itemKind: "command_execution" },
      }),
      ev({
        kind: "wait_opened",
        receivedAt: T0 + 50,
        label: "wait: dependency install",
        payload: {
          type: "wait_opened",
          waitId: "expo-install",
          waitClass: "dependency_install",
          unblocker: "dependency install",
          warnMs: FACTORY_UNCLASSIFIED_WARN_MS,
          deadlineMs: null,
        },
      }),
    ];

    const state = clientState(events, T0 + 130_000);
    await using screen = await render(<FactoryActivityPanelView data={state} now={T0 + 130_000} />);

    await expect
      .element(screen.getByTestId("factory-activity-state"))
      .toHaveTextContent("Contact lost: waiting on dependency install");
    await expect
      .element(screen.getByTestId("factory-activity-checkin-gap"))
      .toHaveTextContent("No check-in for 2m");
    await expect
      .element(screen.getByTestId("factory-activity-next-actor"))
      .toHaveTextContent("Next: PM/operator, intervene (check runner, stop, or escalate)");
    await expect
      .element(screen.getByTestId("factory-activity-last-action"))
      .toHaveTextContent("Last action: install: started, 2m ago");
  });

  it("renders plain Contact lost without open wait and none cue when idle (G2, G3)", async () => {
    const lostEvents: FactoryEvent[] = [
      ev({
        kind: "liveness",
        receivedAt: T0,
        label: "check-in",
        payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
      ev({
        kind: "action",
        receivedAt: T0 + 1_000,
        label: "Turn started",
        payload: { type: "action", itemKind: FACTORY_TURN_STARTED },
      }),
    ];

    await using screen = await render(
      <FactoryActivityPanelView data={clientState(lostEvents, T0 + 45_000)} now={T0 + 45_000} />,
    );
    await expect
      .element(screen.getByTestId("factory-activity-state"))
      .toHaveTextContent("Contact lost");
    expect(screen.getByTestId("factory-activity-state").element().textContent).toBe("Contact lost");
    await expect
      .element(screen.getByTestId("factory-activity-next-actor"))
      .toHaveTextContent("Next: PM/operator, intervene (check runner, stop, or escalate)");

    const idleEvents: FactoryEvent[] = [
      ...lostEvents,
      ev({
        kind: "action",
        receivedAt: T0 + 2_000,
        label: "Turn finished",
        payload: { type: "action", itemKind: FACTORY_TURN_ENDED },
      }),
    ];
    await screen.rerender(
      <FactoryActivityPanelView data={clientState(idleEvents, T0 + 5_000)} now={T0 + 5_000} />,
    );
    await expect.element(screen.getByTestId("factory-activity-state")).toHaveTextContent("Idle");
    await expect
      .element(screen.getByTestId("factory-activity-next-actor"))
      .toHaveTextContent("Next: none, no intervention needed");
  });
});
