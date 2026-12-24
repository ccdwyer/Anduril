import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  FACTORY_EXECUTION_WS_METHODS,
  type FactoryExecutionCheckPrInput,
  type FactoryExecutionDeliverMergedPrInput,
  type FactoryExecutionLocalInput,
  type FactoryExecutionOpenPrInput,
  type RetryProjectCheck,
  type FactoryExecutionRerunCandidateVerificationInput,
  type FactoryCheckRerunInput,
  type FactoryExecutionRevertRunInput,
  type FactoryExecutionSettleUnresolvedDispatchInput,
  type FactoryExecutionVerifyHeadInput,
} from "@t3tools/contracts/factoryExecution";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";
import { refreshOnFactoryChange } from "../inbox/inboxRpc";
import { factoryActivityEnvironment } from "../activity/state";

export const factoryExecutionEnvironment = {
  getCorrelation: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:factory:execution-correlation",
    tag: FACTORY_EXECUTION_WS_METHODS.getCorrelation,
    refreshTrigger: ({ environmentId, input }) =>
      input.requestId
        ? factoryActivityEnvironment.activity({
            environmentId,
            input: { requestId: FactoryRequestId.make(input.requestId) },
          })
        : undefined,
  }),
  // A stopped run may never have produced a manifest. Keep its evidence readable without polling forever.
  getStoppedCandidate: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:factory:stopped-manifest",
    tag: FACTORY_EXECUTION_WS_METHODS.getCandidateManifest,
    staleTimeMs: 0,
  }),
  getCandidateManifest: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:factory:execution-manifest",
    tag: FACTORY_EXECUTION_WS_METHODS.getCandidateManifest,
    refreshTrigger: refreshOnFactoryChange,
    refreshIntervalMs: 5000,
    isFinal: ({ verification, projectChecks }) =>
      !projectChecks?.some((check) => check.status === "pending" || check.status === "running") &&
      (verification?.status === "verified" ||
        verification?.status === "superseded" ||
        verification?.status === "failed" ||
        verification?.status === "blocked"),
  }),
  revertRun: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:execution-revert",
    tag: FACTORY_EXECUTION_WS_METHODS.revertRun,
  }),
  addLocal: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:execution-add-local",
    tag: FACTORY_EXECUTION_WS_METHODS.addLocal,
  }),
  openPr: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:execution-open-pr",
    tag: FACTORY_EXECUTION_WS_METHODS.openPr,
  }),
  checkPr: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:execution-check-pr",
    tag: FACTORY_EXECUTION_WS_METHODS.checkPr,
  }),
  deliverMergedPr: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:execution-deliver",
    tag: FACTORY_EXECUTION_WS_METHODS.deliverMergedPr,
  }),
  retryProjectCheck: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:project-check",
    tag: FACTORY_EXECUTION_WS_METHODS.retryProjectCheck,
  }),
  rerunCandidateVerification: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:execution-rerun-verification",
    tag: FACTORY_EXECUTION_WS_METHODS.rerunCandidateVerification,
  }),
  rerunWorkerCheck: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:execution-rerun-worker-check",
    tag: FACTORY_EXECUTION_WS_METHODS.rerunWorkerCheck,
  }),
  settleUnresolvedDispatch: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:execution-settle-unresolved",
    tag: FACTORY_EXECUTION_WS_METHODS.settleUnresolvedDispatch,
  }),
  verifyHead: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:factory:execution-verify-head",
    tag: FACTORY_EXECUTION_WS_METHODS.verifyHead,
  }),
  getVerifyHead: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:factory:execution-verify-head-run",
    tag: FACTORY_EXECUTION_WS_METHODS.getVerifyHead,
    refreshIntervalMs: 5000,
    isFinal: ({ status }) =>
      status === "verified" ||
      status === "failed" ||
      status === "blocked" ||
      status === "superseded",
  }),
};

export const verifyFactoryHead = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryExecutionVerifyHeadInput,
) =>
  runAtomCommand(
    registry,
    factoryExecutionEnvironment.verifyHead,
    { environmentId, input },
    { reportFailure: false },
  );

export const addFactoryLocal = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryExecutionLocalInput,
) =>
  runAtomCommand(
    registry,
    factoryExecutionEnvironment.addLocal,
    { environmentId, input },
    { reportFailure: false },
  );

export const openFactoryPr = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryExecutionOpenPrInput,
) =>
  runAtomCommand(
    registry,
    factoryExecutionEnvironment.openPr,
    { environmentId, input },
    { reportFailure: false },
  );

export const checkFactoryPr = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryExecutionCheckPrInput,
) =>
  runAtomCommand(
    registry,
    factoryExecutionEnvironment.checkPr,
    { environmentId, input },
    { reportFailure: false },
  );

export const deliverFactoryPr = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryExecutionDeliverMergedPrInput,
) =>
  runAtomCommand(
    registry,
    factoryExecutionEnvironment.deliverMergedPr,
    { environmentId, input },
    { reportFailure: false },
  );

export const revertFactoryRun = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryExecutionRevertRunInput,
) =>
  runAtomCommand(
    registry,
    factoryExecutionEnvironment.revertRun,
    { environmentId, input },
    { reportFailure: false },
  );

export const retryProjectCheck = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: RetryProjectCheck,
) =>
  runAtomCommand(
    registry,
    factoryExecutionEnvironment.retryProjectCheck,
    { environmentId, input },
    { reportFailure: false },
  );

export const rerunFactoryCandidateVerification = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryExecutionRerunCandidateVerificationInput,
) =>
  runAtomCommand(
    registry,
    factoryExecutionEnvironment.rerunCandidateVerification,
    { environmentId, input },
    { reportFailure: false },
  );

export const rerunFactoryWorkerCheck = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryCheckRerunInput,
) =>
  runAtomCommand(
    registry,
    factoryExecutionEnvironment.rerunWorkerCheck,
    { environmentId, input },
    { reportFailure: false },
  );

export const settleFactoryUnresolvedDispatch = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryExecutionSettleUnresolvedDispatchInput,
) =>
  runAtomCommand(
    registry,
    factoryExecutionEnvironment.settleUnresolvedDispatch,
    { environmentId, input },
    { reportFailure: false },
  );
