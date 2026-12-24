import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  SteeringAuthorId,
  type SteeringReceipt,
  type SteeringSend,
} from "@t3tools/contracts/factorySteering";
import {
  FactorySteeringEscalateRefused,
  FactorySteeringResolutionRefused,
  FactorySteeringSendRefused,
  FactorySteeringStopRefused,
  type SteeringComposerState,
  type SteeringConfirmation,
} from "@t3tools/contracts/factorySteeringRpc";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  composerSnapshot,
  resolutionOutcome,
  sendOutcome,
  stopOutcome,
} from "./steeringConnection";
import { resendUnsentSteering } from "./steeringDispatch";
import {
  beginSteeringWithdrawal,
  claimSteeringResend,
  endSteeringWithdrawal,
  enqueueSteeringSend,
  parkSteeringSends,
  settleSteeringSend,
} from "./steeringOutbox";
import { steeringOutboxKey, useSteeringOutboxStore } from "./steeringOutboxStore";
import { loadPendingSends, syncPendingSends } from "./steeringSendStorage";

const commandId = CommandId.make("command:1");
const requestId = FactoryRequestId.make("request:1");
const stepId = FactoryStepId.make("step:ios");
const attemptId = FactoryAttemptId.make("attempt:ios-1");

const send = (id: CommandId = commandId): SteeringSend => ({
  commandId: id,
  author: SteeringAuthorId.make("environment-owner"),
  requestId,
  target: { stepId, seenAttemptId: attemptId },
  expectedIntentRevision: FactoryIntentRevision.make(0),
  kind: "steer",
  content: "Use the new icon.",
});

const receipt: SteeringReceipt = {
  commandId,
  requestId,
  kind: "steer",
  receiptOrder: 0,
  deliveryState: "routed",
  targetAttemptId: attemptId,
  retargetedFromAttemptId: null,
  currentIntentRevision: null,
  undeliverableReason: null,
  stopRelease: null,
  holds: [],
};

const unheld = {
  threadId: ThreadId.make("thread-ios"),
  messageId: MessageId.make("message:stock-1"),
  atMs: 20,
};
const gap = {
  cause: "pruned" as const,
  threadId: null,
  startMs: null,
  endMs: 30,
  detectedAtMs: 40,
};

const confirmation: SteeringConfirmation = {
  seenRevision: FactoryIntentRevision.make(0),
  currentRevision: FactoryIntentRevision.make(1),
  changes: [
    {
      revision: FactoryIntentRevision.make(1),
      summary: "Ship Android first.",
      author: SteeringAuthorId.make("environment-owner"),
      atMs: 10,
    },
  ],
  omittedCount: 0,
};

const failure = <A>(error: unknown): AsyncResult.Failure<A, unknown> =>
  AsyncResult.failure(Cause.fail(error));

describe("composer state from the server", () => {
  it("leaves out a root with no active run and says it cannot be named", () => {
    const state: SteeringComposerState = {
      active: true,
      author: SteeringAuthorId.make("environment-owner"),
      intentRevision: FactoryIntentRevision.make(0),
      controlMode: "drain",
      controlReason: "Release audit",
      controlSetAtMs: 5,
      liftIncomplete: { sends: 1, continuations: 0 },
      unconfirmedContinuations: null,
      targets: [
        {
          stepId: FactoryStepId.make("step:root"),
          attemptId: null,
          parentStepId: null,
          label: "Main agent",
          threadId: ThreadId.make("thread-root"),
          role: "root",
          harness: null,
          capabilities: { sameTurn: false, nextTurn: false },
          unavailable: "not_running",
        },
        {
          stepId,
          attemptId,
          parentStepId: FactoryStepId.make("step:root"),
          label: "iOS builder",
          threadId: ThreadId.make("thread-ios"),
          role: "child",
          harness: "codex",
          capabilities: { sameTurn: true, nextTurn: false },
          unavailable: null,
        },
      ],
      receipts: [
        {
          ...receipt,
          status: sendOutcomeStatus(),
          send: send(),
          resendOf: null,
          confirmation,
          frozen: false,
          holdFrozen: true,
        },
      ],
      unheldSends: [unheld],
      unrecordedAgentMessages: [],
      detectionGaps: [gap],
      stopHolds: [],
      failedStops: [],
    };
    const snapshot = composerSnapshot(state);
    expect(snapshot.rootNotRunning).toBe(true);
    expect(snapshot.targets.map((target) => target.label)).toEqual(["iOS builder"]);
    // S5: the confirmation travels on the record, beside the receipt rather than inside it.
    expect(snapshot.records).toEqual([
      {
        receipt,
        status: sendOutcomeStatus(),
        send: send(),
        confirmation,
        frozen: false,
        holdFrozen: true,
      },
    ]);
    // B1-18 (Fable Q5 (b), 06:08 UTC): the mode's reason, time and an unfinished lift travel as sent.
    expect(snapshot).toMatchObject({
      controlMode: "drain",
      controlReason: "Release audit",
      controlSetAtMs: 5,
      liftIncomplete: { sends: 1, continuations: 0 },
      unconfirmedContinuations: null,
    });
    // Q10: what reached the request outside steering travels as the server sent it.
    expect(snapshot.unheldSends).toEqual([unheld]);
    expect(snapshot.unrecordedAgentMessages).toEqual([]);
    expect(snapshot.detectionGaps).toEqual([gap]);
    // The same answer gives the same records, so folding them never loops.
    expect(composerSnapshot(state).records).toBe(snapshot.records);
  });
});

function sendOutcomeStatus() {
  const outcome = sendOutcome(AsyncResult.success(receipt));
  if (outcome.type !== "received") throw new Error("expected a receipt");
  return outcome.record.status;
}

describe("Send outcomes (B1-9)", () => {
  it("settles on the receipt", () => {
    expect(sendOutcome(AsyncResult.success(receipt))).toMatchObject({
      type: "received",
      record: { receipt },
    });
  });

  it("treats only the server's own refusals as final", () => {
    for (const reason of [
      "command_id_reused",
      "future_revision",
      "not_permitted",
      "resend_not_blocked",
      "resend_not_allowed",
      "resend_exists",
    ] as const) {
      expect(sendOutcome(failure(new FactorySteeringSendRefused({ commandId, reason })))).toEqual({
        type: "rejected",
        reason,
      });
    }
    expect(sendOutcome(failure({ _tag: "EnvironmentAuthorizationError", message: "no" }))).toEqual({
      type: "rejected",
      reason: "not_permitted",
    });
  });

  it("keeps a store error, a lost connection or a defect unknown, so it goes again", () => {
    expect(
      sendOutcome(failure(new FactorySteeringSendRefused({ commandId, reason: "store" }))),
    ).toEqual({ type: "unknown" });
    expect(
      sendOutcome(failure({ _tag: "EnvironmentRpcUnavailableError", message: "offline" })),
    ).toEqual({ type: "unknown" });
    expect(sendOutcome(AsyncResult.failure(Cause.die(new Error("boom"))))).toEqual({
      type: "unknown",
    });
  });
});

describe("Stop and resolution outcomes", () => {
  it("keeps a Stop's command id for a retry unless the factory refused it", () => {
    expect(stopOutcome(AsyncResult.success({ state: "delivered", duplicate: false }))).toBe(
      "delivered",
    );
    expect(
      stopOutcome(failure(new FactorySteeringStopRefused({ commandId, reason: "store" }))),
    ).toBe("not_saved");
    expect(stopOutcome(AsyncResult.success({ state: "failed", duplicate: false }))).toBe("failed");
    expect(stopOutcome(AsyncResult.failure(Cause.die("lost")))).toBe("unanswered");
    expect(() =>
      stopOutcome(
        failure(new FactorySteeringStopRefused({ commandId, reason: "step_not_active" })),
      ),
    ).toThrow(expect.objectContaining({ reason: "step_not_active" }));
  });

  it("reports why a confirmation was refused", () => {
    expect(() =>
      resolutionOutcome(
        failure(new FactorySteeringResolutionRefused({ commandId, reason: "revision_moved" })),
      ),
    ).toThrow(expect.objectContaining({ reason: "revision_moved" }));
    expect(resolutionOutcome(AsyncResult.success({ alreadyDone: false }))).toBeUndefined();
  });

  it("reports why an escalation was refused (B1-13)", () => {
    expect(() =>
      resolutionOutcome(
        failure(new FactorySteeringEscalateRefused({ commandId, reason: "not_blocked" })),
      ),
    ).toThrow(expect.objectContaining({ reason: "not_blocked" }));
    expect(() =>
      resolutionOutcome(
        failure(new FactorySteeringEscalateRefused({ commandId, reason: "unknown_command" })),
      ),
    ).toThrow(expect.objectContaining({ reason: "not_found" }));
  });
});

describe("Sends with no receipt (S4)", () => {
  const environmentId = EnvironmentId.make("environment-local");
  const key = steeringOutboxKey(environmentId, requestId);
  afterEach(() => useSteeringOutboxStore.setState({ outboxes: {} }));

  const memoryStorage = () => {
    const items = new Map<string, string>();
    return {
      items,
      get length() {
        return items.size;
      },
      key: (index: number) => [...items.keys()][index] ?? null,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    };
  };
  const pending = (id: CommandId) =>
    enqueueSteeringSend([], { send: send(id), targetLabel: "iOS", now: 1 });

  it("keeps Sends with no receipt across a reload, all waiting to go again", () => {
    const storage = memoryStorage();
    const inFlight = pending(commandId).map((entry) => ({
      ...entry,
      transport: "sending" as const,
      attempt: 2,
    }));
    syncPendingSends(storage, {}, { [key]: inFlight });
    // It went out, so after a reload it still counts as sent (F3/F4).
    expect(loadPendingSends(storage)).toEqual({
      [key]: [{ ...inFlight[0], transport: "unsent", attempt: 1 }],
    });
    // Its receipt arrives: nothing is left to send after a reload.
    const received = inFlight.map((entry) => ({ ...entry, transport: "received" as const }));
    syncPendingSends(storage, { [key]: inFlight }, { [key]: received });
    expect(loadPendingSends(storage)).toEqual({});
  });

  // F3/F4 (Fable 05:00 UTC): only a Send that never went out is dropped by Withdraw it alone, so
  // its first attempt is stored; a copy stored before this was kept counts as sent.
  it("keeps whether a Send went out across a reload", () => {
    const storage = memoryStorage();
    const waiting = pending(commandId);
    syncPendingSends(storage, {}, { [key]: waiting });
    expect(loadPendingSends(storage)[key]?.map((entry) => entry.attempt)).toEqual([0]);
    const { outbox: claimed } = claimSteeringResend(waiting, commandId);
    const lost = settleSteeringSend(claimed, commandId, { type: "unknown", attempt: 1 });
    syncPendingSends(storage, { [key]: waiting }, { [key]: claimed });
    syncPendingSends(storage, { [key]: claimed }, { [key]: lost });
    expect(loadPendingSends(storage)[key]?.map((entry) => entry.attempt)).toEqual([1]);

    const legacy = memoryStorage();
    syncPendingSends(legacy, {}, { [key]: waiting });
    const [item] = [...legacy.items];
    if (item === undefined) throw new Error("nothing stored");
    const { attempted: _, ...older } = JSON.parse(item[1]) as Record<string, unknown>;
    legacy.setItem(item[0], JSON.stringify(older));
    expect(loadPendingSends(legacy)[key]?.map((entry) => entry.attempt)).toEqual([1]);

    // Sol S8: a withdrawal under way is never restored; its page is gone.
    const pendingWithdrawal = JSON.parse(item[1]) as { entry: Record<string, unknown> };
    legacy.setItem(
      item[0],
      JSON.stringify({
        ...pendingWithdrawal,
        entry: { ...pendingWithdrawal.entry, withdrawing: 3 },
      }),
    );
    expect(loadPendingSends(legacy)[key]?.[0]).not.toHaveProperty("withdrawing");
  });

  it("keeps an unanswered withdrawal visible across reloads without locking the correction", () => {
    const storage = memoryStorage();
    const claimed = claimSteeringResend(pending(commandId), commandId).outbox;
    const lost = settleSteeringSend(claimed, commandId, { type: "unknown" });
    const parked = parkSteeringSends(lost, new Map([[stepId, CommandId.make("stop")]]));
    syncPendingSends(storage, {}, { [key]: parked });
    const trying = beginSteeringWithdrawal(parked, commandId, 1);
    syncPendingSends(storage, { [key]: parked }, { [key]: trying });
    const interrupted = loadPendingSends(storage)[key]?.[0];
    const timedOut = endSteeringWithdrawal(trying, commandId, 1, true);
    syncPendingSends(storage, { [key]: trying }, { [key]: timedOut });
    for (const copy of [interrupted, loadPendingSends(storage)[key]?.[0]]) {
      expect(copy).toMatchObject({ transport: "parked", withdrawUnconfirmed: true });
      expect(copy).not.toHaveProperty("withdrawing");
    }
  });

  // Sol W3: one tab's change never erases another tab's Send.
  it("keeps another tab's Send when this tab changes its own outbox", () => {
    const storage = memoryStorage();
    const otherTab = { [key]: pending(commandId) };
    syncPendingSends(storage, {}, otherTab);
    const mine = pending(CommandId.make("command:2"));
    const thisTab = { [key]: mine };
    syncPendingSends(storage, {}, thisTab);
    const sent = mine.map((entry) => ({ ...entry, transport: "received" as const }));
    syncPendingSends(storage, thisTab, { [key]: sent });
    expect(loadPendingSends(storage)[key]?.map((entry) => entry.send.commandId)).toEqual([
      commandId,
    ]);
  });

  // Sol W5: a storage failure loses only the reload copy, never the Send.
  it("carries on when the browser refuses to store a Send", () => {
    const storage = {
      ...memoryStorage(),
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(() => syncPendingSends(storage, {}, { [key]: pending(commandId) })).not.toThrow();
  });

  // Sol W7: a session that may not steer never deletes the copy a PM's session will send.
  it("keeps a stored Send that this session was not permitted to send", () => {
    const storage = memoryStorage();
    const entries = pending(commandId);
    const waiting = { [key]: entries };
    syncPendingSends(storage, {}, waiting);
    const refused = entries.map((entry) => ({
      ...entry,
      transport: "rejected" as const,
      rejection: "not_permitted" as const,
    }));
    syncPendingSends(storage, waiting, { [key]: refused });
    expect(loadPendingSends(storage)[key]?.map((entry) => entry.transport)).toEqual(["unsent"]);
  });

  it("sends an unsent Send to its own environment with no composer on screen", async () => {
    useSteeringOutboxStore.setState({
      outboxes: { [key]: enqueueSteeringSend([], { send: send(), targetLabel: "iOS", now: 1 }) },
    });
    const transport = vi.fn(async () => ({
      type: "received" as const,
      record: { receipt, status: sendOutcomeStatus(), confirmation: null },
    }));
    resendUnsentSteering(transport);
    expect(transport).toHaveBeenCalledWith(environmentId, send(), expect.any(AbortSignal));
    await vi.waitFor(() =>
      expect(useSteeringOutboxStore.getState().outboxes[key]?.[0]?.transport).toBe("received"),
    );
    // Settled: the next retry has nothing to send.
    resendUnsentSteering(transport);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  // Sol W2: a request with no reply is aborted at the deadline, and its claim holds until the
  // aborted request settles, so one command never has two requests in flight.
  it("aborts a Send with no reply and only then lets it go again", async () => {
    vi.useFakeTimers();
    try {
      useSteeringOutboxStore.setState({ outboxes: { [key]: pending(commandId) } });
      const transport = vi.fn(
        (_environmentId: EnvironmentId, _send: SteeringSend, signal: AbortSignal) =>
          new Promise<{ readonly type: "unknown" }>((resolve) =>
            signal.addEventListener("abort", () => resolve({ type: "unknown" })),
          ),
      );
      resendUnsentSteering(transport);
      await vi.advanceTimersByTimeAsync(14_000);
      resendUnsentSteering(transport);
      expect(transport).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(transport.mock.calls[0]?.[2]?.aborted).toBe(true);
      expect(useSteeringOutboxStore.getState().outboxes[key]?.[0]?.transport).toBe("unsent");
      resendUnsentSteering(transport);
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
