import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import { useEffect } from "react";

const memberKey = (environmentId: EnvironmentId, projectId: ProjectId, actorId: string) =>
  `factory-member:${JSON.stringify([environmentId, projectId, actorId])}`;

/** True once this tab has seen the principal hold a role in the project and then lose it. */
export function useFactoryAccessRemoved(
  environmentId: EnvironmentId | undefined,
  projectId: ProjectId | undefined,
  principal: ProjectPrincipal | null | undefined,
): boolean {
  const key =
    environmentId && projectId && principal?.actorId
      ? memberKey(environmentId, projectId, principal.actorId)
      : null;
  const member =
    !!principal?.globalOperator || (!!projectId && !!principal?.rolesByProject[projectId]?.length);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Remembers membership in sessionStorage so a later removal can be explained on this tab, even after navigating or reloading.
  useEffect(() => {
    if (key && member) sessionStorage.setItem(key, "1");
  }, [key, member]);
  return !!key && !member && sessionStorage.getItem(key) === "1";
}
