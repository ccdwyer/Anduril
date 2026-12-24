import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  createFactoryWorkQueries,
  createWaitingChats,
} from "@t3tools/client-runtime/state/factory-work";
import { type EnvironmentId, PositiveInt } from "@t3tools/contracts/baseSchemas";
import type { ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { inboxRows, PAGE } from "@t3tools/shared/factoryInbox";
import { personalWait } from "@t3tools/shared/factoryInboxCount";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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
  const { createWorkItemsQuery } = createFactoryWorkQueries(runtime, 0);
  const list = createWorkItemsQuery("factory:inbox", { idleTtlMs: 0 });
  const homeList = createWorkItemsQuery("factory:home-inbox", { idleTtlMs: 0 });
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
  const { chatListShownAtom, waitingChatsAtom } = createWaitingChats((get) =>
    [...get(access)].flatMap(([environmentId, principal]) => {
      const answer = get(homeServer(environmentId));
      return typeof principal === "string" || typeof answer === "string"
        ? []
        : [{ environmentId, principal, rows: answer.rows }];
    }),
  );

  const homeCount = Atom.make((get) => {
    // Chats are marked only while Home reads its count, so that adds no read of its own.
    get(chatListShownAtom);
    const answers = [...get(access).keys()].map((id) => get(homeServer(id)));
    return homeInboxCount(answers.filter((answer) => answer !== "hidden"));
  });

  function homeInboxCountAtom(focused: boolean, foreground: boolean) {
    return focused && foreground ? homeCount : inactive;
  }

  return { perServer, homeInboxCountAtom, waitingChatsAtom };
}
