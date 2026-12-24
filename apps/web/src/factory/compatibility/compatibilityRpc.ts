import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_PROVIDERS_WS_METHODS,
  type FactoryProvidersSetDeploymentEnabledInput,
} from "@t3tools/contracts/factoryProviders";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";

const providersLabel = (name: string) => `environment-data:factory:providers-${name}`;

/** Typed WS RPC queries and commands for `FACTORY_PROVIDERS_WS_METHODS` (`E-2` / `E-13`). */
export const factoryProvidersEnvironment = {
  listCompatibilityMatrix: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: providersLabel("list-compatibility-matrix"),
    tag: FACTORY_PROVIDERS_WS_METHODS.listCompatibilityMatrix,
  }),
  getHarnessProfile: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: providersLabel("get-harness-profile"),
    tag: FACTORY_PROVIDERS_WS_METHODS.getHarnessProfile,
  }),
  setDeploymentProviderEnabled: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: providersLabel("set-deployment-provider-enabled"),
    tag: FACTORY_PROVIDERS_WS_METHODS.setDeploymentProviderEnabled,
  }),
};

export const setDeploymentProviderEnabled = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryProvidersSetDeploymentEnabledInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryProvidersEnvironment.setDeploymentProviderEnabled,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );
