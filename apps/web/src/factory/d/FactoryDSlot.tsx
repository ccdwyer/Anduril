import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";

import { isWorkflowAuthoringAdmin } from "../authoring/AdminRouteGuard";
import { FactoryDPanels } from "../authoring/FactoryDPanels";
import { useResolvedFactoryProjectRoles } from "../useResolvedFactoryProjectRoles";

export interface FactoryDSlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen?: boolean;
}

function FactoryDSlotWithResolvedRoles(props: Omit<FactoryDSlotProps, "actorRoles">) {
  const { environmentId, projectId, defaultOpen } = props;
  const resolvedRoles = useResolvedFactoryProjectRoles({
    environmentId,
    projectId,
    forAuthoring: true,
  });

  if (!isWorkflowAuthoringAdmin(resolvedRoles)) {
    return null;
  }

  return (
    <FactoryDPanels
      environmentId={environmentId}
      projectId={projectId}
      actorRoles={resolvedRoles}
      {...(defaultOpen !== undefined ? { defaultOpen } : {})}
    />
  );
}

/**
 * Milestone D Wave 2 UI seam in `ChatView` (D-10): resolves caller roles via `factory.roles.whoami`
 * when `actorRoles` is omitted (`R2-S4-02`), returns `null` with zero authoring RPC queries for
 * non-admin roles, and mounts `<FactoryDPanels />` for admin roles only.
 */
export function FactoryDSlot(props: FactoryDSlotProps) {
  const { environmentId, projectId, actorRoles, defaultOpen } = props;

  if (actorRoles === undefined) {
    return (
      <FactoryDSlotWithResolvedRoles
        environmentId={environmentId}
        projectId={projectId}
        {...(defaultOpen !== undefined ? { defaultOpen } : {})}
      />
    );
  }

  if (!isWorkflowAuthoringAdmin(actorRoles)) {
    return null;
  }

  return (
    <FactoryDPanels
      environmentId={environmentId}
      projectId={projectId}
      actorRoles={actorRoles}
      {...(defaultOpen !== undefined ? { defaultOpen } : {})}
    />
  );
}
