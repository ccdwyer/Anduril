import { ManageProjectInvitations } from "./ProjectInvitations";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryOrgSetProjectPolicyInput,
  OrgProjectPolicyOverride,
  OrgRolePolicyRule,
} from "@t3tools/contracts/factoryOrg";
import type { FactoryProjectRole, ProjectAccessAction } from "@t3tools/contracts/factoryRoles";
import { useGT } from "gt-react";
import { UsersIcon } from "lucide-react";
import { Activity, useEffect, useRef, useState } from "react";
import { useLocation } from "@tanstack/react-router";
import { useEnvironmentQuery } from "../../state/query";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { Button } from "../../components/ui/button";
import { RolePolicyPanelMembers } from "./RolePolicyPanelMembers";

const ALL_PROJECT_ACTIONS: ReadonlyArray<ProjectAccessAction> = [
  "read_request",
  "steer",
  "approve",
  "read_artifact",
  "read_snapshot",
  "publish_preview",
  "open_pr",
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
  readonly environmentId?: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName?: string | undefined;
  readonly defaults: ReadonlyArray<OrgRolePolicyRule>;
  readonly overrides: ReadonlyArray<OrgProjectPolicyOverride>;
  readonly canManagePolicies?: boolean;
  readonly unavailable?: boolean;
  readonly readOnlyConnection?: boolean;
  readonly onMembersChange?: (() => void) | undefined;
  readonly showRoster?: boolean | undefined;
  readonly reviewRequest?: { readonly actorId: string; readonly seq: number } | undefined;
  readonly onSetProjectPolicy?: (
    input: FactoryOrgSetProjectPolicyInput,
  ) => void | Promise<OrgProjectPolicyOverride | undefined>;
}

export function RolePolicyPanel(props: RolePolicyPanelProps) {
  const identity = useEnvironmentQuery(
    props.environmentId
      ? factoryRolesEnvironment.whoami({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const actor = identity.data?.principal;
  const canManagePolicies =
    !!props.canManagePolicies &&
    !props.readOnlyConnection &&
    (!props.environmentId ||
      (!identity.error &&
        !!(actor?.globalOperator || actor?.rolesByProject[props.projectId]?.includes("owner"))));
  return (
    <ProjectPolicies
      key={JSON.stringify([
        props.environmentId,
        props.projectId,
        canManagePolicies,
        actor?.actorId,
      ])}
      {...props}
      canManagePolicies={canManagePolicies}
    />
  );
}

function ProjectPolicies(props: RolePolicyPanelProps) {
  const gt = useGT();
  const { projectId, environmentId, defaults, overrides, onSetProjectPolicy } = props;
  const roster = useEnvironmentQuery(
    environmentId
      ? factoryRolesEnvironment.listProjectMembers({ environmentId, input: { projectId } })
      : null,
  );
  const members = roster.error ? undefined : roster.data?.members;
  const projectMembers = members?.filter((member) => member.projectId === projectId) ?? [];
  const workingAlone = projectMembers.length === 1;
  const [role, setRole] = useState<FactoryProjectRole>("pm");
  const hash = useLocation({ select: (location) => location.hash });
  const ownerRole = useRef<HTMLButtonElement>(null);
  const permissionPanel = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<{
    base: readonly ProjectAccessAction[];
    actions: readonly ProjectAccessAction[];
  }>();
  const [saving, setSaving] = useState(false);
  const [confirmation, setReceipt] = useState<{
    source: typeof overrides;
    receipt: OrgProjectPolicyOverride;
  }>();
  const [status, setStatus] = useState<"saved" | "failed">();
  const labels: Record<ProjectAccessAction, string> = {
    read_request: gt`Read requests`,
    read_artifact: gt`Read artifacts`,
    read_snapshot: gt`Read snapshots`,
    steer: gt`Steer work`,
    approve: gt`Approve decisions`,
    publish_preview: gt`Publish previews`,
    open_pr: gt`Open pull requests`,
    manage_fleet: gt`Manage fleet`,
    manage_intake: gt`Manage intake`,
    author_workflow: gt`Edit workflows`,
    publish_workflow: gt`Publish workflows`,
    remove_approval_gate: gt`Remove approval gates`,
    edit_prompt_templates: gt`Edit prompt templates`,
  };
  const local = new Map(overrides.filter((o) => o.projectId === projectId).map((o) => [o.role, o]));
  const confirmed = confirmation?.receipt;
  if (confirmation?.source === overrides)
    local.set(confirmation.receipt.role, confirmation.receipt);
  const baseline = new Map(defaults.map((d) => [d.role, d.allowedActions]));
  const saved = (r: FactoryProjectRole) => local.get(r)?.allowedActions ?? baseline.get(r) ?? [];
  const pmRequestWarning = (roles: readonly FactoryProjectRole[]) => {
    const allowed = new Set(roles.flatMap(saved));
    if (!allowed.has("read_request"))
      return gt`This PM role lacks Read requests. Make sure another role grants it before the member submits work.`;
    const missing = (["steer", "approve"] as const).filter((action) => !allowed.has(action));
    if (missing.length === 0) return undefined;
    const permissions = missing.map((action) => labels[action]).join(", ");
    return gt`To start a request, this PM also needs ${{ permissions }}. Check Role Policies.`;
  };
  const current = saved(role);
  const selected = draft?.actions ?? current;
  const ready = FROZEN_ROLES.every((r) => baseline.has(r));
  const [hasLoaded, setHasLoaded] = useState(ready && !props.unavailable);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The permission choices mount after the initial route scroll.
  useEffect(() => {
    if (!ready || props.unavailable) return;
    if (hash === "factory-owner-role") ownerRole.current?.focus();
    if (hash === "factory-request-permissions")
      permissionPanel.current?.scrollIntoView({ block: "start" });
  }, [hash, ready, props.unavailable]);
  if (!hasLoaded && ready && !props.unavailable) setHasLoaded(true);
  if (!hasLoaded && props.unavailable) return null;
  const editable = ready && !props.unavailable && props.canManagePolicies && !!onSetProjectPolicy;
  const stale =
    draft && ALL_PROJECT_ACTIONS.some((a) => draft.base.includes(a) !== current.includes(a));
  const showStatus =
    status === "failed"
      ? !stale
      : status === "saved" &&
        confirmed?.role === role &&
        local.get(role)?.updatedAtMs === confirmed.updatedAtMs &&
        local.get(role)?.updatedBy === confirmed.updatedBy &&
        ALL_PROJECT_ACTIONS.every(
          (a) => confirmed.allowedActions.includes(a) === current.includes(a),
        );
  const changes = ALL_PROJECT_ACTIONS.filter((a) => selected.includes(a) !== current.includes(a));
  const dirty = changes.length > 0 || !!stale;
  const disableMembers = dirty || saving || !!props.unavailable;
  const update = (actions: readonly ProjectAccessAction[]) => {
    setStatus(undefined);
    setDraft(
      ALL_PROJECT_ACTIONS.some((a) => actions.includes(a) !== current.includes(a))
        ? { base: current, actions }
        : undefined,
    );
  };
  const save = async () => {
    if (!editable || !onSetProjectPolicy || saving || stale || !dirty) return;
    setSaving(true);
    setStatus(undefined);
    try {
      const receipt = await onSetProjectPolicy({
        projectId,
        role,
        expectedActions: current,
        allowedActions: [...selected],
      });
      if (
        !receipt ||
        receipt.projectId !== projectId ||
        receipt.role !== role ||
        ALL_PROJECT_ACTIONS.some((a) => receipt.allowedActions.includes(a) !== selected.includes(a))
      ) {
        setStatus("failed");
      } else {
        setReceipt({ source: overrides, receipt });
        setDraft(undefined);
        setStatus("saved");
      }
    } catch {
      setStatus("failed");
    }
    setSaving(false);
  };

  const panel = (
    <section
      data-testid="org-role-policy-panel"
      aria-label={gt`Project role policies`}
      className="space-y-3 rounded-lg border border-border bg-background p-3 text-xs text-foreground"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{gt`Project access`}</h3>
        <code
          data-testid="org-policy-project-badge"
          className="break-all rounded bg-muted px-2 py-1"
        >
          {props.projectName ?? projectId}
        </code>
      </header>
      {!ready ? (
        <p role="status">{gt`Waiting for project policies. Reopen the panel if they don’t load.`}</p>
      ) : (
        <>
          {environmentId && props.canManagePolicies && (
            <ManageProjectInvitations
              pmRequestWarning={pmRequestWarning(["pm"])}
              pmManagesIntake={saved("pm").includes("manage_intake")}
              rolePermissions={(r) =>
                saved(r)
                  .map((a) => labels[a])
                  .join(", ") || gt`None`
              }
              environmentId={environmentId}
              projectId={projectId}
              disabled={disableMembers}
              openForFirstTeammate={workingAlone}
            />
          )}
          <p className="text-muted-foreground">{gt`Roles add permissions together in this project. Removing a permission here affects everyone with this role. Another role may still grant it.`}</p>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={gt`Project roles`}>
            {FROZEN_ROLES.map((r) => (
              <Button
                key={r}
                size="compact"
                variant={r === role ? "default" : "outline"}
                aria-pressed={r === role}
                data-testid={`org-role-tab-${r}`}
                id={r === "owner" ? "factory-owner-role" : undefined}
                ref={r === "owner" ? ownerRole : undefined}
                disabled={saving || (dirty && r !== role)}
                onClick={() => {
                  setRole(r);
                  setStatus(undefined);
                }}
              >
                {r.replaceAll("_", " ")}
                <span
                  role="img"
                  aria-label={gt`Members: ${projectMembers.filter((m) => m.roles.includes(r)).length}`}
                >
                  <UsersIcon aria-hidden />
                  {projectMembers.filter((m) => m.roles.includes(r)).length}
                </span>
                {local.has(r) && (
                  <span data-testid={`org-role-override-badge-${r}`}>{gt`override`}</span>
                )}
              </Button>
            ))}
          </div>
          <div
            id="factory-request-permissions"
            ref={permissionPanel}
            className="space-y-2 rounded-md border border-border p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong>
                {role.replaceAll("_", " ")} ·{" "}
                {local.has(role) ? gt`Project override` : gt`Default permissions`}
              </strong>
              <span className="text-muted-foreground">
                {role === "owner"
                  ? gt`Core owner permissions are protected.`
                  : gt`Only owners can remove approval gates.`}
              </span>
            </div>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-1.5">
              {ALL_PROJECT_ACTIONS.map((action) => {
                const checked = selected.includes(action);
                const locked =
                  role === "owner"
                    ? action !== "manage_intake" &&
                      action !== "publish_preview" &&
                      action !== "open_pr"
                    : action === "remove_approval_gate";
                return (
                  <label
                    key={action}
                    data-testid={`org-role-action-${role}-${action}`}
                    className={`flex items-center gap-2 rounded border px-2 py-2 ${checked ? "border-success/40 bg-success/10" : "border-border text-muted-foreground"}`}
                  >
                    <input
                      type="checkbox"
                      data-testid={`org-role-checkbox-${role}-${action}`}
                      disabled={!editable || saving || locked || !!stale}
                      checked={checked}
                      onChange={() =>
                        update(
                          checked ? selected.filter((a) => a !== action) : [...selected, action],
                        )
                      }
                    />
                    {labels[action]}
                  </label>
                );
              })}
            </div>
            {stale ? (
              <p role="alert">{gt`The saved policy changed. Discard this draft and review the latest permissions.`}</p>
            ) : (
              dirty && (
                <p role="status">
                  {gt`Unsaved changes`} ·{" "}
                  {changes.map((a) => (selected.includes(a) ? "+ " : "− ") + labels[a]).join(", ")}
                </p>
              )
            )}
            {editable ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="compact"
                  variant="outline"
                  disabled={saving || !!stale}
                  onClick={() => update(baseline.get(role) ?? [])}
                >{gt`Copy defaults`}</Button>
                <Button
                  size="compact"
                  variant="ghost"
                  disabled={saving || !dirty}
                  onClick={() => update(current)}
                >{gt`Discard`}</Button>
                <Button
                  size="compact"
                  disabled={saving || !dirty || !!stale}
                  data-testid="org-role-save-override"
                  onClick={() => void save()}
                >
                  {saving ? gt`Saving…` : gt`Save project override`}
                </Button>
              </div>
            ) : (
              <p>
                {props.readOnlyConnection
                  ? gt`This is a read-only connection. Ask the administrator for permission to operate.`
                  : gt`Read only. A project owner or global operator can change policies.`}
              </p>
            )}
            {showStatus && (
              <p
                data-testid="org-role-status-message"
                role={status === "failed" ? "alert" : "status"}
              >
                {status === "failed"
                  ? gt`Save unconfirmed. Check project ownership and the connection before retrying. Your draft is still here.`
                  : gt`Project override saved. Check the refreshed permissions before making another change.`}
              </p>
            )}
          </div>
          {environmentId && (
            <RolePolicyPanelMembers
              pmRequestWarning={pmRequestWarning}
              environmentId={environmentId}
              projectId={projectId}
              role={role}
              onSelectRole={setRole}
              waitingForPolicy={dirty}
              canManage={!!props.canManagePolicies}
              onMembersChange={props.onMembersChange}
              showRoster={props.showRoster}
              reviewRequest={props.reviewRequest}
              disabled={disableMembers}
              actions={saved}
              labels={labels}
            />
          )}
        </>
      )}
    </section>
  );
  return <Activity mode={props.unavailable ? "hidden" : "visible"}>{panel}</Activity>;
}
