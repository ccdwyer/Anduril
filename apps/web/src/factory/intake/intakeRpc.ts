import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  FACTORY_INTAKE_WS_METHODS,
  type FactoryIntakeSubmitManualPushInput,
  type FactoryIntakeTriggerPollNowInput,
} from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";

const intakeLabel = (name: string) => `environment-data:factory:intake-${name}`;

/** Typed WS RPC queries and commands for `FACTORY_INTAKE_WS_METHODS`. */
export const factoryIntakeEnvironment = {
  listWorkItems: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: intakeLabel("list-work-items"),
    tag: FACTORY_INTAKE_WS_METHODS.listWorkItems,
  }),
  getWorkItem: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: intakeLabel("get-work-item"),
    tag: FACTORY_INTAKE_WS_METHODS.getWorkItem,
  }),
  listCursors: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: intakeLabel("list-cursors"),
    tag: FACTORY_INTAKE_WS_METHODS.listCursors,
  }),
  submitManualPush: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: intakeLabel("submit-manual-push"),
    tag: FACTORY_INTAKE_WS_METHODS.submitManualPush,
  }),
  triggerPollNow: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: intakeLabel("trigger-poll-now"),
    tag: FACTORY_INTAKE_WS_METHODS.triggerPollNow,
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
