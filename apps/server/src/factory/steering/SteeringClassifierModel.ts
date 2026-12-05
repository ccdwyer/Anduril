import type {
  FactoryRequestId,
  FactoryStepId,
  SteeringClassifierVerdict,
  SteeringSendKind,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class SteeringClassifierModelError extends Schema.TaggedError<SteeringClassifierModelError>()(
  "SteeringClassifierModelError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "The steering classification call failed.";
  }
}

/** The coordinator-side model call that classifies an ordinary text Send. */
export class SteeringClassifierModel extends Context.Service<
  SteeringClassifierModel,
  {
    readonly classify: (input: {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
      readonly kind: SteeringSendKind;
      readonly content: string;
    }) => Effect.Effect<SteeringClassifierVerdict, SteeringClassifierModelError>;
  }
>()("t3/factory/steering/SteeringClassifierModel") {}
