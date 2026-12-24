import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  LegalHoldId,
  LegalHoldRecord,
  LegalHoldTargetKind,
  RetentionPolicy,
} from "@t3tools/contracts/factoryCompliance";
import type { ArtifactId } from "@t3tools/contracts/factoryEvidence";
import type { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class RetentionDeletionPortError extends Schema.TaggedError<RetentionDeletionPortError>()(
  "RetentionDeletionPortError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "legal_hold_active",
      "invalid_input",
      "store",
    ]),
    message: Schema.String,
    holdId: Schema.optional(Schema.String),
  },
) {}

export interface SnapshotSweepResult {
  readonly sweptSnapshotIds: ReadonlyArray<string>;
  readonly skippedUnderHoldIds: ReadonlyArray<string>;
  readonly sweptAtMs: number;
}

export interface DeleteArtifactCascadeInput {
  readonly projectId: ProjectId;
  readonly artifactId: ArtifactId;
  readonly actorId: SteeringAuthorId;
  readonly reason: string;
  readonly nowMs?: number;
}

export interface DeleteArtifactCascadeResult {
  readonly artifactId: ArtifactId;
  readonly deleted: boolean;
  readonly blockedByHoldId: LegalHoldId | null;
  readonly purgedDerivedCount: number;
  readonly tombstoneRecordedAtMs: number | null;
}

export interface PlaceLegalHoldInput {
  readonly projectId: ProjectId;
  readonly targetKind: LegalHoldTargetKind;
  readonly targetId: string;
  readonly ownerId: SteeringAuthorId;
  readonly reason: string;
  readonly nowMs?: number;
}

export interface ReleaseLegalHoldInput {
  readonly projectId: ProjectId;
  readonly holdId: LegalHoldId;
  readonly actorId: SteeringAuthorId;
  readonly reason?: string;
  readonly nowMs?: number;
}

export interface DeletionHookArtifactEvent {
  readonly artifactId: ArtifactId;
  readonly projectId: ProjectId | null;
  readonly actorId: SteeringAuthorId;
  readonly reason: string;
  readonly deletedAtMs: number;
}

export interface DeletionHookDecisionEvent {
  readonly decisionId: SteeringDecisionId;
  readonly projectId: ProjectId | null;
  readonly actorId: SteeringAuthorId;
  readonly reason: string;
  readonly deletedAtMs: number;
}

/**
 * E-11 / F-2 cascading deletion notification port.
 * Milestone E `ArtifactStore` / `CascadingDeleter` invokes this optional hook so derived copies
 * (thumbnails, caches) and Milestone F memory/FTS5 indices purge synchronously on deletion.
 */
export class DeletionHooksPort extends Context.Service<
  DeletionHooksPort,
  {
    readonly onArtifactDeleted: (
      event: DeletionHookArtifactEvent,
    ) => Effect.Effect<{ readonly purgedCount: number }, RetentionDeletionPortError>;
    readonly onDecisionDeleted: (
      event: DeletionHookDecisionEvent,
    ) => Effect.Effect<{ readonly purgedCount: number }, RetentionDeletionPortError>;
  }
>()("t3/factory/ops/retention/RetentionDeletionPort/DeletionHooksPort") {}

/**
 * E-11 port: retention sweeps for ambient snapshots, cascading artifact deletion with tombstones,
 * and legal hold enforcement blocking deletion until released by an authorized owner.
 */
export class RetentionDeletionPort extends Context.Service<
  RetentionDeletionPort,
  {
    readonly setRetentionPolicy: (
      policy: RetentionPolicy,
    ) => Effect.Effect<RetentionPolicy, RetentionDeletionPortError>;
    readonly getRetentionPolicy: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<RetentionPolicy>, RetentionDeletionPortError>;
    readonly sweepExpiredSnapshots: (
      nowMs: number,
      projectId?: ProjectId,
    ) => Effect.Effect<SnapshotSweepResult, RetentionDeletionPortError>;
    readonly deleteArtifactCascade: (
      input: DeleteArtifactCascadeInput,
    ) => Effect.Effect<DeleteArtifactCascadeResult, RetentionDeletionPortError>;
    readonly placeLegalHold: (
      input: PlaceLegalHoldInput,
    ) => Effect.Effect<LegalHoldRecord, RetentionDeletionPortError>;
    readonly releaseLegalHold: (
      input: ReleaseLegalHoldInput,
    ) => Effect.Effect<LegalHoldRecord, RetentionDeletionPortError>;
    readonly isUnderLegalHold: (input: {
      readonly projectId?: ProjectId;
      readonly targetKind: LegalHoldTargetKind;
      readonly targetId: string;
    }) => Effect.Effect<Option.Option<LegalHoldRecord>, RetentionDeletionPortError>;
  }
>()("t3/factory/ops/retention/RetentionDeletionPort") {}
