import {
  FactoryAuthoringError,
  type FactoryAuthoringPublishDraftInput,
  type FactoryAuthoringRollbackVersionInput,
  type FactoryAuthoringSaveDraftInput,
  type ProjectAccessAction,
  type ProjectId,
  type PublishedWorkflowRecord,
  type WorkflowDefId,
  type WorkflowDefinitionV1,
  type WorkflowDraftRecord,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { AuthoringAclPort, type CallerEditorAccess } from "../../d/ports/AuthoringAclPort.ts";
import type { DRpcSession } from "../../d/ports/DGateways.ts";
import { TrustedActionRegistryPort } from "../../d/ports/TrustedActionRegistryPort.ts";
import {
  WorkflowDefinitionStorePort,
  type RollbackPointerResult,
} from "../../d/ports/WorkflowDefinitionStorePort.ts";
import { WorkflowValidatorPort } from "../../d/ports/WorkflowValidatorPort.ts";
import { CanaryVersionOverridePort } from "../../f/ports/CanaryVersionOverridePort.ts";
import { computeStructuralDiff, findApprovalGateRegressions } from "../drafts/DraftStore.ts";
import {
  findForbiddenInlineCodePaths,
  verifyDefinitionTrustedActions,
} from "./TrustedActionRegistry.ts";

/** Maps a caller's resolved editor access into `ProjectAccessAction[]` for static validation. */
export const actorPermissionsFromAccess = (
  access: CallerEditorAccess,
): ReadonlyArray<ProjectAccessAction> => {
  const permissions: Array<ProjectAccessAction> = [];
  if (access.canAuthorWorkflow) permissions.push("author_workflow");
  if (access.canPublishWorkflow) permissions.push("publish_workflow");
  if (access.canRemoveApprovalGate) permissions.push("remove_approval_gate");
  if (access.canEditPromptTemplates) permissions.push("edit_prompt_templates");
  return permissions;
};

/**
 * D-4 / D-6 / D-7 / D-9 publish & draft write coordinator.
 * Composes server-side admin RBAC (`AuthoringAclPort`), approval-gate removal guards, trusted
 * action SHA-256 verification (`TrustedActionRegistryPort`), static graph validation
 * (`WorkflowValidatorPort`), and atomic versioned publish/rollback (`WorkflowDefinitionStorePort`).
 */
export class PublishController extends Context.Service<
  PublishController,
  {
    readonly saveDraft: (
      input: FactoryAuthoringSaveDraftInput,
      session: DRpcSession,
    ) => Effect.Effect<WorkflowDraftRecord, FactoryAuthoringError>;
    readonly publishDraft: (
      input: FactoryAuthoringPublishDraftInput,
      session: DRpcSession,
    ) => Effect.Effect<PublishedWorkflowRecord, FactoryAuthoringError>;
    readonly rollbackVersion: (
      input: FactoryAuthoringRollbackVersionInput,
      session: DRpcSession,
    ) => Effect.Effect<RollbackPointerResult, FactoryAuthoringError>;
    readonly resolveEffectiveVersion: (
      projectId: ProjectId,
      workflowId: WorkflowDefId,
    ) => Effect.Effect<Option.Option<PublishedWorkflowRecord>, FactoryAuthoringError>;
  }
>()("t3/factory/authoring/registry/PublishController") {}

const assertNoInlineCodeInDefinition = Effect.fn(
  "PublishController.assertNoInlineCodeInDefinition",
)(function* (definition: WorkflowDefinitionV1) {
  const inlinePaths: Array<string> = [];
  if (definition.extensions !== undefined) {
    inlinePaths.push(...findForbiddenInlineCodePaths(definition.extensions, "extensions"));
  }
  for (const node of definition.nodes) {
    if (node.extensions !== undefined) {
      inlinePaths.push(
        ...findForbiddenInlineCodePaths(node.extensions, `nodes[${node.nodeId}].extensions`),
      );
    }
  }
  for (const edge of definition.edges) {
    if (edge.extensions !== undefined) {
      inlinePaths.push(
        ...findForbiddenInlineCodePaths(edge.extensions, `edges[${edge.edgeId}].extensions`),
      );
    }
  }
  if (inlinePaths.length > 0) {
    return yield* new FactoryAuthoringError({
      reason: "trusted_action_mismatch",
      message: `Inline script source is forbidden in declarative workflows (N13/D-4): ${inlinePaths.join(", ")}.`,
    });
  }
});

const make = Effect.gen(function* () {
  const acl = yield* AuthoringAclPort;
  const definitionStore = yield* WorkflowDefinitionStorePort;
  const validator = yield* WorkflowValidatorPort;
  const trustedActions = yield* TrustedActionRegistryPort;
  const constructedCanaryOverride = yield* Effect.serviceOption(CanaryVersionOverridePort);

  const assertApprovalGatesPermitted = Effect.fn("PublishController.assertApprovalGatesPermitted")(
    function* (
      session: DRpcSession,
      projectId: FactoryAuthoringSaveDraftInput["projectId"],
      baseDefinition: WorkflowDefinitionV1 | null,
      candidate: WorkflowDefinitionV1,
    ) {
      if (baseDefinition === null) return;
      const regressions = findApprovalGateRegressions(
        computeStructuralDiff(baseDefinition, candidate),
      );
      if (regressions.length === 0) return;
      yield* acl.assertCanRemoveApprovalGate(session, projectId);
    },
  );

  const saveDraft: PublishController["Service"]["saveDraft"] = Effect.fn(
    "PublishController.saveDraft",
  )(function* (input, session) {
    const authorId = yield* acl.assertCanAuthor(session, input.projectId);
    yield* assertNoInlineCodeInDefinition(input.definition);

    const baseOpt =
      input.expectedBaseVersion > 0
        ? yield* definitionStore.getVersion(
            input.projectId,
            input.definition.workflowId,
            input.expectedBaseVersion,
          )
        : Option.none<PublishedWorkflowRecord>();

    yield* assertApprovalGatesPermitted(
      session,
      input.projectId,
      Option.isSome(baseOpt) ? baseOpt.value.definition : null,
      input.definition,
    );

    return yield* definitionStore.saveDraftCas({
      projectId: input.projectId,
      ...(input.draftId !== undefined ? { draftId: input.draftId } : {}),
      expectedBaseVersion: input.expectedBaseVersion,
      ...(input.expectedDraftRevision !== undefined
        ? { expectedDraftRevision: input.expectedDraftRevision }
        : {}),
      definition: input.definition,
      authorId,
    });
  });

  const publishDraft: PublishController["Service"]["publishDraft"] = Effect.fn(
    "PublishController.publishDraft",
  )(function* (input, session) {
    const authorId = yield* acl.assertCanPublish(session, input.projectId);
    const draftOpt = yield* definitionStore.getDraft(input.projectId, input.draftId);
    if (Option.isNone(draftOpt)) {
      return yield* new FactoryAuthoringError({
        reason: "not_found",
        message: `Draft ${input.draftId} not found in project ${input.projectId}.`,
      });
    }
    const draft = draftOpt.value;

    // Preserve exact CAS conflict + structural diff behavior when another admin published first.
    const versions = yield* definitionStore.listVersions(input.projectId, draft.workflowId);
    const latestRecord = versions.length > 0 ? versions[versions.length - 1] : undefined;
    const currentLatestVersion = latestRecord?.definition.version ?? 0;
    if (
      input.expectedBaseVersion !== currentLatestVersion ||
      draft.baseVersion !== currentLatestVersion
    ) {
      return yield* definitionStore.publishDraft({
        projectId: input.projectId,
        draftId: input.draftId,
        expectedBaseVersion: input.expectedBaseVersion,
        authorId,
      });
    }

    const baseDefinition = latestRecord?.definition ?? null;

    // 1. Approval-gate removal/weakening guard (`D-6`).
    yield* assertApprovalGatesPermitted(session, input.projectId, baseDefinition, draft.definition);

    // 2. Trusted action SHA-256 verification & inline code refusal (`D-4`).
    yield* verifyDefinitionTrustedActions(draft.definition, trustedActions);

    // 3. Static graph & semantic validation (`D-1`, `D-5`, `D-6`).
    const access = yield* acl.getCallerEditorAccess(session, input.projectId);
    const validation = yield* validator.validate({
      definition: draft.definition,
      actorPermissions: actorPermissionsFromAccess(access),
      baseDefinition,
    });
    if (!validation.valid) {
      const gateOnlyError =
        validation.issues.length > 0 &&
        validation.issues.every(
          (issue) => issue.severity !== "error" || issue.code === "approval_gate_removal_forbidden",
        );
      return yield* new FactoryAuthoringError({
        reason: gateOnlyError ? "approval_gate_removal_forbidden" : "validation_failed",
        message: validation.issues
          .filter((issue) => issue.severity === "error")
          .map((issue) => `${issue.code}: ${issue.message}`)
          .join("; "),
        validation,
      });
    }

    // 4. Atomic immutable version insert + active pointer flip (`D-9`).
    return yield* definitionStore.publishDraft({
      projectId: input.projectId,
      draftId: input.draftId,
      expectedBaseVersion: input.expectedBaseVersion,
      authorId,
    });
  });

  const rollbackVersion: PublishController["Service"]["rollbackVersion"] = Effect.fn(
    "PublishController.rollbackVersion",
  )(function* (input, session) {
    const authorId = yield* acl.assertCanPublish(session, input.projectId);
    const rolledBack = yield* definitionStore.rollbackPointer({
      projectId: input.projectId,
      workflowId: input.workflowId,
      targetVersion: input.targetVersion,
      reason: input.reason,
      authorId,
    });

    // F-9 thin canary hook: if an active canary targets this workflow on this project, roll it back
    // so canary routing and published pointers stay consistent.
    const canaryPort = Option.orElse(
      yield* Effect.serviceOption(CanaryVersionOverridePort),
      () => constructedCanaryOverride,
    );
    if (Option.isSome(canaryPort)) {
      const overrideOpt = yield* canaryPort.value
        .resolveOverride(input.projectId, "workflow_default", input.workflowId)
        .pipe(
          Effect.mapError(
            (err) =>
              new FactoryAuthoringError({
                reason: "store",
                message: `Failed to check canary override during rollback: ${err.message}`,
              }),
          ),
        );
      if (Option.isSome(overrideOpt) && overrideOpt.value.status === "active") {
        yield* canaryPort.value.rollback(overrideOpt.value.rolloutId, input.reason, authorId).pipe(
          Effect.catchIf(
            (err) => err.reason === "canary_already_closed",
            () => Effect.void,
          ),
          Effect.mapError(
            (err) =>
              new FactoryAuthoringError({
                reason: "store",
                message: `Failed to rollback active canary ${overrideOpt.value.rolloutId}: ${err.message}`,
              }),
          ),
        );
      }
    }

    return rolledBack;
  });

  const resolveEffectiveVersion: PublishController["Service"]["resolveEffectiveVersion"] =
    Effect.fn("PublishController.resolveEffectiveVersion")(function* (projectId, workflowId) {
      // F-9 thin canary hook: route ONLY `canaryProjectId` to the canary version and revert
      // immediately via `RollbackPointer` when rolled back.
      const canaryPort = Option.orElse(
        yield* Effect.serviceOption(CanaryVersionOverridePort),
        () => constructedCanaryOverride,
      );
      if (Option.isSome(canaryPort)) {
        const overrideOpt = yield* canaryPort.value
          .resolveOverride(projectId, "workflow_default", workflowId)
          .pipe(
            Effect.mapError(
              (err) =>
                new FactoryAuthoringError({
                  reason: "store",
                  message: `Failed to resolve canary workflow override: ${err.message}`,
                }),
            ),
          );
        if (Option.isSome(overrideOpt)) {
          const overridden = yield* definitionStore.getVersion(
            projectId,
            workflowId,
            overrideOpt.value.version,
          );
          if (Option.isSome(overridden)) {
            return overridden;
          }
        }
      }
      return yield* definitionStore.getPublished(projectId, workflowId);
    });

  return PublishController.of({
    saveDraft,
    publishDraft,
    rollbackVersion,
    resolveEffectiveVersion,
  });
});

export const layer: Layer.Layer<
  PublishController,
  never,
  AuthoringAclPort | WorkflowDefinitionStorePort | WorkflowValidatorPort | TrustedActionRegistryPort
> = Layer.effect(PublishController, make);
