import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type {
  FactoryOrgRevokeCredentialInput,
  FactoryOrgRotateCredentialInput,
  FactoryOrgSetBudgetCapInput,
  FactoryOrgSetProjectPolicyInput,
} from "@t3tools/contracts/factoryOrg";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { Button } from "../../components/ui/button";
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
  readonly projectName?: string | undefined;
  readonly requestId?: FactoryRequestId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen?: boolean;
  readonly onMembersChange?: (() => void) | undefined;
  readonly defaultTab?: OrgOperatorTab;
  readonly showRoster?: boolean;
  readonly reviewRequest?: { readonly actorId: string; readonly seq: number } | undefined;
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
  if (!canAdminOrg && activeTab === "credentials") setActiveTab("policies");
  const [reviewSeq, setReviewSeq] = useState(props.reviewRequest?.seq);
  if (props.reviewRequest && props.reviewRequest.seq !== reviewSeq) {
    setReviewSeq(props.reviewRequest.seq);
    setOpen(true);
    setActiveTab("policies");
  }

  const canOperate = useAtomValue(
    factoryOrgEnvironment.setProjectPolicy.permissionAtom(environmentId),
  );
  const policiesQuery = useEnvironmentQuery(
    open && activeTab === "policies"
      ? factoryOrgEnvironment.getRolePolicies({ environmentId, input: { projectId } })
      : null,
  );
  const handleSetProjectPolicy = async (input: FactoryOrgSetProjectPolicyInput) => {
    const result = await setOrgProjectPolicy(registry, environmentId, input);
    policiesQuery.refresh();
    return AsyncResult.isSuccess(result) ? result.value.override : undefined;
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
          <span className="rounded bg-muted px-1.5 py-0.5 wrap-anywhere text-3xs text-muted-foreground">
            {props.projectName ?? projectId}
          </span>
        </div>

        <button
          type="button"
          data-testid="factory-org-toggle-panels"
          aria-expanded={open}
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

          {activeTab === "policies" && policiesQuery.error && (
            <p role="alert">
              {gt`Could not load project roles. Check your connection and project access.`}{" "}
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={policiesQuery.isPending}
                onClick={policiesQuery.refresh}
              >{gt`Retry`}</Button>
            </p>
          )}
          {activeTab === "policies" && (
            <RolePolicyPanel
              projectName={props.projectName}
              unavailable={!!policiesQuery.error}
              readOnlyConnection={!canOperate}
              environmentId={environmentId}
              projectId={projectId}
              defaults={policiesQuery.data?.defaults ?? []}
              overrides={policiesQuery.data?.overrides ?? []}
              canManagePolicies={canAdminOrg}
              onSetProjectPolicy={handleSetProjectPolicy}
              onMembersChange={props.onMembersChange}
              showRoster={props.showRoster}
              reviewRequest={props.reviewRequest}
            />
          )}

          {activeTab === "credentials" && canAdminOrg ? (
            <OrgCredentialsConnected environmentId={environmentId} projectId={projectId} />
          ) : null}

          {activeTab === "budgets" ? (
            <OrgBudgetsConnected
              key={JSON.stringify([environmentId, projectId, requestId, canAdminOrg])}
              environmentId={environmentId}
              projectId={projectId}
              {...(requestId ? { requestId } : {})}
              canAdminOrg={canAdminOrg}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function OrgBudgetsConnected({
  environmentId,
  projectId,
  requestId,
  canAdminOrg,
}: Pick<OrgOperatorPanelsProps, "environmentId" | "projectId" | "requestId"> & {
  readonly canAdminOrg: boolean;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const canSetBudgetCap = useAtomValue(
    factoryOrgEnvironment.setBudgetCap.permissionAtom(environmentId),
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

  const handleSetBudgetCap = async (input: FactoryOrgSetBudgetCapInput) => {
    const result = await setOrgBudgetCap(registry, environmentId, input);
    budgetQuery.refresh();
    return AsyncResult.isSuccess(result) ? result.value.usage : undefined;
  };

  return (
    <div className="space-y-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={budgetQuery.isPending || outcomesQuery.isPending}
        onClick={() => {
          budgetQuery.refresh();
          outcomesQuery.refresh();
        }}
      >{gt`Refresh budgets and outcomes`}</Button>
      {canAdminOrg && !canSetBudgetCap && (
        <p role="status">{gt`This is a read-only connection. Ask the administrator for permission to operate.`}</p>
      )}
      {budgetQuery.error ? (
        <p role="alert">{gt`Budget limits unavailable. Check your connection and access, then refresh.`}</p>
      ) : !budgetQuery.data ? (
        <p role="status">{gt`Loading budget limits…`}</p>
      ) : (
        <BudgetMetersPanel
          projectId={projectId}
          {...(requestId !== undefined ? { requestId } : {})}
          projectBudget={budgetQuery.data.projectBudget}
          requestBudget={budgetQuery.data.requestBudget}
          outcomesState={outcomesQuery.error ? "error" : outcomesQuery.data ? "ready" : "loading"}
          outcomes={outcomesQuery.data?.outcomes ?? []}
          canManageBudgets={canAdminOrg && canSetBudgetCap}
          onSetBudgetCap={handleSetBudgetCap}
        />
      )}
    </div>
  );
}
