import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type {
  FactoryProjectRole,
  ProjectAccessAction,
  ProjectAccessCheck,
  ProjectMemberEntry,
  ProjectPrincipal,
} from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";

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
  readonly submitWork?: boolean;
  readonly expectedSubmitWork?: boolean | null;
  readonly expectedExpiresAtMs?: number | null;
  readonly becomeOwner?: boolean;
  readonly permanent?: true;
  /** Removes the member's other roles in the same transaction; requires expectedRoles. */
  readonly replaceRoles?: true;
  readonly expectedRoles?: readonly FactoryProjectRole[];
  readonly updatedAtMs?: number;
}

export interface RevokeProjectRoleInput {
  readonly projectId: ProjectId;
  readonly actorId: SteeringAuthorId;
  readonly role?: FactoryProjectRole;
  readonly expectedRoles?: readonly FactoryProjectRole[];
  readonly expectedExpiresAtMs?: number | null;
}

/**
 * C1-6 port: multi-PM project-scoped principals and access control.
 * Isolates requests, artifacts, snapshots, previews, and decisions across projects.
 */
export class ProjectRolePort extends Context.Service<
  ProjectRolePort,
  {
    /** An actor ID is not an authentication subject. */
    readonly principalByActorId?: (
      actorId: SteeringAuthorId,
    ) => Effect.Effect<Option.Option<ProjectPrincipal>, ProjectRoleError>;
    readonly resolveActor: (
      session: ProjectRoleSession,
    ) => Effect.Effect<Option.Option<ProjectPrincipal>, ProjectRoleError>;
    readonly canAccessProject: (
      check: ProjectAccessCheck,
    ) => Effect.Effect<boolean, ProjectRoleError>;
    readonly hasSubmissionGrant?: (
      actorId: SteeringAuthorId,
      projectId: ProjectId,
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
>()("t3/factory/roles/ProjectRolePort") {}
