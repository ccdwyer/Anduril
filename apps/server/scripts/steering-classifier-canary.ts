#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

import * as SteeringClassifierRunner from "../src/factory/steering/SteeringClassifierRunner.ts";

export class SteeringCanaryFailed extends Schema.TaggedError<SteeringCanaryFailed>()(
  "SteeringCanaryFailed",
  {},
) {
  override get message(): string {
    return "The steering classifier canary did not pass; no calibration or scored run may start.";
  }
}

const encodeResult = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const canaryCommand = Command.make(
  "steering-classifier-canary",
  {
    model: Argument.String("model").pipe(
      Argument.withDescription("The exact Claude model ID the classifier is configured with."),
    ),
  },
  ({ model }) =>
    Effect.gen(function* () {
      const result = yield* SteeringClassifierRunner.canary(model);
      yield* Console.log(yield* encodeResult({ model, ...result }));
      if (!result.passed) return yield* new SteeringCanaryFailed();
    }),
).pipe(
  Command.withDescription(
    "Fable 20:36 condition 5: checks the steering classifier ignores planted instruction files.",
  ),
);

if (import.meta.main) {
  Command.run(canaryCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
