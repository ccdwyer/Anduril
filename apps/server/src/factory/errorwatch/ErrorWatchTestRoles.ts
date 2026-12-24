import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  ProjectRoleError,
  ProjectRolePort,
  type ProjectRoleSession,
} from "../roles/ProjectRolePort.ts";

/**
 * Test-only role store. A principal is found by the session object it was issued with, never by
 * its subject, so a session that only borrows a subject resolves to nobody.
 */
export const makeTestRoles = () => {
  const principals = new Map<
    ProjectRoleSession,
    { actorId: string; roles: Record<string, FactoryProjectRole[]> }
  >();
  const sign = (
    subject: string,
    actorId: string,
    roles: Record<string, FactoryProjectRole[]>,
  ): ProjectRoleSession => {
    const session: ProjectRoleSession = { subject, scopes: [] as never };
    principals.set(session, { actorId, roles });
    return session;
  };
  const unsigned = (subject: string): ProjectRoleSession => ({ subject, scopes: [] as never });
  const failing = new Map<ProjectRoleSession, ProjectRoleError["reason"]>();
  /** A session the role store itself rejects, as member identity does for a paired device. */
  const rejected = (subject: string, reason: ProjectRoleError["reason"]): ProjectRoleSession => {
    const session = unsigned(subject);
    failing.set(session, reason);
    return session;
  };
  /** Changes a signed-in member's roles, as an owner demoting them would. */
  const setRoles = (session: ProjectRoleSession, roles: Record<string, FactoryProjectRole[]>) => {
    const found = principals.get(session);
    if (found !== undefined) principals.set(session, { ...found, roles });
  };
  const service = {
    resolveActor: (session: ProjectRoleSession) =>
      Effect.suspend(() => {
        const reason = failing.get(session);
        if (reason !== undefined) {
          return Effect.fail(new ProjectRoleError({ reason, message: "Role store refused." }));
        }
        const found = principals.get(session);
        return Effect.succeed(
          found === undefined
            ? Option.none()
            : Option.some({
                actorId: SteeringAuthorId.make(found.actorId),
                displayName: found.actorId,
                rolesByProject: found.roles as Record<ProjectId, FactoryProjectRole[]>,
                globalOperator: false,
              }),
        );
      }),
    // Delivery's own request check; error watch's owner check is what these tests exercise.
    canAccessProject: () => Effect.succeed(true),
    canAccessRequest: () => Effect.succeed(true),
  } as unknown as ProjectRolePort["Service"];
  return { sign, unsigned, rejected, setRoles, layer: Layer.succeed(ProjectRolePort, service) };
};
