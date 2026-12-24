import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_DECISION_WS_METHODS,
  type FactoryDecisionsDecideInput,
} from "@t3tools/contracts/factoryDecisionsRpc";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";
import { factoryActivityEnvironment } from "../activity/state";

const label = (name: string) => `environment-data:factory:decisions-${name}`;

export const factoryDecisionEnvironment = {
  listForRequest: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: label("list-for-request"),
    tag: FACTORY_DECISION_WS_METHODS.listForRequest,
    refreshTrigger: ({ environmentId, input }) =>
      factoryActivityEnvironment.activity({ environmentId, input: { requestId: input.requestId } }),
  }),
  getDecision: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: label("get-decision"),
    tag: FACTORY_DECISION_WS_METHODS.getDecision,
  }),
  decide: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: label("decide"),
    tag: FACTORY_DECISION_WS_METHODS.decide,
  }),
};

/** Invokes typed `factory.decisions.decide`. Server stamps actor from authenticated session. */
export const decideFactoryDecision = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryDecisionsDecideInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryDecisionEnvironment.decide,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );
