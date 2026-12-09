import * as Layer from "effect/Layer";

import * as B2Gateways from "./ports/B2Gateways.ts";

/**
 * Wave 0 Milestone B2 runtime layer. Provides the stub RPC and media gateways so upstream
 * `ws.ts`, `http.ts`, and `runtimeLayer.ts` stay frozen during Wave 1. Wave 2 swaps this
 * composition to the live layers built by Builders 1, 2, and 3.
 */
export const layer = Layer.mergeAll(B2Gateways.layerRpcStub, B2Gateways.layerMediaStub);
