import { TrimmedNonEmptyString, type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryCheckpointError,
  type FactoryCheckpointsGetInput,
  type FactoryCheckpointsGetResult,
  type FactoryCheckpointsListForRequestInput,
  type FactoryCheckpointsListForRequestResult,
} from "@t3tools/contracts/factoryCheckpoints";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import type { C1RpcSession } from "../FleetGateways.ts";
import { CheckpointPort, type CheckpointPortError } from "./CheckpointPort.ts";
import { readableRequestBinding } from "../../roles/ProjectAccessGuard.ts";
import { ProjectRolePort, type ProjectRoleError } from "../../roles/ProjectRolePort.ts";

/** C1-4 WS RPC handler implementing `FACTORY_CHECKPOINT_WS_METHODS` (`listForRequest`, `getCheckpoint`). */
export class CheckpointRpc extends Context.Service<
  CheckpointRpc,
  {
    readonly listForRequest: (
      input: FactoryCheckpointsListForRequestInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryCheckpointsListForRequestResult, FactoryCheckpointError>;
    readonly getCheckpoint: (
      input: FactoryCheckpointsGetInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryCheckpointsGetResult, FactoryCheckpointError>;
  }
>()("t3/factory/fleet/checkpoints/CheckpointRpc") {}

const mapCheckpointError = (error: CheckpointPortError): FactoryCheckpointError =>
  new FactoryCheckpointError({
    reason: error.reason,
    message: error.message,
  });

const make = Effect.gen(function* () {
  const checkpoints = yield* CheckpointPort;
  const rolesOpt = yield* Effect.serviceOption(ProjectRolePort);

  const resolvePrincipal = Effect.fn("CheckpointRpc.resolvePrincipal")(function* (
    session: C1RpcSession,
  ) {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return yield* new FactoryCheckpointError({
        reason: "not_permitted",
        message: "MCP client sessions are not permitted to read factory checkpoints.",
      });
    }
    if (Option.isNone(rolesOpt)) {
      return null;
    }
    const principalOpt = yield* rolesOpt.value.resolveActor(session).pipe(
      Effect.mapError(
        (err) =>
          new FactoryCheckpointError({
            reason: "not_permitted",
            message: `Failed to resolve actor identity: ${err.message}`,
          }),
      ),
    );
    if (Option.isNone(principalOpt)) {
      return yield* new FactoryCheckpointError({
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
                new FactoryCheckpointError({
                  reason: "store",
                  message: `Project access check failed: ${err.message}`,
                }),
            ),
          );

  const mapBindingError = (err: ProjectRoleError) =>
    new FactoryCheckpointError({
      reason: err.reason === "not_permitted" ? "not_permitted" : "store",
      message: err.message,
    });

  const listForRequest: CheckpointRpc["Service"]["listForRequest"] = Effect.fn(
    "CheckpointRpc.listForRequest",
  )(function* (input, session) {
    const principal = yield* resolvePrincipal(session);
    const list = yield* checkpoints
      .listByRequest(
        input.requestId,
        input.runId === undefined ? undefined : { runId: input.runId },
      )
      .pipe(Effect.mapError(mapCheckpointError));

    if (principal !== null && Option.isSome(rolesOpt)) {
      const bound = yield* readableRequestBinding(
        rolesOpt.value,
        principal.actorId,
        input.requestId,
      ).pipe(Effect.mapError(mapBindingError));
      // Filter every checkpoint row individually by project access (never trust list[0] for all rows).
      const allowedByProjectCache = new Map<ProjectId, boolean>();
      const visibleCheckpoints = [];
      for (const checkpoint of list) {
        if (Option.isSome(bound) && checkpoint.projectId !== bound.value) continue;
        let projectAllowed = allowedByProjectCache.get(checkpoint.projectId);
        if (projectAllowed === undefined) {
          projectAllowed = yield* canReadProject(principal.actorId, checkpoint.projectId);
          allowedByProjectCache.set(checkpoint.projectId, projectAllowed);
        }
        if (projectAllowed) {
          visibleCheckpoints.push(checkpoint);
        }
      }

      if (Option.isNone(bound) && visibleCheckpoints.length === 0) {
        return yield* new FactoryCheckpointError({
          reason: "not_permitted",
          message: `Actor ${principal.actorId} is not permitted to list checkpoints for request ${input.requestId}.`,
        });
      }

      return { checkpoints: visibleCheckpoints };
    }

    return { checkpoints: [...list] };
  });

  const getCheckpoint: CheckpointRpc["Service"]["getCheckpoint"] = Effect.fn(
    "CheckpointRpc.getCheckpoint",
  )(function* (input, session) {
    const principal = yield* resolvePrincipal(session);
    const checkpointOpt = yield* checkpoints
      .get(input.checkpointId)
      .pipe(Effect.mapError(mapCheckpointError));

    if (Option.isNone(checkpointOpt)) {
      return yield* new FactoryCheckpointError({
        reason: "not_found",
        message: `Checkpoint ${input.checkpointId} not found.`,
      });
    }

    const checkpoint = checkpointOpt.value;
    if (principal !== null && Option.isSome(rolesOpt)) {
      const bound = yield* readableRequestBinding(
        rolesOpt.value,
        principal.actorId,
        checkpoint.requestId,
      ).pipe(Effect.mapError(mapBindingError));
      const allowed =
        (Option.isNone(bound) || bound.value === checkpoint.projectId) &&
        (yield* canReadProject(principal.actorId, checkpoint.projectId));
      if (!allowed) {
        return yield* new FactoryCheckpointError({
          reason: "not_permitted",
          message: `Actor ${principal.actorId} is not permitted to read checkpoint ${input.checkpointId}.`,
        });
      }
    }

    return {
      checkpoint,
      bundlePath: TrimmedNonEmptyString.make(
        `/api/factory/fleet/checkpoints/${encodeURIComponent(checkpoint.checkpointId)}/bundle`,
      ),
    };
  });

  return CheckpointRpc.of({
    listForRequest,
    getCheckpoint,
  });
});

export const layer = Layer.effect(CheckpointRpc, make);
