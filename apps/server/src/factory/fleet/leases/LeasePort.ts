import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type {
  LeaseId,
  LeaseRecord,
  SlotId,
  SlotPoolKind,
  WorkerId,
} from "@t3tools/contracts/factoryFleet";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { LeaseFenceVerificationResult } from "./LeaseFenceVerifierPort.ts";

export class LeasePortError extends Schema.TaggedError<LeasePortError>()("LeasePortError", {
  reason: Schema.Literals([
    "not_found",
    "lease_conflict",
    "stale_fence",
    "lease_expired",
    "worker_revoked",
    "worker_draining",
    "invalid_input",
    "store",
  ]),
  message: Schema.String,
  leaseId: Schema.optional(Schema.String),
}) {}

export interface AcquireLeaseInput {
  readonly workerId: WorkerId;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId;
  readonly attemptId: FactoryAttemptId;
  readonly slotId: SlotId;
  readonly poolKind: SlotPoolKind;
  readonly emitterId: FactoryEmitterId;
  readonly emitterEpoch: FactoryEmitterEpoch;
  readonly ttlMs: number;
  /** Physical slots are exclusive. External workers also require a scheduler placement. */
  readonly slotPolicy?: "exclusive" | "scheduled";
  readonly nowMs?: number;
}

export interface RenewLeaseInput {
  readonly leaseId: LeaseId;
  readonly workerId: WorkerId;
  readonly fenceToken: FactoryLeaseFence;
  readonly extendTtlMs: number;
  readonly nowMs?: number;
}

export interface ReleaseLeaseInput {
  readonly leaseId: LeaseId;
  readonly workerId: WorkerId;
  readonly fenceToken: FactoryLeaseFence;
  readonly nowMs?: number;
}

export interface VerifyActiveFenceInput {
  readonly requestId?: FactoryRequestId;
  readonly stepId: FactoryStepId;
  readonly attemptId?: FactoryAttemptId;
  readonly fenceToken: FactoryLeaseFence;
  readonly workerId?: WorkerId;
  readonly emitterId?: FactoryEmitterId;
  readonly nowMs?: number;
}

export interface ListLeasesFilter {
  readonly workerId?: WorkerId;
  readonly projectId?: ProjectId;
  readonly requestId?: FactoryRequestId;
  readonly activeOnly?: boolean;
}

/**
 * C1-3 port: atomic step leases with monotonically increasing fencing tokens.
 * Guarantees at most 1 active lease per `stepId` and rejects stale fence holders.
 */
export class LeasePort extends Context.Service<
  LeasePort,
  {
    readonly acquire: (input: AcquireLeaseInput) => Effect.Effect<LeaseRecord, LeasePortError>;
    readonly renew: (input: RenewLeaseInput) => Effect.Effect<LeaseRecord, LeasePortError>;
    readonly release: (input: ReleaseLeaseInput) => Effect.Effect<LeaseRecord, LeasePortError>;
    readonly revokeForWorker: (
      workerId: WorkerId,
      nowMs?: number,
    ) => Effect.Effect<ReadonlyArray<LeaseRecord>, LeasePortError>;
    readonly verifyActiveFence: (
      input: VerifyActiveFenceInput,
    ) => Effect.Effect<LeaseFenceVerificationResult, LeasePortError>;
    readonly getActiveLease: (
      stepId: FactoryStepId,
      requestId?: FactoryRequestId,
    ) => Effect.Effect<Option.Option<LeaseRecord>, LeasePortError>;
    readonly listLeases: (
      filter?: ListLeasesFilter,
    ) => Effect.Effect<ReadonlyArray<LeaseRecord>, LeasePortError>;
  }
>()("t3/factory/fleet/leases/LeasePort") {}
