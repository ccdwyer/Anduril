import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Own ledger for builder lessons. Lessons live apart from operator decisions (`memory/`): a lesson
 * is learned from runs and needs owner approval; a decision is written by a person.
 */
const LESSON_MIGRATIONS_TABLE = "factory_lesson_sql_migrations";

const migration0001Lessons = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_lesson_observations (
      observation_id TEXT PRIMARY KEY CHECK (length(trim(observation_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('verifier_failure', 'review_correction')),
      signature TEXT NOT NULL CHECK (length(trim(signature)) > 0),
      text TEXT NOT NULL CHECK (length(trim(text)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      failing_run_id TEXT NOT NULL CHECK (length(trim(failing_run_id)) > 0),
      failing_head_sha TEXT NOT NULL CHECK (length(trim(failing_head_sha)) > 0),
      corrective_head_sha TEXT NOT NULL CHECK (length(trim(corrective_head_sha)) > 0),
      passing_run_id TEXT NOT NULL CHECK (length(trim(passing_run_id)) > 0),
      observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms >= 0)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_lesson_observations_by_project
    ON factory_lesson_observations (project_id, observed_at_ms)
  `;

  yield* sql`
    CREATE TABLE factory_lessons (
      lesson_id TEXT PRIMARY KEY CHECK (length(trim(lesson_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      signature TEXT NOT NULL CHECK (length(trim(signature)) > 0),
      text TEXT NOT NULL CHECK (length(trim(text)) > 0),
      status TEXT NOT NULL CHECK (
        status IN ('proposed', 'approved', 'rejected', 'flagged', 'withdrawn')
      ),
      proposal_id TEXT NOT NULL CHECK (length(trim(proposal_id)) > 0),
      evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
      created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      decided_by TEXT,
      decided_at_ms INTEGER,
      decision_note TEXT,
      flagged_reason TEXT,
      flagged_at_ms INTEGER
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_lessons_by_project_status
    ON factory_lessons (project_id, status, decided_at_ms DESC)
  `;
});

// Which runs were shown which lesson, so a returning failure is judged only on runs that saw it.
const migration0002LessonDeliveries = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_lesson_deliveries (
      lesson_id TEXT NOT NULL CHECK (length(trim(lesson_id)) > 0),
      run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      delivered_at_ms INTEGER NOT NULL CHECK (delivered_at_ms >= 0),
      PRIMARY KEY (lesson_id, run_id)
    ) WITHOUT ROWID
  `;
});

const LESSON_MIGRATIONS = {
  "1_Lessons": migration0001Lessons,
  "2_LessonDeliveries": migration0002LessonDeliveries,
};

const loader = Migrator.fromRecord(LESSON_MIGRATIONS);
const LATEST_LESSON_MIGRATION_ID = Math.max(
  ...Object.keys(LESSON_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);
const run = Migrator.make({});

export const hasPendingLessonMigrations = Effect.fn("LessonMigrations.hasPending")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${LESSON_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_lesson_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_LESSON_MIGRATION_ID;
});

export const runLessonMigrations = Effect.fn("LessonMigrations.run")(function* () {
  if (!(yield* hasPendingLessonMigrations())) return [];
  return yield* run({ loader, table: LESSON_MIGRATIONS_TABLE });
});
