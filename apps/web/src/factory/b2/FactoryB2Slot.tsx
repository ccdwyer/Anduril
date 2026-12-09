import type { EnvironmentId, FactoryRequestId, ThreadId } from "@t3tools/contracts";

import type { FactoryComposerConnection } from "../steering/FactoryComposerSlot";

export interface FactoryB2SlotProps {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly activeThreadId: ThreadId;
  readonly composerConnection: FactoryComposerConnection | "checking" | null;
}

/**
 * Wave 0 Milestone B2 UI integration seam mounted beside `FactoryActivityPanel` in `ChatView`.
 * Returns `null` until Wave 2 mounts Builder 3's preview, verdict, snapshot, and decision panels.
 */
export function FactoryB2Slot(_props: FactoryB2SlotProps) {
  return null;
}
