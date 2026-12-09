import * as Effect from "effect/Effect";

/**
 * Wave 0 Milestone E migration stub; Wave 2 wires the 3 independent E SQLite ledgers
 * (`factory_org_policy_sql_migrations`, `factory_compliance_sql_migrations`, and
 * `factory_provider_qual_sql_migrations`).
 * `hasPendingEMigrations` must stay read-only so `PRAGMA query_only = ON` never locks.
 */
export const hasPendingEMigrations = Effect.fn("EMigrations.hasPendingEMigrations")(function* () {
  return false;
});

export const runEMigrations = Effect.fn("EMigrations.runEMigrations")(function* () {
  const applied: Array<readonly [id: number, name: string]> = [];
  return applied;
});
