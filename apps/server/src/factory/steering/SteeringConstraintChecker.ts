import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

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

/**
 * Fable Q4, 20:45 UTC: no constraint is checkable yet, so none contradicts. The first checkable
 * form comes with the classifier and the Q2 calibration.
 */
export const layerUncheckable = Layer.succeed(
  SteeringConstraintChecker,
  SteeringConstraintChecker.of({ check: () => "uncheckable" }),
);
