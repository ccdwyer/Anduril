import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_ORG_WS_METHODS,
  type FactoryOrgRevokeCredentialInput,
  type FactoryOrgRotateCredentialInput,
  type FactoryOrgSetBudgetCapInput,
  type FactoryOrgSetProjectPolicyInput,
} from "@t3tools/contracts/factoryOrg";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";

const orgLabel = (name: string) => `environment-data:factory:org-${name}`;

/** Typed WS RPC queries and commands for all 8 `FACTORY_ORG_WS_METHODS`. */
export const factoryOrgEnvironment = {
  getRolePolicies: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: orgLabel("get-role-policies"),
    tag: FACTORY_ORG_WS_METHODS.getRolePolicies,
    refreshIntervalMs: 10_000,
    idleTtlMs: 0,
  }),
  listCredentials: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: orgLabel("list-credentials"),
    tag: FACTORY_ORG_WS_METHODS.listCredentials,
  }),
  getBudgetUsage: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: orgLabel("get-budget-usage"),
    tag: FACTORY_ORG_WS_METHODS.getBudgetUsage,
  }),
  listAttributableOutcomes: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: orgLabel("list-attributable-outcomes"),
    tag: FACTORY_ORG_WS_METHODS.listAttributableOutcomes,
  }),
  setProjectPolicy: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: orgLabel("set-project-policy"),
    tag: FACTORY_ORG_WS_METHODS.setProjectPolicy,
  }),
  rotateCredential: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: orgLabel("rotate-credential"),
    tag: FACTORY_ORG_WS_METHODS.rotateCredential,
  }),
  revokeCredential: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: orgLabel("revoke-credential"),
    tag: FACTORY_ORG_WS_METHODS.revokeCredential,
  }),
  setBudgetCap: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: orgLabel("set-budget-cap"),
    tag: FACTORY_ORG_WS_METHODS.setBudgetCap,
  }),
};

export const setOrgProjectPolicy = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryOrgSetProjectPolicyInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryOrgEnvironment.setProjectPolicy,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const rotateOrgCredential = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryOrgRotateCredentialInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryOrgEnvironment.rotateCredential,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const revokeOrgCredential = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryOrgRevokeCredentialInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryOrgEnvironment.revokeCredential,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const setOrgBudgetCap = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryOrgSetBudgetCapInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryOrgEnvironment.setBudgetCap,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );
