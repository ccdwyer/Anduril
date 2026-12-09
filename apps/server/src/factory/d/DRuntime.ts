import * as Layer from "effect/Layer";

import { layerBuiltInPromptTemplateResolver } from "../steering/templates/promptTemplates.ts";
import * as DGateways from "./ports/DGateways.ts";

/**
 * Wave 0 Milestone D runtime composition.
 * Provides stub WS RPC and HTTP export gateways plus the built-in immutable v1 prompt template
 * resolver so all B1/B2/C1/C2 behavior remains unchanged until D Wave 2 wires live Builder 1/2/3
 * layers.
 */
export const layer = Layer.mergeAll(
  DGateways.layerRpcStub,
  DGateways.layerHttpStub,
  layerBuiltInPromptTemplateResolver,
);
