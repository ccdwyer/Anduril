import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  hasPendingFactorySnapshotMigrations,
  runFactorySnapshotMigrations,
} from "./SnapshotMigrations.ts";

it.effect("runs snapshot migrations cleanly and stays idempotent under query_only", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    assert.isTrue(yield* hasPendingFactorySnapshotMigrations());

    const applied = yield* runFactorySnapshotMigrations();
    assert.deepStrictEqual(applied, [[1, "FactorySnapshots"]]);
    assert.isFalse(yield* hasPendingFactorySnapshotMigrations());

    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name LIKE 'factory_snapshot%'
      ORDER BY name
    `;
    assert.deepStrictEqual(
      tables.map((t) => t.name),
      [
        "factory_snapshot_project_config",
        "factory_snapshot_run_usage",
        "factory_snapshot_sql_migrations",
        "factory_snapshots",
      ],
    );

    // Trigger CHECK constraint enforces ('interaction', 'sampler_30s').
    const badTrigger = yield* Effect.exit(sql`
      INSERT INTO factory_snapshots (
        snapshot_id, request_id, run_id, project_id, captured_at_ms, trigger,
        source_identity, frame_sha256, bytes, mime_type, rel_path, expires_at_ms
      ) VALUES (
        'snap:bad', 'req:1', 'run:1', 'proj:1', 1000, 'desktop_full',
        'win:1', ${"a".repeat(64)}, 10, 'image/png', 'run_1/a.png', 2000
      )
    `);
    assert.isTrue(Exit.isFailure(badTrigger));

    yield* sql`PRAGMA query_only = ON`;
    assert.isFalse(yield* hasPendingFactorySnapshotMigrations());
    assert.deepStrictEqual(yield* runFactorySnapshotMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
