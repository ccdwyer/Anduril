import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { readSlaPolicy, slaState } from "./SlaState.ts";

const policy = { dueSoonMs: 10 * 60_000, overdueMs: 30 * 60_000 };
const since = 1_765_500_000_000;

describe("slaState", () => {
  it("is on track from receipt until the author deadline", () => {
    assert.deepStrictEqual(slaState({ sinceMs: since, nowMs: since, policy }), {
      state: "on_track",
      ageMs: 0,
      dueAtMs: since + policy.overdueMs,
      changesAtMs: since + policy.dueSoonMs,
    });
    assert.strictEqual(
      slaState({ sinceMs: since, nowMs: since + policy.dueSoonMs - 1, policy }).state,
      "on_track",
    );
  });

  it("is due soon from the author deadline until the owner deadline", () => {
    assert.deepStrictEqual(slaState({ sinceMs: since, nowMs: since + policy.dueSoonMs, policy }), {
      state: "due_soon",
      ageMs: policy.dueSoonMs,
      dueAtMs: since + policy.overdueMs,
      changesAtMs: since + policy.overdueMs,
    });
    assert.strictEqual(
      slaState({ sinceMs: since, nowMs: since + policy.overdueMs - 1, policy }).state,
      "due_soon",
    );
  });

  it("is overdue from the owner deadline on and never changes again", () => {
    assert.deepStrictEqual(slaState({ sinceMs: since, nowMs: since + policy.overdueMs, policy }), {
      state: "overdue",
      ageMs: policy.overdueMs,
      dueAtMs: since + policy.overdueMs,
      changesAtMs: null,
    });
    assert.strictEqual(
      slaState({ sinceMs: since, nowMs: since + 7 * 24 * 3_600_000, policy }).state,
      "overdue",
    );
  });

  it("is unknown without a usable start time, never on track", () => {
    for (const sinceMs of [null, Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      assert.deepStrictEqual(slaState({ sinceMs, nowMs: since, policy }), {
        state: "unknown",
        ageMs: null,
        dueAtMs: null,
        changesAtMs: null,
      });
    }
  });

  it("is unknown while the start time is ahead of the server clock, until the clock reaches it", () => {
    assert.deepStrictEqual(slaState({ sinceMs: since + 1, nowMs: since, policy }), {
      state: "unknown",
      ageMs: null,
      dueAtMs: since + 1 + policy.overdueMs,
      changesAtMs: since + 1,
    });
    assert.strictEqual(
      slaState({ sinceMs: since + 1, nowMs: since + 1, policy }).state,
      "on_track",
    );
  });

  it("is unknown when the deadlines cannot be represented or were not configured", () => {
    assert.strictEqual(
      slaState({ sinceMs: Number.MAX_SAFE_INTEGER - 1, nowMs: Number.MAX_SAFE_INTEGER, policy })
        .state,
      "unknown",
    );
    assert.deepStrictEqual(slaState({ sinceMs: since, nowMs: since, policy: null }), {
      state: "unknown",
      ageMs: 0,
      dueAtMs: null,
      changesAtMs: null,
    });
  });
});

describe("readSlaPolicy", () => {
  const withEnv =
    (env: Record<string, string>) =>
    <A, E>(self: Effect.Effect<A, E>) =>
      Effect.provide(self, ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

  it.effect("uses the steering escalation deadlines: author is due soon, owner is overdue", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* readSlaPolicy.pipe(withEnv({})), {
        dueSoonMs: 10 * 60_000,
        overdueMs: 30 * 60_000,
      });
      assert.deepStrictEqual(
        yield* readSlaPolicy.pipe(
          withEnv({
            T3CODE_FACTORY_STEERING_ESCALATION_AUTHOR_MS: "1000",
            T3CODE_FACTORY_STEERING_ESCALATION_OWNER_MS: "3000",
          }),
        ),
        { dueSoonMs: 1000, overdueMs: 3000 },
      );
    }),
  );

  it.effect("is null for invalid deadlines, so nothing reads as on track", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* readSlaPolicy.pipe(
          withEnv({
            T3CODE_FACTORY_STEERING_ESCALATION_AUTHOR_MS: "3000",
            T3CODE_FACTORY_STEERING_ESCALATION_OWNER_MS: "1000",
          }),
        ),
        null,
      );
    }),
  );
});
