import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryWaitClass,
  FactoryWaitId,
} from "./factory.ts";
import { Sha256Hex } from "./factoryEvidence.ts";
import { WorkerId } from "./factoryFleet.ts";

/**
 * C1-4: Secret-free cross-host checkpoint contracts.
 * `CheckpointManifest` explicitly carries zero credential or secret fields and requires
 * `secretScanPassed: true` before persistence. Uses `FactoryCheckpointId` so cross-host
 * fleet checkpoints stay distinct from upstream git-turn `CheckpointId` in `baseSchemas.ts`.
 */

export const FactoryCheckpointId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryCheckpointId"));
export type FactoryCheckpointId = typeof FactoryCheckpointId.Type;

export const CheckpointOpenWait = Schema.Struct({
  waitId: FactoryWaitId,
  waitClass: FactoryWaitClass,
  unblocker: TrimmedNonEmptyString,
  openedAtMs: NonNegativeInt,
  deadlineMs: Schema.NullOr(PositiveInt),
});
export type CheckpointOpenWait = typeof CheckpointOpenWait.Type;

export const CheckpointManifest = Schema.Struct({
  checkpointId: FactoryCheckpointId,
  projectId: ProjectId,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  stepId: FactoryStepId,
  attemptId: FactoryAttemptId,
  sourceWorkerId: WorkerId,
  sourceCommit: TrimmedNonEmptyString,
  dependencyLockHash: Sha256Hex,
  uncommittedDiffSha256: Sha256Hex,
  uncommittedDiffBytes: NonNegativeInt,
  intentRevision: FactoryIntentRevision,
  turnSummary: Schema.String.check(Schema.isMaxLength(4_096)),
  openWaits: Schema.Array(CheckpointOpenWait),
  secretScanPassed: Schema.Literal(true),
  createdAtMs: NonNegativeInt,
});
export type CheckpointManifest = typeof CheckpointManifest.Type;

export const FACTORY_CHECKPOINT_WS_METHODS = {
  listForRequest: "factory.checkpoints.listForRequest",
  getCheckpoint: "factory.checkpoints.getCheckpoint",
} as const;

export const FactoryCheckpointsListForRequestInput = Schema.Struct({
  requestId: FactoryRequestId,
  runId: Schema.optional(FactoryRunId),
});
export type FactoryCheckpointsListForRequestInput =
  typeof FactoryCheckpointsListForRequestInput.Type;

export const FactoryCheckpointsListForRequestResult = Schema.Struct({
  checkpoints: Schema.Array(CheckpointManifest),
});
export type FactoryCheckpointsListForRequestResult =
  typeof FactoryCheckpointsListForRequestResult.Type;

export const FactoryCheckpointsGetInput = Schema.Struct({
  checkpointId: FactoryCheckpointId,
});
export type FactoryCheckpointsGetInput = typeof FactoryCheckpointsGetInput.Type;

export const FactoryCheckpointsGetResult = Schema.Struct({
  checkpoint: CheckpointManifest,
  /** Authenticated worker/operator bundle route, e.g. `/api/factory/fleet/checkpoints/<checkpointId>/bundle`. */
  bundlePath: TrimmedNonEmptyString,
});
export type FactoryCheckpointsGetResult = typeof FactoryCheckpointsGetResult.Type;

export class FactoryCheckpointError extends Schema.TaggedError<FactoryCheckpointError>()(
  "FactoryCheckpointError",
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
      "unimplemented",
    ]),
    message: Schema.String,
  },
) {}
