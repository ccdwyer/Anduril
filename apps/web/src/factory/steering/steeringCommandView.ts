import type { CommandId } from "@t3tools/contracts/baseSchemas";
import type { FactoryAttemptId, FactoryIntentRevision } from "@t3tools/contracts/factory";
import type {
  SteeringBlindSource,
  SteeringBlockedReason,
  SteeringDeliveryLevel,
  SteeringEscalationRecipientMissing,
  SteeringNotAppliedCause,
  SteeringAuthorId,
  SteeringReceipt,
  SteeringSend,
  SteeringStopRelease,
  SteeringUndeliverableReason,
} from "@t3tools/contracts/factorySteering";
import type {
  SteeringBlockedEscalation,
  SteeringConfirmation,
} from "@t3tools/contracts/factorySteeringRpc";

/** The server's reason set (Steering, 2026-12-06). None reads as "failed". */
export type SteeringCommandBlockedReason = SteeringBlockedReason;

/**
 * Facts about a command the receipt alone does not carry (plan 3.4): why it was blocked, the tool
 * it waits behind, how far delivery is proven, the end-of-turn fallback, and the Applied and
 * Verified outcomes. The server folds them from its steer events.
 */
export interface SteeringCommandStatus {
  readonly blockedReason: SteeringCommandBlockedReason | null;
  readonly toolWait: {
    readonly label: string;
    readonly waitClass: string;
    readonly deadlineAtMs: number;
  } | null;
  readonly deliveryLevel: SteeringDeliveryLevel | null;
  /** B1-14: the open turn ended unread, so the instruction moved to a continuation turn. */
  readonly continued: boolean;
  readonly notApplied: SteeringNotAppliedCause | null;
  /** Present only when `notApplied` is "not_determined" (Fable, 22:50 UTC). */
  readonly notAppliedBlindSource?: SteeringBlindSource;
  readonly verified: { readonly passed: boolean } | null;
  readonly escalation: "author" | "owner" | null;
  /** Who that escalation went to when it fired, or why nobody could (Fable 19:53/19:59 UTC). */
  readonly escalationRecipient: SteeringAuthorId | null;
  readonly escalationRecipientMissingReason: SteeringEscalationRecipientMissing | null;
  /** B1-13: a person escalated this Blocked command to the project owner; null until then. */
  readonly blockedEscalation: SteeringBlockedEscalation | null;
  /** Q8: when this command still reached the agent after it was sent again (server clock). */
  readonly duplicateAtMs: number | null;
  /** Q2 (Fable 02:47 UTC): the Stop that caught this hand-off already on its way to the agent. */
  readonly stoppedBy: CommandId | null;
  /** Fable 23:13 UTC: withdrawn after upstream already held it; it reached the agent. */
  readonly withdrawnTooLate: boolean;
}

export interface SteeringCommandRecord {
  readonly receipt: SteeringReceipt;
  readonly status: SteeringCommandStatus;
  /** S5: what changed since the Send was written; set only while it needs confirmation. */
  readonly confirmation: SteeringConfirmation | null;
  /**
   * B1-18: the freeze holds it (it needs a new turn) until the freeze lifts. From the composer
   * state; a Send's own reply does not say, so absent reads as not frozen.
   */
  readonly frozen?: boolean;
  /** B1-18: a verdict would release its publication hold, but the freeze keeps it held. */
  readonly holdFrozen?: boolean;
}

/** Why the server refused a Send outright. No receipt exists and nothing reached the agent. */
export type SteeringSendRejection =
  | "command_id_reused"
  | "future_revision"
  | "not_permitted"
  // Send again (Q8): the earlier command is not Blocked, may still run, or was sent again already.
  | "resend_not_blocked"
  | "resend_not_allowed"
  | "resend_exists";

/**
 * One Send as this client knows it. `unsent`: no receipt is known, so the factory may not have it
 * (B1-9); the same command id is sent again on reconnect and the server treats it as a no-op if
 * it already committed the receipt.
 */
export interface SteeringOutboxEntry {
  readonly send: SteeringSend;
  readonly targetLabel: string;
  readonly createdAt: number;
  /**
   * `parked` (Fable 02:44 UTC, condition 7): unsent when its step was stopped, so it is no longer
   * sent again on its own; the author sends it anyway or withdraws it.
   */
  readonly transport: "unsent" | "sending" | "received" | "rejected" | "parked";
  /** Requests started for this command; kept in the store so it outlives a composer remount. */
  readonly attempt: number;
  readonly rejection: SteeringSendRejection | null;
  readonly record: SteeringCommandRecord | null;
  /**
   * S3: a Send naming a Stop whose own reply said the factory already had it (`duplicate`), so it
   * lifted nothing. Only that reply says so; the record keeps the first receipt.
   */
  readonly releaseDuplicate?: true;
  /**
   * F3/F4 (Fable 05:00 UTC): Withdraw it went to the server and was not confirmed. It stays with
   * the entry when the server's record arrives, until a withdrawal is tried again.
   */
  readonly withdrawUnconfirmed?: true;
  /**
   * Sol S8: the withdrawal of this entry waiting for the server, so every view shares the lock and
   * only that attempt's reply ends it. Never kept across a reload.
   */
  readonly withdrawing?: number;
}

export type SteeringCommandHeadline =
  | { readonly kind: "unsent" }
  | { readonly kind: "parked" }
  /** Q2: caught by a Stop on its way to the agent; the server never sends it again. */
  | { readonly kind: "stopped"; readonly stopCommandId: CommandId; readonly stepId: string }
  | { readonly kind: "sending" }
  | { readonly kind: "rejected"; readonly reason: SteeringSendRejection }
  | { readonly kind: "received" }
  | { readonly kind: "routed" }
  | {
      readonly kind: "needs_confirmation";
      readonly seenIntentRevision: FactoryIntentRevision;
      /** The revision Confirm binds to: the one whose changes are shown. */
      readonly currentIntentRevision: FactoryIntentRevision | null;
      readonly confirmation: SteeringConfirmation | null;
    }
  | { readonly kind: "delivered"; readonly level: SteeringDeliveryLevel | null }
  | {
      readonly kind: "waiting_on_tool";
      readonly label: string;
      readonly waitClass: string | null;
      readonly deadlineAtMs: number | null;
    }
  | {
      readonly kind: "blocked";
      readonly reason: SteeringCommandBlockedReason | null;
      readonly waitClass: string | null;
      readonly label: string | null;
    }
  | { readonly kind: "undeliverable"; readonly reason: SteeringUndeliverableReason | null }
  | { readonly kind: "applied" }
  | {
      readonly kind: "not_applied";
      readonly cause: SteeringNotAppliedCause;
      readonly blindSource: SteeringBlindSource | null;
      /** The correction's own receipt says it reached the agent (Fable 22:19 UTC). */
      readonly delivered: boolean;
    }
  | { readonly kind: "verified"; readonly passed: boolean }
  | { readonly kind: "withdrawn" };

/** Publication track (plan 3.5), summarized over the command's holds. */
export type SteeringHoldLine =
  | { readonly kind: "none" }
  | { readonly kind: "classifying" }
  | {
      readonly kind: "ambiguous";
      readonly escalation: "author" | "owner" | null;
      readonly recipient: SteeringAuthorId | null;
      readonly recipientMissing: SteeringEscalationRecipientMissing | null;
    }
  | { readonly kind: "material" }
  | { readonly kind: "immaterial" }
  | { readonly kind: "withdrawn" };

export type SteeringCommandAction =
  | "confirm"
  | "withdraw"
  | "clarify"
  | "stop"
  | "queue_next_turn"
  | "resend"
  | "choose_target"
  | "escalate"
  // Send again naming the Stop that holds the step, so it runs again (Fable 02:44 UTC).
  | "resend_release";

export interface SteeringCommandPresentation {
  readonly commandId: CommandId;
  readonly kind: SteeringSend["kind"];
  readonly content: string;
  readonly targetLabel: string;
  readonly headline: SteeringCommandHeadline;
  readonly hold: SteeringHoldLine;
  /** B1-14 fallback, reported beside the headline. */
  readonly continued: boolean;
  /** B1-18: held by the freeze until it lifts. */
  readonly frozen: boolean;
  /** B1-18: publishing held by the freeze, although a verdict would release it. */
  readonly holdFrozen: boolean;
  readonly retargeted: {
    readonly from: FactoryAttemptId;
    readonly to: FactoryAttemptId | null;
  } | null;
  /** Q8: this command was sent again for an earlier, Blocked one. */
  readonly resendOfEarlier: boolean;
  /** Q8: this command was sent again; the newer command's headline. */
  readonly resentAs: SteeringCommandHeadline | null;
  /** Q8: this command still reached the agent after it was sent again (server clock). */
  readonly duplicateAtMs: number | null;
  /** Fable 23:13 UTC: withdrawn too late, so it reached the agent. */
  readonly withdrawnTooLate: boolean;
  /** B1-13: its escalation to the project owner, kept after the command moves on. */
  readonly escalated: SteeringBlockedEscalation | null;
  /** Condition 2: what this Send did to the Stop holding its step, decided at its receipt. */
  readonly stopRelease: SteeringStopRelease | null;
  /** S3: this Send's own reply said the factory already had it, so it lifted no Stop. */
  readonly releaseDuplicate: boolean;
  readonly actions: ReadonlyArray<SteeringCommandAction>;
}

const holdLine = (record: SteeringCommandRecord): SteeringHoldLine => {
  const holds = record.receipt.holds;
  if (holds.length === 0) return { kind: "none" };
  if (holds.every((hold) => hold.state === "withdrawn")) return { kind: "withdrawn" };
  const held = holds.filter((hold) => hold.state === "held");
  // Ambiguous wins: one ambiguous hold is enough to need the author, whatever the others say.
  if (held.some((hold) => hold.classification === "ambiguous")) {
    return {
      kind: "ambiguous",
      escalation: record.status.escalation,
      recipient: record.status.escalationRecipient,
      recipientMissing: record.status.escalationRecipientMissingReason,
    };
  }
  if (held.length > 0) return { kind: "classifying" };
  return holds.some((hold) => hold.classification === "material")
    ? { kind: "material" }
    : { kind: "immaterial" };
};

const headlineFor = (entry: SteeringOutboxEntry): SteeringCommandHeadline => {
  if (entry.transport === "rejected" && entry.rejection !== null) {
    return { kind: "rejected", reason: entry.rejection };
  }
  const record = entry.record;
  if (record === null) {
    if (entry.transport === "parked") return { kind: "parked" };
    return { kind: entry.transport === "sending" ? "sending" : "unsent" };
  }
  const { receipt, status } = record;
  // Condition 4: a hand-off the Stop caught is never shown as acted on, whatever it reached, a
  // check's verdict included (S8).
  if (status.stoppedBy !== null) {
    return { kind: "stopped", stopCommandId: status.stoppedBy, stepId: entry.send.target.stepId };
  }
  if (status.verified !== null) return { kind: "verified", passed: status.verified.passed };
  if (status.notApplied !== null) {
    return {
      kind: "not_applied",
      cause: status.notApplied,
      blindSource: status.notAppliedBlindSource ?? null,
      delivered: receipt.deliveryState === "delivered",
    };
  }
  switch (receipt.deliveryState) {
    case "received":
      return { kind: "received" };
    case "routed":
      return { kind: "routed" };
    case "needs_confirmation":
      return {
        kind: "needs_confirmation",
        seenIntentRevision: entry.send.expectedIntentRevision,
        currentIntentRevision:
          record.confirmation?.currentRevision ?? receipt.currentIntentRevision,
        confirmation: record.confirmation,
      };
    case "delivered":
      return { kind: "delivered", level: status.deliveryLevel };
    case "waiting_on_tool":
      return {
        kind: "waiting_on_tool",
        label: status.toolWait?.label ?? "",
        waitClass: status.toolWait?.waitClass ?? null,
        deadlineAtMs: status.toolWait?.deadlineAtMs ?? null,
      };
    case "blocked":
      return {
        kind: "blocked",
        reason: status.blockedReason,
        waitClass: status.toolWait?.waitClass ?? null,
        label: status.toolWait?.label ?? null,
      };
    case "undeliverable":
      return { kind: "undeliverable", reason: receipt.undeliverableReason };
    case "applied":
      return { kind: "applied" };
    case "verified":
      // Reached only when the status has no check result; the state itself means the check passed.
      return { kind: "verified", passed: true };
    case "withdrawn":
      return { kind: "withdrawn" };
  }
};

/**
 * Plan 3.3: Blocked offers Stop. "Send again" only where the agent definitely never got the
 * correction (Steering, 2026-12-06): not after `adapter_error`, whose hand-off may have reached
 * the provider, and not where a new Send would be blocked the same way. Queue only when the server
 * reports next-turn delivery for the target.
 */
// Q8: a Claude correction that missed its turn may still run; Send again or Queue could apply it
// twice, so Stop only. One that never ran before its session ended may be sent again, once.
const MISSED_TURN: ReadonlySet<SteeringCommandBlockedReason> = new Set([
  "queued_after_turn",
  "ran_after_turn",
]);

const blockedActions = (
  reason: SteeringCommandBlockedReason | null,
  canQueue: boolean,
  escalated: boolean,
): ReadonlyArray<SteeringCommandAction> => {
  // B1-13 (Fable 06:16 UTC): any Blocked reason may be escalated, once, beside Stop. It waits for
  // the server's reason, since the Send's own reply has none.
  const stop: ReadonlyArray<SteeringCommandAction> =
    reason !== null && !escalated ? ["stop", "escalate"] : ["stop"];
  if (reason !== null && MISSED_TURN.has(reason)) return stop;
  if (reason === "session_ended_unrun") return [...stop, "resend"];
  // It never reached the agent; Queue would need the same release, so Send again only.
  // Fable 04:47 UTC (S1): Withdraw too, since a retry may have sent it before it could park.
  if (reason === "step_stopped") return [...stop, "resend", "withdraw"];
  return [
    ...stop,
    ...(reason === "adapter_refused" ||
    reason === "no_open_turn" ||
    reason === "target_kept_changing" ||
    reason === "routing_failed"
      ? (["resend"] as const)
      : []),
    // Queue sends it again too, so not after a hand-off that may have reached the provider.
    ...(canQueue && reason !== null && reason !== "adapter_error"
      ? (["queue_next_turn"] as const)
      : []),
  ];
};

const actionsFor = (
  headline: SteeringCommandHeadline,
  hold: SteeringHoldLine,
  canQueue: boolean,
  escalated: boolean,
): ReadonlyArray<SteeringCommandAction> => {
  switch (headline.kind) {
    case "needs_confirmation":
      return ["confirm", "withdraw"];
    // Fable 04:47 UTC (S9): its actions are in the request's Stopped steps list.
    case "parked":
      return [];
    // Q2: the server never resends it; the author may, through the release rule.
    case "stopped":
      return ["resend"];
    case "blocked": {
      const fallback = blockedActions(headline.reason, canQueue, escalated);
      // One Withdraw, in front: step_stopped already offers it (Sol confirm S1).
      return hold.kind === "ambiguous"
        ? ["clarify", "withdraw", ...fallback.filter((action) => action !== "withdraw")]
        : fallback;
    }
    case "undeliverable":
      // Never re-sent to a different child: the author picks the new target. An ambiguous hold
      // on the original still needs its answer.
      return hold.kind === "ambiguous"
        ? ["clarify", "withdraw", "choose_target"]
        : ["choose_target"];
    case "unsent":
    case "sending":
    case "rejected":
    case "withdrawn":
      return [];
    default:
      return hold.kind === "ambiguous" ? ["clarify", "withdraw"] : [];
  }
};

// Fable 02:44 UTC: on a stopped step, Send again names the Stop holding it so it runs again, and
// Queue, which would need the same release, is not offered (S6). Once nothing holds the step, a
// plain Send again runs.
const whileHeld = (
  actions: ReadonlyArray<SteeringCommandAction>,
  stepHeld: boolean,
): ReadonlyArray<SteeringCommandAction> =>
  stepHeld
    ? actions.flatMap((action): ReadonlyArray<SteeringCommandAction> => {
        if (action === "resend") return ["resend_release"];
        return action === "queue_next_turn" ? [] : [action];
      })
    : actions;

// A command is sent again at most once (Q8), and only by its author.
const RESENDS: ReadonlySet<SteeringCommandAction> = new Set([
  "resend",
  "queue_next_turn",
  "resend_release",
]);

/** `resentAs`: the newer command sent again for this one, if any. `author`: who is looking. */
export const presentSteeringCommand = (
  entry: SteeringOutboxEntry,
  target: {
    readonly canQueue: boolean;
    readonly author?: SteeringAuthorId | null | undefined;
    /** A Stop holds the command's step now (`stopHolds`). */
    readonly stepHeld?: boolean;
  } = {
    canQueue: false,
  },
  resentAs: SteeringOutboxEntry | null = null,
): SteeringCommandPresentation => {
  const headline = headlineFor(entry);
  const hold = entry.record === null ? ({ kind: "none" } as const) : holdLine(entry.record);
  const receipt = entry.record?.receipt ?? null;
  const escalated = entry.record?.status.blockedEscalation ?? null;
  const actions = whileHeld(
    actionsFor(headline, hold, target.canQueue, escalated !== null),
    target.stepHeld ?? false,
  );
  const resendable =
    resentAs === null && (target.author === undefined || target.author === entry.send.author);
  // A session the server names no author for can't act; a recorded escalation still shows.
  const visible =
    target.author === null ? actions.filter((action) => action !== "escalate") : actions;
  return {
    commandId: entry.send.commandId,
    kind: entry.send.kind,
    content: entry.send.content,
    targetLabel: entry.targetLabel,
    headline,
    hold,
    continued: entry.record?.status.continued ?? false,
    frozen: entry.record?.frozen === true,
    holdFrozen: entry.record?.holdFrozen === true,
    retargeted:
      receipt?.retargetedFromAttemptId != null
        ? { from: receipt.retargetedFromAttemptId, to: receipt.targetAttemptId }
        : null,
    resendOfEarlier: entry.send.resendOf !== undefined,
    resentAs: resentAs === null ? null : headlineFor(resentAs),
    duplicateAtMs: entry.record?.status.duplicateAtMs ?? null,
    withdrawnTooLate: entry.record?.status.withdrawnTooLate === true,
    escalated,
    stopRelease: entry.record?.receipt.stopRelease ?? null,
    releaseDuplicate: entry.releaseDuplicate === true,
    actions: resendable ? visible : visible.filter((action) => !RESENDS.has(action)),
  };
};

/**
 * Commands still worth showing: not withdrawn, not verified as passing, unless run twice (Q8) or
 * withdrawn when the agent had it or may have had it (R3-4, Fable 23:40 and 00:55 UTC).
 */
export const isSteeringCommandOpen = (entry: SteeringOutboxEntry): boolean => {
  if (entry.record?.status.duplicateAtMs != null) return true;
  // R3-4: withdrawn after delivery, or after an adapter error whose delivery is unknown; the row
  // stays to say the agent had it, or may have.
  if (entry.record?.status.withdrawnTooLate === true) return true;
  // S13: "Send it anyway" changed nothing; the row stays to say so, even after a passing check.
  if (entry.releaseDuplicate === true) return true;
  const headline = headlineFor(entry);
  return !(headline.kind === "withdrawn" || (headline.kind === "verified" && headline.passed));
};
