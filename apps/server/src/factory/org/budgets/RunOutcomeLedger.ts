import {
  AttributableRunOutcome,
  FactoryRequestId,
  FactoryRunId,
  ProjectId,
  type ProviderFamily,
  RunOutcomeId,
  TrimmedNonEmptyString,
  WorkflowDefId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  BudgetEnforcementPortError,
  type ListRunOutcomesFilter,
} from "../../e/ports/BudgetEnforcementPort.ts";

const isBudgetError = Schema.is(BudgetEnforcementPortError);
const decodeOutcome = Schema.decodeUnknownEffect(AttributableRunOutcome);
const FailureSignaturesJsonSchema = Schema.fromJsonString(Schema.Array(TrimmedNonEmptyString));
const encodeFailureSignatures = Schema.encodeEffect(FailureSignaturesJsonSchema);
const decodeFailureSignatures = Schema.decodeUnknownEffect(FailureSignaturesJsonSchema);

interface RunOutcomeRow {
  readonly outcome_id: string;
  readonly run_id: string;
  readonly project_id: string;
  readonly request_id: string;
  readonly workflow_id: string;
  readonly workflow_version: number;
  readonly harness_family: ProviderFamily;
  readonly model_id: string;
  readonly effort_level: string | null;
  readonly verdict_pass: number;
  readonly verdict_fail: number;
  readonly verdict_blocked: number;
  readonly verdict_exception: number;
  readonly total_cost_usd: number;
  readonly total_duration_ms: number;
  readonly failure_signatures_json: string;
  readonly completed_at_ms: number;
}

export interface ProjectOutcomeSummary {
  readonly projectId: ProjectId;
  readonly totalRuns: number;
  readonly totalCostUsd: number;
  readonly totalDurationMs: number;
  readonly totalPass: number;
  readonly totalFail: number;
  readonly totalBlocked: number;
  readonly totalException: number;
  readonly runsByHarnessFamily: Readonly<Record<string, number>>;
}

const mapLedgerError =
  (operation: string) =>
  (cause: unknown): BudgetEnforcementPortError =>
    isBudgetError(cause)
      ? cause
      : new BudgetEnforcementPortError({
          reason: "store",
          message: `${operation} failed: ${String(cause)}`,
        });

/**
 * E-7 -> Milestone F handoff ledger: persists and queries immutable `AttributableRunOutcome` rows
 * linking harness family, model ID, effort level, workflow version, verdict counts, cost,
 * duration, and deterministic failure signatures.
 */
export class RunOutcomeLedger extends Context.Service<
  RunOutcomeLedger,
  {
    readonly recordRunOutcome: (
      outcome: AttributableRunOutcome,
    ) => Effect.Effect<AttributableRunOutcome, BudgetEnforcementPortError>;
    readonly listRunOutcomes: (
      filter?: ListRunOutcomesFilter,
    ) => Effect.Effect<ReadonlyArray<AttributableRunOutcome>, BudgetEnforcementPortError>;
    readonly getRunOutcomeByRunId: (
      runId: FactoryRunId,
    ) => Effect.Effect<Option.Option<AttributableRunOutcome>, BudgetEnforcementPortError>;
    readonly summarizeProjectOutcomes: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectOutcomeSummary, BudgetEnforcementPortError>;
  }
>()("t3/factory/org/budgets/RunOutcomeLedger") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rowToOutcome = Effect.fn("RunOutcomeLedger.rowToOutcome")(function* (row: RunOutcomeRow) {
    const failureSignatures = yield* decodeFailureSignatures(row.failure_signatures_json).pipe(
      Effect.mapError(mapLedgerError(`Decode failureSignatures for ${row.outcome_id}`)),
    );
    return {
      outcomeId: RunOutcomeId.make(row.outcome_id),
      runId: FactoryRunId.make(row.run_id),
      projectId: ProjectId.make(row.project_id),
      requestId: FactoryRequestId.make(row.request_id),
      workflowId: WorkflowDefId.make(row.workflow_id),
      workflowVersion: row.workflow_version,
      harnessFamily: row.harness_family,
      modelId: TrimmedNonEmptyString.make(row.model_id),
      effortLevel: row.effort_level === null ? null : TrimmedNonEmptyString.make(row.effort_level),
      verdictCounts: {
        pass: row.verdict_pass,
        fail: row.verdict_fail,
        blocked: row.verdict_blocked,
        exception: row.verdict_exception,
      },
      totalCostUsd: row.total_cost_usd,
      totalDurationMs: row.total_duration_ms,
      failureSignatures: [...failureSignatures],
      completedAtMs: row.completed_at_ms,
    } satisfies AttributableRunOutcome;
  });

  const recordRunOutcome: RunOutcomeLedger["Service"]["recordRunOutcome"] = Effect.fn(
    "RunOutcomeLedger.recordRunOutcome",
  )(function* (rawOutcome) {
    const outcome = yield* decodeOutcome(rawOutcome).pipe(
      Effect.mapError(
        (cause) =>
          new BudgetEnforcementPortError({
            reason: "invalid_input",
            message: `Invalid AttributableRunOutcome: ${String(cause)}`,
          }),
      ),
    );

    const existing = yield* sql<{ readonly outcome_id: string }>`
      SELECT outcome_id FROM factory_run_outcomes
      WHERE outcome_id = ${outcome.outcomeId} OR run_id = ${outcome.runId}
      LIMIT 1
    `.pipe(Effect.mapError(mapLedgerError("Check duplicate attributable run outcome")));

    if (existing.length > 0) {
      return yield* new BudgetEnforcementPortError({
        reason: "invalid_input",
        message: `Attributable run outcome already exists for outcomeId=${outcome.outcomeId} or runId=${outcome.runId} (ledger is immutable).`,
      });
    }

    const signaturesJson = yield* encodeFailureSignatures(outcome.failureSignatures).pipe(
      Effect.mapError(mapLedgerError("Encode failureSignatures")),
    );

    yield* sql`
      INSERT INTO factory_run_outcomes (
        outcome_id, run_id, project_id, request_id, workflow_id, workflow_version,
        harness_family, model_id, effort_level, verdict_pass, verdict_fail,
        verdict_blocked, verdict_exception, total_cost_usd, total_duration_ms,
        failure_signatures_json, completed_at_ms
      ) VALUES (
        ${outcome.outcomeId}, ${outcome.runId}, ${outcome.projectId}, ${outcome.requestId},
        ${outcome.workflowId}, ${outcome.workflowVersion}, ${outcome.harnessFamily},
        ${outcome.modelId}, ${outcome.effortLevel}, ${outcome.verdictCounts.pass},
        ${outcome.verdictCounts.fail}, ${outcome.verdictCounts.blocked},
        ${outcome.verdictCounts.exception}, ${outcome.totalCostUsd}, ${outcome.totalDurationMs},
        ${signaturesJson}, ${outcome.completedAtMs}
      )
    `.pipe(Effect.mapError(mapLedgerError("Insert attributable run outcome")));

    return outcome;
  });

  const listRunOutcomes: RunOutcomeLedger["Service"]["listRunOutcomes"] = Effect.fn(
    "RunOutcomeLedger.listRunOutcomes",
  )(function* (filter?: ListRunOutcomesFilter) {
    const projectId = filter?.projectId ?? null;
    const workflowId = filter?.workflowId ?? null;
    const harnessFamily = filter?.harnessFamily ?? null;
    const sinceMs = filter?.sinceMs ?? null;
    const limit = filter?.limit ?? null;

    if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
      return yield* new BudgetEnforcementPortError({
        reason: "invalid_input",
        message: "listRunOutcomes limit must be a positive integer.",
      });
    }

    const rows =
      limit !== null
        ? yield* sql<RunOutcomeRow>`
            SELECT outcome_id, run_id, project_id, request_id, workflow_id, workflow_version,
                   harness_family, model_id, effort_level, verdict_pass, verdict_fail,
                   verdict_blocked, verdict_exception, total_cost_usd, total_duration_ms,
                   failure_signatures_json, completed_at_ms
            FROM factory_run_outcomes
            WHERE (${projectId} IS NULL OR project_id = ${projectId})
              AND (${workflowId} IS NULL OR workflow_id = ${workflowId})
              AND (${harnessFamily} IS NULL OR harness_family = ${harnessFamily})
              AND (${sinceMs} IS NULL OR completed_at_ms >= ${sinceMs})
            ORDER BY completed_at_ms ASC, outcome_id ASC
            LIMIT ${limit}
          `.pipe(Effect.mapError(mapLedgerError("List attributable run outcomes with limit")))
        : yield* sql<RunOutcomeRow>`
            SELECT outcome_id, run_id, project_id, request_id, workflow_id, workflow_version,
                   harness_family, model_id, effort_level, verdict_pass, verdict_fail,
                   verdict_blocked, verdict_exception, total_cost_usd, total_duration_ms,
                   failure_signatures_json, completed_at_ms
            FROM factory_run_outcomes
            WHERE (${projectId} IS NULL OR project_id = ${projectId})
              AND (${workflowId} IS NULL OR workflow_id = ${workflowId})
              AND (${harnessFamily} IS NULL OR harness_family = ${harnessFamily})
              AND (${sinceMs} IS NULL OR completed_at_ms >= ${sinceMs})
            ORDER BY completed_at_ms ASC, outcome_id ASC
          `.pipe(Effect.mapError(mapLedgerError("List attributable run outcomes")));

    const results: Array<AttributableRunOutcome> = [];
    for (const row of rows) {
      results.push(yield* rowToOutcome(row));
    }
    return results;
  });

  const getRunOutcomeByRunId: RunOutcomeLedger["Service"]["getRunOutcomeByRunId"] = Effect.fn(
    "RunOutcomeLedger.getRunOutcomeByRunId",
  )(function* (runId) {
    const rows = yield* sql<RunOutcomeRow>`
      SELECT outcome_id, run_id, project_id, request_id, workflow_id, workflow_version,
             harness_family, model_id, effort_level, verdict_pass, verdict_fail,
             verdict_blocked, verdict_exception, total_cost_usd, total_duration_ms,
             failure_signatures_json, completed_at_ms
      FROM factory_run_outcomes
      WHERE run_id = ${runId}
      LIMIT 1
    `.pipe(Effect.mapError(mapLedgerError("Get attributable run outcome by runId")));

    const row = rows[0];
    if (row === undefined) return Option.none();
    return Option.some(yield* rowToOutcome(row));
  });

  const summarizeProjectOutcomes: RunOutcomeLedger["Service"]["summarizeProjectOutcomes"] =
    Effect.fn("RunOutcomeLedger.summarizeProjectOutcomes")(function* (projectId) {
      const outcomes = yield* listRunOutcomes({ projectId });
      let totalCostUsd = 0;
      let totalDurationMs = 0;
      let totalPass = 0;
      let totalFail = 0;
      let totalBlocked = 0;
      let totalException = 0;
      const runsByHarnessFamily: Record<string, number> = {};

      for (const item of outcomes) {
        totalCostUsd = Number((totalCostUsd + item.totalCostUsd).toFixed(6));
        totalDurationMs += item.totalDurationMs;
        totalPass += item.verdictCounts.pass;
        totalFail += item.verdictCounts.fail;
        totalBlocked += item.verdictCounts.blocked;
        totalException += item.verdictCounts.exception;
        runsByHarnessFamily[item.harnessFamily] =
          (runsByHarnessFamily[item.harnessFamily] ?? 0) + 1;
      }

      return {
        projectId,
        totalRuns: outcomes.length,
        totalCostUsd,
        totalDurationMs,
        totalPass,
        totalFail,
        totalBlocked,
        totalException,
        runsByHarnessFamily,
      } satisfies ProjectOutcomeSummary;
    });

  return RunOutcomeLedger.of({
    recordRunOutcome,
    listRunOutcomes,
    getRunOutcomeByRunId,
    summarizeProjectOutcomes,
  });
});

export const layer: Layer.Layer<RunOutcomeLedger, never, SqlClient.SqlClient> = Layer.effect(
  RunOutcomeLedger,
  make,
);
