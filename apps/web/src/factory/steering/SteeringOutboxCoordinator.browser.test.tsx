import { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SteeringAuthorId, type SteeringSend } from "@t3tools/contracts/factorySteering";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import {
  claimSteeringResend,
  enqueueSteeringSend,
  parkSteeringSends,
  sendParkedSteering,
} from "./steeringOutbox";
import { loadPendingSends, syncPendingSends } from "./steeringSendStorage";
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
  useSteeringOutboxStore
    .getState()
    .update(key, () => enqueueSteeringSend([], { send, targetLabel: "iOS builder", now: 1 }));
  return {
    [Symbol.dispose]: () => {
      useSteeringOutboxStore.getState().update(key, () => []);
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

it("keeps offline corrections pending and retries immediately on reconnect", async () => {
  using _timers = fakeTimers();
  using _outbox = unsentSend();
  using online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await using _screen = await render(<SteeringOutboxCoordinator />);
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(sendSteering).not.toHaveBeenCalled();
  online.mockReturnValue(true);
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("online"));
  });
  expect(sendSteering).toHaveBeenCalledTimes(1);
  expect(sendSteering).toHaveBeenCalledWith(
    expect.anything(),
    environmentId,
    send,
    expect.any(AbortSignal),
  );
});

it("keeps another tab's attempt when parking a correction for withdrawal", async () => {
  using _outbox = unsentSend();
  using _online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await using _screen = await render(<SteeringOutboxCoordinator />);
  const key = steeringOutboxKey(environmentId, requestId);
  const before = useSteeringOutboxStore.getState().outboxes;
  const storageKey = Object.keys(localStorage).find((name) => name.endsWith(send.commandId))!;
  const oldValue = localStorage.getItem(storageKey);
  const claimed = claimSteeringResend(before[key]!, send.commandId);
  syncPendingSends(localStorage, before, { [key]: claimed.outbox });
  await act(async () => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: storageKey,
        storageArea: localStorage,
        oldValue,
        newValue: localStorage.getItem(storageKey),
      }),
    );
    useSteeringOutboxStore
      .getState()
      .update(key, (outbox) =>
        parkSteeringSends(outbox, new Map([[send.target.stepId, CommandId.make("stop")]])),
      );
  });
  const expected = { transport: "parked", attempt: 1 };
  expect(useSteeringOutboxStore.getState().outboxes[key]?.[0]).toMatchObject(expected);
  expect(loadPendingSends(localStorage)[key]?.[0]).toMatchObject(expected);
  expect(sendSteering).not.toHaveBeenCalled();
});

it("does not overwrite another tab's explicit resend with a stale parked copy", async () => {
  using _outbox = unsentSend();
  using _online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const key = steeringOutboxKey(environmentId, requestId);
  const stop = CommandId.make("stop");
  useSteeringOutboxStore
    .getState()
    .update(key, (outbox) => parkSteeringSends(outbox, new Map([[send.target.stepId, stop]])));
  await using _screen = await render(<SteeringOutboxCoordinator />);
  const before = useSteeringOutboxStore.getState().outboxes;
  const storageKey = Object.keys(localStorage).find((name) => name.endsWith(send.commandId))!;
  const oldValue = localStorage.getItem(storageKey);
  const resumed = sendParkedSteering(before[key]!, send.commandId, stop);
  const claimed = claimSteeringResend(resumed, send.commandId);
  syncPendingSends(localStorage, before, { [key]: claimed.outbox });
  await act(async () => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: storageKey,
        storageArea: localStorage,
        oldValue,
        newValue: localStorage.getItem(storageKey),
      }),
    );
  });
  expect(loadPendingSends(localStorage)[key]?.[0]).toMatchObject({
    transport: "unsent",
    attempt: 1,
    send: { releasesStop: stop },
  });
  expect(sendSteering).not.toHaveBeenCalled();
});

it.each(["parked", "withdrawn"])("does not retry a correction %s in another tab", async (state) => {
  using _timers = fakeTimers();
  using _outbox = unsentSend();
  using online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await using _screen = await render(<SteeringOutboxCoordinator />);
  const key = steeringOutboxKey(environmentId, requestId);
  const before = useSteeringOutboxStore.getState().outboxes;
  const storageKey = Object.keys(localStorage).find((name) => name.endsWith(send.commandId))!;
  const oldValue = localStorage.getItem(storageKey);
  expect(oldValue).not.toBeNull();
  const stop = CommandId.make("stop");
  const parked = parkSteeringSends(before[key]!, new Map([[send.target.stepId, stop]]));
  syncPendingSends(localStorage, before, state === "parked" ? { [key]: parked } : {});
  const change = new StorageEvent("storage", {
    key: storageKey,
    storageArea: localStorage,
    oldValue,
    newValue: localStorage.getItem(storageKey),
  });
  await act(async () => {
    window.dispatchEvent(change);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(5_000);
  });
  expect(sendSteering).not.toHaveBeenCalled();
  expect(useSteeringOutboxStore.getState().outboxes[key]).toEqual(state === "parked" ? parked : []);
  if (state === "parked") {
    await act(async () => {
      useSteeringOutboxStore
        .getState()
        .update(key, (outbox) => sendParkedSteering(outbox, send.commandId, stop));
      window.dispatchEvent(change);
    });
    expect(sendSteering).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      environmentId,
      { ...send, releasesStop: stop },
      expect.any(AbortSignal),
    );
  }
});
