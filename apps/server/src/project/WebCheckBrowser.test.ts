import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { makeBrowserChecks } from "./WebCheckBrowser.ts";

it.effect(
  "shares slow Board launches and briefly remembers failures without delaying members",
  () =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      let attempts = 0;
      const checks = makeBrowserChecks(
        Effect.gen(function* () {
          attempts++;
          yield* Effect.sleep("10 seconds");
          return false;
        }),
      );
      const read = checks.board(scope);
      const requests = yield* Effect.forkChild(Effect.all([read, read], { concurrency: 2 }));
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* Fiber.join(requests), [false, false]);
      assert.strictEqual(attempts, 1);
      yield* TestClock.adjust("20 seconds");
      assert.isFalse(yield* read);
      assert.strictEqual(attempts, 1);
      yield* TestClock.adjust("2 seconds");
      const retry = yield* Effect.forkChild(read);
      yield* TestClock.adjust("1 second");
      assert.isFalse(yield* Fiber.join(retry));
      assert.strictEqual(attempts, 2);
    }),
);

it.effect("fresh checks bypass both cached outcomes and supersede a slow Board result", () =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const started = yield* Deferred.make<void>();
    const launch = yield* Deferred.make<boolean>();
    let attempts = 0;
    const checks = makeBrowserChecks(
      Effect.suspend(() => {
        attempts++;
        return attempts === 1
          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(launch)))
          : Effect.succeed(attempts === 3);
      }),
    );
    const read = checks.board(scope);
    const slow = yield* Effect.forkChild(read);
    yield* Deferred.await(started);
    assert.isFalse(yield* checks.fresh);
    assert.isTrue(yield* checks.fresh);
    yield* Deferred.succeed(launch, false);
    yield* Fiber.join(slow);
    assert.isTrue(yield* read);
    assert.isFalse(yield* checks.fresh);
    assert.isFalse(yield* read);
    assert.strictEqual(attempts, 4);
  }),
);
