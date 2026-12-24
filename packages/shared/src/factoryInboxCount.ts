import type { ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { part, plural, type GT } from "gt-i18n";
import type { Row } from "./factoryInbox.ts";

export function personalWait(
  wait: Pick<Row["needsYou"], "owner" | "role" | "deciders">,
  principal: Pick<ProjectPrincipal, "actorId" | "globalOperator" | "rolesByProject">,
  project: Row["item"]["projectId"],
) {
  if (needsUpdate(wait) || needsUpdate(principal)) return true;
  const { owner, deciders, role } = wait;
  if (deciders) return deciders.includes(principal.actorId) || principal.globalOperator;
  if (owner) return owner === principal.actorId;
  const roles = principal.rolesByProject[project] ?? [];
  if (principal.globalOperator) return true;
  switch (role) {
    case "operator":
      return roles.includes("operator") || roles.includes("owner");
    case "project_manager":
      return roles.includes("pm") || roles.includes("owner");
    case "approver":
      return roles.includes("gate_approver") || roles.includes("owner");
    case "server_administrator":
      return false;
    default:
      return roles.includes("owner");
  }
}

/**
 * Requests that wait for this person. An operator could act for anyone, but isn't asked to, and a
 * wait this app can't read is no reason to call somebody.
 */
export const requestsWaitingFor = (rows: readonly Row[], principal: ProjectPrincipal) =>
  needsUpdate(principal)
    ? []
    : rows.flatMap(({ item, operation, needsYou }) => {
        const requestId = operation?.requestId ?? item.requestId;
        return requestId &&
          !needsUpdate(needsYou) &&
          personalWait(needsYou, { ...principal, globalOperator: false }, item.projectId)
          ? [requestId]
          : [];
      });

export type InboxTotal = { count: number; partial: boolean };

export function inboxCount(total: InboxTotal | null, gt: GT) {
  if (!total?.count) return null;
  const { count, partial } = total;
  const label = partial
    ? gt`${plural({ count }, { one: part`At least ${{ count }} request needs you`, other: part`At least ${{ count }} requests need you` })}`
    : gt`${plural({ count }, { one: part`${{ count }} request needs you`, other: part`${{ count }} requests need you` })}`;
  return { text: count > 99 ? "99+" : partial ? `${count}+` : String(count), label };
}

// Only phone response decoders add this marker. Keep it enumerable through atom equality and spreads.
export function updateDetail(value: unknown) {
  return value &&
    typeof value === "object" &&
    "factoryUpdateRequired" in value &&
    typeof value.factoryUpdateRequired === "string"
    ? value.factoryUpdateRequired
    : undefined;
}

export const needsUpdate = (value: unknown) => updateDetail(value) !== undefined;
