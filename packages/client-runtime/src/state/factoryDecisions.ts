import { FACTORY_DECISION_WS_METHODS } from "@t3tools/contracts/factoryDecisionsRpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** Factory decision cards: read one or a request's, and approve or reject with a command id. */
export function createFactoryDecisionEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    listForRequest: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:decisions-list-for-request",
      tag: FACTORY_DECISION_WS_METHODS.listForRequest,
      refreshIntervalMs: 10_000,
    }),
    getDecision: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:decisions-get-decision",
      tag: FACTORY_DECISION_WS_METHODS.getDecision,
    }),
    /** The outbox's read of a card after a refused or unanswered decide. */
    readDecision: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:factory:decisions-read-decision",
      tag: FACTORY_DECISION_WS_METHODS.getDecision,
    }),
    decide: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:factory:decisions-decide",
      tag: FACTORY_DECISION_WS_METHODS.decide,
    }),
  };
}
