import type { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  ArtifactRefusalReason,
  type ArtifactBinding,
  type ArtifactId,
  type VerificationArtifact,
  type VerificationArtifactKind,
} from "@t3tools/contracts/factoryEvidence";
import type { WorkerId } from "@t3tools/contracts/factoryFleet";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class ArtifactStoreError extends Schema.TaggedError<ArtifactStoreError>()(
  "ArtifactStoreError",
  {
    reason: ArtifactRefusalReason,
    message: Schema.String,
    artifactId: Schema.optional(Schema.String),
  },
) {}

export interface RecordArtifactInput {
  readonly artifactId?: ArtifactId;
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId;
  readonly kind: VerificationArtifactKind;
  readonly mimeType: string;
  readonly binding: ArtifactBinding;
  readonly bytes: Uint8Array;
  readonly recordedAtMs?: number;
  /** Optional C1 fleet fencing context checked when `LeaseFenceVerifierPort` is active. */
  readonly leaseFence?: FactoryLeaseFence;
  readonly workerId?: WorkerId;
  readonly projectId?: ProjectId;
  /**
   * The viewers are the project's members at record time, not a list someone chose. Reads then
   * follow the current read_artifact role. Unmarked lists also restrict who may read.
   */
  readonly viewersFromProjectRoles?: boolean;
}

export interface InvalidateArtifactsInput {
  readonly requestId: FactoryRequestId;
  readonly stepIds: ReadonlyArray<FactoryStepId>;
  readonly commandId: CommandId;
  readonly invalidatedAtMs?: number;
}

export interface DeleteArtifactInput {
  readonly artifactId: ArtifactId;
  readonly actorId: SteeringAuthorId;
  readonly reason: string;
  readonly projectId?: ProjectId | null;
  readonly deletedAtMs?: number;
}

export interface DeleteArtifactResult {
  readonly deleted: boolean;
  readonly purgedDerivedCount: number;
}

/**
 * B2-2 port: verification artifact store. Enforces all 8 required § 3.7 bindings, SHA-256 content
 * integrity, viewer ACL checks on every read, strict separation from ambient snapshots, and
 * scope-targeted invalidation on material steer.
 */
export class ArtifactStorePort extends Context.Service<
  ArtifactStorePort,
  {
    readonly record: (
      input: RecordArtifactInput,
    ) => Effect.Effect<VerificationArtifact, ArtifactStoreError>;
    readonly get: (
      artifactId: ArtifactId,
      viewer: SteeringAuthorId,
    ) => Effect.Effect<Option.Option<VerificationArtifact>, ArtifactStoreError>;
    readonly listByRequest: (
      requestId: FactoryRequestId,
      viewer: SteeringAuthorId,
      options?: { readonly runId?: FactoryRunId },
    ) => Effect.Effect<ReadonlyArray<VerificationArtifact>, ArtifactStoreError>;
    readonly readBytes: (
      artifactId: ArtifactId,
      viewer: SteeringAuthorId,
    ) => Effect.Effect<
      { readonly artifact: VerificationArtifact; readonly bytes: Uint8Array },
      ArtifactStoreError
    >;
    readonly invalidateForSteps: (
      input: InvalidateArtifactsInput,
    ) => Effect.Effect<number, ArtifactStoreError>;
    /** Optional E-11 / F-2 cascading deletion seam; invokes `DeletionHooksPort` when active. */
    readonly deleteArtifact?: (
      input: DeleteArtifactInput,
    ) => Effect.Effect<DeleteArtifactResult, ArtifactStoreError>;
  }
>()("t3/factory/evidence/artifacts/ArtifactStorePort") {}
