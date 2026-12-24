import { FACTORY_MOBILE_DELIVERY_WS_METHODS } from "@t3tools/contracts/factoryMobileDelivery";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** A computer's mobile deliveries as this device sees them: its receipts and their status. */
export function createFactoryDeliveryEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    recordReceipt: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:factory:mobile-delivery-record-receipt",
      tag: FACTORY_MOBILE_DELIVERY_WS_METHODS.recordReceipt,
    }),
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:mobile-delivery-status",
      tag: FACTORY_MOBILE_DELIVERY_WS_METHODS.status,
    }),
  };
}
