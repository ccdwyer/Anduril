import { requiresFactoryUpdate } from "@t3tools/client-runtime/connection";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_ROLES_WS_METHODS as roles } from "@t3tools/contracts/factoryRoles";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import { createInboxLists } from "./inboxLists";
import { inboxAccess, serverState } from "./inboxModel";

export const identity = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "factory:identity",
  tag: roles.whoami,
  refreshIntervalMs: 30000,
});

export const access = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const server = get(environmentPresentations.presentationAtom(environmentId));
    if (!server?.entry.enabled) return "hidden";
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (AsyncResult.isSuccess(session) && !sessionHasScope(session, AuthOrchestrationReadScope))
      return "hidden";
    if (server.connection.phase !== "connected")
      return serverState(false, null, requiresFactoryUpdate(server.connection));
    const who = get(identity({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(who))
      return serverState(true, AsyncResult.isFailure(who) ? Cause.squash(who.cause) : null);
    const { principal } = who.value;
    if (!inboxAccess(principal)) return "hidden";
    return principal;
  }),
);

export const inboxAccessAtom = Atom.make(
  (get) =>
    new Map(
      [...get(environmentPresentations.presentationsAtom).keys()].map(
        (id) => [id, get(access(id))] as const,
      ),
    ),
);

export const { perServer, homeInboxCountAtom, waitingChatsAtom } = createInboxLists(
  connectionAtomRuntime,
  inboxAccessAtom,
);
