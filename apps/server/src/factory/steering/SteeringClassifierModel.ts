import type {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  SteeringClassifierVerdict,
  SteeringSendKind,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
    /** Recorded with every classification this port produces. */
    readonly version: { readonly model: string; readonly promptTemplate: string };
    readonly classify: (input: {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
      readonly kind: SteeringSendKind;
      readonly content: string;
      /** The revision this verdict is evaluated against. */
      readonly intentRevision: FactoryIntentRevision;
      /** Material changes after the revision the author saw, in order: the context to judge in. */
      readonly changesSinceSeen: ReadonlyArray<{
        readonly intentRevision: FactoryIntentRevision;
        readonly content: string;
      }>;
    }) => Effect.Effect<SteeringClassifierVerdict, SteeringClassifierModelError>;
  }
>()("t3/factory/steering/SteeringClassifierModel") {}

/**
 * No classifier model is configured yet. Every verdict errors, so each hold stays held as
 * ambiguous until its author or the project owner clarifies it (Fable Q2).
 */
export const layerUnconfigured = Layer.succeed(
  SteeringClassifierModel,
  SteeringClassifierModel.of({
    version: { model: "unconfigured", promptTemplate: "none" },
    classify: Effect.fn("SteeringClassifierModel.classify")(() =>
      Effect.fail(new SteeringClassifierModelError({})),
    ),
  }),
);
