import {
  FactoryAuthoringError,
  type FactoryAuthoringPublishDraftInput,
  type FactoryAuthoringRollbackVersionInput,
  type FactoryAuthoringSaveDraftInput,
  type ProjectAccessAction,
  type ProjectId,
  type PublishedWorkflowRecord,
  type SteeringAuthorId,
  type WorkflowDefId,
  type WorkflowDefinitionV1,
  type WorkflowDraftRecord,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { AuthoringAclPort, type CallerEditorAccess } from "../../d/ports/AuthoringAclPort.ts";
import type { DRpcSession } from "../../d/ports/DGateways.ts";
import { TrustedActionRegistryPort } from "../../d/ports/TrustedActionRegistryPort.ts";
import {
  WorkflowDefinitionStorePort,
  type RollbackPointerResult,
} from "../../d/ports/WorkflowDefinitionStorePort.ts";
import { WorkflowValidatorPort } from "../../d/ports/WorkflowValidatorPort.ts";
import { AuditLogPort } from "../../e/ports/AuditLogPort.ts";
import { CanaryVersionOverridePort } from "../../f/ports/CanaryVersionOverridePort.ts";
import { computeStructuralDiff, findApprovalGateRegressions } from "../drafts/DraftStore.ts";
import { canonicalDefinitionSha256, sha256Hex } from "./CanonicalSerializer.ts";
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

const isFactoryAuthoringError = Schema.is(FactoryAuthoringError);

const make = Effect.gen(function* () {
  const acl = yield* AuthoringAclPort;
  const definitionStore = yield* WorkflowDefinitionStorePort;
  const validator = yield* WorkflowValidatorPort;
  const trustedActions = yield* TrustedActionRegistryPort;
  const constructedCanaryOverride = yield* Effect.serviceOption(CanaryVersionOverridePort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);
  const constructedSql = yield* Effect.serviceOption(SqlClient.SqlClient);

  const withPointerTransaction = Effect.fn("PublishController.withPointerTransaction")(function* <
    A,
  >(effect: Effect.Effect<A, FactoryAuthoringError>): Effect.fn.Return<A, FactoryAuthoringError> {
    const sqlOpt = Option.orElse(
      yield* Effect.serviceOption(SqlClient.SqlClient),
      () => constructedSql,
    );
    if (Option.isNone(sqlOpt)) {
      return yield* effect;
    }
    return yield* sqlOpt.value.withTransaction(effect).pipe(
      Effect.mapError((cause) =>
        isFactoryAuthoringError(cause)
          ? cause
          : new FactoryAuthoringError({
              reason: "store",
              message: `Workflow pointer transaction failed: ${String(cause)}`,
            }),
      ),
    );
  });

  const appendAuthoringAudit = Effect.fn("PublishController.appendAuthoringAudit")(
    function* (input: {
      readonly actorId: SteeringAuthorId;
      readonly projectId: ProjectId;
      readonly entityId: string;
      readonly summary: string;
      readonly payloadText: string;
    }) {
      const auditOpt = Option.orElse(
        yield* Effect.serviceOption(AuditLogPort),
        () => constructedAuditLog,
      );
      if (Option.isNone(auditOpt)) return;
      const nowMs = yield* Clock.currentTimeMillis;
      yield* auditOpt.value
        .append({
          actorId: input.actorId,
          projectId: input.projectId,
          category: "authoring",
          entityId: input.entityId,
          summary: input.summary,
          payloadSha256: sha256Hex(input.payloadText),
          createdAtMs: nowMs,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new FactoryAuthoringError({
                reason: "store",
                message: `Failed recording authoring audit event: ${err.message}`,
              }),
          ),
        );
    },
  );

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
    const activeOpt = yield* definitionStore.getPublished(
      input.projectId,
      input.definition.workflowId,
    );

    // R2-S3-06: Diff approval gates against BOTH base version AND currently active version.
    yield* assertApprovalGatesPermitted(
      session,
      input.projectId,
      Option.isSome(baseOpt) ? baseOpt.value.definition : null,
      input.definition,
    );
    if (
      Option.isSome(activeOpt) &&
      (!Option.isSome(baseOpt) ||
        activeOpt.value.definition.version !== baseOpt.value.definition.version)
    ) {
      yield* assertApprovalGatesPermitted(
        session,
        input.projectId,
        activeOpt.value.definition,
        input.definition,
      );
    }

    const saved = yield* definitionStore.saveDraftCas({
      projectId: input.projectId,
      ...(input.draftId !== undefined ? { draftId: input.draftId } : {}),
      expectedBaseVersion: input.expectedBaseVersion,
      ...(input.expectedDraftRevision !== undefined
        ? { expectedDraftRevision: input.expectedDraftRevision }
        : {}),
      definition: input.definition,
      authorId,
    });
    yield* appendAuthoringAudit({
      actorId: authorId,
      projectId: input.projectId,
      entityId: saved.draftId,
      summary: `Saved draft ${saved.draftId} (workflow=${saved.workflowId}, rev=${saved.draftRevision}, base=v${saved.baseVersion})`,
      payloadText: `${saved.draftId}|${saved.workflowId}|${saved.draftRevision}|${canonicalDefinitionSha256(saved.definition)}`,
    });
    return saved;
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
    const validatedCanonicalSha = canonicalDefinitionSha256(draft.definition);

    // S3-08: Never skip validation on base mismatch; fail directly with draft_conflict without publishing.
    const versions = yield* definitionStore.listVersions(input.projectId, draft.workflowId);
    const latestRecord = versions.length > 0 ? versions[versions.length - 1] : undefined;
    const currentLatestVersion = latestRecord?.definition.version ?? 0;
    if (
      input.expectedBaseVersion !== currentLatestVersion ||
      draft.baseVersion !== currentLatestVersion
    ) {
      const diffEntries =
        latestRecord !== undefined
          ? computeStructuralDiff(latestRecord.definition, draft.definition)
          : [];
      return yield* new FactoryAuthoringError({
        reason: "draft_conflict",
        message: `Cannot publish draft ${input.draftId}: expected baseVersion ${input.expectedBaseVersion}, draft baseVersion ${draft.baseVersion}, current latest is ${currentLatestVersion}.`,
        conflict: {
          draftId: input.draftId,
          expectedBaseVersion: input.expectedBaseVersion,
          currentLatestVersion,
          expectedDraftRevision: draft.draftRevision,
          currentDraftRevision: draft.draftRevision,
          diffEntries: [...diffEntries],
        },
      });
    }

    const baseDefinition = latestRecord?.definition ?? null;
    const activeOpt = yield* definitionStore.getPublished(input.projectId, draft.workflowId);
    const activeDefinition = Option.isSome(activeOpt) ? activeOpt.value.definition : null;
    const expectedNextVersion = currentLatestVersion + 1;

    // 1. Approval-gate removal/weakening guard (`D-6`, `R2-S3-06`): check BOTH base AND active versions.
    yield* assertApprovalGatesPermitted(session, input.projectId, baseDefinition, draft.definition);
    if (
      activeDefinition !== null &&
      (baseDefinition === null || activeDefinition.version !== baseDefinition.version)
    ) {
      yield* assertApprovalGatesPermitted(
        session,
        input.projectId,
        activeDefinition,
        draft.definition,
      );
    }

    // 2. Trusted action SHA-256 verification & inline code refusal (`D-4`).
    yield* verifyDefinitionTrustedActions(draft.definition, trustedActions);

    // 3. Static graph & semantic validation (`D-1`, `D-5`, `D-6`) against BOTH base and active definitions.
    const access = yield* acl.getCallerEditorAccess(session, input.projectId);
    const actorPermissions = actorPermissionsFromAccess(access);
    const validation = yield* validator.validate({
      definition: draft.definition,
      actorPermissions,
      baseDefinition,
      expectedNextVersion,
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
    if (
      activeDefinition !== null &&
      (baseDefinition === null || activeDefinition.version !== baseDefinition.version)
    ) {
      const activeValidation = yield* validator.validate({
        definition: draft.definition,
        actorPermissions,
        baseDefinition: activeDefinition,
        expectedNextVersion,
      });
      if (!activeValidation.valid) {
        const gateOnlyError =
          activeValidation.issues.length > 0 &&
          activeValidation.issues.every(
            (issue) =>
              issue.severity !== "error" || issue.code === "approval_gate_removal_forbidden",
          );
        return yield* new FactoryAuthoringError({
          reason: gateOnlyError ? "approval_gate_removal_forbidden" : "validation_failed",
          message: activeValidation.issues
            .filter((issue) => issue.severity === "error")
            .map((issue) => `${issue.code}: ${issue.message}`)
            .join("; "),
          validation: activeValidation,
        });
      }
    }

    // 4. Atomic immutable version insert + active pointer flip (`D-9`) bound to validated draft revision & SHA-256 (S3-08),
    // re-checking approval-gate regressions against BOTH base and currently active version INSIDE the pointer transaction (`R2-S3-06` / `R2-S3-23`).
    const published = yield* withPointerTransaction(
      Effect.gen(function* () {
        const versionsInTx = yield* definitionStore.listVersions(input.projectId, draft.workflowId);
        const latestInTx =
          versionsInTx.length > 0 ? versionsInTx[versionsInTx.length - 1] : undefined;
        const activeInTxOpt = yield* definitionStore.getPublished(
          input.projectId,
          draft.workflowId,
        );

        yield* assertApprovalGatesPermitted(
          session,
          input.projectId,
          latestInTx?.definition ?? null,
          draft.definition,
        );
        if (Option.isSome(activeInTxOpt)) {
          yield* assertApprovalGatesPermitted(
            session,
            input.projectId,
            activeInTxOpt.value.definition,
            draft.definition,
          );
        }

        return yield* definitionStore.publishDraft({
          projectId: input.projectId,
          draftId: input.draftId,
          expectedBaseVersion: input.expectedBaseVersion,
          expectedDraftRevision: draft.draftRevision,
          expectedCanonicalSha256: validatedCanonicalSha,
          authorId,
        });
      }),
    );

    yield* appendAuthoringAudit({
      actorId: authorId,
      projectId: input.projectId,
      entityId: `${published.definition.workflowId}@${published.definition.version}`,
      summary: `Published workflow ${published.definition.workflowId}@v${published.definition.version} from draft ${input.draftId}`,
      payloadText: `${published.definition.workflowId}|${published.definition.version}|${published.canonicalSha256}`,
    });

    return published;
  });

  const rollbackVersion: PublishController["Service"]["rollbackVersion"] = Effect.fn(
    "PublishController.rollbackVersion",
  )(function* (input, session) {
    const authorId = yield* acl.assertCanPublish(session, input.projectId);

    // R2-S3-06 & R2-S3-23: Re-read BOTH current active version AND latest base version and diff
    // approval gates INSIDE the pointer transaction so concurrent publishes cannot bypass the guard.
    const rolledBack = yield* withPointerTransaction(
      Effect.gen(function* () {
        const currentActiveOpt = yield* definitionStore.getPublished(
          input.projectId,
          input.workflowId,
        );
        const versions = yield* definitionStore.listVersions(input.projectId, input.workflowId);
        const latestVersion = versions.length > 0 ? versions[versions.length - 1] : undefined;
        const targetVersionOpt = yield* definitionStore.getVersion(
          input.projectId,
          input.workflowId,
          input.targetVersion,
        );

        if (Option.isSome(targetVersionOpt)) {
          if (Option.isSome(currentActiveOpt)) {
            yield* assertApprovalGatesPermitted(
              session,
              input.projectId,
              currentActiveOpt.value.definition,
              targetVersionOpt.value.definition,
            );
          }
          if (
            latestVersion !== undefined &&
            (!Option.isSome(currentActiveOpt) ||
              latestVersion.definition.version !== currentActiveOpt.value.definition.version)
          ) {
            yield* assertApprovalGatesPermitted(
              session,
              input.projectId,
              latestVersion.definition,
              targetVersionOpt.value.definition,
            );
          }
        }

        return yield* definitionStore.rollbackPointer({
          projectId: input.projectId,
          workflowId: input.workflowId,
          targetVersion: input.targetVersion,
          reason: input.reason,
          authorId,
        });
      }),
    );

    yield* appendAuthoringAudit({
      actorId: authorId,
      projectId: input.projectId,
      entityId: `${input.workflowId}@${input.targetVersion}`,
      summary: `Rolled back workflow ${input.workflowId} from v${rolledBack.previousVersion} to v${input.targetVersion}: ${input.reason}`,
      payloadText: `${input.workflowId}|${rolledBack.previousVersion}|${input.targetVersion}|${input.reason}`,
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
