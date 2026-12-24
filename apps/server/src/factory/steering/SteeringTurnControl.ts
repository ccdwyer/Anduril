import type { FactoryAttemptId, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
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
 * only that turn: if the turn already ended, it succeeds without interrupting a later one, and
 * may say so with "already_ended". With `stillWanted`, the adapter asks it last, just before it
 * sends the interrupt, and sends nothing ("not_wanted") when it answers false.
 */
export class SteeringTurnControl extends Context.Service<
  SteeringTurnControl,
  {
    readonly interrupt: (input: {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
      readonly attemptId: FactoryAttemptId;
      readonly turnEpoch: number;
      readonly stillWanted?: Effect.Effect<boolean>;
    }) => Effect.Effect<void | "already_ended" | "not_wanted", SteeringTurnControlError>;
  }
>()("t3/factory/steering/SteeringTurnControl") {}
