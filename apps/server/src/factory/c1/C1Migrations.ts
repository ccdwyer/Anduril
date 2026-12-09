import * as Effect from "effect/Effect";

/**
 * Wave 0 C1 migration stub; Wave 2 wires the 4 independent C1 SQLite ledgers.
 * `hasPendingC1Migrations` must stay read-only so `PRAGMA query_only = ON` never locks.
 */
export const hasPendingC1Migrations = Effect.fn("C1Migrations.hasPendingC1Migrations")(
  function* () {
    return false;
  },
);

export const runC1Migrations = Effect.fn("C1Migrations.runC1Migrations")(function* () {
  const applied: Array<readonly [id: number, name: string]> = [];
  return applied;
});
