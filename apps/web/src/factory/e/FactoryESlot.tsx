import type {
  EnvironmentId,
  FactoryProjectRole,
  FactoryRequestId,
  ProjectId,
} from "@t3tools/contracts";

import { ConnectedCompatibilityMatrixPanel } from "../compatibility/CompatibilityMatrixPanel";
import {
  isOrgProjectOperator,
  OrgOperatorPanels,
  type OrgOperatorTab,
} from "../org/OrgOperatorPanels";
import { useResolvedFactoryProjectRoles } from "../useResolvedFactoryProjectRoles";

export interface FactoryESlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly requestId?: FactoryRequestId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen?: boolean;
  readonly defaultTab?: OrgOperatorTab;
}

function FactoryESlotWithResolvedRoles(props: Omit<FactoryESlotProps, "actorRoles">) {
  const { environmentId, projectId, requestId, defaultOpen, defaultTab } = props;
  const resolvedRoles = useResolvedFactoryProjectRoles({ environmentId, projectId });

  if (!isOrgProjectOperator(resolvedRoles)) {
    return null;
  }

  return (
    <div data-testid="factory-e-slot" className="space-y-2">
      <OrgOperatorPanels
        environmentId={environmentId}
        projectId={projectId}
        {...(requestId !== undefined ? { requestId } : {})}
        actorRoles={resolvedRoles}
        {...(defaultOpen !== undefined ? { defaultOpen } : {})}
        {...(defaultTab !== undefined ? { defaultTab } : {})}
      />
      <ConnectedCompatibilityMatrixPanel
        environmentId={environmentId}
        projectId={projectId}
        canToggleDeployment
      />
    </div>
  );
}

/**
 * Milestone E Wave 2 UI seam mounted beside `FactoryDSlot` in `ChatView`.
 * Resolves caller roles via `factory.roles.whoami` when `actorRoles` is omitted (`R2-S4-02`),
 * returns `null` with zero org/provider RPC queries for non-operator roles, and mounts
 * `<OrgOperatorPanels />` + `<ConnectedCompatibilityMatrixPanel />` for operator/owner roles.
 */
export function FactoryESlot(props: FactoryESlotProps) {
  const { environmentId, projectId, requestId, actorRoles, defaultOpen, defaultTab } = props;

  if (actorRoles === undefined) {
    return (
      <FactoryESlotWithResolvedRoles
        environmentId={environmentId}
        projectId={projectId}
        {...(requestId !== undefined ? { requestId } : {})}
        {...(defaultOpen !== undefined ? { defaultOpen } : {})}
        {...(defaultTab !== undefined ? { defaultTab } : {})}
      />
    );
  }

  if (!isOrgProjectOperator(actorRoles)) {
    return null;
  }

  return (
    <div data-testid="factory-e-slot" className="space-y-2">
      <OrgOperatorPanels
        environmentId={environmentId}
        projectId={projectId}
        {...(requestId !== undefined ? { requestId } : {})}
        actorRoles={actorRoles}
        {...(defaultOpen !== undefined ? { defaultOpen } : {})}
        {...(defaultTab !== undefined ? { defaultTab } : {})}
      />
      <ConnectedCompatibilityMatrixPanel
        environmentId={environmentId}
        projectId={projectId}
        canToggleDeployment
      />
    </div>
  );
}
