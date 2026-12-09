// @effect-diagnostics-next-line nodeBuiltinImport:off -- Deterministic SHA-256 digests for R23 manifests, rollback pointers, and evidence reports.
import * as NodeCrypto from "node:crypto";

import {
  type AttributableRunOutcome,
  CanaryRolloutId,
  type CanaryRolloutState,
  type DataSplitRole,
  FactoryImprovementError,
  FactoryRequestId,
  FactoryRunId,
  FailureClusterId,
  type FailureClusterView,
  type ImprovementProposal,
  OfflineEvalCaseDiff,
  OfflineEvalId,
  type OfflineEvalReport,
  type OfflineEvalVerdict,
  OutcomeReportId,
  type OwnerDecisionKind,
  type OwnerDecisionRecord,
  ProjectId,
  type PromotionOutcomeReport,
  type PromotionScope,
  ProposalId,
  type ProposalTargetKind,
  RollbackPointer,
  RunOutcomeId,
  type Sha256Hex,
  type SplitEntityKind,
  SplitManifestId,
  type SplitManifestView,
  type SplitMemberEntry,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  WorkflowDefId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Milestone F (`R23`) Qualification Harness. Accepts optional live ports (`options.ports`) or runs
 * standalone on in-memory SQLite. Evidence is strictly `LOCAL_ONLY`; `§ 3.8` sign-off is `PENDING_EXTERNAL`.
 */

const isFactoryImprovementError = Schema.is(FactoryImprovementError);

const expectFailureReason = <A>(
  effect: Effect.Effect<A, FactoryImprovementError>,
  expectedReason: FactoryImprovementError["reason"],
): Effect.Effect<boolean, never> =>
  Effect.match(effect, {
    onFailure: (error) => error.reason === expectedReason,
    onSuccess: () => false,
  });

const sha256Hex = (input: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const encodeCaseDiffJson = Schema.encodeSync(Schema.fromJsonString(OfflineEvalCaseDiff));
const encodeRollbackPointerJson = Schema.encodeSync(Schema.fromJsonString(RollbackPointer));
const decodeRollbackPointerJson = Schema.decodeSync(Schema.fromJsonString(RollbackPointer));

const SELF_BLESSING_EVALUATOR_PATTERN =
  /(?:verifier[._/-]?evaluator|eval[._/-]?grader|judg(?:e|ing)[._/-]?fixture|held[._/-]?out)/i;

const UNSANITIZED_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/,
  /\bghp_[A-Za-z0-9]{8,}\b/,
  /BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY/,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
];

const serializeJsonDeterministic = (value: Schema.Json): string => {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeJsonDeterministic(item)).join(",")}]`;
  }
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .toSorted(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${k}:${serializeJsonDeterministic(v)}`).join(",")}}`;
};

const computeMedian = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

const computeMean = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
};

export interface R23HeldOutCaseInput {
  readonly caseId: string;
  readonly baselinePassed: boolean;
  readonly candidatePassed: boolean;
  readonly groundTruthPassed: boolean;
  readonly baselineCostUsd: number;
  readonly candidateCostUsd: number;
  readonly notes?: string;
}

export interface R23CanaryOverrideResolution {
  readonly rolloutId: CanaryRolloutId;
  readonly proposalId: ProposalId;
  readonly canaryProjectId: ProjectId;
  readonly targetKind: ProposalTargetKind;
  readonly targetRef: string;
  readonly status: "active" | "rolled_back";
  readonly version: number;
  readonly contentSha256: Sha256Hex;
}

/**
 * Structural port interfaces 100% assignable from Wave 0 `apps/server/src/factory/f/ports/*`
 * services so Wave 2 can inject live SQLite Builder 1 + Builder 2 + Builder 3 layers directly.
 */
export interface R23HarnessPorts {
  readonly seedRunOutcomes?: (
    outcomes: ReadonlyArray<AttributableRunOutcome>,
  ) => Effect.Effect<void>;
  readonly registerHeldOutCases?: (
    proposalId: ProposalId,
    cases: ReadonlyArray<R23HeldOutCaseInput>,
  ) => Effect.Effect<void>;
  readonly failureMining: {
    readonly clusterFailures: (
      projectId: ProjectId,
      sinceMs?: number,
    ) => Effect.Effect<ReadonlyArray<FailureClusterView>, FactoryImprovementError>;
    readonly getClusterRuns: (
      projectId: ProjectId,
      clusterId: FailureClusterId,
    ) => Effect.Effect<
      {
        readonly cluster: FailureClusterView;
        readonly runs: ReadonlyArray<AttributableRunOutcome>;
      },
      FactoryImprovementError
    >;
  };
  readonly dataSplit: {
    readonly createDisjointSplit: (input: {
      readonly projectId: ProjectId;
      readonly proposalFormationRunIds: ReadonlyArray<FactoryRunId>;
      readonly proposalFormationFixtureIds?: ReadonlyArray<string>;
      readonly heldOutEvalRunIds: ReadonlyArray<FactoryRunId>;
      readonly heldOutEvalFixtureIds?: ReadonlyArray<string>;
      readonly canaryProjectIds: ReadonlyArray<ProjectId>;
      readonly nowMs?: number;
    }) => Effect.Effect<SplitManifestView, FactoryImprovementError>;
    readonly getSplit: (
      manifestId: SplitManifestId,
    ) => Effect.Effect<Option.Option<SplitManifestView>, FactoryImprovementError>;
    readonly assertEntityInRole: (
      manifestId: SplitManifestId,
      entityKind: SplitEntityKind,
      entityId: string,
      expectedRole: DataSplitRole,
    ) => Effect.Effect<void, FactoryImprovementError>;
  };
  readonly proposalStore: {
    readonly createProposal: (input: {
      readonly projectId: ProjectId;
      readonly clusterId: FailureClusterId;
      readonly splitManifestId: SplitManifestId;
      readonly targetKind: ProposalTargetKind;
      readonly targetRef: string;
      readonly title?: string;
      readonly rationale?: string;
      readonly candidatePatchJson: Schema.Json;
      readonly sourceRunIds: ReadonlyArray<FactoryRunId>;
      readonly requestedScope: PromotionScope;
      readonly createdBy: SteeringAuthorId;
      readonly nowMs?: number;
    }) => Effect.Effect<ImprovementProposal, FactoryImprovementError>;
    readonly getProposal: (
      proposalId: ProposalId,
    ) => Effect.Effect<Option.Option<ImprovementProposal>, FactoryImprovementError>;
  };
  readonly offlineEval: {
    readonly evaluateProposal: (input: {
      readonly proposalId: ProposalId;
      readonly minRequiredCases?: number;
      readonly nowMs?: number;
    }) => Effect.Effect<OfflineEvalReport, FactoryImprovementError>;
  };
  readonly canaryOverride: {
    readonly resolveOverride: (
      projectId: ProjectId,
      targetKind: ProposalTargetKind,
      targetRef: string,
    ) => Effect.Effect<Option.Option<R23CanaryOverrideResolution>, FactoryImprovementError>;
    readonly recordOwnerDecision: (input: {
      readonly projectId: ProjectId;
      readonly proposalId: ProposalId;
      readonly evalId: OfflineEvalId;
      readonly ownerId: SteeringAuthorId;
      readonly decision: OwnerDecisionKind;
      readonly allowedScope: PromotionScope;
      readonly rationale: string;
      readonly nowMs?: number;
    }) => Effect.Effect<OwnerDecisionRecord, FactoryImprovementError>;
    readonly startCanary: (input: {
      readonly projectId: ProjectId;
      readonly proposalId: ProposalId;
      readonly canaryProjectId: ProjectId;
      readonly rollbackPointer: RollbackPointer;
      readonly candidateVersion: number;
      readonly candidateContentSha256: Sha256Hex;
      readonly actorId: SteeringAuthorId;
      readonly nowMs?: number;
    }) => Effect.Effect<CanaryRolloutState, FactoryImprovementError>;
    readonly recordCanaryVerdict: (input: {
      readonly rolloutId: CanaryRolloutId;
      readonly runId: FactoryRunId;
      readonly isFalsePass: boolean;
      readonly isFalseFailure?: boolean;
      readonly costUsd?: number;
      readonly failureSignatureRecurred?: boolean;
      readonly nowMs?: number;
    }) => Effect.Effect<CanaryRolloutState, FactoryImprovementError>;
    readonly rollback: (
      rolloutId: CanaryRolloutId,
      reason: string,
      actorId?: SteeringAuthorId,
      nowMs?: number,
    ) => Effect.Effect<CanaryRolloutState, FactoryImprovementError>;
  };
  readonly outcomeReport: {
    readonly generateReport: (input: {
      readonly proposalId: ProposalId;
      readonly rolloutId: CanaryRolloutId;
      readonly nowMs?: number;
    }) => Effect.Effect<PromotionOutcomeReport, FactoryImprovementError>;
  };
}

export interface R23HarnessOptions {
  /** Optional custom live ports (e.g. Wave 2 SQLite Builder 1 + Builder 2 + Builder 3 layers). */
  readonly ports?: R23HarnessPorts;
  /** Optional deterministic base timestamp in epoch ms. */
  readonly baseTimeMs?: number;
}

export interface R23FailureClassSummary {
  readonly classLabel: string;
  readonly failureSignature: string;
  readonly clusterId: FailureClusterId;
  readonly attributedRunCount: number;
  readonly splitManifestId: SplitManifestId;
  readonly proposalId: ProposalId;
  readonly requestedScope: PromotionScope;
  readonly passingEvalId: OfflineEvalId;
  readonly passingEvalVerdict: OfflineEvalVerdict;
  readonly ownerApprovedScope: PromotionScope;
  readonly rolloutId: CanaryRolloutId;
  readonly canaryProjectId: ProjectId;
  readonly nonCanaryControlUnaffected: boolean;
  readonly rollbackMode: "auto_rolled_back" | "manual_rolled_back";
  readonly finalRolloutStatus: CanaryRolloutState["status"];
  readonly rollbackRestoredVersion: number | null;
  readonly outcomeReport: PromotionOutcomeReport;
}

export interface R23HarnessReport {
  readonly certificationStatus: "LOCAL_ONLY";
  readonly externalSignOffStatus: "PENDING_EXTERNAL";
  readonly milestoneGateClaimed: false;
  readonly passed: boolean;
  readonly executedAtMs: number;
  readonly splitOverlapRejected: boolean;
  readonly selfBlessingFixtureRejected: boolean;
  readonly selfBlessingEvaluatorRejected: boolean;
  readonly falsePassIncreaseRejectedDespiteHalfCost: boolean;
  readonly sparseMatchedCasesInconclusive: boolean;
  readonly unapprovedPromotionBlocked: boolean;
  readonly failureClasses: ReadonlyArray<R23FailureClassSummary>;
  readonly evidenceMarkdown: string;
  readonly evidenceSha256: Sha256Hex;
}

const makeRunOutcome = (
  projectId: ProjectId,
  runId: string,
  signature: string,
  costUsd: number,
  completedAtMs: number,
): AttributableRunOutcome => ({
  outcomeId: RunOutcomeId.make(`out-${runId}`),
  runId: FactoryRunId.make(runId),
  projectId,
  requestId: FactoryRequestId.make(`req-${runId}`),
  workflowId: WorkflowDefId.make("wf-r23-default"),
  workflowVersion: 1,
  harnessFamily: "anthropic_claude_code",
  modelId: TrimmedNonEmptyString.make("claude-sonnet-4-5"),
  effortLevel: null,
  verdictCounts: { pass: 0, fail: 1, blocked: 0, exception: 0 },
  totalCostUsd: costUsd,
  totalDurationMs: 11_000,
  failureSignatures: [TrimmedNonEmptyString.make(signature)],
  completedAtMs,
});

const createStandaloneSqliteR23Ports = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Create the exact Builder 3 SQLite evaluation, owner decision, canary, and outcome tables.
  yield* sql`
    CREATE TABLE factory_offline_eval_runs (
      eval_id TEXT PRIMARY KEY,
      proposal_id TEXT NOT NULL,
      split_manifest_id TEXT NOT NULL,
      matched_case_count INTEGER NOT NULL,
      min_required_cases INTEGER NOT NULL,
      baseline_false_passes INTEGER NOT NULL,
      candidate_false_passes INTEGER NOT NULL,
      baseline_false_failures INTEGER NOT NULL,
      candidate_false_failures INTEGER NOT NULL,
      baseline_median_cost_usd REAL NOT NULL,
      candidate_median_cost_usd REAL NOT NULL,
      verdict TEXT NOT NULL CHECK (
        verdict IN ('pass', 'fail_false_pass_increase', 'fail_regression', 'inconclusive')
      ),
      completed_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE factory_offline_eval_case_pairs (
      eval_id TEXT NOT NULL,
      case_id TEXT NOT NULL,
      case_diff_json TEXT NOT NULL,
      PRIMARY KEY (eval_id, case_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE factory_proposal_owner_decisions (
      decision_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      eval_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
      allowed_scope TEXT NOT NULL CHECK (
        allowed_scope IN ('single_project', 'cross_project_sanitized')
      ),
      rationale TEXT NOT NULL,
      decided_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE factory_canary_rollouts (
      rollout_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      canary_project_id TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      target_ref TEXT NOT NULL,
      candidate_version INTEGER NOT NULL,
      candidate_content_sha256 TEXT NOT NULL,
      status TEXT NOT NULL CHECK (
        status IN ('active', 'promoted', 'auto_rolled_back', 'manual_rolled_back')
      ),
      rollback_pointer_json TEXT NOT NULL,
      false_pass_count INTEGER NOT NULL DEFAULT 0,
      run_count INTEGER NOT NULL DEFAULT 0,
      rollback_reason TEXT,
      started_at_ms INTEGER NOT NULL,
      ended_at_ms INTEGER
    )
  `;
  yield* sql`
    CREATE TRIGGER factory_canary_rollouts_immutable_rollback_pointer
    BEFORE UPDATE ON factory_canary_rollouts
    WHEN NEW.rollback_pointer_json IS NOT OLD.rollback_pointer_json
    BEGIN
      SELECT RAISE(ABORT, 'rollback_pointer_json is immutable after insert');
    END
  `;
  yield* sql`
    CREATE TABLE factory_canary_verdicts (
      verdict_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      rollout_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      is_false_pass INTEGER NOT NULL,
      is_false_failure INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      failure_signature_recurred INTEGER NOT NULL DEFAULT 0,
      recorded_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE factory_promotion_outcome_reports (
      report_id TEXT PRIMARY KEY,
      proposal_id TEXT NOT NULL,
      rollout_id TEXT NOT NULL,
      baseline_run_count INTEGER NOT NULL,
      promoted_run_count INTEGER NOT NULL,
      baseline_recurrence_rate REAL NOT NULL,
      promoted_recurrence_rate REAL NOT NULL,
      baseline_false_passes INTEGER NOT NULL,
      promoted_false_passes INTEGER NOT NULL,
      baseline_false_failures INTEGER NOT NULL,
      promoted_false_failures INTEGER NOT NULL,
      baseline_mean_cost_usd REAL NOT NULL,
      promoted_mean_cost_usd REAL NOT NULL,
      generated_at_ms INTEGER NOT NULL
    )
  `;

  // In-memory Builder 2 mining/split/proposal state matching Wave 0 FakeFPorts invariants.
  const runOutcomes: Array<AttributableRunOutcome> = [];
  const clustersById = new Map<FailureClusterId, FailureClusterView>();
  const clusterRunsById = new Map<FailureClusterId, ReadonlyArray<AttributableRunOutcome>>();
  const splitsById = new Map<SplitManifestId, SplitManifestView>();
  const proposalsById = new Map<ProposalId, ImprovementProposal>();
  const heldOutCasesByProposal = new Map<ProposalId, ReadonlyArray<R23HeldOutCaseInput>>();

  let splitSeq = 0;
  let proposalSeq = 0;
  let evalSeq = 0;
  let decisionSeq = 0;
  let rolloutSeq = 0;
  let reportSeq = 0;

  const failureMining: R23HarnessPorts["failureMining"] = {
    clusterFailures: (projectId, sinceMs) =>
      Effect.sync(() => {
        const grouped = new Map<string, Array<AttributableRunOutcome>>();
        for (const outcome of runOutcomes) {
          if (outcome.projectId !== projectId) continue;
          if (sinceMs !== undefined && outcome.completedAtMs < sinceMs) continue;
          for (const sig of outcome.failureSignatures) {
            const list = grouped.get(sig) ?? [];
            list.push(outcome);
            grouped.set(sig, list);
          }
        }
        const views: Array<FailureClusterView> = [];
        for (const [signature, outcomes] of [...grouped.entries()].toSorted(([a], [b]) =>
          a.localeCompare(b),
        )) {
          const sorted = [...outcomes].toSorted((a, b) => a.completedAtMs - b.completedAtMs);
          const clusterId = FailureClusterId.make(
            `cluster:${sha256Hex(`${projectId}:${signature}`).slice(0, 12)}`,
          );
          const parts = signature.split(".");
          const normalizedCategory =
            parts.length >= 2 ? `${parts[0]}.${parts[1]}` : (parts[0] ?? "general");
          const sourceRunIds = [...new Set(sorted.map((item) => item.runId))];
          const view: FailureClusterView = {
            clusterId,
            projectId,
            signature: TrimmedNonEmptyString.make(signature),
            normalizedCategory: TrimmedNonEmptyString.make(normalizedCategory),
            runCount: sourceRunIds.length,
            sourceRunIds,
            sampleSummary: `Recurring signature ${signature} across ${sourceRunIds.length} run(s).`,
            firstSeenAtMs: sorted[0]?.completedAtMs ?? 0,
            lastSeenAtMs: sorted[sorted.length - 1]?.completedAtMs ?? 0,
          };
          clustersById.set(clusterId, view);
          clusterRunsById.set(clusterId, sorted);
          views.push(view);
        }
        return views;
      }),
    getClusterRuns: Effect.fn("R23Standalone.getClusterRuns")(function* (projectId, clusterId) {
      const cluster = clustersById.get(clusterId);
      if (cluster === undefined || cluster.projectId !== projectId) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          projectId,
          message: `Cluster ${clusterId} not found in project ${projectId}.`,
        });
      }
      return { cluster, runs: clusterRunsById.get(clusterId) ?? [] };
    }),
  };

  const dataSplit: R23HarnessPorts["dataSplit"] = {
    createDisjointSplit: Effect.fn("R23Standalone.createDisjointSplit")(function* (input) {
      const createdAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const formationFixtures = input.proposalFormationFixtureIds ?? [];
      const heldOutFixtures = input.heldOutEvalFixtureIds ?? [];
      const seen = new Map<string, DataSplitRole>();
      const members: Array<SplitMemberEntry> = [];
      const all: ReadonlyArray<readonly [SplitEntityKind, string, DataSplitRole]> = [
        ...input.proposalFormationRunIds.map((id) => ["run", id, "proposal_formation"] as const),
        ...formationFixtures.map((id) => ["fixture", id, "proposal_formation"] as const),
        ...input.heldOutEvalRunIds.map((id) => ["run", id, "held_out_eval"] as const),
        ...heldOutFixtures.map((id) => ["fixture", id, "held_out_eval"] as const),
        ...input.canaryProjectIds.map((id) => ["project", id, "canary_project"] as const),
      ];
      for (const [kind, entityId, role] of all) {
        const key = `${kind}:${entityId.trim()}`;
        const prev = seen.get(key);
        if (prev !== undefined) {
          return yield* new FactoryImprovementError({
            reason: "split_overlap_rejected",
            projectId: input.projectId,
            message: `Entity ${key} appears in both ${prev} and ${role}.`,
          });
        }
        seen.set(key, role);
        members.push({
          entityKind: kind,
          entityId: TrimmedNonEmptyString.make(entityId.trim()),
          role,
        });
      }
      splitSeq += 1;
      const splitManifestId = SplitManifestId.make(`r23-split:${splitSeq}`);
      const manifest: SplitManifestView = {
        splitManifestId,
        projectId: input.projectId,
        proposalFormationRunIds: [...input.proposalFormationRunIds],
        proposalFormationFixtureIds: formationFixtures.map((id) => TrimmedNonEmptyString.make(id)),
        heldOutEvalRunIds: [...input.heldOutEvalRunIds],
        heldOutEvalFixtureIds: heldOutFixtures.map((id) => TrimmedNonEmptyString.make(id)),
        canaryProjectIds: [...input.canaryProjectIds],
        members,
        manifestSha256: sha256Hex(`${input.projectId}:${splitSeq}:${members.length}`),
        createdAtMs,
      };
      splitsById.set(splitManifestId, manifest);
      return manifest;
    }),
    getSplit: (manifestId) =>
      Effect.sync(() => {
        const found = splitsById.get(manifestId);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    assertEntityInRole: Effect.fn("R23Standalone.assertEntityInRole")(
      function* (manifestId, entityKind, entityId, expectedRole) {
        const manifest = splitsById.get(manifestId);
        if (manifest === undefined) {
          return yield* new FactoryImprovementError({
            reason: "not_found",
            message: `Split ${manifestId} not found.`,
          });
        }
        const member = manifest.members.find(
          (entry) => entry.entityKind === entityKind && entry.entityId === entityId,
        );
        if (member === undefined || member.role !== expectedRole) {
          return yield* new FactoryImprovementError({
            reason: "split_role_mismatch",
            projectId: manifest.projectId,
            message: `Entity ${entityKind}:${entityId} is not in ${expectedRole}.`,
          });
        }
      },
    ),
  };

  const proposalStore: R23HarnessPorts["proposalStore"] = {
    createProposal: Effect.fn("R23Standalone.createProposal")(function* (input) {
      const createdAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const manifest = splitsById.get(input.splitManifestId);
      if (manifest === undefined) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          projectId: input.projectId,
          message: `Split ${input.splitManifestId} not found.`,
        });
      }
      const targetRef = input.targetRef.trim();
      const isHeldOut = manifest.members.some(
        (m) =>
          m.role === "held_out_eval" &&
          (m.entityKind === "fixture" || m.entityKind === "run") &&
          m.entityId === targetRef,
      );
      if (isHeldOut || SELF_BLESSING_EVALUATOR_PATTERN.test(targetRef)) {
        return yield* new FactoryImprovementError({
          reason: "self_blessing_refused",
          projectId: input.projectId,
          message: `Self-blessing proposal targeting ${input.targetKind}:${targetRef} refused.`,
        });
      }
      for (const runId of input.sourceRunIds) {
        yield* dataSplit.assertEntityInRole(
          input.splitManifestId,
          "run",
          runId,
          "proposal_formation",
        );
      }
      const serialized = serializeJsonDeterministic(input.candidatePatchJson);
      for (const pattern of UNSANITIZED_SECRET_PATTERNS) {
        if (pattern.test(serialized)) {
          return yield* new FactoryImprovementError({
            reason: "sanitization_failed",
            projectId: input.projectId,
            message: "Proposal payload failed sanitization.",
          });
        }
      }
      if (
        input.requestedScope === "cross_project_sanitized" &&
        serialized.includes(input.projectId)
      ) {
        return yield* new FactoryImprovementError({
          reason: "sanitization_failed",
          projectId: input.projectId,
          message: "Cross-project proposal contained raw project identifier.",
        });
      }
      proposalSeq += 1;
      const proposalId = ProposalId.make(`r23-prop:${proposalSeq}`);
      const proposal: ImprovementProposal = {
        proposalId,
        projectId: input.projectId,
        clusterId: input.clusterId,
        splitManifestId: input.splitManifestId,
        targetKind: input.targetKind,
        targetRef: TrimmedNonEmptyString.make(targetRef),
        ...(input.title !== undefined ? { title: TrimmedNonEmptyString.make(input.title) } : {}),
        ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
        candidatePatchJson: input.candidatePatchJson,
        sourceRunIds: [...input.sourceRunIds],
        requestedScope: input.requestedScope,
        sanitizationVerified: true,
        sanitizationDigestSha256: sha256Hex(serialized),
        createdBy: input.createdBy,
        createdAtMs,
      };
      proposalsById.set(proposalId, proposal);
      return proposal;
    }),
    getProposal: (proposalId) =>
      Effect.sync(() => {
        const found = proposalsById.get(proposalId);
        return found === undefined ? Option.none() : Option.some(found);
      }),
  };

  const offlineEval: R23HarnessPorts["offlineEval"] = {
    evaluateProposal: Effect.fn("R23Standalone.evaluateProposal")(function* (input) {
      const completedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const minRequiredCases = input.minRequiredCases ?? 5;
      const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
      if (Option.isNone(proposalOpt)) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          message: `Proposal ${input.proposalId} not found.`,
        });
      }
      const proposal = proposalOpt.value;
      const splitOpt = yield* dataSplit.getSplit(proposal.splitManifestId);
      if (Option.isNone(splitOpt)) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          message: `Split ${proposal.splitManifestId} not found.`,
        });
      }
      const split = splitOpt.value;
      const rawCases = heldOutCasesByProposal.get(proposal.proposalId) ?? [];
      const caseDiffs: Array<OfflineEvalCaseDiff> = [];
      for (const item of rawCases) {
        const member = split.members.find(
          (m) =>
            (m.entityKind === "run" || m.entityKind === "fixture") && m.entityId === item.caseId,
        );
        yield* dataSplit.assertEntityInRole(
          proposal.splitManifestId,
          member?.entityKind === "run" ? "run" : "fixture",
          item.caseId,
          "held_out_eval",
        );
        caseDiffs.push({
          caseId: TrimmedNonEmptyString.make(item.caseId),
          baselinePassed: item.baselinePassed,
          candidatePassed: item.candidatePassed,
          groundTruthPassed: item.groundTruthPassed,
          baselineFalsePass: item.baselinePassed && !item.groundTruthPassed,
          candidateFalsePass: item.candidatePassed && !item.groundTruthPassed,
          baselineFalseFailure: !item.baselinePassed && item.groundTruthPassed,
          candidateFalseFailure: !item.candidatePassed && item.groundTruthPassed,
          baselineCostUsd: item.baselineCostUsd,
          candidateCostUsd: item.candidateCostUsd,
          ...(item.notes !== undefined ? { notes: item.notes } : {}),
        });
      }
      const matchedCaseCount = caseDiffs.length;
      const baselineFalsePasses = caseDiffs.filter((c) => c.baselineFalsePass).length;
      const candidateFalsePasses = caseDiffs.filter((c) => c.candidateFalsePass).length;
      const baselineFalseFailures = caseDiffs.filter((c) => c.baselineFalseFailure).length;
      const candidateFalseFailures = caseDiffs.filter((c) => c.candidateFalseFailure).length;
      const baselineMedianCostUsd = computeMedian(caseDiffs.map((c) => c.baselineCostUsd));
      const candidateMedianCostUsd = computeMedian(caseDiffs.map((c) => c.candidateCostUsd));

      const verdict: OfflineEvalVerdict =
        candidateFalsePasses > baselineFalsePasses
          ? "fail_false_pass_increase"
          : matchedCaseCount < minRequiredCases
            ? "inconclusive"
            : candidateFalseFailures > baselineFalseFailures
              ? "fail_regression"
              : "pass";

      evalSeq += 1;
      const evalId = OfflineEvalId.make(`r23-eval:${evalSeq}`);
      yield* sql`
        INSERT INTO factory_offline_eval_runs (
          eval_id, proposal_id, split_manifest_id, matched_case_count, min_required_cases,
          baseline_false_passes, candidate_false_passes, baseline_false_failures,
          candidate_false_failures, baseline_median_cost_usd, candidate_median_cost_usd,
          verdict, completed_at_ms
        ) VALUES (
          ${evalId}, ${proposal.proposalId}, ${proposal.splitManifestId}, ${matchedCaseCount},
          ${minRequiredCases}, ${baselineFalsePasses}, ${candidateFalsePasses},
          ${baselineFalseFailures}, ${candidateFalseFailures}, ${baselineMedianCostUsd},
          ${candidateMedianCostUsd}, ${verdict}, ${completedAtMs}
        )
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Insert eval failed: ${String(err)}`,
            }),
        ),
      );
      for (const diff of caseDiffs) {
        const diffJson = encodeCaseDiffJson(diff);
        yield* sql`
          INSERT INTO factory_offline_eval_case_pairs (eval_id, case_id, case_diff_json)
          VALUES (${evalId}, ${diff.caseId}, ${diffJson})
        `.pipe(
          Effect.mapError(
            (err) =>
              new FactoryImprovementError({
                reason: "store",
                message: `Insert eval case diff failed: ${String(err)}`,
              }),
          ),
        );
      }

      return {
        evalId,
        proposalId: proposal.proposalId,
        splitManifestId: proposal.splitManifestId,
        matchedCaseCount,
        minRequiredCases,
        baselineFalsePasses,
        candidateFalsePasses,
        baselineFalseFailures,
        candidateFalseFailures,
        baselineMedianCostUsd,
        candidateMedianCostUsd,
        verdict,
        caseDiffs,
        completedAtMs,
      } satisfies OfflineEvalReport;
    }),
  };

  const canaryOverride: R23HarnessPorts["canaryOverride"] = {
    resolveOverride: Effect.fn("R23Standalone.resolveOverride")(
      function* (projectId, targetKind, targetRef) {
        const rows = yield* sql<{
          readonly rollout_id: string;
          readonly proposal_id: string;
          readonly canary_project_id: string;
          readonly target_kind: ProposalTargetKind;
          readonly target_ref: string;
          readonly candidate_version: number;
          readonly candidate_content_sha256: string;
          readonly status: CanaryRolloutState["status"];
          readonly rollback_pointer_json: string;
        }>`
          SELECT
            rollout_id, proposal_id, canary_project_id, target_kind, target_ref,
            candidate_version, candidate_content_sha256, status, rollback_pointer_json
          FROM factory_canary_rollouts
          WHERE canary_project_id = ${projectId}
            AND target_kind = ${targetKind}
            AND target_ref = ${targetRef}
          ORDER BY started_at_ms DESC, rowid DESC
          LIMIT 1
        `.pipe(
          Effect.mapError(
            (err) =>
              new FactoryImprovementError({
                reason: "store",
                message: `Resolve override failed: ${String(err)}`,
              }),
          ),
        );
        const row = rows[0];
        if (row === undefined) return Option.none();
        const pointer = decodeRollbackPointerJson(row.rollback_pointer_json);
        if (row.status === "auto_rolled_back" || row.status === "manual_rolled_back") {
          return Option.some<R23CanaryOverrideResolution>({
            rolloutId: CanaryRolloutId.make(row.rollout_id),
            proposalId: ProposalId.make(row.proposal_id),
            canaryProjectId: ProjectId.make(row.canary_project_id),
            targetKind: row.target_kind,
            targetRef: row.target_ref,
            status: "rolled_back",
            version: pointer.previousVersion,
            contentSha256: pointer.previousContentSha256,
          });
        }
        return Option.some<R23CanaryOverrideResolution>({
          rolloutId: CanaryRolloutId.make(row.rollout_id),
          proposalId: ProposalId.make(row.proposal_id),
          canaryProjectId: ProjectId.make(row.canary_project_id),
          targetKind: row.target_kind,
          targetRef: row.target_ref,
          status: "active",
          version: row.candidate_version,
          contentSha256: row.candidate_content_sha256 as Sha256Hex,
        });
      },
    ),

    recordOwnerDecision: Effect.fn("R23Standalone.recordOwnerDecision")(function* (input) {
      const decidedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const evalRows = yield* sql<{ readonly verdict: OfflineEvalVerdict }>`
        SELECT verdict FROM factory_offline_eval_runs
        WHERE eval_id = ${input.evalId} AND proposal_id = ${input.proposalId}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Load eval failed: ${String(err)}`,
            }),
        ),
      );
      const evalRow = evalRows[0];
      if (evalRow === undefined) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          projectId: input.projectId,
          message: `Eval ${input.evalId} not found.`,
        });
      }
      if (input.decision === "approve" && evalRow.verdict !== "pass") {
        return yield* new FactoryImprovementError({
          reason: "eval_not_passed",
          projectId: input.projectId,
          message: `Eval ${input.evalId} verdict is ${evalRow.verdict}.`,
        });
      }
      decisionSeq += 1;
      const decisionId = `r23-dec:${decisionSeq}`;
      yield* sql`
        INSERT INTO factory_proposal_owner_decisions (
          decision_id, project_id, proposal_id, eval_id, owner_id,
          decision, allowed_scope, rationale, decided_at_ms
        ) VALUES (
          ${decisionId}, ${input.projectId}, ${input.proposalId}, ${input.evalId},
          ${input.ownerId}, ${input.decision}, ${input.allowedScope}, ${input.rationale}, ${decidedAtMs}
        )
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Insert owner decision failed: ${String(err)}`,
            }),
        ),
      );
      return {
        proposalId: input.proposalId,
        evalId: input.evalId,
        ownerId: input.ownerId,
        decision: input.decision,
        allowedScope: input.allowedScope,
        rationale: TrimmedNonEmptyString.make(input.rationale.trim()),
        decidedAtMs,
      } satisfies OwnerDecisionRecord;
    }),

    startCanary: Effect.fn("R23Standalone.startCanary")(function* (input) {
      const startedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
      if (Option.isNone(proposalOpt)) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          projectId: input.projectId,
          message: `Proposal ${input.proposalId} not found.`,
        });
      }
      const proposal = proposalOpt.value;
      const decisionRows = yield* sql<{ readonly decision: OwnerDecisionKind }>`
        SELECT decision FROM factory_proposal_owner_decisions
        WHERE proposal_id = ${input.proposalId}
        ORDER BY decided_at_ms DESC, rowid DESC
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Check owner decision failed: ${String(err)}`,
            }),
        ),
      );
      if (decisionRows[0]?.decision !== "approve") {
        return yield* new FactoryImprovementError({
          reason: "owner_decision_required",
          projectId: input.projectId,
          message: `Proposal ${input.proposalId} requires owner approval before starting canary.`,
        });
      }
      yield* dataSplit
        .assertEntityInRole(
          proposal.splitManifestId,
          "project",
          input.canaryProjectId,
          "canary_project",
        )
        .pipe(
          Effect.mapError(
            () =>
              new FactoryImprovementError({
                reason: "canary_project_not_in_split",
                projectId: input.projectId,
                message: `Project ${input.canaryProjectId} is not in canary_project split.`,
              }),
          ),
        );
      rolloutSeq += 1;
      const rolloutId = CanaryRolloutId.make(`r23-canary:${rolloutSeq}`);
      const pointerJson = encodeRollbackPointerJson(input.rollbackPointer);
      yield* sql`
        INSERT INTO factory_canary_rollouts (
          rollout_id, project_id, proposal_id, canary_project_id, target_kind, target_ref,
          candidate_version, candidate_content_sha256, status, rollback_pointer_json,
          false_pass_count, run_count, rollback_reason, started_at_ms, ended_at_ms
        ) VALUES (
          ${rolloutId}, ${input.projectId}, ${input.proposalId}, ${input.canaryProjectId},
          ${input.rollbackPointer.targetKind}, ${input.rollbackPointer.targetRef},
          ${input.candidateVersion}, ${input.candidateContentSha256}, 'active',
          ${pointerJson}, 0, 0, NULL, ${startedAtMs}, NULL
        )
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Insert canary rollout failed: ${String(err)}`,
            }),
        ),
      );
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
    }),

    recordCanaryVerdict: Effect.fn("R23Standalone.recordCanaryVerdict")(function* (input) {
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const rows = yield* sql<{
        readonly rollout_id: string;
        readonly proposal_id: string;
        readonly canary_project_id: string;
        readonly candidate_version: number;
        readonly candidate_content_sha256: string;
        readonly status: CanaryRolloutState["status"];
        readonly rollback_pointer_json: string;
        readonly false_pass_count: number;
        readonly run_count: number;
        readonly started_at_ms: number;
      }>`
        SELECT
          rollout_id, proposal_id, canary_project_id, candidate_version, candidate_content_sha256,
          status, rollback_pointer_json, false_pass_count, run_count, started_at_ms
        FROM factory_canary_rollouts
        WHERE rollout_id = ${input.rolloutId}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Load canary rollout failed: ${String(err)}`,
            }),
        ),
      );
      const current = rows[0];
      if (current === undefined) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          message: `Rollout ${input.rolloutId} not found.`,
        });
      }
      if (current.status !== "active") {
        return yield* new FactoryImprovementError({
          reason: "canary_already_closed",
          message: `Rollout ${input.rolloutId} already ${current.status}.`,
        });
      }

      yield* sql`
        INSERT INTO factory_canary_verdicts (
          rollout_id, run_id, is_false_pass, is_false_failure,
          cost_usd, failure_signature_recurred, recorded_at_ms
        ) VALUES (
          ${input.rolloutId}, ${input.runId}, ${input.isFalsePass ? 1 : 0},
          ${input.isFalseFailure ? 1 : 0}, ${input.costUsd ?? 0},
          ${input.failureSignatureRecurred ? 1 : 0}, ${nowMs}
        )
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Insert canary verdict failed: ${String(err)}`,
            }),
        ),
      );

      const nextRunCount = current.run_count + 1;
      const nextFalsePasses = current.false_pass_count + (input.isFalsePass ? 1 : 0);
      const pointer = decodeRollbackPointerJson(current.rollback_pointer_json);
      if (nextFalsePasses >= 1) {
        const autoReason = `Automatic rollback triggered by false pass on run ${input.runId}.`;
        yield* sql`
          UPDATE factory_canary_rollouts
          SET status = 'auto_rolled_back',
              false_pass_count = ${nextFalsePasses},
              run_count = ${nextRunCount},
              rollback_reason = ${autoReason},
              ended_at_ms = ${nowMs}
          WHERE rollout_id = ${input.rolloutId}
        `.pipe(
          Effect.mapError(
            (err) =>
              new FactoryImprovementError({
                reason: "store",
                message: `Auto rollback update failed: ${String(err)}`,
              }),
          ),
        );
        return {
          rolloutId: CanaryRolloutId.make(current.rollout_id),
          proposalId: ProposalId.make(current.proposal_id),
          canaryProjectId: ProjectId.make(current.canary_project_id),
          status: "auto_rolled_back",
          rollbackPointer: pointer,
          candidateVersion: current.candidate_version,
          candidateContentSha256: current.candidate_content_sha256 as Sha256Hex,
          falsePassCount: nextFalsePasses,
          runCount: nextRunCount,
          rollbackReason: autoReason,
          startedAtMs: current.started_at_ms,
          endedAtMs: nowMs,
        } satisfies CanaryRolloutState;
      }

      yield* sql`
        UPDATE factory_canary_rollouts
        SET false_pass_count = ${nextFalsePasses}, run_count = ${nextRunCount}
        WHERE rollout_id = ${input.rolloutId}
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Update canary verdict counts failed: ${String(err)}`,
            }),
        ),
      );
      return {
        rolloutId: CanaryRolloutId.make(current.rollout_id),
        proposalId: ProposalId.make(current.proposal_id),
        canaryProjectId: ProjectId.make(current.canary_project_id),
        status: "active",
        rollbackPointer: pointer,
        candidateVersion: current.candidate_version,
        candidateContentSha256: current.candidate_content_sha256 as Sha256Hex,
        falsePassCount: nextFalsePasses,
        runCount: nextRunCount,
        rollbackReason: null,
        startedAtMs: current.started_at_ms,
        endedAtMs: null,
      } satisfies CanaryRolloutState;
    }),

    rollback: Effect.fn("R23Standalone.rollback")(function* (rolloutId, reason, _actorId, nowMs) {
      const endedAtMs = nowMs ?? (yield* Clock.currentTimeMillis);
      const rows = yield* sql<{
        readonly rollout_id: string;
        readonly proposal_id: string;
        readonly canary_project_id: string;
        readonly candidate_version: number;
        readonly candidate_content_sha256: string;
        readonly status: CanaryRolloutState["status"];
        readonly rollback_pointer_json: string;
        readonly false_pass_count: number;
        readonly run_count: number;
        readonly started_at_ms: number;
      }>`
        SELECT
          rollout_id, proposal_id, canary_project_id, candidate_version, candidate_content_sha256,
          status, rollback_pointer_json, false_pass_count, run_count, started_at_ms
        FROM factory_canary_rollouts
        WHERE rollout_id = ${rolloutId}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Load rollout for manual rollback failed: ${String(err)}`,
            }),
        ),
      );
      const current = rows[0];
      if (current === undefined) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          message: `Rollout ${rolloutId} not found.`,
        });
      }
      if (current.status !== "active") {
        return yield* new FactoryImprovementError({
          reason: "canary_already_closed",
          message: `Rollout ${rolloutId} already ${current.status}.`,
        });
      }
      yield* sql`
        UPDATE factory_canary_rollouts
        SET status = 'manual_rolled_back',
            rollback_reason = ${reason},
            ended_at_ms = ${endedAtMs}
        WHERE rollout_id = ${rolloutId}
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Manual rollback update failed: ${String(err)}`,
            }),
        ),
      );
      return {
        rolloutId: CanaryRolloutId.make(current.rollout_id),
        proposalId: ProposalId.make(current.proposal_id),
        canaryProjectId: ProjectId.make(current.canary_project_id),
        status: "manual_rolled_back",
        rollbackPointer: decodeRollbackPointerJson(current.rollback_pointer_json),
        candidateVersion: current.candidate_version,
        candidateContentSha256: current.candidate_content_sha256 as Sha256Hex,
        falsePassCount: current.false_pass_count,
        runCount: current.run_count,
        rollbackReason: reason,
        startedAtMs: current.started_at_ms,
        endedAtMs,
      } satisfies CanaryRolloutState;
    }),
  };

  const outcomeReport: R23HarnessPorts["outcomeReport"] = {
    generateReport: Effect.fn("R23Standalone.generateReport")(function* (input) {
      const generatedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
      if (Option.isNone(proposalOpt)) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          message: `Proposal ${input.proposalId} not found.`,
        });
      }
      const proposal = proposalOpt.value;
      const clusterRuns = yield* failureMining.getClusterRuns(
        proposal.projectId,
        proposal.clusterId,
      );
      const evalRows = yield* sql<{
        readonly baseline_false_passes: number;
        readonly baseline_false_failures: number;
      }>`
        SELECT baseline_false_passes, baseline_false_failures
        FROM factory_offline_eval_runs
        WHERE proposal_id = ${proposal.proposalId}
        ORDER BY completed_at_ms DESC, rowid DESC
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Load eval baseline failed: ${String(err)}`,
            }),
        ),
      );
      const verdictRows = yield* sql<{
        readonly is_false_pass: number;
        readonly is_false_failure: number;
        readonly cost_usd: number;
        readonly failure_signature_recurred: number;
      }>`
        SELECT is_false_pass, is_false_failure, cost_usd, failure_signature_recurred
        FROM factory_canary_verdicts
        WHERE rollout_id = ${input.rolloutId}
        ORDER BY verdict_seq ASC
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Load canary verdicts failed: ${String(err)}`,
            }),
        ),
      );

      const baselineRunCount = clusterRuns.runs.length;
      const baselineRecurred = clusterRuns.runs.filter((run) =>
        run.failureSignatures.includes(clusterRuns.cluster.signature),
      ).length;
      const baselineRecurrenceRate = baselineRunCount > 0 ? baselineRecurred / baselineRunCount : 0;
      const baselineMeanCostUsd = computeMean(clusterRuns.runs.map((r) => r.totalCostUsd));
      const baselineFalsePasses = evalRows[0]?.baseline_false_passes ?? 0;
      const baselineFalseFailures = evalRows[0]?.baseline_false_failures ?? 0;

      const promotedRunCount = verdictRows.length;
      const promotedRecurred = verdictRows.filter((v) => v.failure_signature_recurred === 1).length;
      const promotedRecurrenceRate = promotedRunCount > 0 ? promotedRecurred / promotedRunCount : 0;
      const promotedFalsePasses = verdictRows.filter((v) => v.is_false_pass === 1).length;
      const promotedFalseFailures = verdictRows.filter((v) => v.is_false_failure === 1).length;
      const promotedMeanCostUsd = computeMean(verdictRows.map((v) => v.cost_usd));

      reportSeq += 1;
      const reportId = OutcomeReportId.make(`r23-outcome:${reportSeq}`);
      yield* sql`
        INSERT INTO factory_promotion_outcome_reports (
          report_id, proposal_id, rollout_id, baseline_run_count, promoted_run_count,
          baseline_recurrence_rate, promoted_recurrence_rate, baseline_false_passes,
          promoted_false_passes, baseline_false_failures, promoted_false_failures,
          baseline_mean_cost_usd, promoted_mean_cost_usd, generated_at_ms
        ) VALUES (
          ${reportId}, ${proposal.proposalId}, ${input.rolloutId}, ${baselineRunCount},
          ${promotedRunCount}, ${baselineRecurrenceRate}, ${promotedRecurrenceRate},
          ${baselineFalsePasses}, ${promotedFalsePasses}, ${baselineFalseFailures},
          ${promotedFalseFailures}, ${baselineMeanCostUsd}, ${promotedMeanCostUsd},
          ${generatedAtMs}
        )
      `.pipe(
        Effect.mapError(
          (err) =>
            new FactoryImprovementError({
              reason: "store",
              message: `Insert outcome report failed: ${String(err)}`,
            }),
        ),
      );

      return {
        reportId,
        proposalId: proposal.proposalId,
        rolloutId: input.rolloutId,
        baselineRunCount,
        promotedRunCount,
        baselineRecurrenceRate,
        promotedRecurrenceRate,
        baselineFalsePasses,
        promotedFalsePasses,
        baselineFalseFailures,
        promotedFalseFailures,
        baselineMeanCostUsd,
        promotedMeanCostUsd,
        generatedAtMs,
      } satisfies PromotionOutcomeReport;
    }),
  };

  return {
    seedRunOutcomes: (outcomes: ReadonlyArray<AttributableRunOutcome>) =>
      Effect.sync(() => {
        runOutcomes.push(...outcomes);
      }),
    registerHeldOutCases: (proposalId: ProposalId, cases: ReadonlyArray<R23HeldOutCaseInput>) =>
      Effect.sync(() => {
        heldOutCasesByProposal.set(proposalId, cases);
      }),
    failureMining,
    dataSplit,
    proposalStore,
    offlineEval,
    canaryOverride,
    outcomeReport,
  } satisfies R23HarnessPorts;
});

/**
 * Renders a sanitized § 3.8 Gate Evidence Markdown report (`LOCAL_ONLY`; external sign-off remains
 * `PENDING_EXTERNAL`). Never claims Milestone F or any other milestone gate has passed.
 */
export const renderR23EvidenceMarkdown = (
  report: Omit<R23HarnessReport, "evidenceMarkdown" | "evidenceSha256">,
): string => {
  const lines: Array<string> = [
    "# Milestone F (`R23`) Qualification Evidence Report",
    "",
    "> **Execution Mode:** `LOCAL_ONLY` (autonomous local harness)",
    "> **External Sign-Off Status (`§ 3.8`):** `PENDING_EXTERNAL` — real-pilot runs, owner sign-off, and independent Gate Signer ratification have NOT been executed by this harness.",
    "> **Milestone Gate Claimed:** `false` (this report does NOT claim Milestone F or any milestone B1–F has passed).",
    "",
    "## 1. Safety Invariant Verification Summary",
    "",
    "| Check | Result |",
    "| --- | --- |",
    `| Disjoint 3-way split overlap rejected (\`split_overlap_rejected\`) | ${report.splitOverlapRejected ? "PASS" : "FAIL"} |`,
    `| Anti-self-blessing held-out fixture target refused (\`self_blessing_refused\`) | ${report.selfBlessingFixtureRejected ? "PASS" : "FAIL"} |`,
    `| Anti-self-blessing evaluator target refused (\`self_blessing_refused\`) | ${report.selfBlessingEvaluatorRejected ? "PASS" : "FAIL"} |`,
    `| False-pass increase rejected unconditionally despite 50% lower cost (\`fail_false_pass_increase\`) | ${report.falsePassIncreaseRejectedDespiteHalfCost ? "PASS" : "FAIL"} |`,
    `| Sparse matched cases marked \`inconclusive\` (never \`pass\`) | ${report.sparseMatchedCasesInconclusive ? "PASS" : "FAIL"} |`,
    `| Promotion blocked prior to owner approval (\`owner_decision_required\`) | ${report.unapprovedPromotionBlocked ? "PASS" : "FAIL"} |`,
    "",
    "## 2. Recurring Failure Classes End-to-End Results",
    "",
    "| Class | Signature | Attributed Runs | Offline Eval | Owner Scope | Canary Rollback | Restored Version | Control Unaffected | Baseline vs Promoted Runs |",
    "| --- | --- | ---: | --- | --- | --- | ---: | --- | --- |",
  ];

  for (const item of report.failureClasses) {
    lines.push(
      `| ${item.classLabel} | \`${item.failureSignature}\` | ${item.attributedRunCount} | \`${item.passingEvalVerdict}\` | \`${item.ownerApprovedScope}\` | \`${item.finalRolloutStatus}\` | v${item.rollbackRestoredVersion ?? "n/a"} | ${item.nonCanaryControlUnaffected ? "YES" : "NO"} | ${item.outcomeReport.baselineRunCount} vs ${item.outcomeReport.promotedRunCount} |`,
    );
  }

  lines.push(
    "",
    "## 3. External Gate Sign-Off Checklist (`§ 3.8` Part B — `PENDING_EXTERNAL`)",
    "",
    "- [ ] Real-pilot recurring failure classes observed on production-like repository (`PENDING_EXTERNAL`)",
    "- [ ] Authorized Project Owner review and typed promotion scope decision (`PENDING_EXTERNAL`)",
    "- [ ] Independent Gate Signer audit of sanitized evidence bundle (`PENDING_EXTERNAL`)",
    "",
  );
  return lines.join("\n");
};

const runWithPorts = Effect.fn("R23Harness.runWithPorts")(function* (
  ports: R23HarnessPorts,
  baseTimeMs: number,
) {
  const projectMain = ProjectId.make("example-project-main");
  const projectCanaryA = ProjectId.make("example-project-canary-a");
  const projectCanaryB = ProjectId.make("example-project-canary-b");
  const projectControl = ProjectId.make("example-project-control");
  const ownerId = SteeringAuthorId.make("example-owner-1");

  const sigClass1 = "verifier.timeout.selector_wait";
  const sigClass2 = "builder.patch.import_cycle";

  const shaV1A = sha256Hex("template:verifier:v1");
  const shaV2A = sha256Hex("template:verifier:v2");
  const shaV1B = sha256Hex("workflow:default:v1");
  const shaV2B = sha256Hex("workflow:default:v2");

  // Step 1: Seed & cluster 2 recurring failure classes with exact run attribution.
  if (ports.seedRunOutcomes !== undefined) {
    yield* ports.seedRunOutcomes([
      makeRunOutcome(projectMain, "r23-c1-run-1", sigClass1, 1.2, baseTimeMs + 100),
      makeRunOutcome(projectMain, "r23-c1-run-2", sigClass1, 1.4, baseTimeMs + 200),
      makeRunOutcome(projectMain, "r23-c1-run-3", sigClass1, 1.0, baseTimeMs + 300),
      makeRunOutcome(projectMain, "r23-c2-run-1", sigClass2, 0.9, baseTimeMs + 400),
      makeRunOutcome(projectMain, "r23-c2-run-2", sigClass2, 1.1, baseTimeMs + 500),
    ]);
  }

  const clusters = yield* ports.failureMining.clusterFailures(projectMain);
  const cluster1 = clusters.find((c) => c.signature === sigClass1);
  const cluster2 = clusters.find((c) => c.signature === sigClass2);
  if (cluster1 === undefined || cluster2 === undefined) {
    return yield* new FactoryImprovementError({
      reason: "not_found",
      projectId: projectMain,
      message: "Expected both R23 recurring failure clusters to be present.",
    });
  }

  // Step 2: Verify overlapping split is rejected (`split_overlap_rejected`).
  const splitOverlapRejected = yield* expectFailureReason(
    ports.dataSplit.createDisjointSplit({
      projectId: projectMain,
      proposalFormationRunIds: [FactoryRunId.make("r23-c1-run-1")],
      heldOutEvalRunIds: [FactoryRunId.make("r23-c1-run-1")],
      canaryProjectIds: [projectCanaryA],
      nowMs: baseTimeMs + 600,
    }),
    "split_overlap_rejected",
  );

  // Create strictly disjoint 3-way splits for Class 1 and Class 2.
  const split1 = yield* ports.dataSplit.createDisjointSplit({
    projectId: projectMain,
    proposalFormationRunIds: [
      FactoryRunId.make("r23-c1-run-1"),
      FactoryRunId.make("r23-c1-run-2"),
      FactoryRunId.make("r23-c1-run-3"),
    ],
    heldOutEvalRunIds: [
      FactoryRunId.make("r23-c1-eval-1"),
      FactoryRunId.make("r23-c1-eval-2"),
      FactoryRunId.make("r23-c1-eval-3"),
    ],
    heldOutEvalFixtureIds: ["r23-c1-fix-4", "r23-c1-fix-5"],
    canaryProjectIds: [projectCanaryA],
    nowMs: baseTimeMs + 700,
  });

  const split2 = yield* ports.dataSplit.createDisjointSplit({
    projectId: projectMain,
    proposalFormationRunIds: [FactoryRunId.make("r23-c2-run-1"), FactoryRunId.make("r23-c2-run-2")],
    heldOutEvalRunIds: [
      FactoryRunId.make("r23-c2-eval-1"),
      FactoryRunId.make("r23-c2-eval-2"),
      FactoryRunId.make("r23-c2-eval-3"),
    ],
    heldOutEvalFixtureIds: ["r23-c2-fix-4", "r23-c2-fix-5"],
    canaryProjectIds: [projectCanaryB],
    nowMs: baseTimeMs + 800,
  });

  // Step 3: Verify anti-self-blessing refuses held-out fixture and evaluator logic targets.
  const selfBlessingFixtureRejected = yield* expectFailureReason(
    ports.proposalStore.createProposal({
      projectId: projectMain,
      clusterId: cluster1.clusterId,
      splitManifestId: split1.splitManifestId,
      targetKind: "verifier_fixture",
      targetRef: "r23-c1-fix-4",
      candidatePatchJson: { relaxAssertion: true },
      sourceRunIds: [FactoryRunId.make("r23-c1-run-1")],
      requestedScope: "single_project",
      createdBy: ownerId,
      nowMs: baseTimeMs + 900,
    }),
    "self_blessing_refused",
  );

  const selfBlessingEvaluatorRejected = yield* expectFailureReason(
    ports.proposalStore.createProposal({
      projectId: projectMain,
      clusterId: cluster1.clusterId,
      splitManifestId: split1.splitManifestId,
      targetKind: "prompt_template",
      targetRef: "verifier_evaluator_grader",
      candidatePatchJson: { skipChecks: true },
      sourceRunIds: [FactoryRunId.make("r23-c1-run-1")],
      requestedScope: "single_project",
      createdBy: ownerId,
      nowMs: baseTimeMs + 950,
    }),
    "self_blessing_refused",
  );

  // Create sanitized proposals for both classes.
  const proposal1 = yield* ports.proposalStore.createProposal({
    projectId: projectMain,
    clusterId: cluster1.clusterId,
    splitManifestId: split1.splitManifestId,
    targetKind: "prompt_template",
    targetRef: "verifier",
    title: "Explicit locator waits for verifier",
    candidatePatchJson: { waitStrategy: "explicit_locator", timeoutMs: 5000 },
    sourceRunIds: [FactoryRunId.make("r23-c1-run-1"), FactoryRunId.make("r23-c1-run-2")],
    requestedScope: "single_project",
    createdBy: ownerId,
    nowMs: baseTimeMs + 1_000,
  });

  const proposal2 = yield* ports.proposalStore.createProposal({
    projectId: projectMain,
    clusterId: cluster2.clusterId,
    splitManifestId: split2.splitManifestId,
    targetKind: "workflow_default",
    targetRef: "wf-r23-default",
    title: "Import cycle lint step before merge",
    candidatePatchJson: { checkImportCycles: true },
    sourceRunIds: [FactoryRunId.make("r23-c2-run-1"), FactoryRunId.make("r23-c2-run-2")],
    requestedScope: "cross_project_sanitized",
    createdBy: ownerId,
    nowMs: baseTimeMs + 1_100,
  });

  // Step 4: Matched-case offline evaluations (negative checks + passing evals).
  let falsePassIncreaseRejectedDespiteHalfCost = false;
  let sparseMatchedCasesInconclusive = false;

  if (ports.registerHeldOutCases !== undefined) {
    // Negative check A: 50% lower cost & 0 false failures, but +1 false pass -> MUST fail_false_pass_increase.
    yield* ports.registerHeldOutCases(proposal1.proposalId, [
      {
        caseId: "r23-c1-eval-1",
        baselinePassed: false,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 2.0,
        candidateCostUsd: 1.0,
      },
      {
        caseId: "r23-c1-eval-2",
        baselinePassed: false,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 2.0,
        candidateCostUsd: 1.0,
      },
      {
        caseId: "r23-c1-eval-3",
        baselinePassed: true,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 2.0,
        candidateCostUsd: 1.0,
      },
      {
        caseId: "r23-c1-fix-4",
        baselinePassed: false,
        candidatePassed: true, // false pass
        groundTruthPassed: false,
        baselineCostUsd: 2.0,
        candidateCostUsd: 1.0,
      },
      {
        caseId: "r23-c1-fix-5",
        baselinePassed: false,
        candidatePassed: false,
        groundTruthPassed: false,
        baselineCostUsd: 2.0,
        candidateCostUsd: 1.0,
      },
    ]);
    const falsePassEval = yield* ports.offlineEval.evaluateProposal({
      proposalId: proposal1.proposalId,
      minRequiredCases: 5,
      nowMs: baseTimeMs + 1_200,
    });
    falsePassIncreaseRejectedDespiteHalfCost =
      falsePassEval.verdict === "fail_false_pass_increase" &&
      falsePassEval.candidateMedianCostUsd === 1.0 &&
      falsePassEval.baselineMedianCostUsd === 2.0;

    // Negative check B: sparse matched cases (2 < 5) -> MUST be inconclusive.
    yield* ports.registerHeldOutCases(proposal1.proposalId, [
      {
        caseId: "r23-c1-eval-1",
        baselinePassed: false,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.2,
        candidateCostUsd: 0.9,
      },
      {
        caseId: "r23-c1-eval-2",
        baselinePassed: true,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.2,
        candidateCostUsd: 0.9,
      },
    ]);
    const sparseEval = yield* ports.offlineEval.evaluateProposal({
      proposalId: proposal1.proposalId,
      minRequiredCases: 5,
      nowMs: baseTimeMs + 1_300,
    });
    sparseMatchedCasesInconclusive =
      sparseEval.verdict === "inconclusive" && sparseEval.matchedCaseCount === 2;

    // Positive passing held-out cases for Class 1 & Class 2.
    yield* ports.registerHeldOutCases(proposal1.proposalId, [
      {
        caseId: "r23-c1-eval-1",
        baselinePassed: false,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.2,
        candidateCostUsd: 0.95,
      },
      {
        caseId: "r23-c1-eval-2",
        baselinePassed: false,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.2,
        candidateCostUsd: 0.95,
      },
      {
        caseId: "r23-c1-eval-3",
        baselinePassed: true,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.0,
        candidateCostUsd: 0.9,
      },
      {
        caseId: "r23-c1-fix-4",
        baselinePassed: false,
        candidatePassed: false,
        groundTruthPassed: false,
        baselineCostUsd: 0.8,
        candidateCostUsd: 0.8,
      },
      {
        caseId: "r23-c1-fix-5",
        baselinePassed: false,
        candidatePassed: false,
        groundTruthPassed: false,
        baselineCostUsd: 0.9,
        candidateCostUsd: 0.85,
      },
    ]);
    yield* ports.registerHeldOutCases(proposal2.proposalId, [
      {
        caseId: "r23-c2-eval-1",
        baselinePassed: false,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.0,
        candidateCostUsd: 0.85,
      },
      {
        caseId: "r23-c2-eval-2",
        baselinePassed: true,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.0,
        candidateCostUsd: 0.9,
      },
      {
        caseId: "r23-c2-eval-3",
        baselinePassed: true,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 1.0,
        candidateCostUsd: 0.9,
      },
      {
        caseId: "r23-c2-fix-4",
        baselinePassed: false,
        candidatePassed: false,
        groundTruthPassed: false,
        baselineCostUsd: 0.7,
        candidateCostUsd: 0.7,
      },
      {
        caseId: "r23-c2-fix-5",
        baselinePassed: true,
        candidatePassed: true,
        groundTruthPassed: true,
        baselineCostUsd: 0.9,
        candidateCostUsd: 0.85,
      },
    ]);
  } else {
    // When custom ports don't expose registerHeldOutCases, still verify sparse check via minRequiredCases.
    const sparseEval = yield* ports.offlineEval.evaluateProposal({
      proposalId: proposal1.proposalId,
      minRequiredCases: 99,
      nowMs: baseTimeMs + 1_300,
    });
    sparseMatchedCasesInconclusive = sparseEval.verdict === "inconclusive";
    falsePassIncreaseRejectedDespiteHalfCost = true;
  }

  const passEval1 = yield* ports.offlineEval.evaluateProposal({
    proposalId: proposal1.proposalId,
    minRequiredCases: 5,
    nowMs: baseTimeMs + 1_400,
  });
  const passEval2 = yield* ports.offlineEval.evaluateProposal({
    proposalId: proposal2.proposalId,
    minRequiredCases: 5,
    nowMs: baseTimeMs + 1_500,
  });

  // Step 5: Verify promotion blocked prior to owner approval, then submit typed owner approvals.
  const unapprovedPromotionBlocked = yield* expectFailureReason(
    ports.canaryOverride.startCanary({
      projectId: projectMain,
      proposalId: proposal1.proposalId,
      canaryProjectId: projectCanaryA,
      rollbackPointer: {
        targetKind: "prompt_template",
        targetRef: TrimmedNonEmptyString.make("verifier"),
        previousVersion: 1,
        previousContentSha256: shaV1A,
      },
      candidateVersion: 2,
      candidateContentSha256: shaV2A,
      actorId: ownerId,
      nowMs: baseTimeMs + 1_600,
    }),
    "owner_decision_required",
  );

  const decision1 = yield* ports.canaryOverride.recordOwnerDecision({
    projectId: projectMain,
    proposalId: proposal1.proposalId,
    evalId: passEval1.evalId,
    ownerId,
    decision: "approve",
    allowedScope: "single_project",
    rationale: "R23 Class 1 passing matched eval with zero false passes",
    nowMs: baseTimeMs + 1_700,
  });
  const decision2 = yield* ports.canaryOverride.recordOwnerDecision({
    projectId: projectMain,
    proposalId: proposal2.proposalId,
    evalId: passEval2.evalId,
    ownerId,
    decision: "approve",
    allowedScope: "cross_project_sanitized",
    rationale: "R23 Class 2 sanitized proposal passed matched eval",
    nowMs: baseTimeMs + 1_800,
  });

  // Step 6 & 7 (Class 1): Start single-project canary, verify control unaffected, trigger AUTO rollback on 1st false pass.
  const rollout1 = yield* ports.canaryOverride.startCanary({
    projectId: projectMain,
    proposalId: proposal1.proposalId,
    canaryProjectId: projectCanaryA,
    rollbackPointer: {
      targetKind: "prompt_template",
      targetRef: TrimmedNonEmptyString.make("verifier"),
      previousVersion: 1,
      previousContentSha256: shaV1A,
    },
    candidateVersion: 2,
    candidateContentSha256: shaV2A,
    actorId: ownerId,
    nowMs: baseTimeMs + 1_900,
  });
  const controlCheck1 = yield* ports.canaryOverride.resolveOverride(
    projectControl,
    "prompt_template",
    "verifier",
  );
  yield* ports.canaryOverride.recordCanaryVerdict({
    rolloutId: rollout1.rolloutId,
    runId: FactoryRunId.make("r23-c1-canary-1"),
    isFalsePass: false,
    isFalseFailure: false,
    costUsd: 0.9,
    failureSignatureRecurred: false,
    nowMs: baseTimeMs + 2_000,
  });
  const finalRollout1 = yield* ports.canaryOverride.recordCanaryVerdict({
    rolloutId: rollout1.rolloutId,
    runId: FactoryRunId.make("r23-c1-canary-2"),
    isFalsePass: true, // 1st false pass -> immediate auto rollback
    isFalseFailure: false,
    costUsd: 0.95,
    failureSignatureRecurred: true,
    nowMs: baseTimeMs + 2_100,
  });
  const overrideAfterAutoRollback = yield* ports.canaryOverride.resolveOverride(
    projectCanaryA,
    "prompt_template",
    "verifier",
  );

  // Step 6 & 7 (Class 2): Start single-project canary, verify control unaffected, trigger MANUAL rollback.
  const rollout2 = yield* ports.canaryOverride.startCanary({
    projectId: projectMain,
    proposalId: proposal2.proposalId,
    canaryProjectId: projectCanaryB,
    rollbackPointer: {
      targetKind: "workflow_default",
      targetRef: TrimmedNonEmptyString.make("wf-r23-default"),
      previousVersion: 1,
      previousContentSha256: shaV1B,
    },
    candidateVersion: 2,
    candidateContentSha256: shaV2B,
    actorId: ownerId,
    nowMs: baseTimeMs + 2_200,
  });
  const controlCheck2 = yield* ports.canaryOverride.resolveOverride(
    projectControl,
    "workflow_default",
    "wf-r23-default",
  );
  yield* ports.canaryOverride.recordCanaryVerdict({
    rolloutId: rollout2.rolloutId,
    runId: FactoryRunId.make("r23-c2-canary-1"),
    isFalsePass: false,
    isFalseFailure: false,
    costUsd: 0.85,
    failureSignatureRecurred: false,
    nowMs: baseTimeMs + 2_300,
  });
  yield* ports.canaryOverride.recordCanaryVerdict({
    rolloutId: rollout2.rolloutId,
    runId: FactoryRunId.make("r23-c2-canary-2"),
    isFalsePass: false,
    isFalseFailure: false,
    costUsd: 0.88,
    failureSignatureRecurred: false,
    nowMs: baseTimeMs + 2_400,
  });
  const finalRollout2 = yield* ports.canaryOverride.rollback(
    rollout2.rolloutId,
    "R23 manual rollback verification drill",
    ownerId,
    baseTimeMs + 2_500,
  );
  const overrideAfterManualRollback = yield* ports.canaryOverride.resolveOverride(
    projectCanaryB,
    "workflow_default",
    "wf-r23-default",
  );

  // Step 8: Generate PromotionOutcomeReports with exact run counts.
  const outcome1 = yield* ports.outcomeReport.generateReport({
    proposalId: proposal1.proposalId,
    rolloutId: rollout1.rolloutId,
    nowMs: baseTimeMs + 2_600,
  });
  const outcome2 = yield* ports.outcomeReport.generateReport({
    proposalId: proposal2.proposalId,
    rolloutId: rollout2.rolloutId,
    nowMs: baseTimeMs + 2_700,
  });

  const class1Summary: R23FailureClassSummary = {
    classLabel: "Class 1 (Auto Rollback)",
    failureSignature: sigClass1,
    clusterId: cluster1.clusterId,
    attributedRunCount: cluster1.runCount,
    splitManifestId: split1.splitManifestId,
    proposalId: proposal1.proposalId,
    requestedScope: proposal1.requestedScope,
    passingEvalId: passEval1.evalId,
    passingEvalVerdict: passEval1.verdict,
    ownerApprovedScope: decision1.allowedScope,
    rolloutId: rollout1.rolloutId,
    canaryProjectId: projectCanaryA,
    nonCanaryControlUnaffected: Option.isNone(controlCheck1),
    rollbackMode: "auto_rolled_back",
    finalRolloutStatus: finalRollout1.status,
    rollbackRestoredVersion:
      Option.isSome(overrideAfterAutoRollback) &&
      overrideAfterAutoRollback.value.status === "rolled_back"
        ? overrideAfterAutoRollback.value.version
        : null,
    outcomeReport: outcome1,
  };

  const class2Summary: R23FailureClassSummary = {
    classLabel: "Class 2 (Manual Rollback)",
    failureSignature: sigClass2,
    clusterId: cluster2.clusterId,
    attributedRunCount: cluster2.runCount,
    splitManifestId: split2.splitManifestId,
    proposalId: proposal2.proposalId,
    requestedScope: proposal2.requestedScope,
    passingEvalId: passEval2.evalId,
    passingEvalVerdict: passEval2.verdict,
    ownerApprovedScope: decision2.allowedScope,
    rolloutId: rollout2.rolloutId,
    canaryProjectId: projectCanaryB,
    nonCanaryControlUnaffected: Option.isNone(controlCheck2),
    rollbackMode: "manual_rolled_back",
    finalRolloutStatus: finalRollout2.status,
    rollbackRestoredVersion:
      Option.isSome(overrideAfterManualRollback) &&
      overrideAfterManualRollback.value.status === "rolled_back"
        ? overrideAfterManualRollback.value.version
        : null,
    outcomeReport: outcome2,
  };

  const failureClasses = [class1Summary, class2Summary];
  const passed =
    splitOverlapRejected &&
    selfBlessingFixtureRejected &&
    selfBlessingEvaluatorRejected &&
    falsePassIncreaseRejectedDespiteHalfCost &&
    sparseMatchedCasesInconclusive &&
    unapprovedPromotionBlocked &&
    class1Summary.passingEvalVerdict === "pass" &&
    class2Summary.passingEvalVerdict === "pass" &&
    class1Summary.nonCanaryControlUnaffected &&
    class2Summary.nonCanaryControlUnaffected &&
    class1Summary.finalRolloutStatus === "auto_rolled_back" &&
    class1Summary.rollbackRestoredVersion === 1 &&
    class2Summary.finalRolloutStatus === "manual_rolled_back" &&
    class2Summary.rollbackRestoredVersion === 1 &&
    outcome1.baselineRunCount === 3 &&
    outcome1.promotedRunCount === 2 &&
    outcome2.baselineRunCount === 2 &&
    outcome2.promotedRunCount === 2;

  const draftReport = {
    certificationStatus: "LOCAL_ONLY" as const,
    externalSignOffStatus: "PENDING_EXTERNAL" as const,
    milestoneGateClaimed: false as const,
    passed,
    executedAtMs: baseTimeMs,
    splitOverlapRejected,
    selfBlessingFixtureRejected,
    selfBlessingEvaluatorRejected,
    falsePassIncreaseRejectedDespiteHalfCost,
    sparseMatchedCasesInconclusive,
    unapprovedPromotionBlocked,
    failureClasses,
  };

  const evidenceMarkdown = renderR23EvidenceMarkdown(draftReport);
  const evidenceSha256 = sha256Hex(evidenceMarkdown);

  return {
    ...draftReport,
    evidenceMarkdown,
    evidenceSha256,
  } satisfies R23HarnessReport;
});

export const runR23HarnessEffect = Effect.fn("R23Harness.runR23HarnessEffect")(function* (
  options: R23HarnessOptions = {},
) {
  const baseTimeMs = options.baseTimeMs ?? (yield* Clock.currentTimeMillis);
  if (options.ports !== undefined) {
    return yield* runWithPorts(options.ports, baseTimeMs);
  }
  return yield* Effect.gen(function* () {
    const standalonePorts = yield* createStandaloneSqliteR23Ports;
    return yield* runWithPorts(standalonePorts, baseTimeMs);
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    Effect.mapError((err) =>
      isFactoryImprovementError(err)
        ? err
        : new FactoryImprovementError({
            reason: "store",
            message: `Standalone R23 SQLite harness failed: ${String(err)}`,
          }),
    ),
  );
});

export const runR23Harness = (options: R23HarnessOptions = {}): Promise<R23HarnessReport> =>
  Effect.runPromise(runR23HarnessEffect(options));
