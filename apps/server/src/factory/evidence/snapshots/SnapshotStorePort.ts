import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import type {
  AmbientSnapshot,
  SnapshotId,
  SnapshotPauseReason,
  SnapshotProjectConfig,
  SnapshotRunStatus,
  SnapshotRunUsage,
  SnapshotTrigger,
} from "@t3tools/contracts/factorySnapshots";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class SnapshotStoreError extends Schema.TaggedError<SnapshotStoreError>()(
  "SnapshotStoreError",
  {
    reason: Schema.Literals([
      "not_found",
      "bounds_reached",
      "unknown_source",
      "capture_disabled",
      "invalid_config",
      "store",
    ]),
    message: Schema.String,
  },
) {}

export interface RecordSnapshotFrameInput {
  readonly snapshotId?: SnapshotId;
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly projectId: ProjectId;
  readonly trigger: SnapshotTrigger;
  readonly sourceIdentity: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly capturedAtMs?: number;
}

export type RecordSnapshotFrameOutcome =
  | { readonly _tag: "Recorded"; readonly snapshot: AmbientSnapshot }
  | { readonly _tag: "Duplicate"; readonly frameSha256: string }
  | { readonly _tag: "Skipped"; readonly reason: SnapshotPauseReason };

export interface SetSnapshotProjectConfigInput {
  readonly projectId: ProjectId;
  readonly enabled: boolean;
  readonly maxFrames?: number;
  readonly maxBytes?: number;
  readonly retentionDays?: number;
  readonly samplerIntervalMs?: number;
  readonly sensitivePatterns?: ReadonlyArray<string>;
}

/**
 * B2-1 (R18, N9) port: ambient target-window snapshots with atomic per-run frame/byte bounds,
 * consecutive-frame deduplication, pause/off-switch controls, and retention sweeping.
 */
export class SnapshotStorePort extends Context.Service<
  SnapshotStorePort,
  {
    readonly recordFrame: (
      input: RecordSnapshotFrameInput,
    ) => Effect.Effect<RecordSnapshotFrameOutcome, SnapshotStoreError>;
    readonly listByRun: (
      runId: FactoryRunId,
      options?: { readonly limit?: number; readonly fallbackProjectId?: ProjectId },
    ) => Effect.Effect<
      {
        readonly snapshots: ReadonlyArray<AmbientSnapshot>;
        readonly usage: SnapshotRunUsage;
        readonly config: SnapshotProjectConfig;
      },
      SnapshotStoreError
    >;
    readonly readBytes: (
      snapshotId: SnapshotId,
    ) => Effect.Effect<
      { readonly snapshot: AmbientSnapshot; readonly bytes: Uint8Array },
      SnapshotStoreError
    >;
    readonly getStatus: (
      runId: FactoryRunId,
      projectId?: ProjectId,
    ) => Effect.Effect<SnapshotRunStatus, SnapshotStoreError>;
    readonly setProjectCaptureEnabled: (
      input: SetSnapshotProjectConfigInput,
    ) => Effect.Effect<SnapshotProjectConfig, SnapshotStoreError>;
    readonly pauseForSensitiveSurface: (
      runId: FactoryRunId,
      reason: SnapshotPauseReason,
    ) => Effect.Effect<SnapshotRunUsage, SnapshotStoreError>;
    readonly resumeCapture: (
      runId: FactoryRunId,
    ) => Effect.Effect<SnapshotRunUsage, SnapshotStoreError>;
    readonly sweepExpired: (
      nowMs: number,
    ) => Effect.Effect<
      { readonly deletedSnapshots: number; readonly freedBytes: number },
      SnapshotStoreError
    >;
  }
>()("t3/factory/evidence/snapshots/SnapshotStorePort") {}
