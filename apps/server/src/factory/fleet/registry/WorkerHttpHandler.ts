import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { CheckpointOpenWait } from "@t3tools/contracts/factoryCheckpoints";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  LeaseId,
  SlotId,
  SlotPoolKind,
  WorkerCapability,
  WorkerId,
  WorkerIsolationMode,
  type LeaseRecord,
} from "@t3tools/contracts/factoryFleet";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  C1WorkerHttpGateway,
  type C1GetCheckpointBundleHttpInput,
  type C1PutCheckpointBundleHttpInput,
  type C1WorkerAcquireLeaseHttpInput,
  type C1WorkerCheckInHttpInput,
  type C1WorkerConfirmWipeHttpInput,
  type C1WorkerHttpResult,
  type C1WorkerLeaseHeartbeatHttpInput,
  type C1WorkerReleaseLeaseHttpInput,
  type C1WorkerRequestSlotHttpInput,
} from "../FleetGateways.ts";
import { CheckpointPort, type CheckpointPortError } from "../checkpoints/CheckpointPort.ts";
import { LeasePort, type LeasePortError } from "../leases/LeasePort.ts";
import { SchedulerPort, type SchedulerPortError } from "../scheduler/SchedulerPort.ts";
import { WorkerRegistryPort, type WorkerRegistryError } from "./WorkerRegistryPort.ts";
import {
  WorkerAuthHttpError,
  WorkerAuthMiddleware,
  extractBearerToken,
  parseLeaseFenceHeader,
  parseLeaseTokenHeader,
} from "./WorkerAuthMiddleware.ts";
import { WorkerRegistryAdmin, getWorkerRegistryAdmin } from "./WorkerRegistry.ts";

const WorkerCheckInBody = Schema.Struct({
  clockOffsetMs: Schema.optional(Schema.NullOr(Schema.Number)),
  clockUncertaintyMs: Schema.optional(Schema.NullOr(Schema.Number)),
  reportedCapabilities: Schema.optional(Schema.Array(WorkerCapability)),
  healthNote: Schema.optional(Schema.NullOr(Schema.String)),
});

const WorkerLeaseHeartbeatBody = Schema.Struct({
  leaseId: LeaseId,
  fenceToken: FactoryLeaseFence,
  extendTtlMs: PositiveInt,
});

const WorkerAcquireLeaseBody = Schema.Struct({
  projectId: ProjectId,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  stepId: FactoryStepId,
  attemptId: FactoryAttemptId,
  slotId: SlotId,
  poolKind: SlotPoolKind,
  emitterId: FactoryEmitterId,
  emitterEpoch: FactoryEmitterEpoch,
  ttlMs: PositiveInt,
});

const WorkerReleaseLeaseBody = Schema.Struct({
  leaseId: LeaseId,
  fenceToken: FactoryLeaseFence,
});

const WorkerRequestSlotBody = Schema.Struct({
  projectId: ProjectId,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  stepId: FactoryStepId,
  requiredPool: SlotPoolKind,
  requiredCapabilities: Schema.Array(WorkerCapability),
  preferredWorkerId: Schema.optional(Schema.NullOr(WorkerId)),
  graceWindowMs: Schema.optional(NonNegativeInt),
  requiredIsolationMode: Schema.optional(WorkerIsolationMode),
});

const WorkerConfirmWipeBody = Schema.Struct({
  verifiedClean: Schema.Boolean,
  note: Schema.optional(Schema.NullOr(Schema.String)),
});

const PutCheckpointBundleBody = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  requestId: Schema.optional(FactoryRequestId),
  runId: Schema.optional(FactoryRunId),
  stepId: FactoryStepId,
  attemptId: FactoryAttemptId,
  sourceCommit: TrimmedNonEmptyString,
  dependencyLockHash: Sha256Hex,
  uncommittedDiffBase64: Schema.optional(Schema.String),
  uncommittedDiffText: Schema.optional(Schema.String),
  intentRevision: FactoryIntentRevision,
  turnSummary: Schema.String.check(Schema.isMaxLength(4_096)),
  openWaits: Schema.optional(Schema.Array(CheckpointOpenWait)),
});

const decodeCheckInBody = Schema.decodeUnknownEffect(WorkerCheckInBody);
const decodeLeaseHeartbeatBody = Schema.decodeUnknownEffect(WorkerLeaseHeartbeatBody);
const decodeAcquireLeaseBody = Schema.decodeUnknownEffect(WorkerAcquireLeaseBody);
const decodeReleaseLeaseBody = Schema.decodeUnknownEffect(WorkerReleaseLeaseBody);
const decodeRequestSlotBody = Schema.decodeUnknownEffect(WorkerRequestSlotBody);
const decodeConfirmWipeBody = Schema.decodeUnknownEffect(WorkerConfirmWipeBody);
const decodePutCheckpointBundleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PutCheckpointBundleBody),
);

export type {
  C1WorkerAcquireLeaseHttpInput,
  C1WorkerConfirmWipeHttpInput,
  C1WorkerReleaseLeaseHttpInput,
  C1WorkerRequestSlotHttpInput,
};

const httpError = (status: number, code: string, message: string): C1WorkerHttpResult => ({
  _tag: "Error",
  status,
  code,
  message,
});

const fromAuthError = (error: WorkerAuthHttpError): C1WorkerHttpResult =>
  httpError(error.status, error.code, error.message);

const fromRegistryError = (error: WorkerRegistryError): C1WorkerHttpResult => {
  switch (error.reason) {
    case "worker_revoked":
      return httpError(403, "worker_revoked", error.message);
    case "invalid_token":
    case "not_found":
      return httpError(401, "unauthorized", error.message);
    case "worker_draining":
      return httpError(409, "worker_draining", error.message);
    case "invalid_input":
    case "already_exists":
      return httpError(400, error.reason, error.message);
    case "store":
      return httpError(500, "store_error", error.message);
  }
};

const fromLeaseError = (error: LeasePortError): C1WorkerHttpResult => {
  switch (error.reason) {
    case "worker_revoked":
      return httpError(403, "worker_revoked", error.message);
    case "not_found":
      return httpError(404, "not_found", error.message);
    case "stale_fence":
      return httpError(409, "stale_fence", error.message);
    case "lease_expired":
      return httpError(409, "lease_expired", error.message);
    case "lease_conflict":
      return httpError(409, "lease_conflict", error.message);
    case "worker_draining":
      return httpError(409, "worker_draining", error.message);
    case "invalid_input":
      return httpError(400, "invalid_input", error.message);
    case "store":
      return httpError(500, "store_error", error.message);
  }
};

const fromCheckpointError = (error: CheckpointPortError): C1WorkerHttpResult => {
  switch (error.reason) {
    case "not_found":
      return httpError(404, "not_found", error.message);
    case "worker_revoked":
      return httpError(403, "worker_revoked", error.message);
    case "not_permitted":
      return httpError(403, "not_permitted", error.message);
    case "stale_fence":
      return httpError(409, "stale_fence", error.message);
    case "checkpoint_secret_detected":
      return httpError(422, "checkpoint_secret_detected", error.message);
    case "sha256_mismatch":
    case "invalid_manifest":
      return httpError(400, error.reason, error.message);
    case "store":
      return httpError(500, "store_error", error.message);
  }
};

const fromSchedulerError = (error: SchedulerPortError): C1WorkerHttpResult => {
  switch (error.reason) {
    case "not_found":
      return httpError(404, "not_found", error.message);
    case "project_not_allowed":
      return httpError(403, "project_not_allowed", error.message);
    case "pool_mismatch":
    case "capability_mismatch":
    case "slot_unavailable":
    case "worker_unavailable":
      return httpError(409, error.reason, error.message);
    case "invalid_input":
      return httpError(400, "invalid_input", error.message);
    case "store":
      return httpError(500, "store_error", error.message);
  }
};

const parseWorkerIdHeader = (
  header: string | null,
): Effect.Effect<WorkerId, WorkerAuthHttpError> => {
  const trimmed = header?.trim() ?? "";
  if (trimmed.length === 0) {
    return Effect.fail(
      new WorkerAuthHttpError({
        status: 401,
        code: "missing_worker_id",
        message: "Missing x-factory-worker-id header.",
      }),
    );
  }
  return Effect.succeed(WorkerId.make(trimmed));
};

/** C1-1 / C1-3 HTTP handler implementing `C1WorkerHttpGateway` plus lease, slot, and wipe routes. */
export class WorkerHttpHandler extends Context.Service<
  WorkerHttpHandler,
  {
    readonly workerCheckIn: (input: C1WorkerCheckInHttpInput) => Effect.Effect<C1WorkerHttpResult>;
    readonly workerLeaseHeartbeat: (
      input: C1WorkerLeaseHeartbeatHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
    readonly getCheckpointBundle: (
      input: C1GetCheckpointBundleHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
    readonly putCheckpointBundle: (
      input: C1PutCheckpointBundleHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
    readonly handleAcquireLease: (
      input: C1WorkerAcquireLeaseHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
    readonly handleReleaseLease: (
      input: C1WorkerReleaseLeaseHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
    readonly handleRequestSlot: (
      input: C1WorkerRequestSlotHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
    readonly handleConfirmWipe: (
      input: C1WorkerConfirmWipeHttpInput,
    ) => Effect.Effect<C1WorkerHttpResult>;
  }
>()("t3/factory/fleet/registry/WorkerHttpHandler") {}

const make = Effect.gen(function* () {
  const registry = yield* WorkerRegistryPort;
  const leases = yield* LeasePort;
  const checkpoints = yield* CheckpointPort;
  const auth = yield* WorkerAuthMiddleware;
  const constructedScheduler = yield* Effect.serviceOption(SchedulerPort);
  const constructedRegistryAdmin = yield* Effect.serviceOption(WorkerRegistryAdmin);

  const resolveScheduler = () =>
    Effect.serviceOption(SchedulerPort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedScheduler)),
    );

  const resolveRegistryAdmin = () =>
    Effect.serviceOption(WorkerRegistryAdmin).pipe(
      Effect.map((opt) =>
        Option.orElse(opt, () =>
          Option.orElse(constructedRegistryAdmin, () =>
            Option.fromNullishOr(getWorkerRegistryAdmin(registry)),
          ),
        ),
      ),
    );

  const workerCheckIn: WorkerHttpHandler["Service"]["workerCheckIn"] = Effect.fn(
    "WorkerHttpHandler.workerCheckIn",
  )(function* (input) {
    return yield* Effect.gen(function* () {
      const { bearerToken } = yield* auth.authenticateWorker(
        input.workerId,
        input.authorizationHeader,
        { requiredKind: "enrollment" },
      );
      const body = yield* decodeCheckInBody(input.body).pipe(
        Effect.mapError(
          (cause) =>
            new WorkerAuthHttpError({
              status: 400,
              code: "invalid_body",
              message: `Invalid check-in request payload: ${String(cause)}`,
            }),
        ),
      );
      const result = yield* registry.checkIn({
        workerId: input.workerId,
        bearerToken,
        ...(body.clockOffsetMs === undefined ? {} : { clockOffsetMs: body.clockOffsetMs }),
        ...(body.clockUncertaintyMs === undefined
          ? {}
          : { clockUncertaintyMs: body.clockUncertaintyMs }),
        ...(body.reportedCapabilities === undefined
          ? {}
          : { reportedCapabilities: body.reportedCapabilities }),
        ...(body.healthNote === undefined ? {} : { healthNote: body.healthNote }),
      });
      return {
        _tag: "Json" as const,
        status: 200,
        body: result,
      };
    }).pipe(
      Effect.catchTags({
        WorkerAuthHttpError: (error) => Effect.succeed(fromAuthError(error)),
        WorkerRegistryError: (error) => Effect.succeed(fromRegistryError(error)),
      }),
    );
  });

  const workerLeaseHeartbeat: WorkerHttpHandler["Service"]["workerLeaseHeartbeat"] = Effect.fn(
    "WorkerHttpHandler.workerLeaseHeartbeat",
  )(function* (input) {
    return yield* Effect.gen(function* () {
      const { worker } = yield* auth.authenticateWorker(input.workerId, input.authorizationHeader);
      const body = yield* decodeLeaseHeartbeatBody(input.body).pipe(
        Effect.mapError(
          (cause) =>
            new WorkerAuthHttpError({
              status: 400,
              code: "invalid_body",
              message: `Invalid lease heartbeat payload: ${String(cause)}`,
            }),
        ),
      );
      const workerLeases = yield* leases.listLeases({ workerId: input.workerId });
      const targetLease = workerLeases.find((candidate) => candidate.leaseId === body.leaseId);
      if (targetLease !== undefined) {
        yield* auth.requireProjectAllowed(worker, targetLease.projectId);
      }
      const lease = yield* leases.renew({
        leaseId: body.leaseId,
        workerId: input.workerId,
        fenceToken: body.fenceToken,
        extendTtlMs: body.extendTtlMs,
      });
      return {
        _tag: "Json" as const,
        status: 200,
        body: { lease },
      };
    }).pipe(
      Effect.catchTags({
        WorkerAuthHttpError: (error) => Effect.succeed(fromAuthError(error)),
        LeasePortError: (error) => Effect.succeed(fromLeaseError(error)),
      }),
    );
  });

  const getCheckpointBundle: WorkerHttpHandler["Service"]["getCheckpointBundle"] = Effect.fn(
    "WorkerHttpHandler.getCheckpointBundle",
  )(function* (input) {
    return yield* Effect.gen(function* () {
      const workerId = yield* parseWorkerIdHeader(input.workerIdHeader);
      const { worker } = yield* auth.authenticateWorker(workerId, input.authorizationHeader);

      const manifestOpt = yield* checkpoints.get(input.checkpointId);
      if (Option.isNone(manifestOpt)) {
        return httpError(404, "not_found", `Checkpoint ${input.checkpointId} not found.`);
      }
      const manifest = manifestOpt.value;

      yield* auth.requireProjectAllowed(worker, manifest.projectId);

      // R2-S2-06: Scope bundle GET active-lease verification strictly to (requestId, stepId, projectId).
      const parsedToken = parseLeaseTokenHeader(input.leaseTokenHeader);
      if (parsedToken === null) {
        return yield* new WorkerAuthHttpError({
          status: 401,
          code: "missing_lease_token",
          message: "Missing or invalid x-factory-lease-token header.",
        });
      }
      const activeLeases = yield* leases
        .listLeases({
          workerId,
          projectId: manifest.projectId,
          requestId: manifest.requestId,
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
      let matchedLease: LeaseRecord | undefined;
      switch (parsedToken.kind) {
        case "lease_and_fence":
          matchedLease = activeLeases.find(
            (lease) =>
              lease.requestId === manifest.requestId &&
              lease.stepId === manifest.stepId &&
              lease.leaseId === parsedToken.leaseId &&
              lease.fenceToken === parsedToken.fenceToken,
          );
          break;
        case "fence_only":
          matchedLease = activeLeases.find(
            (lease) =>
              lease.requestId === manifest.requestId &&
              lease.stepId === manifest.stepId &&
              lease.fenceToken === parsedToken.fenceToken,
          );
          break;
        case "lease_id_only":
          matchedLease = activeLeases.find(
            (lease) =>
              lease.requestId === manifest.requestId &&
              lease.stepId === manifest.stepId &&
              lease.leaseId === parsedToken.leaseId,
          );
          break;
      }
      if (matchedLease === undefined) {
        return yield* new WorkerAuthHttpError({
          status: 403,
          code: "invalid_lease_token",
          message: `No active lease matches the provided lease token for worker ${workerId}, request ${manifest.requestId}, step ${manifest.stepId}.`,
        });
      }
      const bundle = yield* checkpoints.readDiffBundle(input.checkpointId);
      // The lease may have expired or been revoked while loading and hashing the patch.
      const getFenceCheck = yield* leases
        .verifyActiveFence({
          stepId: matchedLease.stepId,
          attemptId: matchedLease.attemptId,
          fenceToken: matchedLease.fenceToken,
          workerId,
          requestId: manifest.requestId,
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
      if (!getFenceCheck.valid) {
        return yield* new WorkerAuthHttpError({
          status: getFenceCheck.reason === "worker_revoked" ? 403 : 409,
          code: getFenceCheck.reason ?? "stale_fence",
          message: getFenceCheck.message ?? "Lease token is no longer active.",
        });
      }

      return {
        _tag: "Bytes" as const,
        status: 200,
        bytes: bundle.diffBytes,
        mimeType: "application/octet-stream",
      };
    }).pipe(
      Effect.catchTags({
        WorkerAuthHttpError: (error) => Effect.succeed(fromAuthError(error)),
        CheckpointPortError: (error) => Effect.succeed(fromCheckpointError(error)),
      }),
    );
  });

  const putCheckpointBundle: WorkerHttpHandler["Service"]["putCheckpointBundle"] = Effect.fn(
    "WorkerHttpHandler.putCheckpointBundle",
  )(function* (input) {
    return yield* Effect.gen(function* () {
      const workerId = yield* parseWorkerIdHeader(input.workerIdHeader);
      const { worker } = yield* auth.authenticateWorker(workerId, input.authorizationHeader);

      const rawJson = new TextDecoder().decode(input.body);
      const body = yield* decodePutCheckpointBundleJson(rawJson).pipe(
        Effect.mapError(
          (cause) =>
            new WorkerAuthHttpError({
              status: 400,
              code: "invalid_body",
              message: `Invalid checkpoint upload payload: ${String(cause)}`,
            }),
        ),
      );

      // R2-S2-06: Scope bundle PUT active-lease verification strictly to (requestId, stepId, attemptId, fenceToken).
      const fenceToken = parseLeaseFenceHeader(input.leaseFenceHeader);
      if (fenceToken === null) {
        return yield* new WorkerAuthHttpError({
          status: 400,
          code: "invalid_lease_fence",
          message: "Missing or invalid x-factory-lease-fence header (expected positive integer).",
        });
      }
      const activePutLeases = yield* leases
        .listLeases({
          workerId,
          ...(body.requestId === undefined ? {} : { requestId: body.requestId }),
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
      const candidates = activePutLeases.filter(
        (lease) =>
          lease.stepId === body.stepId &&
          lease.attemptId === body.attemptId &&
          lease.fenceToken === fenceToken &&
          (body.requestId === undefined || lease.requestId === body.requestId),
      );
      const [activeLease, ambiguous] =
        candidates.length < 2
          ? candidates
          : candidates.filter(
              (lease) =>
                (body.projectId === undefined || lease.projectId === body.projectId) &&
                (body.runId === undefined || lease.runId === body.runId),
            );
      if (ambiguous !== undefined) {
        return yield* new WorkerAuthHttpError({
          status: 409,
          code: "stale_fence",
          message: "Multiple active leases match this checkpoint. Specify the requestId.",
        });
      }
      if (activeLease === undefined) {
        return yield* new WorkerAuthHttpError({
          status: 409,
          code: "stale_fence",
          message: `No active lease found for worker ${workerId} on step ${body.stepId} with fence ${fenceToken}.`,
        });
      }
      const putFenceCheck = yield* leases
        .verifyActiveFence({
          stepId: activeLease.stepId,
          attemptId: activeLease.attemptId,
          fenceToken,
          workerId,
          ...({ requestId: activeLease.requestId } as object),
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
      if (!putFenceCheck.valid) {
        return yield* new WorkerAuthHttpError({
          status: putFenceCheck.reason === "worker_revoked" ? 403 : 409,
          code: putFenceCheck.reason ?? "stale_fence",
          message: putFenceCheck.message ?? `Stale or inactive lease fence ${fenceToken}.`,
        });
      }
      yield* auth.requireProjectAllowed(worker, activeLease.projectId);
      if (
        (body.projectId !== undefined && body.projectId !== activeLease.projectId) ||
        (body.requestId !== undefined && body.requestId !== activeLease.requestId) ||
        (body.runId !== undefined && body.runId !== activeLease.runId)
      ) {
        return yield* new WorkerAuthHttpError({
          status: 403,
          code: "project_not_allowed",
          message: `Checkpoint metadata does not match active lease ${activeLease.leaseId} scope.`,
        });
      }

      let uncommittedDiffBytes: Uint8Array;
      if (body.uncommittedDiffBase64 !== undefined) {
        const encoded = body.uncommittedDiffBase64.replace(/\s+/g, "");
        const decoded = Buffer.from(encoded, "base64");
        const canonical = decoded.toString("base64");
        if (
          body.uncommittedDiffText !== undefined ||
          (encoded !== canonical && encoded !== canonical.replace(/=+$/, ""))
        ) {
          return yield* new WorkerAuthHttpError({
            status: 400,
            code: "invalid_body",
            message: "Supply either a valid base64 checkpoint diff or a text diff.",
          });
        }
        uncommittedDiffBytes = decoded;
      } else if (body.uncommittedDiffText !== undefined) {
        uncommittedDiffBytes = new TextEncoder().encode(body.uncommittedDiffText);
      } else {
        uncommittedDiffBytes = new Uint8Array(0);
      }

      const checkpoint = yield* checkpoints.save({
        checkpointId: input.checkpointId,
        projectId: activeLease.projectId,
        requestId: activeLease.requestId,
        runId: activeLease.runId,
        stepId: activeLease.stepId,
        attemptId: activeLease.attemptId,
        sourceWorkerId: workerId,
        leaseFence: activeLease.fenceToken,
        sourceCommit: body.sourceCommit,
        dependencyLockHash: body.dependencyLockHash,
        uncommittedDiffBytes,
        intentRevision: body.intentRevision,
        turnSummary: body.turnSummary,
        openWaits: body.openWaits ?? [],
      });

      return {
        _tag: "Json" as const,
        status: 200,
        body: { checkpoint },
      };
    }).pipe(
      Effect.catchTags({
        WorkerAuthHttpError: (error) => Effect.succeed(fromAuthError(error)),
        CheckpointPortError: (error) => Effect.succeed(fromCheckpointError(error)),
      }),
    );
  });

  const handleAcquireLease: WorkerHttpHandler["Service"]["handleAcquireLease"] = Effect.fn(
    "WorkerHttpHandler.handleAcquireLease",
  )(function* (input) {
    return yield* Effect.gen(function* () {
      const { worker } = yield* auth.authenticateWorker(input.workerId, input.authorizationHeader);
      const body = yield* decodeAcquireLeaseBody(input.body).pipe(
        Effect.mapError(
          (cause) =>
            new WorkerAuthHttpError({
              status: 400,
              code: "invalid_body",
              message: `Invalid acquire lease payload: ${String(cause)}`,
            }),
        ),
      );
      yield* auth.requireProjectAllowed(worker, body.projectId);
      const lease = yield* leases.acquire({
        slotPolicy: "scheduled",
        workerId: input.workerId,
        projectId: body.projectId,
        requestId: body.requestId,
        runId: body.runId,
        stepId: body.stepId,
        attemptId: body.attemptId,
        slotId: body.slotId,
        poolKind: body.poolKind,
        emitterId: body.emitterId,
        emitterEpoch: body.emitterEpoch,
        ttlMs: body.ttlMs,
      });
      return {
        _tag: "Json" as const,
        status: 200,
        body: { lease },
      };
    }).pipe(
      Effect.catchTags({
        WorkerAuthHttpError: (error) => Effect.succeed(fromAuthError(error)),
        LeasePortError: (error) => Effect.succeed(fromLeaseError(error)),
      }),
    );
  });

  const handleReleaseLease: WorkerHttpHandler["Service"]["handleReleaseLease"] = Effect.fn(
    "WorkerHttpHandler.handleReleaseLease",
  )(function* (input) {
    return yield* Effect.gen(function* () {
      yield* auth.authenticateWorker(input.workerId, input.authorizationHeader);
      const body = yield* decodeReleaseLeaseBody(input.body).pipe(
        Effect.mapError(
          (cause) =>
            new WorkerAuthHttpError({
              status: 400,
              code: "invalid_body",
              message: `Invalid release lease payload: ${String(cause)}`,
            }),
        ),
      );
      const lease = yield* leases.release({
        leaseId: body.leaseId,
        workerId: input.workerId,
        fenceToken: body.fenceToken,
      });
      return {
        _tag: "Json" as const,
        status: 200,
        body: { lease },
      };
    }).pipe(
      Effect.catchTags({
        WorkerAuthHttpError: (error) => Effect.succeed(fromAuthError(error)),
        LeasePortError: (error) => Effect.succeed(fromLeaseError(error)),
      }),
    );
  });

  const handleRequestSlot: WorkerHttpHandler["Service"]["handleRequestSlot"] = Effect.fn(
    "WorkerHttpHandler.handleRequestSlot",
  )(function* (input) {
    return yield* Effect.gen(function* () {
      const { worker } = yield* auth.authenticateWorker(input.workerId, input.authorizationHeader);
      const body = yield* decodeRequestSlotBody(input.body).pipe(
        Effect.mapError(
          (cause) =>
            new WorkerAuthHttpError({
              status: 400,
              code: "invalid_body",
              message: `Invalid request slot payload: ${String(cause)}`,
            }),
        ),
      );
      yield* auth.requireProjectAllowed(worker, body.projectId);
      const schedulerOpt = yield* resolveScheduler();
      if (Option.isNone(schedulerOpt)) {
        return httpError(503, "scheduler_unavailable", "Fleet scheduler is not mounted.");
      }
      const result = yield* schedulerOpt.value.requestSlot({
        projectId: body.projectId,
        requestId: body.requestId,
        runId: body.runId,
        stepId: body.stepId,
        requiredPool: body.requiredPool,
        requiredCapabilities: body.requiredCapabilities,
        ...(body.preferredWorkerId === undefined
          ? { preferredWorkerId: input.workerId }
          : { preferredWorkerId: body.preferredWorkerId }),
        ...(body.graceWindowMs === undefined ? {} : { graceWindowMs: body.graceWindowMs }),
        ...(body.requiredIsolationMode === undefined
          ? {}
          : { requiredIsolationMode: body.requiredIsolationMode }),
      });
      return {
        _tag: "Json" as const,
        status: 200,
        body: { result },
      };
    }).pipe(
      Effect.catchTags({
        WorkerAuthHttpError: (error) => Effect.succeed(fromAuthError(error)),
        SchedulerPortError: (error) => Effect.succeed(fromSchedulerError(error)),
      }),
    );
  });

  const handleConfirmWipe: WorkerHttpHandler["Service"]["handleConfirmWipe"] = Effect.fn(
    "WorkerHttpHandler.handleConfirmWipe",
  )(function* (input) {
    return yield* Effect.gen(function* () {
      const bearerToken = extractBearerToken(input.authorizationHeader);
      if (bearerToken === null) {
        return yield* new WorkerAuthHttpError({
          status: 401,
          code: "unauthorized",
          message: "Missing or malformed Authorization: Bearer <token> header.",
        });
      }
      const body = yield* decodeConfirmWipeBody(input.body).pipe(
        Effect.mapError(
          (cause) =>
            new WorkerAuthHttpError({
              status: 400,
              code: "invalid_body",
              message: `Invalid confirm wipe payload: ${String(cause)}`,
            }),
        ),
      );
      const adminOpt = yield* resolveRegistryAdmin();
      if (Option.isSome(adminOpt)) {
        const wipe = yield* adminOpt.value.confirmWorkspaceWipe({
          workerId: input.workerId,
          bearerToken,
          verifiedClean: body.verifiedClean,
          ...(body.note === undefined ? {} : { note: body.note }),
        });
        return {
          _tag: "Json" as const,
          status: 200,
          body: { wipe },
        };
      }
      // Fallback for fake registry implementations without admin handle: require valid non-revoked auth.
      yield* auth.authenticateWorker(input.workerId, input.authorizationHeader, {
        requiredKind: "enrollment",
      });
      const wipe = yield* registry.recordWorkspaceWipe({
        workerId: input.workerId,
        verifiedClean: body.verifiedClean,
        ...(body.note === undefined ? {} : { note: body.note }),
      });
      return {
        _tag: "Json" as const,
        status: 200,
        body: { wipe },
      };
    }).pipe(
      Effect.catchTags({
        WorkerAuthHttpError: (error) => Effect.succeed(fromAuthError(error)),
        WorkerRegistryError: (error) => Effect.succeed(fromRegistryError(error)),
      }),
    );
  });

  return WorkerHttpHandler.of({
    workerCheckIn,
    workerLeaseHeartbeat,
    getCheckpointBundle,
    putCheckpointBundle,
    handleAcquireLease,
    handleReleaseLease,
    handleRequestSlot,
    handleConfirmWipe,
  });
});

export const layer: Layer.Layer<
  WorkerHttpHandler,
  never,
  WorkerRegistryPort | LeasePort | CheckpointPort | WorkerAuthMiddleware
> = Layer.effect(WorkerHttpHandler, make);

export const gatewayLayer: Layer.Layer<C1WorkerHttpGateway, never, WorkerHttpHandler> =
  Layer.effect(
    C1WorkerHttpGateway,
    Effect.gen(function* () {
      const handler = yield* WorkerHttpHandler;
      return C1WorkerHttpGateway.of({
        workerCheckIn: handler.workerCheckIn,
        workerLeaseHeartbeat: handler.workerLeaseHeartbeat,
        getCheckpointBundle: handler.getCheckpointBundle,
        putCheckpointBundle: handler.putCheckpointBundle,
        handleAcquireLease: handler.handleAcquireLease,
        handleReleaseLease: handler.handleReleaseLease,
        handleRequestSlot: handler.handleRequestSlot,
        handleConfirmWipe: handler.handleConfirmWipe,
      });
    }),
  );
