// @effect-diagnostics-next-line nodeBuiltinImport:off -- Random UUID generation for work items, outbox rows, and webhook receipts.
import * as NodeCrypto from "node:crypto";

import {
  FactoryRequestId,
  FactoryRunId,
  IntakeOutboxId,
  ProjectId,
  TrimmedNonEmptyString,
  WorkItemId,
  formatIntakeIdempotencyKey,
  type FactoryWorkItem,
  type IntakeCursorState,
  type IntakeSeverity,
  type IntakeTriggerKind,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import {
  IntakeStoreError,
  IntakeStorePort,
  type IntakeBatchItemInput,
  type IntakeOutboxRow,
  type IntakeOutboxStatus,
  type WebhookReceiptRecord,
} from "../../c2/ports/IntakeStorePort.ts";
import { MAX_INTAKE_IDENTIFIER_LENGTH, redactIdentifier } from "../redaction/PayloadRedactor.ts";

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const DEFAULT_WORKFLOW_NAME = "factory.intake.triage";
const DEFAULT_WORKFLOW_VERSION = 1;
const DEFAULT_STALE_CLAIM_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTBOX_ATTEMPTS = 5;

const jsonValueSchema = Schema.fromJsonString(Schema.Json);
const encodeJsonValue = Schema.encodeSync(jsonValueSchema);
const decodeJsonValue = Schema.decodeSync(jsonValueSchema);

const workItemIdsJsonSchema = Schema.fromJsonString(Schema.Array(WorkItemId));
const encodeWorkItemIdsJson = Schema.encodeSync(workItemIdsJsonSchema);
const decodeWorkItemIdsJson = Schema.decodeSync(workItemIdsJsonSchema);
const isIntakeStoreError = Schema.is(IntakeStoreError);

export interface IntakeStoreOptions {
  /** Optional clock override for deterministic tests; defaults to `Clock.currentTimeMillis`. */
  readonly now?: () => number;
  readonly defaultWorkflowName?: string;
  readonly defaultWorkflowVersion?: number;
  /**
   * Milliseconds after which a `claimed` outbox row without dispatch ack is eligible for reclaim
   * (enables crash-after-claim / crash-after-start-before-ack recovery).
   */
  readonly staleClaimTimeoutMs?: number;
  /** Maximum dispatch attempts before an outbox row is dead-lettered as `'failed'` (default: 5). */
  readonly maxOutboxAttempts?: number;
}

interface WorkItemRow {
  readonly work_item_id: string;
  readonly project_id: string;
  readonly source: string;
  readonly incident_key: string;
  readonly occurrence_key: string;
  readonly trigger_kind: IntakeTriggerKind;
  readonly idempotency_key: string;
  readonly redacted_summary: string;
  readonly source_record_url: string | null;
  readonly payload_digest_sha256: string;
  readonly redacted_field_count: number;
  readonly vendor_event_id: string | null;
  readonly severity: IntakeSeverity;
  readonly first_seen_at_ms: number;
  readonly last_seen_at_ms: number;
  readonly occurrence_count: number;
  readonly workflow_run_id: string | null;
  readonly request_id: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

interface CursorRow {
  readonly project_id: string;
  readonly plugin_name: string;
  readonly cursor_token: string | null;
  readonly last_polled_at_ms: number | null;
  readonly rate_limit_reset_at_ms: number | null;
  readonly backoff_attempt: number;
  readonly enabled: number;
  readonly updated_at_ms: number;
}

interface OutboxDbRow {
  readonly outbox_id: string;
  readonly work_item_id: string;
  readonly project_id: string;
  readonly idempotency_key: string;
  readonly workflow_name: string;
  readonly workflow_version: number;
  readonly payload_json: string;
  readonly status: IntakeOutboxStatus;
  readonly attempts: number;
  readonly claimed_at_ms: number | null;
  readonly dispatched_run_id: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

const workItemOfRow = (row: WorkItemRow): FactoryWorkItem => ({
  workItemId: WorkItemId.make(row.work_item_id),
  projectId: ProjectId.make(row.project_id),
  source: TrimmedNonEmptyString.make(row.source),
  incidentKey: TrimmedNonEmptyString.make(row.incident_key),
  occurrenceKey: TrimmedNonEmptyString.make(row.occurrence_key),
  trigger: row.trigger_kind,
  idempotencyKey: TrimmedNonEmptyString.make(row.idempotency_key),
  redactedSummary: row.redacted_summary,
  sourceRecordUrl:
    row.source_record_url === null ? null : TrimmedNonEmptyString.make(row.source_record_url),
  externalPayloadRef: {
    digestSha256: row.payload_digest_sha256,
    redactedFieldCount: row.redacted_field_count,
    vendorEventId:
      row.vendor_event_id === null ? null : TrimmedNonEmptyString.make(row.vendor_event_id),
  },
  severity: row.severity,
  firstSeenAtMs: row.first_seen_at_ms,
  lastSeenAtMs: row.last_seen_at_ms,
  occurrenceCount: row.occurrence_count,
  workflowRunId: row.workflow_run_id === null ? null : FactoryRunId.make(row.workflow_run_id),
  requestId: row.request_id === null ? null : FactoryRequestId.make(row.request_id),
  createdAtMs: row.created_at_ms,
  updatedAtMs: row.updated_at_ms,
});

const cursorOfRow = (row: CursorRow): IntakeCursorState => ({
  projectId: ProjectId.make(row.project_id),
  pluginName: TrimmedNonEmptyString.make(row.plugin_name),
  cursorToken: row.cursor_token,
  lastPolledAtMs: row.last_polled_at_ms,
  rateLimitResetAtMs: row.rate_limit_reset_at_ms,
  backoffAttempt: row.backoff_attempt,
  enabled: row.enabled === 1,
});

const outboxOfRow = (row: OutboxDbRow): IntakeOutboxRow => ({
  outboxId: IntakeOutboxId.make(row.outbox_id),
  workItemId: WorkItemId.make(row.work_item_id),
  projectId: ProjectId.make(row.project_id),
  idempotencyKey: row.idempotency_key,
  workflowName: row.workflow_name,
  workflowVersion: row.workflow_version,
  payload: decodeJsonValue(row.payload_json),
  status: row.status,
  attempts: row.attempts,
  claimedAtMs: row.claimed_at_ms,
  dispatchedRunId: row.dispatched_run_id === null ? null : FactoryRunId.make(row.dispatched_run_id),
  createdAtMs: row.created_at_ms,
  updatedAtMs: row.updated_at_ms,
});

/**
 * Validates that `item.idempotencyKey` conforms strictly to N11:
 * `installation / project / source / incidentKey / occurrenceKey / trigger`
 * formatted via `formatIntakeIdempotencyKey`.
 */
export const validateN11ItemIdempotencyKey = (item: IntakeBatchItemInput): string | null => {
  const segments = item.idempotencyKey.split("/");
  if (segments.length !== 6) {
    return `Idempotency key must have 6 '/'-separated N11 segments (got ${segments.length}).`;
  }
  let decoded: ReadonlyArray<string>;
  try {
    decoded = segments.map((segment) => decodeURIComponent(segment));
  } catch {
    return "Idempotency key contains malformed percent-encoding.";
  }
  const [installationId, projectId, source, incidentKey, occurrenceKey, trigger] = decoded;
  if (installationId === undefined || installationId.trim().length === 0) {
    return "N11 idempotency key installationId segment must be non-empty.";
  }
  if (
    projectId !== item.projectId ||
    source !== item.source ||
    incidentKey !== item.incidentKey ||
    occurrenceKey !== item.occurrenceKey ||
    trigger !== item.trigger
  ) {
    return "N11 idempotency key segments do not match item (projectId, source, incidentKey, occurrenceKey, trigger).";
  }
  const canonical = formatIntakeIdempotencyKey({
    installationId: TrimmedNonEmptyString.make(installationId),
    projectId: item.projectId,
    source: TrimmedNonEmptyString.make(item.source),
    incidentKey: TrimmedNonEmptyString.make(item.incidentKey),
    occurrenceKey: TrimmedNonEmptyString.make(item.occurrenceKey),
    trigger: item.trigger,
  });
  if (canonical !== item.idempotencyKey) {
    return "Idempotency key must match canonical formatIntakeIdempotencyKey encoding.";
  }
  return null;
};

const mapStoreError =
  (operation: string) =>
  (cause: unknown): IntakeStoreError => {
    if (isIntakeStoreError(cause)) return cause;
    const text = String(cause);
    if (text.includes("UNIQUE constraint failed")) {
      return new IntakeStoreError({
        reason: "conflict",
        message: `${operation} conflicted with an existing unique key: ${text}`,
      });
    }
    return new IntakeStoreError({
      reason: "store",
      message: `${operation} failed: ${text}`,
    });
  };

const validateBatchItem = (
  batchProjectId: ProjectId,
  item: IntakeBatchItemInput,
): IntakeStoreError | null => {
  if (item.projectId !== batchProjectId) {
    return new IntakeStoreError({
      reason: "invalid_input",
      message: `Batch item projectId "${item.projectId}" does not match batch projectId "${batchProjectId}".`,
    });
  }
  if (
    item.source.trim().length === 0 ||
    item.incidentKey.trim().length === 0 ||
    item.occurrenceKey.trim().length === 0 ||
    item.idempotencyKey.trim().length === 0
  ) {
    return new IntakeStoreError({
      reason: "invalid_input",
      message:
        "Batch item source, incidentKey, occurrenceKey, and idempotencyKey must be non-empty.",
    });
  }
  const keyError = validateN11ItemIdempotencyKey(item);
  if (keyError !== null) {
    return new IntakeStoreError({
      reason: "invalid_input",
      message: keyError,
    });
  }
  if (!SHA256_HEX_RE.test(item.externalPayloadRef.digestSha256)) {
    return new IntakeStoreError({
      reason: "invalid_input",
      message:
        "externalPayloadRef.digestSha256 must be a 64-character lowercase SHA-256 hex digest.",
    });
  }
  if (
    !Number.isInteger(item.externalPayloadRef.redactedFieldCount) ||
    item.externalPayloadRef.redactedFieldCount < 0
  ) {
    return new IntakeStoreError({
      reason: "invalid_input",
      message: "externalPayloadRef.redactedFieldCount must be a non-negative integer.",
    });
  }
  if (!Number.isFinite(item.observedAtMs) || item.observedAtMs < 0) {
    return new IntakeStoreError({
      reason: "invalid_input",
      message: `observedAtMs must be non-negative (got ${item.observedAtMs}).`,
    });
  }
  return null;
};

const make = Effect.fn("IntakeStore.make")(function* (options: IntakeStoreOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const defaultWorkflowName = options.defaultWorkflowName ?? DEFAULT_WORKFLOW_NAME;
  const defaultWorkflowVersion = options.defaultWorkflowVersion ?? DEFAULT_WORKFLOW_VERSION;
  const staleClaimTimeoutMs = Math.max(
    0,
    options.staleClaimTimeoutMs ?? DEFAULT_STALE_CLAIM_TIMEOUT_MS,
  );
  const maxOutboxAttempts = Math.max(
    1,
    Math.trunc(options.maxOutboxAttempts ?? DEFAULT_MAX_OUTBOX_ATTEMPTS),
  );

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(Math.trunc(override))
      : options.now !== undefined
        ? Effect.sync(() => Math.trunc(options.now!()))
        : Clock.currentTimeMillis;

  const ingestBatchAtomic: IntakeStorePort["Service"]["ingestBatchAtomic"] = Effect.fn(
    "IntakeStore.ingestBatchAtomic",
  )(function* (input) {
    const pluginName = input.pluginName.trim();
    if (pluginName.length === 0) {
      return yield* new IntakeStoreError({
        reason: "invalid_input",
        message: "pluginName must be non-empty.",
      });
    }

    // Validate the full batch upfront so bad items never partially mutate state.
    for (const item of input.items) {
      const validationErr = validateBatchItem(input.projectId, item);
      if (validationErr !== null) {
        return yield* validationErr;
      }
    }

    const nowMs = yield* currentTimeMs(input.nowMs);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const workItems: Array<FactoryWorkItem> = [];
          const outboxIds: Array<IntakeOutboxId> = [];
          let createdCount = 0;
          let deduplicatedCount = 0;

          for (const rawItem of input.items) {
            // S2-15: Redact & length-cap identifier fields before persistence.
            const incidentRedacted = redactIdentifier(
              rawItem.incidentKey,
              MAX_INTAKE_IDENTIFIER_LENGTH,
            );
            const occurrenceRedacted = redactIdentifier(
              rawItem.occurrenceKey,
              MAX_INTAKE_IDENTIFIER_LENGTH,
            );
            const vendorEventRedacted =
              rawItem.externalPayloadRef.vendorEventId === null
                ? null
                : redactIdentifier(
                    rawItem.externalPayloadRef.vendorEventId,
                    MAX_INTAKE_IDENTIFIER_LENGTH,
                  );

            const sanitizedIncidentKey =
              incidentRedacted.text || rawItem.incidentKey.slice(0, MAX_INTAKE_IDENTIFIER_LENGTH);
            const sanitizedOccurrenceKey =
              occurrenceRedacted.text ||
              rawItem.occurrenceKey.slice(0, MAX_INTAKE_IDENTIFIER_LENGTH);
            const sanitizedVendorEventId =
              vendorEventRedacted === null || vendorEventRedacted.text.length === 0
                ? null
                : TrimmedNonEmptyString.make(vendorEventRedacted.text);

            const extraRedactions =
              incidentRedacted.count + occurrenceRedacted.count + (vendorEventRedacted?.count ?? 0);

            const segments = rawItem.idempotencyKey.split("/");
            const installationId = decodeURIComponent(segments[0] ?? "inst-local");
            const sanitizedIdempotencyKey =
              sanitizedIncidentKey === rawItem.incidentKey &&
              sanitizedOccurrenceKey === rawItem.occurrenceKey
                ? rawItem.idempotencyKey
                : formatIntakeIdempotencyKey({
                    installationId: TrimmedNonEmptyString.make(installationId),
                    projectId: rawItem.projectId,
                    source: TrimmedNonEmptyString.make(rawItem.source),
                    incidentKey: TrimmedNonEmptyString.make(sanitizedIncidentKey),
                    occurrenceKey: TrimmedNonEmptyString.make(sanitizedOccurrenceKey),
                    trigger: rawItem.trigger,
                  });

            const item: IntakeBatchItemInput = {
              ...rawItem,
              incidentKey: sanitizedIncidentKey,
              occurrenceKey: sanitizedOccurrenceKey,
              idempotencyKey: sanitizedIdempotencyKey,
              externalPayloadRef: {
                digestSha256: rawItem.externalPayloadRef.digestSha256,
                redactedFieldCount: rawItem.externalPayloadRef.redactedFieldCount + extraRedactions,
                vendorEventId: sanitizedVendorEventId,
              },
            };

            // S2-24: Include trigger_kind in the work-item dedup lookup.
            let existingRows = yield* sql<WorkItemRow>`
              SELECT
                work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
                idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
                redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
                occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms
              FROM factory_work_items
              WHERE (
                project_id = ${item.projectId}
                AND source = ${item.source}
                AND incident_key = ${item.incidentKey}
                AND occurrence_key = ${item.occurrenceKey}
                AND trigger_kind = ${item.trigger}
              ) OR idempotency_key = ${item.idempotencyKey}
              LIMIT 1
            `;

            // S2-13 & R2-S2-15: Source-agnostic poll/webhook coalescing for initial fallback keys
            // (handles both Sentry `initial:issue:<incidentKey>` and Bugsnag `initial:error:<incidentKey>`)
            // against timestamp-keyed `initial:<iso>` items in either arrival order.
            if (existingRows[0] === undefined && item.trigger === "first_seen") {
              const issueFallbackKey = `initial:issue:${item.incidentKey}`;
              const errorFallbackKey = `initial:error:${item.incidentKey}`;
              const isFallbackKey =
                item.occurrenceKey === issueFallbackKey || item.occurrenceKey === errorFallbackKey;
              if (isFallbackKey) {
                existingRows = yield* sql<WorkItemRow>`
                  SELECT
                    work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
                    idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
                    redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
                    occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms
                  FROM factory_work_items
                  WHERE project_id = ${item.projectId}
                    AND source = ${item.source}
                    AND incident_key = ${item.incidentKey}
                    AND trigger_kind = 'first_seen'
                  ORDER BY created_at_ms ASC
                  LIMIT 1
                `;
              } else {
                existingRows = yield* sql<WorkItemRow>`
                  SELECT
                    work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
                    idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
                    redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
                    occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms
                  FROM factory_work_items
                  WHERE project_id = ${item.projectId}
                    AND source = ${item.source}
                    AND incident_key = ${item.incidentKey}
                    AND occurrence_key IN (${issueFallbackKey}, ${errorFallbackKey})
                    AND trigger_kind = 'first_seen'
                  LIMIT 1
                `;
              }
            }
            const existing = existingRows[0];

            if (existing !== undefined) {
              const nextLastSeenAtMs = Math.max(
                existing.last_seen_at_ms,
                Math.trunc(item.observedAtMs),
              );
              const nextOccurrenceCount = existing.occurrence_count + 1;
              yield* sql`
                UPDATE factory_work_items
                SET
                  last_seen_at_ms = ${nextLastSeenAtMs},
                  occurrence_count = ${nextOccurrenceCount},
                  updated_at_ms = ${nowMs}
                WHERE work_item_id = ${existing.work_item_id}
              `;
              workItems.push(
                workItemOfRow({
                  ...existing,
                  last_seen_at_ms: nextLastSeenAtMs,
                  occurrence_count: nextOccurrenceCount,
                  updated_at_ms: nowMs,
                }),
              );
              deduplicatedCount += 1;
              continue;
            }

            const workItemId = item.workItemId ?? WorkItemId.make(`wi:${NodeCrypto.randomUUID()}`);
            const firstSeenAtMs = Math.trunc(item.firstSeenAtMs ?? item.observedAtMs);
            const lastSeenAtMs = Math.max(firstSeenAtMs, Math.trunc(item.observedAtMs));
            const redactedSummary = item.redactedSummary.slice(0, 2_048);
            const sourceRecordUrl =
              item.sourceRecordUrl === null || item.sourceRecordUrl.trim().length === 0
                ? null
                : item.sourceRecordUrl.trim();
            const vendorEventId =
              item.externalPayloadRef.vendorEventId === null
                ? null
                : item.externalPayloadRef.vendorEventId;

            yield* sql`
              INSERT INTO factory_work_items (
                work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
                idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
                redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
                occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms
              ) VALUES (
                ${workItemId}, ${item.projectId}, ${item.source}, ${item.incidentKey},
                ${item.occurrenceKey}, ${item.trigger}, ${item.idempotencyKey}, ${redactedSummary},
                ${sourceRecordUrl}, ${item.externalPayloadRef.digestSha256},
                ${item.externalPayloadRef.redactedFieldCount}, ${vendorEventId}, ${item.severity},
                ${firstSeenAtMs}, ${lastSeenAtMs}, 1, ${null}, ${null}, ${nowMs}, ${nowMs}
              )
            `;

            const created: FactoryWorkItem = {
              workItemId,
              projectId: item.projectId,
              source: TrimmedNonEmptyString.make(item.source),
              incidentKey: TrimmedNonEmptyString.make(item.incidentKey),
              occurrenceKey: TrimmedNonEmptyString.make(item.occurrenceKey),
              trigger: item.trigger,
              idempotencyKey: TrimmedNonEmptyString.make(item.idempotencyKey),
              redactedSummary,
              sourceRecordUrl:
                sourceRecordUrl === null ? null : TrimmedNonEmptyString.make(sourceRecordUrl),
              externalPayloadRef: {
                digestSha256: item.externalPayloadRef.digestSha256,
                redactedFieldCount: item.externalPayloadRef.redactedFieldCount,
                vendorEventId,
              },
              severity: item.severity,
              firstSeenAtMs,
              lastSeenAtMs,
              occurrenceCount: 1,
              workflowRunId: null,
              requestId: null,
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
            };
            workItems.push(created);
            createdCount += 1;

            const outboxId = IntakeOutboxId.make(`outbox:${NodeCrypto.randomUUID()}`);
            const workflowName = item.workflowName?.trim() || defaultWorkflowName;
            const workflowVersion = item.workflowVersion ?? defaultWorkflowVersion;
            const outboxPayload: Schema.Json = item.outboxPayload ?? {
              workItemId,
              projectId: item.projectId,
              source: item.source,
              incidentKey: item.incidentKey,
              occurrenceKey: item.occurrenceKey,
              trigger: item.trigger,
              severity: item.severity,
              redactedSummary,
              externalPayloadRef: {
                digestSha256: item.externalPayloadRef.digestSha256,
                redactedFieldCount: item.externalPayloadRef.redactedFieldCount,
                vendorEventId,
              },
            };

            const insertedOutbox = yield* sql<{ readonly outbox_id: string }>`
              INSERT INTO factory_intake_outbox (
                outbox_id, work_item_id, project_id, idempotency_key, workflow_name,
                workflow_version, payload_json, status, attempts, claimed_at_ms,
                dispatched_run_id, created_at_ms, updated_at_ms
              ) VALUES (
                ${outboxId}, ${workItemId}, ${item.projectId}, ${item.idempotencyKey},
                ${workflowName}, ${workflowVersion}, ${encodeJsonValue(outboxPayload)},
                'pending', 0, ${null}, ${null}, ${nowMs}, ${nowMs}
              )
              ON CONFLICT (idempotency_key) DO NOTHING
              RETURNING outbox_id
            `;
            if (insertedOutbox[0] !== undefined) {
              outboxIds.push(IntakeOutboxId.make(insertedOutbox[0].outbox_id));
            }
          }

          // Advance or preserve cursor in the exact same BEGIN IMMEDIATE transaction.
          const existingCursorRows = yield* sql<CursorRow>`
            SELECT
              project_id, plugin_name, cursor_token, last_polled_at_ms,
              rate_limit_reset_at_ms, backoff_attempt, enabled, updated_at_ms
            FROM factory_intake_cursors
            WHERE project_id = ${input.projectId} AND plugin_name = ${pluginName}
          `;
          const existingCursor = existingCursorRows[0];
          // S2-20: CAS cursor check under concurrent polls.
          if (
            input.advanceCursor === true &&
            input.expectedCursorToken !== undefined &&
            (existingCursor?.cursor_token ?? null) !== input.expectedCursorToken
          ) {
            return yield* new IntakeStoreError({
              reason: "conflict",
              message: `Cursor token for (${input.projectId}, ${pluginName}) changed concurrently.`,
            });
          }
          const nextCursorToken =
            input.advanceCursor === true
              ? (input.nextCursorToken ?? null)
              : (existingCursor?.cursor_token ?? null);
          const nextLastPolledAtMs =
            input.advanceCursor === true ? nowMs : (existingCursor?.last_polled_at_ms ?? null);
          const clearExpiredBackoff =
            input.advanceCursor === true &&
            existingCursor?.rate_limit_reset_at_ms !== null &&
            existingCursor?.rate_limit_reset_at_ms !== undefined &&
            existingCursor.rate_limit_reset_at_ms <= nowMs;
          const nextRateLimitResetAtMs = clearExpiredBackoff
            ? null
            : (existingCursor?.rate_limit_reset_at_ms ?? null);
          const nextBackoffAttempt = clearExpiredBackoff
            ? 0
            : (existingCursor?.backoff_attempt ?? 0);
          const nextEnabled =
            input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existingCursor?.enabled ?? 1);

          yield* sql`
            INSERT INTO factory_intake_cursors (
              project_id, plugin_name, cursor_token, last_polled_at_ms,
              rate_limit_reset_at_ms, backoff_attempt, enabled, updated_at_ms
            ) VALUES (
              ${input.projectId}, ${pluginName}, ${nextCursorToken}, ${nextLastPolledAtMs},
              ${nextRateLimitResetAtMs}, ${nextBackoffAttempt}, ${nextEnabled}, ${nowMs}
            )
            ON CONFLICT (project_id, plugin_name) DO UPDATE SET
              cursor_token = excluded.cursor_token,
              last_polled_at_ms = excluded.last_polled_at_ms,
              rate_limit_reset_at_ms = excluded.rate_limit_reset_at_ms,
              backoff_attempt = excluded.backoff_attempt,
              enabled = excluded.enabled,
              updated_at_ms = excluded.updated_at_ms
          `;

          const cursor: IntakeCursorState = {
            projectId: input.projectId,
            pluginName: TrimmedNonEmptyString.make(pluginName),
            cursorToken: nextCursorToken,
            lastPolledAtMs: nextLastPolledAtMs,
            rateLimitResetAtMs: nextRateLimitResetAtMs,
            backoffAttempt: nextBackoffAttempt,
            enabled: nextEnabled === 1,
          };

          return {
            workItems,
            createdCount,
            deduplicatedCount,
            outboxIds,
            cursor,
          };
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Ingest intake batch")));
  });

  const claimPendingOutbox: IntakeStorePort["Service"]["claimPendingOutbox"] = Effect.fn(
    "IntakeStore.claimPendingOutbox",
  )(function* (claimOptions) {
    const nowMs = yield* currentTimeMs(claimOptions?.nowMs);
    const limit = Math.max(1, Math.trunc(claimOptions?.limit ?? 50));
    const reclaimCutoffMs = nowMs - staleClaimTimeoutMs;

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // S2-20: Dead-letter stale claimed rows that have exhausted maxOutboxAttempts.
          yield* sql`
            UPDATE factory_intake_outbox
            SET
              status = 'failed',
              updated_at_ms = ${nowMs}
            WHERE status = 'claimed'
              AND claimed_at_ms IS NOT NULL
              AND claimed_at_ms <= ${reclaimCutoffMs}
              AND attempts >= ${maxOutboxAttempts}
          `;

          const candidates = yield* sql<OutboxDbRow>`
            SELECT
              outbox_id, work_item_id, project_id, idempotency_key, workflow_name,
              workflow_version, payload_json, status, attempts, claimed_at_ms,
              dispatched_run_id, created_at_ms, updated_at_ms
            FROM factory_intake_outbox
            WHERE (
              status = 'pending'
              OR (status = 'claimed' AND claimed_at_ms IS NOT NULL AND claimed_at_ms <= ${reclaimCutoffMs})
            )
              AND attempts < ${maxOutboxAttempts}
            ORDER BY created_at_ms ASC, outbox_id ASC
            LIMIT ${limit}
          `;
          if (candidates.length === 0) return [];

          const claimed: Array<IntakeOutboxRow> = [];
          for (const row of candidates) {
            const nextAttempts = row.attempts + 1;
            yield* sql`
              UPDATE factory_intake_outbox
              SET
                status = 'claimed',
                attempts = ${nextAttempts},
                claimed_at_ms = ${nowMs},
                updated_at_ms = ${nowMs}
              WHERE outbox_id = ${row.outbox_id}
            `;
            claimed.push(
              outboxOfRow({
                ...row,
                status: "claimed",
                attempts: nextAttempts,
                claimed_at_ms: nowMs,
                updated_at_ms: nowMs,
              }),
            );
          }
          return claimed;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Claim pending outbox")));
  });

  const markOutboxDispatched: IntakeStorePort["Service"]["markOutboxDispatched"] = Effect.fn(
    "IntakeStore.markOutboxDispatched",
  )(function* (input) {
    const nowMs = yield* currentTimeMs(input.nowMs);

    const dispatched = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<OutboxDbRow>`
            SELECT
              outbox_id, work_item_id, project_id, idempotency_key, workflow_name,
              workflow_version, payload_json, status, attempts, claimed_at_ms,
              dispatched_run_id, created_at_ms, updated_at_ms
            FROM factory_intake_outbox
            WHERE outbox_id = ${input.outboxId}
          `;
          const existing = rows[0];
          if (existing === undefined) {
            return yield* new IntakeStoreError({
              reason: "not_found",
              message: `Intake outbox row "${input.outboxId}" not found.`,
            });
          }

          // S2-20: CAS guard — only transition rows that are currently `'claimed'` (and match claimed_at_ms if provided).
          const updated =
            input.expectedClaimedAtMs !== undefined && input.expectedClaimedAtMs !== null
              ? yield* sql<{ readonly outbox_id: string }>`
                  UPDATE factory_intake_outbox
                  SET
                    status = 'dispatched',
                    dispatched_run_id = ${input.workflowRunId},
                    updated_at_ms = ${nowMs}
                  WHERE outbox_id = ${input.outboxId}
                    AND status = 'claimed'
                    AND claimed_at_ms = ${input.expectedClaimedAtMs}
                  RETURNING outbox_id
                `
              : yield* sql<{ readonly outbox_id: string }>`
                  UPDATE factory_intake_outbox
                  SET
                    status = 'dispatched',
                    dispatched_run_id = ${input.workflowRunId},
                    updated_at_ms = ${nowMs}
                  WHERE outbox_id = ${input.outboxId}
                    AND status = 'claimed'
                  RETURNING outbox_id
                `;

          if (updated.length === 0) {
            return yield* new IntakeStoreError({
              reason: "conflict",
              message: `Intake outbox row "${input.outboxId}" is not in expected claimed state (status=${existing.status}, claimed_at_ms=${existing.claimed_at_ms}).`,
            });
          }

          if (input.requestId !== undefined && input.requestId !== null) {
            yield* sql`
              UPDATE factory_work_items
              SET
                workflow_run_id = ${input.workflowRunId},
                request_id = ${input.requestId},
                updated_at_ms = ${nowMs}
              WHERE work_item_id = ${existing.work_item_id}
            `;
          } else {
            yield* sql`
              UPDATE factory_work_items
              SET
                workflow_run_id = ${input.workflowRunId},
                updated_at_ms = ${nowMs}
              WHERE work_item_id = ${existing.work_item_id}
            `;
          }

          return outboxOfRow({
            ...existing,
            status: "dispatched",
            dispatched_run_id: input.workflowRunId,
            updated_at_ms: nowMs,
          });
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Mark outbox dispatched")));

    // R1: Automatically bind dispatched intake request(s) -> projectId in ProjectRolePort.
    const rolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    if (Option.isSome(rolesOpt)) {
      const bindIdempotent = (requestId: FactoryRequestId) =>
        rolesOpt.value.getProjectForRequest(requestId).pipe(
          Effect.flatMap((existingProject) =>
            Option.isSome(existingProject)
              ? Effect.void
              : rolesOpt.value.bindRequestProject(requestId, dispatched.projectId),
          ),
          Effect.ignore,
        );
      if (input.requestId !== undefined && input.requestId !== null) {
        yield* bindIdempotent(input.requestId);
      }
      yield* bindIdempotent(FactoryRequestId.make(`workflow:${input.workflowRunId}`));
    }

    return dispatched;
  });

  const markOutboxFailed: NonNullable<IntakeStorePort["Service"]["markOutboxFailed"]> = Effect.fn(
    "IntakeStore.markOutboxFailed",
  )(function* (input) {
    const nowMs = yield* currentTimeMs(input.nowMs);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<OutboxDbRow>`
            SELECT
              outbox_id, work_item_id, project_id, idempotency_key, workflow_name,
              workflow_version, payload_json, status, attempts, claimed_at_ms,
              dispatched_run_id, created_at_ms, updated_at_ms
            FROM factory_intake_outbox
            WHERE outbox_id = ${input.outboxId}
          `;
          const existing = rows[0];
          if (existing === undefined) {
            return yield* new IntakeStoreError({
              reason: "not_found",
              message: `Intake outbox row "${input.outboxId}" not found.`,
            });
          }

          const nextStatus: IntakeOutboxStatus =
            existing.attempts >= maxOutboxAttempts ? "failed" : "claimed";

          if (nextStatus === "failed") {
            const updated =
              input.expectedClaimedAtMs !== undefined && input.expectedClaimedAtMs !== null
                ? yield* sql<{ readonly outbox_id: string }>`
                    UPDATE factory_intake_outbox
                    SET status = 'failed', updated_at_ms = ${nowMs}
                    WHERE outbox_id = ${input.outboxId}
                      AND status = 'claimed'
                      AND claimed_at_ms = ${input.expectedClaimedAtMs}
                    RETURNING outbox_id
                  `
                : yield* sql<{ readonly outbox_id: string }>`
                    UPDATE factory_intake_outbox
                    SET status = 'failed', updated_at_ms = ${nowMs}
                    WHERE outbox_id = ${input.outboxId}
                      AND status = 'claimed'
                    RETURNING outbox_id
                  `;
            if (updated.length === 0) {
              return yield* new IntakeStoreError({
                reason: "conflict",
                message: `Intake outbox row "${input.outboxId}" could not be marked failed (concurrent update).`,
              });
            }
          }

          return outboxOfRow({
            ...existing,
            status: nextStatus,
            updated_at_ms: nowMs,
          });
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Mark outbox failed")));
  });

  const getCursor: IntakeStorePort["Service"]["getCursor"] = Effect.fn("IntakeStore.getCursor")(
    function* (projectId, pluginName) {
      const rows = yield* sql<CursorRow>`
        SELECT
          project_id, plugin_name, cursor_token, last_polled_at_ms,
          rate_limit_reset_at_ms, backoff_attempt, enabled, updated_at_ms
        FROM factory_intake_cursors
        WHERE project_id = ${projectId} AND plugin_name = ${pluginName.trim()}
      `.pipe(Effect.mapError(mapStoreError("Get intake cursor")));
      return rows[0] === undefined ? Option.none() : Option.some(cursorOfRow(rows[0]));
    },
  );

  const listCursors: IntakeStorePort["Service"]["listCursors"] = Effect.fn(
    "IntakeStore.listCursors",
  )(function* (filter) {
    const rows = yield* sql<CursorRow>`
      SELECT
        project_id, plugin_name, cursor_token, last_polled_at_ms,
        rate_limit_reset_at_ms, backoff_attempt, enabled, updated_at_ms
      FROM factory_intake_cursors
      ORDER BY project_id ASC, plugin_name ASC
    `.pipe(Effect.mapError(mapStoreError("List intake cursors")));

    return rows
      .filter((row) => {
        if (filter?.projectId !== undefined && row.project_id !== filter.projectId) return false;
        if (filter?.pluginName !== undefined && row.plugin_name !== filter.pluginName) return false;
        return true;
      })
      .map(cursorOfRow);
  });

  const recordRateLimitBackoff: IntakeStorePort["Service"]["recordRateLimitBackoff"] = Effect.fn(
    "IntakeStore.recordRateLimitBackoff",
  )(function* (input) {
    const pluginName = input.pluginName.trim();
    if (pluginName.length === 0) {
      return yield* new IntakeStoreError({
        reason: "invalid_input",
        message: "pluginName must be non-empty.",
      });
    }
    if (!Number.isFinite(input.resetAtMs) || input.resetAtMs < 0) {
      return yield* new IntakeStoreError({
        reason: "invalid_input",
        message: `resetAtMs must be non-negative (got ${input.resetAtMs}).`,
      });
    }
    const nowMs = yield* currentTimeMs(input.nowMs);
    const resetAtMs = Math.trunc(input.resetAtMs);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existingRows = yield* sql<CursorRow>`
            SELECT
              project_id, plugin_name, cursor_token, last_polled_at_ms,
              rate_limit_reset_at_ms, backoff_attempt, enabled, updated_at_ms
            FROM factory_intake_cursors
            WHERE project_id = ${input.projectId} AND plugin_name = ${pluginName}
          `;
          const existing = existingRows[0];
          const nextAttempt = (existing?.backoff_attempt ?? 0) + 1;
          const preservedCursorToken = existing?.cursor_token ?? null;
          const preservedLastPolled = existing?.last_polled_at_ms ?? null;
          const preservedEnabled = existing?.enabled ?? 1;

          yield* sql`
            INSERT INTO factory_intake_cursors (
              project_id, plugin_name, cursor_token, last_polled_at_ms,
              rate_limit_reset_at_ms, backoff_attempt, enabled, updated_at_ms
            ) VALUES (
              ${input.projectId}, ${pluginName}, ${preservedCursorToken}, ${preservedLastPolled},
              ${resetAtMs}, ${nextAttempt}, ${preservedEnabled}, ${nowMs}
            )
            ON CONFLICT (project_id, plugin_name) DO UPDATE SET
              rate_limit_reset_at_ms = excluded.rate_limit_reset_at_ms,
              backoff_attempt = excluded.backoff_attempt,
              updated_at_ms = excluded.updated_at_ms
          `;

          return {
            projectId: input.projectId,
            pluginName: TrimmedNonEmptyString.make(pluginName),
            cursorToken: preservedCursorToken,
            lastPolledAtMs: preservedLastPolled,
            rateLimitResetAtMs: resetAtMs,
            backoffAttempt: nextAttempt,
            enabled: preservedEnabled === 1,
          } satisfies IntakeCursorState;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Record rate limit backoff")));
  });

  const listWorkItems: IntakeStorePort["Service"]["listWorkItems"] = Effect.fn(
    "IntakeStore.listWorkItems",
  )(function* (filter) {
    const rows = yield* sql<WorkItemRow>`
      SELECT
        work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
        idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
        redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
        occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms
      FROM factory_work_items
      ORDER BY updated_at_ms DESC, work_item_id ASC
    `.pipe(Effect.mapError(mapStoreError("List intake work items")));

    const filtered = rows
      .filter((row) => {
        if (filter?.projectId !== undefined && row.project_id !== filter.projectId) return false;
        if (filter?.source !== undefined && row.source !== filter.source) return false;
        if (filter?.severity !== undefined && row.severity !== filter.severity) return false;
        return true;
      })
      .map(workItemOfRow);

    if (filter?.limit !== undefined) {
      return filtered.slice(0, Math.max(0, Math.trunc(filter.limit)));
    }
    return filtered;
  });

  const getWorkItem: IntakeStorePort["Service"]["getWorkItem"] = Effect.fn(
    "IntakeStore.getWorkItem",
  )(function* (workItemId) {
    const rows = yield* sql<WorkItemRow>`
      SELECT
        work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
        idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
        redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
        occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms
      FROM factory_work_items
      WHERE work_item_id = ${workItemId}
    `.pipe(Effect.mapError(mapStoreError("Get intake work item")));

    return rows[0] === undefined ? Option.none() : Option.some(workItemOfRow(rows[0]));
  });

  const recordWebhookReceipt: IntakeStorePort["Service"]["recordWebhookReceipt"] = Effect.fn(
    "IntakeStore.recordWebhookReceipt",
  )(function* (input) {
    const pluginName = input.pluginName.trim();
    if (pluginName.length === 0) {
      return yield* new IntakeStoreError({
        reason: "invalid_input",
        message: "pluginName must be non-empty.",
      });
    }
    if (!SHA256_HEX_RE.test(input.payloadSha256)) {
      return yield* new IntakeStoreError({
        reason: "invalid_input",
        message: "payloadSha256 must be a 64-character lowercase SHA-256 hex digest.",
      });
    }
    const nowMs = yield* currentTimeMs(input.receivedAtMs);
    const receiptId = input.receiptId?.trim() || `wh:${NodeCrypto.randomUUID()}`;
    const deliveryId =
      input.deliveryId === null || input.deliveryId.trim().length === 0
        ? null
        : input.deliveryId.trim();
    const workItemIds = [...input.workItemIds];

    yield* sql`
      INSERT INTO factory_intake_webhook_receipts (
        receipt_id, project_id, plugin_name, delivery_id, payload_sha256,
        verified, work_item_ids_json, received_at_ms
      ) VALUES (
        ${receiptId}, ${input.projectId}, ${pluginName}, ${deliveryId},
        ${input.payloadSha256}, ${input.verified ? 1 : 0},
        ${encodeWorkItemIdsJson(workItemIds)}, ${nowMs}
      )
    `.pipe(Effect.mapError(mapStoreError("Record webhook receipt")));

    return {
      receiptId,
      projectId: input.projectId,
      pluginName,
      deliveryId,
      payloadSha256: input.payloadSha256,
      verified: input.verified,
      workItemIds,
      receivedAtMs: nowMs,
    } satisfies WebhookReceiptRecord;
  });

  const findWebhookReceiptByDeliveryId: NonNullable<
    IntakeStorePort["Service"]["findWebhookReceiptByDeliveryId"]
  > = Effect.fn("IntakeStore.findWebhookReceiptByDeliveryId")(
    function* (projectId, pluginName, deliveryId) {
      const trimmedPlugin = pluginName.trim();
      const trimmedDelivery = deliveryId.trim();
      if (trimmedPlugin.length === 0 || trimmedDelivery.length === 0) {
        return Option.none();
      }
      const rows = yield* sql<{
        readonly receipt_id: string;
        readonly project_id: string;
        readonly plugin_name: string;
        readonly delivery_id: string | null;
        readonly payload_sha256: string;
        readonly verified: number;
        readonly work_item_ids_json: string;
        readonly received_at_ms: number;
      }>`
      SELECT
        receipt_id, project_id, plugin_name, delivery_id, payload_sha256,
        verified, work_item_ids_json, received_at_ms
      FROM factory_intake_webhook_receipts
      WHERE project_id = ${projectId}
        AND plugin_name = ${trimmedPlugin}
        AND delivery_id = ${trimmedDelivery}
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Lookup webhook receipt by deliveryId")));
      const row = rows[0];
      if (row === undefined) return Option.none();
      return Option.some({
        receiptId: row.receipt_id,
        projectId: ProjectId.make(row.project_id),
        pluginName: row.plugin_name,
        deliveryId: row.delivery_id,
        payloadSha256: row.payload_sha256,
        verified: row.verified === 1,
        workItemIds: [...decodeWorkItemIdsJson(row.work_item_ids_json)],
        receivedAtMs: row.received_at_ms,
      } satisfies WebhookReceiptRecord);
    },
  );

  return IntakeStorePort.of({
    ingestBatchAtomic,
    claimPendingOutbox,
    markOutboxDispatched,
    markOutboxFailed,
    getCursor,
    listCursors,
    recordRateLimitBackoff,
    listWorkItems,
    getWorkItem,
    recordWebhookReceipt,
    findWebhookReceiptByDeliveryId,
  });
});

export const layerWith = (
  options?: IntakeStoreOptions,
): Layer.Layer<IntakeStorePort, never, SqlClient.SqlClient> =>
  Layer.effect(IntakeStorePort, make(options));

export const layer: Layer.Layer<IntakeStorePort, never, SqlClient.SqlClient> = layerWith();
