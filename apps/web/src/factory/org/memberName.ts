import type { FactoryProjectRole, ProjectMemberEntry } from "@t3tools/contracts";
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
