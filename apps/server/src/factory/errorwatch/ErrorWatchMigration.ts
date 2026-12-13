import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Error watch (M7-1). An event row is the durable key that makes a vendor replay a no-op; a link
 * row is one (incident, release) pair and carries its blame, proposal and recurrence.
 */
export const errorWatchMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_error_watch_events (
      project_id TEXT NOT NULL,
      source TEXT NOT NULL,
      event_key TEXT NOT NULL,
      incident_key TEXT NOT NULL,
      release TEXT,
      environment TEXT,
      frames_json TEXT NOT NULL,
      observed_at_ms INTEGER NOT NULL,
      received_at_ms INTEGER NOT NULL,
      PRIMARY KEY (project_id, source, event_key)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_error_watch_events_by_incident
    ON factory_error_watch_events (project_id, source, incident_key, observed_at_ms)
  `;
  yield* sql`
    CREATE TABLE factory_error_watch_links (
      project_id TEXT NOT NULL,
      source TEXT NOT NULL,
      incident_key TEXT NOT NULL,
      release TEXT NOT NULL,
      first_event_key TEXT NOT NULL,
      event_count INTEGER NOT NULL CHECK (event_count >= 1),
      first_seen_at_ms INTEGER NOT NULL,
      last_seen_at_ms INTEGER NOT NULL,
      blame_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (blame_status IN ('pending', 'assigned', 'unassigned')),
      blame_reason TEXT,
      correlation_id TEXT,
      merge_commit_sha TEXT,
      confidence_json TEXT,
      owner_actor_id TEXT,
      proposal_kind TEXT CHECK (proposal_kind IS NULL OR proposal_kind IN ('fix', 'revert')),
      proposal_status TEXT CHECK (
        proposal_status IS NULL OR proposal_status IN ('proposed', 'accepted', 'declined')
      ),
      proposal_json TEXT,
      revert_id TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (project_id, source, incident_key, release),
      CHECK (blame_status <> 'assigned' OR (correlation_id IS NOT NULL AND confidence_json IS NOT NULL)),
      CHECK (blame_status <> 'unassigned' OR blame_reason IS NOT NULL)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_error_watch_links_by_correlation
    ON factory_error_watch_links (correlation_id) WHERE correlation_id IS NOT NULL
  `;
  yield* sql`
    CREATE TABLE factory_error_watch_incidents (
      project_id TEXT NOT NULL,
      source TEXT NOT NULL,
      incident_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
      resolved_at_ms INTEGER,
      resolved_event_key TEXT,
      recurrence_count INTEGER NOT NULL DEFAULT 0 CHECK (recurrence_count >= 0),
      last_recurred_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (project_id, source, incident_key),
      CHECK (status <> 'resolved' OR resolved_at_ms IS NOT NULL)
    ) WITHOUT ROWID
  `;
});
