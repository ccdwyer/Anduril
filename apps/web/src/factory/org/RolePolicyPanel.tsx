import type {
  FactoryOrgSetProjectPolicyInput,
  FactoryProjectRole,
  OrgProjectPolicyOverride,
  OrgRolePolicyRule,
  ProjectAccessAction,
  ProjectId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

const ALL_PROJECT_ACTIONS: ReadonlyArray<ProjectAccessAction> = [
  "read_request",
  "steer",
  "approve",
  "read_artifact",
  "read_snapshot",
  "publish_preview",
  "manage_fleet",
  "manage_intake",
  "author_workflow",
  "publish_workflow",
  "remove_approval_gate",
  "edit_prompt_templates",
];

const FROZEN_ROLES: ReadonlyArray<FactoryProjectRole> = [
  "pm",
  "developer",
  "gate_approver",
  "workflow_admin",
  "operator",
  "owner",
];

export interface RolePolicyPanelProps {
  readonly projectId: ProjectId;
  readonly defaults: ReadonlyArray<OrgRolePolicyRule>;
  readonly overrides: ReadonlyArray<OrgProjectPolicyOverride>;
  readonly canManagePolicies?: boolean;
  readonly onSetProjectPolicy?: (
    input: FactoryOrgSetProjectPolicyInput,
  ) => void | Promise<OrgProjectPolicyOverride | undefined>;
}

/**
 * E-5 Project-Role Policy Matrix:
 * Renders the 6 frozen project-scoped roles and per-project overrides while allowing authorized
 * operators/owners to adjust project-local action permissions without crossing project boundaries.
 */
export function RolePolicyPanel(props: RolePolicyPanelProps) {
  const gt = useGT();
  const { projectId, defaults, overrides, canManagePolicies = false, onSetProjectPolicy } = props;

  const [selectedRole, setSelectedRole] = useState<FactoryProjectRole>("pm");
  const [draftActionsByRole, setDraftActionsByRole] = useState<
    Readonly<Partial<Record<FactoryProjectRole, ReadonlyArray<ProjectAccessAction>>>>
  >({});
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const defaultByRole = new Map<FactoryProjectRole, ReadonlyArray<ProjectAccessAction>>(
    defaults.map((rule) => [rule.role, rule.allowedActions]),
  );
  const overrideByRole = new Map<FactoryProjectRole, OrgProjectPolicyOverride>(
    overrides.filter((entry) => entry.projectId === projectId).map((entry) => [entry.role, entry]),
  );

  const effectiveActionsFor = (role: FactoryProjectRole): ReadonlyArray<ProjectAccessAction> =>
    draftActionsByRole[role] ??
    overrideByRole.get(role)?.allowedActions ??
    defaultByRole.get(role) ??
    [];

  const toggleAction = (role: FactoryProjectRole, action: ProjectAccessAction) => {
    if (!canManagePolicies) return;
    const current = effectiveActionsFor(role);
    const next = current.includes(action)
      ? current.filter((item) => item !== action)
      : [...current, action];
    setDraftActionsByRole((prev) => ({ ...prev, [role]: next }));
    setStatusMessage(null);
  };

  const handleSaveOverride = async () => {
    if (!canManagePolicies || !onSetProjectPolicy) return;
    setSaving(true);
    setStatusMessage(null);
    try {
      const actions = effectiveActionsFor(selectedRole);
      await onSetProjectPolicy({
        projectId,
        role: selectedRole,
        allowedActions: [...actions],
      });
      setDraftActionsByRole((prev) => {
        const next = { ...prev };
        delete next[selectedRole];
        return next;
      });
      setStatusMessage(gt`Saved project policy override.`);
    } finally {
      setSaving(false);
    }
  };

  const selectedActions = effectiveActionsFor(selectedRole);
  const selectedOverride = overrideByRole.get(selectedRole);

  return (
    <section
      data-testid="org-role-policy-panel"
      aria-label={gt`Project role policies`}
      className="space-y-3 rounded-md border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="font-semibold text-foreground">{gt`Project-Role Policy Matrix`}</h3>
          <p className="text-2xs text-muted-foreground">
            {gt`All 6 frozen roles are strictly project-scoped; overrides apply only to this project.`}
          </p>
        </div>
        <span
          data-testid="org-policy-project-badge"
          className="rounded border border-border bg-muted/40 px-2 py-0.5 font-mono text-3xs text-muted-foreground"
        >
          {projectId}
        </span>
      </div>

      <div className="flex flex-wrap gap-1.5" role="tablist" aria-label={gt`Project roles`}>
        {FROZEN_ROLES.map((role) => {
          const isSelected = role === selectedRole;
          const hasOverride = overrideByRole.has(role);
          const count = effectiveActionsFor(role).length;
          return (
            <button
              key={role}
              type="button"
              role="tab"
              aria-selected={isSelected}
              data-testid={`org-role-tab-${role}`}
              onClick={() => setSelectedRole(role)}
              className={`rounded border px-2 py-1 font-mono text-3xs ${
                isSelected
                  ? "border-info bg-info/15 text-foreground font-semibold"
                  : "border-border bg-muted/20 text-muted-foreground hover:bg-muted/40"
              }`}
            >
              <span>{role}</span>
              <span className="ml-1 opacity-75">({count})</span>
              {hasOverride ? (
                <span
                  data-testid={`org-role-override-badge-${role}`}
                  className="ml-1 rounded bg-warning/20 px-1 text-warning"
                >
                  {gt`override`}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      <div className="space-y-2 rounded border border-border bg-muted/10 p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="font-mono font-semibold text-foreground">{selectedRole}</span>
            <span className="rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
              {selectedOverride ? gt`Project override active` : gt`Milestone D default`}
            </span>
          </div>
          {canManagePolicies ? (
            <button
              type="button"
              data-testid="org-role-save-override"
              disabled={saving || !onSetProjectPolicy}
              onClick={() => void handleSaveOverride()}
              className="rounded border border-info/50 bg-info/15 px-2.5 py-1 text-2xs font-medium text-info hover:bg-info/25 disabled:opacity-50"
            >
              {saving ? gt`Saving…` : gt`Save project override`}
            </button>
          ) : (
            <span className="text-3xs text-muted-foreground">
              {gt`Read-only (owner or operator required to edit)`}
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
          {ALL_PROJECT_ACTIONS.map((action) => {
            const checked = selectedActions.includes(action);
            return (
              <label
                key={action}
                data-testid={`org-role-action-${selectedRole}-${action}`}
                className={`flex items-center gap-1.5 rounded border px-2 py-1 font-mono text-3xs ${
                  checked
                    ? "border-success/40 bg-success/10 text-foreground"
                    : "border-border bg-background text-muted-foreground"
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!canManagePolicies}
                  onChange={() => toggleAction(selectedRole, action)}
                  data-testid={`org-role-checkbox-${selectedRole}-${action}`}
                />
                <span>{action}</span>
              </label>
            );
          })}
        </div>

        {statusMessage ? (
          <p data-testid="org-role-status-message" className="text-2xs text-success">
            {statusMessage}
          </p>
        ) : null}
      </div>
    </section>
  );
}
