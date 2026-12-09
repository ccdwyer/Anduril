import * as Effect from "effect/Effect";

/**
 * Wave 0 Milestone F migration stub; Wave 2 wires the 3 independent F SQLite ledgers
 * (`factory_memory_sql_migrations`, `factory_failure_mining_sql_migrations`, and
 * `factory_evaluation_sql_migrations`).
 * `hasPendingFMigrations` must stay read-only so `PRAGMA query_only = ON` never locks.
 */
export const hasPendingFMigrations = Effect.fn("FMigrations.hasPendingFMigrations")(function* () {
  return false;
});

export const runFMigrations = Effect.fn("FMigrations.runFMigrations")(function* () {
  const applied: Array<readonly [id: number, name: string]> = [];
  return applied;
});
