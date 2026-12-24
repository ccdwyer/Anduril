import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_IMPROVEMENT_WS_METHODS,
  type FactoryImprovementCreateDataSplitInput,
  type FactoryImprovementCreateProposalInput,
  type FactoryImprovementDecideLessonInput,
  type FactoryImprovementRecordOwnerDecisionInput,
  type FactoryImprovementRollbackCanaryInput,
  type FactoryImprovementRunOfflineEvalInput,
  type FactoryImprovementStartCanaryInput,
  type FactoryImprovementWithdrawLessonInput,
} from "@t3tools/contracts/factoryImprovement";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";

const improvementLabel = (name: string) => `environment-data:factory:improvement-${name}`;

/** Typed WS RPC queries and commands for every `FACTORY_IMPROVEMENT_WS_METHODS` entry. */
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
  listLessons: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: improvementLabel("list-lessons"),
    tag: FACTORY_IMPROVEMENT_WS_METHODS.listLessons,
  }),
  decideLesson: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: improvementLabel("decide-lesson"),
    tag: FACTORY_IMPROVEMENT_WS_METHODS.decideLesson,
  }),
  withdrawLesson: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: improvementLabel("withdraw-lesson"),
    tag: FACTORY_IMPROVEMENT_WS_METHODS.withdrawLesson,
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

export const decideBuilderLesson = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryImprovementDecideLessonInput,
) =>
  runAtomCommand(
    registry,
    factoryImprovementEnvironment.decideLesson,
    { environmentId, input },
    { reportFailure: false },
  );

export const withdrawBuilderLesson = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryImprovementWithdrawLessonInput,
) =>
  runAtomCommand(
    registry,
    factoryImprovementEnvironment.withdrawLesson,
    { environmentId, input },
    { reportFailure: false },
  );
