import { createWaitingChats } from "@t3tools/client-runtime/state/factory-work";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { isBuilderThread } from "@t3tools/client-runtime/state/thread-requests";
import { PositiveInt, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_ROLES_WS_METHODS, type ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { inboxRows, PAGE } from "@t3tools/shared/factoryInbox";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentSummaries } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { factoryInboxEnvironment } from "./inboxRpc";

/** One read for the badge, the list, the notifications and the chat list. */
export const inboxQuery = (
  environmentId: EnvironmentId,
  inboxActorId: ProjectPrincipal["actorId"],
) =>
  factoryInboxEnvironment.list({
    environmentId,
    input: { inboxActorId, includeOperations: true, limit: PositiveInt.make(PAGE + 1) },
  });

/**
 * Who this person is here. The app stays open for days, also where nobody uses Factory, so this
 * asks once for each connection and again when a build starts or goes, never on a timer.
 */
const identityQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:factory:wait-notifications-identity",
  tag: FACTORY_ROLES_WS_METHODS.whoami,
  refreshTrigger: ({ environmentId }) =>
    Atom.make(
      (get) =>
        Option.getOrNull(
          get(environmentShell.stateValueAtom(environmentId)).snapshot,
        )?.threads.filter((thread) => isBuilderThread(thread.id)).length ?? 0,
    ),
});

/** What waits in Factory on this server, for a person with a role there. */
export const personalInboxAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    // Absent on servers without Factory's calls.
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config?.environment.minimumFactoryClientVersion === undefined) return null;
    const identity = get(identityQuery({ environmentId, input: {} }));
    const principal = AsyncResult.getOrElse(identity, () => null)?.principal;
    if (
      !principal ||
      !(
        principal.globalOperator ||
        Object.values(principal.rolesByProject).some((roles) => roles.length > 0)
      )
    )
      return null;
    return { principal, list: get(inboxQuery(environmentId, principal.actorId)) };
  }),
);

export const { chatListShownAtom, waitingChatsAtom } = createWaitingChats((get) =>
  get(environmentSummaries.connectedEnvironmentIdsAtom).flatMap((environmentId) => {
    const inbox = get(personalInboxAtom(environmentId));
    return inbox && AsyncResult.isSuccess(inbox.list)
      ? [{ environmentId, principal: inbox.principal, rows: inboxRows(inbox.list.value) }]
      : [];
  }),
);
