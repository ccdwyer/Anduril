import {
  CommandId,
  EnvironmentId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  SteeringAuthorId,
  type SteeringSend,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { enqueueSteeringSend } from "./steeringOutbox";
import { steeringOutboxKey, useSteeringOutboxStore } from "./steeringOutboxStore";
import { SteeringOutboxCoordinator } from "./SteeringOutboxCoordinator";

const sendSteering = vi.hoisted(() => vi.fn(async () => ({ type: "unknown" }) as const));
vi.mock(import("./steeringRpc"), () => ({ sendSteering: sendSteering as never }));

const environmentId = EnvironmentId.make("environment-local");
const requestId = FactoryRequestId.make("request-s4");
const send: SteeringSend = {
  commandId: CommandId.make("command:s4"),
  author: SteeringAuthorId.make("environment-owner"),
  requestId,
  target: {
    stepId: FactoryStepId.make("step:ios"),
    seenAttemptId: FactoryAttemptId.make("attempt:ios-1"),
  },
  expectedIntentRevision: FactoryIntentRevision.make(0),
  kind: "steer",
  content: "Use the new icon.",
};

/** One unsent Send in the store for one test. */
const unsentSend = (): Disposable => {
  const key = steeringOutboxKey(environmentId, requestId);
  useSteeringOutboxStore.setState({
    outboxes: { [key]: enqueueSteeringSend([], { send, targetLabel: "iOS builder", now: 1 }) },
  });
  return {
    [Symbol.dispose]: () => {
      useSteeringOutboxStore.setState({ outboxes: {} });
      sendSteering.mockClear();
    },
  };
};

// S4: a Send with no receipt goes again with no composer on screen. An unanswered request waits
// for the interval instead of going again at once, which would loop with no delay.
it("retries an unsent Send outside the composer on its interval only", async () => {
  using _timers = fakeTimers();
  using _outbox = unsentSend();
  await using _screen = await render(<SteeringOutboxCoordinator />);

  expect(sendSteering).toHaveBeenCalledWith(
    expect.anything(),
    environmentId,
    send,
    expect.any(AbortSignal),
  );
  // The request got no answer, so the Send is unsent again; nothing goes before the interval.
  await act(() => vi.advanceTimersByTimeAsync(4_000));
  const key = steeringOutboxKey(environmentId, requestId);
  expect(useSteeringOutboxStore.getState().outboxes[key]?.[0]?.transport).toBe("unsent");
  expect(sendSteering).toHaveBeenCalledTimes(1);

  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(sendSteering).toHaveBeenCalledTimes(2);
});
