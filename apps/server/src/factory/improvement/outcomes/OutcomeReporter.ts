// @effect-diagnostics-next-line nodeBuiltinImport:off -- Deterministic SHA-256 digests for outcome report identifiers.
import * as NodeCrypto from "node:crypto";

import {
  CanaryRolloutId,
  FactoryImprovementError,
  OutcomeReportId,
  type PromotionOutcomeReport,
  type ProposalId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { CanaryVersionOverridePort } from "../../f/ports/CanaryVersionOverridePort.ts";
import { FailureMiningPort } from "../../f/ports/FailureMiningPort.ts";
import { OfflineEvalPort } from "../../f/ports/OfflineEvalPort.ts";
import {
  type GenerateOutcomeReportInput,
  OutcomeReportPort,
} from "../../f/ports/OutcomeReportPort.ts";
import { ProposalStorePort } from "../../f/ports/ProposalStorePort.ts";
import { normalizeFailureSignature } from "../mining/FailureSignatureClusterer.ts";

const isFactoryImprovementError = Schema.is(FactoryImprovementError);

const sha256Short = (input: string): string =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex").slice(0, 16);

const computeMean = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0;
  return values.reduce((acc, value) => acc + value, 0) / values.length;
};

interface PreRolloutRunRow {
  readonly run_id: string;
  readonly total_cost_usd: number;
  readonly failure_signatures_json: string;
}

const parseFailureSignaturesJson = (raw: string): ReadonlyArray<string> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    return [];
  }
};

interface CanaryVerdictRow {
  readonly run_id: string;
  readonly is_false_pass: number;
  readonly is_false_failure: number;
  readonly cost_usd: number;
  readonly failure_signature_recurred: number;
}

interface OutcomeReportRow {
  readonly report_id: string;
  readonly proposal_id: string;
  readonly rollout_id: string;
  readonly baseline_run_count: number;
  readonly promoted_run_count: number;
  readonly baseline_recurrence_rate: number;
  readonly promoted_recurrence_rate: number;
  readonly baseline_false_passes: number;
  readonly promoted_false_passes: number;
  readonly baseline_false_failures: number;
  readonly promoted_false_failures: number;
  readonly baseline_mean_cost_usd: number;
  readonly promoted_mean_cost_usd: number;
  readonly generated_at_ms: number;
}

const rowToOutcomeReport = (row: OutcomeReportRow): PromotionOutcomeReport => ({
  reportId: OutcomeReportId.make(row.report_id),
  proposalId: row.proposal_id as ProposalId,
  rolloutId: CanaryRolloutId.make(row.rollout_id),
  baselineRunCount: row.baseline_run_count,
  promotedRunCount: row.promoted_run_count,
  baselineRecurrenceRate: row.baseline_recurrence_rate,
  promotedRecurrenceRate: row.promoted_recurrence_rate,
  baselineFalsePasses: row.baseline_false_passes,
  promotedFalsePasses: row.promoted_false_passes,
  baselineFalseFailures: row.baseline_false_failures,
  promotedFalseFailures: row.promoted_false_failures,
  baselineMeanCostUsd: row.baseline_mean_cost_usd,
  promotedMeanCostUsd: row.promoted_mean_cost_usd,
  generatedAtMs: row.generated_at_ms,
});

const mapStoreError =
  (operation: string) =>
  (cause: unknown): FactoryImprovementError => {
    if (isFactoryImprovementError(cause)) return cause;
    return new FactoryImprovementError({
      reason: "store",
      message: `${operation} failed: ${String(cause)}`,
    });
  };

export interface OutcomeReporterOptions {
  readonly now?: () => number;
}

const make = Effect.fn("OutcomeReporter.make")(function* (options: OutcomeReporterOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const proposalStore = yield* ProposalStorePort;
  const offlineEval = yield* OfflineEvalPort;
  const canaryOverride = yield* CanaryVersionOverridePort;
  const failureMining = yield* FailureMiningPort;

  let reportSeq = 0;

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const generateReport: OutcomeReportPort["Service"]["generateReport"] = Effect.fn(
    "OutcomeReporter.generateReport",
  )(function* (input: GenerateOutcomeReportInput) {
    const generatedAtMs = yield* currentTimeMs(input.nowMs);

    const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
    const rolloutOpt = yield* canaryOverride.getRollout(input.rolloutId);
    if (
      Option.isNone(proposalOpt) ||
      Option.isNone(rolloutOpt) ||
      rolloutOpt.value.proposalId !== proposalOpt.value.proposalId
    ) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        message: `Proposal ${input.proposalId} or rollout ${input.rolloutId} not found.`,
      });
    }
    const proposal = proposalOpt.value;
    const rollout = rolloutOpt.value;

    const clusterRunsOpt = yield* failureMining
      .getClusterRuns(proposal.projectId, proposal.clusterId)
      .pipe(
        Effect.asSome,
        Effect.catchIf(
          (err) => err.reason === "not_found",
          () => Effect.succeedNone,
        ),
      );

    const latestEvalOpt = yield* offlineEval.getLatestReportForProposal(proposal.proposalId);

    // S4-18: Measure baseline from actual pre-rollout runs of the canary project (or proposal project)
    // in `factory_run_outcomes` when available, comparing normalized signatures cleanly.
    const preRolloutRowsOpt = yield* Effect.gen(function* () {
      const tableCheck = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_run_outcomes'
      `;
      if (tableCheck.length === 0) return Option.none<ReadonlyArray<PreRolloutRunRow>>();
      const canaryRows = yield* sql<PreRolloutRunRow>`
        SELECT run_id, total_cost_usd, failure_signatures_json
        FROM factory_run_outcomes
        WHERE project_id = ${rollout.canaryProjectId}
          AND completed_at_ms < ${rollout.startedAtMs}
      `;
      if (canaryRows.length > 0) {
        return Option.some<ReadonlyArray<PreRolloutRunRow>>(canaryRows);
      }
      const projectRows = yield* sql<PreRolloutRunRow>`
        SELECT run_id, total_cost_usd, failure_signatures_json
        FROM factory_run_outcomes
        WHERE project_id = ${proposal.projectId}
          AND completed_at_ms < ${rollout.startedAtMs}
      `;
      return projectRows.length > 0
        ? Option.some<ReadonlyArray<PreRolloutRunRow>>(projectRows)
        : Option.none<ReadonlyArray<PreRolloutRunRow>>();
    }).pipe(Effect.orElseSucceed(() => Option.none<ReadonlyArray<PreRolloutRunRow>>()));

    let baselineRunCount = 0;
    let baselineRecurrenceRate = 0;
    let baselineMeanCostUsd = 0;

    const targetSignature = Option.isSome(clusterRunsOpt)
      ? normalizeFailureSignature(clusterRunsOpt.value.cluster.signature)
      : null;

    if (Option.isSome(preRolloutRowsOpt) && preRolloutRowsOpt.value.length > 0) {
      const preRuns = preRolloutRowsOpt.value;
      baselineRunCount = preRuns.length;
      if (targetSignature !== null) {
        const recurredCount = preRuns.filter((run) =>
          parseFailureSignaturesJson(run.failure_signatures_json).some(
            (sig) => normalizeFailureSignature(sig) === targetSignature,
          ),
        ).length;
        baselineRecurrenceRate = recurredCount / baselineRunCount;
      }
      baselineMeanCostUsd = computeMean(preRuns.map((run) => run.total_cost_usd));
    } else if (Option.isSome(clusterRunsOpt) && clusterRunsOpt.value.runs.length > 0) {
      // A split can hide previously mined members. Preserve the original cohort's
      // aggregate baseline without returning protected runs through the mining port.
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_failure_cluster_runs'
      `.pipe(Effect.mapError(mapStoreError("Inspect cluster baseline")));
      const [cohort] =
        tables.length === 0
          ? []
          : yield* sql<{
              readonly run_count: number;
              readonly mean_cost: number;
            }>`
        SELECT COUNT(*) AS run_count, AVG(json_extract(r.outcome_json, '$.totalCostUsd')) AS mean_cost
        FROM factory_failure_cluster_runs r
        JOIN factory_eval_split_members sm ON sm.entity_kind = 'run' AND sm.entity_id = r.run_id
        WHERE r.project_id = ${proposal.projectId} AND r.cluster_id = ${proposal.clusterId}
          AND sm.manifest_id = ${proposal.splitManifestId}
      `.pipe(Effect.mapError(mapStoreError("Read split cluster baseline")));
      const { runs } = clusterRunsOpt.value;
      baselineRunCount = cohort && cohort.run_count > 0 ? cohort.run_count : runs.length;
      baselineRecurrenceRate = 1;
      baselineMeanCostUsd =
        cohort && cohort.run_count > 0
          ? cohort.mean_cost
          : computeMean(runs.map((run) => run.totalCostUsd));
    } else if (Option.isSome(latestEvalOpt)) {
      baselineRunCount = latestEvalOpt.value.matchedCaseCount;
      baselineRecurrenceRate = 0;
      baselineMeanCostUsd = computeMean(
        latestEvalOpt.value.caseDiffs.map((diff) => diff.baselineCostUsd),
      );
    }

    const baselineFalsePasses =
      Option.isSome(latestEvalOpt) && latestEvalOpt.value.matchedCaseCount > 0
        ? latestEvalOpt.value.baselineFalsePasses
        : 0;
    const baselineFalseFailures =
      Option.isSome(latestEvalOpt) && latestEvalOpt.value.matchedCaseCount > 0
        ? latestEvalOpt.value.baselineFalseFailures
        : 0;

    const verdicts = yield* sql<CanaryVerdictRow>`
      SELECT run_id, is_false_pass, is_false_failure, cost_usd, failure_signature_recurred
      FROM factory_canary_verdicts
      WHERE rollout_id = ${input.rolloutId}
      ORDER BY verdict_seq ASC
    `.pipe(Effect.mapError(mapStoreError("Query canary verdicts for outcome report")));

    const promotedRunCount = verdicts.length;
    // New verdicts may arrive after getRollout, but previously counted runs must be present.
    if (promotedRunCount < rollout.runCount) {
      return yield* new FactoryImprovementError({
        reason: "store",
        projectId: proposal.projectId,
        message: `Found only ${promotedRunCount} of ${rollout.runCount} verdicts for rollout ${input.rolloutId}.`,
      });
    }
    const promotedRecurredCount = verdicts.filter(
      (entry) => entry.failure_signature_recurred === 1,
    ).length;
    const promotedRecurrenceRate =
      promotedRunCount > 0 ? promotedRecurredCount / promotedRunCount : 0;
    const promotedFalsePasses = verdicts.filter((entry) => entry.is_false_pass === 1).length;
    const promotedFalseFailures = verdicts.filter((entry) => entry.is_false_failure === 1).length;
    const promotedMeanCostUsd = computeMean(verdicts.map((entry) => entry.cost_usd));

    reportSeq += 1;
    const reportId = OutcomeReportId.make(
      `outcome:${sha256Short(`${proposal.proposalId}:${input.rolloutId}:${generatedAtMs}:${reportSeq}:${NodeCrypto.randomUUID()}`)}`,
    );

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
    `.pipe(Effect.mapError(mapStoreError("Persist promotion outcome report")));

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
  });

  const getReport: OutcomeReportPort["Service"]["getReport"] = Effect.fn(
    "OutcomeReporter.getReport",
  )(function* (reportId) {
    const rows = yield* sql<OutcomeReportRow>`
      SELECT
        report_id, proposal_id, rollout_id, baseline_run_count, promoted_run_count,
        baseline_recurrence_rate, promoted_recurrence_rate, baseline_false_passes,
        promoted_false_passes, baseline_false_failures, promoted_false_failures,
        baseline_mean_cost_usd, promoted_mean_cost_usd, generated_at_ms
      FROM factory_promotion_outcome_reports
      WHERE report_id = ${reportId}
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Get promotion outcome report")));

    if (rows[0] === undefined) return Option.none();
    return Option.some(rowToOutcomeReport(rows[0]));
  });

  const getReportByRollout: OutcomeReportPort["Service"]["getReportByRollout"] = Effect.fn(
    "OutcomeReporter.getReportByRollout",
  )(function* (proposalId, rolloutId) {
    const rows = yield* sql<OutcomeReportRow>`
      SELECT
        report_id, proposal_id, rollout_id, baseline_run_count, promoted_run_count,
        baseline_recurrence_rate, promoted_recurrence_rate, baseline_false_passes,
        promoted_false_passes, baseline_false_failures, promoted_false_failures,
        baseline_mean_cost_usd, promoted_mean_cost_usd, generated_at_ms
      FROM factory_promotion_outcome_reports
      WHERE proposal_id = ${proposalId} AND rollout_id = ${rolloutId}
      ORDER BY generated_at_ms DESC, rowid DESC
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Get promotion outcome report by rollout")));

    if (rows[0] === undefined) return Option.none();
    return Option.some(rowToOutcomeReport(rows[0]));
  });

  return OutcomeReportPort.of({
    generateReport,
    getReport,
    getReportByRollout,
  });
});

export const layerWith = (
  options?: OutcomeReporterOptions,
): Layer.Layer<
  OutcomeReportPort,
  never,
  | SqlClient.SqlClient
  | ProposalStorePort
  | OfflineEvalPort
  | CanaryVersionOverridePort
  | FailureMiningPort
> => Layer.effect(OutcomeReportPort, make(options));

export const layer: Layer.Layer<
  OutcomeReportPort,
  never,
  | SqlClient.SqlClient
  | ProposalStorePort
  | OfflineEvalPort
  | CanaryVersionOverridePort
  | FailureMiningPort
> = layerWith();
