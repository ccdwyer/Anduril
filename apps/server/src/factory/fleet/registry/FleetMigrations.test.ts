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
      [3, "WindowsWorkerOs"],
      [4, "RequestScopedLeases"],
      [5, "WipeCredentials"],
      [6, "RemoteCheckRoutes"],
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

      // Widened OS CHECK accepts windows workers in Milestone E.
      yield* sql`
        INSERT INTO factory_fleet_workers (
          worker_id, host_name, os, labels_json, allowed_project_ids_json,
          capabilities_json, interactive_slots_total, headless_slots_total,
          status, isolation_mode, enrolled_at_ms
        ) VALUES (
          'worker:win-1', 'win-01', 'windows', '{"pool":"windows"}', NULL,
          '["os.windows","browser.playwright"]', 1, 2,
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
          'worker:bad-os', 'bsd-01', 'freebsd', '{}', NULL,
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

it.effect("3_WindowsWorkerOs preserves existing macos/linux workers when upgrading from v2", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE factory_fleet_sql_migrations (
        migration_id integer primary key not null,
        created_at datetime not null default current_timestamp,
        name VARCHAR(255) NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE factory_fleet_workers (
        worker_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(worker_id)) > 0),
        host_name TEXT NOT NULL CHECK (length(trim(host_name)) > 0),
        os TEXT NOT NULL CHECK (os IN ('macos', 'linux')),
        labels_json TEXT NOT NULL CHECK (
          json_valid(labels_json)
          AND json_type(labels_json) = 'object'
        ),
        allowed_project_ids_json TEXT CHECK (
          allowed_project_ids_json IS NULL
          OR (
            json_valid(allowed_project_ids_json)
            AND json_type(allowed_project_ids_json) = 'array'
          )
        ),
        capabilities_json TEXT NOT NULL CHECK (
          json_valid(capabilities_json)
          AND json_type(capabilities_json) = 'array'
        ),
        interactive_slots_total INTEGER NOT NULL CHECK (interactive_slots_total >= 0),
        headless_slots_total INTEGER NOT NULL CHECK (headless_slots_total >= 0),
        status TEXT NOT NULL CHECK (status IN ('active', 'draining', 'revoked', 'offline')),
        isolation_mode TEXT NOT NULL CHECK (
          isolation_mode IN ('os_user_and_exclusive_slot', 'one_worker_per_project')
        ),
        enrolled_at_ms INTEGER NOT NULL CHECK (enrolled_at_ms >= 0),
        last_check_in_at_ms INTEGER,
        clock_offset_ms REAL,
        clock_uncertainty_ms REAL,
        drain_reason TEXT,
        health_note TEXT
      ) WITHOUT ROWID
    `;
    yield* sql`
      INSERT INTO factory_fleet_sql_migrations (migration_id, name)
      VALUES (1, 'FleetWorkers'), (2, 'FleetLeases')
    `;
    yield* sql`
      INSERT INTO factory_fleet_workers (
        worker_id, host_name, os, labels_json, allowed_project_ids_json,
        capabilities_json, interactive_slots_total, headless_slots_total,
        status, isolation_mode, enrolled_at_ms
      ) VALUES (
        'worker:legacy-mac', 'mac-legacy', 'macos', '{"tier":"legacy"}', NULL,
        '["os.macos"]', 1, 1, 'active', 'os_user_and_exclusive_slot', 1000
      )
    `;

    assert.isTrue(yield* hasPendingFleetMigrations());
    const applied = yield* runFleetMigrations();
    assert.deepStrictEqual(applied, [
      [3, "WindowsWorkerOs"],
      [4, "RequestScopedLeases"],
      [5, "WipeCredentials"],
      [6, "RemoteCheckRoutes"],
    ]);
    assert.isFalse(yield* hasPendingFleetMigrations());

    yield* sql`
      INSERT INTO factory_fleet_workers (
        worker_id, host_name, os, labels_json, allowed_project_ids_json,
        capabilities_json, interactive_slots_total, headless_slots_total,
        status, isolation_mode, enrolled_at_ms
      ) VALUES (
        'worker:new-win', 'win-01', 'windows', '{"tier":"e"}', NULL,
        '["os.windows","browser.playwright"]', 1, 2, 'active', 'os_user_and_exclusive_slot', 2000
      )
    `;

    const rows = yield* sql<{ readonly worker_id: string; readonly os: string }>`
      SELECT worker_id, os FROM factory_fleet_workers ORDER BY worker_id ASC
    `;
    assert.deepStrictEqual(
      rows.map((r) => [r.worker_id, r.os]),
      [
        ["worker:legacy-mac", "macos"],
        ["worker:new-win", "windows"],
      ],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("upgrades unambiguous wipe credentials and fails closed for same-tick rotations", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFleetMigrations();
    yield* sql`DROP TABLE factory_fleet_wipe_credentials`;
    // A database from before migration 5 cannot have any later one either.
    yield* sql`DROP TABLE factory_remote_check_routes`;
    yield* sql`DELETE FROM factory_fleet_sql_migrations WHERE migration_id >= 5`;
    yield* sql`INSERT INTO factory_fleet_revocations(worker_id,reason,audit_note,revoked_at_ms,wipe_requested_at_ms)
      VALUES ('first','retired','fixture',9,9),('second','retired','fixture',9,9)`;
    yield* sql`INSERT INTO factory_fleet_worker_credentials(credential_id,worker_id,kind,token_sha256,issued_at_ms,revoked_at_ms)
      VALUES ('old','first','enrollment',${"a".repeat(64)},1,5),('last','first','enrollment',${"b".repeat(64)},5,9),
      ('one','second','enrollment',${"c".repeat(64)},1,9),('two','second','enrollment',${"d".repeat(64)},9,9)`;
    yield* runFleetMigrations();
    const rows = yield* sql<{
      readonly credential_id: string;
    }>`SELECT credential_id FROM factory_fleet_wipe_credentials`;
    assert.deepStrictEqual(
      rows.map((row) => row.credential_id),
      ["last"],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
