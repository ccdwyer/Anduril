import * as Layer from "effect/Layer";

import * as EGateways from "./ports/EGateways.ts";

/**
 * Wave 0 Milestone E runtime composition.
 * Provides stub WS RPC and HTTP ops gateways so all B1/B2/C1/C2/D behavior remains unchanged
 * until E Wave 2 wires live Builder 1/2/3 services into the thin enforcement seams.
 */
export const layer = Layer.mergeAll(EGateways.layerRpcStub, EGateways.layerHttpStub);
