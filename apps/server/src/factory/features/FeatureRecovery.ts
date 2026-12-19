import { FactoryIntakeError, type FactoryIntakeRestartWorkItemInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { buildsDecision } from "../execution/BuildsSwitch.ts";
import { readInstalledControlMode } from "../steering/FactoryDrainControl.ts";

const stale = () =>
  new FactoryIntakeError({
    reason: "invalid_input",
    message: "Refresh the board and check the current feature before rebuilding.",
  });

// The caller owns the transaction, including the audit entry and the intake key change.
export const requestRebuild = Effect.fn("FeatureRecovery.requestRebuild")(function* (
  sql: SqlClient.SqlClient,
  input: FactoryIntakeRestartWorkItemInput,
  now: number,
) {
  const { projectId, workItemId, feature } = input;
  if (
    !feature ||
    (yield* buildsDecision(sql, projectId)) !== null ||
    (yield* readInstalledControlMode(sql)) !== "open"
  )
    return yield* stale();
  const [row] = yield* sql<{
    starter: string;
    key: string;
    ready: string | null;
    interpreted: string;
    generation: number;
  }>`
    SELECT f.active_run_id AS starter,w.idempotency_key AS key,f.ready_head AS ready,c.interpreted_run_id AS interpreted,f.generation
    FROM factory_feature_runs f JOIN factory_execution_correlations c ON c.outer_run_id=f.active_run_id AND c.project_id=f.project_id AND c.request_id=f.request_id
    JOIN factory_work_items w ON w.project_id=f.project_id AND w.request_id=f.request_id
    JOIN factory_workflow_starter_runs s ON s.run_id=f.active_run_id AND s.idempotency_key=w.idempotency_key
    JOIN factory_intake_outbox o ON o.work_item_id=w.work_item_id AND o.idempotency_key=w.idempotency_key
    WHERE f.feature_id=${feature.id} AND f.generation=${feature.generation} AND f.project_id=${projectId} AND w.work_item_id=${workItemId}
      AND f.retired=0 AND f.restart_key IS NULL AND c.pr_number IS NULL AND c.pending_delivery IS NULL
      AND ((c.status IN ('running','waiting_approval') AND s.status IN ('pending','running'))
        OR (f.ready_head IS NOT NULL AND c.status='completed' AND s.status='completed'))
      AND EXISTS(SELECT 1 FROM json_each(f.progress_json) t WHERE t.value->>'id'=${feature.ticketId}
        AND t.value->>'state' IN ('failed','verified','proof'))
      AND NOT EXISTS(SELECT 1 FROM factory_feature_advance_holds h WHERE h.feature_id=f.feature_id AND h.expires_at_ms>${now})
      AND (f.ready_head IS NULL OR (o.status='dispatched' AND EXISTS(
        SELECT 1 FROM factory_interpreter_runs r LEFT JOIN factory_steering_decisions d ON d.decision_id=r.pending_decision_id
        WHERE r.run_id=c.interpreted_run_id AND ((r.status='waiting_approval' AND d.state='open') OR r.status='completed'))))
  `;
  if (!row) return yield* stale();
  const next = row.generation + 1;
  const key = row.ready ? row.key.replace(/#feature-\d+$/, "") + "#feature-" + next : null;
  const [changed] =
    yield* sql`UPDATE factory_feature_runs SET generation=${next},notice=NULL,failure=NULL,
    ready_head=NULL,overlap=NULL,failed_inputs=NULL,intended_head=NULL,progress_json='[]',restart_key=${key},
    corrections=json_insert(corrections,'$[#]',json_object('id',${feature.ticketId},'generation',${next},'note',${feature.note?.trim() ?? ""}))
    WHERE feature_id=${feature.id} AND generation=${feature.generation} RETURNING feature_id`;
  if (!changed) return yield* stale();
  yield* sql`UPDATE factory_feature_integrations SET verified=0 WHERE feature_id=${feature.id}`;
  if (key) {
    yield* sql`UPDATE factory_steering_decisions SET state='closed',action='superseded'
      WHERE state='open' AND decision_id=(SELECT pending_decision_id FROM factory_interpreter_runs WHERE run_id=${row.interpreted})`;
    yield* sql`UPDATE factory_interpreter_runs SET status='cancelled',updated_at_ms=${now} WHERE run_id=${row.interpreted} AND status='waiting_approval'`;
    yield* sql`UPDATE factory_workflow_starter_runs SET status='cancelled',ended_at_ms=${now} WHERE run_id=${row.starter}`;
    yield* sql`UPDATE factory_execution_correlations SET status='cancelled',updated_at_ms=${now} WHERE outer_run_id=${row.starter}`;
    yield* sql`UPDATE factory_intake_outbox SET status='pending',attempts=0,claimed_at_ms=NULL,dispatched_run_id=NULL,last_error=NULL,idempotency_key=${key},updated_at_ms=${now} WHERE work_item_id=${workItemId} AND idempotency_key=${row.key}`;
    yield* sql`UPDATE factory_work_items SET workflow_run_id=NULL,idempotency_key=${key},updated_at_ms=${now} WHERE work_item_id=${workItemId} AND idempotency_key=${row.key}`;
  }
});
