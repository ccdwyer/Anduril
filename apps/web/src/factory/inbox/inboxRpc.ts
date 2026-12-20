import { createFactoryWorkQueries } from "@t3tools/client-runtime/state/factory-work";

import { connectionAtomRuntime } from "../../connection/runtime";

const work = createFactoryWorkQueries(connectionAtomRuntime);
export const { refreshOnFactoryChange, createWorkItemsQuery } = work;

export const factoryInboxEnvironment = {
  changes: work.changes,
  list: createWorkItemsQuery("environment-data:factory:needs-you-inbox"),
};
