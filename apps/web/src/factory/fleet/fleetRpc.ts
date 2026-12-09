import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  FACTORY_CHECKPOINT_WS_METHODS,
  FACTORY_FLEET_WS_METHODS,
  FACTORY_ROLES_WS_METHODS,
  type FactoryFleetDrainWorkerInput,
  type FactoryFleetEnrollWorkerInput,
  type FactoryFleetRevokeWorkerInput,
  type FactoryFleetUpdateLabelsInput,
  type FactoryRolesRevokeProjectRoleInput,
  type FactoryRolesSetProjectRoleInput,
} from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { factoryActivityEnvironment } from "../activity/state";

const fleetLabel = (name: string) => `environment-data:factory:fleet-${name}`;
const rolesLabel = (name: string) => `environment-data:factory:roles-${name}`;
const checkpointLabel = (name: string) => `environment-data:factory:checkpoints-${name}`;

/** Typed WS RPC queries and commands for `FACTORY_FLEET_WS_METHODS`. */
export const factoryFleetEnvironment = {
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
  revokeWorker: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: fleetLabel("revoke-worker"),
    tag: FACTORY_FLEET_WS_METHODS.revokeWorker,
  }),
};

/** Typed WS RPC queries and commands for `FACTORY_ROLES_WS_METHODS`. */
export const factoryRolesEnvironment = {
  whoami: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: rolesLabel("whoami"),
    tag: FACTORY_ROLES_WS_METHODS.whoami,
  }),
  listProjectMembers: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: rolesLabel("list-project-members"),
    tag: FACTORY_ROLES_WS_METHODS.listProjectMembers,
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
