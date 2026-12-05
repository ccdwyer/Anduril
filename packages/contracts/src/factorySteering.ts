import * as Schema from "effect/Schema";
import { CommandId, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "./factorySteeringIdentityShim.ts";

export const SteeringAuthorId = TrimmedNonEmptyString.pipe(Schema.brand("SteeringAuthorId"));
export type SteeringAuthorId = typeof SteeringAuthorId.Type;

export const SteeringHoldId = TrimmedNonEmptyString.pipe(Schema.brand("SteeringHoldId"));
export type SteeringHoldId = typeof SteeringHoldId.Type;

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
});
export type SteeringSend = typeof SteeringSend.Type;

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

/**
 * Payloads of the `steer` events steering appends to the coordinator envelope. Bounded: ids and
 * states only, never the instruction text.
 */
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
  }),
  /** An immaterial verdict went stale: an earlier command changed the intent before Applied. */
  Schema.Struct({
    type: Schema.Literal("hold.reopened"),
    holdId: SteeringHoldId,
    commandId: CommandId,
    intentRevision: FactoryIntentRevision,
  }),
]);
export type SteeringEventPayload = typeof SteeringEventPayload.Type;
