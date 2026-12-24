import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { type AuthenticatedSession, MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import type { FactoryControlRole } from "./FactoryDrainControl.ts";

/**
 * Fable's identity ruling (option A): in B1 every operating session acts as this one principal,
 * the author of its Sends and the owner and PM of every request.
 */
const ENVIRONMENT_OWNER = SteeringAuthorId.make("environment-owner");

export type SteeringIdentitySession = Pick<AuthenticatedSession, "scopes" | "subject"> & {
  readonly sessionId?: AuthenticatedSession["sessionId"] | undefined;
};

/** Who acts in steering. The one lookup a per-person identity replaces; never the client's word. */
export class SteeringIdentity extends Context.Service<
  SteeringIdentity,
  {
    /** Null: the session may read but not send, resolve or stop. */
    readonly actorOf: (session: SteeringIdentitySession) => SteeringAuthorId | null;
    readonly projectOwner: (requestId: FactoryRequestId) => SteeringAuthorId | null;
    readonly requestPm: (requestId: FactoryRequestId) => SteeringAuthorId | null;
    /** Fable Q5 (b): who may set the factory-wide control; null may not. */
    readonly controlRoleOf: (actor: SteeringAuthorId) => FactoryControlRole | null;
  }
>()("t3/factory/steering/SteeringIdentity") {}

export const layer = Layer.succeed(
  SteeringIdentity,
  SteeringIdentity.of({
    // An agent's MCP token never acts as the principal, even if it reached this far.
    actorOf: (session) =>
      session.subject !== MCP_CLIENT_SUBJECT &&
      session.scopes.includes(AuthOrchestrationOperateScope)
        ? ENVIRONMENT_OWNER
        : null,
    projectOwner: () => ENVIRONMENT_OWNER,
    requestPm: () => ENVIRONMENT_OWNER,
    controlRoleOf: (actor) => (actor === ENVIRONMENT_OWNER ? "owner" : null),
  }),
);

export interface LayerFromProjectRolesOptions {
  /** Optional synchronous overrides backed by an in-memory role cache for async SQLite stores. */
  readonly resolvePrincipalSync?: (session: SteeringIdentitySession) => ProjectPrincipal | null;
  readonly resolveProjectOwnerSync?: (requestId: FactoryRequestId) => SteeringAuthorId | null;
  readonly resolveRequestPmSync?: (requestId: FactoryRequestId) => SteeringAuthorId | null;
  readonly resolveControlRoleSync?: (actor: SteeringAuthorId) => FactoryControlRole | null;
}

const runSyncOption = <A, E>(effect: Effect.Effect<A, E>): A | null => {
  try {
    const exit = Effect.runSyncExit(effect);
    return Exit.isSuccess(exit) ? exit.value : null;
  } catch {
    return null;
  }
};

const controlRoleFromPrincipal = (principal: ProjectPrincipal): FactoryControlRole | null => {
  if (principal.globalOperator) return "owner";
  let hasOperator = false;
  for (const roles of Object.values(principal.rolesByProject)) {
    if (roles.includes("owner")) return "owner";
    if (roles.includes("operator")) hasOperator = true;
  }
  return hasOperator ? "lead" : null;
};

/**
 * C1-6 multi-PM identity seam backed by `ProjectRolePort`. Selected by `C1Runtime` when
 * multi-PM project isolation is enabled, leaving the B1/B2 default `layer` untouched.
 */
export const layerFromProjectRoles = (
  options: LayerFromProjectRolesOptions = {},
): Layer.Layer<SteeringIdentity, never, ProjectRolePort> =>
  Layer.effect(
    SteeringIdentity,
    Effect.gen(function* () {
      const roles = yield* ProjectRolePort;

      const resolveMembersForRequest = (requestId: FactoryRequestId) => {
        const projectOpt = runSyncOption(roles.getProjectForRequest(requestId));
        if (projectOpt === null || Option.isNone(projectOpt)) return null;
        return runSyncOption(roles.listProjectMembers(projectOpt.value));
      };

      return SteeringIdentity.of({
        actorOf: (session) => {
          if (
            session.subject === MCP_CLIENT_SUBJECT ||
            !session.scopes.includes(AuthOrchestrationOperateScope)
          ) {
            return null;
          }
          if (options.resolvePrincipalSync !== undefined) {
            return options.resolvePrincipalSync(session)?.actorId ?? null;
          }
          const principalOpt = runSyncOption(roles.resolveActor(session));
          return principalOpt !== null && Option.isSome(principalOpt)
            ? principalOpt.value.actorId
            : null;
        },
        projectOwner: (requestId) => {
          if (options.resolveProjectOwnerSync !== undefined) {
            return options.resolveProjectOwnerSync(requestId);
          }
          const members = resolveMembersForRequest(requestId);
          if (members === null) return null;
          return members.find((member) => member.roles.includes("owner"))?.actorId ?? null;
        },
        requestPm: (requestId) => {
          if (options.resolveRequestPmSync !== undefined) {
            return options.resolveRequestPmSync(requestId);
          }
          const members = resolveMembersForRequest(requestId);
          if (members === null) return null;
          const pm = members.find((member) => member.roles.includes("pm"));
          if (pm !== undefined) return pm.actorId;
          return members.find((member) => member.roles.includes("owner"))?.actorId ?? null;
        },
        controlRoleOf: (actor) => {
          if (options.resolveControlRoleSync !== undefined) {
            return options.resolveControlRoleSync(actor);
          }
          const principalOpt = runSyncOption(
            roles.resolveActor({
              subject: actor,
              scopes: [AuthOrchestrationOperateScope],
            }),
          );
          return principalOpt !== null && Option.isSome(principalOpt)
            ? controlRoleFromPrincipal(principalOpt.value)
            : null;
        },
      });
    }),
  );
