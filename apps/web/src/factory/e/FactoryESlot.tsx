import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";

import { useGT } from "gt-react";
import { useState } from "react";

import { ConnectedCompatibilityMatrixPanel } from "../compatibility/CompatibilityMatrixPanel";
import {
  isOrgProjectOperator,
  OrgOperatorPanels,
  type OrgOperatorTab,
} from "../org/OrgOperatorPanels";
import { MemberSettingsPanel } from "../org/MemberSettingsPanel";
import { useResolvedFactoryProjectRoles } from "../useResolvedFactoryProjectRoles";

export interface FactoryESlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName?: string | undefined;
  readonly requestId?: FactoryRequestId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen?: boolean;
  readonly defaultTab?: OrgOperatorTab;
}

function FactoryESlotWithResolvedRoles(props: Omit<FactoryESlotProps, "actorRoles">) {
  const { environmentId, projectId } = props;
  const resolvedRoles = useResolvedFactoryProjectRoles({ environmentId, projectId });

  return <FactoryESlot {...props} actorRoles={resolvedRoles} />;
}

/**
 * Milestone E Wave 2 UI seam mounted beside `FactoryDSlot` in `ChatView`.
 * Resolves caller roles via `factory.roles.whoami` when `actorRoles` is omitted (`R2-S4-02`),
 * exposes a lazy personal settings panel to members, and mounts
 * `<OrgOperatorPanels />` + `<ConnectedCompatibilityMatrixPanel />` for operator/owner roles.
 */
export function FactoryESlot(props: FactoryESlotProps) {
  const { environmentId, projectId, requestId, actorRoles, defaultOpen, defaultTab } = props;

  if (actorRoles === undefined) {
    return (
      <FactoryESlotWithResolvedRoles
        projectName={props.projectName}
        environmentId={environmentId}
        projectId={projectId}
        {...(requestId !== undefined ? { requestId } : {})}
        {...(defaultOpen !== undefined ? { defaultOpen } : {})}
        {...(defaultTab !== undefined ? { defaultTab } : {})}
      />
    );
  }

  if (!isOrgProjectOperator(actorRoles)) {
    return actorRoles.length ? (
      <MemberSettingsPanel environmentId={environmentId} projectId={projectId} />
    ) : null;
  }

  return (
    <div data-testid="factory-e-slot" className="space-y-2">
      <MemberSettingsPanel environmentId={environmentId} projectId={projectId} />
      <OrgOperatorPanels
        projectName={props.projectName}
        environmentId={environmentId}
        projectId={projectId}
        {...(requestId !== undefined ? { requestId } : {})}
        actorRoles={actorRoles}
        {...(defaultOpen !== undefined ? { defaultOpen } : {})}
        {...(defaultTab !== undefined ? { defaultTab } : {})}
      />
      <CompatibilityMatrixDisclosure environmentId={environmentId} projectId={projectId} />
    </div>
  );
}

// An organization tool with a wide table: in a request chat it waits until asked for.
function CompatibilityMatrixDisclosure(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-card/60 px-3 py-1.5 text-xs">
        <span className="font-medium text-foreground">{gt`Provider & platform compatibility matrix`}</span>
        <button
          type="button"
          data-testid="factory-compat-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="rounded border border-border px-2 py-0.5 text-2xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        >
          {open ? gt`Hide` : gt`Open`}
        </button>
      </div>
      {open && (
        <ConnectedCompatibilityMatrixPanel
          environmentId={props.environmentId}
          projectId={props.projectId}
          canToggleDeployment
        />
      )}
    </div>
  );
}
