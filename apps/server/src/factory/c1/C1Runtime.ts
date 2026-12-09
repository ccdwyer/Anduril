import * as Layer from "effect/Layer";

import * as C1Gateways from "./ports/C1Gateways.ts";
import * as LeaseFenceVerifierPort from "./ports/LeaseFenceVerifierPort.ts";

/**
 * Wave 0 Milestone C1 runtime composition.
 * Provides stub WS RPC and worker HTTP gateways plus the single-host pass-through lease fence
 * verifier so all B1/B2 behavior remains unchanged until C1 Wave 2 wires live Builder 1/2/3 layers.
 */
export const layer = Layer.mergeAll(
  C1Gateways.layerRpcStub,
  C1Gateways.layerWorkerHttpStub,
  LeaseFenceVerifierPort.layerPassThrough,
);
