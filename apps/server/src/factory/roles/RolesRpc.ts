import {
  FactoryRolesError,
  type FactoryRolesListProjectMembersInput,
  type FactoryRolesListProjectMembersResult,
  type FactoryRolesRevokeProjectRoleInput,
  type FactoryRolesRevokeProjectRoleResult,
  type FactoryRolesSetProjectRoleInput,
  type FactoryRolesSetProjectRoleResult,
  type FactoryRolesWhoamiInput,
  type FactoryRolesWhoamiResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import type { C1RpcSession } from "../c1/ports/C1Gateways.ts";
import { ProjectRolePort, type ProjectRoleError } from "../c1/ports/ProjectRolePort.ts";
import { ProjectAccessGuard } from "./ProjectAccessGuard.ts";

/** C1-6 WS RPC handler implementing `FACTORY_ROLES_WS_METHODS` (`whoami`, `listProjectMembers`, `setProjectRole`, `revokeProjectRole`). */
export class RolesRpc extends Context.Service<
  RolesRpc,
  {
    readonly whoami: (
      input: FactoryRolesWhoamiInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryRolesWhoamiResult, FactoryRolesError>;
    readonly listProjectMembers: (
      input: FactoryRolesListProjectMembersInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryRolesListProjectMembersResult, FactoryRolesError>;
    readonly setProjectRole: (
      input: FactoryRolesSetProjectRoleInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryRolesSetProjectRoleResult, FactoryRolesError>;
    readonly revokeProjectRole: (
      input: FactoryRolesRevokeProjectRoleInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryRolesRevokeProjectRoleResult, FactoryRolesError>;
  }
>()("t3/factory/roles/RolesRpc") {}

const mapRoleError = (error: ProjectRoleError): FactoryRolesError =>
  new FactoryRolesError({
    reason: error.reason,
    message: error.message,
  });

const make = Effect.gen(function* () {
  const roles = yield* ProjectRolePort;
  const guard = yield* ProjectAccessGuard;

  const whoami: RolesRpc["Service"]["whoami"] = Effect.fn("RolesRpc.whoami")(
    function* (_input, session) {
      if (session.subject === MCP_CLIENT_SUBJECT) {
        return yield* new FactoryRolesError({
          reason: "not_permitted",
          message: "MCP client tokens do not have a project principal identity.",
        });
      }
      const principalOpt = yield* roles.resolveActor(session).pipe(Effect.mapError(mapRoleError));
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryRolesError({
          reason: "not_found",
          message: `No project principal registered for subject "${session.subject}".`,
        });
      }
      return { principal: principalOpt.value };
    },
  );

  const listProjectMembers: RolesRpc["Service"]["listProjectMembers"] = Effect.fn(
    "RolesRpc.listProjectMembers",
  )(function* (input, session) {
    yield* guard.assertProjectAccess(session, input.projectId, "read_request");
    const members = yield* roles.listProjectMembers(input.projectId);
    return { members: [...members] };
  }, Effect.mapError(mapRoleError));

  const setProjectRole: RolesRpc["Service"]["setProjectRole"] = Effect.fn(
    "RolesRpc.setProjectRole",
  )(function* (input, session) {
    yield* guard.assertProjectOwnerOrGlobalOperator(session, input.projectId);
    const member = yield* roles.setRole({
      projectId: input.projectId,
      actorId: input.actorId,
      ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
      role: input.role,
    });
    return { member };
  }, Effect.mapError(mapRoleError));

  const revokeProjectRole: RolesRpc["Service"]["revokeProjectRole"] = Effect.fn(
    "RolesRpc.revokeProjectRole",
  )(function* (input, session) {
    yield* guard.assertProjectOwnerOrGlobalOperator(session, input.projectId);
    const result = yield* roles.revokeRole({
      projectId: input.projectId,
      actorId: input.actorId,
      ...(input.role === undefined ? {} : { role: input.role }),
    });
    return {
      revoked: result.revoked,
      remainingRoles: [...result.remainingRoles],
    };
  }, Effect.mapError(mapRoleError));

  return RolesRpc.of({
    whoami,
    listProjectMembers,
    setProjectRole,
    revokeProjectRole,
  });
});

export const layer: Layer.Layer<RolesRpc, never, ProjectRolePort | ProjectAccessGuard> =
  Layer.effect(RolesRpc, make);
