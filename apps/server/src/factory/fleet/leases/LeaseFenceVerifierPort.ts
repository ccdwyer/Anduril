import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type { WorkerId } from "@t3tools/contracts/factoryFleet";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export type LeaseFenceRejectionReason =
  | "stale_fence"
  | "lease_revoked"
  | "lease_expired"
  | "worker_revoked"
  | "not_found"
  | "project_mismatch";

export interface LeaseFenceVerificationResult {
  readonly valid: boolean;
  readonly reason?: LeaseFenceRejectionReason;
  readonly message?: string;
}

export interface VerifyLeaseForEffectInput {
  readonly requestId: FactoryRequestId;
  readonly stepId: FactoryStepId;
  readonly attemptId: FactoryAttemptId;
  readonly leaseFence: FactoryLeaseFence;
  readonly emitterId: FactoryEmitterId;
  readonly emitterEpoch?: FactoryEmitterEpoch | null;
}

export interface VerifyWorkerAccessForArtifactInput {
  readonly requestId: FactoryRequestId;
  readonly stepId: FactoryStepId;
  readonly attemptId: FactoryAttemptId;
  readonly leaseFence?: FactoryLeaseFence | null;
  readonly workerId?: WorkerId | null;
  readonly projectId?: ProjectId | null;
}

/**
 * Minimal C1-3 fencing seam consumed by B1/B2 services (`OutboundDispatcher`, `FactoryCoordinator`,
 * `ArtifactStore`) without pulling in the full C1 fleet runtime. When absent or backed by
 * `layerPassThrough`, B1/B2 single-host behavior is preserved unchanged.
 */
export class LeaseFenceVerifierPort extends Context.Service<
  LeaseFenceVerifierPort,
  {
    readonly verifyLeaseForEffect: (
      input: VerifyLeaseForEffectInput,
    ) => Effect.Effect<LeaseFenceVerificationResult>;
    readonly verifyWorkerAccessForArtifact: (
      input: VerifyWorkerAccessForArtifactInput,
    ) => Effect.Effect<LeaseFenceVerificationResult>;
  }
>()("t3/factory/fleet/leases/LeaseFenceVerifierPort") {}

/** Single-host B1/B2 pass-through verifier used when fleet mode is not active. */
export const layerPassThrough = Layer.succeed(
  LeaseFenceVerifierPort,
  LeaseFenceVerifierPort.of({
    verifyLeaseForEffect: Effect.fn("LeaseFenceVerifierPort.verifyLeaseForEffect")(() =>
      Effect.succeed({ valid: true }),
    ),
    verifyWorkerAccessForArtifact: Effect.fn(
      "LeaseFenceVerifierPort.verifyWorkerAccessForArtifact",
    )(() => Effect.succeed({ valid: true })),
  }),
);
