import {
  AuthOrchestrationOperateScope,
  type FactoryRequestId,
  SteeringAuthorId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

import { type AuthenticatedSession, MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import type { FactoryControlRole } from "./FactoryDrainControl.ts";

/**
 * Fable's identity ruling (option A): in B1 every operating session acts as this one principal,
 * the author of its Sends and the owner and PM of every request.
 */
const ENVIRONMENT_OWNER = SteeringAuthorId.make("environment-owner");

/** Who acts in steering. The one lookup a per-person identity replaces; never the client's word. */
export class SteeringIdentity extends Context.Service<
  SteeringIdentity,
  {
    /** Null: the session may read but not send, resolve or stop. */
    readonly actorOf: (
      session: Pick<AuthenticatedSession, "scopes" | "subject">,
    ) => SteeringAuthorId | null;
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
