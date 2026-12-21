import {
  type EnvironmentId,
  FACTORY_INBOX_WS_METHODS,
  FACTORY_INTAKE_WS_METHODS,
  FACTORY_ROLES_WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, AsyncResult } from "effect/reactivity";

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
