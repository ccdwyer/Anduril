import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import { type AttributableRunOutcome, RunOutcomeId } from "@t3tools/contracts/factoryOrg";
import type { ProviderFamily } from "@t3tools/contracts/factoryProviders";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { ExecutionProviderFamily } from "../../execution/ExecutionLedgerStore.ts";
import { normalizeFailureSignature } from "../../improvement/mining/FailureSignatureClusterer.ts";
import * as RunOutcomeLedger from "./RunOutcomeLedger.ts";

export type RecordRunOutcomeResult = "recorded" | "exists" | "deferred" | "skipped" | "failed";

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "budget_exceeded", "cancelled"]);

const HARNESS_FAMILY: Record<ExecutionProviderFamily, ProviderFamily> = {
  claude: "anthropic_claude_code",
  codex: "openai_codex",
  grok: "xai_grok_build",
  gemini: "google_gemini",
};

const decodeRequestId = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ requestId: Schema.optional(Schema.String) })),
);

/** The id a run's outcome is stored under, so a second write for that run collides on both keys. */
export const runOutcomeIdFor = (runId: string) => RunOutcomeId.make(`outcome:${runId}`);

/**
 * Writes the run's one attributable outcome once it is terminal and its candidate verification has
 * settled. Callers run this at every terminal transition; repeats are no-ops. It never fails: a
 * missing input or store error is logged and the run carries on.
 */
export const recordTerminalRunOutcome = Effect.fn("RunOutcomeRecorder.record")(
  function* (sql: SqlClient.SqlClient, runId: string) {
    const tables = new Set(
      (yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (
          'factory_run_outcomes', 'factory_interpreter_runs', 'factory_execution_correlations',
          'factory_dispatch_outbox', 'factory_evidence_verdicts', 'factory_candidate_manifests',
          'factory_candidate_jobs','factory_project_admissions'
        )
      `).map((row) => row.name),
    );
    if (!tables.has("factory_run_outcomes") || !tables.has("factory_interpreter_runs"))
      return "skipped" as const;

    const ledger = yield* RunOutcomeLedger.RunOutcomeLedger.pipe(
      Effect.provide(
        RunOutcomeLedger.layer.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
      ),
    );
    const existing = yield* ledger.getRunOutcomeByRunId(FactoryRunId.make(runId));
    if (Option.isSome(existing)) return "exists" as const;

    const [run] = yield* sql<{
      readonly project_id: string;
      readonly workflow_id: string;
      readonly version: number;
      readonly status: string;
      readonly execution_context_json: string;
      readonly started_at_ms: number;
      readonly updated_at_ms: number;
    }>`
      SELECT project_id, workflow_id, version, status, execution_context_json,
             started_at_ms, updated_at_ms
      FROM factory_interpreter_runs WHERE run_id = ${runId}
    `;
    if (run === undefined || !TERMINAL_RUN_STATUSES.has(run.status)) return "skipped" as const;

    // Verifiers judge the candidate after the builder step ends, so wait for their verdicts.
    if (tables.has("factory_candidate_manifests") && tables.has("factory_candidate_jobs")) {
      const [outstanding] = yield* sql`
        SELECT 1 FROM factory_candidate_jobs j
        JOIN factory_candidate_manifests m ON m.candidate_id = j.candidate_id
        WHERE m.run_id = ${runId} AND j.status IN ('pending', 'running')
        LIMIT 1
      `;
      if (outstanding !== undefined) return "deferred" as const;
      // Shared by websites a person judges, whose page check says nothing about the change, and
      // project commands, which were never recorded either (see factory_project_admissions below).
      const [judged] = yield* sql`
        SELECT 1 FROM factory_candidate_jobs j
        JOIN factory_candidate_manifests m ON m.candidate_id = j.candidate_id
        WHERE m.run_id = ${runId} AND j.status = 'project_checks_passed'
        LIMIT 1
      `;
      if (judged !== undefined) return "skipped" as const;
    }

    let requestId = Option.getOrUndefined(decodeRequestId(run.execution_context_json))?.requestId;
    if (requestId === undefined && tables.has("factory_execution_correlations")) {
      const [correlation] = yield* sql<{ readonly request_id: string }>`
        SELECT request_id FROM factory_execution_correlations
        WHERE interpreted_run_id = ${runId} LIMIT 1
      `;
      requestId = correlation?.request_id;
    }
    if (requestId === undefined || requestId.trim().length === 0) {
      yield* Effect.logInfo("Run outcome not recorded: the run has no request", { runId });
      return "skipped" as const;
    }

    if (
      tables.has("factory_project_admissions") &&
      (yield* sql`SELECT 1 FROM factory_project_admissions WHERE request_id=${requestId}`).length
    )
      return "skipped" as const;

    // The dispatcher names every attempt `${runId}:${nodeId}`; their costs are what BudgetTracker debited.
    const attemptPrefix = `${runId}:`;
    const dispatches = tables.has("factory_dispatch_outbox")
      ? yield* sql<{
          readonly provider_family: ExecutionProviderFamily;
          readonly model: string;
          readonly effort: string | null;
          readonly cost_usd: number | null;
        }>`
          SELECT provider_family, model, cost_usd,
            CASE WHEN turn_id IS NOT NULL AND json_extract(usage_json, '$.cancelledBeforePickup') IS NOT 1
              THEN json_extract(tariff_json, '$.effort') END AS effort
          FROM factory_dispatch_outbox
          WHERE substr(attempt_id, 1, ${attemptPrefix.length}) = ${attemptPrefix}
          ORDER BY created_at_ms, dispatch_id
        `
      : [];
    const harness = mostUsedHarness(dispatches);
    if (harness === undefined) {
      yield* Effect.logInfo("Run outcome not recorded: the run dispatched no provider step", {
        runId,
      });
      return "skipped" as const;
    }
    const totalCostUsd = Number(
      dispatches.reduce((sum, row) => sum + (row.cost_usd ?? 0), 0).toFixed(6),
    );

    const verdicts = tables.has("factory_evidence_verdicts")
      ? yield* sql<{
          readonly verdict: "pass" | "fail" | "blocked" | "exception";
          readonly plugin_name: string;
          readonly observed_summary: string;
          readonly blocked_cause: string | null;
        }>`
          SELECT verdict, plugin_name, observed_summary, blocked_cause
          FROM factory_evidence_verdicts v
          WHERE run_id = ${runId} AND invalidated_at_ms IS NULL
            AND generation = (
              SELECT MAX(generation) FROM factory_evidence_verdicts w
              WHERE w.criterion_id = v.criterion_id AND w.run_id = v.run_id
                AND w.invalidated_at_ms IS NULL
            )
        `
      : [];
    const verdictCounts = { pass: 0, fail: 0, blocked: 0, exception: 0 };
    const signatures = new Set<string>();
    for (const row of verdicts) {
      verdictCounts[row.verdict] += 1;
      if (row.verdict === "pass") continue;
      // Same source text FailureSignatureClusterer reads for verdict traces, so the two agree.
      const summary = row.observed_summary.trim();
      signatures.add(
        normalizeFailureSignature(
          summary.length > 0 ? summary : (row.blocked_cause ?? row.plugin_name),
        ),
      );
    }

    const outcome: AttributableRunOutcome = {
      outcomeId: runOutcomeIdFor(runId),
      runId: FactoryRunId.make(runId),
      projectId: ProjectId.make(run.project_id),
      requestId: FactoryRequestId.make(requestId),
      workflowId: WorkflowDefId.make(run.workflow_id),
      workflowVersion: run.version,
      harnessFamily: harness.family,
      modelId: TrimmedNonEmptyString.make(harness.model),
      effortLevel: harness.effort ? TrimmedNonEmptyString.make(harness.effort) : null,
      verdictCounts,
      totalCostUsd,
      totalDurationMs: Math.max(0, run.updated_at_ms - run.started_at_ms),
      failureSignatures: [...signatures].toSorted(),
      completedAtMs: run.updated_at_ms,
    };

    const written = yield* Effect.result(ledger.recordRunOutcome(outcome));
    if (written._tag === "Success") return "recorded" as const;
    // A concurrent caller can win between the check and the insert; its row is this run's outcome.
    const raced = yield* ledger.getRunOutcomeByRunId(outcome.runId);
    if (Option.isSome(raced)) return "exists" as const;
    return yield* written.failure;
  },
  (effect, _sql, runId) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Failed to record the run outcome", { runId, cause }).pipe(
              Effect.as("failed" as const),
            ),
      ),
    ),
);

const mostUsedHarness = (
  dispatches: ReadonlyArray<{
    readonly provider_family: ExecutionProviderFamily;
    readonly model: string;
    readonly effort: string | null;
  }>,
) => {
  type Harness = { family: ProviderFamily; model: string; count: number; effort: string | null };
  const counts = new Map<string, Harness>();
  for (const row of dispatches) {
    const family = HARNESS_FAMILY[row.provider_family];
    const model = row.model.trim();
    if (family === undefined || model.length === 0) continue;
    const key = `${family}\u001f${model}`;
    const entry = counts.get(key) ?? { family, model, count: 0, effort: row.effort };
    // One outcome cannot represent mixed or partially known efforts.
    if (entry.effort !== row.effort) entry.effort = null;
    entry.count += 1;
    counts.set(key, entry);
  }
  // Map keeps first-dispatch order, so a tie goes to the harness that ran first.
  let best: Harness | undefined;
  for (const entry of counts.values())
    if (best === undefined || entry.count > best.count) best = entry;
  return best;
};
