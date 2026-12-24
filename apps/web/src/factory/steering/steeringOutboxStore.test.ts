import { type SteeringOutbox, enqueueSteeringSend, parkSteeringSends } from "./steeringOutbox";
import { loadPendingSends, syncPendingSends } from "./steeringSendStorage";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntentRevision,
  FactoryAttemptId,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { describe, expect, it } from "vite-plus/test";

import {
  steeringOutboxKey,
  NO_RECIPIENT,
  steeringRecipientKey,
  useSteeringOutboxStore,
} from "./steeringOutboxStore";

describe("steering recipients", () => {
  it("keeps a thread's recipient when the PM views another thread and comes back", () => {
    const environmentId = EnvironmentId.make("environment-local");
    const requestId = FactoryRequestId.make("request-1");
    const rootKey = steeringRecipientKey(environmentId, requestId, ThreadId.make("thread-root"));
    const childKey = steeringRecipientKey(environmentId, requestId, ThreadId.make("thread-child"));
    const ios = {
      stepId: FactoryStepId.make("step:ios"),
      attemptId: FactoryAttemptId.make("attempt:ios-1"),
      label: "iOS builder",
    };
    const { setRecipient } = useSteeringOutboxStore.getState();

    setRecipient(rootKey, { selection: ios, autoPinned: false, picking: false });
    setRecipient(childKey, { picking: true });

    const { recipients } = useSteeringOutboxStore.getState();
    expect(recipients[rootKey]).toEqual({ selection: ios, autoPinned: false, picking: false });
    expect(recipients[childKey]).toEqual({ ...NO_RECIPIENT, picking: true });
  });
});

it("isolates damaged or misaddressed reload copies without losing later parked corrections", () => {
  const items = new Map<string, string>();
  const storage = {
    get length() {
      return items.size;
    },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
  const requestId = FactoryRequestId.make("request-1");
  const key = steeringOutboxKey(EnvironmentId.make("environment-local"), requestId);
  const stepId = FactoryStepId.make("step:ios");
  const pending = ["broken", "wrong", "parked"].reduce<SteeringOutbox>(
    (outbox, id) =>
      enqueueSteeringSend(outbox, {
        send: {
          commandId: CommandId.make(id),
          author: SteeringAuthorId.make("pm"),
          requestId,
          target: { stepId, seenAttemptId: FactoryAttemptId.make("attempt-1") },
          kind: "steer",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          content: "Keep the icon.",
        },
        targetLabel: "iOS",
        now: 1,
      }),
    [],
  );
  const parked = parkSteeringSends(pending, new Map([[stepId, CommandId.make("stop")]]));
  syncPendingSends(storage, {}, { [key]: parked });
  for (const [name, value] of items) {
    if (name.endsWith("broken")) items.set(name, "{");
    if (name.endsWith("wrong")) items.set(name, value.replace("request-1", "request-2"));
  }
  expect(loadPendingSends(storage)).toEqual({ [key]: [parked[2]] });
});
