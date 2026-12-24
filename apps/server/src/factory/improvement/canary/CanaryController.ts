// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 digests for rollout IDs and audit payloads.
import * as NodeCrypto from "node:crypto";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  CanaryRolloutId,
  type CanaryRolloutState,
  type CanaryRolloutStatus,
  FactoryImprovementError,
  type ImprovementProposal,
  ProposalId,
  type ProposalTargetKind,
  RollbackPointer,
} from "@t3tools/contracts/factoryImprovement";
import { ManagedPromptTemplateId } from "@t3tools/contracts/factoryPromptTemplates";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PromptTemplateStorePort } from "../../authoring/templates/PromptTemplateStorePort.ts";
import { WorkflowDefinitionStorePort } from "../../authoring/registry/WorkflowDefinitionStorePort.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import { OrgRolePolicyPort } from "../../org/policies/OrgRolePolicyPort.ts";
import {
  type CanaryOverrideResolution,
  CanaryVersionOverridePort,
  type RecordCanaryVerdictInput,
  type StartCanaryInput,
} from "./CanaryVersionOverridePort.ts";
import { DataSplitPort } from "../splits/DataSplitPort.ts";
import { isReplayCheckedPass, OfflineEvalPort } from "../evaluation/OfflineEvalPort.ts";
import { ProposalStorePort } from "../proposals/ProposalStorePort.ts";
import { contentHash, getRegisteredTemplate } from "../../steering/templates/promptTemplates.ts";
import { registerB2PromptTemplates } from "../../verification/templates/b2Templates.ts";
import { makeOwnerReviewGateService } from "./OwnerReviewGate.ts";

const isFactoryImprovementError = Schema.is(FactoryImprovementError);

const decodePromptTemplateId = Schema.decodeUnknownOption(ManagedPromptTemplateId);
const encodeRollbackPointerJson = Schema.encodeSync(Schema.fromJsonString(RollbackPointer));
const decodeRollbackPointerJson = Schema.decodeSync(Schema.fromJsonString(RollbackPointer));

const SHA256_RE = /^[a-f0-9]{64}$/;

const sha256Hex = (input: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const serializeJsonDeterministic = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeJsonDeterministic(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).toSorted();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${serializeJsonDeterministic(record[key])}`)
    .join(",")}}`;
};

const expectedProposalCandidateSha256 = (proposal: {
  readonly sanitizationDigestSha256?: Sha256Hex | null | undefined;
  readonly candidatePatchJson: unknown;
}): Sha256Hex =>
  proposal.sanitizationDigestSha256 ??
  sha256Hex(serializeJsonDeterministic(proposal.candidatePatchJson));

const resolveBuiltInTemplateV1Sha256 = (templateId: string): Sha256Hex | null => {
  registerB2PromptTemplates();
  const builtIn = getRegisteredTemplate(`${templateId}@1`);
  if (builtIn === undefined) {
    return null;
  }
  return contentHash(builtIn) as Sha256Hex;
};

const SYSTEM_ROLLBACK_ACTOR = SteeringAuthorId.make("system:canary-auto-rollback");

export interface CanaryControllerOptions {
  readonly now?: () => number;
  /**
   * Opt-in test escape hatch allowing canary/rollback authority checks when `OrgRolePolicyPort`
   * is absent. Production MUST fail closed (`false` / omitted; see S4-23).
   */
  readonly allowMissingRolePolicyForTests?: boolean;
  /**
   * R2-S4-15: When `true`, `startCanary` fails closed with `unimplemented` if the authoritative
   * Milestone D store port (`PromptTemplateStorePort` / `WorkflowDefinitionStorePort`) for the
   * proposal's target kind is not mounted. Production `FRuntime` sets `true`.
   */
  readonly requireTargetStore?: boolean;
  /**
   * R2-S4-26: Forwarded to `OwnerReviewGate` — when `false` / omitted, self-approval is rejected.
   */
  readonly allowSelfApproval?: boolean;
}

export interface PromoteCanaryInput {
  readonly rolloutId: CanaryRolloutId;
  readonly actorId: SteeringAuthorId;
  readonly nowMs?: number;
}

export type CanaryControllerServiceShape = CanaryVersionOverridePort["Service"] & {
  /**
   * R2-S4-08: Completes an active canary rollout with zero false passes by setting
   * `status = 'promoted'`, releasing the active lock so future versions/canaries can proceed.
   */
  readonly promoteCanary: (
    input: PromoteCanaryInput,
  ) => Effect.Effect<CanaryRolloutState, FactoryImprovementError>;
};

export class CanaryControllerService extends Context.Service<
  CanaryControllerService,
  CanaryControllerServiceShape
>()("t3/factory/improvement/canary/CanaryController/CanaryControllerService") {}

interface CanaryRolloutRow {
  readonly rollout_id: string;
  readonly project_id: string;
  readonly proposal_id: string;
  readonly canary_project_id: string;
  readonly target_kind: ProposalTargetKind;
  readonly target_ref: string;
  readonly candidate_version: number;
  readonly candidate_content_sha256: string;
  readonly status: CanaryRolloutStatus;
  readonly rollback_pointer_json: string;
  readonly false_pass_count: number;
  readonly run_count: number;
  readonly rollback_reason: string | null;
  readonly started_at_ms: number;
  readonly ended_at_ms: number | null;
}

const isSqliteUniqueViolation = (cause: unknown): boolean => {
  let current: unknown = cause;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth += 1) {
    const text = String(current);
    if (text.includes("UNIQUE constraint failed") || text.includes("SQLITE_CONSTRAINT_UNIQUE")) {
      return true;
    }
    if (typeof current === "object") {
      const rec = current as { readonly cause?: unknown; readonly reason?: unknown };
      current = rec.cause ?? rec.reason;
    } else {
      break;
    }
  }
  return false;
};

const mapStoreError =
  (operation: string, projectId?: ProjectId) =>
  (cause: unknown): FactoryImprovementError => {
    if (isFactoryImprovementError(cause)) return cause;
    if (isSqliteUniqueViolation(cause)) {
      return new FactoryImprovementError({
        reason: "invalid_input",
        message: `${operation} rejected: an active canary rollout already exists for this target.`,
        ...(projectId !== undefined ? { projectId } : {}),
      });
    }
    return new FactoryImprovementError({
      reason: "store",
      message: `${operation} failed: ${String(cause)}`,
      ...(projectId !== undefined ? { projectId } : {}),
    });
  };

const parseRollbackPointerOrFail = (
  raw: string,
  rolloutId: string,
): Effect.Effect<RollbackPointer, FactoryImprovementError> =>
  Effect.try({
    try: () => decodeRollbackPointerJson(raw),
    catch: (cause) =>
      new FactoryImprovementError({
        reason: "store",
        message: `Failed to decode rollbackPointer for rollout ${rolloutId}: ${String(cause)}`,
      }),
  });

const serializeRollbackPointerOrFail = (
  pointer: RollbackPointer,
  projectId: ProjectId,
): Effect.Effect<string, FactoryImprovementError> =>
  Effect.try({
    try: () => encodeRollbackPointerJson(pointer),
    catch: (cause) =>
      new FactoryImprovementError({
        reason: "invalid_input",
        projectId,
        message: `Invalid rollbackPointer payload: ${String(cause)}`,
      }),
  });

const rowToRolloutState = Effect.fn("CanaryController.rowToRolloutState")(function* (
  row: CanaryRolloutRow,
) {
  const rollbackPointer = yield* parseRollbackPointerOrFail(
    row.rollback_pointer_json,
    row.rollout_id,
  );
  return {
    rolloutId: CanaryRolloutId.make(row.rollout_id),
    proposalId: row.proposal_id as ProposalId,
    canaryProjectId: ProjectId.make(row.canary_project_id),
    status: row.status,
    rollbackPointer,
    candidateVersion: row.candidate_version,
    candidateContentSha256: row.candidate_content_sha256 as Sha256Hex,
    falsePassCount: row.false_pass_count,
    runCount: row.run_count,
    rollbackReason: row.rollback_reason,
    startedAtMs: row.started_at_ms,
    endedAtMs: row.ended_at_ms,
  } satisfies CanaryRolloutState;
});

const makeCanaryController = Effect.fn("CanaryController.make")(function* (
  options: CanaryControllerOptions = {},
): Effect.fn.Return<
  CanaryControllerServiceShape,
  never,
  SqlClient.SqlClient | ProposalStorePort | DataSplitPort | OfflineEvalPort
> {
  const sql = yield* SqlClient.SqlClient;
  const proposalStore = yield* ProposalStorePort;
  const dataSplit = yield* DataSplitPort;
  const offlineEval = yield* OfflineEvalPort;
  const constructedOrgPolicy = yield* Effect.serviceOption(OrgRolePolicyPort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);
  const constructedPromptTemplateStore = yield* Effect.serviceOption(PromptTemplateStorePort);
  const constructedWorkflowDefStore = yield* Effect.serviceOption(WorkflowDefinitionStorePort);

  const ownerGate = yield* makeOwnerReviewGateService(options);

  let rolloutSeq = 0;

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const appendAuditEvent = Effect.fn("CanaryController.appendAuditEvent")(function* (event: {
    readonly actorId: SteeringAuthorId;
    readonly projectId: ProjectId;
    readonly category: "authoring" | "effect";
    readonly entityId: string;
    readonly summary: string;
    readonly payloadDigestInput: string;
    readonly createdAtMs: number;
  }) {
    const auditLogOpt = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAuditLog,
    );
    if (Option.isNone(auditLogOpt)) return;
    yield* auditLogOpt.value
      .append({
        actorId: event.actorId,
        projectId: event.projectId,
        category: event.category,
        entityId: event.entityId,
        summary: event.summary,
        payloadSha256: sha256Hex(event.payloadDigestInput),
        createdAtMs: event.createdAtMs,
      })
      .pipe(Effect.ignore);
  });

  const assertHasOwnerOrOperatorRole = Effect.fn("CanaryController.assertHasOwnerOrOperatorRole")(
    function* (projectId: ProjectId, actorId: SteeringAuthorId, actionLabel: string) {
      if (actorId.trim().length === 0) {
        return yield* new FactoryImprovementError({
          reason: "not_permitted",
          projectId,
          message: `Non-empty actorId is required to ${actionLabel}.`,
        });
      }
      const orgPolicyOpt = Option.orElse(
        yield* Effect.serviceOption(OrgRolePolicyPort),
        () => constructedOrgPolicy,
      );
      if (Option.isNone(orgPolicyOpt)) {
        if (options.allowMissingRolePolicyForTests === true) {
          return;
        }
        return yield* new FactoryImprovementError({
          reason: "not_permitted",
          projectId,
          message: `No OrgRolePolicyPort available to authorize ${actionLabel} for actor ${actorId} on project ${projectId}.`,
        });
      }

      const roleCheck = yield* orgPolicyOpt.value
        .authorize({
          actorId,
          projectId,
          action: "read_request",
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new FactoryImprovementError({
                reason: err.reason === "store" ? "store" : "not_permitted",
                projectId,
                message: `Authorization check failed for ${actionLabel}: ${err.message}`,
              }),
          ),
        );
      if (
        roleCheck.allowed &&
        (roleCheck.matchedRoles.includes("owner") || roleCheck.matchedRoles.includes("operator"))
      ) {
        return;
      }

      return yield* new FactoryImprovementError({
        reason: "not_permitted",
        projectId,
        message: `Actor ${actorId} must hold owner or operator role on project ${projectId} to ${actionLabel}.`,
      });
    },
  );

  const assertCanManualRollback = Effect.fn("CanaryController.assertCanManualRollback")(function* (
    projectId: ProjectId,
    actorId: SteeringAuthorId | undefined,
  ) {
    // S4-17: actorId is mandatory for manual rollback; never skip authorization.
    if (actorId === undefined || actorId.trim().length === 0) {
      return yield* new FactoryImprovementError({
        reason: "not_permitted",
        projectId,
        message: `Explicit actorId is required to roll back canary on project ${projectId}.`,
      });
    }
    const orgPolicyOpt = Option.orElse(
      yield* Effect.serviceOption(OrgRolePolicyPort),
      () => constructedOrgPolicy,
    );
    if (Option.isNone(orgPolicyOpt)) {
      if (options.allowMissingRolePolicyForTests === true) {
        return;
      }
      return yield* new FactoryImprovementError({
        reason: "not_permitted",
        projectId,
        message: `No OrgRolePolicyPort available to authorize manual rollback for actor ${actorId} on project ${projectId}.`,
      });
    }

    const roleCheck = yield* orgPolicyOpt.value
      .authorize({
        actorId,
        projectId,
        action: "read_request",
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: err.reason === "store" ? "store" : "not_permitted",
              projectId,
              message: `Rollback authorization failed: ${err.message}`,
            }),
        ),
      );
    if (
      roleCheck.allowed &&
      (roleCheck.matchedRoles.includes("owner") || roleCheck.matchedRoles.includes("operator"))
    ) {
      return;
    }

    // Also allow workflow publishers invoking D-9 PublishController.rollbackVersion cascade.
    const publishCheck = yield* orgPolicyOpt.value
      .authorize({
        actorId,
        projectId,
        action: "publish_workflow",
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: err.reason === "store" ? "store" : "not_permitted",
              projectId,
              message: `Rollback authorization failed: ${err.message}`,
            }),
        ),
      );
    if (publishCheck.allowed) {
      return;
    }

    return yield* new FactoryImprovementError({
      reason: "not_permitted",
      projectId,
      message: `Actor ${actorId} is not permitted to roll back canary on project ${projectId}.`,
    });
  });

  const resolveOverride: CanaryVersionOverridePort["Service"]["resolveOverride"] = Effect.fn(
    "CanaryController.resolveOverride",
  )(function* (projectId, targetKind, targetRef) {
    const rows = yield* sql<CanaryRolloutRow>`
      SELECT
        rollout_id, project_id, proposal_id, canary_project_id, target_kind, target_ref,
        candidate_version, candidate_content_sha256, status, rollback_pointer_json,
        false_pass_count, run_count, rollback_reason, started_at_ms, ended_at_ms
      FROM factory_canary_rollouts
      WHERE canary_project_id = ${projectId}
        AND target_kind = ${targetKind}
        AND target_ref = ${targetRef}
      ORDER BY started_at_ms DESC, rowid DESC
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Resolve canary version override", projectId)));

    const row = rows[0];
    if (row === undefined) {
      return Option.none();
    }

    // R2-S4-08: Promoted rollouts are complete and must not pin the canary project.
    if (row.status === "promoted") {
      return Option.none();
    }

    const rollbackPointer = yield* parseRollbackPointerOrFail(
      row.rollback_pointer_json,
      row.rollout_id,
    );

    if (row.status === "auto_rolled_back" || row.status === "manual_rolled_back") {
      // R2-S4-08: Ignore a rolled-back rollout once a version newer than both the rollback target
      // and the rolled-back candidate has been published on the canary project.
      const supersededThreshold = Math.max(rollbackPointer.previousVersion, row.candidate_version);
      if (targetKind === "prompt_template") {
        const promptStoreOpt = Option.orElse(
          yield* Effect.serviceOption(PromptTemplateStorePort),
          () => constructedPromptTemplateStore,
        );
        const templateIdOpt = decodePromptTemplateId(targetRef.trim());
        if (Option.isSome(promptStoreOpt) && Option.isSome(templateIdOpt)) {
          const versions = yield* promptStoreOpt.value
            .listVersions(projectId, templateIdOpt.value)
            .pipe(Effect.orElseSucceed(() => []));
          if (versions.some((v) => v.version > supersededThreshold)) {
            return Option.none();
          }
        }
      } else if (targetKind === "workflow_default") {
        const workflowStoreOpt = Option.orElse(
          yield* Effect.serviceOption(WorkflowDefinitionStorePort),
          () => constructedWorkflowDefStore,
        );
        if (Option.isSome(workflowStoreOpt)) {
          const versions = yield* workflowStoreOpt.value
            .listVersions(projectId, WorkflowDefId.make(targetRef.trim()))
            .pipe(Effect.orElseSucceed(() => []));
          if (versions.some((v) => v.definition.version > supersededThreshold)) {
            return Option.none();
          }
        }
      }

      return Option.some<CanaryOverrideResolution>({
        rolloutId: CanaryRolloutId.make(row.rollout_id),
        proposalId: row.proposal_id as ProposalId,
        canaryProjectId: ProjectId.make(row.canary_project_id),
        targetKind: row.target_kind,
        targetRef: row.target_ref,
        status: "rolled_back",
        version: rollbackPointer.previousVersion,
        contentSha256: rollbackPointer.previousContentSha256,
      });
    }

    return Option.some<CanaryOverrideResolution>({
      rolloutId: CanaryRolloutId.make(row.rollout_id),
      proposalId: row.proposal_id as ProposalId,
      canaryProjectId: ProjectId.make(row.canary_project_id),
      targetKind: row.target_kind,
      targetRef: row.target_ref,
      status: "active",
      version: row.candidate_version,
      contentSha256: row.candidate_content_sha256 as Sha256Hex,
    });
  });

  const assertCurrentApproval = Effect.fn("CanaryController.assertCurrentApproval")(function* (
    input: Pick<StartCanaryInput, "projectId" | "proposalId" | "canaryProjectId" | "actorId">,
  ) {
    const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
    if (Option.isNone(proposalOpt) || proposalOpt.value.projectId !== input.projectId) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId: input.projectId,
        message: "Canary proposal not found in this project.",
      });
    }
    const proposal = proposalOpt.value;
    // F-8: Refuse promotion without an explicit owner approval decision.
    const ownerDecisionOpt = yield* ownerGate.getOwnerDecision(input.proposalId);
    if (Option.isNone(ownerDecisionOpt) || ownerDecisionOpt.value.decision !== "approve") {
      return yield* new FactoryImprovementError({
        reason: "owner_decision_required",
        projectId: input.projectId,
        message: `Proposal ${input.proposalId} requires current owner approval for this canary.`,
      });
    }
    const ownerDecision = ownerDecisionOpt.value;

    // S4-05: Enforce ownerDecision.allowedScope & dual-project owner/operator authority.
    if (
      ownerDecision.allowedScope === "single_project" &&
      input.canaryProjectId !== proposal.projectId
    ) {
      return yield* new FactoryImprovementError({
        reason: "not_permitted",
        projectId: input.projectId,
        message: `Owner decision scope is single_project (${proposal.projectId}); cannot start canary on project ${input.canaryProjectId}.`,
      });
    }
    yield* ownerGate.assertOwnerAuthority(proposal.projectId, input.actorId);
    if (input.canaryProjectId !== proposal.projectId) {
      yield* assertHasOwnerOrOperatorRole(
        input.canaryProjectId,
        input.actorId,
        "authorize this rollout on the canary project",
      );
    }

    yield* ownerGate.assertOwnerAuthority(proposal.projectId, ownerDecision.ownerId);
    const latest = yield* offlineEval.getLatestReportForProposal(proposal.proposalId);
    if (
      Option.isNone(latest) ||
      latest.value.evalId !== ownerDecision.evalId ||
      latest.value.splitManifestId !== proposal.splitManifestId ||
      !isReplayCheckedPass(latest.value)
    ) {
      return yield* new FactoryImprovementError({
        reason: "eval_not_passed",
        projectId: proposal.projectId,
        message:
          "The approved evaluation is no longer current. Have an owner review the latest passing report.",
      });
    }
    return proposal;
  });

  const assertTargetVersions = Effect.fn("CanaryController.assertTargetVersions")(function* (
    input: StartCanaryInput,
    proposal: ImprovementProposal,
  ) {
    // S4-05: Bind canary target strictly to the approved proposal's targetKind & targetRef.
    if (
      input.rollbackPointer.targetKind !== proposal.targetKind ||
      input.rollbackPointer.targetRef.trim() !== proposal.targetRef.trim()
    ) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: `Canary rollbackPointer (${input.rollbackPointer.targetKind}:${input.rollbackPointer.targetRef}) does not match proposal target (${proposal.targetKind}:${proposal.targetRef}).`,
      });
    }

    // R6 (S4-05 residual): Bind rollbackPointer.previousVersion/previousContentSha256 and
    // candidateVersion/candidateContentSha256 against the authoritative D-store when mounted.
    if (proposal.targetKind === "prompt_template") {
      const promptStoreOpt = Option.orElse(
        yield* Effect.serviceOption(PromptTemplateStorePort),
        () => constructedPromptTemplateStore,
      );
      if (Option.isNone(promptStoreOpt)) {
        if (options.requireTargetStore === true) {
          return yield* new FactoryImprovementError({
            reason: "unimplemented",
            projectId: input.projectId,
            message:
              "PromptTemplateStorePort is not mounted; refusing prompt_template canary without store verification.",
          });
        }
      } else {
        const templateIdOpt = decodePromptTemplateId(proposal.targetRef.trim());
        if (Option.isNone(templateIdOpt)) {
          return yield* new FactoryImprovementError({
            reason: "invalid_input",
            projectId: input.projectId,
            message: `Invalid managed prompt template targetRef "${proposal.targetRef}".`,
          });
        }
        const templateId = templateIdOpt.value;
        // R2-S4-09: Validate strictly against the canary project's stored versions only.
        const versions = yield* promptStoreOpt.value
          .listVersions(input.canaryProjectId, templateId)
          .pipe(
            Effect.mapError(
              (err) =>
                new FactoryImprovementError({
                  reason: "store",
                  projectId: input.projectId,
                  message: `Failed reading prompt template versions for ${templateId}: ${err.message}`,
                }),
            ),
          );

        const expectedProposalSha = expectedProposalCandidateSha256(proposal);

        if (versions.length === 0) {
          if (input.rollbackPointer.previousVersion !== 1) {
            return yield* new FactoryImprovementError({
              reason: "invalid_input",
              projectId: input.projectId,
              message: `No custom prompt template versions exist for "${templateId}"; rollbackPointer.previousVersion must be built-in v1 (received v${input.rollbackPointer.previousVersion}).`,
            });
          }
          const builtInV1Sha = resolveBuiltInTemplateV1Sha256(templateId);
          if (
            builtInV1Sha === null ||
            input.rollbackPointer.previousContentSha256 !== builtInV1Sha
          ) {
            return yield* new FactoryImprovementError({
              reason: "invalid_input",
              projectId: input.projectId,
              message: `rollbackPointer.previousContentSha256 does not match built-in prompt template "${templateId}" v1.`,
            });
          }
          if (input.candidateVersion !== 2) {
            return yield* new FactoryImprovementError({
              reason: "invalid_input",
              projectId: input.projectId,
              message: `No custom prompt template versions exist for "${templateId}"; candidateVersion must be v2 (received v${input.candidateVersion}).`,
            });
          }
          if (input.candidateContentSha256 !== expectedProposalSha) {
            return yield* new FactoryImprovementError({
              reason: "invalid_input",
              projectId: input.projectId,
              message: `candidateContentSha256 does not match server-derived proposal digest for unstored candidate v2 of "${templateId}".`,
            });
          }
        } else {
          const sorted = [...versions].toSorted((a, b) => a.version - b.version);
          const latest = sorted[sorted.length - 1]!;
          const prevRecord = sorted.find(
            (v) => v.version === input.rollbackPointer.previousVersion,
          );
          const candRecord = sorted.find((v) => v.version === input.candidateVersion);

          if (prevRecord !== undefined) {
            if (prevRecord.contentSha256 !== input.rollbackPointer.previousContentSha256) {
              return yield* new FactoryImprovementError({
                reason: "invalid_input",
                projectId: input.projectId,
                message: `rollbackPointer.previousContentSha256 does not match stored prompt template "${templateId}" v${prevRecord.version}.`,
              });
            }
          } else if (input.rollbackPointer.previousVersion === 1 && sorted[0]!.version === 2) {
            const builtInV1Sha = resolveBuiltInTemplateV1Sha256(templateId);
            if (
              builtInV1Sha === null ||
              input.rollbackPointer.previousContentSha256 !== builtInV1Sha
            ) {
              return yield* new FactoryImprovementError({
                reason: "invalid_input",
                projectId: input.projectId,
                message: `rollbackPointer.previousContentSha256 does not match built-in prompt template "${templateId}" v1.`,
              });
            }
          } else {
            return yield* new FactoryImprovementError({
              reason: "invalid_input",
              projectId: input.projectId,
              message: `rollbackPointer.previousVersion v${input.rollbackPointer.previousVersion} does not match any stored prompt template version for "${templateId}".`,
            });
          }

          if (candRecord !== undefined) {
            if (candRecord.contentSha256 !== input.candidateContentSha256) {
              return yield* new FactoryImprovementError({
                reason: "invalid_input",
                projectId: input.projectId,
                message: `candidateContentSha256 does not match stored prompt template "${templateId}" v${candRecord.version}.`,
              });
            }
            if (latest.version !== candRecord.version && latest.version !== prevRecord?.version) {
              return yield* new FactoryImprovementError({
                reason: "invalid_input",
                projectId: input.projectId,
                message: `rollbackPointer.previousVersion v${input.rollbackPointer.previousVersion} does not match active published prompt template "${templateId}" v${latest.version}.`,
              });
            }
          } else {
            if (input.rollbackPointer.previousVersion !== latest.version) {
              return yield* new FactoryImprovementError({
                reason: "invalid_input",
                projectId: input.projectId,
                message: `rollbackPointer.previousVersion v${input.rollbackPointer.previousVersion} does not match actual published prompt template "${templateId}" v${latest.version}.`,
              });
            }
            if (input.candidateVersion !== latest.version + 1) {
              return yield* new FactoryImprovementError({
                reason: "invalid_input",
                projectId: input.projectId,
                message: `candidateVersion v${input.candidateVersion} must match stored version or next version v${latest.version + 1} for prompt template "${templateId}".`,
              });
            }
            if (input.candidateContentSha256 !== expectedProposalSha) {
              return yield* new FactoryImprovementError({
                reason: "invalid_input",
                projectId: input.projectId,
                message: `candidateContentSha256 does not match server-derived proposal digest for unstored candidate v${input.candidateVersion} of "${templateId}".`,
              });
            }
          }
        }
      }
    } else if (proposal.targetKind === "workflow_default") {
      const workflowStoreOpt = Option.orElse(
        yield* Effect.serviceOption(WorkflowDefinitionStorePort),
        () => constructedWorkflowDefStore,
      );
      if (Option.isNone(workflowStoreOpt)) {
        if (options.requireTargetStore === true) {
          return yield* new FactoryImprovementError({
            reason: "unimplemented",
            projectId: input.projectId,
            message:
              "WorkflowDefinitionStorePort is not mounted; refusing workflow_default canary without store verification.",
          });
        }
      } else {
        const workflowId = WorkflowDefId.make(proposal.targetRef.trim());
        // R2-S4-09: Validate strictly against the canary project's published workflow only.
        const targetProjectId = input.canaryProjectId;
        const activeOpt = yield* workflowStoreOpt.value
          .getPublished(targetProjectId, workflowId)
          .pipe(
            Effect.mapError(
              (err) =>
                new FactoryImprovementError({
                  reason: "store",
                  projectId: input.projectId,
                  message: `Failed reading published workflow "${workflowId}": ${err.message}`,
                }),
            ),
          );
        if (Option.isNone(activeOpt)) {
          return yield* new FactoryImprovementError({
            reason: "invalid_input",
            projectId: input.projectId,
            message: `Workflow "${workflowId}" has no active published version to bind canary rollbackPointer.`,
          });
        }
        const active = activeOpt.value;
        const versions = yield* workflowStoreOpt.value
          .listVersions(targetProjectId, workflowId)
          .pipe(
            Effect.mapError(
              (err) =>
                new FactoryImprovementError({
                  reason: "store",
                  projectId: input.projectId,
                  message: `Failed listing workflow versions for "${workflowId}": ${err.message}`,
                }),
            ),
          );

        const prevRecord = versions.find(
          (v) => v.definition.version === input.rollbackPointer.previousVersion,
        );
        if (prevRecord === undefined) {
          return yield* new FactoryImprovementError({
            reason: "invalid_input",
            projectId: input.projectId,
            message: `rollbackPointer.previousVersion v${input.rollbackPointer.previousVersion} does not exist in WorkflowDefinitionStore for "${workflowId}".`,
          });
        }
        if (prevRecord.canonicalSha256 !== input.rollbackPointer.previousContentSha256) {
          return yield* new FactoryImprovementError({
            reason: "invalid_input",
            projectId: input.projectId,
            message: `rollbackPointer.previousContentSha256 does not match published workflow "${workflowId}" v${prevRecord.definition.version}.`,
          });
        }

        const candRecord = versions.find((v) => v.definition.version === input.candidateVersion);
        if (candRecord !== undefined) {
          if (candRecord.canonicalSha256 !== input.candidateContentSha256) {
            return yield* new FactoryImprovementError({
              reason: "invalid_input",
              projectId: input.projectId,
              message: `candidateContentSha256 does not match stored workflow "${workflowId}" v${candRecord.definition.version}.`,
            });
          }
          if (
            active.definition.version !== candRecord.definition.version &&
            active.definition.version !== prevRecord.definition.version
          ) {
            return yield* new FactoryImprovementError({
              reason: "invalid_input",
              projectId: input.projectId,
              message: `Canary versions (prev v${prevRecord.definition.version}, cand v${candRecord.definition.version}) do not match active published workflow "${workflowId}" v${active.definition.version}.`,
            });
          }
        } else {
          if (prevRecord.definition.version !== active.definition.version) {
            return yield* new FactoryImprovementError({
              reason: "invalid_input",
              projectId: input.projectId,
              message: `rollbackPointer.previousVersion v${input.rollbackPointer.previousVersion} does not match active published workflow "${workflowId}" v${active.definition.version}.`,
            });
          }
          if (input.candidateVersion !== active.definition.version + 1) {
            return yield* new FactoryImprovementError({
              reason: "invalid_input",
              projectId: input.projectId,
              message: `candidateVersion v${input.candidateVersion} must match stored version or next version v${active.definition.version + 1} for workflow "${workflowId}".`,
            });
          }
          const expectedProposalSha = expectedProposalCandidateSha256(proposal);
          if (input.candidateContentSha256 !== expectedProposalSha) {
            return yield* new FactoryImprovementError({
              reason: "invalid_input",
              projectId: input.projectId,
              message: `candidateContentSha256 does not match server-derived proposal digest for unstored candidate v${input.candidateVersion} of workflow "${workflowId}".`,
            });
          }
        }
      }
    }
  });

  const startCanary: CanaryVersionOverridePort["Service"]["startCanary"] = Effect.fn(
    "CanaryController.startCanary",
  )(function* (input: StartCanaryInput) {
    const startedAtMs = yield* currentTimeMs(input.nowMs);

    if (!Number.isSafeInteger(input.candidateVersion) || input.candidateVersion < 1) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: `candidateVersion must be a positive integer; received ${input.candidateVersion}.`,
      });
    }
    if (!SHA256_RE.test(input.candidateContentSha256)) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: "candidateContentSha256 must be a 64-character lowercase SHA-256 hex digest.",
      });
    }
    if (
      !Number.isSafeInteger(input.rollbackPointer.previousVersion) ||
      input.rollbackPointer.previousVersion < 1 ||
      !SHA256_RE.test(input.rollbackPointer.previousContentSha256)
    ) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message:
          "rollbackPointer must include a positive previousVersion and valid SHA-256 digest.",
      });
    }
    // R6 (S4-05 residual): Candidate version must strictly advance past previousVersion.
    if (input.candidateVersion <= input.rollbackPointer.previousVersion) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: `candidateVersion (${input.candidateVersion}) must be strictly greater than rollbackPointer.previousVersion (${input.rollbackPointer.previousVersion}).`,
      });
    }

    const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
    if (Option.isNone(proposalOpt) || proposalOpt.value.projectId !== input.projectId) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId: input.projectId,
        message: `Proposal ${input.proposalId} not found in project ${input.projectId}.`,
      });
    }
    const proposal = proposalOpt.value;

    yield* assertCurrentApproval(input);
    // F-5 / F-9: Canary project MUST belong strictly to `canary_project` in the proposal's split.
    yield* dataSplit
      .assertEntityInRole(
        proposal.splitManifestId,
        "project",
        input.canaryProjectId,
        "canary_project",
      )
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Canary project split check failed", { cause }),
        ),
        Effect.mapError(
          () =>
            new FactoryImprovementError({
              reason: "canary_project_not_in_split",
              projectId: input.projectId,
              message: `Canary project ${input.canaryProjectId} is not assigned to canary_project in split ${proposal.splitManifestId}.`,
            }),
        ),
      );

    yield* assertTargetVersions(input, proposal);

    const rollbackPointerJson = yield* serializeRollbackPointerOrFail(
      input.rollbackPointer,
      input.projectId,
    );

    rolloutSeq += 1;
    const rolloutId = CanaryRolloutId.make(
      `canary:${sha256Hex(
        `${input.proposalId}:${input.canaryProjectId}:${startedAtMs}:${rolloutSeq}:${NodeCrypto.randomUUID()}`,
      ).slice(0, 16)}`,
    );

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* assertCurrentApproval(input);
          yield* sql`
      INSERT INTO factory_canary_rollouts (
        rollout_id, project_id, proposal_id, canary_project_id, target_kind, target_ref,
        candidate_version, candidate_content_sha256, status, rollback_pointer_json,
        false_pass_count, run_count, rollback_reason, started_at_ms, ended_at_ms
      ) VALUES (
        ${rolloutId}, ${input.projectId}, ${input.proposalId}, ${input.canaryProjectId},
        ${proposal.targetKind}, ${proposal.targetRef},
        ${input.candidateVersion}, ${input.candidateContentSha256}, 'active',
        ${rollbackPointerJson}, 0, 0, NULL, ${startedAtMs}, NULL
      )
    `;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Start canary rollout", input.projectId)));

    yield* appendAuditEvent({
      actorId: input.actorId,
      projectId: input.canaryProjectId,
      category: "authoring",
      entityId: rolloutId,
      summary: `Started single-project canary ${rolloutId} for ${input.rollbackPointer.targetKind}:${input.rollbackPointer.targetRef} v${input.candidateVersion} (rollback pointer v${input.rollbackPointer.previousVersion})`,
      payloadDigestInput: `${rolloutId}|${input.proposalId}|${input.canaryProjectId}|${input.candidateVersion}|${rollbackPointerJson}`,
      createdAtMs: startedAtMs,
    });

    return {
      rolloutId,
      proposalId: input.proposalId,
      canaryProjectId: input.canaryProjectId,
      status: "active",
      rollbackPointer: input.rollbackPointer,
      candidateVersion: input.candidateVersion,
      candidateContentSha256: input.candidateContentSha256,
      falsePassCount: 0,
      runCount: 0,
      rollbackReason: null,
      startedAtMs,
      endedAtMs: null,
    } satisfies CanaryRolloutState;
  });

  const recordCanaryVerdict: CanaryVersionOverridePort["Service"]["recordCanaryVerdict"] =
    Effect.fn("CanaryController.recordCanaryVerdict")(function* (input: RecordCanaryVerdictInput) {
      const recordedAtMs = yield* currentTimeMs(input.nowMs);
      const costUsd = input.costUsd ?? 0;
      if (!Number.isFinite(costUsd) || costUsd < 0) {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          message: `Canary verdict costUsd must be a non-negative finite number; received ${costUsd}.`,
        });
      }

      const result = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<CanaryRolloutRow>`
              SELECT
                rollout_id, project_id, proposal_id, canary_project_id, target_kind, target_ref,
                candidate_version, candidate_content_sha256, status, rollback_pointer_json,
                false_pass_count, run_count, rollback_reason, started_at_ms, ended_at_ms
              FROM factory_canary_rollouts
              WHERE rollout_id = ${input.rolloutId}
              LIMIT 1
            `;
            const currentRow = rows[0];
            if (currentRow === undefined) {
              return yield* new FactoryImprovementError({
                reason: "not_found",
                message: `Canary rollout ${input.rolloutId} not found.`,
              });
            }
            if (currentRow.status !== "active") {
              return yield* new FactoryImprovementError({
                reason: "canary_already_closed",
                projectId: ProjectId.make(currentRow.canary_project_id),
                message: `Canary rollout ${input.rolloutId} is already ${currentRow.status}.`,
              });
            }

            const isFalsePassInt = input.isFalsePass ? 1 : 0;
            const isFalseFailureInt = input.isFalseFailure ? 1 : 0;
            const recurredInt = input.failureSignatureRecurred ? 1 : 0;

            yield* sql`
              INSERT INTO factory_canary_verdicts (
                rollout_id, run_id, is_false_pass, is_false_failure,
                cost_usd, failure_signature_recurred, recorded_at_ms
              ) VALUES (
                ${input.rolloutId}, ${input.runId}, ${isFalsePassInt}, ${isFalseFailureInt},
                ${costUsd}, ${recurredInt}, ${recordedAtMs}
              )
            `;

            const nextRunCount = currentRow.run_count + 1;
            const nextFalsePassCount = currentRow.false_pass_count + isFalsePassInt;
            const currentState = yield* rowToRolloutState(currentRow);

            // Non-negotiable F-9 invariant: automatic rollback on the VERY FIRST false pass.
            if (nextFalsePassCount >= 1) {
              const autoReason = `Automatic rollback triggered by false pass on run ${input.runId}.`;
              yield* sql`
                UPDATE factory_canary_rollouts
                SET status = 'auto_rolled_back',
                    false_pass_count = ${nextFalsePassCount},
                    run_count = ${nextRunCount},
                    rollback_reason = ${autoReason},
                    ended_at_ms = ${recordedAtMs}
                WHERE rollout_id = ${input.rolloutId}
              `;
              return {
                autoRolledBack: true as const,
                state: {
                  ...currentState,
                  status: "auto_rolled_back",
                  falsePassCount: nextFalsePassCount,
                  runCount: nextRunCount,
                  rollbackReason: autoReason,
                  endedAtMs: recordedAtMs,
                } satisfies CanaryRolloutState,
              };
            }

            yield* sql`
              UPDATE factory_canary_rollouts
              SET false_pass_count = ${nextFalsePassCount},
                  run_count = ${nextRunCount}
              WHERE rollout_id = ${input.rolloutId}
            `;

            return {
              autoRolledBack: false as const,
              state: {
                ...currentState,
                falsePassCount: nextFalsePassCount,
                runCount: nextRunCount,
              } satisfies CanaryRolloutState,
            };
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Record canary verdict")));

      if (result.autoRolledBack) {
        yield* appendAuditEvent({
          actorId: SYSTEM_ROLLBACK_ACTOR,
          projectId: result.state.canaryProjectId,
          category: "effect",
          entityId: result.state.rolloutId,
          summary: `Automatic canary rollback on first false pass (run ${input.runId}); restored ${result.state.rollbackPointer.targetKind}:${result.state.rollbackPointer.targetRef} v${result.state.rollbackPointer.previousVersion}`,
          payloadDigestInput: `${result.state.rolloutId}|auto_rolled_back|${input.runId}|${result.state.rollbackPointer.previousVersion}|${result.state.rollbackPointer.previousContentSha256}`,
          createdAtMs: recordedAtMs,
        });
      }

      return result.state;
    });

  const rollback: CanaryVersionOverridePort["Service"]["rollback"] = Effect.fn(
    "CanaryController.rollback",
  )(function* (rolloutId, reason, actorId, nowMsOverride) {
    const endedAtMs = yield* currentTimeMs(nowMsOverride);
    const trimmedReason = reason.trim();
    if (trimmedReason.length === 0) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        message: "Rollback reason must be non-empty.",
      });
    }

    const existingRows = yield* sql<CanaryRolloutRow>`
      SELECT
        rollout_id, project_id, proposal_id, canary_project_id, target_kind, target_ref,
        candidate_version, candidate_content_sha256, status, rollback_pointer_json,
        false_pass_count, run_count, rollback_reason, started_at_ms, ended_at_ms
      FROM factory_canary_rollouts
      WHERE rollout_id = ${rolloutId}
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Load canary rollout for manual rollback")));

    const existingRow = existingRows[0];
    if (existingRow === undefined) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        message: `Canary rollout ${rolloutId} not found.`,
      });
    }

    // R2-S4-23: Authorize manual rollback against the canary project where the rollout runs.
    yield* assertCanManualRollback(ProjectId.make(existingRow.canary_project_id), actorId);

    const updatedState = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<CanaryRolloutRow>`
            SELECT
              rollout_id, project_id, proposal_id, canary_project_id, target_kind, target_ref,
              candidate_version, candidate_content_sha256, status, rollback_pointer_json,
              false_pass_count, run_count, rollback_reason, started_at_ms, ended_at_ms
            FROM factory_canary_rollouts
            WHERE rollout_id = ${rolloutId}
            LIMIT 1
          `;
          const currentRow = rows[0];
          if (currentRow === undefined) {
            return yield* new FactoryImprovementError({
              reason: "not_found",
              message: `Canary rollout ${rolloutId} not found.`,
            });
          }
          if (currentRow.status !== "active") {
            return yield* new FactoryImprovementError({
              reason: "canary_already_closed",
              projectId: ProjectId.make(currentRow.canary_project_id),
              message: `Canary rollout ${rolloutId} is already ${currentRow.status}.`,
            });
          }

          yield* sql`
            UPDATE factory_canary_rollouts
            SET status = 'manual_rolled_back',
                rollback_reason = ${trimmedReason},
                ended_at_ms = ${endedAtMs}
            WHERE rollout_id = ${rolloutId}
          `;

          const currentState = yield* rowToRolloutState(currentRow);
          return {
            ...currentState,
            status: "manual_rolled_back",
            rollbackReason: trimmedReason,
            endedAtMs,
          } satisfies CanaryRolloutState;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Manual canary rollback")));

    yield* appendAuditEvent({
      actorId: actorId ?? SteeringAuthorId.make("owner:manual-rollback"),
      projectId: updatedState.canaryProjectId,
      category: "authoring",
      entityId: updatedState.rolloutId,
      summary: `Manual canary rollback (${trimmedReason}); restored ${updatedState.rollbackPointer.targetKind}:${updatedState.rollbackPointer.targetRef} v${updatedState.rollbackPointer.previousVersion}`,
      payloadDigestInput: `${updatedState.rolloutId}|manual_rolled_back|${trimmedReason}|${updatedState.rollbackPointer.previousVersion}|${updatedState.rollbackPointer.previousContentSha256}`,
      createdAtMs: endedAtMs,
    });

    return updatedState;
  });

  const promoteCanary: CanaryControllerServiceShape["promoteCanary"] = Effect.fn(
    "CanaryController.promoteCanary",
  )(function* (input: PromoteCanaryInput) {
    const endedAtMs = yield* currentTimeMs(input.nowMs);
    const existingRows = yield* sql<CanaryRolloutRow>`
      SELECT
        rollout_id, project_id, proposal_id, canary_project_id, target_kind, target_ref,
        candidate_version, candidate_content_sha256, status, rollback_pointer_json,
        false_pass_count, run_count, rollback_reason, started_at_ms, ended_at_ms
      FROM factory_canary_rollouts
      WHERE rollout_id = ${input.rolloutId}
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Load canary rollout for promotion")));

    const existingRow = existingRows[0];
    if (existingRow === undefined) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        message: `Canary rollout ${input.rolloutId} not found.`,
      });
    }

    const canaryProjectId = ProjectId.make(existingRow.canary_project_id);
    const proposalProjectId = ProjectId.make(existingRow.project_id);
    const promotedState = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<CanaryRolloutRow>`
            SELECT
              rollout_id, project_id, proposal_id, canary_project_id, target_kind, target_ref,
              candidate_version, candidate_content_sha256, status, rollback_pointer_json,
              false_pass_count, run_count, rollback_reason, started_at_ms, ended_at_ms
            FROM factory_canary_rollouts
            WHERE rollout_id = ${input.rolloutId}
            LIMIT 1
          `;
          const currentRow = rows[0];
          if (currentRow === undefined) {
            return yield* new FactoryImprovementError({
              reason: "not_found",
              message: `Canary rollout ${input.rolloutId} not found.`,
            });
          }
          if (currentRow.status !== "active") {
            return yield* new FactoryImprovementError({
              reason: "canary_already_closed",
              projectId: canaryProjectId,
              message: `Canary rollout ${input.rolloutId} is already ${currentRow.status}.`,
            });
          }
          const proposal = yield* assertCurrentApproval({
            proposalId: ProposalId.make(currentRow.proposal_id),
            projectId: proposalProjectId,
            canaryProjectId,
            actorId: input.actorId,
          });
          if (currentRow.run_count === 0) {
            return yield* new FactoryImprovementError({
              reason: "eval_not_passed",
              projectId: canaryProjectId,
              message: "Record a canary verdict before promoting this rollout.",
            });
          }
          if (currentRow.false_pass_count > 0) {
            return yield* new FactoryImprovementError({
              reason: "eval_not_passed",
              projectId: canaryProjectId,
              message: `Cannot promote canary rollout ${input.rolloutId} with ${currentRow.false_pass_count} false pass(es).`,
            });
          }

          const currentState = yield* rowToRolloutState(currentRow);
          yield* assertTargetVersions(
            { ...currentState, projectId: proposalProjectId, actorId: input.actorId },
            proposal,
          );

          yield* sql`
            UPDATE factory_canary_rollouts
            SET status = 'promoted',
                ended_at_ms = ${endedAtMs}
            WHERE rollout_id = ${input.rolloutId}
          `;

          return {
            ...currentState,
            status: "promoted",
            endedAtMs,
          } satisfies CanaryRolloutState;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Promote canary rollout", canaryProjectId)));

    yield* appendAuditEvent({
      actorId: input.actorId,
      projectId: promotedState.canaryProjectId,
      category: "authoring",
      entityId: promotedState.rolloutId,
      summary: `Promoted canary ${promotedState.rolloutId} for ${promotedState.rollbackPointer.targetKind}:${promotedState.rollbackPointer.targetRef} v${promotedState.candidateVersion}`,
      payloadDigestInput: `${promotedState.rolloutId}|promoted|${promotedState.candidateVersion}|${promotedState.candidateContentSha256}`,
      createdAtMs: endedAtMs,
    });

    return promotedState;
  });

  const getRollout: CanaryVersionOverridePort["Service"]["getRollout"] = Effect.fn(
    "CanaryController.getRollout",
  )(function* (rolloutId) {
    const rows = yield* sql<CanaryRolloutRow>`
      SELECT
        rollout_id, project_id, proposal_id, canary_project_id, target_kind, target_ref,
        candidate_version, candidate_content_sha256, status, rollback_pointer_json,
        false_pass_count, run_count, rollback_reason, started_at_ms, ended_at_ms
      FROM factory_canary_rollouts
      WHERE rollout_id = ${rolloutId}
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Get canary rollout")));

    if (rows[0] === undefined) return Option.none();
    return Option.some(yield* rowToRolloutState(rows[0]));
  });

  const service: CanaryControllerServiceShape = {
    resolveOverride,
    recordOwnerDecision: ownerGate.recordOwnerDecision,
    getOwnerDecision: ownerGate.getOwnerDecision,
    startCanary,
    recordCanaryVerdict,
    rollback,
    promoteCanary,
    getRollout,
  };
  return service;
});

export const layerWith = (
  options?: CanaryControllerOptions,
): Layer.Layer<
  CanaryVersionOverridePort,
  never,
  SqlClient.SqlClient | ProposalStorePort | DataSplitPort | OfflineEvalPort
> =>
  Layer.effect(
    CanaryVersionOverridePort,
    makeCanaryController(options).pipe(Effect.map((s) => CanaryVersionOverridePort.of(s))),
  );

export const layerWithController = (
  options?: CanaryControllerOptions,
): Layer.Layer<
  CanaryControllerService | CanaryVersionOverridePort,
  never,
  SqlClient.SqlClient | ProposalStorePort | DataSplitPort | OfflineEvalPort
> =>
  Layer.effectContext(
    makeCanaryController(options).pipe(
      Effect.map((service) =>
        Context.make(CanaryControllerService, service).pipe(
          Context.add(CanaryVersionOverridePort, CanaryVersionOverridePort.of(service)),
        ),
      ),
    ),
  );

export const layer: Layer.Layer<
  CanaryVersionOverridePort,
  never,
  SqlClient.SqlClient | ProposalStorePort | DataSplitPort | OfflineEvalPort
> = layerWith();
