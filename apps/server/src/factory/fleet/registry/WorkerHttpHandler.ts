import {
  CheckpointOpenWait,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  LeaseId,
  PositiveInt,
  ProjectId,
  Sha256Hex,
  TrimmedNonEmptyString,
  WorkerCapability,
  WorkerId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  C1WorkerHttpGateway,
  type C1GetCheckpointBundleHttpInput,
  type C1PutCheckpointBundleHttpInput,
  type C1WorkerCheckInHttpInput,
  type C1WorkerHttpResult,
  type C1WorkerLeaseHeartbeatHttpInput,
} from "../../c1/ports/C1Gateways.ts";
import { CheckpointPort, type CheckpointPortError } from "../../c1/ports/CheckpointPort.ts";
import { LeasePort, type LeasePortError } from "../../c1/ports/LeasePort.ts";
import { WorkerRegistryPort, type WorkerRegistryError } from "../../c1/ports/WorkerRegistryPort.ts";
import { WorkerAuthHttpError, WorkerAuthMiddleware } from "./WorkerAuthMiddleware.ts";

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
const decodePutCheckpointBundleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PutCheckpointBundleBody),
);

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

/** C1-1 / C1-3 HTTP handler implementing `C1WorkerHttpGateway` checkin, heartbeat, and checkpoint bundle routes. */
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
  }
>()("t3/factory/fleet/registry/WorkerHttpHandler") {}

const make = Effect.gen(function* () {
  const registry = yield* WorkerRegistryPort;
  const leases = yield* LeasePort;
  const checkpoints = yield* CheckpointPort;
  const auth = yield* WorkerAuthMiddleware;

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
      yield* auth.verifyActiveLeaseToken({
        workerId,
        projectId: manifest.projectId,
        stepId: manifest.stepId,
        leaseTokenHeader: input.leaseTokenHeader,
      });

      const bundle = yield* checkpoints.readDiffBundle(input.checkpointId);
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

      const activeLease = yield* auth.verifyActiveLeaseForStep({
        workerId,
        stepId: body.stepId,
        attemptId: body.attemptId,
        leaseFenceHeader: input.leaseFenceHeader,
      });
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
        uncommittedDiffBytes = new Uint8Array(Buffer.from(body.uncommittedDiffBase64, "base64"));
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

  return WorkerHttpHandler.of({
    workerCheckIn,
    workerLeaseHeartbeat,
    getCheckpointBundle,
    putCheckpointBundle,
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
      });
    }),
  );
