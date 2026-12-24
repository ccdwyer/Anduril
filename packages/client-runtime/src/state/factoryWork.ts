import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_INBOX_WS_METHODS } from "@t3tools/contracts/factoryInbox";
import { FACTORY_INTAKE_WS_METHODS } from "@t3tools/contracts/factoryIntake";
import { FACTORY_ROLES_WS_METHODS, type ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import type { Row } from "@t3tools/shared/factoryInbox";
import { requestsWaitingFor } from "@t3tools/shared/factoryInboxCount";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { threadKey } from "./entities.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

export function createFactoryWorkQueries<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  idleTtlMs = 1_000,
) {
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:factory:inbox-changes",
    tag: FACTORY_INBOX_WS_METHODS.subscribeChanges,
    idleTtlMs,
  });
  const refreshOnFactoryChange = ({ environmentId }: { environmentId: EnvironmentId }) =>
    changes({ environmentId, input: {} });

  const createWorkItemsQuery = (
    label: string,
    lifetime?: { idleTtlMs: number; staleTimeMs?: number },
  ) => {
    // A request behind another build changes with that build, whose ticks name the other request.
    const behindBuild = new Set<string>();
    const keyOf = (target: { environmentId: EnvironmentId; input: unknown }) =>
      JSON.stringify([target.environmentId, target.input]);
    return createEnvironmentRpcQueryAtomFamily(runtime, {
      label,
      ...lifetime,
      tag: FACTORY_INTAKE_WS_METHODS.listWorkItems,
      refreshIntervalMs: 60_000,
      coalesceRefresh: true,
      onAnswer: (target, { operations }) =>
        Effect.sync(() => {
          if (operations?.some((op) => op.queueWait && "building" in op.queueWait))
            behindBuild.add(keyOf(target));
          else behindBuild.delete(keyOf(target));
        }),
      refreshTrigger: (target) => {
        const signal = refreshOnFactoryChange(target);
        const { projectId, requestId } = target.input;
        if (!projectId) return signal;
        return Atom.make((get) => {
          get.subscribe(signal, (tick) => {
            if (!AsyncResult.isSuccess(tick)) return;
            if (
              !tick.value.changes ||
              tick.value.changes.some(
                (change) =>
                  change.projectId === projectId &&
                  (!requestId ||
                    !change.requestId ||
                    requestId === change.requestId ||
                    behindBuild.has(keyOf(target))),
              )
            )
              get.setSelf(tick);
          });
          return get.once(signal);
        });
      },
    });
  };
  return { changes, refreshOnFactoryChange, createWorkItemsQuery };
}

/**
 * `waitingChatsAtom` holds the keys of the chats whose request waits for this person. Lists that
 * can't be read stay out. It reads them only while something mounts `chatListShownAtom`.
 */
export function createWaitingChats(
  lists: (get: Atom.AtomContext) => ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly principal: ProjectPrincipal;
    readonly rows: readonly Row[];
  }>,
) {
  const shown = Atom.make(false).pipe(Atom.keepAlive);
  const chatListShownAtom = Atom.make((get) => {
    const { registry } = get;
    registry.set(shown, true);
    // `get` is closed before finalizers run, and a disposed registry refuses the write.
    get.addFinalizer(() => {
      if (registry.getNodes().has(shown)) registry.set(shown, false);
    });
  });
  const waitingChatsAtom = Atom.make(
    (get): ReadonlySet<string> =>
      new Set(
        (get(shown) ? lists(get) : []).flatMap(({ environmentId, principal, rows }) =>
          requestsWaitingFor(rows, principal).map((requestId) =>
            threadKey({ environmentId, threadId: ThreadId.make(requestId) }),
          ),
        ),
      ),
  ).pipe(
    Atom.withEquality<ReadonlySet<string>>(
      (previous, next) =>
        previous.size === next.size && [...next].every((key) => previous.has(key)),
    ),
    Atom.withLabel("factory-waiting-chats"),
  );
  return { chatListShownAtom, waitingChatsAtom };
}

/** Who this session is in Factory, and the work items it may read. */
export function createFactoryWorkEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    whoami: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:roles-whoami",
      tag: FACTORY_ROLES_WS_METHODS.whoami,
    }),
    /** The decision outbox's check, before each send, that the session still has its person. */
    readWhoami: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:factory:roles-read-whoami",
      tag: FACTORY_ROLES_WS_METHODS.whoami,
    }),
    listWorkItems: createFactoryWorkQueries(runtime).createWorkItemsQuery(
      "environment-data:factory:intake-list-work-items",
    ),
  };
}
