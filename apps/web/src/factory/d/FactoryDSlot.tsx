import type { EnvironmentId, FactoryProjectRole, ProjectId } from "@t3tools/contracts";

import { isWorkflowAuthoringAdmin } from "../authoring/AdminRouteGuard";
import { FactoryDPanels } from "../authoring/FactoryDPanels";

export interface FactoryDSlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen?: boolean;
}

/**
 * Milestone D Wave 2 UI seam in `ChatView` (D-10): returns `null` with zero authoring RPC queries
 * when `actorRoles` is absent or non-admin, and mounts `<FactoryDPanels />` for admin roles only.
 */
export function FactoryDSlot(props: FactoryDSlotProps) {
  const { environmentId, projectId, actorRoles, defaultOpen } = props;

  if (!isWorkflowAuthoringAdmin(actorRoles)) {
    return null;
  }

  return (
    <FactoryDPanels
      environmentId={environmentId}
      projectId={projectId}
      {...(actorRoles !== undefined ? { actorRoles } : {})}
      {...(defaultOpen !== undefined ? { defaultOpen } : {})}
    />
  );
}
