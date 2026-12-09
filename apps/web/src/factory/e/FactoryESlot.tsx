import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

export interface FactoryESlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/**
 * Milestone E Wave 0 UI integration seam mounted beside `FactoryDSlot` in `ChatView`.
 * Returns `null` until E Wave 2 swaps in org policy/credential/budget operator views and the
 * live provider/platform compatibility matrix.
 */
export function FactoryESlot(_props: FactoryESlotProps) {
  return null;
}
