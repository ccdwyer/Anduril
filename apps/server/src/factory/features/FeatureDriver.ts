import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import { FeatureScheduler } from "./FeatureScheduler.ts";

export const FEATURE_DRIVER_INTERVAL_MS = 5_000;

/**
 * Moves waiting feature children forward: a dependent starts once its prerequisite's build is
 * verified, and a superseded run is stopped. reconcile is idempotent, so a missed or failed tick
 * only delays the next start.
 */
export const driveFeatures = (scheduler: Pick<FeatureScheduler["Service"], "reconcile">) =>
  scheduler.reconcile().pipe(
    Effect.catchCause((cause) => Effect.logWarning("Feature scheduling tick failed", { cause })),
    Effect.repeat(Schedule.spaced(FEATURE_DRIVER_INTERVAL_MS)),
    Effect.asVoid,
  );

/** Not wired into startup yet: it needs the live proof port, which waits on the Proof lane. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    if (!enabled) return;
    yield* Effect.forkScoped(driveFeatures(yield* FeatureScheduler));
  }),
);
