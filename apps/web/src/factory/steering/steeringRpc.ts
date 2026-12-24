import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SteeringSend } from "@t3tools/contracts/factorySteering";
import {
  FACTORY_STEERING_WS_METHODS,
  type SteeringSetControlInput,
} from "@t3tools/contracts/factorySteeringRpc";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";
import { factoryActivityEnvironment } from "../activity/state";
import { sendOutcome } from "./steeringConnection";
import type { SteeringSendOutcome } from "./steeringOutbox";

const label = (name: string) => `environment-data:factory:steering-${name}`;

export const factorySteeringEnvironment = {
  /**
   * Every steering change is a factory event, so each activity frame for the request refetches
   * the composer state; the composer's own calls refetch it too.
   */
  composerState: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: label("composer-state"),
    tag: FACTORY_STEERING_WS_METHODS.getComposerState,
    refreshTrigger: ({ environmentId, input }) =>
      factoryActivityEnvironment.activity({ environmentId, input: { requestId: input.requestId } }),
  }),
  send: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: label("send"),
    tag: FACTORY_STEERING_WS_METHODS.send,
  }),
  confirm: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: label("confirm"),
    tag: FACTORY_STEERING_WS_METHODS.confirm,
  }),
  withdraw: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: label("withdraw"),
    tag: FACTORY_STEERING_WS_METHODS.withdraw,
  }),
  clarify: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: label("clarify"),
    tag: FACTORY_STEERING_WS_METHODS.clarify,
  }),
  stop: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: label("stop"),
    tag: FACTORY_STEERING_WS_METHODS.stop,
  }),
  escalate: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: label("escalate"),
    tag: FACTORY_STEERING_WS_METHODS.escalate,
  }),
  releaseStop: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: label("release-stop"),
    tag: FACTORY_STEERING_WS_METHODS.releaseStop,
  }),
  control: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: label("control"),
    tag: FACTORY_STEERING_WS_METHODS.getControl,
    refreshIntervalMs: 30_000,
  }),
  setControl: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: label("set-control"),
    tag: FACTORY_STEERING_WS_METHODS.setControl,
  }),
};

// Failures are the composer's to show: it reads each outcome, so none is reported twice.
export const QUIET = { reportFailure: false } as const;

export const setFactoryControl = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: SteeringSetControlInput,
) =>
  runAtomCommand(registry, factorySteeringEnvironment.setControl, { environmentId, input }, QUIET);

/** One Send over the steering RPC. The server stamps the author from the session. */
export const sendSteering = async (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  send: SteeringSend,
  signal?: AbortSignal,
): Promise<SteeringSendOutcome> => {
  const { author, ...request } = send;
  return sendOutcome(
    await runAtomCommand(
      registry,
      factorySteeringEnvironment.send,
      { environmentId, input: { ...request, expectedAuthor: author } },
      { ...QUIET, ...(signal === undefined ? {} : { signal }) },
    ),
  );
};
