import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  FACTORY_EVIDENCE_WS_METHODS,
  FACTORY_SNAPSHOT_WS_METHODS,
  type FactoryEvidenceGrantExceptionInput,
  type FactorySnapshotsSetProjectConfigInput,
} from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { factoryActivityEnvironment } from "../activity/state";

const evidenceLabel = (name: string) => `environment-data:factory:evidence-${name}`;
const snapshotLabel = (name: string) => `environment-data:factory:snapshots-${name}`;

export const factoryEvidenceEnvironment = {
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

export const grantEvidenceException = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryEvidenceGrantExceptionInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryEvidenceEnvironment.grantException,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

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
