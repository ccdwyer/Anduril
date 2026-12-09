import * as Effect from "effect/Effect";

import {
  hasPendingComplianceMigrations,
  runComplianceMigrations,
} from "../ops/audit/ComplianceMigrations.ts";
import {
  hasPendingOrgPolicyMigrations,
  runOrgPolicyMigrations,
} from "../org/policies/OrgPolicyMigrations.ts";
import {
  hasPendingProviderQualMigrations,
  runProviderQualMigrations,
} from "../providers/ProviderQualMigrations.ts";

/**
 * Runs all three independent Milestone E SQLite ledgers
 * (`factory_org_policy_sql_migrations`, `factory_compliance_sql_migrations`, and
 * `factory_provider_qual_sql_migrations`).
 * `hasPendingEMigrations` stays strictly read-only so `PRAGMA query_only = ON` never locks.
 */
export const hasPendingEMigrations = Effect.fn("EMigrations.hasPendingEMigrations")(function* () {
  if (yield* hasPendingOrgPolicyMigrations()) return true;
  if (yield* hasPendingComplianceMigrations()) return true;
  if (yield* hasPendingProviderQualMigrations()) return true;
  return false;
});

export const runEMigrations = Effect.fn("EMigrations.runEMigrations")(function* () {
  const applied: Array<readonly [id: number, name: string]> = [];
  applied.push(...(yield* runOrgPolicyMigrations()));
  applied.push(...(yield* runComplianceMigrations()));
  applied.push(...(yield* runProviderQualMigrations()));
  return applied;
});
