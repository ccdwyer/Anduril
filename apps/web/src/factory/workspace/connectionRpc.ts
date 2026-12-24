import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_PLUGIN_WS_METHODS,
  type FactoryFirstVersionInput,
  type FactorySaveFirstVersionInput,
  type FactoryPluginsBindProjectInput,
  type FactoryPluginsSetModelPriceInput,
  type FactoryPluginsSetBuildsInput,
} from "@t3tools/contracts/factoryPlugins";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { connectionAtomRuntime } from "../../connection/runtime";
import { vcsEnvironment } from "../../state/vcs";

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
  setModelPrice: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:model-price-set",
    tag: FACTORY_PLUGIN_WS_METHODS.setModelPrice,
  }),
  setBuilds: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:builds-set",
    tag: FACTORY_PLUGIN_WS_METHODS.setBuilds,
  }),
  firstVersion: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:first-version-list",
    tag: FACTORY_PLUGIN_WS_METHODS.firstVersion,
  }),
  saveFirstVersion: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:first-version-save",
    tag: FACTORY_PLUGIN_WS_METHODS.saveFirstVersion,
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

export const saveModelPrice = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryPluginsSetModelPriceInput,
) =>
  runAtomCommand(
    registry,
    connectionQueries.setModelPrice,
    { environmentId, input },
    { reportFailure: false },
  );
export const saveBuilds = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryPluginsSetBuildsInput,
) =>
  runAtomCommand(
    registry,
    connectionQueries.setBuilds,
    { environmentId, input },
    { reportFailure: false },
  );

export const readFirstVersion = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryFirstVersionInput,
) =>
  runAtomCommand(
    registry,
    connectionQueries.firstVersion,
    { environmentId, input },
    { reportFailure: false },
  );
export const saveFirstVersion = async (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  cwd: string,
  input: FactorySaveFirstVersionInput,
) => {
  const result = await runAtomCommand(
    registry,
    connectionQueries.saveFirstVersion,
    { environmentId, input },
    { reportFailure: false },
  );
  // Open chats of this project still show a folder without Git.
  void runAtomCommand(
    registry,
    vcsEnvironment.refreshStatus,
    { environmentId, input: { cwd, omitResult: true } },
    { reportFailure: false },
  );
  return result;
};
