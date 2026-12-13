import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

// Independent migration ledger for B2-2 & B2-3 verification artifacts, frozen criteria, and verdicts.
const MIGRATIONS_TABLE = "factory_evidence_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // § 3.7 verification artifacts: all 8 binding columns are NOT NULL with non-empty CHECK constraints.
  yield* sql`
    CREATE TABLE factory_evidence_artifacts (
      artifact_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(artifact_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      step_id TEXT NOT NULL CHECK (length(trim(step_id)) > 0),
      attempt_id TEXT NOT NULL CHECK (length(trim(attempt_id)) > 0),
      criterion_id TEXT NOT NULL CHECK (length(trim(criterion_id)) > 0),
      build_id TEXT NOT NULL CHECK (length(trim(build_id)) > 0),
      head_revision TEXT NOT NULL CHECK (length(trim(head_revision)) > 0),
      tool_call_id TEXT NOT NULL CHECK (length(trim(tool_call_id)) > 0),
      content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
      intent_revision INTEGER NOT NULL CHECK (intent_revision >= 0),
      viewers_json TEXT NOT NULL CHECK (
        length(trim(viewers_json)) > 0
        AND json_valid(viewers_json)
        AND json_type(viewers_json) = 'array'
        AND json_array_length(viewers_json) > 0
      ),
      kind TEXT NOT NULL CHECK (
        kind IN (
          'screenshot',
          'dom_snapshot',
          'console_log',
          'accessibility_tree',
          'network_trace',
          'crash_log',
          'other'
        )
      ),
      mime_type TEXT NOT NULL CHECK (length(trim(mime_type)) > 0),
      bytes INTEGER NOT NULL CHECK (bytes >= 0),
      rel_path TEXT NOT NULL CHECK (length(trim(rel_path)) > 0),
      recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0),
      invalidated_at_ms INTEGER,
      invalidated_by_command_id TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_evidence_artifacts_by_request
    ON factory_evidence_artifacts (request_id, intent_revision)
  `;
  yield* sql`
    CREATE INDEX factory_evidence_artifacts_by_criterion
    ON factory_evidence_artifacts (criterion_id, attempt_id)
  `;
  yield* sql`
    CREATE INDEX factory_evidence_artifacts_by_step
    ON factory_evidence_artifacts (request_id, step_id)
  `;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_evidence_criteria (
      criterion_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(criterion_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      intent_revision INTEGER NOT NULL CHECK (intent_revision >= 0),
      platform TEXT NOT NULL CHECK (platform IN ('web', 'ios')),
      title TEXT NOT NULL CHECK (length(trim(title)) > 0),
      expectation_text TEXT NOT NULL CHECK (length(trim(expectation_text)) > 0),
      text_sha256 TEXT NOT NULL CHECK (length(text_sha256) = 64),
      scope_step_ids_json TEXT NOT NULL CHECK (
        length(trim(scope_step_ids_json)) > 0
        AND json_valid(scope_step_ids_json)
        AND json_type(scope_step_ids_json) = 'array'
        AND json_array_length(scope_step_ids_json) > 0
      ),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_evidence_criteria_by_request
    ON factory_evidence_criteria (request_id, intent_revision)
  `;
  yield* sql`
    CREATE TABLE factory_evidence_verdicts (
      verdict_id TEXT NOT NULL UNIQUE CHECK (length(trim(verdict_id)) > 0),
      criterion_id TEXT NOT NULL CHECK (length(trim(criterion_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      attempt_id TEXT NOT NULL CHECK (length(trim(attempt_id)) > 0),
      intent_revision INTEGER NOT NULL CHECK (intent_revision >= 0),
      plugin_name TEXT NOT NULL CHECK (length(trim(plugin_name)) > 0),
      plugin_version TEXT NOT NULL CHECK (length(trim(plugin_version)) > 0),
      verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'fail', 'blocked', 'exception')),
      executed INTEGER NOT NULL CHECK (executed IN (0, 1)),
      expected_summary TEXT NOT NULL,
      observed_summary TEXT NOT NULL,
      blocked_cause TEXT,
      waiver_id TEXT,
      waiver_decision_id TEXT,
      waiver_intent_revision INTEGER,
      waiver_granted_by TEXT,
      waiver_rationale TEXT,
      waiver_alternatives_json TEXT,
      waiver_granted_at_ms INTEGER,
      artifact_ids_json TEXT NOT NULL CHECK (
        json_valid(artifact_ids_json)
        AND json_type(artifact_ids_json) = 'array'
      ),
      recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0),
      invalidated_at_ms INTEGER,
      invalidated_by_command_id TEXT,
      PRIMARY KEY (criterion_id, run_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_evidence_verdicts_by_run
    ON factory_evidence_verdicts (request_id, run_id)
  `;
});

const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_evidence_criteria_v3 (
      criterion_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(criterion_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      intent_revision INTEGER NOT NULL CHECK (intent_revision >= 0),
      platform TEXT NOT NULL CHECK (platform IN ('web', 'ios', 'android')),
      title TEXT NOT NULL CHECK (length(trim(title)) > 0),
      expectation_text TEXT NOT NULL CHECK (length(trim(expectation_text)) > 0),
      text_sha256 TEXT NOT NULL CHECK (length(text_sha256) = 64),
      scope_step_ids_json TEXT NOT NULL CHECK (
        length(trim(scope_step_ids_json)) > 0
        AND json_valid(scope_step_ids_json)
        AND json_type(scope_step_ids_json) = 'array'
        AND json_array_length(scope_step_ids_json) > 0
      ),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO factory_evidence_criteria_v3 (
      criterion_id, request_id, intent_revision, platform, title,
      expectation_text, text_sha256, scope_step_ids_json, created_at_ms
    )
    SELECT
      criterion_id, request_id, intent_revision, platform, title,
      expectation_text, text_sha256, scope_step_ids_json, created_at_ms
    FROM factory_evidence_criteria
  `;
  yield* sql`DROP TABLE factory_evidence_criteria`;
  yield* sql`ALTER TABLE factory_evidence_criteria_v3 RENAME TO factory_evidence_criteria`;
  yield* sql`
    CREATE INDEX factory_evidence_criteria_by_request
    ON factory_evidence_criteria (request_id, intent_revision)
  `;
});

const migration0004 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const existingVerdicts = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_evidence_verdicts'
  `;
  if (existingVerdicts.length === 0) return;

  yield* sql`
    CREATE TABLE factory_evidence_verdicts_v4 (
      verdict_id TEXT NOT NULL UNIQUE CHECK (length(trim(verdict_id)) > 0),
      criterion_id TEXT NOT NULL CHECK (length(trim(criterion_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      attempt_id TEXT NOT NULL CHECK (length(trim(attempt_id)) > 0),
      intent_revision INTEGER NOT NULL CHECK (intent_revision >= 0),
      head_revision TEXT,
      build_id TEXT,
      generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
      plugin_name TEXT NOT NULL CHECK (length(trim(plugin_name)) > 0),
      plugin_version TEXT NOT NULL CHECK (length(trim(plugin_version)) > 0),
      verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'fail', 'blocked', 'exception')),
      executed INTEGER NOT NULL CHECK (executed IN (0, 1)),
      expected_summary TEXT NOT NULL,
      observed_summary TEXT NOT NULL,
      blocked_cause TEXT,
      waiver_id TEXT,
      waiver_decision_id TEXT,
      waiver_intent_revision INTEGER,
      waiver_granted_by TEXT,
      waiver_rationale TEXT,
      waiver_alternatives_json TEXT,
      waiver_granted_at_ms INTEGER,
      artifact_ids_json TEXT NOT NULL CHECK (
        json_valid(artifact_ids_json)
        AND json_type(artifact_ids_json) = 'array'
      ),
      recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0),
      invalidated_at_ms INTEGER,
      invalidated_by_command_id TEXT,
      PRIMARY KEY (criterion_id, run_id, generation)
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO factory_evidence_verdicts_v4 (
      verdict_id, criterion_id, request_id, run_id, attempt_id, intent_revision,
      head_revision, build_id, generation,
      plugin_name, plugin_version, verdict, executed, expected_summary, observed_summary,
      blocked_cause, waiver_id, waiver_decision_id, waiver_intent_revision,
      waiver_granted_by, waiver_rationale, waiver_alternatives_json, waiver_granted_at_ms,
      artifact_ids_json, recorded_at_ms, invalidated_at_ms, invalidated_by_command_id
    )
    SELECT
      verdict_id, criterion_id, request_id, run_id, attempt_id, intent_revision,
      NULL, NULL, 1,
      plugin_name, plugin_version, verdict, executed, expected_summary, observed_summary,
      blocked_cause, waiver_id, waiver_decision_id, waiver_intent_revision,
      waiver_granted_by, waiver_rationale, waiver_alternatives_json, waiver_granted_at_ms,
      artifact_ids_json, recorded_at_ms, invalidated_at_ms, invalidated_by_command_id
    FROM factory_evidence_verdicts
  `;
  yield* sql`DROP TABLE factory_evidence_verdicts`;
  yield* sql`ALTER TABLE factory_evidence_verdicts_v4 RENAME TO factory_evidence_verdicts`;
  yield* sql`
    CREATE INDEX factory_evidence_verdicts_by_run
    ON factory_evidence_verdicts (request_id, run_id)
  `;
  yield* sql`
    CREATE INDEX factory_evidence_verdicts_by_criterion_run_gen
    ON factory_evidence_verdicts (criterion_id, run_id, generation DESC)
  `;
});

// Only rows a verifier plugin recorded carry the project member snapshot; any other list was chosen.
const migration0005 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const existingArtifacts = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_evidence_artifacts'
  `;
  if (existingArtifacts.length === 0) return;
  yield* sql`ALTER TABLE factory_evidence_artifacts ADD COLUMN restricted_viewers_json TEXT`;
  const hex16 = "[0-9a-f]".repeat(16);
  yield* sql`
    UPDATE factory_evidence_artifacts SET restricted_viewers_json = viewers_json
    WHERE NOT (
      tool_call_id GLOB ${`web-verifier:${hex16}`}
      OR tool_call_id GLOB ${`ios-verifier:${hex16}`}
      OR tool_call_id GLOB ${`android-verifier:${hex16}`}
    )
  `;
});

const EVIDENCE_MIGRATIONS = {
  "1_FactoryEvidenceArtifacts": migration0001,
  "2_FactoryEvidenceVerdicts": migration0002,
  "3_AndroidCriteriaPlatform": migration0003,
  "4_VerdictBuildHeadBinding": migration0004,
  "5_ArtifactRestrictedViewers": migration0005,
};

const loader = Migrator.fromRecord(EVIDENCE_MIGRATIONS);

const LATEST_EVIDENCE_MIGRATION_ID = Math.max(
  ...Object.keys(EVIDENCE_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingFactoryEvidenceMigrations = Effect.fn("hasPendingFactoryEvidenceMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}
  `;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_evidence_sql_migrations
  `;
    return (latest?.id ?? 0) < LATEST_EVIDENCE_MIGRATION_ID;
  },
);

export const runFactoryEvidenceMigrations = Effect.fn("runFactoryEvidenceMigrations")(function* () {
  if (!(yield* hasPendingFactoryEvidenceMigrations())) return [];
  return yield* run({ loader, table: MIGRATIONS_TABLE });
});
