import {
  FactoryExecutionError,
  type FactoryExecutionGetRunTraceInput,
  FactoryExecutionGetRunTraceResult,
} from "@t3tools/contracts/factoryExecution";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { readOpenCheck } from "../distributed/PausedChecks.ts";
import type { ExecutionCorrelationRecord } from "./ExecutionLedgerStore.ts";
import type { UnresolvedDispatchPricing } from "./ProviderMeteredDispatcher.ts";

const checkpointWindow = 512;
const decodeTrace = Schema.decodeUnknownEffect(FactoryExecutionGetRunTraceResult);
const decodeTariff = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const parseTariff = (raw: string | null) =>
  raw === null ? undefined : Option.getOrUndefined(decodeTariff(raw));

/**
 * Called only after ExecutionRpc.getCorrelation has checked both request and
 * project access. Resolve the current pin again in the read transaction so a
 * correction cannot combine a new graph with old attempts. Only project safe
 * labels, never the workflow's input, prompt, credentials or error output.
 */
export const readRunTrace = Effect.fn("Execution.readRunTrace")(function* (
  sql: SqlClient.SqlClient,
  input: FactoryExecutionGetRunTraceInput,
  correlation: Pick<
    ExecutionCorrelationRecord,
    "projectId" | "requestId" | "correlationId" | "interpretedRunId"
  >,
  isDispatchActive: (id: string) => boolean,
  estimateUnresolvedDispatch: (record: UnresolvedDispatchPricing) => number | null,
) {
  const notFound = new FactoryExecutionError({
    reason: "not_found",
    message: "No current workflow run is available for this request.",
  });
  if (
    correlation.projectId !== input.projectId ||
    correlation.requestId !== input.requestId ||
    !correlation.interpretedRunId
  )
    return yield* notFound;
  const runId = correlation.interpretedRunId;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const [pin] = yield* sql`
      SELECT r.workflow_id AS workflowId, r.version, r.started_at_ms AS startedAtMs
      FROM factory_interpreter_runs r
      INNER JOIN factory_execution_correlations c ON c.interpreted_run_id=r.run_id AND c.project_id=r.project_id
      WHERE c.correlation_id=${correlation.correlationId} AND r.run_id=${runId}
        AND c.request_id=${input.requestId} AND r.project_id=${input.projectId}
        AND c.workflow_id=r.workflow_id AND c.workflow_version=r.version
        AND c.workflow_digest=r.canonical_sha256
    `;
        if (!pin) return yield* notFound;
        const nodes = yield* sql`
      SELECT json_extract(n.value,'$.nodeId') AS nodeId, json_extract(n.value,'$.label') AS label,
        json_extract(n.value,'$.kind') AS kind, json_extract(n.value,'$.role') AS role
      FROM factory_interpreter_runs r, json_each(r.definition_snapshot_json,'$.nodes') n
      WHERE r.run_id=${runId} ORDER BY n.key`;
        const edges = yield* sql`
      SELECT 'edge:'||json_extract(e.value,'$.edgeId') AS edgeId,
        json_extract(e.value,'$.fromNodeId') AS fromNodeId, json_extract(e.value,'$.toNodeId') AS toNodeId,
        CASE WHEN json_extract(e.value,'$.condition') IN ('success','failure','blocked','true','false')
          THEN json_extract(e.value,'$.condition') ELSE NULL END AS route
      FROM factory_interpreter_runs r, json_each(r.definition_snapshot_json,'$.edges') e
      WHERE r.run_id=${runId}
      UNION ALL
      SELECT 'default:'||json_extract(n.value,'$.nodeId'),json_extract(n.value,'$.nodeId'),
        json_extract(n.value,'$.defaultEdgeTarget'),'default'
      FROM factory_interpreter_runs r,json_each(r.definition_snapshot_json,'$.nodes') n
      WHERE r.run_id=${runId} AND json_extract(n.value,'$.kind')='branch'
        AND json_extract(n.value,'$.defaultEdgeTarget') IS NOT NULL`;
        const completed = yield* sql<{ value: string }>`
      SELECT n.value FROM factory_interpreter_runs r, json_each(r.completed_node_ids_json) n
      WHERE r.run_id=${runId} ORDER BY n.key`;
        const checkpoints = yield* sql`
      SELECT seq, at_ms AS atMs, status, node_id AS nodeId, completed_count AS completedCount
      FROM factory_interpreter_checkpoints WHERE run_id=${runId}
      ORDER BY seq DESC LIMIT ${checkpointWindow + 1}`;
        // Correlation IDs outlive a correction. The metered dispatcher uses these
        // exact attempt IDs for a node's original turn and its bounded repair.
        const dispatches = yield* sql<{
          readonly provider: string;
          readonly model: string;
          readonly unconfirmedDispatchId: string | null;
          readonly effort: string | null;
          readonly tariffJson: string | null;
          readonly resolutionActorId: string | null;
          readonly resolutionOutcome: string | null;
          readonly resolutionCostUsd: number | null;
          readonly resolutionCreatedAtMs: number | null;
          readonly unreportedSubagentTurns: number | null;
        }>`
      SELECT o.node_id AS nodeId,o.attempt_id AS attemptId,o.provider_family AS provider,o.model,o.status,
        CASE WHEN o.debit_pending=1 THEN o.dispatch_id END AS pendingDebitDispatchId,
        CASE WHEN o.status IN ('reserved','dispatched','interrupted') AND o.settled_at_ms IS NULL THEN o.dispatch_id END AS unconfirmedDispatchId,
        o.cost_usd AS costUsd,o.pricing_source AS pricingSource,o.duration_ms AS durationMs,o.updated_at_ms AS updatedAtMs,
        CASE WHEN o.turn_id IS NOT NULL AND json_extract(o.usage_json, '$.cancelledBeforePickup') IS NOT 1
          THEN json_extract(o.tariff_json, '$.effort') END AS effort,
        o.tariff_json AS tariffJson,r.actor_id AS resolutionActorId,r.outcome AS resolutionOutcome,
        r.cost_usd AS resolutionCostUsd,r.created_at_ms AS resolutionCreatedAtMs,
        json_extract(o.usage_json,'$.unreportedSubagentTurns') AS unreportedSubagentTurns
      FROM factory_dispatch_outbox o LEFT JOIN factory_dispatch_resolutions r ON r.dispatch_id=o.dispatch_id
      WHERE o.correlation_id=${correlation.correlationId}
      AND (o.project_id IS NULL OR o.project_id=${input.projectId})
      AND (o.request_id IS NULL OR o.request_id=${input.requestId})
      AND o.node_id IN (SELECT value FROM factory_interpreter_runs, json_each(node_ids_json) WHERE run_id=${runId})
      AND o.attempt_id IN (${runId} || ':' || o.node_id,${runId} || ':' || o.node_id || ':repair')
      ORDER BY o.created_at_ms,o.attempt_id`;
        // A restart re-binds the request to a new run; earlier top-level runs stay listed.
        const runs = yield* sql`
      SELECT r.run_id AS runId, r.status, r.started_at_ms AS startedAtMs
      FROM factory_interpreter_runs r
      WHERE r.project_id=${input.projectId} AND (r.run_id=${runId} OR (
        COALESCE(NULLIF(trim(json_extract(r.input_json,'$.requestId')),''),
          NULLIF(trim(json_extract(r.input_json,'$.factoryRequestId')),''))=${input.requestId}
        AND EXISTS (SELECT 1 FROM factory_workflow_starter_runs s
          WHERE 'interp-run-'||s.run_id=r.run_id AND s.project_id=r.project_id AND s.parent_run_id IS NULL)))
      ORDER BY r.started_at_ms, r.run_id`;
        const activity = yield* sql`
      SELECT seq,json_extract(event_json,'$.receivedAt') AS atMs,json_extract(event_json,'$.stepId') AS stepId,
        json_extract(event_json,'$.label') AS label,json_extract(event_json,'$.kind') AS kind
      FROM factory_events WHERE request_id=${input.requestId} AND json_extract(event_json,'$.runId')=${runId}
        AND json_extract(event_json,'$.requestId')=request_id
        AND json_extract(event_json,'$.late')=0 AND json_extract(event_json,'$.kind')!='liveness'
      ORDER BY seq DESC LIMIT 100`;
        const check = yield* readOpenCheck(sql, runId);
        return yield* decodeTrace({
          ...input,
          ...pin,
          runId,
          ...(check ? { waitsForCheck: true } : {}),
          ...(check && check.paused_at_ms !== null ? { pausedCheck: check.node_id } : {}),
          nodes,
          edges,
          completed: completed.map((row) => row.value),
          checkpoints: checkpoints.slice(0, checkpointWindow).reverse(),
          truncated: checkpoints.length > checkpointWindow,
          dispatches: dispatches.map(
            ({
              tariffJson,
              effort,
              resolutionActorId,
              resolutionOutcome,
              resolutionCostUsd,
              resolutionCreatedAtMs,
              unreportedSubagentTurns,
              ...row
            }) => {
              const unconfirmedDispatchId =
                row.unconfirmedDispatchId !== null && !isDispatchActive(row.unconfirmedDispatchId)
                  ? row.unconfirmedDispatchId
                  : null;
              return {
                ...row,
                ...(effort ? { effort } : {}),
                unconfirmedDispatchId,
                pricingNote: unreportedSubagentTurns
                  ? `The provider did not report what its subagents used, so Factory charged an estimate for ${unreportedSubagentTurns} subagent turn${unreportedSubagentTurns === 1 ? "" : "s"}.`
                  : null,
                // An owner may settle only an unconfirmed turn, at exactly this amount.
                estimatedCostUsd:
                  unconfirmedDispatchId === null
                    ? null
                    : estimateUnresolvedDispatch({
                        providerFamily: row.provider,
                        model: row.model,
                        tariff: parseTariff(tariffJson),
                      }),
                resolution:
                  resolutionActorId === null
                    ? null
                    : {
                        actorId: resolutionActorId,
                        outcome: resolutionOutcome,
                        costUsd: resolutionCostUsd,
                        createdAtMs: resolutionCreatedAtMs,
                      },
              };
            },
          ),
          activity,
          runs,
        });
      }),
    )
    .pipe(
      Effect.mapError((err) =>
        err._tag === "FactoryExecutionError"
          ? err
          : new FactoryExecutionError({
              reason: "execution_failed",
              message: "The run history could not be read.",
            }),
      ),
    );
});
