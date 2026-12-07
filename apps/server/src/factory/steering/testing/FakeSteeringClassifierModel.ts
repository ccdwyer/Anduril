import * as Effect from "effect/Effect";

import * as SteeringClassifierModel from "../SteeringClassifierModel.ts";

/** The model and version the fake answers as, and reports running now. */
const ATTESTED: SteeringClassifierModel.SteeringClassifierAttestation = {
  model: "test-model",
  runtimeVersion: "0.0.0-test",
};

/**
 * A classifier port answering with `classify`. Each answer names the model and version running,
 * as the factory's runner does, unless the answer sets its own.
 */
export const make = (
  classify: SteeringClassifierModel.SteeringClassifierModel["Service"]["classify"],
) =>
  SteeringClassifierModel.SteeringClassifierModel.of({
    version: { model: ATTESTED.model, promptTemplate: "classifier@1" },
    attestation: Effect.succeed(ATTESTED),
    classify: (input) =>
      Effect.map(classify(input), (answer) => ({
        answeredModel: ATTESTED.model,
        runtimeVersion: ATTESTED.runtimeVersion,
        ...answer,
      })),
  });
