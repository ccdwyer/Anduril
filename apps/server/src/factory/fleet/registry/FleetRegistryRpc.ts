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
  type ProjectId,
  type ProjectPrincipal,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import type { C1RpcSession } from "../../c1/ports/C1Gateways.ts";
import { LeasePort, type LeasePortError } from "../../c1/ports/LeasePort.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import { SchedulerPort } from "../../c1/ports/SchedulerPort.ts";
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

const canManageProjectScope = (
  principal: ProjectPrincipal,
  allowedProjectIds: ReadonlyArray<ProjectId> | null,
): boolean => {
  if (principal.globalOperator) return true;
  if (allowedProjectIds === null || allowedProjectIds.length === 0) return false;
  return allowedProjectIds.every((projectId) => {
    const roles = principal.rolesByProject[projectId] ?? [];
    return roles.includes("operator") || roles.includes("owner");
  });
};

const make = Effect.gen(function* () {
  const registry = yield* WorkerRegistryPort;
  const leases = yield* LeasePort;
  const identity = yield* SteeringIdentity.SteeringIdentity;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const constructedScheduler = yield* Effect.serviceOption(SchedulerPort);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedProjectRoles)),
    );

  const resolveSql = () =>
    Effect.serviceOption(SqlClient.SqlClient).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedSql)),
    );

  const resolveScheduler = () =>
    Effect.serviceOption(SchedulerPort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedScheduler)),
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

  const requireOperatorForScope = Effect.fn("FleetRegistryRpc.requireOperatorForScope")(function* (
    session: C1RpcSession,
    targetProjectIds: ReadonlyArray<ProjectId> | null,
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
      // Fail closed when ProjectRolePort is mounted: NEVER fall back to single-principal SteeringIdentity.
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryFleetError({
          reason: "operator_required",
          message: `Authenticated subject "${session.subject}" is not a registered operator or owner.`,
        });
      }
      const principal = principalOpt.value;
      if (canManageProjectScope(principal, targetProjectIds)) {
        return principal.actorId;
      }
      return yield* new FactoryFleetError({
        reason: "operator_required",
        message: `Actor ${principal.actorId} requires global operator role or operator/owner role on all target worker projects.`,
      });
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
          message: "Authenticated principal is required to list workers.",
        });
      }
      callerPrincipal = principalOpt.value;
      if (input.projectId !== undefined) {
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
            message: `Actor ${callerPrincipal.actorId} cannot inspect workers for project ${input.projectId}.`,
          });
        }
      }
    }

    const workers = yield* registry
      .listWorkers({
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.os === undefined ? {} : { os: input.os }),
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      })
      .pipe(Effect.mapError(mapRegistryError));

    if (callerPrincipal === null || callerPrincipal.globalOperator) {
      return { workers: [...workers] };
    }

    const visibleWorkers = workers.filter((worker) => {
      if (worker.allowedProjectIds === null) {
        // Shared fleet workers are visible only if the caller holds at least one project role.
        return Object.values(callerPrincipal.rolesByProject).some((roles) => roles.length > 0);
      }
      return worker.allowedProjectIds.some(
        (pid) => (callerPrincipal.rolesByProject[pid]?.length ?? 0) > 0,
      );
    });
    return { workers: visibleWorkers };
  });

  const enrollWorker: FleetRegistryRpc["Service"]["enrollWorker"] = Effect.fn(
    "FleetRegistryRpc.enrollWorker",
  )(function* (input, session) {
    yield* requireOperatorForScope(session, input.allowedProjectIds ?? null);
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
    const existingOpt = yield* registry
      .getWorker(input.workerId)
      .pipe(Effect.mapError(mapRegistryError));
    if (Option.isNone(existingOpt)) {
      yield* requireOperatorForScope(session, null);
      return yield* new FactoryFleetError({
        reason: "not_found",
        message: `Worker ${input.workerId} not found.`,
      });
    }
    yield* requireOperatorForScope(session, existingOpt.value.allowedProjectIds);
    if (input.allowedProjectIds !== undefined) {
      yield* requireOperatorForScope(session, input.allowedProjectIds);
    }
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
    const existingOpt = yield* registry
      .getWorker(input.workerId)
      .pipe(Effect.mapError(mapRegistryError));
    if (Option.isNone(existingOpt)) {
      yield* requireOperatorForScope(session, null);
      return yield* new FactoryFleetError({
        reason: "not_found",
        message: `Worker ${input.workerId} not found.`,
      });
    }
    yield* requireOperatorForScope(session, existingOpt.value.allowedProjectIds);
    const worker = yield* registry
      .drain(input.workerId, input.reason)
      .pipe(Effect.mapError(mapRegistryError));

    return { worker };
  });

  const revokeWorker: FleetRegistryRpc["Service"]["revokeWorker"] = Effect.fn(
    "FleetRegistryRpc.revokeWorker",
  )(function* (input, session) {
    const existingOpt = yield* registry
      .getWorker(input.workerId)
      .pipe(Effect.mapError(mapRegistryError));
    if (Option.isNone(existingOpt)) {
      yield* requireOperatorForScope(session, null);
      return yield* new FactoryFleetError({
        reason: "not_found",
        message: `Worker ${input.workerId} not found.`,
      });
    }
    yield* requireOperatorForScope(session, existingOpt.value.allowedProjectIds);

    const sqlOpt = yield* resolveSql();
    const schedulerOpt = yield* resolveScheduler();

    const revokeBody = Effect.gen(function* () {
      const revoked = yield* registry
        .revoke(input.workerId, input.reason)
        .pipe(Effect.mapError(mapRegistryError));
      const revokedLeases = yield* leases
        .revokeForWorker(input.workerId)
        .pipe(Effect.mapError(mapLeaseError));

      if (Option.isSome(sqlOpt)) {
        const sql = sqlOpt.value;
        const slotsTable = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_scheduler_slots'
        `.pipe(
          Effect.mapError(
            (cause) =>
              new FactoryFleetError({
                reason: "store",
                message: `Failed checking scheduler slots table during revoke: ${String(cause)}`,
              }),
          ),
        );
        if (slotsTable.length > 0) {
          yield* sql`
            UPDATE factory_scheduler_slots
            SET occupied_by_request_id = NULL,
                occupied_by_run_id = NULL,
                occupied_by_step_id = NULL,
                occupied_by_project_id = NULL,
                assigned_at_ms = NULL
            WHERE worker_id = ${input.workerId}
              AND occupied_by_request_id IS NOT NULL
          `.pipe(
            Effect.mapError(
              (cause) =>
                new FactoryFleetError({
                  reason: "store",
                  message: `Failed freeing occupied slots for revoked worker ${input.workerId}: ${String(cause)}`,
                }),
            ),
          );
        }
      } else if (Option.isSome(schedulerOpt)) {
        const occupiedSlots = yield* schedulerOpt.value
          .listSlots({ workerId: input.workerId, occupiedOnly: true })
          .pipe(Effect.orElseSucceed(() => []));
        for (const slot of occupiedSlots) {
          yield* schedulerOpt.value.releaseSlot(slot.slotId).pipe(Effect.ignore);
        }
      }

      return {
        worker: revoked.worker,
        revokedLeasesCount: revokedLeases.length,
        wipeRequested: revoked.wipeRequested,
        auditNote: revoked.auditNote,
      };
    });

    if (Option.isSome(sqlOpt)) {
      const isFactoryFleetError = Schema.is(FactoryFleetError);
      return yield* sqlOpt.value.withTransaction(revokeBody).pipe(
        Effect.mapError((error) =>
          isFactoryFleetError(error)
            ? error
            : new FactoryFleetError({
                reason: "store",
                message: `Atomic worker revocation failed: ${String(error)}`,
              }),
        ),
      );
    }

    return yield* revokeBody;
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
