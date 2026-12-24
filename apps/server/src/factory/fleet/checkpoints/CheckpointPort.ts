import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type {
  CheckpointManifest,
  CheckpointOpenWait,
  FactoryCheckpointId,
} from "@t3tools/contracts/factoryCheckpoints";
import type { WorkerId } from "@t3tools/contracts/factoryFleet";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class CheckpointPortError extends Schema.TaggedError<CheckpointPortError>()(
  "CheckpointPortError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "worker_revoked",
      "stale_fence",
      "checkpoint_secret_detected",
      "sha256_mismatch",
      "invalid_manifest",
      "store",
    ]),
    message: Schema.String,
    checkpointId: Schema.optional(Schema.String),
  },
) {}

export interface SaveCheckpointInput {
  readonly checkpointId?: FactoryCheckpointId;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId;
  readonly attemptId: FactoryAttemptId;
  readonly sourceWorkerId: WorkerId;
  readonly leaseFence: FactoryLeaseFence;
  readonly sourceCommit: string;
  readonly dependencyLockHash: string;
  readonly uncommittedDiffBytes: Uint8Array;
  readonly intentRevision: FactoryIntentRevision;
  readonly turnSummary: string;
  readonly openWaits: ReadonlyArray<CheckpointOpenWait>;
  readonly createdAtMs?: number;
}

export interface RestoreCheckpointInput {
  readonly checkpointId: FactoryCheckpointId;
  readonly targetWorkerId: WorkerId;
  readonly targetWorkspacePath: string;
  readonly leaseFence: FactoryLeaseFence;
  readonly restoredAtMs?: number;
}

export interface RestoreCheckpointResult {
  readonly manifest: CheckpointManifest;
  readonly targetWorkerId: WorkerId;
  readonly targetWorkspacePath: string;
  readonly verifiedCommit: string;
  readonly verifiedDependencyLockHash: string;
  readonly appliedDiffBytes: number;
  readonly restoredAtMs: number;
}

/**
 * C1-4 port: secret-free cross-host checkpoint storage and restore.
 * `save` runs a mandatory secret scan over manifest and diff bytes before persisting,
 * refusing any checkpoint containing credentials with `checkpoint_secret_detected`.
 */
export class CheckpointPort extends Context.Service<
  CheckpointPort,
  {
    readonly save: (
      input: SaveCheckpointInput,
    ) => Effect.Effect<CheckpointManifest, CheckpointPortError>;
    readonly get: (
      checkpointId: FactoryCheckpointId,
    ) => Effect.Effect<Option.Option<CheckpointManifest>, CheckpointPortError>;
    readonly listByRequest: (
      requestId: FactoryRequestId,
      options?: { readonly runId?: FactoryRunId },
    ) => Effect.Effect<ReadonlyArray<CheckpointManifest>, CheckpointPortError>;
    readonly readDiffBundle: (
      checkpointId: FactoryCheckpointId,
    ) => Effect.Effect<
      { readonly manifest: CheckpointManifest; readonly diffBytes: Uint8Array },
      CheckpointPortError
    >;
    readonly restoreToWorkspace: (
      input: RestoreCheckpointInput,
    ) => Effect.Effect<RestoreCheckpointResult, CheckpointPortError>;
  }
>()("t3/factory/fleet/checkpoints/CheckpointPort") {}
