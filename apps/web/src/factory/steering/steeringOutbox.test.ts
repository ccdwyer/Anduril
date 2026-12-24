import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  SteeringAuthorId,
  SteeringHoldId,
  type SteeringReceipt,
  type SteeringSend,
} from "@t3tools/contracts/factorySteering";
import { describe, expect, it } from "vite-plus/test";

import {
  isSteeringCommandOpen,
  presentSteeringCommand,
  type SteeringCommandRecord,
  type SteeringCommandStatus,
} from "./steeringCommandView.ts";
import {
  claimSteeringResend,
  discardSteeringSend,
  enqueueSteeringSend,
  findSteeringResend,
  mergeSteeringRecords,
  parkSteeringSends,
  sendParkedSteering,
  settleSteeringSend,
  unsentSteeringCommands,
  type SteeringOutbox,
} from "./steeringOutbox.ts";

const commandId = CommandId.make("command:1");
const stepId = FactoryStepId.make("step:ios");
const attemptId = FactoryAttemptId.make("attempt:ios-1");

const send = (id: CommandId = commandId): SteeringSend => ({
  commandId: id,
  author: SteeringAuthorId.make("pm:alice"),
  requestId: FactoryRequestId.make("request:1"),
  target: { stepId, seenAttemptId: attemptId },
  expectedIntentRevision: FactoryIntentRevision.make(2),
  kind: "steer",
  content: "Use the new icon.",
});

const noStatus: SteeringCommandStatus = {
  blockedReason: null,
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
};

const receipt = (overrides: Partial<SteeringReceipt> = {}): SteeringReceipt => ({
  commandId,
  requestId: FactoryRequestId.make("request:1"),
  kind: "steer",
  receiptOrder: 0,
  deliveryState: "received",
  targetAttemptId: attemptId,
  retargetedFromAttemptId: null,
  currentIntentRevision: null,
  undeliverableReason: null,
  stopRelease: null,
  holds: [
    {
      holdId: SteeringHoldId.make("hold:1"),
      commandId,
      stepId,
      state: "held",
      classification: "pending",
    },
  ],
  ...overrides,
});

const record = (
  receiptOverrides: Partial<SteeringReceipt> = {},
  status: Partial<SteeringCommandStatus> = {},
): SteeringCommandRecord => ({
  receipt: receipt(receiptOverrides),
  status: { ...noStatus, ...status },
  confirmation: null,
});

const queued = (): SteeringOutbox =>
  enqueueSteeringSend([], { send: send(), targetLabel: "iOS build", now: 1_000 });

const presentOnly = (outbox: SteeringOutbox) => {
  const [entry] = outbox;
  if (entry === undefined) throw new Error("empty outbox");
  return presentSteeringCommand(entry);
};

describe("steering outbox (B1-9)", () => {
  it("shows a Send as unsent until a receipt is known", () => {
    const outbox = queued();
    expect(presentOnly(outbox).headline).toEqual({ kind: "unsent" });
    expect(unsentSteeringCommands(outbox)).toEqual([commandId]);
  });

  it("keeps one request in flight per command", () => {
    const first = claimSteeringResend(queued(), commandId);
    expect(first.send?.commandId).toBe(commandId);
    expect(presentOnly(first.outbox).headline).toEqual({ kind: "sending" });
    expect(claimSteeringResend(first.outbox, commandId).send).toBeNull();
  });

  it("returns a send with no answer to unsent, then resends the same command id", () => {
    const { outbox } = claimSteeringResend(queued(), commandId);
    const lost = settleSteeringSend(outbox, commandId, { type: "unknown" });
    expect(presentOnly(lost).headline).toEqual({ kind: "unsent" });
    const resend = claimSteeringResend(lost, commandId);
    expect(resend.send).toEqual(send());
  });

  it("never adds a second entry for a command id it already holds", () => {
    const outbox = queued();
    expect(enqueueSteeringSend(outbox, { send: send(), targetLabel: "Other", now: 2_000 })).toBe(
      outbox,
    );
  });

  it("settles an unsent entry from the server's record after a reconnect", () => {
    const merged = mergeSteeringRecords(queued(), [{ ...record(), send: send() }], {
      now: 5_000,
      labelFor: () => "unused",
    });
    expect(merged).toHaveLength(1);
    expect(presentOnly(merged).headline).toEqual({ kind: "received" });
    expect(unsentSteeringCommands(merged)).toEqual([]);
  });

  // Fable 19:48 UTC: a record of different content under this id is a conflict, never a receipt.
  it("shows a conflict when the server's record under this id has other content", () => {
    const other = { ...send(), content: "Use the old icon." };
    const merged = mergeSteeringRecords(queued(), [{ ...record(), send: other }], {
      now: 5_000,
      labelFor: () => "unused",
    });
    expect(merged).toHaveLength(1);
    expect(presentOnly(merged).headline).toEqual({
      kind: "rejected",
      reason: "command_id_reused",
    });
    expect(unsentSteeringCommands(merged)).toEqual([]);
  });

  it("keeps the conflict when a late reply to the request in flight arrives", () => {
    const { outbox } = claimSteeringResend(queued(), commandId);
    const other = { ...send(), content: "Use the old icon." };
    const conflicted = mergeSteeringRecords(outbox, [{ ...record(), send: other }], {
      now: 5_000,
      labelFor: () => "unused",
    });
    const late = settleSteeringSend(conflicted, commandId, {
      type: "rejected",
      reason: "not_permitted",
    });
    expect(presentOnly(late).headline).toEqual({ kind: "rejected", reason: "command_id_reused" });
  });

  it("keeps an id conflict final when a stale snapshot matches the local send", () => {
    const input = { now: 5_000, labelFor: () => "unused" };
    const conflicted = mergeSteeringRecords(
      queued(),
      [{ ...record(), send: { ...send(), content: "Use the old icon." } }],
      input,
    );
    const refreshed = mergeSteeringRecords(conflicted, [{ ...record(), send: send() }], input);
    expect(refreshed).toEqual(conflicted);
  });

  it("still settles from a record whose author the server set", () => {
    const stamped = { ...send(), author: SteeringAuthorId.make("environment-owner") };
    const merged = mergeSteeringRecords(queued(), [{ ...record(), send: stamped }], {
      now: 5_000,
      labelFor: () => "unused",
    });
    expect(presentOnly(merged).headline).toEqual({ kind: "received" });
  });

  it("does not undo a known receipt when a late reply is lost", () => {
    const { outbox } = claimSteeringResend(queued(), commandId);
    const merged = mergeSteeringRecords(outbox, [{ ...record(), send: send() }], {
      now: 5_000,
      labelFor: () => "unused",
    });
    const settled = settleSteeringSend(merged, commandId, { type: "unknown" });
    expect(presentOnly(settled).headline).toEqual({ kind: "received" });
  });

  it("keeps the server's newer record when the Send's own reply arrives late", () => {
    const { outbox } = claimSteeringResend(queued(), commandId);
    const blocked = record({ deliveryState: "blocked" }, { blockedReason: "adapter_refused" });
    const merged = mergeSteeringRecords(outbox, [{ ...blocked, send: send() }], {
      now: 5_000,
      labelFor: () => "unused",
    });
    const settled = settleSteeringSend(merged, commandId, { type: "received", record: record() });
    expect(presentOnly(settled).headline.kind).toBe("blocked");
  });

  it("keeps a refused Send refused when an earlier attempt's silence arrives late", () => {
    const { outbox } = claimSteeringResend(queued(), commandId);
    const rejected = settleSteeringSend(outbox, commandId, {
      type: "rejected",
      reason: "not_permitted",
    });
    const late = settleSteeringSend(rejected, commandId, { type: "unknown" });
    expect(presentOnly(late).headline).toEqual({ kind: "rejected", reason: "not_permitted" });
    expect(unsentSteeringCommands(late)).toEqual([]);
  });

  it("ignores an older attempt's silence while a newer attempt is in flight", () => {
    const first = claimSteeringResend(queued(), commandId);
    const lost = settleSteeringSend(first.outbox, commandId, { type: "unknown", attempt: 1 });
    const second = claimSteeringResend(lost, commandId);
    expect(second.attempt).toBe(2);
    const late = settleSteeringSend(second.outbox, commandId, { type: "unknown", attempt: 1 });
    expect(unsentSteeringCommands(late)).toEqual([]);
    expect(presentOnly(late).headline).toEqual({ kind: "sending" });
  });

  it("adds commands sent from another tab in receipt order", () => {
    const other = CommandId.make("command:2");
    const earlier = CommandId.make("command:3");
    const merged = mergeSteeringRecords(
      [],
      [
        { ...record({ commandId: other, receiptOrder: 4 }), send: send(other) },
        { ...record({ commandId: earlier, receiptOrder: 2 }), send: send(earlier) },
      ],
      { now: 5_000, labelFor: () => "iOS build" },
    );
    expect(merged.map((entry) => entry.send.commandId)).toEqual([earlier, other]);
  });

  // Fable 02:44 UTC, condition 7.
  it("parks an unsent Send to a stopped step, then sends it anyway under the same id", () => {
    const stopId = CommandId.make("stop:1");
    const held = new Map([[stepId as string, stopId]]);
    const parked = parkSteeringSends(queued(), held);
    expect(presentOnly(parked).headline).toEqual({ kind: "parked" });
    // Its actions are in the request's Stopped steps list (Fable 04:47 UTC).
    expect(presentOnly(parked).actions).toEqual([]);
    expect(unsentSteeringCommands(parked)).toEqual([]);
    // Nothing to park: the same outbox comes back, so the effect settles.
    expect(parkSteeringSends(parked, held)).toBe(parked);
    expect(parkSteeringSends(queued(), new Map())).toEqual(queued());

    const anyway = sendParkedSteering(parked, commandId, stopId);
    expect(unsentSteeringCommands(anyway)).toEqual([commandId]);
    expect(anyway[0]?.send).toEqual({ ...send(), releasesStop: stopId });
    // Naming the Stop is the person's choice to lift it, so it is not parked again.
    expect(parkSteeringSends(anyway, held)).toBe(anyway);
    // S5: a newer Stop replaced the one it names, so it parks again.
    expect(
      parkSteeringSends(anyway, new Map([[stepId as string, CommandId.make("stop:2")]]))[0]
        ?.transport,
    ).toBe("parked");
    // Once nothing holds the step it goes as written.
    expect(sendParkedSteering(parked, commandId, null)[0]?.send).toEqual(send());
  });

  // S3: only the Send's own reply says the factory already had it; the state keeps the first receipt.
  it("keeps a duplicate reply to Send it anyway beside the first receipt", () => {
    const stopId = CommandId.make("stop:1");
    const parked = parkSteeringSends(queued(), new Map([[stepId as string, stopId]]));
    const { outbox } = claimSteeringResend(
      sendParkedSteering(parked, commandId, stopId),
      commandId,
    );
    const first = record({ deliveryState: "blocked" }, { blockedReason: "step_stopped" });
    const fromState = mergeSteeringRecords(outbox, [{ ...first, send: send() }], {
      now: 5_000,
      labelFor: () => "unused",
    });
    const replied = settleSteeringSend(fromState, commandId, {
      type: "received",
      record: record({
        deliveryState: "blocked",
        stopRelease: { outcome: "duplicate", named: stopId, heldBy: stopId },
      }),
    });
    const view = presentOnly(
      mergeSteeringRecords(replied, [{ ...first, send: send() }], {
        now: 6_000,
        labelFor: () => "unused",
      }),
    );
    expect(view.releaseDuplicate).toBe(true);
    expect(view.stopRelease).toBeNull();
    expect(view.headline).toMatchObject({ kind: "blocked", reason: "step_stopped" });
  });

  // Fable 02:47 UTC: a Blocked step_stopped correction never sends on its own, also once the Stop
  // is released. The retry takes only unsent entries; a server record settles one for good.
  it("never sends a step_stopped correction again on its own after its Stop is released", () => {
    const { outbox: inFlight } = claimSteeringResend(queued(), commandId);
    const blocked = record({ deliveryState: "blocked" }, { blockedReason: "step_stopped" });
    const fromState = mergeSteeringRecords(inFlight, [{ ...blocked, send: send() }], {
      now: 5_000,
      labelFor: () => "unused",
    });
    // The Send's own reply is lost, then the Stop is released: nothing holds the step any more,
    // and the server still reports the correction Blocked.
    // Each step is checked before the next snapshot could settle it again.
    const lost = settleSteeringSend(fromState, commandId, { type: "unknown", attempt: 1 });
    const released = parkSteeringSends(lost, new Map());
    const refreshed = mergeSteeringRecords(released, [{ ...blocked, send: send() }], {
      now: 6_000,
      labelFor: () => "unused",
    });
    for (const outbox of [lost, released, refreshed]) {
      expect(outbox[0]?.transport).toBe("received");
      expect(unsentSteeringCommands(outbox)).toEqual([]);
      expect(claimSteeringResend(outbox, commandId).send).toBeNull();
      expect(sendParkedSteering(outbox, commandId, null)).toEqual(outbox);
      expect(presentOnly(outbox).headline).toMatchObject({
        kind: "blocked",
        reason: "step_stopped",
      });
    }
  });

  it("parks neither a Send in flight nor one with a receipt, and withdraws only a parked one", () => {
    const held = new Map([[stepId as string, CommandId.make("stop:1")]]);
    const { outbox: inFlight } = claimSteeringResend(queued(), commandId);
    expect(parkSteeringSends(inFlight, held)).toBe(inFlight);
    const received = settleSteeringSend(inFlight, commandId, {
      type: "received",
      record: record(),
    });
    expect(parkSteeringSends(received, held)).toBe(received);
    expect(discardSteeringSend(queued(), commandId)).toEqual(queued());
    expect(discardSteeringSend(parkSteeringSends(queued(), held), commandId)).toEqual([]);
  });

  it("shows a refused Send as rejected with its reason", () => {
    const { outbox } = claimSteeringResend(queued(), commandId);
    const rejected = settleSteeringSend(outbox, commandId, {
      type: "rejected",
      reason: "not_permitted",
    });
    expect(presentOnly(rejected).headline).toEqual({ kind: "rejected", reason: "not_permitted" });
    expect(unsentSteeringCommands(rejected)).toEqual([]);
  });
});

const presentRecord = (
  receiptOverrides: Partial<SteeringReceipt> = {},
  status: Partial<SteeringCommandStatus> = {},
) =>
  presentOnly(
    settleSteeringSend(queued(), commandId, {
      type: "received",
      record: record(receiptOverrides, status),
    }),
  );

describe("presentSteeringCommand", () => {
  it("shows the publication hold while classification runs", () => {
    expect(presentRecord().hold).toEqual({ kind: "classifying" });
  });

  it("asks the author to confirm or withdraw a stale expectation", () => {
    const view = presentRecord({
      deliveryState: "needs_confirmation",
      currentIntentRevision: FactoryIntentRevision.make(3),
    });
    expect(view.headline).toEqual({
      kind: "needs_confirmation",
      seenIntentRevision: FactoryIntentRevision.make(2),
      currentIntentRevision: FactoryIntentRevision.make(3),
      confirmation: null,
    });
    expect(view.actions).toEqual(["confirm", "withdraw"]);
  });

  // S5: Confirm binds to the revision whose changes are shown, not to the receipt's older one.
  it("binds Confirm to the revision of the changes shown", () => {
    const confirmation = {
      seenRevision: FactoryIntentRevision.make(2),
      currentRevision: FactoryIntentRevision.make(5),
      changes: [],
      omittedCount: 3,
    };
    const view = presentOnly(
      settleSteeringSend(queued(), commandId, {
        type: "received",
        record: {
          ...record({
            deliveryState: "needs_confirmation",
            currentIntentRevision: FactoryIntentRevision.make(3),
          }),
          confirmation,
        },
      }),
    );
    expect(view.headline).toMatchObject({ currentIntentRevision: 5, confirmation });
  });

  it("keeps an ambiguous hold visible and asks the author to clarify", () => {
    const view = presentRecord(
      {
        deliveryState: "delivered",
        holds: [
          {
            holdId: SteeringHoldId.make("hold:1"),
            commandId,
            stepId,
            state: "held",
            classification: "ambiguous",
          },
        ],
      },
      { deliveryLevel: "accepted", escalation: "author" },
    );
    expect(view.headline).toEqual({ kind: "delivered", level: "accepted" });
    expect(view.hold).toEqual({
      kind: "ambiguous",
      escalation: "author",
      recipient: null,
      recipientMissing: null,
    });
    expect(view.actions).toEqual(["clarify", "withdraw"]);
  });

  it("names the tool a correction waits behind and its deadline", () => {
    const view = presentRecord(
      { deliveryState: "waiting_on_tool" },
      { toolWait: { label: "build submission", waitClass: "build_link", deadlineAtMs: 90_000 } },
    );
    expect(view.headline).toEqual({
      kind: "waiting_on_tool",
      label: "build submission",
      waitClass: "build_link",
      deadlineAtMs: 90_000,
    });
  });

  it("offers only Stop when the harness takes no corrections", () => {
    const view = presentRecord(
      { deliveryState: "blocked" },
      { blockedReason: "adapter_cannot_deliver" },
    );
    expect(view.headline).toEqual({
      kind: "blocked",
      reason: "adapter_cannot_deliver",
      waitClass: null,
      label: null,
    });
    expect(view.actions).toEqual(["stop", "escalate"]);
  });

  it("offers Send again only where the agent definitely never got the correction", () => {
    for (const blockedReason of [
      "no_open_turn",
      "adapter_refused",
      "target_kept_changing",
    ] as const) {
      expect(presentRecord({ deliveryState: "blocked" }, { blockedReason }).actions).toEqual([
        "stop",
        "escalate",
        "resend",
      ]);
    }
    // adapter_error may have reached the provider: a re-send could apply it twice.
    for (const blockedReason of ["adapter_error", "no_next_turn", "tool_wait_deadline"] as const) {
      expect(presentRecord({ deliveryState: "blocked" }, { blockedReason }).actions).toEqual([
        "stop",
        "escalate",
      ]);
    }
  });

  it("offers a deliberate Queue on Blocked only when the target reports next-turn delivery", () => {
    const entry = settleSteeringSend(queued(), commandId, {
      type: "received",
      record: record({ deliveryState: "blocked" }, { blockedReason: "adapter_refused" }),
    })[0]!;
    expect(presentSteeringCommand(entry, { canQueue: true }).actions).toEqual([
      "stop",
      "escalate",
      "resend",
      "queue_next_turn",
    ]);
  });

  it("never offers Queue after a hand-off that may have reached the provider", () => {
    const entry = settleSteeringSend(queued(), commandId, {
      type: "received",
      record: record({ deliveryState: "blocked" }, { blockedReason: "adapter_error" }),
    })[0]!;
    expect(presentSteeringCommand(entry, { canQueue: true }).actions).toEqual(["stop", "escalate"]);
  });

  // Q8: a Claude correction that missed its turn may still run; anything but Stop could apply it
  // twice. An ambiguous hold keeps Clarify and Withdraw in front.
  it("offers only Stop on a correction that missed its turn", () => {
    for (const blockedReason of ["queued_after_turn", "ran_after_turn"] as const) {
      const entry = settleSteeringSend(queued(), commandId, {
        type: "received",
        record: record({ deliveryState: "blocked" }, { blockedReason }),
      })[0]!;
      expect(presentSteeringCommand(entry, { canQueue: true }).actions).toEqual([
        "stop",
        "escalate",
      ]);
      const held = presentRecord(
        {
          deliveryState: "blocked",
          holds: [
            {
              holdId: SteeringHoldId.make("hold:1"),
              commandId,
              stepId,
              state: "held",
              classification: "ambiguous",
            },
          ],
        },
        { blockedReason },
      );
      expect(held.actions).toEqual(["clarify", "withdraw", "stop", "escalate"]);
    }
  });

  // Q8 (Fable 18:08 UTC): one that never ran before its session ended may be sent again, once,
  // but not queued, which would send it a second time.
  it("offers Send again, not Queue, when the session ended before it ran", () => {
    const entry = settleSteeringSend(queued(), commandId, {
      type: "received",
      record: record({ deliveryState: "blocked" }, { blockedReason: "session_ended_unrun" }),
    })[0]!;
    expect(presentSteeringCommand(entry, { canQueue: true }).actions).toEqual([
      "stop",
      "escalate",
      "resend",
    ]);
  });

  it("offers neither Send again nor Queue once a command was sent again", () => {
    const entry = settleSteeringSend(queued(), commandId, {
      type: "received",
      record: record(
        { deliveryState: "blocked" },
        { blockedReason: "session_ended_unrun", duplicateAtMs: 9_000 },
      ),
    })[0]!;
    const newer = enqueueSteeringSend([], {
      send: { ...send(CommandId.make("command:2")), resendOf: commandId },
      targetLabel: "iOS build",
      now: 2_000,
    })[0]!;
    const view = presentSteeringCommand(entry, { canQueue: true }, newer);
    expect(view.actions).toEqual(["stop", "escalate"]);
    expect(view.resentAs).toEqual({ kind: "unsent" });
    expect(view.duplicateAtMs).toBe(9_000);
    expect(presentSteeringCommand(newer).resendOfEarlier).toBe(true);
  });

  it("offers Send again and Queue only to the correction's author", () => {
    const entry = settleSteeringSend(queued(), commandId, {
      type: "received",
      record: record({ deliveryState: "blocked" }, { blockedReason: "no_open_turn" }),
    })[0]!;
    const other = { canQueue: true, author: SteeringAuthorId.make("pm:bob") };
    expect(presentSteeringCommand(entry, other).actions).toEqual(["stop", "escalate"]);
    const own = { canQueue: true, author: entry.send.author };
    expect(presentSteeringCommand(entry, own).actions).toEqual([
      "stop",
      "escalate",
      "resend",
      "queue_next_turn",
    ]);
  });

  it("offers Escalate beside Stop once the server gives the reason, and only until it is escalated", () => {
    // The Send's own reply has no reason yet.
    expect(presentRecord({ deliveryState: "blocked" }).actions).toEqual(["stop"]);
    const escalation = {
      by: SteeringAuthorId.make("environment-owner"),
      recipient: SteeringAuthorId.make("environment-owner"),
      reason: "adapter_error" as const,
      atMs: 5,
    };
    const escalated = presentRecord(
      { deliveryState: "blocked" },
      { blockedReason: "adapter_error", blockedEscalation: escalation },
    );
    expect(escalated.actions).toEqual(["stop"]);
    expect(escalated.escalated).toEqual(escalation);
    // The record stays once the command moves on.
    expect(
      presentRecord({ deliveryState: "delivered" }, { blockedEscalation: escalation }).escalated,
    ).toEqual(escalation);
    // A session the server names no author for is not offered Escalate.
    const entry = settleSteeringSend(queued(), commandId, {
      type: "received",
      record: record({ deliveryState: "blocked" }, { blockedReason: "adapter_error" }),
    })[0]!;
    expect(presentSteeringCommand(entry, { canQueue: false, author: null }).actions).toEqual([
      "stop",
    ]);
  });
  // Fable 02:44 UTC, S6 and S8.
  it("offers Send again with the release on a stopped step, never Queue, and reads stopped over a verdict", () => {
    const entry = (status: Partial<SteeringCommandStatus>) =>
      settleSteeringSend(queued(), commandId, {
        type: "received",
        record: record({ deliveryState: "blocked" }, status),
      })[0]!;
    const noTurn = entry({ blockedReason: "no_open_turn" });
    expect(presentSteeringCommand(noTurn, { canQueue: true }).actions).toEqual([
      "stop",
      "escalate",
      "resend",
      "queue_next_turn",
    ]);
    expect(presentSteeringCommand(noTurn, { canQueue: true, stepHeld: true }).actions).toEqual([
      "stop",
      "escalate",
      "resend_release",
    ]);
    const stepStopped = entry({ blockedReason: "step_stopped" });
    // Sol confirm S1: an ambiguous hold keeps one Withdraw, in front.
    const ambiguous = settleSteeringSend(queued(), commandId, {
      type: "received",
      record: record(
        {
          deliveryState: "blocked",
          holds: [
            {
              holdId: SteeringHoldId.make("hold:1"),
              commandId,
              stepId,
              state: "held",
              classification: "ambiguous",
            },
          ],
        },
        { blockedReason: "step_stopped", escalation: "author" },
      ),
    })[0]!;
    expect(presentSteeringCommand(ambiguous).actions).toEqual([
      "clarify",
      "withdraw",
      "stop",
      "escalate",
      "resend",
    ]);
    expect(presentSteeringCommand(stepStopped, { canQueue: true }).actions).toEqual([
      "stop",
      "escalate",
      "resend",
      "withdraw",
    ]);
    const caught = presentSteeringCommand(
      entry({ stoppedBy: CommandId.make("stop:1"), verified: { passed: true } }),
    );
    expect(caught.headline).toEqual({
      kind: "stopped",
      stopCommandId: CommandId.make("stop:1"),
      stepId,
    });
  });

  it("counts a parked Send again as the replacement until it is withdrawn", () => {
    const resend = { ...send(CommandId.make("command:2")), resendOf: commandId };
    const parked = parkSteeringSends(
      enqueueSteeringSend([], { send: resend, targetLabel: "iOS build", now: 2_000 }),
      new Map([[stepId as string, CommandId.make("stop:1")]]),
    );
    expect(findSteeringResend(parked, commandId)?.transport).toBe("parked");
    expect(findSteeringResend(discardSteeringSend(parked, resend.commandId), commandId)).toBeNull();
  });

  it("does not count a refused Send again as the replacement", () => {
    const resend = (id: string) => ({ ...send(CommandId.make(id)), resendOf: commandId });
    const refused = (
      outbox: SteeringOutbox,
      id: string,
      reason: "future_revision" | "resend_exists",
    ) =>
      settleSteeringSend(
        enqueueSteeringSend(outbox, { send: resend(id), targetLabel: "iOS build", now: 2_000 }),
        CommandId.make(id),
        { type: "rejected", reason },
      );
    const afterRefusal = refused([], "command:2", "future_revision");
    expect(findSteeringResend(afterRefusal, commandId)).toBeNull();
    const exists = refused(afterRefusal, "command:3", "resend_exists");
    expect(findSteeringResend(exists, commandId)?.send.commandId).toBe("command:3");
    const pending = enqueueSteeringSend(exists, {
      send: resend("command:4"),
      targetLabel: "iOS build",
      now: 3_000,
    });
    expect(findSteeringResend(pending, commandId)?.send.commandId).toBe("command:4");
    const accepted = settleSteeringSend(pending, CommandId.make("command:4"), {
      type: "received",
      record: record({ commandId: CommandId.make("command:4") }),
    });
    expect(findSteeringResend([...accepted].toReversed(), commandId)?.transport).toBe("received");
  });

  it("keeps Clarify on an undeliverable correction whose hold is ambiguous", () => {
    const view = presentRecord({
      deliveryState: "undeliverable",
      targetAttemptId: null,
      undeliverableReason: "step_ended",
      holds: [
        {
          holdId: SteeringHoldId.make("hold:1"),
          commandId,
          stepId,
          state: "held",
          classification: "ambiguous",
        },
      ],
    });
    expect(view.actions).toEqual(["clarify", "withdraw", "choose_target"]);
  });

  it("asks for a new target when the chosen child ended, never another child", () => {
    const view = presentRecord({
      deliveryState: "undeliverable",
      targetAttemptId: null,
      undeliverableReason: "step_ended",
    });
    expect(view.headline).toEqual({ kind: "undeliverable", reason: "step_ended" });
    expect(view.actions).toEqual(["choose_target"]);
  });

  it("reports the end-of-turn fallback and a re-target beside the headline", () => {
    const replacement = FactoryAttemptId.make("attempt:ios-2");
    const view = presentRecord(
      {
        deliveryState: "delivered",
        targetAttemptId: replacement,
        retargetedFromAttemptId: attemptId,
      },
      { continued: true, deliveryLevel: "turn_started" },
    );
    expect(view.continued).toBe(true);
    expect(view.retargeted).toEqual({ from: attemptId, to: replacement });
  });

  it("keeps Applied and Verified apart", () => {
    expect(presentRecord({ deliveryState: "applied" }).headline).toEqual({ kind: "applied" });
    expect(
      presentRecord({ deliveryState: "applied" }, { verified: { passed: false } }).headline,
    ).toEqual({ kind: "verified", passed: false });
    expect(
      presentRecord({ deliveryState: "delivered" }, { notApplied: "ignored" }).headline,
    ).toEqual({ kind: "not_applied", cause: "ignored", blindSource: null, delivered: true });
    expect(
      presentRecord(
        { deliveryState: "delivered" },
        { notApplied: "not_determined", notAppliedBlindSource: "unclassified" },
      ).headline,
    ).toEqual({
      kind: "not_applied",
      cause: "not_determined",
      blindSource: "unclassified",
      delivered: true,
    });
  });

  it("summarizes released holds by classification", () => {
    const released = (classification: "immaterial" | "material") =>
      presentRecord({
        holds: [
          {
            holdId: SteeringHoldId.make("hold:1"),
            commandId,
            stepId,
            state: "released",
            classification,
          },
        ],
      }).hold;
    expect(released("material")).toEqual({ kind: "material" });
    expect(released("immaterial")).toEqual({ kind: "immaterial" });
  });

  it("drops withdrawn and passing commands from the open list, unless they ran twice or were withdrawn too late", () => {
    const entry = (r: SteeringCommandRecord) =>
      settleSteeringSend(queued(), commandId, { type: "received", record: r })[0]!;
    expect(isSteeringCommandOpen(entry(record({ deliveryState: "withdrawn" })))).toBe(false);
    expect(
      isSteeringCommandOpen(
        entry(record({ deliveryState: "applied" }, { verified: { passed: true } })),
      ),
    ).toBe(false);
    expect(
      isSteeringCommandOpen(
        entry(record({ deliveryState: "applied" }, { verified: { passed: false } })),
      ),
    ).toBe(true);
    const twice = { verified: { passed: true }, duplicateAtMs: 9_000 };
    expect(isSteeringCommandOpen(entry(record({ deliveryState: "applied" }, twice)))).toBe(true);
    // R3-4 (Fable 23:40 UTC): a withdrawal after delivery stays listed, even once its check passes.
    const tooLate = { verified: { passed: true }, withdrawnTooLate: true };
    expect(isSteeringCommandOpen(entry(record({ deliveryState: "applied" }, tooLate)))).toBe(true);
    // Fable 00:55 UTC: a withdrawn adapter error keeps its Blocked state and stays listed.
    const withdrawnError = { blockedReason: "adapter_error" as const, withdrawnTooLate: true };
    expect(isSteeringCommandOpen(entry(record({ deliveryState: "blocked" }, withdrawnError)))).toBe(
      true,
    );
    // S13: a passing first receipt still shows that "Send it anyway" changed nothing.
    const passed = record({ deliveryState: "applied" }, { verified: { passed: true } });
    const stopId = CommandId.make("stop:1");
    const anyway = sendParkedSteering(
      parkSteeringSends(queued(), new Map([[stepId as string, stopId]])),
      commandId,
      stopId,
    );
    const replied = settleSteeringSend(
      mergeSteeringRecords(anyway, [{ ...passed, send: send() }], {
        now: 5_000,
        labelFor: () => "unused",
      }),
      commandId,
      {
        type: "received",
        record: {
          ...passed,
          receipt: {
            ...passed.receipt,
            stopRelease: { outcome: "duplicate", named: stopId, heldBy: stopId },
          },
        },
      },
    );
    expect(isSteeringCommandOpen(replied[0]!)).toBe(true);
    expect(presentOnly(replied).releaseDuplicate).toBe(true);
  });
});

it("retains the original correction when a reply or snapshot names another request", () => {
  const { outbox } = claimSteeringResend(queued(), commandId);
  const wrong = record({ requestId: FactoryRequestId.make("request:other") });
  const retry = settleSteeringSend(outbox, commandId, { type: "received", record: wrong });
  expect(unsentSteeringCommands(retry)).toEqual([commandId]);
  const merged = mergeSteeringRecords(retry, [{ ...wrong, send: send() }], {
    now: 2,
    labelFor: () => "other",
  });
  expect(claimSteeringResend(merged, commandId).send).toEqual(send());
});
