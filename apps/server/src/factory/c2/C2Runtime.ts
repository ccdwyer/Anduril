import * as Layer from "effect/Layer";

import * as C2Gateways from "./ports/C2Gateways.ts";

/**
 * Wave 0 Milestone C2 runtime composition.
 * Provides stub WS RPC and signed webhook HTTP gateways so all B1/B2/C1 behavior remains unchanged
 * until C2 Wave 2 wires live Builder 1/2/3 layers.
 */
export const layer = Layer.mergeAll(C2Gateways.layerRpcStub, C2Gateways.layerWebhookStub);
