import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { useEffect, useReducer } from "react";

const rolesKey = (environmentId: EnvironmentId, projectId: ProjectId, actorId: string) =>
  `factory-roles:${JSON.stringify([environmentId, projectId, actorId])}`;

/** The principal's new project roles when they changed since this tab last acknowledged them. */
export function useFactoryRoleChange(
  environmentId: EnvironmentId | undefined,
  projectId: ProjectId | undefined,
  principal: ProjectPrincipal | null | undefined,
) {
  const [, acknowledged] = useReducer((n: number) => n + 1, 0);
  const key =
    environmentId && projectId && principal?.actorId
      ? rolesKey(environmentId, projectId, principal.actorId)
      : null;
  const roles = projectId
    ? [...(principal?.rolesByProject[projectId] ?? [])].sort().join(", ")
    : "";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Records the first roles this tab sees in sessionStorage so a later change can be announced once.
  useEffect(() => {
    if (key && roles && sessionStorage.getItem(key) === null) sessionStorage.setItem(key, roles);
  }, [key, roles]);
  const seen = key ? sessionStorage.getItem(key) : null;
  return {
    changedTo: key && roles && seen !== null && seen !== roles ? roles : null,
    dismiss: () => {
      if (key) sessionStorage.setItem(key, roles);
      acknowledged();
    },
  };
}
