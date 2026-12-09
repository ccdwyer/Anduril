import type {
  FactoryProjectRole,
  FactoryRequestId,
  ProjectAccessAction,
  ProjectAccessCheck,
  ProjectId,
  ProjectMemberEntry,
  ProjectPrincipal,
  SteeringAuthorId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { AuthenticatedSession } from "../../../auth/EnvironmentAuth.ts";

export class ProjectRoleError extends Schema.TaggedError<ProjectRoleError>()("ProjectRoleError", {
  reason: Schema.Literals([
    "not_found",
    "not_permitted",
    "owner_required",
    "invalid_input",
    "store",
  ]),
  message: Schema.String,
}) {}

export type ProjectRoleSession = Pick<AuthenticatedSession, "scopes" | "subject">;

export interface SetProjectRoleInput {
  readonly projectId: ProjectId;
  readonly actorId: SteeringAuthorId;
  readonly displayName?: string;
  readonly role: FactoryProjectRole;
  readonly updatedAtMs?: number;
}

export interface RevokeProjectRoleInput {
  readonly projectId: ProjectId;
  readonly actorId: SteeringAuthorId;
  readonly role?: FactoryProjectRole;
}

/**
 * C1-6 port: multi-PM project-scoped principals and access control.
 * Isolates requests, artifacts, snapshots, previews, and decisions across projects.
 */
export class ProjectRolePort extends Context.Service<
  ProjectRolePort,
  {
    readonly resolveActor: (
      session: ProjectRoleSession,
    ) => Effect.Effect<Option.Option<ProjectPrincipal>, ProjectRoleError>;
    readonly canAccessProject: (
      check: ProjectAccessCheck,
    ) => Effect.Effect<boolean, ProjectRoleError>;
    readonly canAccessRequest: (
      actorId: SteeringAuthorId,
      requestId: FactoryRequestId,
      action: ProjectAccessAction,
    ) => Effect.Effect<boolean, ProjectRoleError>;
    readonly listVisibleRequestIds: (
      actorId: SteeringAuthorId,
      candidateRequestIds?: ReadonlyArray<FactoryRequestId>,
    ) => Effect.Effect<ReadonlyArray<FactoryRequestId>, ProjectRoleError>;
    readonly bindRequestProject: (
      requestId: FactoryRequestId,
      projectId: ProjectId,
    ) => Effect.Effect<void, ProjectRoleError>;
    readonly getProjectForRequest: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<Option.Option<ProjectId>, ProjectRoleError>;
    readonly listProjectMembers: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<ProjectMemberEntry>, ProjectRoleError>;
    readonly setRole: (
      input: SetProjectRoleInput,
    ) => Effect.Effect<ProjectMemberEntry, ProjectRoleError>;
    readonly revokeRole: (input: RevokeProjectRoleInput) => Effect.Effect<
      {
        readonly revoked: boolean;
        readonly remainingRoles: ReadonlyArray<FactoryProjectRole>;
      },
      ProjectRoleError
    >;
  }
>()("t3/factory/c1/ports/ProjectRolePort") {}
