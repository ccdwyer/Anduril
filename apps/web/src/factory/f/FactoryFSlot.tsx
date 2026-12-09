import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

export interface FactoryFSlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/**
 * Milestone F Wave 0 UI integration seam mounted beside `FactoryESlot` in `ChatView`.
 * Returns `null` until F Wave 2 swaps in scoped decision memory context and reviewed improvement
 * dashboard views.
 */
export function FactoryFSlot(_props: FactoryFSlotProps) {
  return null;
}
