import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  FACTORY_INBOX_WS_METHODS,
  FACTORY_INTAKE_WS_METHODS as intake,
  PositiveInt,
  type ProjectPrincipal,
} from "@t3tools/contracts";
import { inboxRows, PAGE } from "@t3tools/shared/factoryInbox";
import { personalWait } from "@t3tools/shared/factoryInboxCount";
import { Atom, AsyncResult } from "effect/reactivity";
import { homeInboxCount, listStatus } from "./inboxModel";

export const inboxQuery = (principal: ProjectPrincipal) => ({
  inboxActorId: principal.actorId,
  includeOperations: true,
  limit: PositiveInt.make(PAGE + 1),
});

export function createInboxLists<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  access: Atom.Atom<ReadonlyMap<EnvironmentId, ProjectPrincipal | string>>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "factory:inbox",
    tag: intake.listWorkItems,
    refreshTrigger: ({ environmentId }) => changes({ environmentId, input: {} }),
    refreshIntervalMs: 10000,
    idleTtlMs: 0,
  });
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "factory:home-inbox-changes",
    tag: FACTORY_INBOX_WS_METHODS.subscribeChanges,
    idleTtlMs: 0,
  });
  // A role can expire without a request commit. The open inbox keeps its shorter refresh interval.
  const homeList = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "factory:home-inbox",
    tag: intake.listWorkItems,
    refreshTrigger: ({ environmentId }) => changes({ environmentId, input: {} }),
    refreshIntervalMs: 60_000,
    idleTtlMs: 0,
  });
  const serverInbox = (read: typeof list) =>
    Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) => {
        const principal = get(access).get(environmentId) ?? "hidden";
        if (typeof principal === "string") return principal;
        const target = read({ environmentId, input: inboxQuery(principal) });
        const result = get(target);
        if (!AsyncResult.isSuccess(result)) return listStatus(result);
        if (
          !result.value.operations ||
          result.value.operations.some((op) => op.needsYou === undefined)
        )
          return "unknown";
        const rows = inboxRows(result.value).filter((r) =>
          personalWait(r.needsYou, principal, r.item.projectId),
        );
        return {
          target,
          rows,
          actor: principal.actorId,
          more: result.value.workItems.length > PAGE,
        };
      }),
    );

  const perServer = serverInbox(list);
  const homeServer = serverInbox(homeList);
  const inactive = Atom.make(null);
  const homeCount = Atom.make((get) => {
    const answers = [...get(access).keys()].map((id) => get(homeServer(id)));
    return homeInboxCount(answers.filter((answer) => answer !== "hidden"));
  });

  function homeInboxCountAtom(focused: boolean, foreground: boolean) {
    return focused && foreground ? homeCount : inactive;
  }

  return { perServer, homeInboxCountAtom };
}
