import { useEnvironmentQuery } from "../../state/query";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { factoryIntakeEnvironment } from "../intake/intakeRpc";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";

/**
 * Whether an empty planning chat has no request yet. The ordinary chat box there would start an
 * agent straight in the project folder, so only the request box is offered. An answer that is
 * still loading counts as no request, so the chat box does not flash; a failed one does not.
 */
export function useNewRequestPage(
  chat: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly lineage: { readonly rootThreadId: FactoryRequestId };
  } | null,
): boolean {
  const access = useEnvironmentQuery(
    chat && factoryRolesEnvironment.whoami({ environmentId: chat.environmentId, input: {} }),
  );
  const principal = access.error ? null : access.data?.principal;
  const roles = (chat && principal?.rolesByProject[chat.projectId]) ?? [];
  const canPlan = roles.includes("owner") || roles.includes("pm");
  const requestId = chat?.lineage.rootThreadId;
  const board = useEnvironmentQuery(
    chat && requestId && principal && canPlan
      ? factoryIntakeEnvironment.listWorkItems({
          environmentId: chat.environmentId,
          input: {
            projectId: chat.projectId,
            requestId,
            includeOperations: true,
            controlsFor: principal.actorId,
          },
        })
      : null,
  );
  if (!chat || access.error || (principal && !canPlan)) return false;
  if (!board.data) return !board.error;
  return !board.data.workItems.some((item) => item.requestId === requestId);
}
