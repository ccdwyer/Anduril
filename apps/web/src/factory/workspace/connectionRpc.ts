import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  FACTORY_PLUGIN_WS_METHODS,
  type EnvironmentId,
  type FactoryPluginsBindProjectInput,
} from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";
import { connectionAtomRuntime } from "../../connection/runtime";

export const createConnectionsQuery = () =>
  createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:factory:connections-list",
    tag: FACTORY_PLUGIN_WS_METHODS.list,
    refreshIntervalMs: 30_000,
  });

export const connectionQueries = {
  save: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:connections-bind",
    tag: FACTORY_PLUGIN_WS_METHODS.bindProject,
  }),
};

export const saveConnection = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryPluginsBindProjectInput,
) =>
  runAtomCommand(
    registry,
    connectionQueries.save,
    { environmentId, input },
    { reportFailure: false },
  );
