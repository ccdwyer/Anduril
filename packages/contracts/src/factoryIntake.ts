import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FactoryRequestId, FactoryRunId } from "./factory.ts";
import { Sha256Hex } from "./factoryEvidence.ts";

/**
 * C2-1 / C2-2 / C2-3 / C2-6 / C2-8: Intake plugin work items, N11 idempotency keys,
 * durable cursors, manual PM push, and intake WS RPC contracts.
 *
 * `FactoryWorkItem` stores only redacted summaries and digest references (`externalPayloadRef`),
 * never raw vendor JSON payloads.
 */

export const WorkItemId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryWorkItemId"));
export type WorkItemId = typeof WorkItemId.Type;

export const IntakeOutboxId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryIntakeOutboxId"));
export type IntakeOutboxId = typeof IntakeOutboxId.Type;

export const IntakeSourceId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryIntakeSourceId"));
export type IntakeSourceId = typeof IntakeSourceId.Type;

export const IntakeTriggerKind = Schema.Literals(["first_seen", "reopened", "manual"]);
export type IntakeTriggerKind = typeof IntakeTriggerKind.Type;

export const IntakeSeverity = Schema.Literals(["critical", "high", "medium", "low", "info"]);
export type IntakeSeverity = typeof IntakeSeverity.Type;

/**
 * Exact N11 idempotency key components:
 * `installation / project / source / incidentKey / occurrenceKey / trigger`.
 */
export const IntakeIdempotencyKeyParts = Schema.Struct({
  installationId: TrimmedNonEmptyString,
  projectId: ProjectId,
  source: TrimmedNonEmptyString,
  incidentKey: TrimmedNonEmptyString,
  occurrenceKey: TrimmedNonEmptyString,
  trigger: IntakeTriggerKind,
});
export type IntakeIdempotencyKeyParts = typeof IntakeIdempotencyKeyParts.Type;

export const formatIntakeIdempotencyKey = (parts: IntakeIdempotencyKeyParts): string =>
  [
    parts.installationId,
    parts.projectId,
    parts.source,
    parts.incidentKey,
    parts.occurrenceKey,
    parts.trigger,
  ]
    .map(encodeURIComponent)
    .join("/");

/** Redacted payload reference persisted instead of raw vendor JSON (C2-8). */
export const ExternalPayloadRef = Schema.Struct({
  digestSha256: Sha256Hex,
  redactedFieldCount: NonNegativeInt,
  vendorEventId: Schema.NullOr(TrimmedNonEmptyString),
});
export type ExternalPayloadRef = typeof ExternalPayloadRef.Type;

/** Unified work-item contract for PM manual push, Bugsnag, Sentry, and external SDK plugins. */
export const FactoryWorkItem = Schema.Struct({
  workItemId: WorkItemId,
  projectId: ProjectId,
  source: TrimmedNonEmptyString,
  incidentKey: TrimmedNonEmptyString,
  occurrenceKey: TrimmedNonEmptyString,
  trigger: IntakeTriggerKind,
  idempotencyKey: TrimmedNonEmptyString,
  redactedSummary: Schema.String.check(Schema.isMaxLength(2_048)),
  sourceRecordUrl: Schema.NullOr(TrimmedNonEmptyString),
  externalPayloadRef: ExternalPayloadRef,
  severity: IntakeSeverity,
  firstSeenAtMs: NonNegativeInt,
  lastSeenAtMs: NonNegativeInt,
  occurrenceCount: PositiveInt,
  workflowRunId: Schema.NullOr(FactoryRunId),
  requestId: Schema.NullOr(FactoryRequestId),
  createdAtMs: NonNegativeInt,
  updatedAtMs: NonNegativeInt,
});
export type FactoryWorkItem = typeof FactoryWorkItem.Type;

/** Durable per-(project, plugin) intake polling cursor and rate-limit backoff state. */
export const IntakeCursorState = Schema.Struct({
  projectId: ProjectId,
  pluginName: TrimmedNonEmptyString,
  cursorToken: Schema.NullOr(Schema.String),
  lastPolledAtMs: Schema.NullOr(NonNegativeInt),
  rateLimitResetAtMs: Schema.NullOr(NonNegativeInt),
  backoffAttempt: NonNegativeInt,
  enabled: Schema.Boolean,
});
export type IntakeCursorState = typeof IntakeCursorState.Type;

/** PM manual push submission producing the unified `FactoryWorkItem` contract (C2-2). */
export const ManualPmPushInput = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  summary: Schema.String.check(Schema.isMaxLength(2_048)),
  severity: IntakeSeverity,
  targetPlatforms: Schema.Array(TrimmedNonEmptyString),
  clientSubmissionId: TrimmedNonEmptyString,
});
export type ManualPmPushInput = typeof ManualPmPushInput.Type;

export const FACTORY_INTAKE_WS_METHODS = {
  listWorkItems: "factory.intake.listWorkItems",
  getWorkItem: "factory.intake.getWorkItem",
  submitManualPush: "factory.intake.submitManualPush",
  listCursors: "factory.intake.listCursors",
  triggerPollNow: "factory.intake.triggerPollNow",
} as const;

export const FactoryIntakeListWorkItemsInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  source: Schema.optional(TrimmedNonEmptyString),
  severity: Schema.optional(IntakeSeverity),
  limit: Schema.optional(PositiveInt),
});
export type FactoryIntakeListWorkItemsInput = typeof FactoryIntakeListWorkItemsInput.Type;

export const FactoryIntakeListWorkItemsResult = Schema.Struct({
  workItems: Schema.Array(FactoryWorkItem),
});
export type FactoryIntakeListWorkItemsResult = typeof FactoryIntakeListWorkItemsResult.Type;

export const FactoryIntakeGetWorkItemInput = Schema.Struct({
  workItemId: WorkItemId,
});
export type FactoryIntakeGetWorkItemInput = typeof FactoryIntakeGetWorkItemInput.Type;

export const FactoryIntakeGetWorkItemResult = Schema.Struct({
  workItem: FactoryWorkItem,
});
export type FactoryIntakeGetWorkItemResult = typeof FactoryIntakeGetWorkItemResult.Type;

export const FactoryIntakeSubmitManualPushInput = ManualPmPushInput;
export type FactoryIntakeSubmitManualPushInput = typeof FactoryIntakeSubmitManualPushInput.Type;

export const FactoryIntakeSubmitManualPushResult = Schema.Struct({
  workItem: FactoryWorkItem,
  deduplicated: Schema.Boolean,
});
export type FactoryIntakeSubmitManualPushResult = typeof FactoryIntakeSubmitManualPushResult.Type;

export const FactoryIntakeListCursorsInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  pluginName: Schema.optional(TrimmedNonEmptyString),
});
export type FactoryIntakeListCursorsInput = typeof FactoryIntakeListCursorsInput.Type;

export const FactoryIntakeListCursorsResult = Schema.Struct({
  cursors: Schema.Array(IntakeCursorState),
});
export type FactoryIntakeListCursorsResult = typeof FactoryIntakeListCursorsResult.Type;

export const FactoryIntakeTriggerPollNowInput = Schema.Struct({
  projectId: ProjectId,
  pluginName: TrimmedNonEmptyString,
});
export type FactoryIntakeTriggerPollNowInput = typeof FactoryIntakeTriggerPollNowInput.Type;

export const FactoryIntakeTriggerPollNowResult = Schema.Struct({
  cursor: IntakeCursorState,
  ingestedCount: NonNegativeInt,
  deduplicatedCount: NonNegativeInt,
});
export type FactoryIntakeTriggerPollNowResult = typeof FactoryIntakeTriggerPollNowResult.Type;

export class FactoryIntakeError extends Schema.TaggedError<FactoryIntakeError>()(
  "FactoryIntakeError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "plugin_not_found",
      "plugin_disabled",
      "invalid_signature",
      "rate_limited",
      "invalid_input",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
  },
) {}
