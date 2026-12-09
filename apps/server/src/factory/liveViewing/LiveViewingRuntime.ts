import * as Layer from "effect/Layer";

import * as LiveViewingGateways from "./ports/LiveViewingGateways.ts";

/**
 * Optional Release · Live Viewing Wave 0 runtime layer mounted in
 * `apps/server/src/orchestration-v2/runtimeLayer.ts`.
 * Provides Wave 0 WS RPC + HTTP gateway stubs; replaced in Wave 2 with live LV-1..LV-5 services.
 */
export const layer = Layer.mergeAll(
  LiveViewingGateways.layerRpcStub,
  LiveViewingGateways.layerHttpStub,
);
