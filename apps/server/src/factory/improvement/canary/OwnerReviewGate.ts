// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 digests for decision IDs and audit payloads.
import * as NodeCrypto from "node:crypto";

import { type ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  FactoryImprovementError,
  OfflineEvalId,
  type OwnerDecisionKind,
  type OwnerDecisionRecord,
  type PromotionScope,
  type ProposalId,
} from "@t3tools/contracts/factoryImprovement";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import { OrgRolePolicyPort } from "../../org/policies/OrgRolePolicyPort.ts";
import type { RecordOwnerDecisionInput } from "./CanaryVersionOverridePort.ts";
import { isReplayCheckedPass, OfflineEvalPort } from "../evaluation/OfflineEvalPort.ts";
import { ProposalStorePort } from "../proposals/ProposalStorePort.ts";

const isFactoryImprovementError = Schema.is(FactoryImprovementError);

const sha256Hex = (input: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

interface OwnerDecisionRow {
  readonly decision_id: string;
  readonly project_id: string;
  readonly proposal_id: string;
  readonly eval_id: string;
  readonly owner_id: string;
  readonly decision: OwnerDecisionKind;
  readonly allowed_scope: PromotionScope;
  readonly rationale: string;
  readonly decided_at_ms: number;
}

const rowToOwnerDecision = (row: OwnerDecisionRow): OwnerDecisionRecord => ({
  proposalId: row.proposal_id as ProposalId,
  evalId: OfflineEvalId.make(row.eval_id),
  ownerId: SteeringAuthorId.make(row.owner_id),
  decision: row.decision,
  allowedScope: row.allowed_scope,
  rationale: TrimmedNonEmptyString.make(row.rationale),
  decidedAtMs: row.decided_at_ms,
});

const mapStoreError =
  (operation: string, projectId?: ProjectId) =>
  (cause: unknown): FactoryImprovementError => {
    if (isFactoryImprovementError(cause)) return cause;
    return new FactoryImprovementError({
      reason: "store",
      message: `${operation} failed: ${String(cause)}`,
      ...(projectId !== undefined ? { projectId } : {}),
    });
  };

export interface OwnerReviewGateOptions {
  readonly now?: () => number;
  /**
   * Opt-in test escape hatch allowing owner authority checks when `OrgRolePolicyPort` is absent.
   * Production MUST fail closed (`false` / omitted; see S4-23).
   */
  readonly allowMissingRolePolicyForTests?: boolean;
  /**
   * R2-S4-26: Independent review gate — when `false` / omitted, an owner cannot approve their own
   * proposal (`ownerId === proposal.createdBy`). Set `true` only to explicitly opt out.
   */
  readonly allowSelfApproval?: boolean;
}

/**
 * F-8 Owner Review & Promotion Scope Gate:
 * Enforces owner-only authority (refusing pm/developer/gate_approver), requires passing F-7
 * offline evaluation prior to approval, validates cross-project sanitization scope, and persists
 * immutable owner decisions in SQLite.
 */
export class OwnerReviewGate extends Context.Service<
  OwnerReviewGate,
  {
    readonly recordOwnerDecision: (
      input: RecordOwnerDecisionInput,
    ) => Effect.Effect<OwnerDecisionRecord, FactoryImprovementError>;
    readonly getOwnerDecision: (
      proposalId: ProposalId,
    ) => Effect.Effect<Option.Option<OwnerDecisionRecord>, FactoryImprovementError>;
    readonly assertOwnerAuthority: (
      projectId: ProjectId,
      actorId: SteeringAuthorId,
    ) => Effect.Effect<void, FactoryImprovementError>;
  }
>()("t3/factory/improvement/canary/OwnerReviewGate") {}

export const makeOwnerReviewGateService = Effect.fn("OwnerReviewGate.make")(function* (
  options: OwnerReviewGateOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const proposalStore = yield* ProposalStorePort;
  const offlineEval = yield* OfflineEvalPort;
  const constructedOrgPolicy = yield* Effect.serviceOption(OrgRolePolicyPort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);

  let decisionSeq = 0;

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const assertOwnerAuthority: OwnerReviewGate["Service"]["assertOwnerAuthority"] = Effect.fn(
    "OwnerReviewGate.assertOwnerAuthority",
  )(function* (projectId, actorId) {
    if (actorId.trim().length === 0) {
      return yield* new FactoryImprovementError({
        reason: "not_permitted",
        projectId,
        message: "Owner actorId must be non-empty.",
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
        message: `No OrgRolePolicyPort available to authorize owner decision for actor ${actorId} on project ${projectId}.`,
      });
    }

    const authDecision = yield* orgPolicyOpt.value
      .authorize({
        actorId,
        projectId,
        action: "approve",
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: err.reason === "store" ? "store" : "not_permitted",
              projectId,
              message: `Owner authorization check failed: ${err.message}`,
            }),
        ),
      );

    if (!authDecision.allowed || !authDecision.matchedRoles.includes("owner")) {
      return yield* new FactoryImprovementError({
        reason: "not_permitted",
        projectId,
        message: `Actor ${actorId} must hold the project owner role to decide improvement promotions (matched roles: ${authDecision.matchedRoles.join(", ") || "none"}).`,
      });
    }
  });

  const recordOwnerDecision: OwnerReviewGate["Service"]["recordOwnerDecision"] = Effect.fn(
    "OwnerReviewGate.recordOwnerDecision",
  )(function* (input: RecordOwnerDecisionInput) {
    const decidedAtMs = yield* currentTimeMs(input.nowMs);
    yield* assertOwnerAuthority(input.projectId, input.ownerId);

    const rationale = input.rationale.trim();
    if (rationale.length === 0) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: "Owner decision rationale must be non-empty.",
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

    const evalReportOpt = yield* offlineEval.getReport(input.evalId);
    if (Option.isNone(evalReportOpt) || evalReportOpt.value.proposalId !== input.proposalId) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId: input.projectId,
        message: `Offline evaluation ${input.evalId} not found for proposal ${input.proposalId}.`,
      });
    }
    const evalReport = evalReportOpt.value;

    if (input.decision === "approve") {
      // R2-S4-26: Enforce independent review by rejecting owner self-approval unless explicitly opted in.
      if (options.allowSelfApproval !== true && input.ownerId === proposal.createdBy) {
        return yield* new FactoryImprovementError({
          reason: "not_permitted",
          projectId: input.projectId,
          message: `Owner ${input.ownerId} cannot self-approve proposal ${input.proposalId} (independent review required).`,
        });
      }

      if (evalReport.verdict !== "pass") {
        return yield* new FactoryImprovementError({
          reason: "eval_not_passed",
          projectId: input.projectId,
          message: `Cannot approve proposal ${input.proposalId}: offline evaluation ${input.evalId} has verdict "${evalReport.verdict}" (proposals are advisory-only until F-7 passes).`,
        });
      }
      if (!isReplayCheckedPass(evalReport)) {
        return yield* new FactoryImprovementError({
          reason: "eval_not_passed",
          projectId: input.projectId,
          message: `Cannot approve proposal ${input.proposalId}: offline evaluation ${input.evalId} passed before trials were checked for a fair comparison. Run the evaluation again.`,
        });
      }

      if (input.allowedScope === "cross_project_sanitized") {
        if (proposal.sanitizationVerified !== true) {
          return yield* new FactoryImprovementError({
            reason: "sanitization_failed",
            projectId: input.projectId,
            message: `Cannot approve cross-project promotion for ${input.proposalId}: sanitization verification is missing.`,
          });
        }
        if (proposal.requestedScope !== "cross_project_sanitized") {
          return yield* new FactoryImprovementError({
            reason: "invalid_input",
            projectId: input.projectId,
            message: `Cannot grant cross_project_sanitized scope for proposal ${input.proposalId} whose requestedScope is "${proposal.requestedScope}".`,
          });
        }
      }
    }

    decisionSeq += 1;
    const decisionId = `owner-dec:${sha256Hex(
      `${input.proposalId}:${input.evalId}:${decidedAtMs}:${decisionSeq}:${NodeCrypto.randomUUID()}`,
    ).slice(0, 16)}`;

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* assertOwnerAuthority(input.projectId, input.ownerId);
          const latest = yield* offlineEval.getLatestReportForProposal(input.proposalId);
          if (
            Option.isNone(latest) ||
            latest.value.evalId !== input.evalId ||
            latest.value.splitManifestId !== proposal.splitManifestId
          ) {
            return yield* new FactoryImprovementError({
              reason: "eval_not_passed",
              projectId: input.projectId,
              message: "The evaluation changed. Review the latest report before deciding.",
            });
          }
          yield* sql`
      INSERT INTO factory_proposal_owner_decisions (
        decision_id, project_id, proposal_id, eval_id, owner_id,
        decision, allowed_scope, rationale, decided_at_ms
      ) VALUES (
        ${decisionId}, ${input.projectId}, ${input.proposalId}, ${input.evalId},
        ${input.ownerId}, ${input.decision}, ${input.allowedScope}, ${rationale}, ${decidedAtMs}
      )
    `;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Persist owner proposal decision", input.projectId)));

    const auditLogOpt = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAuditLog,
    );
    if (Option.isSome(auditLogOpt)) {
      yield* auditLogOpt.value
        .append({
          actorId: input.ownerId,
          projectId: input.projectId,
          category: "approval",
          entityId: input.proposalId,
          summary: `Owner ${input.decision} proposal ${input.proposalId} (eval ${input.evalId}, scope ${input.allowedScope})`,
          payloadSha256: sha256Hex(
            `${decisionId}|${input.proposalId}|${input.evalId}|${input.decision}|${input.allowedScope}|${rationale}`,
          ),
          createdAtMs: decidedAtMs,
        })
        .pipe(Effect.ignore);
    }

    return {
      proposalId: input.proposalId,
      evalId: input.evalId,
      ownerId: input.ownerId,
      decision: input.decision,
      allowedScope: input.allowedScope,
      rationale: TrimmedNonEmptyString.make(rationale),
      decidedAtMs,
    } satisfies OwnerDecisionRecord;
  });

  const getOwnerDecision: OwnerReviewGate["Service"]["getOwnerDecision"] = Effect.fn(
    "OwnerReviewGate.getOwnerDecision",
  )(function* (proposalId) {
    const rows = yield* sql<OwnerDecisionRow>`
      SELECT
        decision_id, project_id, proposal_id, eval_id, owner_id,
        decision, allowed_scope, rationale, decided_at_ms
      FROM factory_proposal_owner_decisions
      WHERE proposal_id = ${proposalId}
      ORDER BY decided_at_ms DESC, rowid DESC
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Get owner proposal decision")));

    if (rows[0] === undefined) return Option.none();
    return Option.some(rowToOwnerDecision(rows[0]));
  });

  return OwnerReviewGate.of({
    recordOwnerDecision,
    getOwnerDecision,
    assertOwnerAuthority,
  });
});

export const layerWith = (
  options?: OwnerReviewGateOptions,
): Layer.Layer<OwnerReviewGate, never, SqlClient.SqlClient | ProposalStorePort | OfflineEvalPort> =>
  Layer.effect(OwnerReviewGate, makeOwnerReviewGateService(options));

export const layer: Layer.Layer<
  OwnerReviewGate,
  never,
  SqlClient.SqlClient | ProposalStorePort | OfflineEvalPort
> = layerWith();
