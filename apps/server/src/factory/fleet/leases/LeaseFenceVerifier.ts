import type { WorkerId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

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
  const constructedSql = yield* Effect.serviceOption(SqlClient.SqlClient);

  const resolveSql = () =>
    Effect.serviceOption(SqlClient.SqlClient).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedSql)),
    );

  const nowMsOpt = (): number | undefined =>
    options.now !== undefined ? options.now() : undefined;

  const isLocalOnlyCoordinatorAttempt = Effect.fn(
    "LeaseFenceVerifier.isLocalOnlyCoordinatorAttempt",
  )(function* (input: {
    readonly requestId: string;
    readonly stepId: string;
    readonly attemptId: string;
    readonly leaseFence: number;
    readonly emitterId: string;
  }): Effect.fn.Return<boolean> {
    const sqlOpt = yield* resolveSql();
    if (Option.isNone(sqlOpt)) return false;
    const sql = sqlOpt.value;

    // Only allow local-only coordinator reconciliation when NO C1 lease has EVER been issued for this (request_id, step_id).
    const leaseTable = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_fleet_leases'
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly name: string }>));
    if (leaseTable.length > 0) {
      const leaseRows = yield* sql<{ readonly lease_id: string }>`
          SELECT lease_id
          FROM factory_fleet_leases
          WHERE request_id = ${input.requestId} AND step_id = ${input.stepId}
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly lease_id: string }>));
      if (leaseRows.length > 0) {
        return false;
      }
    }

    const attemptsTable = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_attempts'
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly name: string }>));
    if (attemptsTable.length === 0) return false;

    const rows = yield* sql<{
      readonly attempt_id: string;
      readonly emitter_id: string | null;
    }>`
        SELECT attempt_id, emitter_id
        FROM factory_attempts
        WHERE attempt_id = ${input.attemptId}
          AND request_id = ${input.requestId}
          AND step_id = ${input.stepId}
          AND lease_fence = ${input.leaseFence}
          AND active = 1
        LIMIT 1
      `.pipe(
      Effect.orElseSucceed(
        () =>
          [] as ReadonlyArray<{ readonly attempt_id: string; readonly emitter_id: string | null }>,
      ),
    );
    const match = rows[0];
    if (match === undefined) return false;
    return match.emitter_id === null || match.emitter_id === input.emitterId;
  });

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
        ...({ requestId: input.requestId } as object),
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

    if (!fenceCheck.valid) {
      if (
        fenceCheck.reason === "not_found" &&
        (yield* isLocalOnlyCoordinatorAttempt({
          requestId: input.requestId,
          stepId: input.stepId,
          attemptId: input.attemptId,
          leaseFence: input.leaseFence,
          emitterId: input.emitterId,
        }))
      ) {
        return { valid: true } as const;
      }
      return fenceCheck;
    }

    const activeForRequest = yield* leases
      .listLeases({ requestId: input.requestId, activeOnly: true })
      .pipe(Effect.orElseSucceed(() => []));
    const active = activeForRequest.find((lease) => lease.stepId === input.stepId);
    if (active === undefined) {
      return failClosed(
        "not_found",
        `No active lease found for request ${input.requestId} step ${input.stepId}.`,
      );
    }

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
      // Fail closed: both workerId and leaseFence are mandatory on the artifact verification path.
      if (input.workerId === undefined || input.workerId === null) {
        return failClosed(
          "not_found",
          "workerId is required to verify worker access for verification artifacts.",
        );
      }
      if (input.leaseFence === undefined || input.leaseFence === null) {
        return failClosed(
          "stale_fence",
          "leaseFence is required to verify worker access for verification artifacts.",
        );
      }

      const workerOpt = yield* workers.getWorker(input.workerId).pipe(
        Effect.map((opt) => ({ ok: true as const, opt })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
      );
      if (!workerOpt.ok) {
        return failClosed("stale_fence", workerOpt.error.message);
      }
      if (Option.isNone(workerOpt.opt)) {
        return failClosed(
          "not_found",
          `Worker ${input.workerId} is not registered and cannot upload verification artifacts.`,
        );
      }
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

      const nowMs = nowMsOpt();
      const activeListResult = yield* leases
        .listLeases({ requestId: input.requestId, activeOnly: true })
        .pipe(
          Effect.map((list) => ({ ok: true as const, list })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
        );
      if (!activeListResult.ok) {
        return failClosed("stale_fence", activeListResult.error.message);
      }
      const active = activeListResult.list.find((lease) => lease.stepId === input.stepId);
      if (active === undefined) {
        return yield* leases
          .verifyActiveFence({
            stepId: input.stepId,
            attemptId: input.attemptId,
            fenceToken: input.leaseFence,
            workerId: input.workerId,
            ...(nowMs === undefined ? {} : { nowMs }),
            ...({ requestId: input.requestId } as object),
          })
          .pipe(Effect.catch((error) => Effect.succeed(failClosed("stale_fence", error.message))));
      }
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
          fenceToken: input.leaseFence,
          workerId: input.workerId,
          ...(nowMs === undefined ? {} : { nowMs }),
          ...({ requestId: input.requestId } as object),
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
