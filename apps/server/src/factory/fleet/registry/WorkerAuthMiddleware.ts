import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryLeaseFence,
  type FactoryAttemptId,
  type FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  LeaseId,
  type LeaseRecord,
  type WorkerDescriptor,
  type WorkerId,
} from "@t3tools/contracts/factoryFleet";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { LeasePort } from "../leases/LeasePort.ts";
import { WorkerRegistryPort, type WorkerRegistryError } from "./WorkerRegistryPort.ts";

export class WorkerAuthHttpError extends Schema.TaggedError<WorkerAuthHttpError>()(
  "WorkerAuthHttpError",
  {
    status: Schema.Literals([400, 401, 403, 409, 500]),
    code: Schema.String,
    message: Schema.String,
  },
) {}

export type ParsedLeaseTokenHeader =
  | {
      readonly kind: "lease_and_fence";
      readonly leaseId: LeaseId;
      readonly fenceToken: FactoryLeaseFence;
    }
  | {
      readonly kind: "fence_only";
      readonly fenceToken: FactoryLeaseFence;
    }
  | {
      readonly kind: "lease_id_only";
      readonly leaseId: LeaseId;
    };

export const extractBearerToken = (authorizationHeader: string | null): string | null => {
  if (authorizationHeader === null) return null;
  const trimmed = authorizationHeader.trim();
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  return match?.[1] ?? null;
};

export const parseLeaseFenceHeader = (header: string | null): FactoryLeaseFence | null => {
  if (header === null) return null;
  const trimmed = header.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const numeric = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(numeric) || numeric < 1) return null;
  return FactoryLeaseFence.make(numeric);
};

export const parseLeaseTokenHeader = (header: string | null): ParsedLeaseTokenHeader | null => {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed.length === 0) return null;

  const directFence = parseLeaseFenceHeader(trimmed);
  if (directFence !== null) {
    return { kind: "fence_only", fenceToken: directFence };
  }

  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > 0) {
    const possibleFence = parseLeaseFenceHeader(trimmed.slice(lastColon + 1));
    const leasePart = trimmed.slice(0, lastColon).trim();
    if (possibleFence !== null && leasePart.length > 0) {
      return {
        kind: "lease_and_fence",
        leaseId: LeaseId.make(leasePart),
        fenceToken: possibleFence,
      };
    }
  }

  return { kind: "lease_id_only", leaseId: LeaseId.make(trimmed) };
};

const mapRegistryAuthError = (error: WorkerRegistryError): WorkerAuthHttpError => {
  if (error.reason === "worker_revoked") {
    return new WorkerAuthHttpError({
      status: 403,
      code: "worker_revoked",
      message: error.message,
    });
  }
  if (error.reason === "invalid_token" || error.reason === "not_found") {
    return new WorkerAuthHttpError({
      status: 401,
      code: "unauthorized",
      message: error.message,
    });
  }
  return new WorkerAuthHttpError({
    status: 500,
    code: "worker_auth_error",
    message: error.message,
  });
};

/**
 * C1-1 HTTP authentication middleware for worker endpoints:
 * validates bearer tokens against `WorkerRegistryPort`, rejects revoked workers with
 * `403 worker_revoked` and invalid/expired tokens with `401 unauthorized`, and validates
 * project membership and active fenced lease headers.
 */
export class WorkerAuthMiddleware extends Context.Service<
  WorkerAuthMiddleware,
  {
    readonly authenticateWorker: (
      workerId: WorkerId,
      authorizationHeader: string | null,
      options?: {
        readonly requiredKind?: "enrollment" | "short_lived";
        readonly projectId?: ProjectId;
      },
    ) => Effect.Effect<
      { readonly worker: WorkerDescriptor; readonly bearerToken: string },
      WorkerAuthHttpError
    >;
    readonly requireProjectAllowed: (
      worker: WorkerDescriptor,
      projectId: ProjectId,
    ) => Effect.Effect<void, WorkerAuthHttpError>;
    readonly verifyActiveLeaseToken: (input: {
      readonly workerId: WorkerId;
      readonly projectId: ProjectId;
      readonly stepId: FactoryStepId;
      readonly leaseTokenHeader: string | null;
    }) => Effect.Effect<LeaseRecord, WorkerAuthHttpError>;
    readonly verifyActiveLeaseFence: (input: {
      readonly workerId: WorkerId;
      readonly stepId: FactoryStepId;
      readonly attemptId?: FactoryAttemptId;
      readonly leaseFenceHeader: string | null;
    }) => Effect.Effect<FactoryLeaseFence, WorkerAuthHttpError>;
    readonly verifyActiveLeaseForStep: (input: {
      readonly workerId: WorkerId;
      readonly stepId: FactoryStepId;
      readonly attemptId?: FactoryAttemptId;
      readonly leaseFenceHeader: string | null;
    }) => Effect.Effect<LeaseRecord, WorkerAuthHttpError>;
  }
>()("t3/factory/fleet/registry/WorkerAuthMiddleware") {}

const make = Effect.gen(function* () {
  const registry = yield* WorkerRegistryPort;
  const leases = yield* LeasePort;

  const authenticateWorker: WorkerAuthMiddleware["Service"]["authenticateWorker"] = Effect.fn(
    "WorkerAuthMiddleware.authenticateWorker",
  )(function* (workerId, authorizationHeader, options) {
    const bearerToken = extractBearerToken(authorizationHeader);
    if (bearerToken === null) {
      return yield* new WorkerAuthHttpError({
        status: 401,
        code: "unauthorized",
        message: "Missing or malformed Authorization: Bearer <token> header.",
      });
    }
    const worker = yield* registry
      .authenticateWorkerToken(workerId, bearerToken, options)
      .pipe(Effect.mapError(mapRegistryAuthError));
    return { worker, bearerToken };
  });

  const requireProjectAllowed: WorkerAuthMiddleware["Service"]["requireProjectAllowed"] = Effect.fn(
    "WorkerAuthMiddleware.requireProjectAllowed",
  )(function* (worker, projectId) {
    if (worker.allowedProjectIds !== null && !worker.allowedProjectIds.includes(projectId)) {
      return yield* new WorkerAuthHttpError({
        status: 403,
        code: "project_not_allowed",
        message: `Worker ${worker.workerId} is not authorized for project ${projectId}.`,
      });
    }
  });

  const verifyActiveLeaseToken: WorkerAuthMiddleware["Service"]["verifyActiveLeaseToken"] =
    Effect.fn("WorkerAuthMiddleware.verifyActiveLeaseToken")(function* (input) {
      const parsed = parseLeaseTokenHeader(input.leaseTokenHeader);
      if (parsed === null) {
        return yield* new WorkerAuthHttpError({
          status: 401,
          code: "missing_lease_token",
          message: "Missing or invalid x-factory-lease-token header.",
        });
      }

      const activeLeases = yield* leases
        .listLeases({
          workerId: input.workerId,
          projectId: input.projectId,
          activeOnly: true,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new WorkerAuthHttpError({
                status: 500,
                code: "lease_store_error",
                message: error.message,
              }),
          ),
        );

      let matched: LeaseRecord | undefined;
      switch (parsed.kind) {
        case "lease_and_fence":
          matched = activeLeases.find(
            (lease) =>
              lease.stepId === input.stepId &&
              lease.leaseId === parsed.leaseId &&
              lease.fenceToken === parsed.fenceToken,
          );
          break;
        case "fence_only":
          matched = activeLeases.find(
            (lease) => lease.stepId === input.stepId && lease.fenceToken === parsed.fenceToken,
          );
          break;
        case "lease_id_only":
          matched = activeLeases.find(
            (lease) => lease.stepId === input.stepId && lease.leaseId === parsed.leaseId,
          );
          break;
      }

      if (matched === undefined) {
        return yield* new WorkerAuthHttpError({
          status: 403,
          code: "invalid_lease_token",
          message: `No active lease matches the provided lease token for worker ${input.workerId} and project ${input.projectId}.`,
        });
      }

      const fenceCheck = yield* leases
        .verifyActiveFence({
          stepId: matched.stepId,
          attemptId: matched.attemptId,
          fenceToken: matched.fenceToken,
          workerId: input.workerId,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new WorkerAuthHttpError({
                status: 500,
                code: "lease_store_error",
                message: error.message,
              }),
          ),
        );

      if (!fenceCheck.valid) {
        if (fenceCheck.reason === "worker_revoked") {
          return yield* new WorkerAuthHttpError({
            status: 403,
            code: "worker_revoked",
            message: fenceCheck.message ?? `Worker ${input.workerId} is revoked.`,
          });
        }
        return yield* new WorkerAuthHttpError({
          status: 409,
          code: fenceCheck.reason ?? "stale_fence",
          message: fenceCheck.message ?? "Lease token is no longer active.",
        });
      }

      return matched;
    });

  const verifyActiveLeaseFence: WorkerAuthMiddleware["Service"]["verifyActiveLeaseFence"] =
    Effect.fn("WorkerAuthMiddleware.verifyActiveLeaseFence")(function* (input) {
      const fenceToken = parseLeaseFenceHeader(input.leaseFenceHeader);
      if (fenceToken === null) {
        return yield* new WorkerAuthHttpError({
          status: 400,
          code: "invalid_lease_fence",
          message: "Missing or invalid x-factory-lease-fence header (expected positive integer).",
        });
      }

      const fenceCheck = yield* leases
        .verifyActiveFence({
          stepId: input.stepId,
          ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
          fenceToken,
          workerId: input.workerId,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new WorkerAuthHttpError({
                status: 500,
                code: "lease_store_error",
                message: error.message,
              }),
          ),
        );

      if (!fenceCheck.valid) {
        if (fenceCheck.reason === "worker_revoked") {
          return yield* new WorkerAuthHttpError({
            status: 403,
            code: "worker_revoked",
            message: fenceCheck.message ?? `Worker ${input.workerId} is revoked.`,
          });
        }
        return yield* new WorkerAuthHttpError({
          status: 409,
          code: fenceCheck.reason ?? "stale_fence",
          message: fenceCheck.message ?? `Stale or inactive lease fence ${fenceToken}.`,
        });
      }

      return fenceToken;
    });

  const verifyActiveLeaseForStep: WorkerAuthMiddleware["Service"]["verifyActiveLeaseForStep"] =
    Effect.fn("WorkerAuthMiddleware.verifyActiveLeaseForStep")(function* (input) {
      const fenceToken = yield* verifyActiveLeaseFence(input);
      const activeLeases = yield* leases
        .listLeases({
          workerId: input.workerId,
          activeOnly: true,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new WorkerAuthHttpError({
                status: 500,
                code: "lease_store_error",
                message: error.message,
              }),
          ),
        );
      const activeLease = activeLeases.find(
        (lease) =>
          lease.stepId === input.stepId &&
          lease.fenceToken === fenceToken &&
          (input.attemptId === undefined || lease.attemptId === input.attemptId),
      );
      if (activeLease === undefined) {
        return yield* new WorkerAuthHttpError({
          status: 409,
          code: "stale_fence",
          message: `No active lease found for worker ${input.workerId} on step ${input.stepId} with fence ${fenceToken}.`,
        });
      }
      return activeLease;
    });

  return WorkerAuthMiddleware.of({
    authenticateWorker,
    requireProjectAllowed,
    verifyActiveLeaseToken,
    verifyActiveLeaseFence,
    verifyActiveLeaseForStep,
  });
});

export const layer: Layer.Layer<WorkerAuthMiddleware, never, WorkerRegistryPort | LeasePort> =
  Layer.effect(WorkerAuthMiddleware, make);
