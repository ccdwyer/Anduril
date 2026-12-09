import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

export interface FactoryLiveViewingSlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/**
 * Optional Release · Live Viewing Wave 0 UI seam mounted beside `FactoryFSlot` in `ChatView`.
 * Off by default and enabled per project (`LV-5`); Wave 0 stub renders nothing so stock and
 * inactive threads issue zero live-viewing requests.
 */
export function FactoryLiveViewingSlot(_props: FactoryLiveViewingSlotProps) {
  return null;
}
