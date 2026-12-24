import {
  type DryRunTarget,
  FactoryAuthoringError,
  type PublishedWorkflowRecord,
  type WorkflowDefinitionV1,
} from "@t3tools/contracts/factoryAuthoring";
import { FactoryTemplateError } from "@t3tools/contracts/factoryPromptTemplates";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { AuthoringAclPort } from "./AuthoringAclPort.ts";
import { DRpcGateway } from "../AuthoringGateways.ts";
import { DryRunSandboxPort } from "../sandbox/DryRunSandboxPort.ts";
import { PromptTemplateStorePort } from "../templates/PromptTemplateStorePort.ts";
import { TrustedActionRegistryPort } from "../registry/TrustedActionRegistryPort.ts";
import { WorkflowDefinitionStorePort } from "../registry/WorkflowDefinitionStorePort.ts";
import { WorkflowValidatorPort } from "../validator/WorkflowValidatorPort.ts";
import { actorPermissionsFromAccess, PublishController } from "../registry/PublishController.ts";

const mapAclToTemplateError = (error: FactoryAuthoringError): FactoryTemplateError =>
  new FactoryTemplateError({
    reason: error.reason === "store" ? "store" : "authoring_forbidden",
    message: error.message,
  });

/**
 * Live Milestone D WS RPC gateway implementing all 14 `FACTORY_AUTHORING_WS_METHODS` +
 * `FACTORY_TEMPLATE_WS_METHODS`. Enforces server-side admin RBAC on every authoring/template
 * endpoint and delegates static validation and sandboxed dry runs to Wave 0
 * `WorkflowValidatorPort` and `DryRunSandboxPort`.
 */
const make = Effect.gen(function* () {
  const acl = yield* AuthoringAclPort;
  const definitionStore = yield* WorkflowDefinitionStorePort;
  const publishController = yield* PublishController;
  const templateStore = yield* PromptTemplateStorePort;
  const trustedActions = yield* TrustedActionRegistryPort;
  const validator = yield* WorkflowValidatorPort;
  const dryRunSandbox = yield* DryRunSandboxPort;

  const listDefinitions: DRpcGateway["Service"]["listDefinitions"] = Effect.fn(
    "AuthoringRpc.listDefinitions",
  )(function* (input, session) {
    yield* acl.assertCanAuthor(session, input.projectId);
    const definitions = yield* definitionStore.listDefinitions(input.projectId);
    return { definitions: [...definitions] };
  });

  const getDefinition: DRpcGateway["Service"]["getDefinition"] = Effect.fn(
    "AuthoringRpc.getDefinition",
  )(function* (input, session) {
    yield* acl.assertCanAuthor(session, input.projectId);
    const recordOpt =
      input.version !== undefined
        ? yield* definitionStore.getVersion(input.projectId, input.workflowId, input.version)
        : yield* definitionStore.getPublished(input.projectId, input.workflowId);
    if (Option.isNone(recordOpt)) {
      return yield* new FactoryAuthoringError({
        reason: "not_found",
        message: `Workflow ${input.workflowId}${input.version !== undefined ? `@${input.version}` : ""} not found in project ${input.projectId}.`,
      });
    }
    return { record: recordOpt.value };
  });

  const exportDefinition: DRpcGateway["Service"]["exportDefinition"] = Effect.fn(
    "AuthoringRpc.exportDefinition",
  )(function* (input, session) {
    yield* acl.assertCanAuthor(session, input.projectId);
    return yield* definitionStore.exportCanonical({
      projectId: input.projectId,
      workflowId: input.workflowId,
      version: input.version,
      format: input.format ?? "json",
    });
  });

  const listDrafts: DRpcGateway["Service"]["listDrafts"] = Effect.fn("AuthoringRpc.listDrafts")(
    function* (input, session) {
      yield* acl.assertCanAuthor(session, input.projectId);
      const drafts = yield* definitionStore.listDrafts(input.projectId, input.workflowId);
      return { drafts: [...drafts] };
    },
  );

  const saveDraft: DRpcGateway["Service"]["saveDraft"] = Effect.fn("AuthoringRpc.saveDraft")(
    function* (input, session) {
      const draft = yield* publishController.saveDraft(input, session);
      return { draft };
    },
  );

  const validateDefinition: DRpcGateway["Service"]["validateDefinition"] = Effect.fn(
    "AuthoringRpc.validateDefinition",
  )(function* (input, session) {
    yield* acl.assertCanAuthor(session, input.projectId);
    if (input.definition.projectId !== input.projectId) {
      return yield* new FactoryAuthoringError({
        reason: "invalid_input",
        message: "The workflow definition belongs to a different project.",
      });
    }
    const access = yield* acl.getCallerEditorAccess(session, input.projectId);
    const baseOpt =
      input.baseVersion !== undefined && input.baseVersion > 0
        ? yield* definitionStore.getVersion(
            input.projectId,
            input.definition.workflowId,
            input.baseVersion,
          )
        : Option.none<PublishedWorkflowRecord>();
    const result = yield* validator.validate({
      definition: input.definition,
      actorPermissions: actorPermissionsFromAccess(access),
      baseDefinition: Option.isSome(baseOpt) ? baseOpt.value.definition : null,
    });
    return { result };
  });

  const publishDraft: DRpcGateway["Service"]["publishDraft"] = Effect.fn(
    "AuthoringRpc.publishDraft",
  )(function* (input, session) {
    yield* acl.assertCanPublish(session, input.projectId);
    const review = yield* dryRunSandbox.getDraftReview(input.projectId, input.reviewedDryRunId);
    if (
      !review ||
      review.dryRunId !== input.reviewedDryRunId ||
      review.status !== "passed" ||
      !review.sandboxIsolationVerified ||
      review.draftOrVersion.kind !== "draft" ||
      review.draftOrVersion.draftId !== input.draftId ||
      review.draftOrVersion.draftRevision !== (input.expectedDraftRevision ?? 1) ||
      review.canonicalSha256 !== input.expectedCanonicalSha256
    )
      return yield* new FactoryAuthoringError({
        reason: "draft_conflict",
        message:
          "Run the current saved draft in the sandbox and review the passing result before publishing.",
      });
    const published = yield* publishController.publishDraft(input, session);
    return { published };
  });

  const rollbackVersion: DRpcGateway["Service"]["rollbackVersion"] = Effect.fn(
    "AuthoringRpc.rollbackVersion",
  )(function* (input, session) {
    return yield* publishController.rollbackVersion(input, session);
  });

  const runDryRun: DRpcGateway["Service"]["runDryRun"] = Effect.fn("AuthoringRpc.runDryRun")(
    function* (input, session) {
      yield* acl.assertCanAuthor(session, input.projectId);
      if (input.draftId !== undefined && input.version !== undefined) {
        return yield* new FactoryAuthoringError({
          reason: "invalid_input",
          message: "Specify either draftId or version for runDryRun, not both.",
        });
      }

      let definition: WorkflowDefinitionV1;
      let draftOrVersion: DryRunTarget;

      if (input.draftId !== undefined) {
        const draftOpt = yield* definitionStore.getDraft(input.projectId, input.draftId);
        if (Option.isNone(draftOpt)) {
          return yield* new FactoryAuthoringError({
            reason: "not_found",
            message: `Draft ${input.draftId} not found in project ${input.projectId}.`,
          });
        }
        if (draftOpt.value.workflowId !== input.workflowId) {
          return yield* new FactoryAuthoringError({
            reason: "invalid_input",
            message: `Draft ${input.draftId} belongs to workflow ${draftOpt.value.workflowId}, not ${input.workflowId}.`,
          });
        }
        if (
          input.expectedDraftRevision !== undefined &&
          input.expectedDraftRevision !== draftOpt.value.draftRevision
        ) {
          return yield* new FactoryAuthoringError({
            reason: "draft_conflict",
            message: "The draft changed before the dry run. Reload the latest revision.",
          });
        }
        if (draftOpt.value.definition.version !== draftOpt.value.baseVersion + 1) {
          return yield* new FactoryAuthoringError({
            reason: "draft_conflict",
            message:
              "Save this draft again to assign its publication version before running the sandbox.",
          });
        }
        definition = draftOpt.value.definition;
        draftOrVersion = {
          kind: "draft",
          draftId: input.draftId,
          draftRevision: draftOpt.value.draftRevision,
        };
      } else {
        const recordOpt =
          input.version !== undefined
            ? yield* definitionStore.getVersion(input.projectId, input.workflowId, input.version)
            : yield* definitionStore.getPublished(input.projectId, input.workflowId);
        if (Option.isNone(recordOpt)) {
          return yield* new FactoryAuthoringError({
            reason: "not_found",
            message: `Published workflow ${input.workflowId}${input.version !== undefined ? `@${input.version}` : ""} not found in project ${input.projectId}.`,
          });
        }
        definition = recordOpt.value.definition;
        draftOrVersion = { kind: "version", version: recordOpt.value.definition.version };
      }

      const report = yield* dryRunSandbox.executeDryRun({
        definition,
        draftOrVersion,
        sampleInput: input.sampleInput ?? {},
      });
      return { report };
    },
  );

  const listTrustedActions: DRpcGateway["Service"]["listTrustedActions"] = Effect.fn(
    "AuthoringRpc.listTrustedActions",
  )(function* (input, session) {
    if (input.projectId !== undefined) {
      yield* acl.assertCanAuthor(session, input.projectId);
    } else {
      const access = yield* acl.getCallerEditorAccess(session);
      if (!access.canViewEditor) {
        return yield* new FactoryAuthoringError({
          reason: "authoring_forbidden",
          message: `Caller "${session.subject}" is not permitted to list trusted actions.`,
        });
      }
    }
    const actions = yield* trustedActions.list();
    return { actions: [...actions] };
  });

  const listEditorRoles: DRpcGateway["Service"]["listEditorRoles"] = Effect.fn(
    "AuthoringRpc.listEditorRoles",
  )(function* (input, session) {
    const [roles, access] = yield* Effect.all([
      acl.listEditorRoleSummaries(),
      acl.getCallerEditorAccess(session, input.projectId),
    ]);
    return {
      roles: [...roles],
      callerRoles: [...access.roles],
      callerCanViewEditor: access.canViewEditor,
    };
  });

  const listTemplates: DRpcGateway["Service"]["listTemplates"] = Effect.fn(
    "AuthoringRpc.listTemplates",
  )(function* (input, session) {
    yield* acl
      .assertCanEditTemplates(session, input.projectId)
      .pipe(Effect.mapError(mapAclToTemplateError));
    const templates = yield* templateStore.listVersions(input.projectId, input.templateId);
    return { templates: [...templates] };
  });

  const getTemplateVersion: DRpcGateway["Service"]["getTemplateVersion"] = Effect.fn(
    "AuthoringRpc.getTemplateVersion",
  )(function* (input, session) {
    yield* acl
      .assertCanEditTemplates(session, input.projectId)
      .pipe(Effect.mapError(mapAclToTemplateError));
    const templateOpt = yield* templateStore.getVersion(
      input.projectId,
      input.templateId,
      input.version,
    );
    if (Option.isNone(templateOpt)) {
      return yield* new FactoryTemplateError({
        reason: "not_found",
        message: `Prompt template ${input.templateId}@${input.version} not found in project ${input.projectId}.`,
      });
    }
    return { template: templateOpt.value };
  });

  const createTemplateVersion: DRpcGateway["Service"]["createTemplateVersion"] = Effect.fn(
    "AuthoringRpc.createTemplateVersion",
  )(function* (input, session) {
    const authorId = yield* acl
      .assertCanEditTemplates(session, input.projectId)
      .pipe(Effect.mapError(mapAclToTemplateError));
    const template = yield* templateStore.createVersion({
      projectId: input.projectId,
      templateId: input.templateId,
      ...(input.expectedBaseVersion !== undefined
        ? { expectedBaseVersion: input.expectedBaseVersion }
        : {}),
      body: input.body,
      authorId,
      ...(input.note !== undefined ? { note: input.note } : {}),
    });
    return { template };
  });

  return DRpcGateway.of({
    listDefinitions,
    getDefinition,
    exportDefinition,
    listDrafts,
    saveDraft,
    validateDefinition,
    publishDraft,
    rollbackVersion,
    runDryRun,
    listTrustedActions,
    listEditorRoles,
    listTemplates,
    getTemplateVersion,
    createTemplateVersion,
  });
});

export const layer: Layer.Layer<
  DRpcGateway,
  never,
  | AuthoringAclPort
  | WorkflowDefinitionStorePort
  | PublishController
  | PromptTemplateStorePort
  | TrustedActionRegistryPort
  | WorkflowValidatorPort
  | DryRunSandboxPort
> = Layer.effect(DRpcGateway, make);
