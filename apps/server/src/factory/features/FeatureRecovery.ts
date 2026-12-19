import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import type { WorkflowExecutionDelegate } from "../workflows/WorkflowStarterPort.ts";
import { readManualApproval } from "../intake/manual/ManualPmPushPlugin.ts";
import {
  WorkflowDefId,
  type ProjectId,
  FactoryIntakeError,
  type FactoryIntakeRestartWorkItemInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { buildsDecision } from "../execution/BuildsSwitch.ts";
import { readInstalledControlMode } from "../steering/FactoryDrainControl.ts";

const stale = () =>
  new FactoryIntakeError({
    reason: "invalid_input",
    message: "Refresh the board and check the current feature before rebuilding.",
  });

// The caller rechecks this inside the outbox reset transaction. Ticket progress alone
// cannot authorize a retry: it may describe a previous generation or a stale approval.
export const featureParentRecovery = Effect.fn("FeatureRecovery.featureParentRecovery")(
  function* (
    sql: SqlClient.SqlClient,
    projectId: ProjectId,
    workItemId: string,
    resolve?: WorkflowExecutionDelegate["resolveEffectiveVersion"],
  ) {
    if (
      !resolve ||
      (yield* buildsDecision(sql, projectId)) !== null ||
      (yield* readInstalledControlMode(sql)) !== "open"
    )
      return null;
    const now = yield* Clock.currentTimeMillis;
    const [row] = yield* sql<{
      request_id: string;
      pm_actor_id: string;
      workflow_id: string;
      workflow_digest: string;
      workflow_version: number;
    }>`
    SELECT f.request_id,c.pm_actor_id,c.workflow_id,c.workflow_digest,c.workflow_version
    FROM factory_work_items w JOIN factory_intake_outbox o ON o.work_item_id=w.work_item_id
      AND o.project_id=w.project_id AND o.idempotency_key=w.idempotency_key
    JOIN factory_workflow_starter_runs s ON s.project_id=w.project_id AND s.idempotency_key=o.idempotency_key
      AND s.workflow_name=o.workflow_name AND s.version=o.workflow_version
    JOIN factory_feature_runs f ON f.project_id=w.project_id AND f.request_id=w.request_id AND f.active_run_id=s.run_id
    JOIN factory_execution_correlations c ON c.project_id=f.project_id AND c.request_id=f.request_id AND c.outer_run_id=s.run_id
    WHERE w.work_item_id=${workItemId} AND w.project_id=${projectId} AND w.source='manual' AND w.workflow_run_id IS NULL
      AND o.status='failed' AND s.status='pending' AND s.output_json IS NULL AND f.retired=0 AND f.restart_key IS NULL
      AND c.status='running' AND c.pr_number IS NULL AND c.pending_delivery IS NULL
      AND c.workflow_id=s.workflow_name AND c.workflow_version=s.version AND c.pm_thread_id=f.request_id
      AND f.request_id=o.payload_json->>'requestId' AND f.request_id=o.payload_json->>'pmThreadId'
      AND f.project_id=o.payload_json->>'projectId'
      AND c.pm_actor_id=o.payload_json->>'pmActorId' AND c.spec_id=o.payload_json->>'specId'
      AND c.criteria_hash=o.payload_json->>'criteriaHash' AND c.intent_revision=o.payload_json->>'intentRevision'
      AND c.workflow_digest=COALESCE(o.payload_json->>'selectedWorkflowSha',o.payload_json->>'defaultWorkflowSha')
      AND c.workflow_version=COALESCE(o.payload_json->>'selectedWorkflowVersion',o.payload_json->>'defaultWorkflowVersion')
      AND json_array_length(f.progress_json)=json_array_length(f.plan_json) AND json_array_length(f.progress_json)>0
      AND NOT EXISTS (SELECT 1 FROM json_each(f.progress_json) t
        LEFT JOIN factory_feature_children ch ON ch.feature_id=f.feature_id AND ch.ticket_id=t.value->>'id'
          AND ch.revision=t.value->>'revision' AND ch.project_id=f.project_id
        WHERE ch.child_key IS NULL OR ch.status IN ('superseded','superseding')
          OR COALESCE(t.value->>'state','unknown') NOT IN ('verified','failed','proof','waiting','shared','budget')
          OR EXISTS (SELECT 1 FROM factory_feature_children newer WHERE newer.feature_id=f.feature_id
            AND newer.ticket_id=ch.ticket_id AND newer.revision>ch.revision))
      AND NOT EXISTS (SELECT 1 FROM factory_feature_advance_holds h WHERE h.feature_id=f.feature_id AND h.expires_at_ms>${now})
      AND NOT EXISTS (SELECT 1 FROM factory_dispatch_outbox d WHERE d.project_id=f.project_id
        AND (d.request_id=f.request_id OR d.request_id IN (SELECT request_id FROM factory_feature_children WHERE feature_id=f.feature_id))
        AND (d.debit_pending=1 OR d.settled_at_ms IS NULL))
      AND NOT EXISTS (SELECT 1 FROM factory_candidate_manifests m JOIN factory_candidate_jobs j ON j.candidate_id=m.candidate_id
        WHERE m.correlation_id=c.correlation_id AND j.status IN ('pending','running'))`;
    if (!row) return null;
    yield* readManualApproval(sql, projectId, row.request_id, row.pm_actor_id);
    const active = yield* resolve(projectId, WorkflowDefId.make(row.workflow_id));
    if (Option.isNone(active)) return null;
    if (active.value.canonicalSha256 !== row.workflow_digest) return "workflow_changed" as const;
    return active.value.definition.version === row.workflow_version ? ("retry" as const) : null;
  },
  Effect.orElseSucceed(() => null),
);

export const rebuildOptions = Effect.fn("FeatureRecovery.rebuildOptions")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  workItemId: string,
  feature: { id: string; generation: number },
  now: number,
) {
  if (
    (yield* buildsDecision(sql, projectId)) !== null ||
    (yield* readInstalledControlMode(sql)) !== "open"
  )
    return [];
  return yield* sql<{
    ticket: string;
    starter: string;
    key: string;
    ready: string | null;
    interpreted: string;
    generation: number;
  }>`
    SELECT child.ticket_id AS ticket,f.active_run_id AS starter,w.idempotency_key AS key,f.ready_head AS ready,c.interpreted_run_id AS interpreted,f.generation
    FROM factory_feature_runs f JOIN factory_execution_correlations c ON c.outer_run_id=f.active_run_id AND c.project_id=f.project_id AND c.request_id=f.request_id
    JOIN factory_work_items w ON w.project_id=f.project_id AND w.request_id=f.request_id
    JOIN factory_workflow_starter_runs s ON s.run_id=f.active_run_id AND s.idempotency_key=w.idempotency_key
    JOIN factory_intake_outbox o ON o.work_item_id=w.work_item_id AND o.idempotency_key=w.idempotency_key
    JOIN json_each(f.progress_json) t
    JOIN factory_feature_children child ON child.feature_id=f.feature_id AND child.ticket_id=t.value->>'id'
      AND child.revision=t.value->>'revision'
    WHERE f.feature_id=${feature.id} AND f.generation=${feature.generation} AND f.project_id=${projectId} AND w.work_item_id=${workItemId}
      AND o.status<>'failed' AND f.retired=0 AND f.restart_key IS NULL AND c.pr_number IS NULL AND c.pending_delivery IS NULL
      AND ((c.status IN ('running','waiting_approval') AND s.status IN ('pending','running'))
        OR (f.ready_head IS NOT NULL AND c.status='completed' AND s.status='completed'))
      AND t.value->>'state' IN ('failed','verified','proof')
      AND (child.status='failed' OR (child.status='dispatched' AND EXISTS (
        SELECT 1 FROM factory_workflow_starter_runs cs WHERE cs.run_id=child.run_id AND cs.status IN ('completed','failed','cancelled','budget_exceeded')
      ) AND NOT EXISTS (
        SELECT 1 FROM factory_execution_correlations cc JOIN factory_candidate_manifests m ON m.run_id=cc.interpreted_run_id
        JOIN factory_candidate_jobs j ON j.candidate_id=m.candidate_id
        WHERE cc.outer_run_id=child.run_id AND j.status IN ('pending','running')
      )))
      AND NOT EXISTS(SELECT 1 FROM factory_feature_advance_holds h WHERE h.feature_id=f.feature_id AND h.expires_at_ms>${now})
      AND (f.ready_head IS NULL OR (o.status='dispatched' AND EXISTS(
        SELECT 1 FROM factory_candidate_manifests m JOIN factory_candidate_jobs j ON j.candidate_id=m.candidate_id
        WHERE m.run_id=c.interpreted_run_id AND m.head_sha=f.ready_head AND j.status IN ('verified','blocked','failed')
      ) AND EXISTS(
        SELECT 1 FROM factory_interpreter_runs r LEFT JOIN factory_steering_decisions d ON d.decision_id=r.pending_decision_id
        WHERE r.run_id=c.interpreted_run_id AND ((r.status='waiting_approval' AND d.state='open') OR r.status='completed'))))
  `;
});

// The caller owns the transaction, including the audit entry and the intake key change.
export const requestRebuild = Effect.fn("FeatureRecovery.requestRebuild")(function* (
  sql: SqlClient.SqlClient,
  input: FactoryIntakeRestartWorkItemInput,
  now: number,
) {
  const { projectId, workItemId, feature } = input;
  if (!feature) return yield* stale();
  const row = (yield* rebuildOptions(sql, projectId, workItemId, feature, now)).find(
    (t) => t.ticket === feature.ticketId,
  );
  if (!row) return yield* stale();
  const next = row.generation + 1;
  const key = row.ready ? row.key.replace(/#feature-\d+$/, "") + "#feature-" + next : null;
  const [changed] =
    yield* sql`UPDATE factory_feature_runs SET generation=${next},notice=NULL,failure=NULL,
    ready_head=NULL,overlap=NULL,failed_inputs=NULL,intended_head=NULL,progress_json='[]',restart_key=${key},
    corrections=json_insert(corrections,'$[#]',json_object('id',${feature.ticketId},'generation',${next},'note',${feature.note?.trim() ?? ""},
      'parents',json(CASE WHEN failure->>'code'='conflict' AND failure->>'ticket'=${feature.ticketId}
        THEN failure->'tickets' ELSE '[]' END)))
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
