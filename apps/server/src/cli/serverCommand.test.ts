import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { restartsItself, runUntilAsked } from "./serverCommand.ts";
import { canReplaceProcess } from "./serverRestart.ts";

const web = { mode: "web", devUrl: undefined } as const;

it.effect.each([
  { name: "a terminal server", restarts: restartsItself(web, false, true), expected: true },
  { name: "a background service", restarts: restartsItself(web, true, true), expected: false },
  {
    name: "a server on Windows",
    restarts: restartsItself(web, false, canReplaceProcess("win32")),
    expected: false,
  },
])("starts $name again only when the button asked for it", ({ restarts, expected }) =>
  Effect.gen(function* () {
    expect(restarts).toBe(expected);
    const button = yield* Deferred.make<void>();
    const asked = restarts ? button : undefined;
    let starts = 0;
    const again = Effect.sync(() => void starts++);
    yield* runUntilAsked(Effect.void, asked, again);
    expect(starts).toBe(0);
    expect(yield* Effect.flip(runUntilAsked(Effect.fail("broken"), asked, again))).toBe("broken");
    expect(starts).toBe(0);
    let stopped = false;
    const running = yield* runUntilAsked(
      Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (stopped = true)))),
      asked,
      Effect.suspend(() => {
        expect(stopped).toBe(true);
        return again;
      }),
    ).pipe(Effect.forkChild);
    yield* Deferred.succeed(button, undefined);
    yield* TestClock.adjust("1 second");
    expect(starts).toBe(expected ? 1 : 0);
    yield* Fiber.interrupt(running);
  }),
);
