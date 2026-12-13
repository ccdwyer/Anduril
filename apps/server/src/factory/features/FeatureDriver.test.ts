import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { driveFeatures, FEATURE_DRIVER_INTERVAL_MS } from "./FeatureDriver.ts";
import { FeatureSchedulerError } from "./FeatureScheduler.ts";

it.effect("re-checks waiting children on every tick, and a failed tick does not stop it", () =>
  Effect.gen(function* () {
    let calls = 0;
    const reconcile = () =>
      Effect.suspend(() => {
        calls += 1;
        return calls === 2
          ? Effect.fail(new FeatureSchedulerError({ reason: "store", message: "locked" }))
          : Effect.succeed([]);
      });
    const fiber = yield* Effect.forkChild(driveFeatures({ reconcile }));
    yield* Effect.yieldNow;
    assert.strictEqual(calls, 1);
    yield* TestClock.adjust(FEATURE_DRIVER_INTERVAL_MS);
    assert.strictEqual(calls, 2);
    yield* TestClock.adjust(FEATURE_DRIVER_INTERVAL_MS);
    yield* TestClock.adjust(FEATURE_DRIVER_INTERVAL_MS);
    assert.strictEqual(calls, 4);
    yield* Fiber.interrupt(fiber);
  }),
);
