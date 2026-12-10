import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  FACTORY_PREVIEW_MIGRATIONS_TABLE,
  hasPendingFactoryPreviewMigrations,
  runFactoryPreviewMigrations,
} from "./PreviewMigrations.ts";

const memSqlite = NodeSqliteClient.layer({ filename: ":memory:" });

it.effect("applies 1_FactoryPreviewCards idempotently using its own ledger table", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    assert.isTrue(yield* hasPendingFactoryPreviewMigrations());

    const first = yield* runFactoryPreviewMigrations();
    assert.deepStrictEqual(first, [
      [1, "FactoryPreviewCards"],
      [2, "PreviewEffectKeyUnique"],
    ]);

    assert.isFalse(yield* hasPendingFactoryPreviewMigrations());

    // Repeated execution is a no-op.
    const second = yield* runFactoryPreviewMigrations();
    assert.deepStrictEqual(second, []);

    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
    `;
    assert.isTrue(tables.some((t) => t.name === FACTORY_PREVIEW_MIGRATIONS_TABLE));
    assert.isTrue(tables.some((t) => t.name === "factory_preview_cards"));

    const indexes = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'factory_preview_cards'
    `;
    assert.isTrue(indexes.some((idx) => idx.name === "factory_preview_cards_by_request"));
    assert.isTrue(indexes.some((idx) => idx.name === "factory_preview_cards_effect_key_unique"));
  }).pipe(Effect.provide(memSqlite)),
);

it.effect("enforces CHECK constraints on artifact_kind and state", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryPreviewMigrations();

    const badKind = yield* Effect.exit(sql`
      INSERT INTO factory_preview_cards (
        card_id, request_id, run_id, step_id, intent_revision, artifact_kind,
        artifact_identity, tested_head, build_id, binary_provenance_json, effect_key,
        state, remote_ref, preview_url, expires_at_ms, edge_detail, created_at_ms, updated_at_ms
      ) VALUES (
        'card:bad-kind', 'req:1', 'run:1', 'step:1', 1, 'invalid_kind',
        'id:1', 'abc123', 'build:1', '{}', 'eff:1',
        'ready', NULL, NULL, NULL, NULL, 1000, 1000
      )
    `);
    assert.isTrue(Exit.isFailure(badKind));

    const badState = yield* Effect.exit(sql`
      INSERT INTO factory_preview_cards (
        card_id, request_id, run_id, step_id, intent_revision, artifact_kind,
        artifact_identity, tested_head, build_id, binary_provenance_json, effect_key,
        state, remote_ref, preview_url, expires_at_ms, edge_detail, created_at_ms, updated_at_ms
      ) VALUES (
        'card:bad-state', 'req:1', 'run:1', 'step:1', 1, 'web_preview',
        'id:1', 'abc123', 'build:1', '{}', 'eff:1',
        'unknown_state', NULL, NULL, NULL, NULL, 1000, 1000
      )
    `);
    assert.isTrue(Exit.isFailure(badState));

    // Valid row succeeds.
    yield* sql`
      INSERT INTO factory_preview_cards (
        card_id, request_id, run_id, step_id, intent_revision, artifact_kind,
        artifact_identity, tested_head, build_id, binary_provenance_json, effect_key,
        state, remote_ref, preview_url, expires_at_ms, edge_detail, created_at_ms, updated_at_ms
      ) VALUES (
        'card:ok', 'req:1', 'run:1', 'step:1', 1, 'ios_device_build',
        'eas-build-123', 'abc123', 'build:1', '{"environment":"device","runtimeVersion":"1.0.0","nativeFingerprint":"fp-1","verifiedOnBinaryId":"sim-1","installableBinaryId":"eas-build-123"}', 'eff:1',
        'ready', 'eas-build-123', 'https://expo.dev/builds/eas-build-123', 2000, NULL, 1000, 1000
      )
    `;
    const rows = yield* sql<{ readonly card_id: string }>`
      SELECT card_id FROM factory_preview_cards WHERE card_id = 'card:ok'
    `;
    assert.strictEqual(rows.length, 1);

    // S1-18: Duplicate effect_key on a second card_id is rejected by UNIQUE(effect_key).
    const dupEffectKey = yield* Effect.exit(sql`
      INSERT INTO factory_preview_cards (
        card_id, request_id, run_id, step_id, intent_revision, artifact_kind,
        artifact_identity, tested_head, build_id, binary_provenance_json, effect_key,
        state, remote_ref, preview_url, expires_at_ms, edge_detail, created_at_ms, updated_at_ms
      ) VALUES (
        'card:dup-effect', 'req:1', 'run:1', 'step:1', 1, 'web_preview',
        'web-1', 'abc123', 'build:1', '{"environment":"web","runtimeVersion":null,"nativeFingerprint":null,"verifiedOnBinaryId":"build:1"}', 'eff:1',
        'ready', 'web-1', 'https://preview.example/1', 2000, NULL, 1000, 1000
      )
    `);
    assert.isTrue(Exit.isFailure(dupEffectKey));
  }).pipe(Effect.provide(memSqlite)),
);
