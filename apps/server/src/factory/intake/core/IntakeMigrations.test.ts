import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingIntakeMigrations, runIntakeMigrations } from "./IntakeMigrations.ts";

it.effect("runs all intake migrations cleanly and stays idempotent under query_only", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    assert.isTrue(yield* hasPendingIntakeMigrations());

    const applied = yield* runIntakeMigrations();
    assert.deepStrictEqual(applied, [
      [1, "FactoryIntakeWorkItems"],
      [2, "FactoryIntakeCursors"],
      [3, "FactoryIntakeOutbox"],
      [4, "FactoryIntakeWebhooks"],
      [5, "FactoryIntakeDedupAndDeliveryReceipts"],
      [6, "QueuedBuildSettlement"],
      [7, "IntakeOutboxStartError"],
      [8, "SettlementMutationAndReason"],
      [9, "SettlementEndedDeferral"],
      [10, "WorkItemTicketKind"],
    ]);
    assert.isFalse(yield* hasPendingIntakeMigrations());

    // Read-only pragma must not fail or take a write lock when up to date.
    yield* sql`PRAGMA query_only = ON`;
    assert.isFalse(yield* hasPendingIntakeMigrations());
    assert.deepStrictEqual(yield* runIntakeMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "enforces work-item composite & idempotency uniqueness, outbox uniqueness, and omits raw payload columns",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runIntakeMigrations();

      // Verify schema columns contain no raw vendor JSON column.
      const columns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(factory_work_items)
      `;
      const columnNames = columns.map((col) => col.name);
      assert.notInclude(columnNames, "raw_payload");
      assert.notInclude(columnNames, "raw_payload_json");
      assert.include(columnNames, "redacted_summary");
      assert.include(columnNames, "payload_digest_sha256");

      const sha = "a".repeat(64);
      yield* sql`
        INSERT INTO factory_work_items (
          work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
          idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
          redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
          occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms
        ) VALUES (
          'wi:1', 'proj:alpha', 'sentry', 'ISSUE-1', 'initial:1', 'first_seen',
          'inst/proj%3Aalpha/sentry/ISSUE-1/initial%3A1/first_seen',
          'Redacted summary', 'https://sentry.io/issues/1', ${sha},
          2, 'evt-1', 'high', 1000, 1000, 1, NULL, NULL, 1000, 1000
        )
      `;

      // Duplicate composite occurrence key MUST fail.
      const dupComposite = yield* Effect.exit(sql`
        INSERT INTO factory_work_items (
          work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
          idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
          redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
          occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms
        ) VALUES (
          'wi:2', 'proj:alpha', 'sentry', 'ISSUE-1', 'initial:1', 'first_seen',
          'inst/proj%3Aalpha/sentry/ISSUE-1/other/first_seen',
          'Duplicate composite', NULL, ${sha},
          0, NULL, 'high', 1000, 1000, 1, NULL, NULL, 1000, 1000
        )
      `);
      assert.isTrue(Exit.isFailure(dupComposite));

      // Duplicate idempotency_key MUST fail.
      const dupIdempotency = yield* Effect.exit(sql`
        INSERT INTO factory_work_items (
          work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
          idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
          redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
          occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms
        ) VALUES (
          'wi:3', 'proj:alpha', 'sentry', 'ISSUE-1', 'reopen:2', 'reopened',
          'inst/proj%3Aalpha/sentry/ISSUE-1/initial%3A1/first_seen',
          'Duplicate idempotency key', NULL, ${sha},
          0, NULL, 'high', 1000, 1000, 1, NULL, NULL, 1000, 1000
        )
      `);
      assert.isTrue(Exit.isFailure(dupIdempotency));

      // Outbox UNIQUE(idempotency_key) enforcement.
      yield* sql`
        INSERT INTO factory_intake_outbox (
          outbox_id, work_item_id, project_id, idempotency_key, workflow_name,
          workflow_version, payload_json, status, attempts, claimed_at_ms,
          dispatched_run_id, created_at_ms, updated_at_ms
        ) VALUES (
          'ob:1', 'wi:1', 'proj:alpha', 'inst/proj%3Aalpha/sentry/ISSUE-1/initial%3A1/first_seen',
          'factory.intake.triage', 1, '{"workItemId":"wi:1"}', 'pending', 0, NULL, NULL, 1000, 1000
        )
      `;
      const dupOutbox = yield* Effect.exit(sql`
        INSERT INTO factory_intake_outbox (
          outbox_id, work_item_id, project_id, idempotency_key, workflow_name,
          workflow_version, payload_json, status, attempts, claimed_at_ms,
          dispatched_run_id, created_at_ms, updated_at_ms
        ) VALUES (
          'ob:2', 'wi:1', 'proj:alpha', 'inst/proj%3Aalpha/sentry/ISSUE-1/initial%3A1/first_seen',
          'factory.intake.triage', 1, '{"workItemId":"wi:1"}', 'pending', 0, NULL, NULL, 1000, 1000
        )
      `);
      assert.isTrue(Exit.isFailure(dupOutbox));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
