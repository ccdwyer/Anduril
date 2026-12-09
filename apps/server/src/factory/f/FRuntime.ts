import * as FGateways from "./ports/FGateways.ts";

/**
 * Wave 0 Milestone F runtime composition.
 * Provides stub WS RPC gateway so all B1/B2/C1/C2/D/E behavior remains unchanged until F Wave 2
 * wires live Builder 1/2/3 services into the thin memory, deletion, and canary hooks.
 */
export const layer = FGateways.layerRpcStub;
