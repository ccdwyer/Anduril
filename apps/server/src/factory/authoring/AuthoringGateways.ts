import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAuthoringError,
  type FactoryAuthoringExportDefinitionInput,
  type FactoryAuthoringExportDefinitionResult,
  type FactoryAuthoringGetDefinitionInput,
  type FactoryAuthoringGetDefinitionResult,
  type FactoryAuthoringListDefinitionsInput,
  type FactoryAuthoringListDefinitionsResult,
  type FactoryAuthoringListDraftsInput,
  type FactoryAuthoringListDraftsResult,
  type FactoryAuthoringListEditorRolesInput,
  type FactoryAuthoringListEditorRolesResult,
  type FactoryAuthoringListTrustedActionsInput,
  type FactoryAuthoringListTrustedActionsResult,
  type FactoryAuthoringPublishDraftInput,
  type FactoryAuthoringPublishDraftResult,
  type FactoryAuthoringRollbackVersionInput,
  type FactoryAuthoringRollbackVersionResult,
  type FactoryAuthoringRunDryRunInput,
  type FactoryAuthoringRunDryRunResult,
  type FactoryAuthoringSaveDraftInput,
  type FactoryAuthoringSaveDraftResult,
  type FactoryAuthoringValidateDefinitionInput,
  type FactoryAuthoringValidateDefinitionResult,
  type WorkflowDefId,
  type WorkflowExportFormat,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  FactoryTemplateError,
  type FactoryTemplatesCreateVersionInput,
  type FactoryTemplatesCreateVersionResult,
  type FactoryTemplatesGetVersionInput,
  type FactoryTemplatesGetVersionResult,
  type FactoryTemplatesListInput,
  type FactoryTemplatesListResult,
} from "@t3tools/contracts/factoryPromptTemplates";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";

export type DRpcSession = Pick<AuthenticatedSession, "scopes" | "subject">;

/** Single gateway for all Milestone D WS RPC methods, routed from `apps/server/src/ws.ts`. */
export class DRpcGateway extends Context.Service<
  DRpcGateway,
  {
    readonly listDefinitions: (
      input: FactoryAuthoringListDefinitionsInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryAuthoringListDefinitionsResult, FactoryAuthoringError>;
    readonly getDefinition: (
      input: FactoryAuthoringGetDefinitionInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryAuthoringGetDefinitionResult, FactoryAuthoringError>;
    readonly exportDefinition: (
      input: FactoryAuthoringExportDefinitionInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryAuthoringExportDefinitionResult, FactoryAuthoringError>;
    readonly listDrafts: (
      input: FactoryAuthoringListDraftsInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryAuthoringListDraftsResult, FactoryAuthoringError>;
    readonly saveDraft: (
      input: FactoryAuthoringSaveDraftInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryAuthoringSaveDraftResult, FactoryAuthoringError>;
    readonly validateDefinition: (
      input: FactoryAuthoringValidateDefinitionInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryAuthoringValidateDefinitionResult, FactoryAuthoringError>;
    readonly publishDraft: (
      input: FactoryAuthoringPublishDraftInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryAuthoringPublishDraftResult, FactoryAuthoringError>;
    readonly rollbackVersion: (
      input: FactoryAuthoringRollbackVersionInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryAuthoringRollbackVersionResult, FactoryAuthoringError>;
    readonly runDryRun: (
      input: FactoryAuthoringRunDryRunInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryAuthoringRunDryRunResult, FactoryAuthoringError>;
    readonly listTrustedActions: (
      input: FactoryAuthoringListTrustedActionsInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryAuthoringListTrustedActionsResult, FactoryAuthoringError>;
    readonly listEditorRoles: (
      input: FactoryAuthoringListEditorRolesInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryAuthoringListEditorRolesResult, FactoryAuthoringError>;

    readonly listTemplates: (
      input: FactoryTemplatesListInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryTemplatesListResult, FactoryTemplateError>;
    readonly getTemplateVersion: (
      input: FactoryTemplatesGetVersionInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryTemplatesGetVersionResult, FactoryTemplateError>;
    readonly createTemplateVersion: (
      input: FactoryTemplatesCreateVersionInput,
      session: DRpcSession,
    ) => Effect.Effect<FactoryTemplatesCreateVersionResult, FactoryTemplateError>;
  }
>()("t3/factory/authoring/AuthoringGateways/DRpcGateway") {}

export interface DHttpExportInput {
  readonly workflowId: WorkflowDefId;
  readonly version: number;
  readonly projectId: ProjectId | null;
  readonly format: WorkflowExportFormat;
  readonly session: DRpcSession;
}

export type DHttpExportResult =
  | {
      readonly _tag: "Ok";
      readonly contentType: string;
      readonly content: string;
      readonly filename: string;
      readonly canonicalSha256: Sha256Hex;
    }
  | {
      readonly _tag: "Error";
      readonly status: number;
      readonly code: string;
      readonly message: string;
    };

/**
 * Single HTTP gateway for Milestone D admin-gated workflow export route
 * `GET /api/factory/authoring/workflows/:workflowId/versions/:version/export`.
 */
export class DHttpGateway extends Context.Service<
  DHttpGateway,
  {
    readonly exportWorkflowVersion: (input: DHttpExportInput) => Effect.Effect<DHttpExportResult>;
  }
>()("t3/factory/authoring/AuthoringGateways/DHttpGateway") {}

const unimplementedAuthoring = (method: string) =>
  Effect.fail(
    new FactoryAuthoringError({
      reason: "unimplemented",
      message: `${method} is not wired yet (D Wave 0 stub).`,
    }),
  );

const unimplementedTemplate = (method: string) =>
  Effect.fail(
    new FactoryTemplateError({
      reason: "unimplemented",
      message: `${method} is not wired yet (D Wave 0 stub).`,
    }),
  );

/** Wave 0 stub layer; replaced in D Wave 2 with live Builder 1 + Builder 2 RPC implementations. */
export const layerRpcStub = Layer.succeed(
  DRpcGateway,
  DRpcGateway.of({
    listDefinitions: Effect.fn("DRpcGateway.listDefinitions")(() =>
      unimplementedAuthoring("factory.authoring.listDefinitions"),
    ),
    getDefinition: Effect.fn("DRpcGateway.getDefinition")(() =>
      unimplementedAuthoring("factory.authoring.getDefinition"),
    ),
    exportDefinition: Effect.fn("DRpcGateway.exportDefinition")(() =>
      unimplementedAuthoring("factory.authoring.exportDefinition"),
    ),
    listDrafts: Effect.fn("DRpcGateway.listDrafts")(() =>
      unimplementedAuthoring("factory.authoring.listDrafts"),
    ),
    saveDraft: Effect.fn("DRpcGateway.saveDraft")(() =>
      unimplementedAuthoring("factory.authoring.saveDraft"),
    ),
    validateDefinition: Effect.fn("DRpcGateway.validateDefinition")(() =>
      unimplementedAuthoring("factory.authoring.validateDefinition"),
    ),
    publishDraft: Effect.fn("DRpcGateway.publishDraft")(() =>
      unimplementedAuthoring("factory.authoring.publishDraft"),
    ),
    rollbackVersion: Effect.fn("DRpcGateway.rollbackVersion")(() =>
      unimplementedAuthoring("factory.authoring.rollbackVersion"),
    ),
    runDryRun: Effect.fn("DRpcGateway.runDryRun")(() =>
      unimplementedAuthoring("factory.authoring.runDryRun"),
    ),
    listTrustedActions: Effect.fn("DRpcGateway.listTrustedActions")(() =>
      unimplementedAuthoring("factory.authoring.listTrustedActions"),
    ),
    listEditorRoles: Effect.fn("DRpcGateway.listEditorRoles")(() =>
      unimplementedAuthoring("factory.authoring.listEditorRoles"),
    ),
    listTemplates: Effect.fn("DRpcGateway.listTemplates")(() =>
      unimplementedTemplate("factory.templates.listTemplates"),
    ),
    getTemplateVersion: Effect.fn("DRpcGateway.getTemplateVersion")(() =>
      unimplementedTemplate("factory.templates.getTemplateVersion"),
    ),
    createTemplateVersion: Effect.fn("DRpcGateway.createTemplateVersion")(() =>
      unimplementedTemplate("factory.templates.createTemplateVersion"),
    ),
  }),
);

/** Wave 0 HTTP stub layer; replaced in D Wave 2 with live admin-gated export handler (`D-1`/`D-10`). */
export const layerHttpStub = Layer.succeed(
  DHttpGateway,
  DHttpGateway.of({
    exportWorkflowVersion: Effect.fn("DHttpGateway.exportWorkflowVersion")(() =>
      Effect.succeed({
        _tag: "Error" as const,
        status: 501,
        code: "unimplemented",
        message:
          "GET /api/factory/authoring/workflows/:workflowId/versions/:version/export is not wired yet (D Wave 0 stub).",
      }),
    ),
  }),
);
