import { FactoryCoordinator } from "../../FactoryCoordinator.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Random UUID generation for work items, outbox rows, and webhook receipts.
import * as NodeCrypto from "node:crypto";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { LOCAL_COORDINATOR_WORKER_ID } from "@t3tools/contracts/factoryFleet";
import {
  IntakeOutboxId,
  WorkItemId,
  formatIntakeIdempotencyKey,
  type FactoryWorkItem,
  type FactoryWorkItemOperation,
  type IntakeCursorState,
  type IntakeSeverity,
  type IntakeTriggerKind,
} from "@t3tools/contracts/factoryIntake";
import { FactoryVerifierHold } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId, type FactoryControlMode } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import { waitingBuilders } from "../../distributed/BuilderChoice.ts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import {
  DEFAULT_WORKFLOW_NAME,
  IntakeStoreError,
  IntakeStorePort,
  type IntakeBatchItemInput,
  type IntakeOutboxRow,
  type IntakeOutboxStatus,
  type WebhookReceiptRecord,
} from "./IntakeStorePort.ts";
import { readWebBuild, webVerifierEnabled } from "../../roles/ProjectReadiness.ts";
import { queuedBriefChanged } from "../../roles/RequestRoot.ts";
import { deferredBuildHeld } from "../../collaboration/RequestSettled.ts";
import { resolveServerProjectWorkspaceBinding } from "../../execution/ProjectWorkspaceBinding.ts";
import { readControlMode } from "../../steering/FactoryDrainControl.ts";
import { dispatchHash } from "../../execution/DispatchIdentity.ts";
import { MAX_PARALLEL_BUILDS } from "./IntakeOutboxWorker.ts";
import { FEATURE_WAIT } from "../../features/FeatureAdmission.ts";
import { checkoutUnavailable, repositoryChanged, repositoryDigest } from "./RepositorySetup.ts";
import {
  mobilePlatforms,
  mobileRefusal,
  readMobileVerifier,
  type MobilePlatform,
} from "../manual/MobileVerifierReadiness.ts";
import { webVerifierRefusals } from "../manual/ManualPmPushPlugin.ts";
import { MAX_INTAKE_IDENTIFIER_LENGTH, redactIdentifier } from "../redaction/PayloadRedactor.ts";
import { LOCAL_COORDINATOR_PAUSED } from "../../execution/LocalCoordinatorWorker.ts";

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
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
  readonly pm_actor_id?: string | null;
  readonly ticket_kind?: string | null;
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

const isActorId = Schema.is(SteeringAuthorId);
const manualOrigin = Schema.decodeUnknownOption(Schema.Struct({ pmActorId: SteeringAuthorId }));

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
  ...(isActorId(row.pm_actor_id) ? { pmActorId: row.pm_actor_id } : {}),
  ...(row.ticket_kind === "bug" || row.ticket_kind === "not_bug" ? { kind: row.ticket_kind } : {}),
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
  if (!item.idempotencyKey.isWellFormed()) {
    return "Idempotency key must match canonical formatIntakeIdempotencyKey encoding.";
  }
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
    !Number.isSafeInteger(item.externalPayloadRef.redactedFieldCount) ||
    item.externalPayloadRef.redactedFieldCount < 0
  ) {
    return new IntakeStoreError({
      reason: "invalid_input",
      message: "externalPayloadRef.redactedFieldCount must be a non-negative integer.",
    });
  }
  for (const field of ["observedAtMs", "firstSeenAtMs"] as const) {
    const value = item[field];
    if (field === "firstSeenAtMs" && value === undefined) continue;
    if (typeof value !== "number" || value < 0 || !Number.isSafeInteger(Math.trunc(value))) {
      return new IntakeStoreError({
        reason: "invalid_input",
        message: `${field} must represent a non-negative safe millisecond timestamp.`,
      });
    }
  }
  return null;
};

const matchesNodeAttempt = (sql: SqlClient.SqlClient) => sql`
  x.correlation_id=c.correlation_id AND x.project_id=c.project_id AND x.request_id=c.request_id
    AND x.node_id=r.current_node_id AND x.input_digest IS NOT NULL
    AND x.attempt_id IN (r.run_id||':'||x.node_id, r.run_id||':'||x.node_id||':repair')`;

// A schema correction runs in the original thread after its first answer settled.
// Only the correction can still be outstanding once both attempts exist.
const currentDispatchId = (sql: SqlClient.SqlClient) => sql`(
  SELECT x.dispatch_id FROM factory_dispatch_outbox x WHERE ${matchesNodeAttempt(sql)}
  ORDER BY x.attempt_id DESC LIMIT 1)`;

const nodeDispatch = (
  sql: SqlClient.SqlClient,
  purpose: "budget" | "reclaim" | "retry" = "budget",
) => {
  // A reserved correction must not hide an accepted answer from receipt readback.
  // The dispatcher checks the cap again before launching any new turn.
  if (purpose === "budget") {
    return sql`EXISTS (SELECT 1 FROM factory_dispatch_outbox x
      WHERE ${matchesNodeAttempt(sql)} AND x.turn_id IS NOT NULL)`;
  }
  // A stale claim gets one lookup of a lost acceptance. Only live or successful turns keep retrying.
  const eligible =
    purpose === "reclaim"
      ? sql`d.turn_id IS NOT NULL OR (d.status='reserved' AND d.settled_at_ms IS NULL)`
      : sql`d.turn_id IS NOT NULL AND d.status IN ('dispatched','completed')`;
  return sql`EXISTS (SELECT 1 FROM factory_dispatch_outbox d
    WHERE d.dispatch_id=${currentDispatchId(sql)} AND (${eligible}))`;
};

// BudgetTracker checks request limits first, both on admission and after approval.
const budgetFields = (sql: SqlClient.SqlClient) => sql`
    CASE WHEN b.request_id IS NOT NULL THEN 'request' ELSE 'project' END AS scope,
    CASE WHEN b.request_id IS NOT NULL THEN COALESCE(b.exceeded_reason,'max_cost_usd')
      ELSE COALESCE(p.exceeded_reason,'max_cost_usd') END AS reason,
    COALESCE(b.updated_at_ms,p.updated_at_ms) AS updated_at_ms`;
const budgetTables = (sql: SqlClient.SqlClient) => sql`
  LEFT JOIN factory_org_request_budgets b ON b.project_id=c.project_id AND b.request_id=c.request_id
    AND (b.exceeded=1 OR b.max_cost_usd=0)
  LEFT JOIN factory_org_project_budgets p ON p.project_id=c.project_id
    AND (p.exceeded=1 OR p.max_cost_usd=0)`;

// Other requests can exhaust the project cap while this run is waiting for a different fix.
const budgetMarker = " [budget_cap_reached].";
export const admissionBudgetHolds = (sql: SqlClient.SqlClient, accepted = nodeDispatch(sql)) => sql`
  SELECT s.run_id, s.project_id, s.idempotency_key, s.workflow_name, ${budgetFields(sql)}
  FROM factory_workflow_starter_runs s
  JOIN factory_execution_correlations c ON c.outer_run_id=s.run_id AND c.project_id=s.project_id
  LEFT JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id
  ${budgetTables(sql)}
  WHERE s.status='pending' AND (s.error_message='[budget_cap_reached]'
    OR substr(s.error_message,${-budgetMarker.length})=${budgetMarker})
    AND c.status NOT IN ('cancelled','failed','merged','superseded','timed_out','budget_exceeded')
    AND (r.run_id IS NULL OR (r.project_id=s.project_id AND r.status='running'))
    AND NOT ${accepted}
    AND (b.request_id IS NOT NULL OR p.project_id IS NOT NULL)`;

const pendingStartError = (sql: SqlClient.SqlClient) => sql`(
  SELECT s.error_message FROM factory_workflow_starter_runs s
  WHERE s.project_id=factory_intake_outbox.project_id AND s.workflow_name=factory_intake_outbox.workflow_name
    AND s.idempotency_key=factory_intake_outbox.idempotency_key
    AND s.status='pending'
)`;

// Recheck an unavailable checkout on the normal retry interval, outside the SQL writer.
const checkoutHeld = (sql: SqlClient.SqlClient) =>
  sql`(${pendingStartError(sql)} IS ${checkoutUnavailable})`;
const setupRefusals = encodeJsonValue([
  FEATURE_WAIT,
  checkoutUnavailable,
  repositoryChanged,
  LOCAL_COORDINATOR_PAUSED,
  ...Object.values(webVerifierRefusals),
]);
// Setup may already be repaired by the time the worker releases or recovers its claim.
const refusedForSetup = (sql: SqlClient.SqlClient) =>
  sql`${pendingStartError(sql)} IN (SELECT value FROM json_each(${setupRefusals}))`;

const mobileMessages = mobilePlatforms.flatMap((platform) =>
  FactoryVerifierHold.literals.map((hold) => mobileRefusal(platform, hold)),
);
const mobileRefusals = encodeJsonValue(mobileMessages);
const verifierRefusals = encodeJsonValue([
  ...mobileMessages,
  ...Object.values(webVerifierRefusals),
]);
export const currentApprovalWakeup = (sql: SqlClient.SqlClient) =>
  sql`c.status IN ('running','waiting_approval') AND resume.wakeup_id=(
    SELECT a.wakeup_id FROM factory_approval_wakeups a
    WHERE a.correlation_id=c.correlation_id AND a.interpreted_run_id=r.run_id AND a.intent_revision=c.intent_revision
      AND (r.status='running' OR (r.status='waiting_approval' AND a.decision_id=r.pending_decision_id))
    ORDER BY a.created_at_ms DESC,a.wakeup_id DESC LIMIT 1)`;
export const approvalVerifierRefused = (sql: SqlClient.SqlClient) =>
  sql`resume.status='pending' AND EXISTS (SELECT 1 FROM json_each(${verifierRefusals}) e
    WHERE substr(resume.last_error,-length(e.value))=e.value) AND NOT ${nodeDispatch(sql)}`;
const refusedForMobile = (sql: SqlClient.SqlClient) =>
  sql`EXISTS (SELECT 1 FROM json_each(${mobileRefusals}) WHERE substr(${pendingStartError(sql)}, -length(value))=value)`;

export const approvalBudgetHolds = (sql: SqlClient.SqlClient) => sql`
  SELECT a.wakeup_id, c.outer_run_id AS run_id, ${budgetFields(sql)}
  FROM factory_approval_wakeups a
  JOIN factory_execution_correlations c ON c.correlation_id=a.correlation_id
    AND c.interpreted_run_id=a.interpreted_run_id AND c.intent_revision=a.intent_revision
  JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id AND r.project_id=c.project_id
  ${budgetTables(sql)}
  WHERE a.status='pending' AND substr(a.last_error,${-budgetMarker.length})=${budgetMarker}
    AND c.status IN ('running','waiting_approval') AND r.status IN ('running','waiting_approval')
    AND NOT ${nodeDispatch(sql)}
    AND (b.request_id IS NOT NULL OR p.project_id IS NOT NULL)`;

// Reservations and member limits can pause a turn without setting a project or request cap.
const ledgerBudgetRefusal = (sql: SqlClient.SqlClient, error = sql`s.error_message`) =>
  sql`(${error} GLOB '* failed (budget_cap_reached): Member spending limit reached for this project.'
    OR ${error} GLOB '* failed (budget_cap_reached): Member budget is awaiting settlement of a previous turn.'
    OR ${error} GLOB '* failed (budget_cap_reached): A project with member limits requires an authenticated request owner.'
    OR ${error} GLOB '* failed (budget_cap_reached): Budget reserved by *. Reconcile that turn before retrying.')`;

export const pendingLedgerBudgetRetry = (sql: SqlClient.SqlClient) =>
  sql`c.status IN ('running','waiting_approval') AND (r.status IS NULL OR r.status IN ('running','waiting_approval'))
    AND ((o.status='claimed' AND s.run_id=c.outer_run_id AND s.status='pending' AND ${ledgerBudgetRefusal(sql)})
      OR (resume.status='pending' AND substr(resume.last_error,${-budgetMarker.length})=${budgetMarker}))
    AND NOT ${nodeDispatch(sql)}`;

const retryableRefusal = (sql: SqlClient.SqlClient) =>
  sql`(${refusedForSetup(sql)} OR ${refusedForMobile(sql)}
    OR ${pendingStartError(sql)} GLOB '*Check the second review in Project setup.'
    OR ${pendingStartError(sql)} GLOB '* failed (effort_unavailable): *'
    OR substr(${pendingStartError(sql)}, ${-budgetMarker.length})=${budgetMarker}
    OR ${ledgerBudgetRefusal(sql, pendingStartError(sql))})`;

const hasStartReceipt = (sql: SqlClient.SqlClient, admitted = sql`0`) =>
  sql`EXISTS (SELECT 1 FROM factory_workflow_starter_runs s
    WHERE s.workflow_name=factory_intake_outbox.workflow_name AND s.idempotency_key=factory_intake_outbox.idempotency_key
      AND s.project_id=factory_intake_outbox.project_id AND (s.status<>'pending' OR ${admitted}))`;

// Receipt recovery stays open under freeze. Drain also permits an admitted run to continue.
export function outboxHeldByControl(
  sql: SqlClient.SqlClient,
  mode: FactoryControlMode,
  hasStarter = true,
  hasExecution = true,
) {
  if (mode === "open") return sql`0`;
  if (!hasStarter) return sql`1`;
  const active =
    mode === "drain" && hasExecution
      ? sql`EXISTS (SELECT 1 FROM factory_execution_correlations c
          WHERE c.project_id=s.project_id AND c.outer_run_id=s.run_id AND c.interpreted_run_id IS NOT NULL)`
      : sql`0`;
  return sql`NOT ${hasStartReceipt(sql, active)}`;
}

// A setup refusal can reset attempts to zero. A starter still needs receipt recovery.
export const unstartedBriefChanged = (sql: SqlClient.SqlClient) => sql`
  o.status='pending' AND o.attempts=0 AND o.dispatched_run_id IS NULL
  AND w.source='manual' AND w.request_id IS NOT NULL AND w.workflow_run_id IS NULL
  AND json_type(o.payload_json,'$.intentRevision') IS 'integer' AND ${queuedBriefChanged(sql)}`;

// Intake-only stores can run without the workflow and organization migrations.
const outboxTables = Effect.fn("IntakeStore.outboxTables")(function* (sql: SqlClient.SqlClient) {
  const [tables] = yield* sql<{
    runs: number;
    effects: number;
    fleet: number;
    scheduler: number;
    quarantine: number;
    coordinator: number;
    budget: number;
    starter: number;
    steering: number;
    execution: number;
    interpreter: number;
    dispatch: number;
  }>`
    SELECT COUNT(*) FILTER (WHERE name='orchestration_v2_projection_runs') AS runs,
      COUNT(*) FILTER (WHERE name='orchestration_v2_effect_outbox') AS effects,
      COUNT(*) FILTER (WHERE name IN ('factory_fleet_workers','factory_fleet_leases')) AS fleet,
      COUNT(*) FILTER (WHERE name='factory_scheduler_slots') AS scheduler,
      COUNT(*) FILTER (WHERE name='factory_ingest_quarantine') AS quarantine,
      COUNT(*) FILTER (WHERE name='factory_requests') AS coordinator,
      COUNT(*) FILTER (WHERE name IN ('factory_steering_sql_migrations','factory_steering_control_changes')) AS steering,
      COUNT(*) FILTER (WHERE name='factory_execution_correlations') AS execution,
      COUNT(*) FILTER (WHERE name='factory_interpreter_runs') AS interpreter,
      COUNT(*) FILTER (WHERE name='factory_dispatch_outbox') AS dispatch,
      COUNT(*) FILTER (WHERE name='factory_workflow_starter_runs') AS starter,
      COUNT(*) FILTER (WHERE name IN ('factory_workflow_starter_runs','factory_execution_correlations',
        'factory_interpreter_runs','factory_org_request_budgets','factory_org_project_budgets')) AS budget
    FROM sqlite_schema WHERE type='table'`;
  return tables;
});

// Recovery ends the old run and enqueues its continuation in one commit.
// A claim can see either side, or a later continuation after another crash.
const turnState = Effect.fn("IntakeStore.turnState")(function* (
  sql: SqlClient.SqlClient,
  dispatch: {
    dispatchId: string;
    correlationId: string;
    stepId: string;
    threadId: string | null;
    turnId: string | null;
  },
  hasEffects: boolean,
) {
  // Acceptance can precede the write of the turn ID. Use the transport's original message.
  const message = dispatch.turnId === null ? `factory:${dispatchHash(dispatch)}` : null;
  const thread = dispatch.threadId ?? message;
  const match =
    message === null
      ? sql`run_id=${dispatch.turnId}`
      : sql`json_extract(payload_json,'$.userMessageId')=${message}`;
  const continuing = hasEffects
    ? sql`EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox e
        WHERE e.effect_id='effect:restart-continuation:'||chain.id AND e.thread_id=${thread}
          AND e.status IN ('pending','running'))`
    : sql`0`;
  // As in ProjectionStore, unary + drops TEXT affinity so both continuation index keys match.
  const [state] = yield* sql<{ live: number | null; ended: number | null }>`
    WITH RECURSIVE chain(id,status,held,ended) AS (
      SELECT run_id,status,payload_json->>'queueHeld',completed_at FROM orchestration_v2_projection_runs WHERE thread_id=${thread} AND ${match}
      UNION
      SELECT r.run_id,r.status,r.payload_json->>'queueHeld',r.completed_at FROM chain CROSS JOIN orchestration_v2_projection_runs r
        ON r.thread_id=${thread} AND json_valid(r.payload_json)
        AND json_extract(r.payload_json,'$.restartContinuationOfRunId')=+chain.id
        AND json_extract(r.payload_json,'$.userMessageId')='message:restart-continuation:'||chain.id
    )
    SELECT MAX(status IN ('preparing','starting','running','waiting')
      OR (status='queued' AND held IS NOT 1) OR ${continuing}) AS live,
      CASE WHEN MAX(status='queued')=0 THEN ROUND(unixepoch(MAX(ended),'subsec')*1000) END AS ended
    FROM chain`;
  return state;
});

export const readBuildOccupancy = Effect.fn("IntakeStore.readBuildOccupancy")(
  function* (
    sql: SqlClient.SqlClient,
    active: ReadonlyMap<ProjectId, WorkItemId>,
    bootMs: number,
    cutoff?: number,
    installed?: Effect.Success<ReturnType<typeof outboxTables>>,
    nowMs?: number,
  ) {
    const cutoffMs = cutoff ?? (yield* Clock.currentTimeMillis) - DEFAULT_STALE_CLAIM_TIMEOUT_MS;
    const tables = installed ?? (yield* outboxTables(sql));
    const projects = new Map(active);
    const running = new Set(active.values());
    const reclaimable: WorkItemId[] = [];
    const collectable: WorkItemId[] = [];
    const hasExecution =
      tables?.starter && tables.execution && tables.interpreter && tables.dispatch;
    const starter = tables?.starter
      ? sql`LEFT JOIN factory_workflow_starter_runs s
    ON s.workflow_name=o.workflow_name AND s.idempotency_key=o.idempotency_key AND s.project_id=o.project_id`
      : sql``;
    const execution = hasExecution
      ? sql`
    LEFT JOIN factory_execution_correlations c ON c.project_id=o.project_id AND c.outer_run_id=s.run_id
    LEFT JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id AND r.project_id=c.project_id
    LEFT JOIN factory_dispatch_outbox d ON d.dispatch_id=${currentDispatchId(sql)}`
      : sql``;
    const claims = yield* sql<{
      project: ProjectId;
      item: WorkItemId;
      claimed: number;
      unstarted: number;
      dispatchId: string | null;
      outstanding: number;
      correlationId: string;
      stepId: string;
      threadId: string | null;
      turnId: string | null;
    }>`
    SELECT o.project_id AS project,o.work_item_id AS item,o.claimed_at_ms AS claimed,
      o.last_error IS NULL AND o.claimed_at_ms<${bootMs} AND o.claimed_at_ms>${cutoffMs}
        ${tables?.starter ? sql`AND s.error_message IS NULL` : sql``} AS unstarted,
      ${
        hasExecution
          ? sql`d.dispatch_id AS dispatchId,d.correlation_id AS correlationId,d.step_id AS stepId,
        d.thread_id AS threadId,d.turn_id AS turnId,
        d.status IN ('reserved','dispatched') AND d.settled_at_ms IS NULL AS outstanding`
          : sql`NULL AS dispatchId`
      }
    FROM factory_intake_outbox o ${starter} ${execution}
    WHERE o.status='claimed' AND o.claimed_at_ms IS NOT NULL
      ${tables?.starter ? sql`AND (s.run_id IS NULL OR s.status='pending')` : sql``}
      ${
        hasExecution
          ? sql`AND (c.status IS NULL OR c.status='running') AND (r.status IS NULL OR r.status='running')`
          : sql``
      }
      AND (SELECT action FROM factory_intake_settlements WHERE outbox_id=o.outbox_id
        ORDER BY revision DESC LIMIT 1) IS NOT 'settle'
    ORDER BY o.created_at_ms,o.outbox_id`;
    // Collection can advance to a paid step. Resolve live owners first, even when
    // a younger request started while an older result was on hold.
    const waiting: Array<{ row: (typeof claims)[number]; ended: number | null }> = [];
    for (const row of claims) {
      if (active.get(row.project) === row.item) continue;
      const { dispatchId } = row;
      const state =
        dispatchId !== null && tables?.runs
          ? yield* turnState(sql, { ...row, dispatchId }, !!tables.effects)
          : undefined;
      if (row.outstanding && state?.live) {
        running.add(row.item);
        if (row.claimed <= cutoffMs && !active.has(row.project)) reclaimable.push(row.item);
        if (!projects.has(row.project)) projects.set(row.project, row.item);
      } else {
        waiting.push({ row, ended: state?.ended ?? null });
      }
    }
    for (const { row, ended } of waiting) {
      if (projects.has(row.project)) continue;
      // A fresh claim abandoned before its read has no recorded error. A failed
      // read or an expired post-turn claim consumes that recovery priority.
      if (ended != null && (row.claimed < ended || row.unstarted) && ended <= (nowMs ?? Infinity)) {
        const stale = row.claimed <= cutoffMs;
        // A message-only reservation still needs the normal lost-acceptance lookup.
        // Give it priority at expiry without accelerating a possible launch.
        if (row.turnId != null || stale) collectable.push(row.item);
        if (stale) continue;
      } else if (
        !row.unstarted ||
        row.turnId != null ||
        (row.dispatchId !== null && !row.outstanding)
      )
        continue;
      // A crash before launch preserves FIFO only until the original claim is eligible again.
      projects.set(row.project, row.item);
    }
    return { projects, running, reclaimable, collectable };
  },
  Effect.mapError(mapStoreError("Read recovering builds")),
);

// A placement and its lease occupy one slot. Also reserve room for builders
// preparing a checkout before LeaseStore can enforce the limit.
export const fullWorkerSlots = Effect.fn("IntakeStore.fullWorkerSlots")(
  function* (
    sql: SqlClient.SqlClient,
    running: Iterable<WorkItemId>,
    nowMs: number,
    installed?: Effect.Success<ReturnType<typeof outboxTables>>,
  ) {
    const tables = installed ?? (yield* outboxTables(sql));
    if (tables?.fleet !== 2) return;
    const worker = LOCAL_COORDINATOR_WORKER_ID;
    const placements = tables.scheduler
      ? sql`UNION SELECT slot_id FROM factory_scheduler_slots
      WHERE worker_id=${worker} AND pool_kind='headless' AND occupied_by_request_id IS NOT NULL`
      : sql``;
    const [full] = yield* sql<{ used: number }>`
      WITH leases AS (
        SELECT slot_id, project_id, request_id FROM factory_fleet_leases
        WHERE worker_id=${worker} AND pool_kind='headless' AND active=1
          AND released_at_ms IS NULL AND revoked_at_ms IS NULL AND expires_at_ms>${nowMs}
      ), occupancy AS (
        SELECT (SELECT COUNT(*) FROM (SELECT slot_id FROM leases ${placements}))
          + (SELECT COUNT(*) FROM factory_work_items w
            WHERE w.work_item_id IN (SELECT value FROM json_each(${encodeJsonValue([...running])}))
            AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.project_id=w.project_id AND l.request_id=w.request_id)) AS used
      )
      SELECT used FROM factory_fleet_workers, occupancy WHERE worker_id=${worker} AND status='active'
        AND headless_slots_total <= used
    `;
    return full?.used;
  },
  Effect.mapError(mapStoreError("Read local worker capacity")),
);

const outboxGuards = Effect.fn("IntakeStore.outboxGuards")(function* (
  sql: SqlClient.SqlClient,
  reclaim = false,
) {
  const tables = yield* outboxTables(sql);
  const accepted = tables?.dispatch ? nodeDispatch(sql) : sql`0`;
  const recoverable = tables?.dispatch ? nodeDispatch(sql, reclaim ? "reclaim" : "retry") : sql`0`;
  const budgetHeld =
    tables?.budget === 5
      ? sql`EXISTS (SELECT 1 FROM (${admissionBudgetHolds(sql, accepted)}) h
        WHERE h.project_id=factory_intake_outbox.project_id
          AND h.idempotency_key=factory_intake_outbox.idempotency_key
          AND h.workflow_name=factory_intake_outbox.workflow_name)`
      : sql`0`;
  const mode = tables?.steering ? yield* readControlMode(sql) : "open";
  const hasStarter = tables?.starter === 1;
  const controlHeld = outboxHeldByControl(sql, mode, hasStarter, !!tables?.execution);
  const interpreted =
    tables?.execution && tables.interpreter
      ? sql`EXISTS (SELECT 1 FROM factory_execution_correlations c
          JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id AND r.project_id=c.project_id
          WHERE c.project_id=s.project_id AND c.outer_run_id=s.run_id
            AND r.workflow_id=s.workflow_name AND (r.status<>'running' OR ${recoverable}))`
      : sql`0`;
  const receipt = hasStarter ? hasStartReceipt(sql, interpreted) : sql`0`;
  // This fast path can bypass fleet capacity. A completed answer can still need a
  // correction or advance to another step, so leave it to ordinary admission.
  const orphanedBefore = (bootMs: number) =>
    hasStarter && tables?.execution && tables.interpreter && tables.dispatch
      ? sql`(claimed_at_ms < ${bootMs} AND EXISTS (SELECT 1 FROM factory_workflow_starter_runs s
          JOIN factory_execution_correlations c ON c.project_id=s.project_id AND c.outer_run_id=s.run_id
          JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id AND r.project_id=c.project_id
          JOIN factory_dispatch_outbox d ON d.dispatch_id=${currentDispatchId(sql)}
          WHERE s.workflow_name=factory_intake_outbox.workflow_name
            AND s.idempotency_key=factory_intake_outbox.idempotency_key
            AND s.project_id=factory_intake_outbox.project_id AND s.status='pending'
            AND r.status='running' AND r.updated_at_ms < ${bootMs}
            AND d.created_at_ms < ${bootMs} AND d.settled_at_ms IS NOT NULL
            AND d.debit_pending=0 AND d.status<>'completed'))`
      : sql`0`;
  const staleBrief = tables?.coordinator
    ? sql`EXISTS (SELECT 1 FROM factory_intake_outbox o JOIN factory_work_items w
        ON w.work_item_id=o.work_item_id AND w.project_id=o.project_id AND w.idempotency_key=o.idempotency_key
        WHERE o.outbox_id=factory_intake_outbox.outbox_id AND ${unstartedBriefChanged(sql)}
          AND NOT ${hasStarter ? hasStartReceipt(sql, sql`1`) : sql`0`})`
    : sql`0`;
  return {
    tables,
    budgetHeld,
    controlHeld,
    orphanedBefore,
    quarantine: tables?.quarantine,
    hasStarter,
    receipt,
    staleBrief,
  };
});

const decodeTargets = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

// An expired claim may still need to start a build. A durable start receipt only needs acknowledgement.
export const readBuildHolds = Effect.fn("IntakeStore.readBuildHolds")(function* (
  sql: SqlClient.SqlClient,
  options:
    | { visibleIds: readonly WorkItemId[]; includeDispatched?: boolean }
    | { reclaimCutoffMs: number; hasStarter: boolean },
) {
  type Hold = NonNullable<FactoryWorkItemOperation["webVerifierHold"]>;
  const held = new Map<
    WorkItemId,
    Hold | "repository" | { mobileVerifierPlatform: MobilePlatform; mobileVerifierHold: Hold }
  >();
  const visibleIds = "visibleIds" in options ? options.visibleIds : undefined;
  if (visibleIds?.length === 0) return held;
  const cutoff =
    "reclaimCutoffMs" in options
      ? options.reclaimCutoffMs
      : (yield* Clock.currentTimeMillis) - DEFAULT_STALE_CLAIM_TIMEOUT_MS;
  const unstarted =
    "hasStarter" in options && !options.hasStarter ? sql`1` : sql`NOT ${hasStartReceipt(sql)}`;
  const checkout = "reclaimCutoffMs" in options ? sql`0` : checkoutHeld(sql);
  // Older outbox payloads lack the verifier hint. Keep their original starter digest on retries.
  const legacyHold =
    "hasStarter" in options && !options.hasStarter
      ? sql`0`
      : sql`json_type(payload_json,'$.requiresWebVerifier') IS NULL
      AND json_type(payload_json,'$.criteriaHash')='text'
      AND EXISTS (SELECT 1 FROM json_each(payload_json,'$.targetPlatforms') WHERE value='web')
      AND ${refusedForSetup(sql)}`;
  // Intake-only workers can lack interpreter tables. On the Board, check the
  // pinned steps and any nested builder refusal recorded on approval resume.
  const includeDispatched = "includeDispatched" in options && options.includeDispatched;
  const pinnedTargets = includeDispatched
    ? sql`CASE WHEN status='dispatched' AND json_extract(payload_json,'$.requiresWebVerifier')=1
        THEN json_extract(payload_json,'$.targetPlatforms')
        WHEN status='dispatched' AND json_type(payload_json,'$.requiresMobileVerifier') IS NULL THEN (
        SELECT (SELECT json_group_array(platform) FROM (
          SELECT value AS platform FROM json_each(factory_intake_outbox.payload_json,'$.targetPlatforms')
          UNION SELECT value FROM json_each(r.input_json,'$.targetPlatforms')
          UNION SELECT json_extract(value,'$.platform') FROM json_each(r.input_json,
            CASE WHEN json_type(r.input_json,'$.acceptedCriteria')='array' THEN '$.acceptedCriteria' ELSE '$.frozenCriteria' END)
            WHERE type='object'
        ) WHERE platform IN ('ios','android','web')) FROM factory_work_items w
        JOIN factory_execution_correlations c ON c.request_id=COALESCE(w.request_id,w.workflow_run_id) AND c.project_id=w.project_id
        JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id AND r.project_id=c.project_id
        LEFT JOIN factory_approval_wakeups resume ON ${currentApprovalWakeup(sql)}
        WHERE w.work_item_id=factory_intake_outbox.work_item_id AND w.project_id=factory_intake_outbox.project_id
          AND c.outer_run_id=factory_intake_outbox.dispatched_run_id AND r.status IN ('running','waiting_approval')
          AND (EXISTS (SELECT 1 FROM json_each(r.definition_snapshot_json,'$.nodes') n
                WHERE json_extract(n.value,'$.kind')='step' AND COALESCE(json_extract(n.value,'$.role'),'builder')='builder')
            OR ${approvalVerifierRefused(sql)})) END`
    : sql`NULL`;
  const legacyMobile =
    "hasStarter" in options && !options.hasStarter
      ? sql`0`
      : sql`CASE WHEN status<>'dispatched' AND json_type(payload_json,'$.requiresMobileVerifier') IS NULL
      AND json_type(payload_json,'$.criteriaHash')='text'
      AND EXISTS (SELECT 1 FROM json_each(payload_json,'$.targetPlatforms') WHERE value IN ('ios','android'))
      THEN ${refusedForMobile(sql)} ELSE 0 END`;
  const dispatched = includeDispatched ? sql`status='dispatched'` : sql`0`;
  const pending = yield* sql<{
    work_item_id: WorkItemId;
    needs_mobile: number;
    needs_web: number;
    targets: string;
    pinned_targets: string | null;
    project_id: ProjectId;
    repository_digest: string | null;
    checkout_held: number;
  }>`
    SELECT work_item_id, project_id, json_extract(payload_json,'$.repositoryDigest') AS repository_digest,
      ${checkout} AS checkout_held,
      (json_extract(payload_json,'$.requiresWebVerifier')=1 OR (${legacyHold})) AS needs_web,
      (json_extract(payload_json,'$.requiresMobileVerifier')=1 OR (${legacyMobile})) AS needs_mobile,
      ${pinnedTargets} AS pinned_targets,
      json_extract(payload_json,'$.targetPlatforms') AS targets
    FROM factory_intake_outbox
    WHERE (((status='pending' OR (status='claimed' AND (claimed_at_ms<=${cutoff} OR checkout_held)))
      AND ${unstarted}) OR (${dispatched}))
      AND (needs_web OR needs_mobile OR repository_digest IS NOT NULL OR (${dispatched}))
      ${visibleIds ? sql`AND work_item_id IN (SELECT value FROM json_each(${encodeJsonValue([...visibleIds])}))` : sql``}
  `.pipe(Effect.mapError(mapStoreError("Check build readiness")));
  if (!pending.length) return held;
  const enabled = yield* webVerifierEnabled;
  const projects = new Map<ProjectId, Hold | "configured">();
  const repositories = new Map<ProjectId, string | null>();
  const mobile = new Map<string, Hold | null>();
  for (const row of pending) {
    if (
      !row.needs_mobile &&
      !row.needs_web &&
      !row.pinned_targets &&
      row.repository_digest === null
    )
      continue;
    const targets =
      row.needs_mobile || row.pinned_targets
        ? Option.getOrUndefined(decodeTargets(row.pinned_targets ?? row.targets))
        : undefined;
    for (const platform of mobilePlatforms) {
      if (!targets?.includes(platform)) continue;
      const key = platform + ":" + row.project_id;
      let hold = mobile.get(key);
      if (hold === undefined) {
        hold = yield* readMobileVerifier(row.project_id, platform, sql);
        mobile.set(key, hold);
      }
      if (hold) {
        held.set(row.work_item_id, {
          mobileVerifierPlatform: platform,
          mobileVerifierHold: hold,
        });
        break;
      }
    }
    if (held.has(row.work_item_id)) continue;
    if (row.needs_web || targets?.includes("web")) {
      const setup =
        projects.get(row.project_id) ??
        (enabled ? yield* readWebBuild(row.project_id, sql) : "server");
      projects.set(row.project_id, setup);
      if (setup !== "configured") {
        held.set(row.work_item_id, setup);
        continue;
      }
    }
    if (row.checkout_held) held.set(row.work_item_id, "repository");
    else if (row.repository_digest !== null) {
      if (!repositories.has(row.project_id))
        repositories.set(
          row.project_id,
          repositoryDigest(
            yield* resolveServerProjectWorkspaceBinding(row.project_id, Option.some(sql)),
          ),
        );
      if (repositories.get(row.project_id) !== row.repository_digest)
        held.set(row.work_item_id, "repository");
    }
  }
  return held;
});

const make = Effect.fn("IntakeStore.make")(function* (options: IntakeStoreOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const originalActor = sql`CASE WHEN source='manual' AND request_id IS NOT NULL THEN (
    SELECT json_extract(o.payload_json, '$.pmActorId') FROM factory_intake_outbox o
    WHERE o.idempotency_key=factory_work_items.idempotency_key
      AND o.project_id=factory_work_items.project_id AND o.work_item_id=factory_work_items.work_item_id
  ) END AS pm_actor_id`;
  const coordinator = yield* Effect.serviceOption(FactoryCoordinator);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const notify = (projectId: ProjectId) =>
    Option.isSome(coordinator) ? coordinator.value.notifyProjectChange(projectId) : Effect.void;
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
            const redactedFieldCount =
              rawItem.externalPayloadRef.redactedFieldCount + extraRedactions;
            if (!Number.isSafeInteger(redactedFieldCount)) {
              return yield* new IntakeStoreError({
                reason: "invalid_input",
                message: "externalPayloadRef.redactedFieldCount must be a non-negative integer.",
              });
            }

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
                redactedFieldCount,
                vendorEventId: sanitizedVendorEventId,
              },
            };

            const legacyMatch =
              incidentRedacted.legacyPrefix || occurrenceRedacted.legacyPrefix
                ? sql`OR (project_id = ${item.projectId} AND source = ${item.source}
                      AND incident_key = ${incidentRedacted.legacyPrefix ?? item.incidentKey}
                      AND occurrence_key = ${occurrenceRedacted.legacyPrefix ?? item.occurrenceKey}
                      AND trigger_kind = ${item.trigger}
                      AND payload_digest_sha256 = ${item.externalPayloadRef.digestSha256})
                    ORDER BY idempotency_key = ${item.idempotencyKey} DESC`
                : sql``;
            // S2-24: Include trigger_kind in the work-item dedup lookup.
            let existingRows = yield* sql<WorkItemRow>`
              SELECT
                work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
                idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
                redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
                occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms, ticket_kind,
                ${originalActor}
              FROM factory_work_items
              WHERE (
                project_id = ${item.projectId}
                AND source = ${item.source}
                AND incident_key = ${item.incidentKey}
                AND occurrence_key = ${item.occurrenceKey}
                AND trigger_kind = ${item.trigger}
              ) OR idempotency_key = ${item.idempotencyKey}
              ${legacyMatch}
              LIMIT 1
            `;

            // S2-13 & R2-S2-15: Source-agnostic poll/webhook coalescing for initial fallback keys
            // (handles both Sentry `initial:issue:<incidentKey>` and Bugsnag `initial:error:<incidentKey>`)
            // against timestamp-keyed `initial:<iso>` items in either arrival order.
            if (existingRows[0] === undefined && item.trigger === "first_seen") {
              const issueFallbackKey = redactIdentifier(`initial:issue:${rawItem.incidentKey}`);
              const errorFallbackKey = redactIdentifier(`initial:error:${rawItem.incidentKey}`);
              const isFallbackKey =
                item.occurrenceKey === issueFallbackKey.text ||
                item.occurrenceKey === errorFallbackKey.text;
              if (isFallbackKey) {
                existingRows = yield* sql<WorkItemRow>`
                  SELECT
                    work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
                    idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
                    redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
                    occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms, ticket_kind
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
                    occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms, ticket_kind
                  FROM factory_work_items
                  WHERE project_id = ${item.projectId}
                    AND source = ${item.source}
                    AND incident_key = ${item.incidentKey}
                    AND occurrence_key IN (${issueFallbackKey.text}, ${errorFallbackKey.text},
                      ${issueFallbackKey.legacyPrefix ?? null}, ${errorFallbackKey.legacyPrefix ?? null})
                    AND trigger_kind = 'first_seen'
                  LIMIT 1
                `;
              }
            }
            const existing = existingRows[0];
            const pmActorId =
              item.source === "manual" && item.requestId
                ? Option.getOrUndefined(manualOrigin(item.outboxPayload))?.pmActorId
                : undefined;

            if (existing !== undefined) {
              if (
                item.source === "manual" &&
                (existing.request_id !== (item.requestId ?? null) ||
                  (existing.pm_actor_id ?? undefined) !== pmActorId ||
                  existing.payload_digest_sha256 !== item.externalPayloadRef.digestSha256)
              ) {
                return yield* new IntakeStoreError({
                  reason: "invalid_input",
                  message: "The submission ID was already used for a different request or payload.",
                });
              }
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
                occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms,
                ticket_kind
              ) VALUES (
                ${workItemId}, ${item.projectId}, ${item.source}, ${item.incidentKey},
                ${item.occurrenceKey}, ${item.trigger}, ${item.idempotencyKey}, ${redactedSummary},
                ${sourceRecordUrl}, ${item.externalPayloadRef.digestSha256},
                ${item.externalPayloadRef.redactedFieldCount}, ${vendorEventId}, ${item.severity},
                ${firstSeenAtMs}, ${lastSeenAtMs}, 1, ${null}, ${item.requestId ?? null}, ${nowMs}, ${nowMs},
                ${item.kind ?? null}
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
              requestId: item.requestId ?? null,
              ...(pmActorId ? { pmActorId } : {}),
              ...(item.kind ? { kind: item.kind } : {}),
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
            ((input.expectedCursor !== undefined &&
              !Equal.equals(
                existingCursor ? cursorOfRow(existingCursor) : null,
                input.expectedCursor,
              )) ||
              (input.expectedCursorToken !== undefined &&
                (existingCursor?.cursor_token ?? null) !== input.expectedCursorToken))
          ) {
            return yield* new IntakeStoreError({
              reason: "conflict",
              message: `Cursor for (${input.projectId}, ${pluginName}) changed concurrently.`,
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
          const nextRateLimitResetAtMs =
            input.rateLimitResetAtMs ??
            (clearExpiredBackoff ? null : (existingCursor?.rate_limit_reset_at_ms ?? null));
          const nextBackoffAttempt =
            (clearExpiredBackoff ? 0 : (existingCursor?.backoff_attempt ?? 0)) +
            (input.rateLimitResetAtMs === undefined ? 0 : 1);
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

          if (input.webhookReceipt) {
            yield* recordWebhookReceipt({
              ...input.webhookReceipt,
              projectId: input.projectId,
              pluginName,
              verified: true,
              workItemIds: workItems.map((item) => item.workItemId),
              receivedAtMs: nowMs,
            });
          }
          if (workItems.length) yield* notify(input.projectId);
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
    const reclaimCutoffMs = Math.min(
      nowMs - staleClaimTimeoutMs,
      (claimOptions?.reclaimBeforeMs ?? Infinity) - 1,
    );

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const active = claimOptions?.activeProjects;
          const freeProject = active?.size
            ? sql`project_id NOT IN (SELECT value FROM json_each(${encodeJsonValue([...active.keys()])}))`
            : sql`1`;
          if (active) {
            const [ready] = yield* sql`SELECT 1 FROM factory_intake_outbox
              WHERE status IN ('pending','claimed') AND ${freeProject} LIMIT 1`;
            if (!ready) return [];
          }
          const {
            tables,
            budgetHeld,
            controlHeld,
            orphanedBefore,
            quarantine,
            hasStarter,
            receipt,
            staleBrief,
          } = yield* outboxGuards(sql, true);
          const occupancy =
            claimOptions?.orphanedBeforeMs !== undefined
              ? yield* readBuildOccupancy(
                  sql,
                  active ?? new Map(),
                  claimOptions.orphanedBeforeMs,
                  reclaimCutoffMs,
                  tables,
                  nowMs,
                )
              : undefined;
          const full = (occupancy?.running.size ?? 0) >= MAX_PARALLEL_BUILDS;
          if (full && !occupancy?.reclaimable.length) return [];
          const freeAfterRecovery = occupancy?.projects.size
            ? sql`project_id NOT IN (SELECT value FROM json_each(${encodeJsonValue([...occupancy.projects.keys()])}))`
            : freeProject;
          const reclaim = occupancy?.reclaimable.length
            ? sql`work_item_id IN (SELECT value FROM json_each(${encodeJsonValue(occupancy.reclaimable)}))`
            : sql`0`;
          // Successful answers can advance the workflow or need a paid correction. Only
          // accelerate their read when there is room to run the normal admission path.
          const collect =
            !full && occupancy?.collectable.length
              ? sql`(claimed_at_ms < ${claimOptions?.reclaimBeforeMs ?? nowMs}
                    AND work_item_id IN (SELECT value FROM json_each(${encodeJsonValue(occupancy.collectable)})))`
              : sql`0`;
          const eligible = full ? reclaim : sql`(${freeAfterRecovery} OR ${reclaim} OR ${collect})`;
          const atCapacity =
            active &&
            (yield* fullWorkerSlots(sql, occupancy?.running ?? active.values(), nowMs, tables)) !==
              undefined;
          const orphaned =
            claimOptions?.orphanedBeforeMs === undefined
              ? sql`0`
              : orphanedBefore(claimOptions.orphanedBeforeMs);
          const held = yield* readBuildHolds(sql, { reclaimCutoffMs, hasStarter });
          // A deferred request's build keeps its place and is claimed at the first drain after
          // its time, or once someone resumes it.
          const deferred = yield* deferredBuildHeld(sql, nowMs);
          const setupHeld = held.size
            ? sql`work_item_id IN (SELECT value FROM json_each(${encodeJsonValue([...held.keys()])}))`
            : sql`0`;
          // A durable receipt still needs acknowledgement even on the last allowed attempt.
          const paused = sql`(${budgetHeld} OR ${setupHeld} OR ${controlHeld})`;
          const recoverable = hasStarter
            ? sql`(${paused} OR ${retryableRefusal(sql)} OR ${receipt})`
            : paused;
          const recovered = yield* sql<{ project_id: string }>`
            UPDATE factory_intake_outbox
            SET
              status = CASE WHEN ${recoverable} THEN 'claimed' ELSE 'failed' END,
              attempts = CASE WHEN ${recoverable} THEN attempts-1 ELSE attempts END,
              updated_at_ms = ${nowMs}
            WHERE status = 'claimed' AND ${freeProject}
              AND claimed_at_ms IS NOT NULL
              AND (claimed_at_ms <= ${reclaimCutoffMs} OR ${collect})
              AND attempts >= ${maxOutboxAttempts}
            RETURNING project_id
          `;
          for (const project of new Set(recovered.map((row) => row.project_id)))
            yield* notify(ProjectId.make(project));

          const available = quarantine
            ? sql`NOT EXISTS (SELECT 1 FROM factory_work_items w
                JOIN factory_ingest_quarantine q ON q.request_id=w.request_id AND q.project_id=w.project_id
                WHERE w.work_item_id=factory_intake_outbox.work_item_id
                  AND w.project_id=factory_intake_outbox.project_id AND q.released_at_ms IS NULL)`
            : sql`1`;
          // A settled orphan can lack a turn ID. Both it and a stale receipt can be
          // reconciled even when the dead process still occupies every worker slot.
          const capacity = atCapacity ? sql`(${receipt} OR ${orphaned})` : sql`1`;
          // Aggregate once per drain selection, never once per waiting request. Claims
          // survive acknowledgement and failure, so restarting preserves project order.
          const waiting = yield* waitingBuilders(sql).pipe(
            Effect.mapError(mapStoreError("Read builder choices")),
          );
          const builderAvailable = waiting.size
            ? sql`project_id NOT IN (SELECT value FROM json_each(${encodeJsonValue([...waiting.keys()])}))`
            : sql`1`;
          const candidates = yield* sql<OutboxDbRow>`
            SELECT
              outbox_id, work_item_id, project_id, idempotency_key, workflow_name,
              workflow_version, payload_json, status, attempts, claimed_at_ms,
              dispatched_run_id, created_at_ms, updated_at_ms
            FROM factory_intake_outbox
            LEFT JOIN (
              SELECT project_id AS claimed_project, MAX(claimed_at_ms) AS last_claim
              FROM factory_intake_outbox WHERE claimed_at_ms IS NOT NULL GROUP BY project_id
            ) ON claimed_project = factory_intake_outbox.project_id
            WHERE (
              (status = 'pending' AND ${builderAvailable})
              OR (status = 'claimed' AND claimed_at_ms IS NOT NULL
                AND (claimed_at_ms <= ${reclaimCutoffMs} OR ${orphaned} OR ${collect}))
            )
              AND ${eligible}
              AND ${capacity}
              AND attempts < ${maxOutboxAttempts}
              AND ${available}
              AND NOT ${staleBrief}
              AND NOT ${paused}
              AND NOT ${deferred}
              AND (SELECT action FROM factory_intake_settlements
                WHERE outbox_id=factory_intake_outbox.outbox_id ORDER BY revision DESC LIMIT 1) IS NOT 'settle'
            ORDER BY CASE WHEN ${collect} THEN 0 ELSE 1 END, last_claim ASC, created_at_ms ASC, outbox_id ASC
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
                last_error = NULL,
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
          for (const project of new Set(claimed.map((row) => row.projectId)))
            yield* notify(project);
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

    yield* notify(dispatched.projectId);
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

          let attempts = existing.attempts;
          let setupHeld = false;
          if (!input.terminal) {
            const { tables, budgetHeld, controlHeld, hasStarter, receipt } =
              yield* outboxGuards(sql);
            const held = yield* readBuildHolds(sql, {
              visibleIds: [WorkItemId.make(existing.work_item_id)],
              reclaimCutoffMs: existing.claimed_at_ms ?? -1,
              hasStarter,
            });
            setupHeld = held.size > 0;
            if (setupHeld) attempts = Math.max(0, attempts - 1);
            else if (hasStarter) {
              const [paused] = yield* sql`SELECT 1 FROM factory_intake_outbox
                WHERE outbox_id=${input.outboxId}
                  AND (${controlHeld} OR ${retryableRefusal(sql)}
                    OR (attempts>=${maxOutboxAttempts} AND (${budgetHeld} OR ${receipt})))`;
              // Acceptance lookup can time out before the turn ID is saved. Only a matching
              // live projection protects that reservation on its last attempt.
              if (
                paused ||
                (attempts >= maxOutboxAttempts &&
                  tables?.runs &&
                  (yield* readBuildOccupancy(sql, new Map(), 0, nowMs, tables)).running.has(
                    WorkItemId.make(existing.work_item_id),
                  ))
              ) {
                attempts = Math.max(0, attempts - 1);
              }
            }
          }
          const nextStatus: IntakeOutboxStatus = setupHeld
            ? "pending"
            : input.terminal || attempts >= maxOutboxAttempts
              ? "failed"
              : "claimed";
          const claimedAtMs = setupHeld ? null : existing.claimed_at_ms;

          const claim = input.expectedClaimedAtMs;
          const updated = yield* sql`
            UPDATE factory_intake_outbox
            SET status = ${nextStatus}, attempts = ${attempts}, claimed_at_ms = ${claimedAtMs}, updated_at_ms = ${nowMs},
              last_error = ${input.message ?? null}
            WHERE outbox_id = ${input.outboxId} AND status = 'claimed'
              ${claim == null ? sql`` : sql`AND claimed_at_ms = ${claim}`}
            RETURNING outbox_id
          `;
          if (updated.length === 0) {
            return yield* new IntakeStoreError({
              reason: "conflict",
              message: `Intake outbox row "${input.outboxId}" could not be marked failed (concurrent update).`,
            });
          }

          yield* notify(ProjectId.make(existing.project_id));
          return outboxOfRow({
            ...existing,
            attempts,
            claimed_at_ms: claimedAtMs,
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

  const projectFilters = (filter?: {
    projectId?: ProjectId;
    allowedProjectIds?: readonly ProjectId[];
  }) => [
    ...(filter?.projectId === undefined ? [] : [sql`project_id = ${filter.projectId}`]),
    ...(filter?.allowedProjectIds === undefined
      ? []
      : [
          sql`project_id IN (SELECT value FROM json_each(${encodeJsonValue([...filter.allowedProjectIds])}))`,
        ]),
  ];

  const listCursors: IntakeStorePort["Service"]["listCursors"] = Effect.fn(
    "IntakeStore.listCursors",
  )(function* (filter) {
    const rows = yield* sql<CursorRow>`
      SELECT
        project_id, plugin_name, cursor_token, last_polled_at_ms,
        rate_limit_reset_at_ms, backoff_attempt, enabled, updated_at_ms
      FROM factory_intake_cursors
      WHERE ${sql.and([
        ...projectFilters(filter),
        ...(filter?.pluginName === undefined ? [] : [sql`plugin_name = ${filter.pluginName}`]),
      ])}
      ORDER BY project_id ASC, plugin_name ASC
    `.pipe(Effect.mapError(mapStoreError("List intake cursors")));

    return rows.map(cursorOfRow);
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

  // Same terminal states as the board's finished operations: the starter, interpreter or execution.
  const ended = sql`('failed','timed_out','cancelled','budget_exceeded','completed','merged','superseded')`;
  const openWorkItem = sql`NOT EXISTS (
    SELECT 1 FROM factory_workflow_starter_runs s
    LEFT JOIN factory_execution_correlations c ON c.project_id=s.project_id AND c.outer_run_id=s.run_id
    LEFT JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id AND r.project_id=s.project_id
    WHERE s.idempotency_key=factory_work_items.idempotency_key AND s.project_id=factory_work_items.project_id
      AND (s.status IN ${ended} OR c.status IN ${ended} OR r.status IN ${ended})
  ) AND NOT EXISTS (
    SELECT 1 FROM factory_execution_correlations c
    LEFT JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id AND r.project_id=c.project_id
    WHERE c.project_id=factory_work_items.project_id AND c.outer_run_id=factory_work_items.workflow_run_id
      AND (c.status IN ${ended} OR r.status IN ${ended})
  ) AND NOT EXISTS (
    SELECT 1 FROM factory_execution_correlations later
    WHERE later.project_id=factory_work_items.project_id AND later.request_id=factory_work_items.request_id
      AND later.outer_run_id<>factory_work_items.workflow_run_id
      AND NOT EXISTS (SELECT 1 FROM factory_execution_correlations same
        WHERE same.project_id=later.project_id AND same.request_id=later.request_id
          AND same.outer_run_id=factory_work_items.workflow_run_id)
  )`;

  const listWorkItems: IntakeStorePort["Service"]["listWorkItems"] = Effect.fn(
    "IntakeStore.listWorkItems",
  )(function* (filter) {
    const requestId = filter?.requestId;
    const hasStarter =
      requestId !== undefined &&
      (yield* sql`SELECT 1 FROM sqlite_schema
      WHERE type='table' AND name='factory_workflow_starter_runs'`.pipe(
        Effect.mapError(mapStoreError("Check intake starter table")),
      )).length > 0;
    // Source tickets use their starter run as the request. UNION ALL keeps both
    // lookups indexed instead of scanning the project in update order.
    const items =
      requestId === undefined
        ? sql`factory_work_items`
        : sql`(
      SELECT * FROM factory_work_items WHERE request_id=${requestId}
      ${
        hasStarter
          ? sql`UNION ALL
        SELECT w.* FROM factory_workflow_starter_runs s
        JOIN factory_work_items w ON w.idempotency_key=s.idempotency_key AND w.project_id=s.project_id
        WHERE s.run_id=${requestId} AND w.request_id IS NULL`
          : sql``
      }
    ) AS factory_work_items`;
    // Rank text matches before the page boundary. The client also searches translated statuses and names.
    const terms = filter?.historySearch?.toLowerCase().match(/\S+/g);
    const rows = yield* sql<WorkItemRow>`
      SELECT
        work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
        idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
        redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
        occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms, ticket_kind,
        ${originalActor}
      FROM ${items}
      WHERE ${sql.and([
        ...projectFilters(filter),
        ...(filter?.source === undefined ? [] : [sql`source = ${filter.source}`]),
        ...(filter?.severity === undefined ? [] : [sql`severity = ${filter.severity}`]),
        ...(filter?.openOnly
          ? [
              filter.endedIds?.length
                ? sql`((${openWorkItem}) OR work_item_id IN
                    (SELECT value FROM json_each(${encodeJsonValue([...filter.endedIds])})))`
                : openWorkItem,
            ]
          : []),
      ])}
      ORDER BY ${
        terms?.length
          ? sql`NOT EXISTS (SELECT 1 FROM json_each(${encodeJsonValue(terms)}) term
              WHERE instr(lower(concat_ws(' ', redacted_summary, incident_key, work_item_id, project_id,
                source, severity, request_id, workflow_run_id)), term.value)=0) DESC,`
          : filter?.firstRequestIds?.length
            ? // Source intake has no request id; the board keys its run by the starter run instead.
              sql`COALESCE(request_id, (SELECT s.run_id FROM factory_workflow_starter_runs s
              WHERE s.idempotency_key=factory_work_items.idempotency_key
                AND s.project_id=factory_work_items.project_id LIMIT 1))
              IN (SELECT value FROM json_each(${encodeJsonValue([...filter.firstRequestIds])})) DESC,`
            : sql``
      } ${filter?.oldestFirst ? sql`created_at_ms ASC` : sql`updated_at_ms DESC`}, work_item_id ASC
      ${filter?.limit === undefined ? sql`` : sql`LIMIT ${Math.max(0, Math.trunc(filter.limit))}`}
    `.pipe(Effect.mapError(mapStoreError("List intake work items")));
    return rows.map(workItemOfRow);
  });

  const getWorkItem: IntakeStorePort["Service"]["getWorkItem"] = Effect.fn(
    "IntakeStore.getWorkItem",
  )(function* (workItemId) {
    const rows = yield* sql<WorkItemRow>`
      SELECT
        work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
        idempotency_key, redacted_summary, source_record_url, payload_digest_sha256,
        redacted_field_count, vendor_event_id, severity, first_seen_at_ms, last_seen_at_ms,
        occurrence_count, workflow_run_id, request_id, created_at_ms, updated_at_ms, ticket_kind,
        ${originalActor}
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
