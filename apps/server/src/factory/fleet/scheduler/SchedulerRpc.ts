import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryFleetError,
  type FactoryFleetGetRequestPlacementInput,
  type FactoryFleetGetRequestPlacementResult,
  type FactoryFleetGetSchedulerStateInput,
  type FactoryFleetGetSchedulerStateResult,
  type WorkerId,
} from "@t3tools/contracts/factoryFleet";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import type { C1RpcSession } from "../FleetGateways.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { SchedulerPort, type SchedulerPortError } from "./SchedulerPort.ts";
import { permittedMemberProjects, readableRequestBinding } from "../../roles/ProjectAccessGuard.ts";
import { WorkerRegistryPort } from "../registry/WorkerRegistryPort.ts";

/** C1-2 / C1-8 WS RPC handler implementing `getSchedulerState` and `getRequestPlacement`. */
export class SchedulerRpc extends Context.Service<
  SchedulerRpc,
  {
    readonly getSchedulerState: (
      input: FactoryFleetGetSchedulerStateInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetGetSchedulerStateResult, FactoryFleetError>;
    readonly getRequestPlacement: (
      input: FactoryFleetGetRequestPlacementInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetGetRequestPlacementResult, FactoryFleetError>;
  }
>()("t3/factory/fleet/scheduler/SchedulerRpc") {}

const mapSchedulerError = (error: SchedulerPortError): FactoryFleetError => {
  switch (error.reason) {
    case "not_found":
      return new FactoryFleetError({ reason: "not_found", message: error.message });
    case "slot_unavailable":
      return new FactoryFleetError({ reason: "slot_unavailable", message: error.message });
    case "project_not_allowed":
      return new FactoryFleetError({ reason: "not_permitted", message: error.message });
    case "pool_mismatch":
    case "capability_mismatch":
    case "worker_unavailable":
    case "invalid_input":
      return new FactoryFleetError({ reason: "invalid_input", message: error.message });
    case "store":
      return new FactoryFleetError({ reason: "store", message: error.message });
  }
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const scheduler = yield* SchedulerPort;
  const rolesOpt = yield* Effect.serviceOption(ProjectRolePort);
  const registry = yield* WorkerRegistryPort;

  const resolvePrincipal = Effect.fn("SchedulerRpc.resolvePrincipal")(function* (
    session: C1RpcSession,
  ) {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return yield* new FactoryFleetError({
        reason: "not_permitted",
        message: "MCP client sessions are not permitted to read fleet scheduler state.",
      });
    }
    if (Option.isNone(rolesOpt)) {
      return null;
    }
    const principalOpt = yield* rolesOpt.value.resolveActor(session).pipe(
      Effect.mapError(
        (err) =>
          new FactoryFleetError({
            reason: "not_permitted",
            message: `Failed to resolve actor identity: ${err.message}`,
          }),
      ),
    );
    if (Option.isNone(principalOpt)) {
      return yield* new FactoryFleetError({
        reason: "not_permitted",
        message: `Session subject ${session.subject} is not mapped to any project principal.`,
      });
    }
    return principalOpt.value;
  });

  const canReadProject = (actorId: SteeringAuthorId, projectId: ProjectId) =>
    Option.isNone(rolesOpt)
      ? Effect.succeed(true)
      : rolesOpt.value
          .canAccessProject({
            actorId,
            projectId,
            action: "read_request",
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new FactoryFleetError({
                  reason: "store",
                  message: `Project access check failed: ${err.message}`,
                }),
            ),
          );

  const getSchedulerState: SchedulerRpc["Service"]["getSchedulerState"] = Effect.fn(
    "SchedulerRpc.getSchedulerState",
  )(
    function* (input, session) {
      const principal = yield* resolvePrincipal(session);

      if (principal !== null && input.projectId !== undefined) {
        const allowed = yield* canReadProject(principal.actorId, input.projectId);
        if (!allowed) {
          return yield* new FactoryFleetError({
            reason: "not_permitted",
            message: `Actor ${principal.actorId} is not permitted to inspect scheduler state for project ${input.projectId}.`,
          });
        }
      }

      const rawQueues = yield* scheduler
        .getQueueState(input.projectId === undefined ? undefined : { projectId: input.projectId })
        .pipe(Effect.mapError(mapSchedulerError));

      // Use one policy snapshot for both queue visibility and pool capacity.
      const readable =
        input.projectId !== undefined
          ? new Set([input.projectId])
          : principal !== null && !principal.globalOperator && Option.isSome(rolesOpt)
            ? yield* permittedMemberProjects(rolesOpt.value, principal, "read_request").pipe(
                Effect.mapError(
                  (err) => new FactoryFleetError({ reason: "store", message: err.message }),
                ),
              )
            : null;
      const queues =
        readable === null ? rawQueues : rawQueues.filter((item) => readable.has(item.projectId));
      let allowedWorkerIds: ReadonlySet<WorkerId> | null = null;
      if (readable !== null) {
        const workers = yield* registry
          .listWorkers(input.projectId === undefined ? undefined : { projectId: input.projectId })
          .pipe(
            Effect.mapError(
              (err) =>
                new FactoryFleetError({
                  reason: "store",
                  message: `Worker registry lookup failed: ${err.message}`,
                }),
            ),
          );
        allowedWorkerIds = new Set(
          workers
            .filter((worker) =>
              worker.allowedProjectIds === null
                ? readable.size > 0
                : worker.allowedProjectIds.some((id) => readable.has(id)),
            )
            .map((worker) => worker.workerId),
        );
      }

      const counts = yield* scheduler
        .getPoolOccupancy(
          allowedWorkerIds === null
            ? undefined
            : {
                workerIds: [...allowedWorkerIds],
                ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              },
        )
        .pipe(Effect.mapError(mapSchedulerError));
      return { queues: [...queues], ...counts };
    },
    (read) =>
      sql
        .withTransaction(read)
        .pipe(
          Effect.mapError((error) =>
            error._tag === "FactoryFleetError"
              ? error
              : new FactoryFleetError({ reason: "store", message: "Fleet transaction failed." }),
          ),
        ),
  );

  const getRequestPlacement: SchedulerRpc["Service"]["getRequestPlacement"] = Effect.fn(
    "SchedulerRpc.getRequestPlacement",
  )(function* (input, session) {
    const principal = yield* resolvePrincipal(session);
    const placementOpt = yield* scheduler
      .getRequestPlacement(input.requestId)
      .pipe(Effect.mapError(mapSchedulerError));

    if (principal !== null && Option.isSome(rolesOpt)) {
      const bound = yield* readableRequestBinding(
        rolesOpt.value,
        principal.actorId,
        input.requestId,
      ).pipe(
        Effect.mapError(
          (err) =>
            new FactoryFleetError({
              reason: err.reason === "not_permitted" ? "not_permitted" : "store",
              message: err.message,
            }),
        ),
      );
      const placement = Option.getOrNull(placementOpt);
      const projectId = Option.getOrNull(bound) ?? placement?.projectId;
      if (
        projectId === undefined ||
        (placement !== null &&
          (placement.projectId !== projectId ||
            (placement.queueWait !== null && placement.queueWait.projectId !== projectId))) ||
        !(yield* canReadProject(principal.actorId, projectId))
      ) {
        return yield* new FactoryFleetError({
          reason: "not_permitted",
          message: `Actor ${principal.actorId} is not permitted to inspect placement for request ${input.requestId}.`,
        });
      }
    }

    return {
      placement: Option.getOrNull(placementOpt),
    };
  });

  return SchedulerRpc.of({
    getSchedulerState,
    getRequestPlacement,
  });
});

export const layer = Layer.effect(SchedulerRpc, make);
