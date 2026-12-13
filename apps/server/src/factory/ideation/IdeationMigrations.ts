import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/** Independent SQLite migration ledger for Phase 3 PM Ideation, YOLO/YEET & Screenshot Annotations. */
export const FACTORY_IDEATION_MIGRATIONS_TABLE = "factory_ideation_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_ideation_sessions (
      session_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(session_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      request_id TEXT NOT NULL UNIQUE CHECK (length(trim(request_id)) > 0),
      owner_actor_id TEXT NOT NULL DEFAULT 'owner' CHECK (length(trim(owner_actor_id)) > 0),
      stage TEXT NOT NULL CHECK (
        stage IN (
          'discuss',
          'feasibility',
          'plan',
          'draft',
          'spec_review',
          'revise',
          'ready_for_build'
        )
      ),
      current_version INTEGER NOT NULL DEFAULT 0 CHECK (current_version >= 0),
      intent_revision INTEGER NOT NULL DEFAULT 0 CHECK (intent_revision >= 0),
      short_path_offered_version INTEGER CHECK (
        short_path_offered_version IS NULL OR short_path_offered_version >= 1
      ),
      short_path_reason TEXT,
      short_path_selected INTEGER NOT NULL DEFAULT 0 CHECK (short_path_selected IN (0, 1)),
      yolo_enabled INTEGER NOT NULL DEFAULT 0 CHECK (yolo_enabled IN (0, 1)),
      yeet_enabled INTEGER NOT NULL DEFAULT 0 CHECK (yeet_enabled IN (0, 1)),
      yolo_built INTEGER NOT NULL DEFAULT 0 CHECK (yolo_built IN (0, 1)),
      yeet_built INTEGER NOT NULL DEFAULT 0 CHECK (yeet_built IN (0, 1)),
      yolo_sensitive_json TEXT NOT NULL DEFAULT '[]' CHECK (
        json_valid(yolo_sensitive_json) AND json_type(yolo_sensitive_json) = 'array'
      ),
      owner_wait_started_at_ms INTEGER CHECK (
        owner_wait_started_at_ms IS NULL OR owner_wait_started_at_ms >= 0
      ),
      update_wait_started_at_ms INTEGER CHECK (
        update_wait_started_at_ms IS NULL OR update_wait_started_at_ms >= 0
      ),
      approved_draft_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (
        json_valid(approved_draft_ids_json) AND json_type(approved_draft_ids_json) = 'array'
      ),
      frozen_criteria_json TEXT CHECK (
        frozen_criteria_json IS NULL OR (
          json_valid(frozen_criteria_json) AND json_type(frozen_criteria_json) = 'array'
        )
      ),
      frozen_criteria_sha256 TEXT CHECK (
        frozen_criteria_sha256 IS NULL OR length(frozen_criteria_sha256) = 64
      ),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_ideation_sessions_by_project
    ON factory_ideation_sessions (project_id, updated_at_ms DESC)
  `;

  yield* sql`
    CREATE TABLE factory_ideation_questions (
      question_id TEXT NOT NULL CHECK (length(trim(question_id)) > 0),
      session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0),
      stage TEXT NOT NULL CHECK (
        stage IN (
          'discuss',
          'feasibility',
          'plan',
          'draft',
          'spec_review',
          'revise',
          'ready_for_build'
        )
      ),
      text TEXT NOT NULL CHECK (length(trim(text)) > 0),
      audience TEXT NOT NULL CHECK (audience IN ('product', 'engineer')),
      owner_decides INTEGER NOT NULL DEFAULT 1 CHECK (owner_decides IN (0, 1)),
      is_setup INTEGER NOT NULL DEFAULT 0 CHECK (is_setup IN (0, 1)),
      recommended TEXT,
      options_json TEXT NOT NULL DEFAULT '[]' CHECK (
        json_valid(options_json) AND json_type(options_json) = 'array'
      ),
      why_it_matters TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'overridden')),
      answer_text TEXT,
      answered_by TEXT,
      answered_role TEXT,
      answered_by_mode TEXT CHECK (
        answered_by_mode IS NULL
        OR answered_by_mode IN ('yolo', 'yeet', 'routine', 'wait', 'carry')
      ),
      answer_seq INTEGER NOT NULL DEFAULT 0 CHECK (answer_seq >= 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (session_id, question_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_ideation_questions_by_session_status
    ON factory_ideation_questions (session_id, status, audience)
  `;

  yield* sql`
    CREATE TABLE factory_ideation_versions (
      version_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(version_id)) > 0),
      session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0),
      stage TEXT NOT NULL CHECK (
        stage IN (
          'discuss',
          'feasibility',
          'plan',
          'draft',
          'spec_review',
          'revise',
          'ready_for_build'
        )
      ),
      version_number INTEGER NOT NULL CHECK (version_number >= 1),
      content_json TEXT NOT NULL CHECK (json_valid(content_json)),
      content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
      accepted_by TEXT,
      accepted_at_ms INTEGER CHECK (accepted_at_ms IS NULL OR accepted_at_ms >= 0),
      revision_reason TEXT,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE UNIQUE INDEX factory_ideation_versions_by_session_stage_num
    ON factory_ideation_versions (session_id, stage, version_number)
  `;

  yield* sql`
    CREATE TABLE factory_ideation_engineer_notes (
      note_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(note_id)) > 0),
      session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0),
      text TEXT NOT NULL CHECK (length(trim(text)) > 0),
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted')),
      accepted_by TEXT,
      accepted_by_mode TEXT,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      accepted_at_ms INTEGER CHECK (accepted_at_ms IS NULL OR accepted_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_ideation_engineer_notes_by_session
    ON factory_ideation_engineer_notes (session_id, status)
  `;

  yield* sql`
    CREATE TABLE factory_screenshot_annotations (
      annotation_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(annotation_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      artifact_id TEXT NOT NULL CHECK (length(trim(artifact_id)) > 0),
      artifact_sha256 TEXT NOT NULL CHECK (length(artifact_sha256) = 64),
      head_sha TEXT NOT NULL CHECK (length(trim(head_sha)) > 0),
      build_id TEXT NOT NULL CHECK (length(trim(build_id)) > 0),
      criterion_id TEXT NOT NULL CHECK (length(trim(criterion_id)) > 0),
      intent_revision INTEGER NOT NULL CHECK (intent_revision >= 0),
      author_id TEXT NOT NULL CHECK (length(trim(author_id)) > 0),
      submission_id TEXT NOT NULL UNIQUE CHECK (length(trim(submission_id)) > 0),
      marks_json TEXT NOT NULL CHECK (
        json_valid(marks_json) AND json_type(marks_json) = 'array'
      ),
      dispositions_json TEXT NOT NULL DEFAULT '[]' CHECK (
        json_valid(dispositions_json) AND json_type(dispositions_json) = 'array'
      ),
      note TEXT NOT NULL DEFAULT '',
      historical INTEGER NOT NULL DEFAULT 0 CHECK (historical IN (0, 1)),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_screenshot_annotations_by_request
    ON factory_screenshot_annotations (project_id, request_id, intent_revision DESC, created_at_ms DESC)
  `;

  yield* sql`
    CREATE INDEX factory_screenshot_annotations_by_artifact
    ON factory_screenshot_annotations (artifact_id, created_at_ms DESC)
  `;
});

// One row per metered recipe round, keyed by the client's round key so a resend never re-records.
const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_ideation_rounds (
      session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0),
      round_key TEXT NOT NULL CHECK (length(trim(round_key)) > 0),
      stage TEXT NOT NULL CHECK (length(trim(stage)) > 0),
      node_id TEXT NOT NULL CHECK (length(trim(node_id)) > 0),
      status TEXT NOT NULL CHECK (
        status IN ('running', 'recorded', 'escalated', 'malformed', 'failed')
      ),
      brief TEXT,
      revision_reason TEXT,
      correlation_id TEXT,
      dispatch_id TEXT,
      repair_dispatch_id TEXT,
      version_number INTEGER CHECK (version_number IS NULL OR version_number > 0),
      turns_used INTEGER NOT NULL DEFAULT 0 CHECK (turns_used >= 0),
      cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
      errors_json TEXT NOT NULL DEFAULT '[]',
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (session_id, round_key)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE UNIQUE INDEX factory_ideation_rounds_one_running
    ON factory_ideation_rounds (session_id) WHERE status = 'running'
  `;
});

// A resent round must reach the dispatcher with the exact prompt of its first attempt.
const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_ideation_rounds ADD COLUMN prompt TEXT`;
});

const IDEATION_MIGRATIONS = {
  "1_FactoryIdeationSchema": migration0001,
  "2_FactoryIdeationRounds": migration0002,
  "3_FactoryIdeationRoundPrompt": migration0003,
};

const loader = Migrator.fromRecord(IDEATION_MIGRATIONS);

const LATEST_IDEATION_MIGRATION_ID = Math.max(
  ...Object.keys(IDEATION_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingFactoryIdeationMigrations = Effect.fn("hasPendingFactoryIdeationMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FACTORY_IDEATION_MIGRATIONS_TABLE}
    `;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
      SELECT MAX(migration_id) AS id FROM factory_ideation_sql_migrations
    `;
    return (latest?.id ?? 0) < LATEST_IDEATION_MIGRATION_ID;
  },
);

export const runFactoryIdeationMigrations = Effect.fn("runFactoryIdeationMigrations")(function* () {
  if (!(yield* hasPendingFactoryIdeationMigrations())) return [];
  return yield* run({ loader, table: FACTORY_IDEATION_MIGRATIONS_TABLE });
});
