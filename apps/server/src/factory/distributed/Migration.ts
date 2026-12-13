import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const distributedMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rowId = sql.onDialectOrElse({
    pg: () => sql`rowid BIGSERIAL UNIQUE,`,
    orElse: () => sql``,
  });
  yield* sql`CREATE TABLE factory_distributed_jobs (
    ${rowId}
    job_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL, request_id TEXT NOT NULL, run_id TEXT NOT NULL, step_id TEXT NOT NULL,
    action_id TEXT NOT NULL, content_sha256 TEXT NOT NULL, revision TEXT NOT NULL,
    capability TEXT NOT NULL, version BIGINT NOT NULL, timeout_ms INTEGER NOT NULL CHECK(timeout_ms > 0),
    state TEXT NOT NULL CHECK(state IN ('queued','running','passed','failed','cancelled','indeterminate')),
    worker_id TEXT, lease_digest TEXT, lease_until_ms BIGINT, deadline_ms BIGINT NOT NULL,
    ok INTEGER, exit_code INTEGER, output_sha256 TEXT,
    created_at_ms BIGINT NOT NULL, updated_at_ms BIGINT NOT NULL,
    UNIQUE(project_id, request_id, run_id, step_id),
    CHECK(state != 'running' OR (worker_id IS NOT NULL AND lease_digest IS NOT NULL
      AND lease_until_ms IS NOT NULL AND deadline_ms IS NOT NULL AND lease_until_ms <= deadline_ms)),
    CHECK((state IN ('passed','failed')) = (ok IS NOT NULL AND output_sha256 IS NOT NULL))
  )`;
  yield* sql`CREATE INDEX factory_distributed_queue ON factory_distributed_jobs(deadline_ms,created_at_ms)
    WHERE state = 'queued'`;
  yield* sql`CREATE INDEX factory_distributed_leases ON factory_distributed_jobs(lease_until_ms)
    WHERE state = 'running'`;
  yield* sql`CREATE INDEX factory_distributed_project ON factory_distributed_jobs(project_id, created_at_ms)`;
});
