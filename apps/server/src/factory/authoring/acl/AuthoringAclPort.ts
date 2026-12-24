import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EditorRoleSummary, FactoryAuthoringError } from "@t3tools/contracts/factoryAuthoring";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { DRpcSession } from "../AuthoringGateways.ts";

export interface CallerEditorAccess {
  readonly actorId: SteeringAuthorId | null;
  readonly roles: ReadonlyArray<FactoryProjectRole>;
  readonly canViewEditor: boolean;
  readonly canAuthorWorkflow: boolean;
  readonly canPublishWorkflow: boolean;
  readonly canRemoveApprovalGate: boolean;
  readonly canEditPromptTemplates: boolean;
}

/**
 * D-6 / D-10 port: server-side admin RBAC guard for workflow authoring, publishing, approval-gate
 * removal, and prompt-template mutations. Refuses PM-role callers with `authoring_forbidden`.
 */
export class AuthoringAclPort extends Context.Service<
  AuthoringAclPort,
  {
    readonly assertCanAuthor: (
      session: DRpcSession,
      projectId: ProjectId,
    ) => Effect.Effect<SteeringAuthorId, FactoryAuthoringError>;
    readonly assertCanPublish: (
      session: DRpcSession,
      projectId: ProjectId,
    ) => Effect.Effect<SteeringAuthorId, FactoryAuthoringError>;
    readonly assertCanRemoveApprovalGate: (
      session: DRpcSession,
      projectId: ProjectId,
    ) => Effect.Effect<SteeringAuthorId, FactoryAuthoringError>;
    readonly assertCanEditTemplates: (
      session: DRpcSession,
      projectId: ProjectId,
    ) => Effect.Effect<SteeringAuthorId, FactoryAuthoringError>;
    readonly getCallerEditorAccess: (
      session: DRpcSession,
      projectId?: ProjectId,
    ) => Effect.Effect<CallerEditorAccess, FactoryAuthoringError>;
    readonly listEditorRoleSummaries: () => Effect.Effect<
      ReadonlyArray<EditorRoleSummary>,
      FactoryAuthoringError
    >;
  }
>()("t3/factory/authoring/acl/AuthoringAclPort") {}
