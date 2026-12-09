import * as Effect from "effect/Effect";

/**
 * Wave 0 Milestone D migration stub; Wave 2 wires the 2 independent D SQLite ledgers
 * (`factory_authoring_sql_migrations` and `factory_interpreter_sql_migrations`).
 * `hasPendingDMigrations` must stay read-only so `PRAGMA query_only = ON` never locks.
 */
export const hasPendingDMigrations = Effect.fn("DMigrations.hasPendingDMigrations")(function* () {
  return false;
});

export const runDMigrations = Effect.fn("DMigrations.runDMigrations")(function* () {
  const applied: Array<readonly [id: number, name: string]> = [];
  return applied;
});
