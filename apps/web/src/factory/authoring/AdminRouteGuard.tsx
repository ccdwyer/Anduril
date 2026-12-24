import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import type { ReactNode } from "react";

const AUTHORING_ADMIN_ROLES: ReadonlySet<FactoryProjectRole> = new Set([
  "workflow_admin",
  "operator",
  "owner",
]);

/**
 * D-10: Returns true ONLY when the caller holds an explicit admin authoring role
 * (`workflow_admin`, `operator`, or `owner`). Returns false for `pm`, `developer`,
 * `gate_approver`, empty, or undefined role sets so PM views never render authoring UI.
 */
export function isWorkflowAuthoringAdmin(
  roles: ReadonlyArray<FactoryProjectRole> | undefined,
): boolean {
  if (!roles || roles.length === 0) return false;
  return roles.some((role) => AUTHORING_ADMIN_ROLES.has(role));
}

/**
 * D-6: Only project `owner` holds `remove_approval_gate` permission by default.
 * Server-side `AuthoringAccessGuard` enforces this authoritatively on save/publish.
 */
export function canRemoveApprovalGates(
  roles: ReadonlyArray<FactoryProjectRole> | undefined,
): boolean {
  if (!roles || roles.length === 0) return false;
  return roles.includes("owner");
}

export interface AdminRouteGuardProps {
  /** Project roles assigned to the active actor. */
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  /**
   * Optional server-authoritative `callerCanViewEditor` flag from `factory.authoring.listEditorRoles`.
   * When explicitly `false`, authoring UI is always hidden even if local props were stale.
   */
  readonly serverCanViewEditor?: boolean;
  readonly children: ReactNode;
}

/**
 * D-10 Admin/PM Separation Guard:
 * Renders authoring entry and canvas controls ONLY for admin roles (`workflow_admin`, `operator`,
 * `owner`) and completely hides all authoring UI from `pm`, `developer`, and `gate_approver` views.
 */
export function AdminRouteGuard(props: AdminRouteGuardProps) {
  const { actorRoles, serverCanViewEditor, children } = props;

  if (serverCanViewEditor === false) {
    return null;
  }

  const allowedByRoles =
    actorRoles !== undefined ? isWorkflowAuthoringAdmin(actorRoles) : serverCanViewEditor === true;

  if (!allowedByRoles) {
    return null;
  }

  return <div data-testid="factory-admin-route-guard">{children}</div>;
}
