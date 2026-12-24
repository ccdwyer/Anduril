import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_MEMORY_WS_METHODS,
  type FactoryMemoryDeleteDecisionInput,
  type FactoryMemorySetDecisionProtectionInput,
  type FactoryMemorySetProjectRetrievalEnabledInput,
} from "@t3tools/contracts/factoryMemory";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";

const memoryLabel = (name: string) => `environment-data:factory:memory-${name}`;

/** Typed WS RPC queries and commands for all 4 `FACTORY_MEMORY_WS_METHODS`. */
export const factoryMemoryEnvironment = {
  retrieveDecisions: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: memoryLabel("retrieve-decisions"),
    tag: FACTORY_MEMORY_WS_METHODS.retrieveDecisions,
  }),
  setProjectRetrievalEnabled: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: memoryLabel("set-project-retrieval-enabled"),
    tag: FACTORY_MEMORY_WS_METHODS.setProjectRetrievalEnabled,
  }),
  deleteDecisionFromMemory: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: memoryLabel("delete-decision-from-memory"),
    tag: FACTORY_MEMORY_WS_METHODS.deleteDecisionFromMemory,
  }),
  setDecisionProtection: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: memoryLabel("set-decision-protection"),
    tag: FACTORY_MEMORY_WS_METHODS.setDecisionProtection,
  }),
};

export const setProjectMemoryRetrievalEnabled = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryMemorySetProjectRetrievalEnabledInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryMemoryEnvironment.setProjectRetrievalEnabled,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const deleteMemoryDecision = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryMemoryDeleteDecisionInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryMemoryEnvironment.deleteDecisionFromMemory,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const setMemoryDecisionProtection = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryMemorySetDecisionProtectionInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryMemoryEnvironment.setDecisionProtection,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );
