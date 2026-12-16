import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  FACTORY_INTAKE_WS_METHODS,
  type FactoryIntakeRestartWorkItemInput,
  type FactoryIntakeSetWorkItemKindInput,
  type FactoryIntakeSubmitManualPushInput,
  type FactoryIntakeTriggerPollNowInput,
} from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";

const intakeLabel = (name: string) => `environment-data:factory:intake-${name}`;

export const createIntakeCursorsQuery = () =>
  createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: intakeLabel("list-cursors"),
    tag: FACTORY_INTAKE_WS_METHODS.listCursors,
  });

/** Typed WS RPC queries and commands for `FACTORY_INTAKE_WS_METHODS`. */
export const factoryIntakeEnvironment = {
  listWorkItems: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: intakeLabel("list-work-items"),
    tag: FACTORY_INTAKE_WS_METHODS.listWorkItems,
    // No stream announces dispatch or build progress; poll like the project board.
    refreshIntervalMs: 10_000,
  }),
  getWorkItem: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: intakeLabel("get-work-item"),
    tag: FACTORY_INTAKE_WS_METHODS.getWorkItem,
  }),
  listCursors: createIntakeCursorsQuery(),
  submitManualPush: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: intakeLabel("submit-manual-push"),
    tag: FACTORY_INTAKE_WS_METHODS.submitManualPush,
  }),
  triggerPollNow: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: intakeLabel("trigger-poll-now"),
    tag: FACTORY_INTAKE_WS_METHODS.triggerPollNow,
  }),
  restartWorkItem: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: intakeLabel("restart-work-item"),
    tag: FACTORY_INTAKE_WS_METHODS.restartWorkItem,
  }),
  setWorkItemKind: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: intakeLabel("set-work-item-kind"),
    tag: FACTORY_INTAKE_WS_METHODS.setWorkItemKind,
  }),
};

export const submitManualPmPush = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIntakeSubmitManualPushInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryIntakeEnvironment.submitManualPush,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const triggerIntakePollNow = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIntakeTriggerPollNowInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryIntakeEnvironment.triggerPollNow,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const restartIntakeWorkItem = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIntakeRestartWorkItemInput,
) =>
  runAtomCommand(
    registry,
    factoryIntakeEnvironment.restartWorkItem,
    { environmentId, input },
    { reportFailure: false },
  );

export const setIntakeWorkItemKind = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryIntakeSetWorkItemKindInput,
) =>
  runAtomCommand(
    registry,
    factoryIntakeEnvironment.setWorkItemKind,
    { environmentId, input },
    { reportFailure: false },
  );
