import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Schedule from "effect/Schedule";

import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import { reconcileFeatures } from "./FeatureRuntime.ts";

export const FEATURE_DRIVER_INTERVAL_MS = 5_000;

// Overflow waits for the periodic sweep. Never backpressure the coordinator's commit stream.
const MAX_PENDING_TICKETS = 256;

export const driveFeatures = Effect.fn("FeatureDriver.driveFeatures")(function* <E, R>(scheduler: {
  reconcile: (ticketIds?: ReadonlyArray<string>) => Effect.Effect<unknown, E, R>;
  commits: Stream.Stream<string>;
}) {
  const lock = yield* Semaphore.make(1);
  const pending = new Set<string>();
  const wake = yield* Queue.dropping<void>(1);
  const run = (ids?: ReadonlyArray<string>) =>
    lock
      .withPermit(Effect.suspend(() => scheduler.reconcile(ids)))
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Feature scheduling tick failed", { cause }),
        ),
      );

  yield* scheduler.commits.pipe(
    Stream.runForEach((id) => {
      if (!id.startsWith("freq:") || pending.size >= MAX_PENDING_TICKETS) return Effect.void;
      const first = pending.size === 0;
      pending.add(id);
      return first ? Queue.offer(wake, undefined) : Effect.void;
    }),
    Effect.catchCause((cause) => Effect.logWarning("Feature notifications stopped", { cause })),
    Effect.forkChild({ startImmediately: true }),
  );
  yield* Effect.gen(function* () {
    yield* Queue.take(wake);
    yield* Effect.sleep(75);
    const ids = [...pending];
    pending.clear();
    yield* run(ids);
  }).pipe(Effect.forever, Effect.forkChild);

  yield* run().pipe(Effect.repeat(Schedule.spaced(FEATURE_DRIVER_INTERVAL_MS)));
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    if (!enabled) return;
    const { subscribeCommits } = yield* FactoryCoordinator;
    yield* Effect.forkScoped(
      driveFeatures({ reconcile: reconcileFeatures, commits: subscribeCommits }),
    );
  }),
);
