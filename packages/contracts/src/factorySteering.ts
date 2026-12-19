import { FactoryProjectRole } from "./factoryProjectRole.ts";
import * as Schema from "effect/Schema";
import {
  CommandId,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "./factory.ts";

export const SteeringAuthorId = TrimmedNonEmptyString.pipe(Schema.brand("SteeringAuthorId"));
export type SteeringAuthorId = typeof SteeringAuthorId.Type;

export const SteeringHoldId = TrimmedNonEmptyString.pipe(Schema.brand("SteeringHoldId"));
export type SteeringHoldId = typeof SteeringHoldId.Type;

export const SteeringDecisionId = TrimmedNonEmptyString.pipe(Schema.brand("SteeringDecisionId"));
export type SteeringDecisionId = typeof SteeringDecisionId.Type;

/**
 * A Send: text that reaches the agent and is held for publication until classified. Approve and
 * Stop are separate commands with their own schemas, so text can never become an approval.
 */
export const SteeringSendKind = Schema.Literals(["steer", "queue", "scope_change"]);
export type SteeringSendKind = typeof SteeringSendKind.Type;

/** The logical step and the attempt the author saw when they sent. */
export const SteeringTarget = Schema.Struct({
  stepId: FactoryStepId,
  seenAttemptId: FactoryAttemptId,
});
export type SteeringTarget = typeof SteeringTarget.Type;

export const SteeringSend = Schema.Struct({
  commandId: CommandId,
  author: SteeringAuthorId,
  requestId: FactoryRequestId,
  target: SteeringTarget,
  expectedIntentRevision: FactoryIntentRevision,
  kind: SteeringSendKind,
  content: Schema.String,
  /** Send again (Fable Q8, 18:08 UTC): the Blocked command, in the same request, this replaces. */
  resendOf: Schema.optional(CommandId),
  /**
   * The Stop this Send lifts, which the person confirmed when sending (Fable, 02:44 UTC). Only
   * the Stop holding the target step is lifted, at first receipt; it is not part of the command
   * a reused id is compared on.
   */
  releasesStop: Schema.optionalKey(CommandId),
});
export type SteeringSend = typeof SteeringSend.Type;

/** A child the composer can steer: an active step and the attempt currently running it. */
export const SteeringComposerTarget = Schema.Struct({
  stepId: FactoryStepId,
  attemptId: FactoryAttemptId,
  parentStepId: Schema.NullOr(FactoryStepId),
  label: TrimmedNonEmptyString,
});
export type SteeringComposerTarget = typeof SteeringComposerTarget.Type;

/** Delivery track (plan 3.4). `needs_confirmation` counts as routed for the route metric. */
export const SteeringDeliveryState = Schema.Literals([
  "received",
  "routed",
  "needs_confirmation",
  "delivered",
  "waiting_on_tool",
  "blocked",
  "undeliverable",
  "applied",
  "verified",
  "withdrawn",
]);
export type SteeringDeliveryState = typeof SteeringDeliveryState.Type;

/** Publication track (plan 3.5). An ambiguous hold stays `held`; time never releases a hold. */
export const SteeringHoldState = Schema.Literals(["held", "released", "withdrawn"]);
export type SteeringHoldState = typeof SteeringHoldState.Type;

export const SteeringClassification = Schema.Literals([
  "pending",
  "immaterial",
  "material",
  "ambiguous",
]);
export type SteeringClassification = typeof SteeringClassification.Type;

export const SteeringHold = Schema.Struct({
  holdId: SteeringHoldId,
  commandId: CommandId,
  stepId: FactoryStepId,
  state: SteeringHoldState,
  classification: SteeringClassification,
});
export type SteeringHold = typeof SteeringHold.Type;

export const SteeringUndeliverableReason = Schema.Literals(["step_ended", "unknown_step"]);
export type SteeringUndeliverableReason = typeof SteeringUndeliverableReason.Type;

/**
 * What a Send did to the Stop holding its step (Fable, 02:44 UTC, condition 2). Decided once, at
 * first receipt; a resend of the same command id changes nothing (`duplicate`).
 */
/**
 * How a Stop settled (Fable 03:51 and 04:05 UTC): upstream accepted its interrupt request (the
 * run may still be ending, never "stopped" until `stop.run_ended`), the turn's end while it
 * waited (or reported by the interrupt), startup after its try was lost, or no turn was open.
 * `no_live_run` (Fable 22:38 UTC): the step's run had ended and its continuation had not started.
 */
export const SteeringStopSettledBy = Schema.Literals([
  "interrupt_requested",
  "turn_end",
  "startup",
  "no_open_turn",
  "no_live_run",
]);
export type SteeringStopSettledBy = typeof SteeringStopSettledBy.Type;

/**
 * Why a failed Stop's notice closed (Fable 04:19 UTC): a newer Stop was received on its step, or
 * no run is live on the step any more.
 */
export const SteeringStopFailureClearCause = Schema.Literals(["newer_stop", "no_run_live"]);
export type SteeringStopFailureClearCause = typeof SteeringStopFailureClearCause.Type;

/** Why a scheduled task's message into a factory thread was refused (Fable 04:21 UTC). */
export const SteeringScheduleRefusal = Schema.Literals(["step_stopped", "request_running"]);
export type SteeringScheduleRefusal = typeof SteeringScheduleRefusal.Type;

export const SteeringStopReleaseOutcome = Schema.Literals([
  // It named the Stop holding the step: the hold is lifted.
  "released",
  // The step is held and it named no Stop.
  "missing",
  // It named a Stop of this step that a newer Stop replaced, or that was already lifted.
  "stale",
  // It named a Stop of another step.
  "wrong_step",
  // It named no delivered Stop.
  "not_a_stop",
  // The command id was already received: nothing changed.
  "duplicate",
  // Its author may not lift a Stop: only the request's PM or project owner may (Fable 04:21 UTC).
  "not_permitted",
]);
export type SteeringStopReleaseOutcome = typeof SteeringStopReleaseOutcome.Type;

export const SteeringStopRelease = Schema.Struct({
  outcome: SteeringStopReleaseOutcome,
  /** The Stop the Send named; null when it named none. */
  named: Schema.NullOr(CommandId),
  /** The Stop holding the target step after this Send; null when the step is not held. */
  heldBy: Schema.NullOr(CommandId),
});
export type SteeringStopRelease = typeof SteeringStopRelease.Type;

/** What the author sees once the receipt is durable, and again on reconnect. */
export const SteeringReceipt = Schema.Struct({
  commandId: CommandId,
  requestId: FactoryRequestId,
  kind: SteeringSendKind,
  /** Commit order of steering receipts; the coordinator `seq` is stamped on the event. */
  receiptOrder: NonNegativeInt,
  deliveryState: SteeringDeliveryState,
  /** The attempt the Send was routed to; null when undeliverable. */
  targetAttemptId: Schema.NullOr(FactoryAttemptId),
  /** Set when the author's seen attempt was replaced by a newer attempt of the same step. */
  retargetedFromAttemptId: Schema.NullOr(FactoryAttemptId),
  /** Set when the expected revision was stale; the author must confirm before delivery. */
  currentIntentRevision: Schema.NullOr(FactoryIntentRevision),
  undeliverableReason: Schema.NullOr(SteeringUndeliverableReason),
  holds: Schema.Array(SteeringHold),
  /** Null when the Send named no Stop and its step was not held. */
  stopRelease: Schema.NullOr(SteeringStopRelease),
});
export type SteeringReceipt = typeof SteeringReceipt.Type;

/** The typed result of the coordinator-side classification call (plan 3.5). */
export const SteeringClassifierVerdict = Schema.Struct({
  classification: Schema.Literals(["immaterial", "material", "ambiguous"]),
  confidence: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  /** Steps whose proof and approvals a material change affects. */
  affectedStepIds: Schema.Array(FactoryStepId),
  /** Checkable constraints, such as "no Android files", for the Applied check. */
  constraints: Schema.Array(Schema.String),
});
export type SteeringClassifierVerdict = typeof SteeringClassifierVerdict.Type;

/** Why a verdict came out as it did; ambiguous causes are reported beside N6. */
export const SteeringClassificationCause = Schema.Literals([
  "scope_change",
  "model",
  "low_confidence",
  "timeout",
  "error",
  /** The author or project owner clarified an ambiguous hold. */
  "author",
]);
export type SteeringClassificationCause = typeof SteeringClassificationCause.Type;

/** What a decision card permits its owner to do. Text never maps onto one of these. */
export const SteeringDecisionAction = Schema.Literals(["approve", "reject"]);
export type SteeringDecisionAction = typeof SteeringDecisionAction.Type;

/** Plan 3.7: an approval is bound to (intent revision, head revision, build). */
export const SteeringDecisionBinding = Schema.Struct({
  intentRevision: FactoryIntentRevision,
  headRevision: Schema.NullOr(TrimmedNonEmptyString),
  build: Schema.NullOr(TrimmedNonEmptyString),
});
export type SteeringDecisionBinding = typeof SteeringDecisionBinding.Type;

/** B1-7: a version-bound decision card with one owner and the actions it permits. */
export const SteeringDecisionCard = Schema.Struct({
  decisionId: SteeringDecisionId,
  requestId: FactoryRequestId,
  projectId: TrimmedNonEmptyString,
  stepId: FactoryStepId,
  /** The thread the decision came from: the request's own, or a child step's. */
  sourceThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  owner: SteeringAuthorId,
  /** Pinned by the interpreter. The assigned owner is only a routing hint. */
  requiredRole: Schema.optional(FactoryProjectRole),
  permittedActions: Schema.NonEmptyArray(SteeringDecisionAction),
  /** Steps whose proof the decision rests on; a material change to one makes the card stale. */
  scopeStepIds: Schema.NonEmptyArray(FactoryStepId),
  binding: SteeringDecisionBinding,
  /** The earlier card this one replaces; deciding this one supersedes that record. */
  supersedes: Schema.NullOr(SteeringDecisionId),
});
export type SteeringDecisionCard = typeof SteeringDecisionCard.Type;

/** The typed command that settles a card, with the plan 3.7 decision record fields. */
export const SteeringDecide = Schema.Struct({
  commandId: CommandId,
  decisionId: SteeringDecisionId,
  actor: SteeringAuthorId,
  action: SteeringDecisionAction,
  /** The binding the actor was shown; it must still be the card's. */
  seenBinding: SteeringDecisionBinding,
  projectJudgment: Schema.optionalKey(
    Schema.Struct({
      candidateId: Schema.String,
      criterionIds: Schema.Array(Schema.String),
    }),
  ),
  rationale: Schema.String,
  alternativesConsidered: Schema.Array(Schema.String),
});
export type SteeringDecide = typeof SteeringDecide.Type;

/** A separate permissioned command: never classified or held; it ends the step's turn. */
export const SteeringStop = Schema.Struct({
  commandId: CommandId,
  requestId: FactoryRequestId,
  stepId: FactoryStepId,
  actor: SteeringAuthorId,
});
export type SteeringStop = typeof SteeringStop.Type;

/**
 * Payloads of the `steer` events steering appends to the coordinator envelope. Bounded: ids and
 * states only, never the instruction text.
 */
/** How far an adapter's acknowledgment proves delivery (A-2). An expectation is not one. */
export const SteeringDeliveryLevel = Schema.Literals(["recorded", "accepted", "turn_started"]);
export type SteeringDeliveryLevel = typeof SteeringDeliveryLevel.Type;

export const SteeringBlockedReason = Schema.Literals([
  // The harness cannot take a correction during a run (yet).
  "adapter_cannot_deliver",
  // It can, but no turn was open to take this one, and it has no next turn to carry it.
  "no_open_turn",
  // A queued Send needs the next turn, which no harness can carry a correction into yet.
  "no_next_turn",
  "adapter_refused",
  "adapter_error",
  "tool_wait_deadline",
  // A confirmed Send found its step on yet another attempt at every try; handed to none.
  "target_kept_changing",
  // Claude (Fable Q8, 18:08 UTC): the native turn ended before the steer ran; still queued.
  "queued_after_turn",
  // Claude: it was seen running after its turn ended, as new work.
  "ran_after_turn",
  // Claude: the session ended with it still queued; nothing ran it there.
  "session_ended_unrun",
  // A person stopped the step and this Send did not lift the Stop (Fable, 02:44 UTC): it never
  // reached the agent. Send it again naming the Stop to let the step run again.
  "step_stopped",
  // Routing it failed again and again, so it never reached the agent; it may be sent again.
  "routing_failed",
]);
export type SteeringBlockedReason = typeof SteeringBlockedReason.Type;

/**
 * Why a hold escalation fired with nobody to receive it (Fable 19:59 UTC). It still fires at its
 * deadline and the hold stays held.
 */
export const SteeringEscalationRecipientMissing = Schema.Literals([
  "no_author",
  "no_project_owner",
]);
export type SteeringEscalationRecipientMissing = typeof SteeringEscalationRecipientMissing.Type;

/** What an escalation names: a Blocked reason, or a Stop that does not hold (Fable 20:42 UTC). */
export const SteeringEscalationReason = Schema.Union([
  SteeringBlockedReason,
  Schema.Literal("stop_not_holding"),
]);
export type SteeringEscalationReason = typeof SteeringEscalationReason.Type;

/**
 * Why a delivery was not applied (plan 3.4, Fable Q4): its deciding action did not cite it, cited
 * a material command without its bound revision, or broke a checkable constraint.
 */
export const SteeringNotAppliedCause = Schema.Literals([
  "ignored",
  "speculative",
  "contradicted",
  // Fable Q4, 20:45 UTC: the action scan was blind for part of the window.
  "not_determined",
  // Fable 05:14 UTC: a material command whose bound revision never reached the agent.
  "revision_not_delivered",
]);
export type SteeringNotAppliedCause = typeof SteeringNotAppliedCause.Type;

/**
 * Why a hand-off is "not determined" (Fable Q4): the action scan was blind before its first run,
 * over a pruned event log or a deleted thread, or (Fable, 22:50 UTC) the correction was never
 * classified, so no action could be judged against it. Each is counted apart.
 */
export const SteeringBlindSource = Schema.Literals(["start", "prune", "deletion", "unclassified"]);
export type SteeringBlindSource = typeof SteeringBlindSource.Type;

/** A remote effect's logical key: at most one claim per key (plan 3.6). */
export const SteeringEffectKey = TrimmedNonEmptyString.pipe(Schema.brand("SteeringEffectKey"));
export type SteeringEffectKey = typeof SteeringEffectKey.Type;

export const SteeringEffectState = Schema.Literals([
  "claimed",
  "confirmed",
  "ambiguous",
  "reconciled",
]);
export type SteeringEffectState = typeof SteeringEffectState.Type;

/**
 * Which check failed: hold, intent revision, lease/emitter/turn fence, or the attempt does not
 * run the named request and step. `unbound_turn` (§ 7): the call could not be tied to the turn
 * that issued it.
 */
export const SteeringEffectRefusal = Schema.Literals([
  "hold_active",
  "stale_intent",
  "stale_fence",
  "attempt_mismatch",
  "frozen",
  "unbound_turn",
  "read_only_recovery",
  "credential_revoked",
  "budget_cap_reached",
]);
export type SteeringEffectRefusal = typeof SteeringEffectRefusal.Type;

/**
 * Why a call was `unbound_turn` (Fable 18:51 UTC, condition 3): no tool item was seen in time, the
 * match spans turns, the item is no longer running, or the call id names an item that is not this
 * call (another tool, other arguments, or one already claimed).
 */
export const SteeringUnboundCause = Schema.Literals([
  "no_item_within_bound",
  "ambiguous",
  "item_not_running",
  "item_mismatch",
]);
export type SteeringUnboundCause = typeof SteeringUnboundCause.Type;

/** B1-18 (Fable Q5): `drain` starts no new request; `freeze` also no new work in active runs. */
export const FactoryControlMode = Schema.Literals(["open", "drain", "freeze"]);
export type FactoryControlMode = typeof FactoryControlMode.Type;

export const SteeringEventPayload = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("steer.received"),
    commandId: CommandId,
    kind: SteeringSendKind,
    deliveryState: SteeringDeliveryState,
    targetAttemptId: FactoryAttemptId,
  }),
  Schema.Struct({
    type: Schema.Literal("steer.needs_confirmation"),
    commandId: CommandId,
    deliveryState: SteeringDeliveryState,
    currentIntentRevision: FactoryIntentRevision,
  }),
  Schema.Struct({
    type: Schema.Literal("steer.undeliverable"),
    commandId: CommandId,
    deliveryState: SteeringDeliveryState,
    reason: SteeringUndeliverableReason,
  }),
  Schema.Struct({
    type: Schema.Literal("steer.routed"),
    commandId: CommandId,
    deliveryState: SteeringDeliveryState,
    attemptId: FactoryAttemptId,
    /** One hand-off; an acknowledgment counts only for the hand-off it names. */
    deliveryId: TrimmedNonEmptyString,
    /** True when it goes to the attempt's next turn instead of the open one. */
    nextTurn: Schema.Boolean,
  }),
  /**
   * B1-14 fallback: the open turn ended before the agent read the hand-off, so it moves to a
   * checkpointed continuation, a new turn in the same step and attempt.
   */
  Schema.Struct({
    type: Schema.Literal("steer.continued"),
    commandId: CommandId,
    deliveryState: SteeringDeliveryState,
    attemptId: FactoryAttemptId,
    fromDeliveryId: TrimmedNonEmptyString,
    deliveryId: TrimmedNonEmptyString,
    fromTurnEpoch: NonNegativeInt,
  }),
  /**
   * B1-14: the continuation for an ended attempt's turn went upstream as one new run in the same
   * step. Runs already waiting on the thread go first; a scored trial with any is a miss (Change B).
   */
  Schema.Struct({
    type: Schema.Literal("steer.continuation_dispatched"),
    fromAttemptId: FactoryAttemptId,
    fromTurnEpoch: NonNegativeInt,
    commandIds: Schema.Array(CommandId),
    runId: RunId,
    queuedAheadRunIds: Schema.Array(RunId),
  }),
  /**
   * Fable 23:40 UTC (R3-1, R3-8): the factory could not confirm the continuation went upstream,
   * and keeps asking. Recorded once, at the first failed check; its hand-offs stay continued.
   */
  Schema.Struct({
    type: Schema.Literal("steer.continuation_unconfirmed"),
    fromAttemptId: FactoryAttemptId,
    fromTurnEpoch: NonNegativeInt,
    commandIds: Schema.Array(CommandId),
  }),
  /**
   * B1-14 (Fable 15:39 UTC): the step's next attempt is that continuation. Never a retry,
   * reassignment or failure, so step clocks and failure streaks carry on through it.
   */
  Schema.Struct({
    type: Schema.Literal("steer.continuation_linked"),
    attemptId: FactoryAttemptId,
    continuesAttemptId: FactoryAttemptId,
    fromTurnEpoch: NonNegativeInt,
    cause: Schema.Literal("continuation"),
  }),
  Schema.Struct({
    type: Schema.Literal("steer.delivered"),
    commandId: CommandId,
    deliveryState: SteeringDeliveryState,
    attemptId: FactoryAttemptId,
    deliveryId: TrimmedNonEmptyString,
    level: SteeringDeliveryLevel,
    /** Fable 23:13 and 23:40 UTC: it had been withdrawn, too late; it reached the agent. */
    withdrawnTooLate: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("steer.waiting_on_tool"),
    commandId: CommandId,
    deliveryState: SteeringDeliveryState,
    attemptId: FactoryAttemptId,
    deliveryId: TrimmedNonEmptyString,
    waitId: TrimmedNonEmptyString,
    /** The tool's wait class (e.g. build_link), for the pilot's distribution of steer waits. */
    waitClass: TrimmedNonEmptyString,
    /** "Delivers after <label>". */
    label: Schema.String,
    deadlineAtMs: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("steer.blocked"),
    commandId: CommandId,
    deliveryState: SteeringDeliveryState,
    reason: SteeringBlockedReason,
    /**
     * With `tool_wait_deadline`: the tool's class and how long the steer waited. It says nothing
     * about whether the tool is stuck; that is the B1-4 probe's call (Fable Q3, 2026-12-05).
     */
    toolWait: Schema.optional(
      Schema.Struct({ waitClass: TrimmedNonEmptyString, waitAgeMs: NonNegativeInt }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("effect.claimed"),
    effectKey: SteeringEffectKey,
    effectType: TrimmedNonEmptyString,
    intentRevision: FactoryIntentRevision,
    /** 1 for the first claim; higher after a readback showed nothing was sent. */
    claim: PositiveInt,
  }),
  Schema.Struct({
    type: Schema.Literal("effect.confirmed"),
    effectKey: SteeringEffectKey,
    remoteRef: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("effect.ambiguous"),
    effectKey: SteeringEffectKey,
  }),
  Schema.Struct({
    type: Schema.Literal("effect.reconciled"),
    effectKey: SteeringEffectKey,
    outcome: Schema.Literals(["sent", "not_sent"]),
    /** `send_check`: a hold or intent change arrived after the claim, before any send. */
    settledBy: Schema.Literals(["readback", "remote_rejected", "person", "send_check"]),
  }),
  Schema.Struct({
    type: Schema.Literal("effect.blocked"),
    effectKey: SteeringEffectKey,
    reason: SteeringEffectRefusal,
    /** Only on `unbound_turn`: why, and the harness the call came from, to count per harness. */
    unboundCause: Schema.optionalKey(SteeringUnboundCause),
    harness: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("steer.applied"),
    commandId: CommandId,
    deliveryState: SteeringDeliveryState,
    deliveryId: TrimmedNonEmptyString,
    actionId: TrimmedNonEmptyString,
    /** The bound revision the action cited; null for an immaterial command. */
    intentRevision: Schema.NullOr(FactoryIntentRevision),
    /** Read-only actions skipped before the deciding one. */
    readOnlySkipped: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("steer.not_applied"),
    commandId: CommandId,
    deliveryId: TrimmedNonEmptyString,
    cause: SteeringNotAppliedCause,
    /** Present only for "not_determined": what the factory could not see or judge. */
    blindSource: Schema.optionalKey(SteeringBlindSource),
    /** Null when the turn or attempt ended with no deciding action. */
    actionId: Schema.NullOr(TrimmedNonEmptyString),
    readOnlySkipped: NonNegativeInt,
  }),
  Schema.Struct({
    /** An acceptance check's result: a later fact, separate from Applied. */
    type: Schema.Literal("steer.verified"),
    commandId: CommandId,
    /** The hand-off whose resulting behavior was checked. */
    deliveryId: TrimmedNonEmptyString,
    checkRef: TrimmedNonEmptyString,
    passed: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("steer.retargeted"),
    commandId: CommandId,
    fromAttemptId: FactoryAttemptId,
    toAttemptId: FactoryAttemptId,
  }),
  Schema.Struct({
    type: Schema.Literal("hold.released"),
    holdId: SteeringHoldId,
    commandId: CommandId,
    classification: Schema.Literals(["immaterial", "material"]),
    intentRevision: Schema.NullOr(FactoryIntentRevision),
  }),
  Schema.Struct({
    type: Schema.Literal("hold.ambiguous"),
    holdId: SteeringHoldId,
    commandId: CommandId,
  }),
  /** The author confirmed against the current revision, having seen the intervening change. */
  Schema.Struct({
    type: Schema.Literal("steer.confirmed"),
    commandId: CommandId,
    intentRevision: FactoryIntentRevision,
  }),
  Schema.Struct({
    type: Schema.Literal("steer.withdrawn"),
    commandId: CommandId,
    /** Fable 23:40 UTC (R3-4): it had already reached the agent; it stays delivered. */
    tooLate: Schema.optional(Schema.Literal(true)),
  }),
  /**
   * A person escalated a Blocked command to the project owner (B1-13, Fable 06:16 UTC). It only
   * records and shows; nothing is resent or released.
   */
  Schema.Struct({
    type: Schema.Literal("steer.escalated"),
    commandId: CommandId,
    reason: SteeringEscalationReason,
    by: SteeringAuthorId,
    recipient: SteeringAuthorId,
  }),
  Schema.Struct({
    type: Schema.Literal("hold.withdrawn"),
    holdId: SteeringHoldId,
    commandId: CommandId,
  }),
  /** A hold with no outcome by its deadline. Never a release; a later level replaces this one. */
  Schema.Struct({
    type: Schema.Literal("hold.escalated"),
    holdId: SteeringHoldId,
    commandId: CommandId,
    level: Schema.Literals(["author", "owner"]),
    /**
     * Fable 19:53 UTC: who the escalation went to when it fired, never looked up later. Fable
     * 19:59 UTC: null when nobody could receive it, with `recipientMissingReason`. Both are
     * absent only on events written before they existed.
     */
    recipient: Schema.optionalKey(Schema.NullOr(SteeringAuthorId)),
    recipientMissingReason: Schema.optionalKey(SteeringEscalationRecipientMissing),
  }),
  Schema.Struct({
    type: Schema.Literal("decision.opened"),
    decisionId: SteeringDecisionId,
    owner: SteeringAuthorId,
    permittedActions: Schema.Array(SteeringDecisionAction),
  }),
  /** `superseded`: a newer card replaced this one before anyone decided it. */
  Schema.Struct({
    type: Schema.Literal("decision.closed"),
    decisionId: SteeringDecisionId,
    action: Schema.Literals(["approve", "reject", "superseded"]),
    commandId: Schema.NullOr(CommandId),
  }),
  Schema.Struct({
    type: Schema.Literal("stop.received"),
    commandId: CommandId,
    attemptId: FactoryAttemptId,
  }),
  // Fable 03:51 UTC: how it settled. Only `interrupt` is an interrupt-delivery timing sample.
  Schema.Struct({
    type: Schema.Literal("stop.delivered"),
    commandId: CommandId,
    settledBy: Schema.optionalKey(SteeringStopSettledBy),
  }),
  Schema.Struct({
    type: Schema.Literal("stop.failed"),
    commandId: CommandId,
    settledBy: Schema.optionalKey(SteeringStopSettledBy),
  }),
  /**
   * Stop-hold guard (Fable 20:42 UTC): a run restarted on the held step and the factory stopped
   * it once more. `commandId` is the person's Stop. `inferredInFlight` (Fable 02:47 UTC): a first
   * restart soon after the Stop, inferred from timing to be a hand-off already beyond reach; it
   * does not use the one stop.
   */
  Schema.Struct({
    type: Schema.Literal("stop.reapplied"),
    commandId: CommandId,
    attemptId: FactoryAttemptId,
    inferredInFlight: Schema.Boolean,
  }),
  /**
   * The run restarted after the one stop, or that stop did not end its turn: the factory stops
   * no further; the PM may escalate.
   */
  /**
   * Fable 04:05 UTC: the turn a Stop asked to stop (`interrupt_requested`) has ended. Only now
   * is it stopped; a Stop's timing sample runs from its receipt to this.
   */
  Schema.Struct({
    type: Schema.Literal("stop.run_ended"),
    commandId: CommandId,
    attemptId: FactoryAttemptId,
  }),
  Schema.Struct({
    type: Schema.Literal("stop.not_holding"),
    commandId: CommandId,
    attemptId: FactoryAttemptId,
  }),
  /**
   * A scheduled task's message into this step was refused, so its firing is not lost silently
   * (Fable 04:21 UTC). It never counts as a person's action and never lifts a hold.
   */
  Schema.Struct({
    type: Schema.Literal("schedule.refused"),
    commandId: CommandId,
    scheduledTaskId: TrimmedNonEmptyString,
    threadId: ThreadId,
    reason: SteeringScheduleRefusal,
  }),
  /** A failed Stop's notice closed, at most once per failure (Fable 04:19 UTC). */
  Schema.Struct({
    type: Schema.Literal("stop.failure_cleared"),
    commandId: CommandId,
    cause: SteeringStopFailureClearCause,
  }),
  /**
   * The hold ended: a Send naming this Stop, or a newer Stop on the step (`byCommandId`), or a
   * person's releaseStop (`byCommandId` null) (Fable, 02:44 and 02:47 UTC).
   */
  Schema.Struct({
    type: Schema.Literal("stop.released"),
    commandId: CommandId,
    byCommandId: Schema.NullOr(CommandId),
  }),
  /** An immaterial verdict went stale: an earlier command changed the intent before Applied. */
  Schema.Struct({
    type: Schema.Literal("hold.reopened"),
    holdId: SteeringHoldId,
    commandId: CommandId,
    intentRevision: FactoryIntentRevision,
  }),
  /** A verdict that would release this hold waits for the freeze to lift; it stays held. */
  Schema.Struct({
    type: Schema.Literal("hold.frozen"),
    holdId: SteeringHoldId,
    commandId: CommandId,
  }),
  Schema.Struct({
    type: Schema.Literal("control.changed"),
    mode: FactoryControlMode,
    previousMode: FactoryControlMode,
    setBy: SteeringAuthorId,
    reason: Schema.String,
  }),
]);
export type SteeringEventPayload = typeof SteeringEventPayload.Type;
