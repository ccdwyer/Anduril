import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_CHECKPOINT_WS_METHODS } from "@t3tools/contracts/factoryCheckpoints";
import {
  FACTORY_FLEET_WS_METHODS,
  type FactoryFleetDrainWorkerInput,
  type FactoryFleetResumeWorkerInput,
  type FactoryFleetEnrollWorkerInput,
  type FactoryFleetReissueWorkerSetupInput,
  type FactoryFleetRegisterCheckInput,
  type FactoryFleetRemoveCheckInput,
  type FactoryFleetSetCheckRouteInput,
  type FactoryFleetSetBuilderInput,
  type FactoryFleetRevokeWorkerInput,
  type FactoryFleetUpdateLabelsInput,
} from "@t3tools/contracts/factoryFleet";
import {
  FACTORY_ROLES_WS_METHODS,
  type FactoryRolesRevokeProjectRoleInput,
  type FactoryRolesSetProjectRoleInput,
} from "@t3tools/contracts/factoryRoles";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";
import { factoryActivityEnvironment } from "../activity/state";

const fleetLabel = (name: string) => `environment-data:factory:fleet-${name}`;
const rolesLabel = (name: string) => `environment-data:factory:roles-${name}`;
const checkpointLabel = (name: string) => `environment-data:factory:checkpoints-${name}`;

/** Typed WS RPC queries and commands for `FACTORY_FLEET_WS_METHODS`. */
export const factoryFleetEnvironment = {
  checkWorkerAddress: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: fleetLabel("check-worker-address"),
    tag: FACTORY_FLEET_WS_METHODS.listWorkers,
  }),
  listWorkers: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: fleetLabel("list-workers"),
    tag: FACTORY_FLEET_WS_METHODS.listWorkers,
  }),
  listLeases: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: fleetLabel("list-leases"),
    tag: FACTORY_FLEET_WS_METHODS.listLeases,
  }),
  getSchedulerState: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: fleetLabel("get-scheduler-state"),
    tag: FACTORY_FLEET_WS_METHODS.getSchedulerState,
  }),
  getRequestPlacement: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: fleetLabel("get-request-placement"),
    tag: FACTORY_FLEET_WS_METHODS.getRequestPlacement,
    refreshTrigger: ({ environmentId, input }) =>
      factoryActivityEnvironment.activity({ environmentId, input: { requestId: input.requestId } }),
  }),
  listCheckScripts: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: fleetLabel("list-check-scripts"),
    tag: FACTORY_FLEET_WS_METHODS.listCheckScripts,
  }),
  enrollWorker: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: fleetLabel("enroll-worker"),
    tag: FACTORY_FLEET_WS_METHODS.enrollWorker,
  }),
  updateLabels: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: fleetLabel("update-labels"),
    tag: FACTORY_FLEET_WS_METHODS.updateLabels,
  }),
  drainWorker: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: fleetLabel("drain-worker"),
    tag: FACTORY_FLEET_WS_METHODS.drainWorker,
  }),
  resumeWorker: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: fleetLabel("resume-worker"),
    tag: FACTORY_FLEET_WS_METHODS.resumeWorker,
  }),
  revokeWorker: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: fleetLabel("revoke-worker"),
    tag: FACTORY_FLEET_WS_METHODS.revokeWorker,
  }),
  registerCheck: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: fleetLabel("register-check"),
    tag: FACTORY_FLEET_WS_METHODS.registerCheck,
  }),
  removeCheck: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: fleetLabel("remove-check"),
    tag: FACTORY_FLEET_WS_METHODS.removeCheck,
  }),
  setBuilder: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: fleetLabel("set-builder"),
    tag: FACTORY_FLEET_WS_METHODS.setBuilder,
  }),
  setCheckRoute: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: fleetLabel("set-check-route"),
    tag: FACTORY_FLEET_WS_METHODS.setCheckRoute,
  }),
  reissueWorkerSetup: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: fleetLabel("reissue-worker-setup"),
    tag: FACTORY_FLEET_WS_METHODS.reissueWorkerSetup,
  }),
};

/** Typed WS RPC queries and commands for `FACTORY_ROLES_WS_METHODS`. */
export const factoryRolesEnvironment = {
  whoami: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: rolesLabel("whoami"),
    tag: FACTORY_ROLES_WS_METHODS.whoami,
    refreshIntervalMs: 10_000,
  }),
  listProjectMembers: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: rolesLabel("list-project-members"),
    tag: FACTORY_ROLES_WS_METHODS.listProjectMembers,
    refreshIntervalMs: 10_000,
  }),
  setProjectRole: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: rolesLabel("set-project-role"),
    tag: FACTORY_ROLES_WS_METHODS.setProjectRole,
  }),
  revokeProjectRole: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: rolesLabel("revoke-project-role"),
    tag: FACTORY_ROLES_WS_METHODS.revokeProjectRole,
  }),
};

/** Typed WS RPC queries for `FACTORY_CHECKPOINT_WS_METHODS`. */
export const factoryCheckpointEnvironment = {
  listForRequest: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: checkpointLabel("list-for-request"),
    tag: FACTORY_CHECKPOINT_WS_METHODS.listForRequest,
    refreshTrigger: ({ environmentId, input }) =>
      factoryActivityEnvironment.activity({ environmentId, input: { requestId: input.requestId } }),
  }),
  getCheckpoint: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: checkpointLabel("get-checkpoint"),
    tag: FACTORY_CHECKPOINT_WS_METHODS.getCheckpoint,
  }),
};

export const registerFleetCheck = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryFleetRegisterCheckInput,
) =>
  runAtomCommand(
    registry,
    factoryFleetEnvironment.registerCheck,
    { environmentId, input },
    { reportFailure: false },
  );

export const removeFleetCheck = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryFleetRemoveCheckInput,
) =>
  runAtomCommand(
    registry,
    factoryFleetEnvironment.removeCheck,
    { environmentId, input },
    { reportFailure: false },
  );

export const setFleetBuilder = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryFleetSetBuilderInput,
) =>
  runAtomCommand(
    registry,
    factoryFleetEnvironment.setBuilder,
    { environmentId, input },
    { reportFailure: false },
  );

export const setFleetCheckRoute = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryFleetSetCheckRouteInput,
) =>
  runAtomCommand(
    registry,
    factoryFleetEnvironment.setCheckRoute,
    { environmentId, input },
    { reportFailure: false },
  );

export const checkFleetWorkerAddress = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  projectId: ProjectId,
) =>
  runAtomCommand(
    registry,
    factoryFleetEnvironment.checkWorkerAddress,
    { environmentId, input: { projectId, checkWorkerAddress: true } },
    { reportFailure: false },
  );

export const enrollFleetWorker = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryFleetEnrollWorkerInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryFleetEnvironment.enrollWorker,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const reissueFleetWorkerSetup = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryFleetReissueWorkerSetupInput,
) =>
  runAtomCommand(
    registry,
    factoryFleetEnvironment.reissueWorkerSetup,
    { environmentId, input },
    { reportFailure: false },
  );

export const updateFleetWorkerLabels = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryFleetUpdateLabelsInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryFleetEnvironment.updateLabels,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const drainFleetWorker = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryFleetDrainWorkerInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryFleetEnvironment.drainWorker,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const resumeFleetWorker = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryFleetResumeWorkerInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryFleetEnvironment.resumeWorker,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const revokeFleetWorker = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryFleetRevokeWorkerInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryFleetEnvironment.revokeWorker,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const setFactoryProjectRole = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryRolesSetProjectRoleInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryRolesEnvironment.setProjectRole,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const revokeFactoryProjectRole = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryRolesRevokeProjectRoleInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryRolesEnvironment.revokeProjectRole,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );
