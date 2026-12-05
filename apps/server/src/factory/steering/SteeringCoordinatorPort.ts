import type { FactoryIntentRevision, FactoryRequestId, FactoryStepId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { StepTargetView } from "./conflictRules.ts";

export class SteeringCoordinatorReadError extends Schema.TaggedError<SteeringCoordinatorReadError>()(
  "SteeringCoordinatorReadError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read coordinator state for steering (${this.operation}).`;
  }
}

/**
 * What steering reads from the coordinator (owned by the Live Progress module). Every read runs
 * on the caller's SQL client, so inside a receipt transaction it sees the same snapshot.
 */
export class SteeringCoordinatorPort extends Context.Service<
  SteeringCoordinatorPort,
  {
    readonly currentIntentRevision: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<FactoryIntentRevision, SteeringCoordinatorReadError>;
    readonly stepTarget: (input: {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
    }) => Effect.Effect<StepTargetView, SteeringCoordinatorReadError>;
  }
>()("t3/factory/steering/SteeringCoordinatorPort") {}
