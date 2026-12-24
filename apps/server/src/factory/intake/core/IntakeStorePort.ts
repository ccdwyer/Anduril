import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import type {
  ExternalPayloadRef,
  FactoryWorkItem,
  IntakeCursorState,
  IntakeOutboxId,
  IntakeSeverity,
  IntakeTriggerKind,
  WorkItemId,
} from "@t3tools/contracts/factoryIntake";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const DEFAULT_WORKFLOW_NAME = "factory.intake.triage";

export class IntakeStoreError extends Schema.TaggedError<IntakeStoreError>()("IntakeStoreError", {
  reason: Schema.Literals(["not_found", "invalid_input", "conflict", "store"]),
  message: Schema.String,
}) {}

/** Pre-redacted work item input committed atomically inside `ingestBatchAtomic`. */
export interface IntakeBatchItemInput {
  readonly workItemId?: WorkItemId;
  readonly requestId?: FactoryRequestId;
  readonly projectId: ProjectId;
  readonly source: string;
  readonly incidentKey: string;
  readonly occurrenceKey: string;
  readonly trigger: IntakeTriggerKind;
  readonly idempotencyKey: string;
  readonly redactedSummary: string;
  readonly sourceRecordUrl: string | null;
  readonly externalPayloadRef: ExternalPayloadRef;
  readonly severity: IntakeSeverity;
  readonly kind?: "bug";
  readonly observedAtMs: number;
  readonly firstSeenAtMs?: number;
  readonly workflowName?: string;
  readonly workflowVersion?: number;
  readonly outboxPayload?: Schema.Json;
}

export interface IngestBatchAtomicInput {
  readonly projectId: ProjectId;
  readonly pluginName: string;
  readonly items: ReadonlyArray<IntakeBatchItemInput>;
  readonly webhookReceipt?: { readonly deliveryId: string; readonly payloadSha256: string };
  /** When `advanceCursor` is true, updates `factory_intake_cursors.cursor_token` in the same tx. */
  readonly nextCursorToken?: string | null;
  readonly rateLimitResetAtMs?: number;
  /** Optional CAS expected current cursor token; fails with `conflict` if another poller updated it. */
  readonly expectedCursorToken?: string | null;
  /** Includes pauses and rate limits that can change without moving the continuation token. */
  readonly expectedCursor?: IntakeCursorState | null;
  readonly advanceCursor?: boolean;
  readonly enabled?: boolean;
  readonly nowMs?: number;
}

export interface IngestBatchAtomicResult {
  readonly workItems: ReadonlyArray<FactoryWorkItem>;
  readonly createdCount: number;
  readonly deduplicatedCount: number;
  readonly outboxIds: ReadonlyArray<IntakeOutboxId>;
  readonly cursor: IntakeCursorState;
}

export type IntakeOutboxStatus = "pending" | "claimed" | "dispatched" | "failed";

export interface IntakeOutboxRow {
  readonly outboxId: IntakeOutboxId;
  readonly workItemId: WorkItemId;
  readonly projectId: ProjectId;
  readonly idempotencyKey: string;
  readonly workflowName: string;
  readonly workflowVersion: number;
  readonly payload: Schema.Json;
  readonly status: IntakeOutboxStatus;
  readonly attempts: number;
  readonly claimedAtMs: number | null;
  readonly dispatchedRunId: FactoryRunId | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ClaimPendingOutboxOptions {
  readonly activeProjects?: ReadonlyMap<ProjectId, WorkItemId>;
  /** Never retry a claim from the same drain, even when admission outlives the lease. */
  readonly reclaimBeforeMs?: number;
  /** Reclaim at once a claim from before this boot whose step receipt is already settled. */
  readonly orphanedBeforeMs?: number;
  readonly limit?: number;
  readonly nowMs?: number;
}

export interface MarkOutboxDispatchedInput {
  readonly outboxId: IntakeOutboxId;
  readonly workflowRunId: FactoryRunId;
  readonly requestId?: FactoryRequestId | null;
  /** Optional CAS expected `claimed_at_ms` from the active claim. */
  readonly expectedClaimedAtMs?: number | null;
  readonly nowMs?: number;
}

export interface MarkOutboxFailedInput {
  /** A permanent rejection requires a new submission, even if access is later restored. */
  readonly terminal?: boolean;
  /** Why the start failed. Project owners see it on the board. */
  readonly message?: string;
  readonly outboxId: IntakeOutboxId;
  readonly expectedClaimedAtMs?: number | null;
  readonly nowMs?: number;
}

export interface ListCursorsFilter {
  /** Apply before limiting. An empty list grants no projects. */
  readonly allowedProjectIds?: readonly ProjectId[];
  readonly projectId?: ProjectId;
  readonly pluginName?: string;
}

export interface RecordRateLimitBackoffInput {
  readonly projectId: ProjectId;
  readonly pluginName: string;
  readonly resetAtMs: number;
  readonly nowMs?: number;
}

export interface ListWorkItemsFilter {
  readonly requestId?: FactoryRequestId;
  readonly oldestFirst?: boolean;
  readonly historySearch?: string;
  /** Leave out work whose outer run, interpreted run or execution has ended. Needs the run tables. */
  readonly openOnly?: boolean;
  /** Work items `openOnly` keeps although their run has ended. */
  readonly endedIds?: readonly WorkItemId[];
  /** Apply before limiting. An empty list grants no projects. */
  readonly allowedProjectIds?: readonly ProjectId[];
  readonly projectId?: ProjectId;
  readonly source?: string;
  readonly severity?: IntakeSeverity;
  readonly limit?: number;
  /** M5-1: work for these requests is listed before the rest, so a full page cannot drop it. */
  readonly firstRequestIds?: readonly string[];
}

export interface RecordWebhookReceiptInput {
  readonly receiptId?: string;
  readonly projectId: ProjectId;
  readonly pluginName: string;
  readonly deliveryId: string | null;
  readonly payloadSha256: string;
  readonly verified: boolean;
  readonly workItemIds: ReadonlyArray<WorkItemId>;
  readonly receivedAtMs?: number;
}

export interface WebhookReceiptRecord {
  readonly receiptId: string;
  readonly projectId: ProjectId;
  readonly pluginName: string;
  readonly deliveryId: string | null;
  readonly payloadSha256: string;
  readonly verified: boolean;
  readonly workItemIds: ReadonlyArray<WorkItemId>;
  readonly receivedAtMs: number;
}

/**
 * C2-3 / C2-6 / C2-8 transactional intake store port.
 * `ingestBatchAtomic` commits work items, cursor advancement, and outbox rows in a single atomic
 * transaction so restart/replay faults never produce duplicate work items or lost triggers (`R20`).
 */
export class IntakeStorePort extends Context.Service<
  IntakeStorePort,
  {
    readonly ingestBatchAtomic: (
      input: IngestBatchAtomicInput,
    ) => Effect.Effect<IngestBatchAtomicResult, IntakeStoreError>;
    readonly claimPendingOutbox: (
      options?: ClaimPendingOutboxOptions,
    ) => Effect.Effect<ReadonlyArray<IntakeOutboxRow>, IntakeStoreError>;
    readonly markOutboxDispatched: (
      input: MarkOutboxDispatchedInput,
    ) => Effect.Effect<IntakeOutboxRow, IntakeStoreError>;
    readonly markOutboxFailed?: (
      input: MarkOutboxFailedInput,
    ) => Effect.Effect<IntakeOutboxRow, IntakeStoreError>;
    readonly getCursor: (
      projectId: ProjectId,
      pluginName: string,
    ) => Effect.Effect<Option.Option<IntakeCursorState>, IntakeStoreError>;
    readonly listCursors: (
      filter?: ListCursorsFilter,
    ) => Effect.Effect<ReadonlyArray<IntakeCursorState>, IntakeStoreError>;
    readonly recordRateLimitBackoff: (
      input: RecordRateLimitBackoffInput,
    ) => Effect.Effect<IntakeCursorState, IntakeStoreError>;
    readonly listWorkItems: (
      filter?: ListWorkItemsFilter,
    ) => Effect.Effect<ReadonlyArray<FactoryWorkItem>, IntakeStoreError>;
    readonly getWorkItem: (
      workItemId: WorkItemId,
    ) => Effect.Effect<Option.Option<FactoryWorkItem>, IntakeStoreError>;
    readonly recordWebhookReceipt: (
      input: RecordWebhookReceiptInput,
    ) => Effect.Effect<WebhookReceiptRecord, IntakeStoreError>;
    readonly findWebhookReceiptByDeliveryId?: (
      projectId: ProjectId,
      pluginName: string,
      deliveryId: string,
    ) => Effect.Effect<Option.Option<WebhookReceiptRecord>, IntakeStoreError>;
  }
>()("t3/factory/intake/core/IntakeStorePort") {}
