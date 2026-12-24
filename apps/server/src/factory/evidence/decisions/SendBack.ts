import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type DecisionRecordView,
  type FactoryDecisionsDecideInput,
  FactoryDecisionError,
} from "@t3tools/contracts/factoryDecisionsRpc";
import { WorkItemId } from "@t3tools/contracts/factoryIntake";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { buildsDecision } from "../../execution/BuildsSwitch.ts";
import { featureCapHold } from "../../features/FeatureBudget.ts";
import { rebuildOptions, requestRebuild } from "../../features/FeatureRecovery.ts";
import type { BudgetEnforcementPort } from "../../org/budgets/BudgetEnforcementPort.ts";
import { readInstalledControlMode } from "../../steering/FactoryDrainControl.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
type Db = SqlClient.SqlClient;
type Budget = BudgetEnforcementPort["Service"];
const stale = "This review changed or delivery already started. Refresh to see the current build.";

export const reviewTarget = Effect.fn("SendBack.reviewTarget")(function* (
  sql: Db,
  card: DecisionRecordView,
  budget: Budget,
) {
  if (
    !card.decisionId.startsWith("gate:") ||
    card.state !== "open" ||
    !card.build ||
    !card.headRevision ||
    !card.permittedActions.includes("reject")
  )
    return;
  const projectId = ProjectId.make(card.project);
  const [row] = yield* sql<{
    work: string;
    key: string;
    run: string;
    starter: string;
    candidate: string;
    feature: string | null;
    generation: number;
    version: number;
    previousNote: string | null;
    unsettled: number;
  }>`SELECT w.work_item_id AS work,w.idempotency_key AS key,r.run_id AS run,s.run_id AS starter,m.candidate_id AS candidate,
    f.feature_id AS feature,f.generation,COALESCE(o.payload_json->>'$.reviewCorrection.version',1) AS version,
    o.payload_json->>'$.reviewCorrection.note' AS previousNote,
    EXISTS(SELECT 1 FROM factory_dispatch_outbox d WHERE d.correlation_id=c.correlation_id AND (d.debit_pending=1 OR d.settled_at_ms IS NULL)) AS unsettled
    FROM factory_execution_correlations c
    JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id AND r.project_id=c.project_id
    JOIN factory_workflow_starter_runs s ON s.run_id=c.outer_run_id AND s.project_id=c.project_id
    JOIN factory_work_items w ON w.request_id=c.request_id AND w.project_id=c.project_id AND w.idempotency_key=s.idempotency_key
    JOIN factory_intake_outbox o ON o.work_item_id=w.work_item_id AND o.idempotency_key=w.idempotency_key AND o.dispatched_run_id=s.run_id
    JOIN factory_candidate_manifests m ON m.correlation_id=c.correlation_id AND m.run_id=r.run_id AND m.request_id=c.request_id
    JOIN factory_candidate_jobs j ON j.candidate_id=m.candidate_id
    LEFT JOIN factory_feature_runs f ON f.request_id=c.request_id AND f.project_id=c.project_id AND f.retired=0
    WHERE c.project_id=${projectId} AND c.request_id=${card.requestId} AND c.intent_revision=${card.intentRevision}
    AND c.status IN ('running','waiting_approval') AND c.pr_number IS NULL AND c.local_delivery IS NULL AND c.pending_delivery IS NULL AND c.merge_commit_sha IS NULL
    AND w.source='manual' AND o.status='dispatched' AND s.status IN ('pending','running')
    AND r.pending_decision_id=${card.decisionId} AND r.status='waiting_approval' AND 'step:'||r.current_node_id=${card.stepId}
    AND m.head_sha=${card.headRevision} AND m.build_id=${card.build} AND m.base_sha=c.base_sha
    AND j.status IN ('failed','verified','blocked','project_checks_passed')
    AND (f.feature_id IS NULL OR (f.ready_head=m.head_sha AND f.active_run_id=s.run_id))
    AND NOT EXISTS(SELECT 1 FROM factory_candidate_manifests newer WHERE newer.correlation_id=c.correlation_id AND newer.candidate_id<>m.candidate_id AND newer.created_at_ms>=m.created_at_ms)`;
  if (!row) return;
  const choices = row.feature
    ? yield* rebuildOptions(
        sql,
        projectId,
        row.work,
        { id: row.feature, generation: row.generation },
        yield* Clock.currentTimeMillis,
      )
    : [];
  if (row.feature && !choices.length) return;
  const tickets = row.feature
    ? yield* sql<{ id: string; title: string; rebuilds: number }>`
    SELECT t.value->>'id' AS id,t.value->>'title' AS title,COALESCE(json_array_length(t.value,'$.rebuilds'),1) AS rebuilds
    FROM factory_feature_runs f JOIN json_each(f.progress_json) t WHERE f.feature_id=${row.feature}`
    : [];
  const limit = yield* budget.checkCanProceed({ projectId, requestId: card.requestId });
  const blocked = row.unsettled
    ? "A previous charge is still unconfirmed. Resolve it before requesting a fix."
    : !limit.allowed
      ? limit.scopeKind === "project"
        ? "This project has reached its spending limit. A project owner or operator can raise it in Budgets & Outcomes. Then you can ask for a fix."
        : "This request has reached its spending limit. A project owner or operator can raise it in Budgets & Outcomes. Then you can ask for a fix."
      : ((yield* featureCapHold(sql, budget, projectId, card.requestId)) ??
        ((yield* buildsDecision(sql, projectId)) !== null ||
        (yield* readInstalledControlMode(sql)) !== "open"
          ? "Builds are paused. Resume builds before requesting a fix."
          : null));
  return {
    row,
    view: {
      candidateId: row.candidate,
      blocked,
      tickets: tickets.filter((t) => choices.some((choice) => choice.ticket === t.id)),
      version: row.version,
      previousNote: row.previousNote,
    },
  };
});

export const revokeSentBackLeases = Effect.fn("SendBack.revokeSentBackLeases")(function* (
  sql: Db,
  runId: string,
  now: number,
) {
  yield* sql`UPDATE factory_scheduler_slots
    SET occupied_by_request_id=NULL, occupied_by_run_id=NULL, occupied_by_step_id=NULL,
        occupied_by_project_id=NULL, occupied_lease_id=NULL, assigned_at_ms=NULL
    WHERE occupied_lease_id IN (
      SELECT lease_id FROM factory_fleet_leases WHERE run_id=${runId} AND active=1
    )`;
  yield* sql`UPDATE factory_fleet_leases SET active=0,revoked_at_ms=${now} WHERE run_id=${runId} AND active=1`;
});

export const sendBack = Effect.fn("SendBack.submit")(function* (
  sql: Db,
  budget: Budget,
  input: FactoryDecisionsDecideInput,
  actor: SteeringAuthorId,
  read: Effect.Effect<DecisionRecordView, FactoryDecisionError>,
  validate: Effect.Effect<void, FactoryDecisionError>,
) {
  const fail = (message: string) =>
    new FactoryDecisionError({ decisionId: input.decisionId, reason: "stale_binding", message });
  const note = input.rationale.trim();
  if (!note || input.rationale.length > 1000 || !input.correction)
    return yield* fail("Describe the change in 1 to 1,000 characters.");
  const correction = input.correction;
  const receipt = encode({ ...input, rationale: note, actor });
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const [used] = yield* sql<{
          decide_json: string;
        }>`SELECT decide_json FROM factory_steering_decisions WHERE command_id=${input.commandId}`;
        if (used) {
          if (used.decide_json !== receipt)
            return yield* fail("This command already recorded another decision.");
          return { duplicate: true, decision: yield* read };
        }
        const card = yield* read;
        const target = yield* reviewTarget(sql, card, budget);
        if (!target || target.row.candidate !== correction.candidateId) return yield* fail(stale);
        yield* validate;
        const { row, view } = target;
        if (view.blocked) return yield* fail(view.blocked);
        const now = yield* Clock.currentTimeMillis;
        if (row.feature) {
          if (!correction.ticketId || !view.tickets.some((t) => t.id === correction.ticketId))
            return yield* fail("Choose a ticket to fix.");
          yield* requestRebuild(
            sql,
            {
              projectId: ProjectId.make(card.project),
              workItemId: WorkItemId.make(row.work),
              feature: {
                id: row.feature,
                generation: row.generation,
                ticketId: correction.ticketId,
                note,
              },
            },
            now,
          );
        } else {
          if (correction.ticketId) return yield* fail(stale);
          const key =
            row.key.replace(/(?:#(?:send-back|restart)-\d+)+$/, "") +
            "#send-back-" +
            (row.version + 1);
          yield* sql`UPDATE factory_interpreter_runs SET status='cancelled',updated_at_ms=${now} WHERE run_id=${row.run} AND status='waiting_approval'`;
          yield* sql`UPDATE factory_workflow_starter_runs SET status='cancelled',ended_at_ms=${now} WHERE run_id=${row.starter}`;
          yield* sql`UPDATE factory_execution_correlations SET status='superseded',updated_at_ms=${now} WHERE outer_run_id=${row.starter}`;
          yield* sql`UPDATE factory_intake_outbox SET status='pending',attempts=0,claimed_at_ms=NULL,dispatched_run_id=NULL,last_error=NULL,idempotency_key=${key},updated_at_ms=${now} WHERE work_item_id=${row.work} AND idempotency_key=${row.key}`;
          yield* sql`UPDATE factory_work_items SET workflow_run_id=NULL,idempotency_key=${key},updated_at_ms=${now} WHERE work_item_id=${row.work} AND idempotency_key=${row.key}`;
        }
        const [queued] =
          yield* sql`UPDATE factory_intake_outbox SET payload_json=json_set(payload_json,'$.reviewCorrection',json_object('note',${note},'version',${row.version + 1},'head',${card.headRevision},'candidateId',${row.candidate}))
      WHERE work_item_id=${row.work} AND status='pending' AND idempotency_key<>${row.key} RETURNING outbox_id`;
        if (!queued) return yield* fail(stale);
        yield* revokeSentBackLeases(sql, row.run, now);
        yield* sql`UPDATE factory_candidate_jobs SET status='superseded' WHERE candidate_id=${row.candidate}`;
        yield* sql`UPDATE factory_steering_decisions SET superseded_by=${card.decisionId}
          WHERE request_id=${card.requestId} AND decision_id<>${card.decisionId} AND action='approve' AND superseded_by IS NULL
          AND card_json->>'$.binding.headRevision'=${card.headRevision} AND card_json->>'$.binding.build'=${card.build}`;
        const [closed] =
          yield* sql`UPDATE factory_steering_decisions SET state='closed',action='superseded',command_id=${input.commandId},decide_json=${receipt},decided_at=${DateTime.formatIso(DateTime.makeUnsafe(now))}
      WHERE decision_id=${card.decisionId} AND command_id IS NULL AND (state='open' OR action='superseded') RETURNING decision_id`;
        if (!closed) return yield* fail(stale);
        return { duplicate: false, decision: yield* read };
      }),
    )
    .pipe(
      Effect.mapError((e) =>
        e._tag === "FactoryDecisionError"
          ? e
          : fail(
              e._tag === "SqlError"
                ? "Could not queue the fix. Refresh the review before trying again."
                : e.message,
            ),
      ),
    );
});
