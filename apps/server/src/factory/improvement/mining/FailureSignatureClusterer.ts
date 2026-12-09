// @effect-diagnostics-next-line nodeBuiltinImport:off -- Computes deterministic SHA-256 cluster IDs.
import * as NodeCrypto from "node:crypto";

import {
  AttributableRunOutcome,
  FactoryImprovementError,
  FactoryRequestId,
  FactoryRunId,
  FailureClusterId,
  type FailureClusterView,
  ProjectId,
  type ProviderFamily,
  RunOutcomeId,
  TrimmedNonEmptyString,
  WorkflowDefId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { BudgetEnforcementPort } from "../../e/ports/BudgetEnforcementPort.ts";
import {
  type ClusterRunsResult,
  FailureMiningPort,
  type ListFailureClustersInput,
} from "../../f/ports/FailureMiningPort.ts";

const isImprovementError = Schema.is(FactoryImprovementError);

const FailureSignaturesJsonSchema = Schema.fromJsonString(Schema.Array(TrimmedNonEmptyString));
const decodeFailureSignatures = Schema.decodeUnknownEffect(FailureSignaturesJsonSchema);

const AttributableOutcomeJsonSchema = Schema.fromJsonString(AttributableRunOutcome);
const encodeAttributableOutcome = Schema.encodeEffect(AttributableOutcomeJsonSchema);
const decodeAttributableOutcome = Schema.decodeUnknownEffect(AttributableOutcomeJsonSchema);

const CANONICAL_SIGNATURE_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+){1,4}$/;

const sha256Hex = (input: string): string =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

/**
 * Deterministic failure signature normalizer (`F-4`).
 * Maps noisy verifier traces, error messages, and raw class strings to canonical dot-separated
 * signatures (e.g. `verifier.a11y.snackbar_missing_label`, `verifier.timing.toast_duration_short`,
 * `build.verify_loop.repeated_retry`) while preserving already-canonical signatures.
 */
export const normalizeFailureSignature = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "runtime.failure.unknown";
  }

  const lower = trimmed.toLowerCase();

  // Preserve already-canonical dot-separated signatures verbatim.
  if (CANONICAL_SIGNATURE_PATTERN.test(lower)) {
    return lower;
  }

  // Known canonical failure class mappings.
  if (
    lower.includes("snackbar") &&
    (lower.includes("label") ||
      lower.includes("aria") ||
      lower.includes("accessible name") ||
      lower.includes("a11y"))
  ) {
    return "verifier.a11y.snackbar_missing_label";
  }

  if (
    lower.includes("toast") &&
    (lower.includes("duration") ||
      lower.includes("timing") ||
      lower.includes("short") ||
      lower.includes("dismiss"))
  ) {
    return "verifier.timing.toast_duration_short";
  }

  if (
    lower.includes("verify_loop") ||
    lower.includes("verify loop") ||
    lower.includes("repeated retry") ||
    lower.includes("retry loop") ||
    lower.includes("max retries") ||
    (lower.includes("build") && lower.includes("retry"))
  ) {
    return "build.verify_loop.repeated_retry";
  }

  // Strip dynamic identifiers, timestamps, paths, and line/column suffixes.
  const cleaned = lower
    .replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, " ")
    .replaceAll(/\b[0-9a-f]{12,}\b/g, " ")
    .replaceAll(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?/g, " ")
    .replaceAll(/\/[Uu]sers\/[^\s"'`]+/g, " ")
    .replaceAll(/\/home\/[^\s"'`]+/g, " ")
    .replaceAll(/[a-z]:\\+[Uu]sers\\+[^\s"'`]+/g, " ")
    .replaceAll(/:\d+(?::\d+)?/g, " ");

  const tokens = cleaned
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && !/^\d+$/.test(token))
    .slice(0, 6);

  const slug = (tokens.length > 0 ? tokens.join("_") : "unknown").slice(0, 64);

  if (
    lower.includes("a11y") ||
    lower.includes("aria") ||
    lower.includes("accessibility") ||
    lower.includes("wcag") ||
    lower.includes("contrast")
  ) {
    return `verifier.a11y.${slug}`;
  }
  if (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("duration") ||
    lower.includes("timing") ||
    lower.includes("latency")
  ) {
    return `verifier.timing.${slug}`;
  }
  if (
    lower.includes("build") ||
    lower.includes("compile") ||
    lower.includes("typecheck") ||
    lower.includes("retry")
  ) {
    return `build.verify_loop.${slug}`;
  }
  if (
    lower.includes("verifier") ||
    lower.includes("verdict") ||
    lower.includes("assertion") ||
    lower.includes("expected")
  ) {
    return `verifier.check.${slug}`;
  }
  return `runtime.failure.${slug}`;
};

const extractFailureCategory = (signature: string): string => {
  const parts = signature.split(".");
  return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : (parts[0] ?? "general");
};

const computeClusterId = (projectId: ProjectId, signature: string): FailureClusterId =>
  FailureClusterId.make(`cluster:${sha256Hex(`${projectId}:${signature}`).slice(0, 12)}`);

export interface VerifierFailureTrace {
  readonly runId: FactoryRunId;
  readonly projectId?: ProjectId;
  readonly rawSignature?: string;
  readonly observedSummary?: string;
  readonly pluginName?: string;
  readonly verdict?: "fail" | "blocked" | "exception";
  readonly recordedAtMs?: number;
}

export interface FailureSignatureClustererOptions {
  readonly outcomesProvider?: (
    projectId: ProjectId,
    sinceMs?: number,
  ) => Effect.Effect<ReadonlyArray<AttributableRunOutcome>, FactoryImprovementError>;
  readonly traceProvider?: (
    projectId: ProjectId,
    sinceMs?: number,
  ) => Effect.Effect<ReadonlyArray<VerifierFailureTrace>, FactoryImprovementError>;
}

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

interface FailureClusterRow {
  readonly cluster_id: string;
  readonly project_id: string;
  readonly signature_key: string;
  readonly category: string;
  readonly summary: string;
  readonly recurrence_count: number;
  readonly first_seen_at_ms: number;
  readonly last_seen_at_ms: number;
  readonly updated_at_ms: number;
}

interface FailureClusterRunRow {
  readonly cluster_id: string;
  readonly run_id: string;
  readonly project_id: string;
  readonly outcome_json: string;
  readonly recorded_at_ms: number;
}

const mapStoreError =
  (operation: string, projectId?: ProjectId) =>
  (cause: unknown): FactoryImprovementError =>
    isImprovementError(cause)
      ? cause
      : new FactoryImprovementError({
          reason: "store",
          ...(projectId !== undefined ? { projectId } : {}),
          message: `${operation} failed: ${String(cause)}`,
        });

const compareClusters = (a: FailureClusterView, b: FailureClusterView): number =>
  b.runCount - a.runCount || a.signature.localeCompare(b.signature);

const make = Effect.fn("FailureSignatureClusterer.make")(function* (
  options: FailureSignatureClustererOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const budgetPortOpt = yield* Effect.serviceOption(BudgetEnforcementPort);

  const tableExists = Effect.fn("FailureSignatureClusterer.tableExists")(function* (
    tableName: string,
  ) {
    const rows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName} LIMIT 1
      `.pipe(Effect.mapError(mapStoreError(`Inspect table ${tableName}`)));
    return rows.length > 0;
  });

  const readOutcomesFromSqlite = Effect.fn("FailureSignatureClusterer.readOutcomesFromSqlite")(
    function* (projectId: ProjectId, sinceMs?: number) {
      if (!(yield* tableExists("factory_run_outcomes"))) {
        return [] as ReadonlyArray<AttributableRunOutcome>;
      }
      const sinceBound = sinceMs ?? null;
      const rows = yield* sql<RunOutcomeRow>`
          SELECT outcome_id, run_id, project_id, request_id, workflow_id, workflow_version,
                 harness_family, model_id, effort_level, verdict_pass, verdict_fail,
                 verdict_blocked, verdict_exception, total_cost_usd, total_duration_ms,
                 failure_signatures_json, completed_at_ms
          FROM factory_run_outcomes
          WHERE project_id = ${projectId}
            AND (${sinceBound} IS NULL OR completed_at_ms >= ${sinceBound})
          ORDER BY completed_at_ms ASC, outcome_id ASC
        `.pipe(Effect.mapError(mapStoreError("Query factory_run_outcomes", projectId)));

      const outcomes: Array<AttributableRunOutcome> = [];
      for (const row of rows) {
        const failureSignatures = yield* decodeFailureSignatures(row.failure_signatures_json).pipe(
          Effect.mapError(
            mapStoreError(`Decode failureSignatures for ${row.outcome_id}`, projectId),
          ),
        );
        outcomes.push({
          outcomeId: RunOutcomeId.make(row.outcome_id),
          runId: FactoryRunId.make(row.run_id),
          projectId: ProjectId.make(row.project_id),
          requestId: FactoryRequestId.make(row.request_id),
          workflowId: WorkflowDefId.make(row.workflow_id),
          workflowVersion: row.workflow_version,
          harnessFamily: row.harness_family,
          modelId: TrimmedNonEmptyString.make(row.model_id),
          effortLevel:
            row.effort_level === null ? null : TrimmedNonEmptyString.make(row.effort_level),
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
        });
      }
      return outcomes;
    },
  );

  const readVerifierTracesFromSqlite = Effect.fn(
    "FailureSignatureClusterer.readVerifierTracesFromSqlite",
  )(function* (projectId: ProjectId, runIds: ReadonlyArray<FactoryRunId>) {
    if (runIds.length === 0) {
      return [] as ReadonlyArray<VerifierFailureTrace>;
    }
    const runIdSet = new Set<string>(runIds);
    const traces: Array<VerifierFailureTrace> = [];

    // Support optional B2 verifier trace table (`factory_verification_verdicts`).
    if (yield* tableExists("factory_verification_verdicts")) {
      const rows = yield* sql<Readonly<Record<string, unknown>>>`
          SELECT * FROM factory_verification_verdicts
          WHERE verdict IN ('fail', 'blocked', 'exception')
        `.pipe(Effect.mapError(mapStoreError("Query factory_verification_verdicts", projectId)));

      for (const row of rows) {
        const runIdVal = typeof row.run_id === "string" ? row.run_id : null;
        if (runIdVal === null || !runIdSet.has(runIdVal)) continue;
        const rawSig =
          typeof row.failure_signature === "string"
            ? row.failure_signature
            : typeof row.signature === "string"
              ? row.signature
              : undefined;
        const observed =
          typeof row.observed_summary === "string"
            ? row.observed_summary
            : typeof row.error_message === "string"
              ? row.error_message
              : typeof row.reason === "string"
                ? row.reason
                : undefined;
        const pluginName = typeof row.plugin_name === "string" ? row.plugin_name : undefined;
        const recordedAtMs =
          typeof row.recorded_at_ms === "number" ? row.recorded_at_ms : undefined;
        const verdictRaw = row.verdict;
        const verdict =
          verdictRaw === "fail" || verdictRaw === "blocked" || verdictRaw === "exception"
            ? verdictRaw
            : undefined;
        traces.push({
          runId: FactoryRunId.make(runIdVal),
          projectId,
          ...(rawSig !== undefined ? { rawSignature: rawSig } : {}),
          ...(observed !== undefined ? { observedSummary: observed } : {}),
          ...(pluginName !== undefined ? { pluginName } : {}),
          ...(verdict !== undefined ? { verdict } : {}),
          ...(recordedAtMs !== undefined ? { recordedAtMs } : {}),
        });
      }
    }

    // Also support B2 evidence verdict table (`factory_evidence_verdicts`).
    if (yield* tableExists("factory_evidence_verdicts")) {
      const rows = yield* sql<{
        readonly run_id: string;
        readonly plugin_name: string;
        readonly verdict: "fail" | "blocked" | "exception";
        readonly observed_summary: string;
        readonly blocked_cause: string | null;
        readonly recorded_at_ms: number;
      }>`
          SELECT run_id, plugin_name, verdict, observed_summary, blocked_cause, recorded_at_ms
          FROM factory_evidence_verdicts
          WHERE verdict IN ('fail', 'blocked', 'exception')
            AND invalidated_at_ms IS NULL
        `.pipe(Effect.mapError(mapStoreError("Query factory_evidence_verdicts", projectId)));

      for (const row of rows) {
        if (!runIdSet.has(row.run_id)) continue;
        const summary =
          row.observed_summary.trim().length > 0
            ? row.observed_summary
            : (row.blocked_cause ?? row.plugin_name);
        traces.push({
          runId: FactoryRunId.make(row.run_id),
          projectId,
          observedSummary: summary,
          pluginName: row.plugin_name,
          verdict: row.verdict,
          recordedAtMs: row.recorded_at_ms,
        });
      }
    }

    return traces;
  });

  const loadOutcomes = Effect.fn("FailureSignatureClusterer.loadOutcomes")(function* (
    projectId: ProjectId,
    sinceMs?: number,
  ) {
    const byRunId = new Map<FactoryRunId, AttributableRunOutcome>();

    if (Option.isSome(budgetPortOpt)) {
      const fromBudget = yield* budgetPortOpt.value
        .listRunOutcomes({
          projectId,
          ...(sinceMs !== undefined ? { sinceMs } : {}),
        })
        .pipe(
          Effect.mapError(mapStoreError("List outcomes from BudgetEnforcementPort", projectId)),
        );
      for (const outcome of fromBudget) {
        if (outcome.projectId === projectId) {
          byRunId.set(outcome.runId, outcome);
        }
      }
    } else {
      const fromSql = yield* readOutcomesFromSqlite(projectId, sinceMs);
      for (const outcome of fromSql) {
        if (outcome.projectId === projectId) {
          byRunId.set(outcome.runId, outcome);
        }
      }
    }

    if (options.outcomesProvider !== undefined) {
      const provided = yield* options.outcomesProvider(projectId, sinceMs);
      for (const outcome of provided) {
        if (
          outcome.projectId === projectId &&
          (sinceMs === undefined || outcome.completedAtMs >= sinceMs)
        ) {
          byRunId.set(outcome.runId, outcome);
        }
      }
    }

    return [...byRunId.values()].toSorted(
      (a, b) => a.completedAtMs - b.completedAtMs || a.runId.localeCompare(b.runId),
    );
  });

  const loadClusterRunIds = Effect.fn("FailureSignatureClusterer.loadClusterRunIds")(function* (
    projectId: ProjectId,
    clusterId: string,
  ) {
    const rows = yield* sql<{ readonly run_id: string }>`
        SELECT run_id
        FROM factory_failure_cluster_runs
        WHERE project_id = ${projectId} AND cluster_id = ${clusterId}
        ORDER BY recorded_at_ms ASC, run_id ASC
      `.pipe(Effect.mapError(mapStoreError("Load cluster run IDs", projectId)));
    return rows.map((row) => FactoryRunId.make(row.run_id));
  });

  const rowToClusterView = Effect.fn("FailureSignatureClusterer.rowToClusterView")(function* (
    row: FailureClusterRow,
  ) {
    const projectId = ProjectId.make(row.project_id);
    const sourceRunIds = yield* loadClusterRunIds(projectId, row.cluster_id);
    return {
      clusterId: FailureClusterId.make(row.cluster_id),
      projectId,
      signature: TrimmedNonEmptyString.make(row.signature_key),
      normalizedCategory: TrimmedNonEmptyString.make(row.category),
      runCount: row.recurrence_count,
      sourceRunIds,
      sampleSummary: row.summary,
      firstSeenAtMs: row.first_seen_at_ms,
      lastSeenAtMs: row.last_seen_at_ms,
    } satisfies FailureClusterView;
  });

  const clusterFailures: FailureMiningPort["Service"]["clusterFailures"] = Effect.fn(
    "FailureSignatureClusterer.clusterFailures",
  )(function* (projectId, sinceMs) {
    if (projectId.trim().length === 0) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        message: "projectId must be non-empty.",
      });
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const outcomes = yield* loadOutcomes(projectId, sinceMs);
    const runIds = outcomes.map((item) => item.runId);

    const sqlTraces = yield* readVerifierTracesFromSqlite(projectId, runIds);
    const injectedTraces =
      options.traceProvider !== undefined ? yield* options.traceProvider(projectId, sinceMs) : [];

    const tracesByRunId = new Map<FactoryRunId, Array<VerifierFailureTrace>>();
    for (const trace of [...sqlTraces, ...injectedTraces]) {
      if (trace.projectId !== undefined && trace.projectId !== projectId) continue;
      const list = tracesByRunId.get(trace.runId) ?? [];
      list.push(trace);
      tracesByRunId.set(trace.runId, list);
    }

    const grouped = new Map<string, Map<FactoryRunId, AttributableRunOutcome>>();
    for (const outcome of outcomes) {
      const normalizedSigs = new Set<string>();
      for (const rawSig of outcome.failureSignatures) {
        if (rawSig.trim().length > 0) {
          normalizedSigs.add(normalizeFailureSignature(rawSig));
        }
      }
      const runTraces = tracesByRunId.get(outcome.runId) ?? [];
      for (const trace of runTraces) {
        const candidate =
          trace.rawSignature ??
          (trace.observedSummary !== undefined && trace.observedSummary.trim().length > 0
            ? trace.observedSummary
            : trace.pluginName);
        if (candidate !== undefined && candidate.trim().length > 0) {
          normalizedSigs.add(normalizeFailureSignature(candidate));
        }
      }

      for (const sig of normalizedSigs) {
        const runMap = grouped.get(sig) ?? new Map<FactoryRunId, AttributableRunOutcome>();
        runMap.set(outcome.runId, outcome);
        grouped.set(sig, runMap);
      }
    }

    const views: Array<FailureClusterView> = [];

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (const [signature, runMap] of [...grouped.entries()].toSorted(([a], [b]) =>
            a.localeCompare(b),
          )) {
            const sortedRuns = [...runMap.values()].toSorted(
              (a, b) => a.completedAtMs - b.completedAtMs || a.runId.localeCompare(b.runId),
            );
            const clusterId = computeClusterId(projectId, signature);
            const category = extractFailureCategory(signature);
            const sourceRunIds = sortedRuns.map((run) => run.runId);
            const recurrenceCount = sourceRunIds.length;
            const firstSeenAtMs = sortedRuns[0]?.completedAtMs ?? 0;
            const lastSeenAtMs = sortedRuns[sortedRuns.length - 1]?.completedAtMs ?? 0;
            const summary = `Recurring signature ${signature} across ${recurrenceCount} run(s).`;

            yield* sql`
                INSERT INTO factory_failure_clusters (
                  cluster_id, project_id, signature_key, category, summary,
                  recurrence_count, first_seen_at_ms, last_seen_at_ms, updated_at_ms
                ) VALUES (
                  ${clusterId}, ${projectId}, ${signature}, ${category}, ${summary},
                  ${recurrenceCount}, ${firstSeenAtMs}, ${lastSeenAtMs}, ${nowMs}
                )
                ON CONFLICT (project_id, signature_key) DO UPDATE SET
                  category = excluded.category,
                  summary = excluded.summary,
                  recurrence_count = excluded.recurrence_count,
                  first_seen_at_ms = excluded.first_seen_at_ms,
                  last_seen_at_ms = excluded.last_seen_at_ms,
                  updated_at_ms = excluded.updated_at_ms
              `;

            for (const run of sortedRuns) {
              const outcomeJson = yield* encodeAttributableOutcome(run);
              yield* sql`
                  INSERT INTO factory_failure_cluster_runs (
                    cluster_id, run_id, project_id, outcome_json, recorded_at_ms
                  ) VALUES (
                    ${clusterId}, ${run.runId}, ${projectId}, ${outcomeJson}, ${run.completedAtMs}
                  )
                  ON CONFLICT (cluster_id, run_id) DO UPDATE SET
                    outcome_json = excluded.outcome_json,
                    recorded_at_ms = excluded.recorded_at_ms
                `;
            }

            // Recompute exact stored cluster bounds so repeated clusterFailures(projectId, sinceMs)
            // never drifts out of sync with factory_failure_cluster_runs.
            const storedRuns = yield* sql<{
              readonly run_id: string;
              readonly recorded_at_ms: number;
            }>`
                SELECT run_id, recorded_at_ms
                FROM factory_failure_cluster_runs
                WHERE cluster_id = ${clusterId} AND project_id = ${projectId}
                ORDER BY recorded_at_ms ASC, run_id ASC
              `;
            const storedRunIds = storedRuns.map((row) => FactoryRunId.make(row.run_id));
            const storedCount = storedRunIds.length;
            const storedFirst = storedRuns[0]?.recorded_at_ms ?? firstSeenAtMs;
            const storedLast = storedRuns[storedRuns.length - 1]?.recorded_at_ms ?? lastSeenAtMs;
            const storedSummary = `Recurring signature ${signature} across ${storedCount} run(s).`;

            if (storedCount !== recurrenceCount) {
              yield* sql`
                  UPDATE factory_failure_clusters
                  SET recurrence_count = ${storedCount},
                      first_seen_at_ms = ${storedFirst},
                      last_seen_at_ms = ${storedLast},
                      summary = ${storedSummary},
                      updated_at_ms = ${nowMs}
                  WHERE cluster_id = ${clusterId}
                `;
            }

            views.push({
              clusterId,
              projectId,
              signature: TrimmedNonEmptyString.make(signature),
              normalizedCategory: TrimmedNonEmptyString.make(category),
              runCount: storedCount,
              sourceRunIds: storedRunIds,
              sampleSummary: storedSummary,
              firstSeenAtMs: storedFirst,
              lastSeenAtMs: storedLast,
            });
          }
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Persist failure clusters", projectId)));

    return views.toSorted(compareClusters);
  });

  const listClusters: FailureMiningPort["Service"]["listClusters"] = Effect.fn(
    "FailureSignatureClusterer.listClusters",
  )(function* (input: ListFailureClustersInput) {
    if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit <= 0)) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: "listClusters limit must be a positive integer.",
      });
    }

    const sinceBound = input.sinceMs ?? null;
    const rows =
      input.limit !== undefined
        ? yield* sql<FailureClusterRow>`
              SELECT cluster_id, project_id, signature_key, category, summary,
                     recurrence_count, first_seen_at_ms, last_seen_at_ms, updated_at_ms
              FROM factory_failure_clusters
              WHERE project_id = ${input.projectId}
                AND (${sinceBound} IS NULL OR last_seen_at_ms >= ${sinceBound})
              ORDER BY recurrence_count DESC, signature_key ASC
              LIMIT ${input.limit}
            `.pipe(
            Effect.mapError(mapStoreError("List failure clusters with limit", input.projectId)),
          )
        : yield* sql<FailureClusterRow>`
              SELECT cluster_id, project_id, signature_key, category, summary,
                     recurrence_count, first_seen_at_ms, last_seen_at_ms, updated_at_ms
              FROM factory_failure_clusters
              WHERE project_id = ${input.projectId}
                AND (${sinceBound} IS NULL OR last_seen_at_ms >= ${sinceBound})
              ORDER BY recurrence_count DESC, signature_key ASC
            `.pipe(Effect.mapError(mapStoreError("List failure clusters", input.projectId)));

    const views: Array<FailureClusterView> = [];
    for (const row of rows) {
      views.push(yield* rowToClusterView(row));
    }
    return views;
  });

  const getClusterRuns: FailureMiningPort["Service"]["getClusterRuns"] = Effect.fn(
    "FailureSignatureClusterer.getClusterRuns",
  )(function* (projectId, clusterId) {
    const clusterRows = yield* sql<FailureClusterRow>`
        SELECT cluster_id, project_id, signature_key, category, summary,
               recurrence_count, first_seen_at_ms, last_seen_at_ms, updated_at_ms
        FROM factory_failure_clusters
        WHERE cluster_id = ${clusterId} AND project_id = ${projectId}
        LIMIT 1
      `.pipe(Effect.mapError(mapStoreError("Load failure cluster", projectId)));

    const clusterRow = clusterRows[0];
    if (clusterRow === undefined) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId,
        message: `Failure cluster ${clusterId} not found in project ${projectId}.`,
      });
    }

    const runRows = yield* sql<FailureClusterRunRow>`
        SELECT cluster_id, run_id, project_id, outcome_json, recorded_at_ms
        FROM factory_failure_cluster_runs
        WHERE cluster_id = ${clusterId} AND project_id = ${projectId}
        ORDER BY recorded_at_ms ASC, run_id ASC
      `.pipe(Effect.mapError(mapStoreError("Load cluster runs", projectId)));

    const runs: Array<AttributableRunOutcome> = [];
    for (const row of runRows) {
      const decoded = yield* decodeAttributableOutcome(row.outcome_json).pipe(
        Effect.mapError(mapStoreError(`Decode cluster run outcome for ${row.run_id}`, projectId)),
      );
      runs.push(decoded);
    }

    const cluster = yield* rowToClusterView(clusterRow);
    return { cluster, runs } satisfies ClusterRunsResult;
  });

  return FailureMiningPort.of({
    clusterFailures,
    listClusters,
    getClusterRuns,
  });
});

export const makeFailureSignatureClustererLayer = (
  options?: FailureSignatureClustererOptions,
): Layer.Layer<FailureMiningPort, never, SqlClient.SqlClient> =>
  Layer.effect(FailureMiningPort, make(options));

export const layer: Layer.Layer<FailureMiningPort, never, SqlClient.SqlClient> =
  makeFailureSignatureClustererLayer();
