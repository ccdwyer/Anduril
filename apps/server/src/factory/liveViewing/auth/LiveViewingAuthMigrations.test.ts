import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  LIVE_VIEWING_MIGRATIONS_TABLE,
  hasPendingLiveViewingAuthMigrations,
  runLiveViewingAuthMigrations,
} from "./LiveViewingAuthMigrations.ts";

const VALID_SHA256_HEX = "a".repeat(64);

describe("LiveViewingAuthMigrations", () => {
  it.effect(
    "applies migration 1_LiveViewingAuthAndSettings idempotently and stays strictly read-only under PRAGMA query_only = ON",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        // Fresh DB under PRAGMA query_only = ON reports pending without writing.
        yield* sql`PRAGMA query_only = ON`;
        assert.isTrue(yield* hasPendingLiveViewingAuthMigrations());
        yield* sql`PRAGMA query_only = OFF`;

        const applied = yield* runLiveViewingAuthMigrations();
        assert.deepStrictEqual(applied, [[1, "LiveViewingAuthAndSettings"]]);
        assert.isFalse(yield* hasPendingLiveViewingAuthMigrations());

        // Idempotent second run applies nothing.
        assert.deepStrictEqual(yield* runLiveViewingAuthMigrations(), []);

        // Independent ledger table exists.
        const ledgerRows = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${LIVE_VIEWING_MIGRATIONS_TABLE}
        `;
        assert.strictEqual(ledgerRows.length, 1);

        // Required tables exist.
        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table'
            AND name IN (
              'factory_live_viewing_project_settings',
              'factory_live_viewing_run_viewers',
              'factory_live_viewing_media_grants',
              'factory_live_viewing_revocation_log'
            )
          ORDER BY name ASC
        `;
        assert.deepStrictEqual(
          tables.map((row) => row.name),
          [
            "factory_live_viewing_media_grants",
            "factory_live_viewing_project_settings",
            "factory_live_viewing_revocation_log",
            "factory_live_viewing_run_viewers",
          ],
        );

        // Required indexes exist.
        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index'
            AND name IN (
              'factory_live_viewing_run_viewers_by_project_viewer',
              'factory_live_viewing_media_grants_by_project_viewer',
              'factory_live_viewing_media_grants_by_project_run_viewer',
              'factory_live_viewing_revocation_log_by_project_time'
            )
          ORDER BY name ASC
        `;
        assert.strictEqual(indexes.length, 4);

        // Read-only safety under PRAGMA query_only = ON after upgrade.
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingLiveViewingAuthMigrations());
        assert.deepStrictEqual(yield* runLiveViewingAuthMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces CHECK constraints on enabled, network_path, revocation kind, timestamps, and rejects plaintext access tokens",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runLiveViewingAuthMigrations();

        // Project settings default enabled = 0 and reject non-boolean values.
        yield* sql`
          INSERT INTO factory_live_viewing_project_settings (project_id, updated_by, updated_at_ms)
          VALUES ('proj-alpha', NULL, 0)
        `;
        const [defaultSetting] = yield* sql<{ readonly enabled: number }>`
          SELECT enabled FROM factory_live_viewing_project_settings WHERE project_id = 'proj-alpha'
        `;
        assert.strictEqual(defaultSetting?.enabled, 0);

        const badEnabled = yield* Effect.exit(sql`
          INSERT INTO factory_live_viewing_project_settings (
            project_id, enabled, updated_by, updated_at_ms
          ) VALUES ('proj-beta', 2, 'owner:alice', 1000)
        `);
        assert.isTrue(Exit.isFailure(badEnabled));

        // Media grants reject invalid network_path.
        const badNetworkPath = yield* Effect.exit(sql`
          INSERT INTO factory_live_viewing_media_grants (
            grant_id, project_id, run_id, viewer_id, network_path,
            token_hash_sha256, issued_at_ms, expires_at_ms, used_at_ms, revoked_at_ms
          ) VALUES (
            'lvg-bad-net', 'proj-alpha', 'run-1', 'viewer:bob', 'public_internet',
            ${VALID_SHA256_HEX}, 1000, 61000, NULL, NULL
          )
        `);
        assert.isTrue(Exit.isFailure(badNetworkPath));

        // Media grants reject plaintext tokens (must be 64 lowercase hex SHA-256/HMAC digest).
        const plaintextToken = yield* Effect.exit(sql`
          INSERT INTO factory_live_viewing_media_grants (
            grant_id, project_id, run_id, viewer_id, network_path,
            token_hash_sha256, issued_at_ms, expires_at_ms, used_at_ms, revoked_at_ms
          ) VALUES (
            'lvg-plaintext', 'proj-alpha', 'run-1', 'viewer:bob', 'local',
            'lv_tok_secret_plaintext_token_should_never_be_stored_at_rest',
            1000, 61000, NULL, NULL
          )
        `);
        assert.isTrue(Exit.isFailure(plaintextToken));

        // Media grants reject non-positive TTL (expires_at_ms <= issued_at_ms).
        const badExpiry = yield* Effect.exit(sql`
          INSERT INTO factory_live_viewing_media_grants (
            grant_id, project_id, run_id, viewer_id, network_path,
            token_hash_sha256, issued_at_ms, expires_at_ms, used_at_ms, revoked_at_ms
          ) VALUES (
            'lvg-bad-exp', 'proj-alpha', 'run-1', 'viewer:bob', 'relayed',
            ${VALID_SHA256_HEX}, 5000, 5000, NULL, NULL
          )
        `);
        assert.isTrue(Exit.isFailure(badExpiry));

        // Schema has no access_token column — only token_hash_sha256.
        const grantColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(factory_live_viewing_media_grants)
        `;
        const colNames = grantColumns.map((col) => col.name);
        assert.include(colNames, "token_hash_sha256");
        assert.notInclude(colNames, "access_token");
        assert.notInclude(colNames, "token");

        // Revocation log rejects invalid kind and negative counts.
        const badRevocationKind = yield* Effect.exit(sql`
          INSERT INTO factory_live_viewing_revocation_log (
            event_id, kind, project_id, viewer_id, run_id, actor_id, reason,
            revoked_grant_count, terminated_session_count, occurred_at_ms
          ) VALUES (
            'rev-1', 'session_closed', 'proj-alpha', 'viewer:bob', 'run-1', 'owner:alice',
            'manual', 0, 0, 1000
          )
        `);
        assert.isTrue(Exit.isFailure(badRevocationKind));

        const negativeCount = yield* Effect.exit(sql`
          INSERT INTO factory_live_viewing_revocation_log (
            event_id, kind, project_id, viewer_id, run_id, actor_id, reason,
            revoked_grant_count, terminated_session_count, occurred_at_ms
          ) VALUES (
            'rev-2', 'viewer_revoked', 'proj-alpha', 'viewer:bob', 'run-1', 'owner:alice',
            'manual', -1, 0, 1000
          )
        `);
        assert.isTrue(Exit.isFailure(negativeCount));

        // Valid rows succeed cleanly.
        yield* sql`
          INSERT INTO factory_live_viewing_run_viewers (
            project_id, run_id, viewer_id, granted_by, granted_at_ms,
            revoked_at_ms, revoked_by, revoke_reason
          ) VALUES (
            'proj-alpha', 'run-1', 'viewer:bob', 'owner:alice', 1000, NULL, NULL, NULL
          )
        `;
        yield* sql`
          INSERT INTO factory_live_viewing_media_grants (
            grant_id, project_id, run_id, viewer_id, network_path,
            token_hash_sha256, issued_at_ms, expires_at_ms, used_at_ms, revoked_at_ms
          ) VALUES (
            'lvg-ok', 'proj-alpha', 'run-1', 'viewer:bob', 'local',
            ${VALID_SHA256_HEX}, 1000, 61000, NULL, NULL
          )
        `;
        yield* sql`
          INSERT INTO factory_live_viewing_revocation_log (
            event_id, kind, project_id, viewer_id, run_id, actor_id, reason,
            revoked_grant_count, terminated_session_count, occurred_at_ms
          ) VALUES (
            'rev-ok', 'project_disabled', 'proj-alpha', NULL, NULL, 'owner:alice',
            'disabled_by_project', 1, 2, 2000
          )
        `;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
