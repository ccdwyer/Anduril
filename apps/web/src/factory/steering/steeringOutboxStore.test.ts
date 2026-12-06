import {
  EnvironmentId,
  FactoryAttemptId,
  FactoryRequestId,
  FactoryStepId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { NO_RECIPIENT, steeringRecipientKey, useSteeringOutboxStore } from "./steeringOutboxStore";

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
