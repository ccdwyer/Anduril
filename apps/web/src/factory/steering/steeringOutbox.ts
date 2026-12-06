import type { CommandId, SteeringSend } from "@t3tools/contracts";

import type {
  SteeringCommandRecord,
  SteeringOutboxEntry,
  SteeringSendRejection,
} from "./steeringCommandView";

/**
 * B1-9 on the client: every Send is kept, in send order, from the click until the server's
 * record of it is known. An entry without a receipt stays `unsent` and is offered again with the
 * same command id, so a reply lost to a dropped connection can never create a second command.
 */
export type SteeringOutbox = ReadonlyArray<SteeringOutboxEntry>;

const update = (
  outbox: SteeringOutbox,
  commandId: CommandId,
  change: (entry: SteeringOutboxEntry) => SteeringOutboxEntry,
): SteeringOutbox =>
  outbox.map((entry) => (entry.send.commandId === commandId ? change(entry) : entry));

export const enqueueSteeringSend = (
  outbox: SteeringOutbox,
  input: { readonly send: SteeringSend; readonly targetLabel: string; readonly now: number },
): SteeringOutbox => {
  if (outbox.some((entry) => entry.send.commandId === input.send.commandId)) return outbox;
  return [
    ...outbox,
    {
      send: input.send,
      targetLabel: input.targetLabel,
      createdAt: input.now,
      transport: "unsent",
      attempt: 0,
      rejection: null,
      record: null,
    },
  ];
};

/** Only an unsent entry starts a request, so one command has at most one request in flight. */
export const claimSteeringResend = (
  outbox: SteeringOutbox,
  commandId: CommandId,
): {
  readonly outbox: SteeringOutbox;
  readonly send: SteeringSend | null;
  readonly attempt: number;
} => {
  const entry = outbox.find((candidate) => candidate.send.commandId === commandId);
  if (entry === undefined || entry.transport !== "unsent")
    return { outbox, send: null, attempt: 0 };
  const attempt = entry.attempt + 1;
  return {
    outbox: update(outbox, commandId, (current) => ({ ...current, transport: "sending", attempt })),
    send: entry.send,
    attempt,
  };
};

export const unsentSteeringCommands = (outbox: SteeringOutbox): ReadonlyArray<CommandId> =>
  outbox.filter((entry) => entry.transport === "unsent").map((entry) => entry.send.commandId);

export type SteeringSendOutcome =
  | { readonly type: "received"; readonly record: SteeringCommandRecord }
  /** No answer (offline, dropped, timed out): whether the server committed it is unknown. */
  /** `attempt`: which request had no answer; an older request's silence never reopens a newer one. */
  | { readonly type: "unknown"; readonly attempt?: number }
  | { readonly type: "rejected"; readonly reason: SteeringSendRejection };

export const settleSteeringSend = (
  outbox: SteeringOutbox,
  commandId: CommandId,
  outcome: SteeringSendOutcome,
): SteeringOutbox =>
  update(outbox, commandId, (entry) => {
    // A conflict is final: a late reply to an earlier request never replaces it.
    if (entry.rejection === "command_id_reused") return entry;
    switch (outcome.type) {
      case "received":
        // A record from the server's state is newer than the Send's own reply.
        return {
          ...entry,
          transport: "received",
          rejection: null,
          record: entry.record ?? outcome.record,
        };
      case "unknown":
        // Only an in-flight Send goes back to unsent: a record proves the receipt, and a refusal
        // already settled it.
        return entry.record === null &&
          entry.transport === "sending" &&
          (outcome.attempt === undefined || outcome.attempt === entry.attempt)
          ? { ...entry, transport: "unsent" }
          : entry;
      case "rejected":
        return entry.record === null
          ? { ...entry, transport: "rejected", rejection: outcome.reason }
          : entry;
    }
  });

// The server stores the session's actor as the author, so the client's author is not compared.
const sameSend = (left: SteeringSend, right: SteeringSend): boolean =>
  left.requestId === right.requestId &&
  left.target.stepId === right.target.stepId &&
  left.target.seenAttemptId === right.target.seenAttemptId &&
  left.expectedIntentRevision === right.expectedIntentRevision &&
  left.kind === right.kind &&
  left.content === right.content &&
  left.resendOf === right.resendOf;

/**
 * The server's current records for this author's commands. A record proves the receipt, so it
 * settles an unsent or in-flight entry too. Records this client never sent (another tab) are added.
 */
export const mergeSteeringRecords = (
  outbox: SteeringOutbox,
  records: ReadonlyArray<SteeringCommandRecord & { readonly send: SteeringSend }>,
  input: { readonly now: number; readonly labelFor: (send: SteeringSend) => string },
): SteeringOutbox => {
  const byId = new Map(records.map((record) => [record.receipt.commandId, record] as const));
  const merged = outbox.map((entry): SteeringOutboxEntry => {
    const record = byId.get(entry.send.commandId);
    if (record === undefined) return entry;
    byId.delete(entry.send.commandId);
    // Fable 19:48 UTC: a record of different content under this id is not this Send's receipt.
    if (!sameSend(entry.send, record.send)) {
      return {
        ...entry,
        transport: "rejected" as const,
        rejection: "command_id_reused",
        record: null,
      };
    }
    return {
      ...entry,
      transport: "received" as const,
      rejection: null,
      record: { receipt: record.receipt, status: record.status, confirmation: record.confirmation },
    };
  });
  const added = [...byId.values()]
    .toSorted((left, right) => left.receipt.receiptOrder - right.receipt.receiptOrder)
    .map((record): SteeringOutboxEntry => ({
      send: record.send,
      targetLabel: input.labelFor(record.send),
      createdAt: input.now,
      transport: "received",
      attempt: 0,
      rejection: null,
      record: { receipt: record.receipt, status: record.status, confirmation: record.confirmation },
    }));
  return [...merged, ...added];
};

/**
 * Q8: the command sent again for this one. A refused attempt is no replacement, unless the server
 * says one already exists; one still sending holds the place so it is not sent twice.
 */
export const findSteeringResend = (
  outbox: SteeringOutbox,
  commandId: CommandId,
): SteeringOutboxEntry | null => {
  const resends = outbox.filter((entry) => entry.send.resendOf === commandId);
  return (
    resends.find((entry) => entry.record !== null) ??
    resends.find((entry) => entry.transport === "unsent" || entry.transport === "sending") ??
    resends.find((entry) => entry.rejection === "resend_exists") ??
    null
  );
};
