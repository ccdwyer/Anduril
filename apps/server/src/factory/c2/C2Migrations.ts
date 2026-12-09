import * as Effect from "effect/Effect";

/**
 * Wave 0 C2 migration stub; Wave 2 wires the 2 independent C2 SQLite ledgers
 * (`factory_intake_sql_migrations` and `factory_workflow_sql_migrations`).
 * `hasPendingC2Migrations` must stay read-only so `PRAGMA query_only = ON` never locks.
 */
export const hasPendingC2Migrations = Effect.fn("C2Migrations.hasPendingC2Migrations")(
  function* () {
    return false;
  },
);

export const runC2Migrations = Effect.fn("C2Migrations.runC2Migrations")(function* () {
  const applied: Array<readonly [id: number, name: string]> = [];
  return applied;
});
