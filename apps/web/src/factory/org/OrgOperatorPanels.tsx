import { RegistryContext } from "@effect/atom-react";
import type {
  EnvironmentId,
  FactoryOrgRevokeCredentialInput,
  FactoryOrgRotateCredentialInput,
  FactoryOrgSetBudgetCapInput,
  FactoryOrgSetProjectPolicyInput,
  FactoryProjectRole,
  FactoryRequestId,
  ProjectId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { BudgetMetersPanel } from "./BudgetMetersPanel";
import { CredentialVaultDrawer } from "./CredentialVaultDrawer";
import {
  factoryOrgEnvironment,
  revokeOrgCredential,
  rotateOrgCredential,
  setOrgBudgetCap,
  setOrgProjectPolicy,
} from "./orgRpc";
import { RolePolicyPanel } from "./RolePolicyPanel";

export type OrgOperatorTab = "policies" | "credentials" | "budgets";

export interface OrgOperatorPanelsProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly requestId?: FactoryRequestId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen?: boolean;
  readonly defaultTab?: OrgOperatorTab;
}

/**
 * Returns true when the caller holds an org-admin project role (`operator` or `owner`) permitted
 * to manage project policy overrides, credentials, and budget caps.
 */
export function isOrgProjectOperator(
  roles: ReadonlyArray<FactoryProjectRole> | undefined,
): boolean {
  if (!roles || roles.length === 0) return false;
  return roles.includes("operator") || roles.includes("owner");
}

function OrgCredentialsConnected(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const registry = useContext(RegistryContext);
  const { environmentId, projectId } = props;
  const [includeRevoked, setIncludeRevoked] = useState(false);

  const credentialsQuery = useEnvironmentQuery(
    factoryOrgEnvironment.listCredentials({
      environmentId,
      input: { projectId, includeRevoked },
    }),
  );

  const handleRotate = async (input: FactoryOrgRotateCredentialInput) => {
    const result = await rotateOrgCredential(registry, environmentId, input);
    credentialsQuery.refresh();
    return AsyncResult.isSuccess(result) ? result.value : undefined;
  };

  const handleRevoke = async (input: FactoryOrgRevokeCredentialInput) => {
    const result = await revokeOrgCredential(registry, environmentId, input);
    credentialsQuery.refresh();
    return AsyncResult.isSuccess(result) ? result.value : undefined;
  };

  return (
    <CredentialVaultDrawer
      projectId={projectId}
      credentials={credentialsQuery.data?.credentials ?? []}
      includeRevoked={includeRevoked}
      onToggleIncludeRevoked={setIncludeRevoked}
      onRotateCredential={handleRotate}
      onRevokeCredential={handleRevoke}
    />
  );
}

/**
 * Single Milestone E Wave 2 drop-in composite for `FactoryESlot` covering E-5 role policies,
 * E-6 hot credential rotation/revocation, and E-7 per-project/per-request budgets + outcomes.
 * Non-admin roles (e.g. `pm`) never issue admin-only credential queries.
 */
export function OrgOperatorPanels(props: OrgOperatorPanelsProps) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const {
    environmentId,
    projectId,
    requestId,
    actorRoles,
    defaultOpen = false,
    defaultTab,
  } = props;

  const canAdminOrg = isOrgProjectOperator(actorRoles);
  const [open, setOpen] = useState(defaultOpen);
  const [activeTab, setActiveTab] = useState<OrgOperatorTab>(
    defaultTab ?? (canAdminOrg ? "policies" : "budgets"),
  );

  const policiesQuery = useEnvironmentQuery(
    factoryOrgEnvironment.getRolePolicies({
      environmentId,
      input: { projectId },
    }),
  );
  const budgetQuery = useEnvironmentQuery(
    factoryOrgEnvironment.getBudgetUsage({
      environmentId,
      input: { projectId, ...(requestId ? { requestId } : {}) },
    }),
  );
  const outcomesQuery = useEnvironmentQuery(
    factoryOrgEnvironment.listAttributableOutcomes({
      environmentId,
      input: { projectId },
    }),
  );

  const handleSetProjectPolicy = async (input: FactoryOrgSetProjectPolicyInput) => {
    const result = await setOrgProjectPolicy(registry, environmentId, input);
    policiesQuery.refresh();
    return AsyncResult.isSuccess(result) ? result.value.override : undefined;
  };

  const handleSetBudgetCap = async (input: FactoryOrgSetBudgetCapInput) => {
    const result = await setOrgBudgetCap(registry, environmentId, input);
    budgetQuery.refresh();
    return AsyncResult.isSuccess(result) ? result.value.usage : undefined;
  };

  return (
    <div
      data-testid="factory-org-operator-panels"
      aria-label={gt`Organization operator controls`}
      className="mb-2 space-y-2 rounded-lg border border-border bg-muted/15 p-2 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">{gt`Org Governance & Budgets`}</span>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
            {projectId}
          </span>
        </div>

        <button
          type="button"
          data-testid="factory-org-toggle-panels"
          onClick={() => setOpen((prev) => !prev)}
          className="rounded border border-info/40 bg-info/10 px-2 py-0.5 text-2xs font-medium text-info hover:bg-info/20"
        >
          {open ? gt`Hide org controls` : gt`Open org controls`}
        </button>
      </div>

      {open ? (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1.5" role="tablist" aria-label={gt`Org sections`}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "policies"}
              data-testid="org-tab-policies"
              onClick={() => setActiveTab("policies")}
              className={`rounded border px-2 py-1 text-2xs ${
                activeTab === "policies"
                  ? "border-info bg-info/15 font-semibold text-foreground"
                  : "border-border bg-background text-muted-foreground"
              }`}
            >
              {gt`Role Policies`}
            </button>
            {canAdminOrg ? (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "credentials"}
                data-testid="org-tab-credentials"
                onClick={() => setActiveTab("credentials")}
                className={`rounded border px-2 py-1 text-2xs ${
                  activeTab === "credentials"
                    ? "border-info bg-info/15 font-semibold text-foreground"
                    : "border-border bg-background text-muted-foreground"
                }`}
              >
                {gt`Credential Vault`}
              </button>
            ) : null}
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "budgets"}
              data-testid="org-tab-budgets"
              onClick={() => setActiveTab("budgets")}
              className={`rounded border px-2 py-1 text-2xs ${
                activeTab === "budgets"
                  ? "border-info bg-info/15 font-semibold text-foreground"
                  : "border-border bg-background text-muted-foreground"
              }`}
            >
              {gt`Budgets & Outcomes`}
            </button>
          </div>

          {activeTab === "policies" ? (
            <RolePolicyPanel
              projectId={projectId}
              defaults={policiesQuery.data?.defaults ?? []}
              overrides={policiesQuery.data?.overrides ?? []}
              canManagePolicies={canAdminOrg}
              onSetProjectPolicy={handleSetProjectPolicy}
            />
          ) : null}

          {activeTab === "credentials" && canAdminOrg ? (
            <OrgCredentialsConnected environmentId={environmentId} projectId={projectId} />
          ) : null}

          {activeTab === "budgets" ? (
            <BudgetMetersPanel
              projectId={projectId}
              {...(requestId !== undefined ? { requestId } : {})}
              projectBudget={budgetQuery.data?.projectBudget ?? null}
              requestBudget={budgetQuery.data?.requestBudget ?? null}
              outcomes={outcomesQuery.data?.outcomes ?? []}
              canManageBudgets={canAdminOrg}
              onSetBudgetCap={handleSetBudgetCap}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
