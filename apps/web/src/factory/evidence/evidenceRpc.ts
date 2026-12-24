import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_EVIDENCE_WS_METHODS,
  type FactoryEvidenceGrantExceptionInput,
  type FactoryEvidenceOpenWaiverDecisionInput,
} from "@t3tools/contracts/factoryEvidence";
import {
  FACTORY_SNAPSHOT_WS_METHODS,
  type FactorySnapshotsSetProjectConfigInput,
} from "@t3tools/contracts/factorySnapshots";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";
import { factoryActivityEnvironment } from "../activity/state";

const evidenceLabel = (name: string) => `environment-data:factory:evidence-${name}`;
const snapshotLabel = (name: string) => `environment-data:factory:snapshots-${name}`;

export const createEvidenceQueries = () => ({
  listArtifacts: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: evidenceLabel("list-artifacts"),
    tag: FACTORY_EVIDENCE_WS_METHODS.listArtifacts,
    refreshTrigger: ({ environmentId, input }) =>
      factoryActivityEnvironment.activity({ environmentId, input: { requestId: input.requestId } }),
  }),
  getArtifact: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: evidenceLabel("get-artifact"),
    tag: FACTORY_EVIDENCE_WS_METHODS.getArtifact,
  }),
  getRunReport: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: evidenceLabel("get-run-report"),
    tag: FACTORY_EVIDENCE_WS_METHODS.getRunReport,
    refreshTrigger: ({ environmentId, input }) =>
      factoryActivityEnvironment.activity({ environmentId, input: { requestId: input.requestId } }),
  }),
});

export const factoryEvidenceEnvironment = {
  ...createEvidenceQueries(),
  openWaiverDecision: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: evidenceLabel("open-waiver-decision"),
    tag: FACTORY_EVIDENCE_WS_METHODS.openWaiverDecision,
  }),
  grantException: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: evidenceLabel("grant-exception"),
    tag: FACTORY_EVIDENCE_WS_METHODS.grantException,
  }),
};

export const factorySnapshotEnvironment = {
  listByRun: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: snapshotLabel("list-by-run"),
    tag: FACTORY_SNAPSHOT_WS_METHODS.listByRun,
  }),
  setProjectConfig: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: snapshotLabel("set-project-config"),
    tag: FACTORY_SNAPSHOT_WS_METHODS.setProjectConfig,
  }),
};

export const openEvidenceWaiver = async (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryEvidenceOpenWaiverDecisionInput,
) => {
  const result = await runAtomCommand(
    registry,
    factoryEvidenceEnvironment.openWaiverDecision,
    { environmentId, input },
    { reportFailure: false },
  );
  if (!AsyncResult.isSuccess(result)) throw new Error("Waiver request was not confirmed.");
};

export const grantEvidenceException = async (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryEvidenceGrantExceptionInput,
  signal?: AbortSignal,
) => {
  const result = await runAtomCommand(
    registry,
    factoryEvidenceEnvironment.grantException,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

  if (!AsyncResult.isSuccess(result)) throw new Error("Verification exception was not confirmed.");
  return result;
};

export const setSnapshotProjectConfig = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactorySnapshotsSetProjectConfigInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factorySnapshotEnvironment.setProjectConfig,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );
