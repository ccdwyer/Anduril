import type { FactoryNeedsYouRole } from "@t3tools/contracts/factoryInbox";
import type { FactoryProjectRole, ProjectMemberEntry } from "@t3tools/contracts/factoryRoles";
import type { useGT } from "gt-react";

interface Member {
  actorId: string | null;
  displayName: string | null;
  roles?: readonly string[];
}

export function memberDisplayName(member: Member) {
  const name = member.displayName?.trim();
  return name && name !== member.actorId ? name : undefined;
}

export function memberName(member: Member, gt: ReturnType<typeof useGT>) {
  const name = memberDisplayName(member);
  if (name) return name;
  if (member.roles?.includes("owner")) return gt`Project owner`;
  if (member.roles?.includes("operator")) return gt`Operator`;
  return gt`Account`;
}

/** The name, then the account ID unless the name already spells it. */
export function memberNameWithId(
  member: Member & { actorId: string },
  gt: ReturnType<typeof useGT>,
) {
  const name = memberName(member, gt);
  return name.toLowerCase() === member.actorId.toLowerCase() ? name : `${name} (${member.actorId})`;
}

export function memberRoleLabel(
  member: Pick<ProjectMemberEntry, "expiresAtMsByRole">,
  role: FactoryProjectRole,
  gt: ReturnType<typeof useGT>,
) {
  const end = member.expiresAtMsByRole?.[role];
  return end === undefined
    ? role
    : gt`${{ role }} · Access ends ${{ time: new Date(end).toLocaleString() }}.`;
}

/** One wording for who acts next, on the Board and in Needs you. */
export function waitingOnRole(
  role: FactoryNeedsYouRole | FactoryProjectRole | undefined,
  gt: ReturnType<typeof useGT>,
) {
  switch (role) {
    case "project_owner":
    case "owner":
      return gt`Waiting on a project owner`;
    case "operator":
      return gt`Waiting on an operator`;
    case "server_administrator":
      return gt`Waiting on a server administrator`;
    case "project_manager":
    case "pm":
      return gt`Waiting on a project manager`;
    case "developer":
      return gt`Waiting on a developer`;
    case "workflow_admin":
      return gt`Waiting on a workflow admin`;
    case "gate_approver":
    case "approver":
      return gt`Waiting on an approver`;
    case "assignee":
      return gt`Waiting on the assignee`;
    case "requester":
      return gt`Waiting on the requester`;
    case undefined:
      return gt`Nobody is assigned`;
  }
}

/** A person by name, or by role when the project roster has no name for them. */
export function waitingOnMember(
  member: Member | undefined,
  role: FactoryNeedsYouRole | undefined,
  gt: ReturnType<typeof useGT>,
) {
  const name = member && memberDisplayName(member);
  if (name) return gt`Waiting on ${{ name }}`;
  if (member?.roles?.includes("owner")) return waitingOnRole("owner", gt);
  if (member?.roles?.includes("operator")) return waitingOnRole("operator", gt);
  return role ? waitingOnRole(role, gt) : gt`Waiting on another person`;
}
