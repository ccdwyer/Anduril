import { FACTORY_INTAKE_WS_METHODS, FACTORY_ROLES_WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** Who this session is in Factory, and the work items it may read. */
export function createFactoryWorkEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    whoami: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:roles-whoami",
      tag: FACTORY_ROLES_WS_METHODS.whoami,
    }),
    /** The decision outbox's check, before each send, that the session still has its person. */
    readWhoami: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:factory:roles-read-whoami",
      tag: FACTORY_ROLES_WS_METHODS.whoami,
    }),
    listWorkItems: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:intake-list-work-items",
      tag: FACTORY_INTAKE_WS_METHODS.listWorkItems,
      // No stream announces dispatch or build progress; poll like the web board.
      refreshIntervalMs: 10_000,
    }),
  };
}
