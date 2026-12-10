import * as Effect from "effect/Effect";

import {
  hasPendingCheckpointMigrations,
  runCheckpointMigrations,
} from "../fleet/checkpoints/CheckpointMigrations.ts";
import {
  hasPendingFleetMigrations,
  runFleetMigrations,
} from "../fleet/registry/FleetMigrations.ts";
import {
  hasPendingSchedulerMigrations,
  runSchedulerMigrations,
} from "../fleet/scheduler/SchedulerMigrations.ts";
import { hasPendingRolesMigrations, runRolesMigrations } from "../roles/RolesMigrations.ts";

/**
 * Runs all 4 independent Milestone C1 migration ledgers (fleet workers/leases, project roles,
 * scheduler slot pools/affinity, and secret-free checkpoints).
 * `hasPendingC1Migrations` stays strictly read-only so `PRAGMA query_only = ON` never takes a lock.
 */
export const hasPendingC1Migrations = Effect.fn("C1Migrations.hasPendingC1Migrations")(
  function* () {
    if (yield* hasPendingFleetMigrations()) return true;
    if (yield* hasPendingRolesMigrations()) return true;
    if (yield* hasPendingSchedulerMigrations()) return true;
    if (yield* hasPendingCheckpointMigrations()) return true;
    return false;
  },
);

export const runC1Migrations = Effect.fn("C1Migrations.runC1Migrations")(function* () {
  const applied: Array<readonly [id: number, name: string]> = [];
  applied.push(...(yield* runFleetMigrations()));
  applied.push(...(yield* runRolesMigrations()));
  applied.push(...(yield* runSchedulerMigrations()));
  applied.push(...(yield* runCheckpointMigrations()));
  return applied;
});
