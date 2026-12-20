import {
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  FACTORY_INBOX_WS_METHODS,
  FACTORY_INTAKE_WS_METHODS,
} from "@t3tools/contracts";

import { connectionAtomRuntime } from "../../connection/runtime";

const changes = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:factory:inbox-changes",
  tag: FACTORY_INBOX_WS_METHODS.subscribeChanges,
  idleTtlMs: 0,
});

export const refreshOnFactoryChange = ({ environmentId }: { environmentId: EnvironmentId }) =>
  changes({ environmentId, input: {} });

export const createWorkItemsQuery = (label: string) =>
  createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label,
    tag: FACTORY_INTAKE_WS_METHODS.listWorkItems,
    refreshIntervalMs: 10_000,
    refreshTrigger: refreshOnFactoryChange,
  });

/**
 * M5-1: the cross-project inbox re-reads on every server tick, so one person acting once clears
 * it on every open client. The poll stays as a fallback while the tick stream reconnects.
 */
export const factoryInboxEnvironment = {
  changes,
  list: createWorkItemsQuery("environment-data:factory:needs-you-inbox"),
};
