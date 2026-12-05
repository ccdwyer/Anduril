import type { FactoryAttemptId, FactoryRequestId, FactoryStepId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class SteeringTurnControlError extends Schema.TaggedError<SteeringTurnControlError>()(
  "SteeringTurnControlError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "The turn could not be interrupted.";
  }
}

/**
 * Ends one turn of an attempt; the adapter routes it to the provider's interrupt. It must touch
 * only that turn: if the turn already ended, it succeeds without interrupting a later one.
 */
export class SteeringTurnControl extends Context.Service<
  SteeringTurnControl,
  {
    readonly interrupt: (input: {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
      readonly attemptId: FactoryAttemptId;
      readonly turnEpoch: number;
    }) => Effect.Effect<void, SteeringTurnControlError>;
  }
>()("t3/factory/steering/SteeringTurnControl") {}
