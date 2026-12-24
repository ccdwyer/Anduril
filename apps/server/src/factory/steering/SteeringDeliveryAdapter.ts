import type { CommandId, RunId } from "@t3tools/contracts/baseSchemas";
import type { FactoryAttemptId, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import type { SteeringDeliveryLevel } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class SteeringDeliveryError extends Schema.TaggedError<SteeringDeliveryError>()(
  "SteeringDeliveryError",
  { operation: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Steering delivery adapter failed (${this.operation}).`;
  }
}

/** What the attempt's provider adapter can do, detected per attempt; null when unknown. */
export interface SteeringDeliveryCapabilities {
  /** Native delivery into the open turn (A-2: Claude and Codex). */
  readonly sameTurn: boolean;
  /** Delivery as the attempt's next turn in the same step. */
  readonly nextTurn: boolean;
  /** A same-turn steer waits for a running tool to return (A-2: Claude). */
  readonly waitsForTools: boolean;
}

/**
 * `Acknowledged` only for a native signal that proves receipt to the level A-2 recorded; an
 * expectation (Claude completing pending steers at turn end) is `Pending`.
 */
export type SteeringDeliveryAck =
  | { readonly _tag: "Acknowledged"; readonly level: SteeringDeliveryLevel }
  | { readonly _tag: "Pending" }
  | { readonly _tag: "Refused"; readonly allowNextTurn?: false };

/**
 * B1-14: what starting a continuation did. `Dispatched` names the new upstream run, and any runs
 * already waiting on the thread that go before it (Change B).
 */
export type SteeringContinuationAck =
  | {
      readonly _tag: "Dispatched";
      readonly runId: RunId;
      readonly queuedAheadRunIds: ReadonlyArray<RunId>;
    }
  // builds_disabled: nothing was sent because builds are off for the project. Final, never retried.
  | { readonly _tag: "Refused"; readonly reason?: "builds_disabled" };

/**
 * Fable 23:13 and 23:40 UTC (R2-3 option B, R3-1): what upstream holds of a continuation. Held
 * names the run its accepted message is in; Rejected is upstream's own refusal on its receipt.
 */
export type SteeringContinuationHeld =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Rejected" }
  | {
      readonly _tag: "Held";
      readonly runId: RunId;
      readonly queuedAheadRunIds: ReadonlyArray<RunId>;
    };

/** B1-13: the per-provider side of routing. A later acknowledgment calls SteeringRouting. */
export class SteeringDeliveryAdapter extends Context.Service<
  SteeringDeliveryAdapter,
  {
    readonly capabilities: (input: {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
      readonly attemptId: FactoryAttemptId;
    }) => Effect.Effect<SteeringDeliveryCapabilities | null, SteeringDeliveryError>;
    /** `turnEpoch` null means the attempt's next turn; otherwise only that open turn. */
    readonly deliver: (input: {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
      readonly attemptId: FactoryAttemptId;
      readonly turnEpoch: number | null;
      readonly commandId: CommandId;
      /** Unique per hand-off; the adapter's later acknowledgment must carry it. */
      readonly deliveryId: string;
      readonly content: string;
    }) => Effect.Effect<SteeringDeliveryAck, SteeringDeliveryError>;
    /**
     * B1-14, after the attempt that ran turn `fromTurnEpoch` has ended: one new run in the same
     * step and conversation, carrying these hand-offs (never also the stock steer follow-up). The
     * thread's history is the pending work. At most one per `attemptId` and `fromTurnEpoch`: a
     * repeat call starts nothing and returns that run again. It covers every hand-off.
     */
    readonly continueTurn: (input: {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
      readonly attemptId: FactoryAttemptId;
      readonly fromTurnEpoch: number;
      readonly deliveries: ReadonlyArray<{
        readonly commandId: CommandId;
        readonly deliveryId: string;
        readonly content: string;
      }>;
    }) => Effect.Effect<SteeringContinuationAck, SteeringDeliveryError>;
    /**
     * Read only: whether upstream holds this hand-off to turn `turnEpoch` as recorded by the
     * provider (its native receipt, saved with the message). Absent means it cannot say.
     */
    readonly steerRecorded?: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly turnEpoch: number;
      readonly deliveryId: string;
    }) => Effect.Effect<boolean, SteeringDeliveryError>;
    /**
     * Read only: whether upstream will resume `attemptId`'s run after a restart, its restart
     * continuation not yet ended. That run takes the hand-offs as ordinary Sends. Absent: never.
     */
    readonly restartContinues?: (input: {
      readonly attemptId: FactoryAttemptId;
    }) => Effect.Effect<boolean, SteeringDeliveryError>;
    /** Whether the continuation's run, started for `attemptId`'s step, has ended upstream. */
    readonly continuationEnded: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly runId: RunId;
    }) => Effect.Effect<boolean, SteeringDeliveryError>;
    /**
     * Read only (Fable 23:13 UTC, R2-3 option B): what upstream holds of the continuation for
     * `attemptId` and `fromTurnEpoch`, by its command receipt and, when accepted, its run. Fails
     * when upstream cannot say, or cannot yet name the run.
     */
    readonly continuationSent: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly fromTurnEpoch: number;
      /** Absent on hand-offs authorized before the exact message was pinned. */
      readonly textSha256?: string;
    }) => Effect.Effect<SteeringContinuationHeld, SteeringDeliveryError>;
  }
>()("t3/factory/steering/SteeringDeliveryAdapter") {}
