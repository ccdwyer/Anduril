import {
  FactoryFleetError,
  type FactoryFleetDrainWorkerInput,
  type FactoryFleetDrainWorkerResult,
  type FactoryFleetEnrollWorkerInput,
  type FactoryFleetEnrollWorkerResult,
  type FactoryFleetListLeasesInput,
  type FactoryFleetListLeasesResult,
  type FactoryFleetListWorkersInput,
  type FactoryFleetListWorkersResult,
  type FactoryFleetRevokeWorkerInput,
  type FactoryFleetRevokeWorkerResult,
  type FactoryFleetUpdateLabelsInput,
  type FactoryFleetUpdateLabelsResult,
  type ProjectPrincipal,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import type { C1RpcSession } from "../../c1/ports/C1Gateways.ts";
import { LeasePort, type LeasePortError } from "../../c1/ports/LeasePort.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import { WorkerRegistryPort, type WorkerRegistryError } from "../../c1/ports/WorkerRegistryPort.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";

/**
 * C1-1 WS RPC handler implementing the fleet registry & lease inspection methods of
 * `FACTORY_FLEET_WS_METHODS`: `listWorkers`, `enrollWorker`, `updateLabels`,
 * `drainWorker`, `revokeWorker`, and `listLeases`.
 */
export class FleetRegistryRpc extends Context.Service<
  FleetRegistryRpc,
  {
    readonly listWorkers: (
      input: FactoryFleetListWorkersInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetListWorkersResult, FactoryFleetError>;
    readonly enrollWorker: (
      input: FactoryFleetEnrollWorkerInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetEnrollWorkerResult, FactoryFleetError>;
    readonly updateLabels: (
      input: FactoryFleetUpdateLabelsInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetUpdateLabelsResult, FactoryFleetError>;
    readonly drainWorker: (
      input: FactoryFleetDrainWorkerInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetDrainWorkerResult, FactoryFleetError>;
    readonly revokeWorker: (
      input: FactoryFleetRevokeWorkerInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetRevokeWorkerResult, FactoryFleetError>;
    readonly listLeases: (
      input: FactoryFleetListLeasesInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetListLeasesResult, FactoryFleetError>;
  }
>()("t3/factory/fleet/registry/FleetRegistryRpc") {}

const mapRegistryError = (error: WorkerRegistryError): FactoryFleetError => {
  switch (error.reason) {
    case "not_found":
      return new FactoryFleetError({ reason: "not_found", message: error.message });
    case "already_exists":
    case "invalid_input":
    case "invalid_token":
      return new FactoryFleetError({ reason: "invalid_input", message: error.message });
    case "worker_revoked":
      return new FactoryFleetError({ reason: "worker_revoked", message: error.message });
    case "worker_draining":
      return new FactoryFleetError({ reason: "worker_draining", message: error.message });
    case "store":
      return new FactoryFleetError({ reason: "store", message: error.message });
  }
};

const mapLeaseError = (error: LeasePortError): FactoryFleetError => {
  switch (error.reason) {
    case "not_found":
      return new FactoryFleetError({ reason: "not_found", message: error.message });
    case "lease_conflict":
      return new FactoryFleetError({ reason: "lease_conflict", message: error.message });
    case "stale_fence":
    case "lease_expired":
      return new FactoryFleetError({ reason: "stale_fence", message: error.message });
    case "worker_revoked":
      return new FactoryFleetError({ reason: "worker_revoked", message: error.message });
    case "worker_draining":
      return new FactoryFleetError({ reason: "worker_draining", message: error.message });
    case "invalid_input":
      return new FactoryFleetError({ reason: "invalid_input", message: error.message });
    case "store":
      return new FactoryFleetError({ reason: "store", message: error.message });
  }
};

const hasFleetManageRole = (principal: ProjectPrincipal): boolean => {
  if (principal.globalOperator) return true;
  for (const roles of Object.values(principal.rolesByProject)) {
    if (roles.includes("operator") || roles.includes("owner")) return true;
  }
  return false;
};

const make = Effect.gen(function* () {
  const registry = yield* WorkerRegistryPort;
  const leases = yield* LeasePort;
  const identity = yield* SteeringIdentity.SteeringIdentity;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedProjectRoles)),
    );

  const requireNonMcpSession = (session: C1RpcSession) => {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return Effect.fail(
        new FactoryFleetError({
          reason: "not_permitted",
          message: "MCP client tokens are not permitted to access fleet RPC methods.",
        }),
      );
    }
    return Effect.void;
  };

  const requireOperator = Effect.fn("FleetRegistryRpc.requireOperator")(function* (
    session: C1RpcSession,
  ) {
    yield* requireNonMcpSession(session);
    const projectRolesOpt = yield* resolveProjectRoles();
    if (Option.isSome(projectRolesOpt)) {
      const principalOpt = yield* projectRolesOpt.value.resolveActor(session).pipe(
        Effect.mapError(
          (error) =>
            new FactoryFleetError({
              reason: "store",
              message: `Failed to resolve caller roles: ${error.message}`,
            }),
        ),
      );
      if (Option.isSome(principalOpt)) {
        if (hasFleetManageRole(principalOpt.value)) {
          return principalOpt.value.actorId;
        }
        return yield* new FactoryFleetError({
          reason: "operator_required",
          message: `Actor ${principalOpt.value.actorId} requires operator or owner role to mutate fleet state.`,
        });
      }
    }

    const actor = identity.actorOf(session);
    if (actor === null) {
      return yield* new FactoryFleetError({
        reason: "operator_required",
        message: "Operator or owner authentication is required for fleet mutations.",
      });
    }
    if (identity.controlRoleOf(actor) === null) {
      return yield* new FactoryFleetError({
        reason: "operator_required",
        message: `Actor ${actor} requires operator or owner role to mutate fleet state.`,
      });
    }
    return actor;
  });

  const listWorkers: FleetRegistryRpc["Service"]["listWorkers"] = Effect.fn(
    "FleetRegistryRpc.listWorkers",
  )(function* (input, session) {
    yield* requireNonMcpSession(session);

    const projectRolesOpt = yield* resolveProjectRoles();
    if (input.projectId !== undefined && Option.isSome(projectRolesOpt)) {
      const principalOpt = yield* projectRolesOpt.value
        .resolveActor(session)
        .pipe(
          Effect.mapError(
            (error) => new FactoryFleetError({ reason: "store", message: error.message }),
          ),
        );
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryFleetError({
          reason: "not_permitted",
          message: "Authenticated principal is not permitted to list workers for this project.",
        });
      }
      const allowed = yield* projectRolesOpt.value
        .canAccessProject({
          actorId: principalOpt.value.actorId,
          projectId: input.projectId,
          action: "read_request",
        })
        .pipe(
          Effect.mapError(
            (error) => new FactoryFleetError({ reason: "store", message: error.message }),
          ),
        );
      if (!allowed) {
        return yield* new FactoryFleetError({
          reason: "not_permitted",
          message: `Actor ${principalOpt.value.actorId} cannot inspect workers for project ${input.projectId}.`,
        });
      }
    }

    const workers = yield* registry
      .listWorkers({
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.os === undefined ? {} : { os: input.os }),
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      })
      .pipe(Effect.mapError(mapRegistryError));

    return { workers: [...workers] };
  });

  const enrollWorker: FleetRegistryRpc["Service"]["enrollWorker"] = Effect.fn(
    "FleetRegistryRpc.enrollWorker",
  )(function* (input, session) {
    yield* requireOperator(session);
    const enrolled = yield* registry
      .enroll({
        ...(input.workerId === undefined ? {} : { workerId: input.workerId }),
        hostName: input.hostName,
        os: input.os,
        ...(input.labels === undefined ? {} : { labels: input.labels }),
        ...(input.allowedProjectIds === undefined
          ? {}
          : { allowedProjectIds: input.allowedProjectIds }),
        capabilities: input.capabilities,
        interactiveSlotsTotal: input.interactiveSlotsTotal,
        headlessSlotsTotal: input.headlessSlotsTotal,
        ...(input.isolationMode === undefined ? {} : { isolationMode: input.isolationMode }),
      })
      .pipe(Effect.mapError(mapRegistryError));

    return {
      worker: enrolled.worker,
      enrollmentToken: TrimmedNonEmptyString.make(enrolled.enrollmentToken),
      credentialId: enrolled.credentialId,
    };
  });

  const updateLabels: FleetRegistryRpc["Service"]["updateLabels"] = Effect.fn(
    "FleetRegistryRpc.updateLabels",
  )(function* (input, session) {
    yield* requireOperator(session);
    const worker = yield* registry
      .updateLabels({
        workerId: input.workerId,
        labels: input.labels,
        ...(input.allowedProjectIds === undefined
          ? {}
          : { allowedProjectIds: input.allowedProjectIds }),
        ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      })
      .pipe(Effect.mapError(mapRegistryError));

    return { worker };
  });

  const drainWorker: FleetRegistryRpc["Service"]["drainWorker"] = Effect.fn(
    "FleetRegistryRpc.drainWorker",
  )(function* (input, session) {
    yield* requireOperator(session);
    const worker = yield* registry
      .drain(input.workerId, input.reason)
      .pipe(Effect.mapError(mapRegistryError));

    return { worker };
  });

  const revokeWorker: FleetRegistryRpc["Service"]["revokeWorker"] = Effect.fn(
    "FleetRegistryRpc.revokeWorker",
  )(function* (input, session) {
    yield* requireOperator(session);
    const revoked = yield* registry
      .revoke(input.workerId, input.reason)
      .pipe(Effect.mapError(mapRegistryError));
    const revokedLeases = yield* leases
      .revokeForWorker(input.workerId)
      .pipe(Effect.mapError(mapLeaseError));

    return {
      worker: revoked.worker,
      revokedLeasesCount: revokedLeases.length,
      wipeRequested: revoked.wipeRequested,
      auditNote: revoked.auditNote,
    };
  });

  const listLeases: FleetRegistryRpc["Service"]["listLeases"] = Effect.fn(
    "FleetRegistryRpc.listLeases",
  )(function* (input, session) {
    yield* requireNonMcpSession(session);

    const projectRolesOpt = yield* resolveProjectRoles();
    let callerPrincipal: ProjectPrincipal | null = null;
    if (Option.isSome(projectRolesOpt)) {
      const principalOpt = yield* projectRolesOpt.value
        .resolveActor(session)
        .pipe(
          Effect.mapError(
            (error) => new FactoryFleetError({ reason: "store", message: error.message }),
          ),
        );
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryFleetError({
          reason: "not_permitted",
          message: "Authenticated principal is required to list leases.",
        });
      }
      callerPrincipal = principalOpt.value;
      if (input.projectId !== undefined && !callerPrincipal.globalOperator) {
        const allowed = yield* projectRolesOpt.value
          .canAccessProject({
            actorId: callerPrincipal.actorId,
            projectId: input.projectId,
            action: "read_request",
          })
          .pipe(
            Effect.mapError(
              (error) => new FactoryFleetError({ reason: "store", message: error.message }),
            ),
          );
        if (!allowed) {
          return yield* new FactoryFleetError({
            reason: "not_permitted",
            message: `Actor ${callerPrincipal.actorId} is not permitted to list leases for project ${input.projectId}.`,
          });
        }
      }
    }

    const allLeases = yield* leases
      .listLeases({
        ...(input.workerId === undefined ? {} : { workerId: input.workerId }),
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        ...(input.activeOnly === undefined ? {} : { activeOnly: input.activeOnly }),
      })
      .pipe(Effect.mapError(mapLeaseError));

    if (callerPrincipal === null || callerPrincipal.globalOperator) {
      return { leases: [...allLeases] };
    }

    const visibleLeases = allLeases.filter((lease) => {
      const roles = callerPrincipal.rolesByProject[lease.projectId];
      return roles !== undefined && roles.length > 0;
    });
    return { leases: visibleLeases };
  });

  return FleetRegistryRpc.of({
    listWorkers,
    enrollWorker,
    updateLabels,
    drainWorker,
    revokeWorker,
    listLeases,
  });
});

export const layer: Layer.Layer<
  FleetRegistryRpc,
  never,
  WorkerRegistryPort | LeasePort | SteeringIdentity.SteeringIdentity
> = Layer.effect(FleetRegistryRpc, make);
