import {
  FactoryFleetError,
  type FactoryFleetGetRequestPlacementInput,
  type FactoryFleetGetRequestPlacementResult,
  type FactoryFleetGetSchedulerStateInput,
  type FactoryFleetGetSchedulerStateResult,
  type ProjectId,
  type SteeringAuthorId,
  type WorkerId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import type { C1RpcSession } from "../../c1/ports/C1Gateways.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import { SchedulerPort, type SchedulerPortError } from "../../c1/ports/SchedulerPort.ts";
import { WorkerRegistryPort } from "../../c1/ports/WorkerRegistryPort.ts";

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
  const scheduler = yield* SchedulerPort;
  const rolesOpt = yield* Effect.serviceOption(ProjectRolePort);
  const registryOpt = yield* Effect.serviceOption(WorkerRegistryPort);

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
  )(function* (input, session) {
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

    // When multi-PM roles are active and no project filter was supplied, scope queues strictly to visible projects.
    let queues = rawQueues;
    if (principal !== null && input.projectId === undefined && !principal.globalOperator) {
      const permittedQueues: Array<(typeof rawQueues)[number]> = [];
      for (const item of rawQueues) {
        if (yield* canReadProject(principal.actorId, item.projectId)) {
          permittedQueues.push(item);
        }
      }
      queues = permittedQueues;
    }

    let allowedWorkerIds: ReadonlySet<WorkerId> | null = null;
    if (input.projectId !== undefined && Option.isSome(registryOpt)) {
      const projectWorkers = yield* registryOpt.value
        .listWorkers({ projectId: input.projectId })
        .pipe(
          Effect.mapError(
            (err) =>
              new FactoryFleetError({
                reason: "store",
                message: `Worker registry lookup failed: ${err.message}`,
              }),
          ),
        );
      allowedWorkerIds = new Set(projectWorkers.map((worker) => worker.workerId));
    }

    const allSlots = yield* scheduler.listSlots().pipe(Effect.mapError(mapSchedulerError));
    const slots =
      allowedWorkerIds === null
        ? allSlots
        : allSlots.filter((slot) => allowedWorkerIds.has(slot.workerId));

    let interactiveOccupied = 0;
    let interactiveTotal = 0;
    let headlessOccupied = 0;
    let headlessTotal = 0;

    for (const slot of slots) {
      if (slot.poolKind === "interactive") {
        interactiveTotal += 1;
        if (slot.occupiedByRequestId !== null) interactiveOccupied += 1;
      } else {
        headlessTotal += 1;
        if (slot.occupiedByRequestId !== null) headlessOccupied += 1;
      }
    }

    return {
      queues: [...queues],
      interactiveOccupied,
      interactiveTotal,
      headlessOccupied,
      headlessTotal,
    };
  });

  const getRequestPlacement: SchedulerRpc["Service"]["getRequestPlacement"] = Effect.fn(
    "SchedulerRpc.getRequestPlacement",
  )(function* (input, session) {
    const principal = yield* resolvePrincipal(session);
    const placementOpt = yield* scheduler
      .getRequestPlacement(input.requestId)
      .pipe(Effect.mapError(mapSchedulerError));

    if (principal !== null && Option.isSome(rolesOpt)) {
      const allowedByRequest = yield* rolesOpt.value
        .canAccessRequest(principal.actorId, input.requestId, "read_request")
        .pipe(
          Effect.mapError(
            (err) =>
              new FactoryFleetError({
                reason: "store",
                message: `Request access check failed: ${err.message}`,
              }),
          ),
        );
      const allowedByPlacementProject = Option.isSome(placementOpt)
        ? yield* canReadProject(principal.actorId, placementOpt.value.projectId)
        : false;

      if (!allowedByRequest && !allowedByPlacementProject) {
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
