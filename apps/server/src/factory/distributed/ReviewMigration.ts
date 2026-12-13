import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const reviewMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Public status queries read only factory_distributed_jobs.
  yield* sql`CREATE TABLE factory_distributed_reviews (
    job_id TEXT PRIMARY KEY NOT NULL REFERENCES factory_distributed_jobs(job_id) ON DELETE CASCADE,
    input_digest TEXT NOT NULL,
    input_json TEXT,
    result_json TEXT
  )`;
  // An expired, cancelled or completed review cannot be reclaimed. Retain only
  // its input commitment for idempotent enqueue and any result for metering.
  if (sql.onDialectOrElse({ pg: () => true, orElse: () => false })) {
    yield* sql`CREATE FUNCTION factory_clear_review_input() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE factory_distributed_reviews SET input_json=NULL WHERE job_id=NEW.job_id;
        RETURN NEW;
      END;
    $$`;
    yield* sql`CREATE TRIGGER factory_distributed_review_settled
      AFTER UPDATE OF state ON factory_distributed_jobs FOR EACH ROW
      WHEN (NEW.action_id IN ('review.codex','build.codex') AND NEW.state NOT IN ('queued','running'))
      EXECUTE FUNCTION factory_clear_review_input()`;
    return;
  }
  yield* sql`CREATE TRIGGER factory_distributed_review_settled
    AFTER UPDATE OF state ON factory_distributed_jobs
    WHEN NEW.action_id='review.codex' AND NEW.state NOT IN ('queued','running')
    BEGIN
      UPDATE factory_distributed_reviews SET input_json=NULL WHERE job_id=NEW.job_id;
    END`;
});
