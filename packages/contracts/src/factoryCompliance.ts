import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FactoryRequestId } from "./factory.ts";
import { ArtifactId, Sha256Hex } from "./factoryEvidence.ts";
import { SteeringAuthorId } from "./factorySteering.ts";

/**
 * Milestone E (`E-10`, `E-11`): Hash-chained compliance audit log, retention policies,
 * cascading artifact deletion, legal holds, and F4 read-only recovery mode after restore.
 */

export const AuditEventId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryAuditEventId"));
export type AuditEventId = typeof AuditEventId.Type;

export const LegalHoldId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryLegalHoldId"));
export type LegalHoldId = typeof LegalHoldId.Type;

export const BackupId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryBackupId"));
export type BackupId = typeof BackupId.Type;

export const AuditEventCategory = Schema.Literals([
  "command",
  "approval",
  "effect",
  "role",
  "credential",
  "authoring",
  "retention",
  "restore",
]);
export type AuditEventCategory = typeof AuditEventCategory.Type;

/**
 * E-11: Tamper-evident hash-chained audit ledger entry linking every command, approval, effect,
 * role change, credential event, authoring mutation, retention action, and restore event to an actor.
 */
export const AuditEventRecord = Schema.Struct({
  auditId: AuditEventId,
  seq: PositiveInt,
  actorId: SteeringAuthorId,
  projectId: Schema.NullOr(ProjectId),
  category: AuditEventCategory,
  entityId: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  payloadSha256: Sha256Hex,
  prevHash: Schema.NullOr(Sha256Hex),
  recordHash: Schema.optional(Sha256Hex),
  createdAtMs: NonNegativeInt,
});
export type AuditEventRecord = typeof AuditEventRecord.Type;

export const RetentionPolicy = Schema.Struct({
  projectId: ProjectId,
  ambientSnapshotRetentionDays: PositiveInt,
  artifactRetentionDays: PositiveInt,
  auditRetentionDays: PositiveInt,
  updatedAtMs: Schema.optional(NonNegativeInt),
});
export type RetentionPolicy = typeof RetentionPolicy.Type;

export const LegalHoldTargetKind = Schema.Literals(["request", "artifact", "decision"]);
export type LegalHoldTargetKind = typeof LegalHoldTargetKind.Type;

export const LegalHoldRecord = Schema.Struct({
  holdId: LegalHoldId,
  projectId: ProjectId,
  targetKind: LegalHoldTargetKind,
  targetId: TrimmedNonEmptyString,
  ownerId: SteeringAuthorId,
  reason: TrimmedNonEmptyString,
  createdAtMs: NonNegativeInt,
  releasedAtMs: Schema.NullOr(NonNegativeInt),
});
export type LegalHoldRecord = typeof LegalHoldRecord.Type;

/**
 * F4 ruling on `E-10`: after a point-in-time restore, the coordinator boots in
 * `read_only_recovery` until post-snapshot effects are reconciled (missing receipts never prove
 * nothing was sent).
 */
export const RecoveryModeKind = Schema.Literals(["normal", "read_only_recovery"]);
export type RecoveryModeKind = typeof RecoveryModeKind.Type;

export const CoordinatorRecoveryMode = Schema.Struct({
  mode: RecoveryModeKind,
  restoredFromBackupId: Schema.NullOr(BackupId),
  pendingReconciliationRequestIds: Schema.Array(FactoryRequestId),
  missingBlobCount: NonNegativeInt,
  enteredAtMs: Schema.optional(Schema.NullOr(NonNegativeInt)),
});
export type CoordinatorRecoveryMode = typeof CoordinatorRecoveryMode.Type;

export const AuditExportFormat = Schema.Literals(["json", "ndjson"]);
export type AuditExportFormat = typeof AuditExportFormat.Type;

export const FACTORY_COMPLIANCE_WS_METHODS = {
  queryAuditLog: "factory.compliance.queryAuditLog",
  exportAuditLog: "factory.compliance.exportAuditLog",
  setRetentionPolicy: "factory.compliance.setRetentionPolicy",
  requestArtifactDeletion: "factory.compliance.requestArtifactDeletion",
  createLegalHold: "factory.compliance.createLegalHold",
  releaseLegalHold: "factory.compliance.releaseLegalHold",
  getRecoveryStatus: "factory.compliance.getRecoveryStatus",
  markManualReconciliationComplete: "factory.compliance.markManualReconciliationComplete",
} as const;

export const FactoryComplianceQueryAuditLogInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  actorId: Schema.optional(SteeringAuthorId),
  category: Schema.optional(AuditEventCategory),
  entityId: Schema.optional(TrimmedNonEmptyString),
  sinceMs: Schema.optional(NonNegativeInt),
  untilMs: Schema.optional(NonNegativeInt),
  afterSeq: Schema.optional(NonNegativeInt),
  limit: Schema.optional(PositiveInt),
});
export type FactoryComplianceQueryAuditLogInput = typeof FactoryComplianceQueryAuditLogInput.Type;

export const FactoryComplianceQueryAuditLogResult = Schema.Struct({
  events: Schema.Array(AuditEventRecord),
  chainValid: Schema.Boolean,
});
export type FactoryComplianceQueryAuditLogResult = typeof FactoryComplianceQueryAuditLogResult.Type;

export const FactoryComplianceExportAuditLogInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  category: Schema.optional(AuditEventCategory),
  sinceMs: Schema.optional(NonNegativeInt),
  untilMs: Schema.optional(NonNegativeInt),
  format: Schema.optional(AuditExportFormat),
});
export type FactoryComplianceExportAuditLogInput = typeof FactoryComplianceExportAuditLogInput.Type;

export const FactoryComplianceExportAuditLogResult = Schema.Struct({
  format: AuditExportFormat,
  content: Schema.String,
  eventCount: NonNegativeInt,
  chainValid: Schema.Boolean,
  digestSha256: Sha256Hex,
  exportedAtMs: NonNegativeInt,
});
export type FactoryComplianceExportAuditLogResult =
  typeof FactoryComplianceExportAuditLogResult.Type;

export const FactoryComplianceSetRetentionPolicyInput = Schema.Struct({
  policy: RetentionPolicy,
});
export type FactoryComplianceSetRetentionPolicyInput =
  typeof FactoryComplianceSetRetentionPolicyInput.Type;

export const FactoryComplianceSetRetentionPolicyResult = Schema.Struct({
  policy: RetentionPolicy,
});
export type FactoryComplianceSetRetentionPolicyResult =
  typeof FactoryComplianceSetRetentionPolicyResult.Type;

export const FactoryComplianceRequestArtifactDeletionInput = Schema.Struct({
  projectId: ProjectId,
  artifactId: ArtifactId,
  reason: TrimmedNonEmptyString,
});
export type FactoryComplianceRequestArtifactDeletionInput =
  typeof FactoryComplianceRequestArtifactDeletionInput.Type;

export const FactoryComplianceRequestArtifactDeletionResult = Schema.Struct({
  artifactId: ArtifactId,
  deleted: Schema.Boolean,
  blockedByHoldId: Schema.NullOr(LegalHoldId),
  purgedDerivedCount: NonNegativeInt,
  tombstoneRecordedAtMs: Schema.NullOr(NonNegativeInt),
});
export type FactoryComplianceRequestArtifactDeletionResult =
  typeof FactoryComplianceRequestArtifactDeletionResult.Type;

export const FactoryComplianceCreateLegalHoldInput = Schema.Struct({
  projectId: ProjectId,
  targetKind: LegalHoldTargetKind,
  targetId: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
});
export type FactoryComplianceCreateLegalHoldInput =
  typeof FactoryComplianceCreateLegalHoldInput.Type;

export const FactoryComplianceCreateLegalHoldResult = Schema.Struct({
  hold: LegalHoldRecord,
});
export type FactoryComplianceCreateLegalHoldResult =
  typeof FactoryComplianceCreateLegalHoldResult.Type;

export const FactoryComplianceReleaseLegalHoldInput = Schema.Struct({
  projectId: ProjectId,
  holdId: LegalHoldId,
  reason: Schema.optional(TrimmedNonEmptyString),
});
export type FactoryComplianceReleaseLegalHoldInput =
  typeof FactoryComplianceReleaseLegalHoldInput.Type;

export const FactoryComplianceReleaseLegalHoldResult = Schema.Struct({
  hold: LegalHoldRecord,
});
export type FactoryComplianceReleaseLegalHoldResult =
  typeof FactoryComplianceReleaseLegalHoldResult.Type;

export const FactoryComplianceGetRecoveryStatusInput = Schema.Struct({});
export type FactoryComplianceGetRecoveryStatusInput =
  typeof FactoryComplianceGetRecoveryStatusInput.Type;

export const FactoryComplianceGetRecoveryStatusResult = Schema.Struct({
  recovery: CoordinatorRecoveryMode,
});
export type FactoryComplianceGetRecoveryStatusResult =
  typeof FactoryComplianceGetRecoveryStatusResult.Type;

export const FactoryComplianceMarkManualReconciliationCompleteInput = Schema.Struct({
  requestId: FactoryRequestId,
  note: TrimmedNonEmptyString,
});
export type FactoryComplianceMarkManualReconciliationCompleteInput =
  typeof FactoryComplianceMarkManualReconciliationCompleteInput.Type;

export const FactoryComplianceMarkManualReconciliationCompleteResult = Schema.Struct({
  requestId: FactoryRequestId,
  recovery: CoordinatorRecoveryMode,
  reconciledAtMs: NonNegativeInt,
});
export type FactoryComplianceMarkManualReconciliationCompleteResult =
  typeof FactoryComplianceMarkManualReconciliationCompleteResult.Type;

export class FactoryComplianceError extends Schema.TaggedError<FactoryComplianceError>()(
  "FactoryComplianceError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "legal_hold_active",
      "hash_chain_broken",
      "missing_blob",
      "read_only_recovery",
      "invalid_input",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
    holdId: Schema.optional(LegalHoldId),
  },
) {}
