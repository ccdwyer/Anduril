import type {
  CommandId,
  FactoryAttemptId,
  FactoryRequestId,
  FactoryStepId,
  SteeringDeliveryLevel,
} from "@t3tools/contracts";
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
  | { readonly _tag: "Refused" };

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
     * B1-14, after turn `fromTurnEpoch` is confirmed ended: one checkpointed continuation in the
     * same step and attempt, carrying the pending work and these hand-offs (never also the stock
     * steer follow-up). At most one per `attemptId` and `fromTurnEpoch`: a repeat call starts
     * nothing and returns that continuation's acknowledgment again. It covers every hand-off.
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
    }) => Effect.Effect<SteeringDeliveryAck, SteeringDeliveryError>;
  }
>()("t3/factory/steering/SteeringDeliveryAdapter") {}
