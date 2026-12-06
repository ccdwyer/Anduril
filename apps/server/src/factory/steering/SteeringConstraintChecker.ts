import * as Context from "effect/Context";

/**
 * Plan 3.4: where classification produced a checkable constraint (such as "no Android files"),
 * the coordinator checks the deciding action against it. `uncheckable` never contradicts.
 */
export class SteeringConstraintChecker extends Context.Service<
  SteeringConstraintChecker,
  {
    readonly check: (input: {
      readonly constraint: string;
      readonly touchedPaths: ReadonlyArray<string>;
    }) => "violated" | "satisfied" | "uncheckable";
  }
>()("t3/factory/steering/SteeringConstraintChecker") {}
