import type { EnvironmentId, FactoryRequestId, ProjectId } from "@t3tools/contracts";

export interface FactoryC2SlotProps {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly projectId: ProjectId;
}

/**
 * Milestone C2 Wave 0 UI integration seam mounted beside `FactoryC1Slot` in `ChatView`.
 * Returns `null` until C2 Wave 2 swaps in `<WorkItemQueuePanel />` and `<WorkflowCompositionTree />`.
 */
export function FactoryC2Slot(_props: FactoryC2SlotProps) {
  return null;
}
