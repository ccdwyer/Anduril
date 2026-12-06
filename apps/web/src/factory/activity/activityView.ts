import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import { type FactoryActivityView, factoryActivityViewAt } from "@t3tools/shared/factoryActivity";

/**
 * The PM's view on the server's clock. Frozen (offline, or reconnected but awaiting the new
 * snapshot), time stops at the last frame received: nothing newer is known, so no state may age
 * into Contact lost or Appears stuck while this browser is the one disconnected.
 */
export function activityPanelView(
  state: FactoryActivityClientState,
  nowMs: number,
  frozen: boolean,
): FactoryActivityView {
  const at = (frozen ? state.receivedAt : nowMs) + state.serverOffsetMs;
  return factoryActivityViewAt(state.projection, at);
}
