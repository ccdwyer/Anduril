import type { EnvironmentId, FactoryRequestId, ProjectId } from "@t3tools/contracts";

export interface FactoryC1SlotProps {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly projectId: ProjectId;
}

/**
 * Milestone C1 Wave 0 UI integration seam mounted beside `FactoryB2Slot` in `ChatView`.
 * Returns `null` until C1 Wave 2 wires `<PlacementBadge />` and `<FleetStatusPanel />`.
 */
export function FactoryC1Slot(_props: FactoryC1SlotProps) {
  return null;
}
