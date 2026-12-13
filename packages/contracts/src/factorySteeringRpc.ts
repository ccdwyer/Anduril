import * as Schema from "effect/Schema";
import {
  CommandId,
  MessageId,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "./factory.ts";
import {
  FactoryControlMode,
  SteeringAuthorId,
  SteeringBlindSource,
  SteeringBlockedReason,
  SteeringDeliveryLevel,
  SteeringEscalationReason,
  SteeringEscalationRecipientMissing,
  SteeringNotAppliedCause,
  SteeringReceipt,
  SteeringSend,
  SteeringSendKind,
  SteeringStopSettledBy,
  SteeringTarget,
} from "./factorySteering.ts";

/** The PM composer's calls (B1-12). The server takes every actor from the authenticated session. */
export const FACTORY_STEERING_WS_METHODS = {
  getComposerState: "factory.steering.getComposerState",
  send: "factory.steering.send",
  confirm: "factory.steering.confirm",
  withdraw: "factory.steering.withdraw",
  clarify: "factory.steering.clarify",
  stop: "factory.steering.stop",
  escalate: "factory.steering.escalate",
  releaseStop: "factory.steering.releaseStop",
  setControl: "factory.steering.setControl",
  getControl: "factory.steering.getControl",
} as const;

/**
 * The command id a steering call names. Clients choose it, the delivered text's header carries
 * it, and the gates read it back from there, so only these characters are taken (Fable 19:55).
 * Every steering input that names a command id uses this, which a contracts test checks.
 */
// The raw string is checked: `CommandId` trims first, which would let edge whitespace through.
export const SteeringCommandId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_:-]{1,128}$/),
).pipe(Schema.brand("CommandId"));

/** A Send as the client writes it: the server stamps the author. */
export const SteeringSendRequest = Schema.Struct({
  commandId: SteeringCommandId,
  /** A stored retry may proceed only under the identity that wrote it. */
  expectedAuthor: Schema.optionalKey(SteeringAuthorId),
  requestId: FactoryRequestId,
  target: SteeringTarget,
  expectedIntentRevision: FactoryIntentRevision,
  kind: SteeringSendKind,
  content: Schema.String,
  /** Send again: the Blocked command this new one replaces, linked on record. */
  resendOf: Schema.optional(SteeringCommandId),
  /** The Stop holding the target step that the person confirmed this Send lifts. */
  releasesStop: Schema.optionalKey(SteeringCommandId),
});
export type SteeringSendRequest = typeof SteeringSendRequest.Type;

export const SteeringComposerUnavailable = Schema.Literals([
  "harness_cannot_take_corrections",
  "not_running",
]);
export type SteeringComposerUnavailable = typeof SteeringComposerUnavailable.Type;

/** One thread of the request the PM may name: the root always, a child while it runs. */
export const SteeringComposerTargetView = Schema.Struct({
  stepId: FactoryStepId,
  /** Null only for a root with no active run. */
  attemptId: Schema.NullOr(FactoryAttemptId),
  parentStepId: Schema.NullOr(FactoryStepId),
  label: TrimmedNonEmptyString,
  threadId: ThreadId,
  role: Schema.Literals(["root", "child"]),
  /** The provider driver, such as "claudeAgent" or "codex"; null when not running. */
  harness: Schema.NullOr(Schema.String),
  /** From routing; the composer offers Steer and Queue from these, never per harness. */
  capabilities: Schema.Struct({ sameTurn: Schema.Boolean, nextTurn: Schema.Boolean }),
  unavailable: Schema.NullOr(SteeringComposerUnavailable),
});
export type SteeringComposerTargetView = typeof SteeringComposerTargetView.Type;

/**
 * Who escalated a Blocked command, to whom, when, and the Blocked reason it was escalated with,
 * which stays though the command moves on (B1-13). One per command.
 */
export const SteeringBlockedEscalation = Schema.Struct({
  by: SteeringAuthorId,
  recipient: SteeringAuthorId,
  reason: SteeringBlockedReason,
  atMs: NonNegativeInt,
});
export type SteeringBlockedEscalation = typeof SteeringBlockedEscalation.Type;

/**
 * A step a person stopped, held until a Send names its Stop in `releasesStop` (Stop-hold guard,
 * Fable 20:42 UTC; release, Fable 02:44 UTC).
 * Show it as stopped only while `state` is "holding" and no run is live (point 4).
 */
export const SteeringStopHoldView = Schema.Struct({
  /** The person's Stop. */
  commandId: CommandId,
  stepId: FactoryStepId,
  /** The step's thread label, or its step id when it has none. */
  label: TrimmedNonEmptyString,
  stoppedAtMs: NonNegativeInt,
  /**
   * How the Stop was delivered (Fable 04:19 UTC). `interrupt_requested` is a request upstream
   * accepted, not a stopped run: whether it still runs is `runLive`.
   */
  settledBy: SteeringStopSettledBy,
  /**
   * `not_holding`: a run restarted after the factory's one stop, or that stop did not end its
   * turn; Blocked, may escalate. `released`: a person lifted it (see `released`).
   */
  state: Schema.Literals(["holding", "not_holding", "released"]),
  /**
   * The factory's own stops of restarted runs, oldest first. `inferredInFlight` (Fable 02:47 UTC):
   * a first restart soon after the Stop, inferred from timing to be a hand-off already beyond
   * reach; it does not use the one stop. So at most two, at most one not inferred.
   */
  reapplied: Schema.Array(
    Schema.Struct({
      attemptId: FactoryAttemptId,
      atMs: NonNegativeInt,
      inferredInFlight: Schema.Boolean,
    }),
  ),
  notHoldingAtMs: Schema.NullOr(NonNegativeInt),
  /** An attempt on the step has a turn open now. */
  runLive: Schema.Boolean,
  /**
   * Who lifted it and when: a Send naming it (`sendCommandId`), or releaseStop (null). Null while
   * it holds.
   */
  released: Schema.NullOr(
    Schema.Struct({
      by: SteeringAuthorId,
      sendCommandId: Schema.NullOr(CommandId),
      atMs: NonNegativeInt,
    }),
  ),
  /** A person escalated the Stop that is not holding to the project owner; null until then. */
  escalation: Schema.NullOr(
    Schema.Struct({ by: SteeringAuthorId, recipient: SteeringAuthorId, atMs: NonNegativeInt }),
  ),
  /** The original issuer can still escalate even after losing permission to release. */
  canEscalate: Schema.optional(Schema.Boolean),
});
export type SteeringStopHoldView = typeof SteeringStopHoldView.Type;

/**
 * A step's latest failed Stop (Fable 04:19 UTC): the Stop did not take and the step may still be
 * running. Listed until a newer Stop is received on the step or no run is live there.
 */
export const SteeringFailedStopView = Schema.Struct({
  commandId: CommandId,
  stepId: FactoryStepId,
  /** The step's thread label, or its step id when it has none. */
  label: TrimmedNonEmptyString,
  failedAtMs: NonNegativeInt,
  /** `startup`: the server restarted before the Stop reached the run. */
  settledBy: SteeringStopSettledBy,
});
export type SteeringFailedStopView = typeof SteeringFailedStopView.Type;

/** The server's fold of a command's steer events, so a reload shows the same state. */
export const SteeringReceiptStatus = Schema.Struct({
  blockedReason: Schema.NullOr(SteeringBlockedReason),
  toolWait: Schema.NullOr(
    Schema.Struct({ label: Schema.String, waitClass: Schema.String, deadlineAtMs: NonNegativeInt }),
  ),
  deliveryLevel: Schema.NullOr(SteeringDeliveryLevel),
  continued: Schema.Boolean,
  notApplied: Schema.NullOr(SteeringNotAppliedCause),
  /** Present only when `notApplied` is "not_determined" (Fable, 22:50 UTC). */
  notAppliedBlindSource: Schema.optionalKey(SteeringBlindSource),
  verified: Schema.NullOr(Schema.Struct({ passed: Schema.Boolean })),
  escalation: Schema.NullOr(Schema.Literals(["author", "owner"])),
  /**
   * Who that escalation went to when it fired (Fable 19:53 UTC). Null with a reason when nobody
   * could receive it (Fable 19:59 UTC); both null before an escalation, or for one recorded
   * before this was.
   */
  escalationRecipient: Schema.NullOr(SteeringAuthorId),
  escalationRecipientMissingReason: Schema.NullOr(SteeringEscalationRecipientMissing),
  /** A Blocked command a person escalated to the project owner (B1-13); null until then. */
  blockedEscalation: Schema.NullOr(SteeringBlockedEscalation),
  /**
   * When this command reached the agent after it was sent again: a duplicate application
   * (Fable Q8, 18:08 UTC). Null while it has not.
   */
  duplicateAtMs: Schema.NullOr(NonNegativeInt),
  /**
   * The Stop that caught this Send in flight, already handed to the agent (Fable 02:47 UTC): its
   * card reads stopped on the held step. Never resent by the server; Send again goes through
   * the release rule. Null otherwise.
   */
  stoppedBy: Schema.NullOr(CommandId),
  /**
   * Fable 23:13 UTC (condition 3): withdrawn after upstream already held it, so it reached the
   * agent. Its state reads delivered; the withdrawal came too late.
   */
  withdrawnTooLate: Schema.Boolean,
});
export type SteeringReceiptStatus = typeof SteeringReceiptStatus.Type;

/** One intent change the author has not seen: the material Send that made it (Fable Q1). */
export const SteeringConfirmationChange = Schema.Struct({
  revision: FactoryIntentRevision,
  /** That Send's text, as its author wrote it. */
  summary: Schema.String,
  author: SteeringAuthorId,
  atMs: NonNegativeInt,
});
export type SteeringConfirmationChange = typeof SteeringConfirmationChange.Type;

/** What changed between the revision a held Send was written against and the current one. */
export const SteeringConfirmation = Schema.Struct({
  seenRevision: FactoryIntentRevision,
  /** The live revision; Confirm takes exactly this as `seenIntentRevision`. */
  currentRevision: FactoryIntentRevision,
  /** Ascending by revision. Never capped. */
  changes: Schema.Array(SteeringConfirmationChange),
  /** Revisions in the range with no recorded change; 0 unless the record is incomplete. */
  omittedCount: NonNegativeInt,
});
export type SteeringConfirmation = typeof SteeringConfirmation.Type;

export const SteeringComposerReceipt = Schema.Struct({
  ...SteeringReceipt.fields,
  status: SteeringReceiptStatus,
  /** The Send as received. Its target may name a step that has since ended. */
  send: SteeringSend,
  /** The Blocked command this one was sent again for. */
  resendOf: Schema.NullOr(CommandId),
  /** Set only while the Send needs confirmation. */
  confirmation: Schema.NullOr(SteeringConfirmation),
  /**
   * B1-18: freeze holds it. It needs a new turn (not yet routed, or carried to a continuation not
   * yet started) and goes when the freeze lifts. A steer into an open turn is never frozen, and
   * drain never holds a Send.
   */
  frozen: Schema.Boolean,
  /** B1-18: a verdict would release its publication hold, but freeze keeps it held until lift. */
  holdFrozen: Schema.Boolean,
});
export type SteeringComposerReceipt = typeof SteeringComposerReceipt.Type;

export const SteeringComposerStateInput = Schema.Struct({ requestId: FactoryRequestId });

/** A message that reached the request outside steering: no receipt, no hold. */
export const SteeringUnheldMessage = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  /** When upstream committed it. */
  atMs: NonNegativeInt,
});
export type SteeringUnheldMessage = typeof SteeringUnheldMessage.Type;

/** A period the unheld-Send check could not see (Fable, 17:17 UTC): not a fault in the run. */
export const SteeringDetectionGap = Schema.Struct({
  /** Upstream pruned events before the check read them, or purged a deleted thread's. */
  cause: Schema.Literals(["pruned", "thread-deleted"]),
  /** The request's deleted thread; null when the gap is factory-wide. */
  threadId: Schema.NullOr(ThreadId),
  /**
   * The period, on the server clock, approximate to seconds; never crossing. A null start means
   * from the start of the factory's records. A trial is voided by the exact event range.
   */
  startMs: Schema.NullOr(NonNegativeInt),
  endMs: NonNegativeInt,
  /** When the server found it, on the server clock. */
  detectedAtMs: NonNegativeInt,
});
export type SteeringDetectionGap = typeof SteeringDetectionGap.Type;

export const SteeringComposerState = Schema.Struct({
  /** Owning request when the lookup was made from a metered builder's separate chat. */
  requestId: Schema.optional(FactoryRequestId),
  /** The request has an active factory run: the factory composer replaces the stock one. */
  active: Schema.Boolean,
  /** The author the server stamps on this caller's Sends; null when it may not send. */
  author: Schema.NullOr(SteeringAuthorId),
  /** Stop and release require the request PM or owner even if teammates may send. */
  canStop: Schema.optional(Schema.Boolean),
  intentRevision: FactoryIntentRevision,
  controlMode: FactoryControlMode,
  /** Fable Q5 (b): why the current mode was set; null when no mode was ever set. */
  controlReason: Schema.NullOr(Schema.String),
  /** When the current mode was set, on the server clock; null when no mode was ever set. */
  controlSetAtMs: Schema.NullOr(NonNegativeInt),
  /**
   * Fable, 06:08 UTC: a lift from freeze that has not finished, with what this request still has
   * held by it. Null when no lift is owed, and always null while frozen. Retried by the server.
   */
  liftIncomplete: Schema.NullOr(
    Schema.Struct({ sends: NonNegativeInt, continuations: NonNegativeInt }),
  ),
  /**
   * Fable 23:13 UTC (condition 5): continuations of this request that may have been sent once,
   * where upstream could not yet say whether it holds them, with how often it could not. Each
   * waits and is asked again by the server. Null when there are none.
   */
  unconfirmedContinuations: Schema.NullOr(
    Schema.Struct({ continuations: NonNegativeInt, failedChecks: NonNegativeInt }),
  ),
  targets: Schema.Array(SteeringComposerTargetView),
  receipts: Schema.Array(SteeringComposerReceipt),
  /** Person's stock Sends that went in while the request ran (Fable Q10, 15:52 UTC). Oldest first. */
  unheldSends: Schema.Array(SteeringUnheldMessage),
  /** Agent messages with no send on record (Q10 agent rule). Oldest first; empty when the gate held. */
  unrecordedAgentMessages: Schema.Array(SteeringUnheldMessage),
  /** Periods the check could not see that concern this request; permanent. Oldest first. */
  detectionGaps: Schema.Array(SteeringDetectionGap),
  /**
   * Each stopped step's latest Stop, oldest first: holding, not holding, or lifted by a person.
   * A Stop a newer one replaced is not listed.
   */
  stopHolds: Schema.Array(SteeringStopHoldView),
  /** Each step's latest failed Stop whose notice has not closed, oldest first. */
  failedStops: Schema.Array(SteeringFailedStopView),
});
export type SteeringComposerState = typeof SteeringComposerState.Type;

export class FactorySteeringStateError extends Schema.TaggedError<FactorySteeringStateError>()(
  "FactorySteeringStateError",
  { message: Schema.String },
) {}

export class FactorySteeringSendRefused extends Schema.TaggedError<FactorySteeringSendRefused>()(
  "FactorySteeringSendRefused",
  {
    commandId: CommandId,
    reason: Schema.Literals([
      "command_id_reused",
      "future_revision",
      "not_permitted",
      "store",
      // Send again: the old command is not Blocked, or not in this request.
      "resend_not_blocked",
      // Send again: its Blocked reason allows only Stop and escalate.
      "resend_not_allowed",
      // Send again: the old command was already sent again, as `resentAs`.
      "resend_exists",
    ]),
    resentAs: Schema.optional(CommandId),
  },
) {}

export const SteeringConfirmInput = Schema.Struct({
  commandId: SteeringCommandId,
  /** The revision the actor was shown; a confirmation covers only that change. */
  seenIntentRevision: FactoryIntentRevision,
});
export const SteeringWithdrawInput = Schema.Struct({ commandId: SteeringCommandId });
export const SteeringClarifyInput = Schema.Struct({
  commandId: SteeringCommandId,
  classification: Schema.Literals(["immaterial", "material"]),
});
export const SteeringResolveResult = Schema.Struct({ alreadyDone: Schema.Boolean });

export class FactorySteeringResolutionRefused extends Schema.TaggedError<FactorySteeringResolutionRefused>()(
  "FactorySteeringResolutionRefused",
  {
    commandId: CommandId,
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "wrong_state",
      "revision_moved",
      "store",
    ]),
  },
) {}

export const SteeringStopInput = Schema.Struct({
  commandId: SteeringCommandId,
  requestId: FactoryRequestId,
  stepId: FactoryStepId,
});
export const SteeringStopResult = Schema.Struct({
  state: Schema.Literals(["delivered", "failed"]),
  /** This command id was already delivered: the resend changed nothing. */
  duplicate: Schema.Boolean,
});

export class FactorySteeringStopRefused extends Schema.TaggedError<FactorySteeringStopRefused>()(
  "FactorySteeringStopRefused",
  {
    commandId: CommandId,
    reason: Schema.Literals(["not_permitted", "step_not_active", "command_id_reused", "store"]),
  },
) {}

/** Escalate a Blocked command to the project owner: it only records and shows (B1-13). */
export const SteeringEscalateInput = Schema.Struct({ commandId: SteeringCommandId });
export const SteeringEscalateResult = Schema.Struct({
  ...SteeringBlockedEscalation.fields,
  /** A Blocked reason, or `stop_not_holding` for a Stop (Fable 20:42 UTC). */
  reason: SteeringEscalationReason,
  /** It was already escalated: this is the first record, unchanged. */
  existing: Schema.Boolean,
});
export type SteeringEscalateResult = typeof SteeringEscalateResult.Type;

export class FactorySteeringEscalateRefused extends Schema.TaggedError<FactorySteeringEscalateRefused>()(
  "FactorySteeringEscalateRefused",
  {
    commandId: CommandId,
    reason: Schema.Literals(["not_blocked", "not_permitted", "unknown_command", "store"]),
  },
) {}

/**
 * Lift a Stop's hold without a Send (Fable 02:47 UTC, Q1): a person's client only, strict on a
 * stale name. It starts nothing; the step runs on the next Send. A repeat changes nothing.
 */
export const SteeringReleaseStopInput = Schema.Struct({ stopCommandId: SteeringCommandId });
export const SteeringReleaseStopResult = Schema.Struct({
  outcome: Schema.Literals([
    // It held the step: lifted now.
    "released",
    // A person already lifted it: nothing changed.
    "already_released",
    // A newer Stop on the step replaced it: nothing changed.
    "stale",
    // It names no delivered Stop.
    "not_a_stop",
  ]),
  /** The Stop holding the step after this call; null when the step is not held. */
  heldBy: Schema.NullOr(CommandId),
});
export type SteeringReleaseStopResult = typeof SteeringReleaseStopResult.Type;

export class FactorySteeringReleaseStopRefused extends Schema.TaggedError<FactorySteeringReleaseStopRefused>()(
  "FactorySteeringReleaseStopRefused",
  {
    stopCommandId: CommandId,
    reason: Schema.Literals(["not_permitted", "store"]),
  },
) {}

/**
 * B1-18: set the factory control (Fable Q5 (b)). Tightening: the project owner or the pilot lead;
 * loosening: the owner only. Setting the current mode changes nothing. A lift from freeze then
 * releases, with fresh checks, what the freeze held.
 */
export const SteeringSetControlInput = Schema.Struct({
  mode: FactoryControlMode,
  reason: TrimmedNonEmptyString,
});
export type SteeringSetControlInput = typeof SteeringSetControlInput.Type;
export const SteeringSetControlResult = Schema.Struct({
  changed: Schema.Boolean,
  mode: FactoryControlMode,
  previousMode: FactoryControlMode,
});
export type SteeringSetControlResult = typeof SteeringSetControlResult.Type;

/** The factory control in force, who set it, and who may change it. */
export const SteeringGetControlInput = Schema.Struct({});
export const SteeringGetControlResult = Schema.Struct({
  mode: FactoryControlMode,
  setBy: Schema.NullOr(SteeringAuthorId),
  setByName: Schema.NullOr(Schema.String),
  setAtMs: Schema.NullOr(Schema.Number),
  reason: Schema.NullOr(Schema.String),
  /** A global operator, or the environment owner where project roles are off. */
  liftableBy: Schema.Literals(["global_operator", "environment_owner"]),
  /** Whether this session may tighten it, and whether it may loosen or lift it. setControl still decides. */
  canSet: Schema.Boolean,
  canLift: Schema.Boolean,
});
export type SteeringGetControlResult = typeof SteeringGetControlResult.Type;

export class FactorySteeringSetControlRefused extends Schema.TaggedError<FactorySteeringSetControlRefused>()(
  "FactorySteeringSetControlRefused",
  {
    mode: FactoryControlMode,
    reason: Schema.Literals(["loosen_needs_owner", "not_permitted", "store"]),
  },
) {}
