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
  SteeringNotAppliedCause,
  SteeringReceipt,
  SteeringSend,
  SteeringSendKind,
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
  requestId: FactoryRequestId,
  target: SteeringTarget,
  expectedIntentRevision: FactoryIntentRevision,
  kind: SteeringSendKind,
  content: Schema.String,
  /** Send again: the Blocked command this new one replaces, linked on record. */
  resendOf: Schema.optional(SteeringCommandId),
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
  /** A Blocked command a person escalated to the project owner (B1-13); null until then. */
  blockedEscalation: Schema.NullOr(SteeringBlockedEscalation),
  /**
   * When this command reached the agent after it was sent again: a duplicate application
   * (Fable Q8, 18:08 UTC). Null while it has not.
   */
  duplicateAtMs: Schema.NullOr(NonNegativeInt),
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
  /** The request has an active factory run: the factory composer replaces the stock one. */
  active: Schema.Boolean,
  /** The author the server stamps on this caller's Sends; null when it may not send. */
  author: Schema.NullOr(SteeringAuthorId),
  intentRevision: FactoryIntentRevision,
  controlMode: FactoryControlMode,
  targets: Schema.Array(SteeringComposerTargetView),
  receipts: Schema.Array(SteeringComposerReceipt),
  /** Person's stock Sends that went in while the request ran (Fable Q10, 15:52 UTC). Oldest first. */
  unheldSends: Schema.Array(SteeringUnheldMessage),
  /** Agent messages with no send on record (Q10 agent rule). Oldest first; empty when the gate held. */
  unrecordedAgentMessages: Schema.Array(SteeringUnheldMessage),
  /** Periods the check could not see that concern this request; permanent. Oldest first. */
  detectionGaps: Schema.Array(SteeringDetectionGap),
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
