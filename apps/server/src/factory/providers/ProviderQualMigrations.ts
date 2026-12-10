import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent Milestone E Builder 3 SQLite ledger (`factory_provider_qual_sql_migrations`):
 * `1_ProviderQualification` creates qualifications, compatibility matrix rows, and deployment flags.
 */
export const PROVIDER_QUAL_MIGRATIONS_TABLE = "factory_provider_qual_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_provider_qualifications (
      qualification_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(qualification_id)) > 0),
      family TEXT NOT NULL CHECK (
        family IN (
          'anthropic_claude_code',
          'openai_codex',
          'xai_grok_build',
          'meta_muse_code',
          'google_gemini'
        )
      ),
      harness_name TEXT NOT NULL CHECK (length(trim(harness_name)) > 0),
      os TEXT NOT NULL CHECK (os IN ('macos', 'linux', 'windows')),
      track TEXT NOT NULL CHECK (track IN ('interactive', 'noninteractive')),
      supported_roles_json TEXT NOT NULL CHECK (json_valid(supported_roles_json)),
      native_steering TEXT NOT NULL CHECK (
        native_steering IN ('verified', 'fallback_only', 'unsupported')
      ),
      safe_fallback INTEGER NOT NULL CHECK (safe_fallback IN (0, 1)),
      interruption TEXT NOT NULL CHECK (
        interruption IN ('verified', 'bounded_wait_only', 'unsupported')
      ),
      evidence_access INTEGER NOT NULL CHECK (evidence_access IN (0, 1)),
      recovery INTEGER NOT NULL CHECK (recovery IN (0, 1)),
      model_id TEXT CHECK (model_id IS NULL OR length(trim(model_id)) > 0),
      unsupported_notes_json TEXT NOT NULL CHECK (json_valid(unsupported_notes_json)),
      qualified_at_ms INTEGER NOT NULL CHECK (qualified_at_ms >= 0),
      evidence_digest_sha256 TEXT NOT NULL CHECK (length(evidence_digest_sha256) = 64),
      profile_json TEXT NOT NULL CHECK (json_valid(profile_json))
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_provider_qualifications_by_family_os
    ON factory_provider_qualifications (family, os, qualified_at_ms)
  `;

  yield* sql`
    CREATE TABLE factory_compatibility_matrix_rows (
      family TEXT NOT NULL CHECK (
        family IN (
          'anthropic_claude_code',
          'openai_codex',
          'xai_grok_build',
          'meta_muse_code',
          'google_gemini'
        )
      ),
      harness_name TEXT NOT NULL CHECK (length(trim(harness_name)) > 0),
      os TEXT NOT NULL CHECK (os IN ('macos', 'linux', 'windows')),
      status TEXT NOT NULL CHECK (status IN ('qualified', 'partial', 'untested', 'failed')),
      latest_qualification_id TEXT CHECK (
        latest_qualification_id IS NULL OR length(trim(latest_qualification_id)) > 0
      ),
      profile_json TEXT CHECK (profile_json IS NULL OR json_valid(profile_json)),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (family, harness_name, os)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_compatibility_matrix_rows_by_os
    ON factory_compatibility_matrix_rows (os, family)
  `;

  yield* sql`
    CREATE TABLE factory_deployment_provider_flags (
      family TEXT NOT NULL CHECK (
        family IN (
          'anthropic_claude_code',
          'openai_codex',
          'xai_grok_build',
          'meta_muse_code',
          'google_gemini'
        )
      ),
      scope_os TEXT NOT NULL CHECK (scope_os IN ('__all__', 'macos', 'linux', 'windows')),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      reason TEXT,
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (family, scope_os)
    ) WITHOUT ROWID
  `;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // S3-13: Persist qualification execution provenance ("loopback_mock" | "live_external")
  // defaulting fail-closed to 'loopback_mock' for any legacy rows.
  yield* sql`
    ALTER TABLE factory_provider_qualifications
    ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'loopback_mock'
    CHECK (execution_mode IN ('loopback_mock', 'live_external'))
  `;

  yield* sql`
    ALTER TABLE factory_compatibility_matrix_rows
    ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'loopback_mock'
    CHECK (execution_mode IN ('loopback_mock', 'live_external'))
  `;

  // S3-13: Enforce append-only qualification history ledger at the SQLite layer.
  yield* sql`
    CREATE TRIGGER factory_provider_qualifications_no_update
    BEFORE UPDATE ON factory_provider_qualifications
    BEGIN
      SELECT RAISE(ABORT, 'factory_provider_qualifications is append-only');
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_provider_qualifications_no_delete
    BEFORE DELETE ON factory_provider_qualifications
    BEGIN
      SELECT RAISE(ABORT, 'factory_provider_qualifications is append-only');
    END
  `;
});

const PROVIDER_QUAL_MIGRATIONS = {
  "1_ProviderQualification": migration0001,
  "2_QualificationProvenanceAndAppendOnly": migration0002,
};

const loader = Migrator.fromRecord(PROVIDER_QUAL_MIGRATIONS);

const LATEST_PROVIDER_QUAL_MIGRATION_ID = Math.max(
  ...Object.keys(PROVIDER_QUAL_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

/**
 * Read-only check for pending `factory_provider_qual_sql_migrations`.
 * Safe to invoke under `PRAGMA query_only = ON` without acquiring a write lock.
 */
export const hasPendingProviderQualMigrations = Effect.fn(
  "ProviderQualMigrations.hasPendingProviderQualMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${PROVIDER_QUAL_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_provider_qual_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_PROVIDER_QUAL_MIGRATION_ID;
});

/** Runs pending Milestone E Builder 3 provider-qualification migrations into `factory_provider_qual_sql_migrations`. */
export const runProviderQualMigrations = Effect.fn(
  "ProviderQualMigrations.runProviderQualMigrations",
)(function* () {
  if (!(yield* hasPendingProviderQualMigrations())) return [];
  return yield* run({ loader, table: PROVIDER_QUAL_MIGRATIONS_TABLE });
});
