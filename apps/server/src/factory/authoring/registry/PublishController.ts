import { starterReview } from "@t3tools/shared/factoryWorkflowProposals";
import {
  type DryRunId,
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

import { AuthoringAclPort, type CallerEditorAccess } from "../acl/AuthoringAclPort.ts";
import type { DRpcSession } from "../AuthoringGateways.ts";
import { TrustedActionRegistryPort } from "./TrustedActionRegistryPort.ts";
import {
  WorkflowDefinitionStorePort,
  type RollbackPointerResult,
} from "./WorkflowDefinitionStorePort.ts";
import { WorkflowValidatorPort } from "../validator/WorkflowValidatorPort.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import { CanaryVersionOverridePort } from "../../improvement/canary/CanaryVersionOverridePort.ts";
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
      input: Omit<FactoryAuthoringPublishDraftInput, "reviewedDryRunId"> & {
        readonly reviewedDryRunId?: DryRunId;
      },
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

const runningFeatures = Effect.fn("PublishController.runningFeatures")(
  function* (sql: SqlClient.SqlClient, definition: WorkflowDefinitionV1) {
    const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE name='factory_feature_runs'`;
    if (!installed) return [];
    const rows = yield* sql<{ active_run_id: string; generation: number; title: string }>`
    SELECT f.active_run_id,f.generation,coalesce(nullif(trim(w.redacted_summary),''),f.request_id) AS title
    FROM factory_feature_runs f
    JOIN factory_execution_correlations c ON c.outer_run_id=f.active_run_id AND c.project_id=f.project_id AND c.request_id=f.request_id
    JOIN factory_workflow_starter_runs s ON s.run_id=f.active_run_id
    LEFT JOIN factory_work_items w ON w.project_id=f.project_id AND w.request_id=f.request_id AND w.idempotency_key=s.idempotency_key
    WHERE f.project_id=${definition.projectId} AND c.workflow_id=${definition.workflowId}
      AND f.retired=0 AND f.ready_head IS NULL AND c.status='running' AND s.status='pending'
      AND c.workflow_digest IS NOT ${canonicalDefinitionSha256(definition)}
    ORDER BY f.active_run_id`;
    return rows.map((row) => ({
      title: row.title,
      key: sha256Hex(
        JSON.stringify([
          row.active_run_id,
          row.generation,
          row.title,
          canonicalDefinitionSha256(definition),
        ]),
      ),
    }));
  },
  Effect.catch((cause) =>
    Effect.andThen(
      Effect.logWarning("Could not check running features", { cause }),
      Effect.fail(
        new FactoryAuthoringError({
          reason: "store",
          message: "Could not check running features. Try publishing again.",
        }),
      ),
    ),
  ),
);

const pendingChats = Effect.fn("PublishController.pendingChats")(
  function* (sql: SqlClient.SqlClient, definition: WorkflowDefinitionV1) {
    const [installed] =
      yield* sql`SELECT 1 FROM sqlite_schema WHERE name='factory_interpreter_runs'`;
    if (!installed) return [];
    const rows = yield* sql<{
      title: string;
    }>`SELECT coalesce(nullif(trim(w.redacted_summary),''),c.request_id) AS title
 FROM factory_execution_correlations c JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id AND r.project_id=c.project_id AND r.workflow_id=c.workflow_id
 JOIN factory_workflow_starter_runs s ON s.run_id=c.outer_run_id AND s.project_id=c.project_id
 JOIN factory_work_items w ON w.idempotency_key=s.idempotency_key AND w.project_id=c.project_id AND w.request_id=c.request_id
 JOIN factory_intake_outbox o ON o.work_item_id=w.work_item_id AND o.project_id=w.project_id
 WHERE c.project_id=${definition.projectId} AND c.workflow_id=${definition.workflowId} AND c.pm_thread_id=c.request_id
 AND c.status='running' AND r.status='running' AND s.status='pending' AND o.status IN ('pending','claimed')
 AND (SELECT action FROM factory_intake_settlements WHERE outbox_id=o.outbox_id ORDER BY revision DESC LIMIT 1) IS NOT 'settle'
 ORDER BY c.request_id`;
    return rows.map((row) => row.title);
  },
  Effect.catch((cause) =>
    Effect.andThen(
      Effect.logWarning("Could not check pending chat runs", { cause }),
      Effect.fail(
        new FactoryAuthoringError({
          reason: "store",
          message: "Could not check pending requests. Try again.",
        }),
      ),
    ),
  ),
);

const make = Effect.gen(function* () {
  const acl = yield* AuthoringAclPort;
  const definitionStore = yield* WorkflowDefinitionStorePort;
  const validator = yield* WorkflowValidatorPort;
  const trustedActions = yield* TrustedActionRegistryPort;
  const constructedCanaryOverride = yield* Effect.serviceOption(CanaryVersionOverridePort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);
  const assertReviewOwner = Effect.fn("PublishController.assertReviewOwner")(function* (
    session: DRpcSession,
    projectId: WorkflowDefinitionV1["projectId"],
  ) {
    const caller = yield* acl.getCallerEditorAccess(session, projectId);
    if (!caller.roles.includes("owner"))
      return yield* new FactoryAuthoringError({
        reason: "authoring_forbidden",
        message: "Only a project owner can change the second review.",
      });
  });
  const constructedSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const assertChatsReady = Effect.fn("PublishController.assertChatsReady")(function* (
    definition: WorkflowDefinitionV1,
  ) {
    const db = Option.orElse(
      yield* Effect.serviceOption(SqlClient.SqlClient),
      () => constructedSql,
    );
    if (Option.isNone(db))
      return yield* new FactoryAuthoringError({
        reason: "store",
        message: "Could not check pending requests. Try again.",
      });
    const pendingReviewRequests = yield* pendingChats(db.value, definition);
    if (pendingReviewRequests.length)
      return yield* new FactoryAuthoringError({
        reason: "active_version_conflict",
        pendingReviewRequests,
        message:
          "Wait until these builds reach approval or stop them. If a review receipt was lost, settle the turn on the Board. " +
          pendingReviewRequests.join(", "),
      });
  });

  const checkFeatures = Effect.fn("PublishController.checkFeatures")(function* (
    session: DRpcSession,
    definition: WorkflowDefinitionV1,
    confirmedFeatures: readonly string[] | undefined,
    reviewSwitch = false,
  ) {
    const db = Option.orElse(
      yield* Effect.serviceOption(SqlClient.SqlClient),
      () => constructedSql,
    );
    if (Option.isSome(db)) {
      const affected = yield* runningFeatures(db.value, definition);
      if (affected.length) {
        if (reviewSwitch)
          return yield* new FactoryAuthoringError({
            reason: "running_features",
            runningFeatures: affected,
            message:
              "Wait until each of these features finishes or is stopped before changing the second review. " +
              affected.map((f) => f.title).join(", "),
          });
        const current = yield* acl.getCallerEditorAccess(session, definition.projectId);
        if (!current.roles.includes("owner"))
          return yield* new FactoryAuthoringError({
            reason: "authoring_forbidden",
            runningFeatures: [],
            message:
              "A project owner must confirm this workflow change while features are running.",
          });
        if (
          confirmedFeatures?.length !== affected.length ||
          affected.some((feature, i) => feature.key !== confirmedFeatures?.[i])
        )
          return yield* new FactoryAuthoringError({
            reason: "running_features",
            runningFeatures: affected,
            message:
              "Changing the active workflow would stop work on running features. Review the affected features and confirm.",
          });
      }
    }
  });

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
    return yield* withPointerTransaction(
      Effect.gen(function* () {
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

        // The version is part of the reviewed digest. Assign it before the sandbox runs.
        const definition = { ...input.definition, version: input.expectedBaseVersion + 1 };
        const result = yield* Effect.result(
          definitionStore.saveDraftCas({
            projectId: input.projectId,
            ...(input.draftId !== undefined ? { draftId: input.draftId } : {}),
            expectedBaseVersion: input.expectedBaseVersion,
            ...(input.expectedDraftRevision !== undefined
              ? { expectedDraftRevision: input.expectedDraftRevision }
              : {}),
            definition,
            authorId,
          }),
        );
        if (result._tag === "Failure") {
          const { conflict } = result.failure;
          if (
            input.draftId &&
            input.expectedDraftRevision !== undefined &&
            conflict?.currentLatestVersion === input.expectedBaseVersion &&
            conflict.currentDraftRevision === input.expectedDraftRevision + 1
          ) {
            const current = yield* definitionStore.getDraft(input.projectId, input.draftId);
            if (
              Option.isSome(current) &&
              current.value.draftRevision === conflict.currentDraftRevision &&
              current.value.baseVersion === input.expectedBaseVersion &&
              current.value.updatedBy === authorId &&
              canonicalDefinitionSha256(current.value.definition) ===
                canonicalDefinitionSha256(definition)
            )
              return current.value;
          }
          return yield* result.failure;
        }
        const saved = result.success;
        yield* appendAuthoringAudit({
          actorId: authorId,
          projectId: input.projectId,
          entityId: saved.draftId,
          summary: `Saved draft ${saved.draftId} (workflow=${saved.workflowId}, rev=${saved.draftRevision}, base=v${saved.baseVersion})`,
          payloadText: `${saved.draftId}|${saved.workflowId}|${saved.draftRevision}|${canonicalDefinitionSha256(saved.definition)}`,
        });
        return saved;
      }),
    );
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
    // Older clients omitted the revision for a new draft. Never infer consent to a later edit.
    const expectedRevision = input.expectedDraftRevision ?? 1;
    const validatedCanonicalSha = canonicalDefinitionSha256(draft.definition);

    // S3-08: Never skip validation on base mismatch; fail directly with draft_conflict without publishing.
    const versions = yield* definitionStore.listVersions(input.projectId, draft.workflowId);
    const latestRecord = versions.length > 0 ? versions[versions.length - 1] : undefined;
    const currentLatestVersion = latestRecord?.definition.version ?? 0;
    const samePublication = (record: PublishedWorkflowRecord) =>
      input.reviewedDryRunId !== undefined &&
      record.reviewedDryRunId === input.reviewedDryRunId &&
      record.isActive &&
      record.publishedBy === authorId &&
      record.canonicalSha256 === input.expectedCanonicalSha256 &&
      record.definition.version === input.expectedBaseVersion + 1 &&
      draft.baseVersion === input.expectedBaseVersion &&
      expectedRevision === draft.draftRevision &&
      validatedCanonicalSha === input.expectedCanonicalSha256;
    if (latestRecord && samePublication(latestRecord)) return latestRecord;
    if (
      input.expectedCanonicalSha256 !== validatedCanonicalSha ||
      expectedRevision !== draft.draftRevision ||
      input.expectedBaseVersion !== currentLatestVersion ||
      draft.baseVersion !== currentLatestVersion
    ) {
      const diffEntries =
        latestRecord !== undefined
          ? computeStructuralDiff(latestRecord.definition, draft.definition)
          : [];
      return yield* new FactoryAuthoringError({
        reason: "draft_conflict",
        message:
          input.expectedCanonicalSha256 !== validatedCanonicalSha
            ? "The reviewed definition differs from this draft. Reload and dry-run the current revision before publishing."
            : `Cannot publish draft ${input.draftId}: expected revision ${expectedRevision}, current revision ${draft.draftRevision}, expected baseVersion ${input.expectedBaseVersion}, draft baseVersion ${draft.baseVersion}, current latest is ${currentLatestVersion}.`,
        conflict: {
          draftId: input.draftId,
          expectedBaseVersion: input.expectedBaseVersion,
          currentLatestVersion,
          expectedDraftRevision: expectedRevision,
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
    return yield* withPointerTransaction(
      Effect.gen(function* () {
        if ((yield* acl.assertCanPublish(session, input.projectId)) !== authorId) {
          return yield* new FactoryAuthoringError({
            reason: "authoring_forbidden",
            message: "Publisher changed during validation. Reload and review the draft.",
          });
        }
        const versionsInTx = yield* definitionStore.listVersions(input.projectId, draft.workflowId);
        const latestInTx =
          versionsInTx.length > 0 ? versionsInTx[versionsInTx.length - 1] : undefined;
        if (latestInTx && samePublication(latestInTx)) return latestInTx;
        const activeInTxOpt = yield* definitionStore.getPublished(
          input.projectId,
          draft.workflowId,
        );

        if (Option.getOrNull(activeInTxOpt)?.definition.version !== activeDefinition?.version) {
          return yield* new FactoryAuthoringError({
            reason: "draft_conflict",
            message:
              "The active version changed during validation. Reload and compare the draft before publishing.",
          });
        }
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

        const active = Option.getOrNull(activeInTxOpt)?.definition;
        const wasReviewed = active && starterReview(active, canonicalDefinitionSha256);
        const reviewChange =
          !!input.reviewStarterVersion ||
          !!wasReviewed ||
          !!starterReview(draft.definition, canonicalDefinitionSha256);
        if (reviewChange) {
          yield* assertReviewOwner(session, input.projectId);
          if (
            input.reviewStarterVersion &&
            (active?.version !== input.reviewStarterVersion ||
              wasReviewed === undefined ||
              starterReview(draft.definition, canonicalDefinitionSha256) === undefined)
          )
            return yield* new FactoryAuthoringError({
              reason: "draft_conflict",
              message: "The workflow changed. Your request was blocked.",
            });
          if (input.reviewStarterVersion) yield* assertChatsReady(draft.definition);
        }
        yield* checkFeatures(
          session,
          draft.definition,
          input.confirmedFeatures,
          input.reviewStarterVersion !== undefined,
        );
        const published = yield* definitionStore.publishDraft({
          projectId: input.projectId,
          draftId: input.draftId,
          expectedBaseVersion: input.expectedBaseVersion,
          expectedDraftRevision: draft.draftRevision,
          expectedCanonicalSha256: validatedCanonicalSha,
          ...(input.reviewedDryRunId !== undefined
            ? { reviewedDryRunId: input.reviewedDryRunId }
            : {}),
          authorId,
        });
        yield* appendAuthoringAudit({
          actorId: authorId,
          projectId: input.projectId,
          entityId: `${published.definition.workflowId}@${published.definition.version}`,
          summary: `Published workflow ${published.definition.workflowId}@v${published.definition.version} from draft ${input.draftId}`,
          payloadText: `${published.definition.workflowId}|${published.definition.version}|${published.canonicalSha256}`,
        });

        return published;
      }),
    );
  });

  const rollbackVersion: PublishController["Service"]["rollbackVersion"] = Effect.fn(
    "PublishController.rollbackVersion",
  )(function* (input, session) {
    // R2-S3-06 & R2-S3-23: Re-read BOTH current active version AND latest base version and diff
    // approval gates INSIDE the pointer transaction so concurrent publishes cannot bypass the guard.
    return yield* withPointerTransaction(
      Effect.gen(function* () {
        const authorId = yield* acl.assertCanPublish(session, input.projectId);
        const currentActiveOpt = yield* definitionStore.getPublished(
          input.projectId,
          input.workflowId,
        );
        if (
          Option.isNone(currentActiveOpt) ||
          currentActiveOpt.value.definition.version !== input.expectedActiveVersion
        ) {
          return yield* new FactoryAuthoringError({
            reason: "active_version_conflict",
            message:
              "The active workflow version changed. Compare against the current active version before retrying.",
          });
        }
        const versions = yield* definitionStore.listVersions(input.projectId, input.workflowId);
        const latestVersion = versions.length > 0 ? versions[versions.length - 1] : undefined;
        const targetVersionOpt = yield* definitionStore.getVersion(
          input.projectId,
          input.workflowId,
          input.targetVersion,
        );

        if (Option.isSome(targetVersionOpt)) {
          const target = targetVersionOpt.value;
          if (
            target.definition.projectId !== input.projectId ||
            target.definition.workflowId !== input.workflowId ||
            target.definition.version !== input.targetVersion ||
            canonicalDefinitionSha256(target.definition) !== target.canonicalSha256
          ) {
            return yield* new FactoryAuthoringError({
              reason: "store",
              message: "Rollback target failed its identity or digest check.",
            });
          }
          if (
            starterReview(currentActiveOpt.value.definition, canonicalDefinitionSha256) ||
            starterReview(target.definition, canonicalDefinitionSha256)
          ) {
            yield* assertReviewOwner(session, input.projectId);
            yield* assertChatsReady(target.definition);
          }
          yield* verifyDefinitionTrustedActions(target.definition, trustedActions);
          yield* checkFeatures(session, target.definition, input.confirmedFeatures);
          yield* assertApprovalGatesPermitted(
            session,
            input.projectId,
            currentActiveOpt.value.definition,
            targetVersionOpt.value.definition,
          );
          if (
            latestVersion !== undefined &&
            latestVersion.definition.version !== currentActiveOpt.value.definition.version
          ) {
            yield* assertApprovalGatesPermitted(
              session,
              input.projectId,
              latestVersion.definition,
              targetVersionOpt.value.definition,
            );
          }
        }

        const rolledBack = yield* definitionStore.rollbackPointer({
          projectId: input.projectId,
          workflowId: input.workflowId,
          expectedActiveVersion: input.expectedActiveVersion,
          targetVersion: input.targetVersion,
          reason: input.reason,
          authorId,
        });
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
            yield* canaryPort.value
              .rollback(overrideOpt.value.rolloutId, input.reason, authorId)
              .pipe(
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
      }),
    );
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
