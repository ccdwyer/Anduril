import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import { reconcileFeatures } from "./FeatureRuntime.ts";

export const FEATURE_DRIVER_INTERVAL_MS = 5_000;

/**
 * Moves waiting feature children forward: a dependent starts once its prerequisite's build is
 * verified, and a superseded run is stopped. reconcile is idempotent, so a missed or failed tick
 * only delays the next start.
 */
export const driveFeatures = <E, R>(scheduler: { reconcile: () => Effect.Effect<unknown, E, R> }) =>
  scheduler.reconcile().pipe(
    Effect.catchCause((cause) => Effect.logWarning("Feature scheduling tick failed", { cause })),
    Effect.repeat(Schedule.spaced(FEATURE_DRIVER_INTERVAL_MS)),
    Effect.asVoid,
  );

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    if (!enabled) return;
    yield* Effect.forkScoped(driveFeatures({ reconcile: reconcileFeatures }));
  }),
);
