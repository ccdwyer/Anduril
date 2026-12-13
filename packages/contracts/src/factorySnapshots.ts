import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FactoryRequestId, FactoryRunId } from "./factory.ts";
import { Sha256Hex } from "./factoryEvidence.ts";

/**
 * B2-1 (R18, N9): ambient target-window snapshots. SnapshotId uses a distinct brand from
 * FactoryArtifactId so ambient frames can never be attached as verification proof.
 */

export const SnapshotId = TrimmedNonEmptyString.pipe(Schema.brand("FactorySnapshotId"));
export type SnapshotId = typeof SnapshotId.Type;

export const SnapshotTrigger = Schema.Literals(["interaction", "sampler_30s"]);
export type SnapshotTrigger = typeof SnapshotTrigger.Type;

export const SnapshotPauseReason = Schema.Literals([
  "sensitive_surface",
  "unknown_source",
  "capture_disabled",
  "bounds_reached",
]);
export type SnapshotPauseReason = typeof SnapshotPauseReason.Type;

export const DEFAULT_SNAPSHOT_BOUNDS = {
  maxFrames: 200,
  maxBytes: 52_428_800,
  retentionDays: 7,
  samplerIntervalMs: 30_000,
} as const;

export const SnapshotBounds = Schema.Struct({
  maxFrames: PositiveInt,
  maxBytes: PositiveInt,
  retentionDays: PositiveInt,
  samplerIntervalMs: PositiveInt,
});
export type SnapshotBounds = typeof SnapshotBounds.Type;

export const AmbientSnapshot = Schema.Struct({
  snapshotId: SnapshotId,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  projectId: ProjectId,
  store: Schema.Literal("ambient"),
  capturedAtMs: NonNegativeInt,
  trigger: SnapshotTrigger,
  sourceIdentity: TrimmedNonEmptyString,
  frameSha256: Sha256Hex,
  bytes: NonNegativeInt,
  mimeType: TrimmedNonEmptyString,
  expiresAtMs: NonNegativeInt,
  /** Authenticated server content route, e.g. `/api/factory/snapshots/<snapshotId>/content`. */
  contentPath: TrimmedNonEmptyString,
});
export type AmbientSnapshot = typeof AmbientSnapshot.Type;

export const SnapshotRunUsage = Schema.Struct({
  runId: FactoryRunId,
  frames: NonNegativeInt,
  bytes: NonNegativeInt,
  pausedReason: Schema.NullOr(SnapshotPauseReason),
  updatedAtMs: NonNegativeInt,
});
export type SnapshotRunUsage = typeof SnapshotRunUsage.Type;

export const SnapshotProjectConfig = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.Boolean,
  bounds: SnapshotBounds,
  sensitivePatterns: Schema.Array(TrimmedNonEmptyString),
  updatedAtMs: NonNegativeInt,
});
export type SnapshotProjectConfig = typeof SnapshotProjectConfig.Type;

export const SnapshotRunStatus = Schema.Struct({
  runId: FactoryRunId,
  usage: SnapshotRunUsage,
  config: SnapshotProjectConfig,
  active: Schema.Boolean,
});
export type SnapshotRunStatus = typeof SnapshotRunStatus.Type;

export const FACTORY_SNAPSHOT_WS_METHODS = {
  listByRun: "factory.snapshots.listByRun",
  setProjectConfig: "factory.snapshots.setProjectConfig",
} as const;

export const FactorySnapshotsListByRunInput = Schema.Struct({
  runId: FactoryRunId,
  limit: Schema.optional(PositiveInt),
  /** The run's project, used only while the run has recorded no frames or usage. */
  projectId: Schema.optional(ProjectId),
});
export type FactorySnapshotsListByRunInput = typeof FactorySnapshotsListByRunInput.Type;

export const FactorySnapshotsListByRunResult = Schema.Struct({
  snapshots: Schema.Array(AmbientSnapshot),
  usage: SnapshotRunUsage,
  config: SnapshotProjectConfig,
});
export type FactorySnapshotsListByRunResult = typeof FactorySnapshotsListByRunResult.Type;

export const FactorySnapshotsSetProjectConfigInput = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.Boolean,
  maxFrames: Schema.optional(PositiveInt),
  maxBytes: Schema.optional(PositiveInt),
  retentionDays: Schema.optional(PositiveInt),
  samplerIntervalMs: Schema.optional(PositiveInt),
  sensitivePatterns: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type FactorySnapshotsSetProjectConfigInput =
  typeof FactorySnapshotsSetProjectConfigInput.Type;

export const FactorySnapshotsSetProjectConfigResult = Schema.Struct({
  config: SnapshotProjectConfig,
});
export type FactorySnapshotsSetProjectConfigResult =
  typeof FactorySnapshotsSetProjectConfigResult.Type;

export class FactorySnapshotError extends Schema.TaggedError<FactorySnapshotError>()(
  "FactorySnapshotError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "bounds_reached",
      "unknown_source",
      "invalid_config",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
  },
) {}
