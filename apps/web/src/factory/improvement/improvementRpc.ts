import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  FACTORY_IMPROVEMENT_WS_METHODS,
  type FactoryImprovementCreateDataSplitInput,
  type FactoryImprovementCreateProposalInput,
  type FactoryImprovementRecordOwnerDecisionInput,
  type FactoryImprovementRollbackCanaryInput,
  type FactoryImprovementRunOfflineEvalInput,
  type FactoryImprovementStartCanaryInput,
} from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";

const improvementLabel = (name: string) => `environment-data:factory:improvement-${name}`;

/** Typed WS RPC queries and commands for all 9 `FACTORY_IMPROVEMENT_WS_METHODS`. */
export const factoryImprovementEnvironment = {
  listFailureClusters: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: improvementLabel("list-failure-clusters"),
    tag: FACTORY_IMPROVEMENT_WS_METHODS.listFailureClusters,
  }),
  getClusterRuns: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: improvementLabel("get-cluster-runs"),
    tag: FACTORY_IMPROVEMENT_WS_METHODS.getClusterRuns,
  }),
  getOutcomeReport: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: improvementLabel("get-outcome-report"),
    tag: FACTORY_IMPROVEMENT_WS_METHODS.getOutcomeReport,
  }),
  createDataSplit: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: improvementLabel("create-data-split"),
    tag: FACTORY_IMPROVEMENT_WS_METHODS.createDataSplit,
  }),
  createProposal: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: improvementLabel("create-proposal"),
    tag: FACTORY_IMPROVEMENT_WS_METHODS.createProposal,
  }),
  runOfflineEval: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: improvementLabel("run-offline-eval"),
    tag: FACTORY_IMPROVEMENT_WS_METHODS.runOfflineEval,
  }),
  recordOwnerDecision: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: improvementLabel("record-owner-decision"),
    tag: FACTORY_IMPROVEMENT_WS_METHODS.recordOwnerDecision,
  }),
  startCanary: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: improvementLabel("start-canary"),
    tag: FACTORY_IMPROVEMENT_WS_METHODS.startCanary,
  }),
  rollbackCanary: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: improvementLabel("rollback-canary"),
    tag: FACTORY_IMPROVEMENT_WS_METHODS.rollbackCanary,
  }),
};

export const createImprovementDataSplit = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryImprovementCreateDataSplitInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryImprovementEnvironment.createDataSplit,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const createImprovementProposal = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryImprovementCreateProposalInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryImprovementEnvironment.createProposal,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const runImprovementOfflineEval = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryImprovementRunOfflineEvalInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryImprovementEnvironment.runOfflineEval,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const recordImprovementOwnerDecision = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryImprovementRecordOwnerDecisionInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryImprovementEnvironment.recordOwnerDecision,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const startImprovementCanary = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryImprovementStartCanaryInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryImprovementEnvironment.startCanary,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const rollbackImprovementCanary = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryImprovementRollbackCanaryInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryImprovementEnvironment.rollbackCanary,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );
