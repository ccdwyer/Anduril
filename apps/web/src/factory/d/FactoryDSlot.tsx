import type { EnvironmentId, FactoryProjectRole, ProjectId } from "@t3tools/contracts";

export interface FactoryDSlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
}

/**
 * Milestone D Wave 0 UI integration seam mounted beside `FactoryC2Slot` in `ChatView`.
 * Returns `null` until D Wave 2 swaps in admin-only workflow authoring entry controls
 * (hidden by default for PM roles so PMs complete requests strictly in chat).
 */
export function FactoryDSlot(_props: FactoryDSlotProps) {
  return null;
}
