import type {
  CommandId,
  FactoryAttemptId,
  FactoryIntentRevision,
  SteeringBlindSource,
  SteeringBlockedEscalation,
  SteeringBlockedReason,
  SteeringConfirmation,
  SteeringDeliveryLevel,
  SteeringNotAppliedCause,
  SteeringAuthorId,
  SteeringReceipt,
  SteeringSend,
  SteeringUndeliverableReason,
} from "@t3tools/contracts";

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
  /** B1-13: a person escalated this Blocked command to the project owner; null until then. */
  readonly blockedEscalation: SteeringBlockedEscalation | null;
  /** Q8: when this command still reached the agent after it was sent again (server clock). */
  readonly duplicateAtMs: number | null;
}

export interface SteeringCommandRecord {
  readonly receipt: SteeringReceipt;
  readonly status: SteeringCommandStatus;
  /** S5: what changed since the Send was written; set only while it needs confirmation. */
  readonly confirmation: SteeringConfirmation | null;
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
  readonly transport: "unsent" | "sending" | "received" | "rejected";
  /** Requests started for this command; kept in the store so it outlives a composer remount. */
  readonly attempt: number;
  readonly rejection: SteeringSendRejection | null;
  readonly record: SteeringCommandRecord | null;
}

export type SteeringCommandHeadline =
  | { readonly kind: "unsent" }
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
    }
  | { readonly kind: "verified"; readonly passed: boolean }
  | { readonly kind: "withdrawn" };

/** Publication track (plan 3.5), summarized over the command's holds. */
export type SteeringHoldLine =
  | { readonly kind: "none" }
  | { readonly kind: "classifying" }
  | { readonly kind: "ambiguous"; readonly escalation: "author" | "owner" | null }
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
  | "escalate";

export interface SteeringCommandPresentation {
  readonly commandId: CommandId;
  readonly kind: SteeringSend["kind"];
  readonly content: string;
  readonly targetLabel: string;
  readonly headline: SteeringCommandHeadline;
  readonly hold: SteeringHoldLine;
  /** B1-14 fallback, reported beside the headline. */
  readonly continued: boolean;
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
  /** B1-13: its escalation to the project owner, kept after the command moves on. */
  readonly escalated: SteeringBlockedEscalation | null;
  readonly actions: ReadonlyArray<SteeringCommandAction>;
}

const holdLine = (record: SteeringCommandRecord): SteeringHoldLine => {
  const holds = record.receipt.holds;
  if (holds.length === 0) return { kind: "none" };
  if (holds.every((hold) => hold.state === "withdrawn")) return { kind: "withdrawn" };
  const held = holds.filter((hold) => hold.state === "held");
  // Ambiguous wins: one ambiguous hold is enough to need the author, whatever the others say.
  if (held.some((hold) => hold.classification === "ambiguous")) {
    return { kind: "ambiguous", escalation: record.status.escalation };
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
  if (record === null) return { kind: entry.transport === "sending" ? "sending" : "unsent" };
  const { receipt, status } = record;
  if (status.verified !== null) return { kind: "verified", passed: status.verified.passed };
  if (status.notApplied !== null) {
    return {
      kind: "not_applied",
      cause: status.notApplied,
      blindSource: status.notAppliedBlindSource ?? null,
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
  return [
    ...stop,
    ...(reason === "adapter_refused" ||
    reason === "no_open_turn" ||
    reason === "target_kept_changing"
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
    case "blocked": {
      const fallback = blockedActions(headline.reason, canQueue, escalated);
      return hold.kind === "ambiguous" ? ["clarify", "withdraw", ...fallback] : fallback;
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

// A command is sent again at most once (Q8), and only by its author.
const RESENDS: ReadonlySet<SteeringCommandAction> = new Set(["resend", "queue_next_turn"]);

/** `resentAs`: the newer command sent again for this one, if any. `author`: who is looking. */
export const presentSteeringCommand = (
  entry: SteeringOutboxEntry,
  target: { readonly canQueue: boolean; readonly author?: SteeringAuthorId | null | undefined } = {
    canQueue: false,
  },
  resentAs: SteeringOutboxEntry | null = null,
): SteeringCommandPresentation => {
  const headline = headlineFor(entry);
  const hold = entry.record === null ? ({ kind: "none" } as const) : holdLine(entry.record);
  const receipt = entry.record?.receipt ?? null;
  const escalated = entry.record?.status.blockedEscalation ?? null;
  const actions = actionsFor(headline, hold, target.canQueue, escalated !== null);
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
    retargeted:
      receipt?.retargetedFromAttemptId != null
        ? { from: receipt.retargetedFromAttemptId, to: receipt.targetAttemptId }
        : null,
    resendOfEarlier: entry.send.resendOf !== undefined,
    resentAs: resentAs === null ? null : headlineFor(resentAs),
    duplicateAtMs: entry.record?.status.duplicateAtMs ?? null,
    escalated,
    actions: resendable ? visible : visible.filter((action) => !RESENDS.has(action)),
  };
};

/** Commands still worth showing: not withdrawn, not verified as passing, unless run twice (Q8). */
export const isSteeringCommandOpen = (entry: SteeringOutboxEntry): boolean => {
  if (entry.record?.status.duplicateAtMs != null) return true;
  const headline = headlineFor(entry);
  return !(headline.kind === "withdrawn" || (headline.kind === "verified" && headline.passed));
};
