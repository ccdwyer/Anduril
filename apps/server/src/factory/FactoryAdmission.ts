import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

/** A failed read rolls the ingest step back, so it is retried rather than read as a refusal. */
export class FactoryAdmissionError extends Schema.TaggedError<FactoryAdmissionError>()(
  "FactoryAdmissionError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "Factory admission could not be read.";
  }
}

export interface FactoryAdmissionShape {
  /**
   * B1-18 drain: whether a new factory request may start. The ingestor asks once per thread that
   * would start one; a refused thread stays stock, even after the mode lifts (Fable Q5).
   */
  readonly admitsNewRequest: Effect.Effect<boolean, FactoryAdmissionError>;
}

export class FactoryAdmission extends Context.Service<FactoryAdmission, FactoryAdmissionShape>()(
  "t3/factory/FactoryAdmission",
) {}

/** Until B1 Steering wires its drain control, every request may start. */
export const layerAdmitAll = Layer.succeed(FactoryAdmission, {
  admitsNewRequest: Effect.succeed(true),
});
