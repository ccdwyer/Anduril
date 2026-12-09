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

export interface FactoryESlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly requestId?: FactoryRequestId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen?: boolean;
  readonly defaultTab?: OrgOperatorTab;
}

/**
 * Milestone E Wave 2 UI seam mounted beside `FactoryDSlot` in `ChatView`.
 * Returns `null` with zero org/provider RPC queries when `actorRoles` is absent or non-operator,
 * and mounts `<OrgOperatorPanels />` + `<ConnectedCompatibilityMatrixPanel />` for operator/owner roles.
 */
export function FactoryESlot(props: FactoryESlotProps) {
  const { environmentId, projectId, requestId, actorRoles, defaultOpen, defaultTab } = props;

  if (!isOrgProjectOperator(actorRoles)) {
    return null;
  }

  return (
    <div data-testid="factory-e-slot" className="space-y-2">
      <OrgOperatorPanels
        environmentId={environmentId}
        projectId={projectId}
        {...(requestId !== undefined ? { requestId } : {})}
        {...(actorRoles !== undefined ? { actorRoles } : {})}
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
