import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The snapshot payload has the same lifetime as a leaseable job. The digest
// survives completion so a replay can verify the original input.
export const distributedEventsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pg = sql.onDialectOrElse({ pg: () => true, orElse: () => false });
  if (pg) yield* sql`LOCK TABLE factory_distributed_jobs IN SHARE ROW EXCLUSIVE MODE`;
  yield* sql`CREATE TABLE factory_distributed_snapshots (
    job_id TEXT PRIMARY KEY NOT NULL REFERENCES factory_distributed_jobs(job_id) ON DELETE CASCADE,
    pack ${sql.literal(pg ? "BYTEA" : "BLOB")}, pack_sha256 TEXT NOT NULL,
    object_scope TEXT, pack_bytes INTEGER CHECK(pack_bytes BETWEEN 1 AND 16777216),
    CHECK(object_scope IS NULL OR (pack IS NULL AND pack_bytes IS NOT NULL))
  )`;
  yield* sql`CREATE TABLE factory_distributed_events (
    project_id TEXT NOT NULL, cursor BIGINT NOT NULL CHECK(cursor BETWEEN 1 AND 9007199254740991),
    job_id TEXT NOT NULL, state TEXT NOT NULL, at_ms BIGINT NOT NULL,
    PRIMARY KEY(project_id,cursor)
  )`;
  yield* sql`CREATE TABLE factory_distributed_subscriptions (
    project_id TEXT NOT NULL,
    consumer_id TEXT NOT NULL CHECK(length(consumer_id) BETWEEN 1 AND 128),
    cursor BIGINT NOT NULL CHECK(cursor BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY(project_id,consumer_id),
    FOREIGN KEY(project_id,cursor) REFERENCES factory_distributed_events(project_id,cursor)
  )`;
  yield* sql`CREATE INDEX factory_distributed_event_projects
    ON factory_distributed_events(project_id) WHERE cursor=1`;
  // Seed the most recent known state, without fabricating transitions for old jobs.
  yield* sql`INSERT INTO factory_distributed_events(project_id,cursor,job_id,state,at_ms)
    SELECT project_id,ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY updated_at_ms,job_id),
           job_id,state,updated_at_ms FROM factory_distributed_jobs`;

  if (pg) {
    // A sequence can advance past an uncommitted insert. Serialize writers for
    // each project until commit so a reader's cursor cannot skip a later commit.
    yield* sql`CREATE TABLE factory_distributed_event_cursors (
      project_id TEXT PRIMARY KEY, last_cursor BIGINT NOT NULL
    )`;
    yield* sql`INSERT INTO factory_distributed_event_cursors(project_id,last_cursor)
      SELECT project_id,MAX(cursor) FROM factory_distributed_events GROUP BY project_id`;
    yield* sql`CREATE FUNCTION factory_record_distributed_event() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE next_cursor BIGINT;
      BEGIN
        IF TG_OP='UPDATE' AND NEW.state=OLD.state THEN RETURN NEW; END IF;
        INSERT INTO factory_distributed_event_cursors(project_id,last_cursor)
          VALUES(NEW.project_id,1)
          ON CONFLICT(project_id) DO UPDATE SET last_cursor=factory_distributed_event_cursors.last_cursor+1
          RETURNING last_cursor INTO next_cursor;
        INSERT INTO factory_distributed_events(project_id,cursor,job_id,state,at_ms)
          VALUES(NEW.project_id,next_cursor,NEW.job_id,NEW.state,NEW.updated_at_ms);
        IF NEW.state NOT IN ('queued','running') THEN
          UPDATE factory_distributed_snapshots SET pack=NULL WHERE job_id=NEW.job_id;
        END IF;
        RETURN NEW;
      END;
    $$`;
    yield* sql`CREATE TRIGGER factory_distributed_state_event
      AFTER INSERT OR UPDATE OF state ON factory_distributed_jobs
      FOR EACH ROW EXECUTE FUNCTION factory_record_distributed_event()`;
    return;
  }

  // SQLite already serializes writers. The composite primary key supplies the
  // latest project cursor without a second mutable counter.
  const append =
    sql.literal(`INSERT INTO factory_distributed_events(project_id,cursor,job_id,state,at_ms)
    VALUES(NEW.project_id,1+COALESCE((SELECT MAX(cursor) FROM factory_distributed_events
      WHERE project_id=NEW.project_id),0),NEW.job_id,NEW.state,NEW.updated_at_ms)`);
  yield* sql`CREATE TRIGGER factory_distributed_insert_event
    AFTER INSERT ON factory_distributed_jobs BEGIN ${append}; END`;
  yield* sql`CREATE TRIGGER factory_distributed_state_event
    AFTER UPDATE OF state ON factory_distributed_jobs WHEN OLD.state<>NEW.state
    BEGIN ${append}; END`;
  yield* sql`CREATE TRIGGER factory_distributed_snapshot_settled
    AFTER UPDATE OF state ON factory_distributed_jobs WHEN NEW.state NOT IN ('queued','running')
    BEGIN
      UPDATE factory_distributed_snapshots SET pack=NULL WHERE job_id=NEW.job_id;
      UPDATE factory_distributed_reviews SET input_json=NULL
        WHERE NEW.action_id='build.codex' AND job_id=NEW.job_id;
    END`;
});
