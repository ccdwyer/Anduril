import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryProjectRole, ProjectPrincipal } from "@t3tools/contracts/factoryRoles";

import { useEnvironmentQuery } from "../state/query";
import { factoryRolesEnvironment } from "./fleet/fleetRpc";

function extractProjectRolesFromPrincipal(
  principal: ProjectPrincipal | null | undefined,
  projectId: ProjectId,
  forAuthoring: boolean,
): ReadonlyArray<FactoryProjectRole> {
  if (!principal) return [];
  const projectRoles = principal.rolesByProject[projectId] ?? [];
  if (principal.globalOperator) {
    // Global operators can author and remove gates even with a narrower local role.
    if (forAuthoring) return ["owner", "operator"];
    return projectRoles.length > 0 ? projectRoles : ["owner", "operator"];
  }
  return projectRoles;
}

/**
 * R2-S4-02: Resolves the caller's project roles via `factory.roles.whoami` when a slot is mounted
 * without an explicit `actorRoles` prop (e.g. from `ChatView`).
 */
export function useResolvedFactoryProjectRoles(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly forAuthoring?: boolean;
}): ReadonlyArray<FactoryProjectRole> {
  const { environmentId, projectId } = input;
  const whoamiQuery = useEnvironmentQuery(
    factoryRolesEnvironment.whoami({
      environmentId,
      input: {},
    }),
  );
  return extractProjectRolesFromPrincipal(
    whoamiQuery.data?.principal,
    projectId,
    input.forAuthoring === true,
  );
}
