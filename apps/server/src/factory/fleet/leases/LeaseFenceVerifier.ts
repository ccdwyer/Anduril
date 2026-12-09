import type { WorkerId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  LeaseFenceVerifierPort,
  type LeaseFenceVerificationResult,
} from "../../c1/ports/LeaseFenceVerifierPort.ts";
import { LeasePort } from "../../c1/ports/LeasePort.ts";
import { WorkerRegistryPort } from "../../c1/ports/WorkerRegistryPort.ts";

export interface LeaseFenceVerifierOptions {
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

const failClosed = (
  reason: LeaseFenceVerificationResult["reason"],
  message: string,
): LeaseFenceVerificationResult => ({
  valid: false,
  reason: reason ?? "stale_fence",
  message,
});

const make = Effect.fn("LeaseFenceVerifier.make")(function* (
  options: LeaseFenceVerifierOptions = {},
) {
  const leases = yield* LeasePort;
  const workers = yield* WorkerRegistryPort;

  const nowMsOpt = (): number | undefined =>
    options.now !== undefined ? options.now() : undefined;

  const checkWorkerNotRevoked = (
    workerId: WorkerId,
  ): Effect.Effect<LeaseFenceVerificationResult | null> =>
    workers.getWorker(workerId).pipe(
      Effect.map((workerOpt) => {
        if (Option.isSome(workerOpt) && workerOpt.value.status === "revoked") {
          return failClosed("worker_revoked", `Worker ${workerId} has been revoked.`);
        }
        return null;
      }),
      Effect.catch((error) =>
        Effect.succeed(
          failClosed(
            error.reason === "worker_revoked" ? "worker_revoked" : "stale_fence",
            `Failed to verify worker ${workerId}: ${error.message}`,
          ),
        ),
      ),
    );

  const verifyLeaseForEffect: LeaseFenceVerifierPort["Service"]["verifyLeaseForEffect"] = Effect.fn(
    "LeaseFenceVerifier.verifyLeaseForEffect",
  )(function* (input) {
    const nowMs = nowMsOpt();
    const fenceCheck = yield* leases
      .verifyActiveFence({
        stepId: input.stepId,
        attemptId: input.attemptId,
        fenceToken: input.leaseFence,
        emitterId: input.emitterId,
        ...(nowMs === undefined ? {} : { nowMs }),
      })
      .pipe(
        Effect.catch((error) =>
          Effect.succeed(
            failClosed(
              error.reason === "worker_revoked"
                ? "worker_revoked"
                : error.reason === "lease_expired"
                  ? "lease_expired"
                  : "stale_fence",
              error.message,
            ),
          ),
        ),
      );

    if (!fenceCheck.valid) return fenceCheck;

    const activeOpt = yield* leases
      .getActiveLease(input.stepId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(activeOpt)) {
      return failClosed("not_found", `No active lease found for step ${input.stepId}.`);
    }
    const active = activeOpt.value;

    if (active.requestId !== input.requestId) {
      return failClosed(
        "stale_fence",
        `Active lease ${active.leaseId} belongs to request ${active.requestId}, not ${input.requestId}.`,
      );
    }

    if (
      input.emitterEpoch !== undefined &&
      input.emitterEpoch !== null &&
      active.emitterEpoch !== input.emitterEpoch
    ) {
      return failClosed(
        "stale_fence",
        `Emitter epoch ${input.emitterEpoch} does not match active lease epoch ${active.emitterEpoch}.`,
      );
    }

    const ownerFailure = yield* checkWorkerNotRevoked(active.workerId);
    if (ownerFailure !== null) return ownerFailure;

    return { valid: true } as const;
  });

  const verifyWorkerAccessForArtifact: LeaseFenceVerifierPort["Service"]["verifyWorkerAccessForArtifact"] =
    Effect.fn("LeaseFenceVerifier.verifyWorkerAccessForArtifact")(function* (input) {
      if (input.workerId !== undefined && input.workerId !== null) {
        const workerOpt = yield* workers.getWorker(input.workerId).pipe(
          Effect.map((opt) => ({ ok: true as const, opt })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        );
        if (!workerOpt.ok) {
          return failClosed("stale_fence", workerOpt.error.message);
        }
        if (Option.isSome(workerOpt.opt)) {
          const worker = workerOpt.opt.value;
          if (worker.status === "revoked") {
            return failClosed(
              "worker_revoked",
              `Revoked worker ${input.workerId} cannot upload verification artifacts.`,
            );
          }
          if (
            input.projectId !== undefined &&
            input.projectId !== null &&
            worker.allowedProjectIds !== null &&
            !worker.allowedProjectIds.includes(input.projectId)
          ) {
            return failClosed(
              "project_mismatch",
              `Worker ${input.workerId} is not allowed to access project ${input.projectId}.`,
            );
          }
        }
      }

      const nowMs = nowMsOpt();
      const activeOpt = yield* leases.getActiveLease(input.stepId).pipe(
        Effect.map((opt) => ({ ok: true as const, opt })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
      );
      if (!activeOpt.ok) {
        return failClosed("stale_fence", activeOpt.error.message);
      }
      if (Option.isNone(activeOpt.opt)) {
        if (input.leaseFence !== undefined && input.leaseFence !== null) {
          return yield* leases
            .verifyActiveFence({
              stepId: input.stepId,
              attemptId: input.attemptId,
              fenceToken: input.leaseFence,
              ...(input.workerId === undefined || input.workerId === null
                ? {}
                : { workerId: input.workerId }),
              ...(nowMs === undefined ? {} : { nowMs }),
            })
            .pipe(
              Effect.catch((error) => Effect.succeed(failClosed("stale_fence", error.message))),
            );
        }
        return failClosed("not_found", `No active lease for step ${input.stepId}.`);
      }

      const active = activeOpt.opt.value;
      if (active.requestId !== input.requestId) {
        return failClosed(
          "project_mismatch",
          `Active lease ${active.leaseId} belongs to request ${active.requestId}, not ${input.requestId}.`,
        );
      }
      if (
        input.projectId !== undefined &&
        input.projectId !== null &&
        active.projectId !== input.projectId
      ) {
        return failClosed(
          "project_mismatch",
          `Artifact project ${input.projectId} does not match leased project ${active.projectId}.`,
        );
      }

      const ownerFailure = yield* checkWorkerNotRevoked(active.workerId);
      if (ownerFailure !== null) return ownerFailure;

      return yield* leases
        .verifyActiveFence({
          stepId: input.stepId,
          attemptId: input.attemptId,
          fenceToken: input.leaseFence ?? active.fenceToken,
          ...(input.workerId === undefined || input.workerId === null
            ? {}
            : { workerId: input.workerId }),
          ...(nowMs === undefined ? {} : { nowMs }),
        })
        .pipe(
          Effect.catch((error) =>
            Effect.succeed(
              failClosed(
                error.reason === "worker_revoked" ? "worker_revoked" : "stale_fence",
                error.message,
              ),
            ),
          ),
        );
    });

  return LeaseFenceVerifierPort.of({
    verifyLeaseForEffect,
    verifyWorkerAccessForArtifact,
  });
});

export const layerWith = (
  options?: LeaseFenceVerifierOptions,
): Layer.Layer<LeaseFenceVerifierPort, never, LeasePort | WorkerRegistryPort> =>
  Layer.effect(LeaseFenceVerifierPort, make(options));

export const layer: Layer.Layer<LeaseFenceVerifierPort, never, LeasePort | WorkerRegistryPort> =
  layerWith();
