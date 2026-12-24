import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { type FactoryProjectRole, meetsGateRole } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId, SteeringDecisionCard } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ProjectRolePort } from "./ProjectRolePort.ts";

export { meetsGateRole, STRICT_ROLE_STRENGTH } from "@t3tools/contracts/factoryRoles";

export const hasGateRole = Effect.fn("Factory.hasGateRole")(function* (
  roles: ProjectRolePort["Service"],
  projectId: ProjectId,
  actor: SteeringAuthorId,
  required: FactoryProjectRole,
) {
  if (roles.principalByActorId) {
    const principal = yield* roles.principalByActorId(actor);
    return (
      Option.isSome(principal) &&
      principal.value.actorId === actor &&
      (principal.value.globalOperator ||
        meetsGateRole(principal.value.rolesByProject[projectId] ?? [], required))
    );
  }
  const members = yield* roles.listProjectMembers(projectId);
  return members.some((m) => m.actorId === actor && meetsGateRole(m.roles, required));
});

// Older cards used "factory" in place of the request's project.
export const approvalProject = Effect.fn("Factory.approvalProject")(function* (
  roles: ProjectRolePort["Service"],
  card: SteeringDecisionCard,
  actor: SteeringAuthorId,
) {
  const bound = yield* roles.getProjectForRequest(card.requestId);
  if (Option.isSome(bound) && card.projectId !== "factory" && bound.value !== card.projectId)
    return null;
  const projectId = Option.getOrElse(bound, () => ProjectId.make(card.projectId));
  const allowed = yield* Option.isSome(bound) || card.projectId === "factory"
    ? roles.canAccessRequest(actor, card.requestId, "approve")
    : roles.canAccessProject({ actorId: actor, projectId, action: "approve" });
  return allowed ? projectId : null;
});
