import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingFleetMigrations, runFleetMigrations } from "./FleetMigrations.ts";

it.effect("runs fleet migrations cleanly and stays idempotent under query_only", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    assert.isTrue(yield* hasPendingFleetMigrations());

    const applied = yield* runFleetMigrations();
    assert.deepStrictEqual(applied, [
      [1, "FleetWorkers"],
      [2, "FleetLeases"],
    ]);
    assert.isFalse(yield* hasPendingFleetMigrations());

    // Read-only pragma must not fail or take a write lock when up to date.
    yield* sql`PRAGMA query_only = ON`;
    assert.isFalse(yield* hasPendingFleetMigrations());
    assert.deepStrictEqual(yield* runFleetMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "enforces worker CHECK constraints and UNIQUE(step_id) WHERE active = 1 partial index",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runFleetMigrations();

      // Valid worker succeeds.
      yield* sql`
        INSERT INTO factory_fleet_workers (
          worker_id, host_name, os, labels_json, allowed_project_ids_json,
          capabilities_json, interactive_slots_total, headless_slots_total,
          status, isolation_mode, enrolled_at_ms
        ) VALUES (
          'worker:1', 'mac-01', 'macos', '{"pool":"mac"}', NULL,
          '["os.macos","ios.simulator"]', 2, 4,
          'active', 'os_user_and_exclusive_slot', 1000
        )
      `;

      // Invalid OS rejected by CHECK constraint.
      const badOsExit = yield* Effect.exit(sql`
        INSERT INTO factory_fleet_workers (
          worker_id, host_name, os, labels_json, allowed_project_ids_json,
          capabilities_json, interactive_slots_total, headless_slots_total,
          status, isolation_mode, enrolled_at_ms
        ) VALUES (
          'worker:bad-os', 'win-01', 'windows', '{}', NULL,
          '[]', 1, 1, 'active', 'os_user_and_exclusive_slot', 1000
        )
      `);
      assert.isTrue(Exit.isFailure(badOsExit));

      // First active lease for step:1 succeeds.
      yield* sql`
        INSERT INTO factory_fleet_leases (
          lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
          slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
          acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
        ) VALUES (
          'lease:1', 'worker:1', 'proj:alpha', 'req:1', 'run:1', 'step:1', 'att:1',
          'slot:1', 'interactive', 1, 'emit:1', 1,
          1000, 31000, NULL, NULL, 1
        )
      `;

      // Second concurrent active lease for the same step_id MUST fail on partial unique index.
      const duplicateActiveExit = yield* Effect.exit(sql`
        INSERT INTO factory_fleet_leases (
          lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
          slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
          acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
        ) VALUES (
          'lease:2', 'worker:2', 'proj:alpha', 'req:1', 'run:1', 'step:1', 'att:2',
          'slot:2', 'interactive', 2, 'emit:2', 1,
          1000, 31000, NULL, NULL, 1
        )
      `);
      assert.isTrue(Exit.isFailure(duplicateActiveExit));

      // Once lease:1 becomes inactive (active = 0), lease:2 can become active with fence 2.
      yield* sql`UPDATE factory_fleet_leases SET active = 0, released_at_ms = 5000 WHERE lease_id = 'lease:1'`;
      yield* sql`
        INSERT INTO factory_fleet_leases (
          lease_id, worker_id, project_id, request_id, run_id, step_id, attempt_id,
          slot_id, pool_kind, fence_token, emitter_id, emitter_epoch,
          acquired_at_ms, expires_at_ms, revoked_at_ms, released_at_ms, active
        ) VALUES (
          'lease:2', 'worker:2', 'proj:alpha', 'req:1', 'run:1', 'step:1', 'att:2',
          'slot:2', 'interactive', 2, 'emit:2', 1,
          5000, 35000, NULL, NULL, 1
        )
      `;

      const rows = yield* sql<{ readonly lease_id: string; readonly active: number }>`
        SELECT lease_id, active FROM factory_fleet_leases WHERE step_id = 'step:1' ORDER BY fence_token ASC
      `;
      assert.deepStrictEqual(
        rows.map((r) => [r.lease_id, r.active]),
        [
          ["lease:1", 0],
          ["lease:2", 1],
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
