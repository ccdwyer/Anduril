import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent SQLite migration ledger for C2-3 / C2-6 / C2-8 intake work items,
 * durable cursors, transactional outbox, and verified webhook receipts.
 * `hasPendingIntakeMigrations` stays strictly read-only so `PRAGMA query_only = ON` never locks.
 */
const MIGRATIONS_TABLE = "factory_intake_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_work_items (
      work_item_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(work_item_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      source TEXT NOT NULL CHECK (length(trim(source)) > 0),
      incident_key TEXT NOT NULL CHECK (length(trim(incident_key)) > 0),
      occurrence_key TEXT NOT NULL CHECK (length(trim(occurrence_key)) > 0),
      trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('first_seen', 'reopened', 'manual')),
      idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) > 0),
      redacted_summary TEXT NOT NULL CHECK (length(redacted_summary) <= 2048),
      source_record_url TEXT,
      payload_digest_sha256 TEXT NOT NULL CHECK (length(payload_digest_sha256) = 64),
      redacted_field_count INTEGER NOT NULL CHECK (redacted_field_count >= 0),
      vendor_event_id TEXT,
      severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
      first_seen_at_ms INTEGER NOT NULL CHECK (first_seen_at_ms >= 0),
      last_seen_at_ms INTEGER NOT NULL CHECK (last_seen_at_ms >= 0),
      occurrence_count INTEGER NOT NULL CHECK (occurrence_count >= 1),
      workflow_run_id TEXT,
      request_id TEXT,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      UNIQUE (project_id, source, incident_key, occurrence_key),
      UNIQUE (idempotency_key)
    )
  `;
  yield* sql`
    CREATE INDEX factory_work_items_by_project_updated
    ON factory_work_items (project_id, updated_at_ms DESC, work_item_id ASC)
  `;
  yield* sql`
    CREATE INDEX factory_work_items_by_project_source_severity
    ON factory_work_items (project_id, source, severity)
  `;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Keyed by (project_id, plugin_name); cursor_token is preserved when a plugin is disabled.
  yield* sql`
    CREATE TABLE factory_intake_cursors (
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      plugin_name TEXT NOT NULL CHECK (length(trim(plugin_name)) > 0),
      cursor_token TEXT,
      last_polled_at_ms INTEGER CHECK (last_polled_at_ms IS NULL OR last_polled_at_ms >= 0),
      rate_limit_reset_at_ms INTEGER CHECK (
        rate_limit_reset_at_ms IS NULL OR rate_limit_reset_at_ms >= 0
      ),
      backoff_attempt INTEGER NOT NULL DEFAULT 0 CHECK (backoff_attempt >= 0),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (project_id, plugin_name)
    ) WITHOUT ROWID
  `;
});

const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_intake_outbox (
      outbox_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(outbox_id)) > 0),
      work_item_id TEXT NOT NULL CHECK (length(trim(work_item_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) > 0),
      workflow_name TEXT NOT NULL CHECK (length(trim(workflow_name)) > 0),
      workflow_version INTEGER NOT NULL CHECK (workflow_version >= 1),
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'dispatched', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      claimed_at_ms INTEGER CHECK (claimed_at_ms IS NULL OR claimed_at_ms >= 0),
      dispatched_run_id TEXT,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      UNIQUE (idempotency_key)
    )
  `;
  yield* sql`
    CREATE INDEX factory_intake_outbox_by_status_created
    ON factory_intake_outbox (status, created_at_ms ASC, outbox_id ASC)
  `;
});

const migration0004 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_intake_webhook_receipts (
      receipt_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(receipt_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      plugin_name TEXT NOT NULL CHECK (length(trim(plugin_name)) > 0),
      delivery_id TEXT,
      payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
      verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
      work_item_ids_json TEXT NOT NULL CHECK (
        json_valid(work_item_ids_json)
        AND json_type(work_item_ids_json) = 'array'
      ),
      received_at_ms INTEGER NOT NULL CHECK (received_at_ms >= 0)
    )
  `;
  yield* sql`
    CREATE INDEX factory_intake_webhook_receipts_by_project_plugin
    ON factory_intake_webhook_receipts (project_id, plugin_name, received_at_ms DESC)
  `;
});

const migration0005 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // S2-24: Include trigger_kind in the work-item dedup tuple so same occurrenceKey with
  // distinct trigger_kind (e.g. first_seen vs reopened) produces distinct work items.
  yield* sql`
    CREATE TABLE factory_work_items_v2 (
      work_item_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(work_item_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      source TEXT NOT NULL CHECK (length(trim(source)) > 0),
      incident_key TEXT NOT NULL CHECK (length(trim(incident_key)) > 0),
      occurrence_key TEXT NOT NULL CHECK (length(trim(occurrence_key)) > 0),
      trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('first_seen', 'reopened', 'manual')),
      idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) > 0),
      redacted_summary TEXT NOT NULL CHECK (length(redacted_summary) <= 2048),
      source_record_url TEXT,
      payload_digest_sha256 TEXT NOT NULL CHECK (length(payload_digest_sha256) = 64),
      redacted_field_count INTEGER NOT NULL CHECK (redacted_field_count >= 0),
      vendor_event_id TEXT,
      severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
      first_seen_at_ms INTEGER NOT NULL CHECK (first_seen_at_ms >= 0),
      last_seen_at_ms INTEGER NOT NULL CHECK (last_seen_at_ms >= 0),
      occurrence_count INTEGER NOT NULL CHECK (occurrence_count >= 1),
      workflow_run_id TEXT,
      request_id TEXT,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      UNIQUE (project_id, source, incident_key, occurrence_key, trigger_kind),
      UNIQUE (idempotency_key)
    )
  `;

  yield* sql`
    INSERT INTO factory_work_items_v2 (
      work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
      idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
      redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
      occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms
    )
    SELECT
      work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
      idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
      redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
      occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms
    FROM factory_work_items
  `;

  yield* sql`DROP TABLE factory_work_items`;
  yield* sql`ALTER TABLE factory_work_items_v2 RENAME TO factory_work_items`;

  yield* sql`
    CREATE INDEX factory_work_items_by_project_updated
    ON factory_work_items (project_id, updated_at_ms DESC, work_item_id ASC)
  `;
  yield* sql`
    CREATE INDEX factory_work_items_by_project_source_severity
    ON factory_work_items (project_id, source, severity)
  `;

  // S2-23: Deduplicate verified webhook deliveries by (project_id, plugin_name, delivery_id).
  yield* sql`
    CREATE UNIQUE INDEX factory_intake_webhook_receipts_delivery_uniq
    ON factory_intake_webhook_receipts (project_id, plugin_name, delivery_id)
    WHERE delivery_id IS NOT NULL
  `;
});

const INTAKE_MIGRATIONS = {
  "1_FactoryIntakeWorkItems": migration0001,
  "2_FactoryIntakeCursors": migration0002,
  "3_FactoryIntakeOutbox": migration0003,
  "4_FactoryIntakeWebhooks": migration0004,
  "5_FactoryIntakeDedupAndDeliveryReceipts": migration0005,
  "6_QueuedBuildSettlement": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE factory_intake_settlements (
      outbox_id TEXT NOT NULL REFERENCES factory_intake_outbox(outbox_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL CHECK (revision > 0),
      action TEXT NOT NULL CHECK (action IN ('settle','reopen')),
      actor_id TEXT NOT NULL,
      at_ms INTEGER NOT NULL,
      PRIMARY KEY (outbox_id, revision)
    ) WITHOUT ROWID`;
  }),
  "7_IntakeOutboxStartError": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_intake_outbox ADD COLUMN last_error TEXT`;
  }),
  // A retried settle or reopen whose reply was lost is recognized by its mutation.
  "8_SettlementMutationAndReason": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_intake_settlements ADD COLUMN mutation_id TEXT`;
    yield* sql`ALTER TABLE factory_intake_settlements ADD COLUMN reason TEXT`;
    yield* sql`CREATE UNIQUE INDEX factory_intake_settlement_mutation
      ON factory_intake_settlements(outbox_id, mutation_id) WHERE mutation_id IS NOT NULL`;
  }),
  // A settle that ends its request's deferral records which one, on the settle itself.
  "9_SettlementEndedDeferral": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_intake_settlements ADD COLUMN ended_deferral_json TEXT`;
  }),
  // A bug ticket's fix must prove itself on the base commit (verification/BugfixProof.ts).
  "10_WorkItemTicketKind": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_work_items
      ADD COLUMN ticket_kind TEXT CHECK (ticket_kind IS NULL OR ticket_kind = 'bug')`;
  }),
  // An owner may also say a ticket is not a bug. SQLite cannot widen a CHECK in place, so the
  // column is copied into a new one that keeps every existing 'bug' marker.
  "11_WorkItemKindOverride": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE factory_work_items ADD COLUMN ticket_kind_next TEXT
      CHECK (ticket_kind_next IS NULL OR ticket_kind_next IN ('bug', 'not_bug'))`;
    yield* sql`UPDATE factory_work_items SET ticket_kind_next = ticket_kind`;
    yield* sql`ALTER TABLE factory_work_items DROP COLUMN ticket_kind`;
    yield* sql`ALTER TABLE factory_work_items RENAME COLUMN ticket_kind_next TO ticket_kind`;
  }),
  "12_WorkItemsByRequest": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE INDEX factory_work_items_by_request
      ON factory_work_items(request_id, project_id, updated_at_ms DESC, work_item_id)`;
  }),
};

const loader = Migrator.fromRecord(INTAKE_MIGRATIONS);

const LATEST_INTAKE_MIGRATION_ID = Math.max(
  ...Object.keys(INTAKE_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingIntakeMigrations = Effect.fn("IntakeMigrations.hasPendingIntakeMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}
    `;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
      SELECT MAX(migration_id) AS id FROM factory_intake_sql_migrations
    `;
    return (latest?.id ?? 0) < LATEST_INTAKE_MIGRATION_ID;
  },
);

export const runIntakeMigrations = Effect.fn("IntakeMigrations.runIntakeMigrations")(function* () {
  if (!(yield* hasPendingIntakeMigrations())) return [];
  return yield* run({ loader, table: MIGRATIONS_TABLE });
});
