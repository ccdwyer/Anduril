import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { quietUntil, readQuietHours } from "./QuietHours.ts";

// 2025-12-12T12:00:00.000Z
const noonUtc = 1_765_540_800_000;
const minute = 60_000;
const overnight = { start: "22:00", end: "07:00", timeZone: "UTC" };

describe("quietUntil", () => {
  it("holds an overnight window until it ends, across midnight", () => {
    assert.strictEqual(
      quietUntil(overnight, noonUtc + 11.5 * 60 * minute),
      noonUtc + 19 * 60 * minute,
    );
    assert.strictEqual(
      quietUntil(overnight, noonUtc + 10 * 60 * minute),
      noonUtc + 19 * 60 * minute,
    );
    assert.strictEqual(
      quietUntil(overnight, noonUtc + 19 * 60 * minute - 30_000),
      noonUtc + 19 * 60 * minute,
    );
  });

  it("starts holding at the start minute and releases at the end minute", () => {
    assert.strictEqual(quietUntil(overnight, noonUtc + 10 * 60 * minute - 1), null);
    assert.strictEqual(quietUntil(overnight, noonUtc + 19 * 60 * minute), null);
    assert.strictEqual(quietUntil(overnight, noonUtc), null);
  });

  it("holds a same-day window to its end, keeping sub-minute time exact", () => {
    const lunch = { start: "12:00", end: "13:00", timeZone: "UTC" };
    assert.strictEqual(quietUntil(lunch, noonUtc + 15 * minute + 20_500), noonUtc + 60 * minute);
    assert.strictEqual(quietUntil(lunch, noonUtc + 60 * minute), null);
  });

  it("reads the window in the person's own time zone", () => {
    const tokyo = { start: "21:00", end: "06:00", timeZone: "Asia/Tokyo" };
    assert.strictEqual(quietUntil(tokyo, noonUtc), noonUtc + 9 * 60 * minute);
    assert.strictEqual(quietUntil(tokyo, noonUtc - 1), null);
  });

  it("never holds on a window it cannot read", () => {
    assert.strictEqual(
      quietUntil({ ...overnight, timeZone: "Mars/Olympus" }, noonUtc + 11 * 60 * minute),
      null,
    );
    assert.strictEqual(
      quietUntil({ ...overnight, end: "22:00" }, noonUtc + 11 * 60 * minute),
      null,
    );
    assert.strictEqual(
      quietUntil({ ...overnight, end: "24:00" }, noonUtc + 11 * 60 * minute),
      null,
    );
    assert.strictEqual(quietUntil(undefined, noonUtc), null);
  });
});

const withEnv =
  (env: Record<string, string>) =>
  <A, E>(self: Effect.Effect<A, E>) =>
    Effect.provide(self, ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

describe("readQuietHours", () => {
  it.effect("reads each person's window and skips entries it cannot read", () =>
    Effect.gen(function* () {
      const hours = yield* readQuietHours.pipe(
        withEnv({
          T3CODE_FACTORY_INBOX_QUIET_HOURS_JSON: JSON.stringify({
            amy: overnight,
            ben: { start: "9am", end: "07:00", timeZone: "UTC" },
            cat: "22:00-07:00",
          }),
        }),
      );
      assert.deepStrictEqual([...hours.entries()], [["amy", overnight]]);
    }),
  );

  it.effect("holds nothing when unset or malformed", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* readQuietHours.pipe(withEnv({}))).size, 0);
      const broken = yield* readQuietHours.pipe(
        withEnv({ T3CODE_FACTORY_INBOX_QUIET_HOURS_JSON: "{not json" }),
      );
      assert.strictEqual(broken.size, 0);
    }),
  );
});
