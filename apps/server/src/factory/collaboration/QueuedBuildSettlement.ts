import { FactoryRunId } from "@t3tools/contracts/factory";
import type { QueuedBuildChange } from "@t3tools/contracts/factoryCollaboration";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { WorkflowStarterPort } from "../workflows/WorkflowStarterPort.ts";
import { isProjectRoot, queuedBriefChanged } from "../roles/RequestRoot.ts";
import { readControlMode } from "../steering/FactoryDrainControl.ts";
import { endDeferralOnceSettled } from "./RequestSettled.ts";

interface Item {
  readonly outboxId: string;
  readonly status: string;
  readonly attempts: number;
  readonly dispatchedRunId: string | null;
  readonly key: string;
  readonly workflowRunId: string | null;
  readonly lastRevision: number;
  readonly lastAction: string;
  readonly runId: string | null;
  readonly runStatus: string | null;
  readonly deliveredOrOpen: number | null;
  readonly briefChanged: number;
}

export const deliveredOrOpenForRequest = (sql: SqlClient.SqlClient) =>
  sql`(SELECT c.pr_number IS NOT NULL OR (c.status='merged' AND c.local_delivery IS NOT NULL) FROM factory_execution_correlations c
        WHERE c.project_id=w.project_id AND c.request_id=w.request_id)`;

/** The deferral a settle ended, kept on the settle's own record. */
const EndedDeferral = Schema.Struct({
  untilMs: Schema.NullOr(Schema.Number),
  reason: Schema.String,
  byActorId: Schema.String,
});
const encodeEndedDeferral = Schema.encodeEffect(Schema.fromJsonString(EndedDeferral));

const live = (status: string | null) => status === "pending" || status === "running";

/**
 * Whether a request's build was stopped past its PR, before its workflow finished: "review" while
 * the PR is open (reopen sends it back to review without a new run), "merged" once it merged
 * (reopen keeps the merge and starts nothing). Either way those later steps never run.
 */
export const stepsLeftAfterPr = Effect.fn("QueuedBuildSettlement.stepsLeftAfterPr")(function* (
  sql: SqlClient.SqlClient,
) {
  const [tables] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM sqlite_schema
    WHERE type='table' AND name IN ('factory_execution_correlations',
      'factory_workflow_starter_runs','factory_interpreter_runs')`;
  return (project: unknown, request: unknown) =>
    tables?.n === 3
      ? sql`(SELECT CASE c.status WHEN 'merged' THEN 'merged' ELSE 'review' END
          FROM factory_execution_correlations c
          JOIN factory_workflow_starter_runs s ON s.run_id=c.outer_run_id
          JOIN factory_interpreter_runs i ON i.run_id=c.interpreted_run_id
          WHERE c.project_id=${project} AND c.request_id=${request} AND (c.pr_number IS NOT NULL OR (c.status='merged' AND c.local_delivery IS NOT NULL))
            AND s.status='cancelled' AND i.status<>'completed' LIMIT 1)`
      : sql`NULL`;
});

/**
 * Settles or reopens one build of a request. Runs inside the caller's transaction and answers
 * with an HTTP status. Settle stops a started build and never touches its PR. Reopen resumes
 * unfinished work once: a build without a PR is queued again under a fresh key, and a build
 * with a PR goes back to review without a new run.
 */
export const changeQueuedBuild = Effect.fn("QueuedBuildSettlement.change")(function* (
  sql: SqlClient.SqlClient,
  cmd: QueuedBuildChange,
  actor: SteeringAuthorId,
) {
  const { projectId: p, requestId: r } = cmd;
  if (cmd.mutationId !== undefined) {
    // Same mutation: an already applied change, confirmed only while it is still current.
    const [prior] = yield* sql<{ same: number }>`
      SELECT s.action=${cmd.action} AND s.revision=${cmd.revision + 1}
        AND s.reason IS ${cmd.reason ?? null} AND s.actor_id=${actor}
        AND s.revision=(SELECT MAX(revision) FROM factory_intake_settlements
          WHERE outbox_id=s.outbox_id) AS same
      FROM factory_intake_settlements s
      JOIN factory_intake_outbox o ON o.outbox_id=s.outbox_id
      JOIN factory_work_items w ON w.work_item_id=o.work_item_id AND w.project_id=o.project_id
      WHERE w.project_id=${p} AND w.request_id=${r} AND w.work_item_id=${cmd.workItemId}
        AND s.mutation_id=${cmd.mutationId}`;
    if (prior) return prior.same ? 204 : 409;
  }
  const mode = yield* readControlMode(sql);
  const [recovery] = yield* sql<{ mode: string }>`
    SELECT mode FROM factory_restore_recovery_state WHERE singleton_id=1`;
  if (
    mode === "freeze" ||
    (mode === "drain" && cmd.action === "reopen") ||
    (recovery && recovery.mode !== "normal")
  )
    return 423;
  if (cmd.action === "reopen" && !(yield* isProjectRoot(sql, r, p))) return 409;
  const [correlations] = yield* sql`SELECT 1 FROM sqlite_schema
    WHERE type='table' AND name='factory_execution_correlations'`;
  const deliveredOrOpen = correlations ? deliveredOrOpenForRequest(sql) : sql`NULL`;
  const [item] = yield* sql<Item>`
    SELECT o.outbox_id AS "outboxId", o.status, o.attempts, o.dispatched_run_id AS "dispatchedRunId",
      o.idempotency_key AS key, w.workflow_run_id AS "workflowRunId",
      COALESCE(last.revision,0) AS "lastRevision", COALESCE(last.action,'reopen') AS "lastAction",
      s.run_id AS "runId", s.status AS "runStatus", ${deliveredOrOpen} AS "deliveredOrOpen",
      (${queuedBriefChanged(sql)}) AS "briefChanged"
    FROM factory_work_items w
    JOIN factory_intake_outbox o ON o.work_item_id=w.work_item_id AND o.project_id=w.project_id
      AND o.idempotency_key=w.idempotency_key
    LEFT JOIN factory_intake_settlements last ON last.outbox_id=o.outbox_id
      AND last.revision=(SELECT MAX(revision) FROM factory_intake_settlements WHERE outbox_id=o.outbox_id)
    LEFT JOIN factory_workflow_starter_runs s ON s.workflow_name=o.workflow_name
      AND s.idempotency_key=o.idempotency_key
    WHERE w.project_id=${p} AND w.request_id=${r} AND w.work_item_id=${cmd.workItemId}
      AND w.source='manual'`;
  if (!item || item.lastRevision !== cmd.revision || item.lastAction === cmd.action) return 409;
  const untouched =
    item.status === "pending" &&
    item.attempts === 0 &&
    item.dispatchedRunId === null &&
    item.workflowRunId === null &&
    item.runId === null;
  // A claim with no run yet is a start in flight: its run would escape the settlement.
  if (item.status === "claimed" && item.runId === null) return 409;
  const stopsRun = cmd.action === "settle" && live(item.runStatus);
  // Older clients cannot confirm that they saw the stop warning.
  if (stopsRun && cmd.expectedStarted !== true) return 409;
  const starter = yield* Effect.serviceOption(WorkflowStarterPort);
  if (stopsRun && Option.isNone(starter)) return 503;
  const requeue = cmd.action === "reopen" && !untouched && !item.deliveredOrOpen;
  if (
    cmd.action === "reopen" &&
    (live(item.runStatus) || ((requeue || untouched) && item.briefChanged))
  )
    return 409;
  const nowMs = yield* Clock.currentTimeMillis;
  yield* sql`
    INSERT INTO factory_intake_settlements(outbox_id,revision,action,actor_id,at_ms,mutation_id,reason)
    VALUES (${item.outboxId},${cmd.revision + 1},${cmd.action},${actor},${nowMs},
      ${cmd.mutationId ?? null},${cmd.reason ?? null})`;
  if (stopsRun && item.runId && Option.isSome(starter)) {
    yield* starter.value
      .cancelRun(FactoryRunId.make(item.runId), cmd.reason ?? "Settled by a project owner.")
      .pipe(Effect.orDie);
  }
  if (requeue) {
    // The starter keeps a finished run under its key, so the rerun needs a new key.
    const base = item.key.replace(/#restart-\d+$/, "");
    const generation = Number(/#restart-(\d+)$/.exec(item.key)?.[1] ?? 0) + 1;
    const key = item.runId === null ? item.key : `${base}#restart-${generation}`;
    yield* sql`UPDATE factory_intake_outbox
      SET status='pending', attempts=0, claimed_at_ms=NULL, dispatched_run_id=NULL,
        last_error=NULL, idempotency_key=${key}, updated_at_ms=${nowMs}
      WHERE outbox_id=${item.outboxId} AND idempotency_key=${item.key}`;
    yield* sql`UPDATE factory_work_items
      SET idempotency_key=${key}, workflow_run_id=NULL, updated_at_ms=${nowMs}
      WHERE work_item_id=${cmd.workItemId} AND project_id=${p}`;
  }
  // A reminder belongs to the request. A single build cannot silence another ticket.
  if (cmd.action === "settle") {
    yield* sql`INSERT INTO factory_collab_shared(project,request,settled_through)
      SELECT ${p},${r},COALESCE((SELECT MAX(id) FROM factory_collab_events
        WHERE project=${p} AND request=${r}),0)
      WHERE NOT EXISTS (SELECT 1 FROM factory_work_items w
        LEFT JOIN factory_intake_outbox o ON o.work_item_id=w.work_item_id
          AND o.project_id=w.project_id AND o.idempotency_key=w.idempotency_key
        WHERE w.project_id=${p} AND w.request_id=${r} AND w.work_item_id<>${cmd.workItemId}
          AND (SELECT action FROM factory_intake_settlements WHERE outbox_id=o.outbox_id
            ORDER BY revision DESC LIMIT 1) IS NOT 'settle')
      ON CONFLICT(project,request) DO UPDATE SET settled_through=excluded.settled_through`;
    const ended = yield* endDeferralOnceSettled(sql, p, r);
    if (ended) {
      const trace = yield* encodeEndedDeferral(ended).pipe(Effect.orDie);
      yield* sql`UPDATE factory_intake_settlements SET ended_deferral_json=${trace}
        WHERE outbox_id=${item.outboxId} AND revision=${cmd.revision + 1}`;
    }
  } else {
    yield* sql`UPDATE factory_collab_shared SET settled_through=NULL
      WHERE project=${p} AND request=${r}`;
  }
  const coordinator = yield* Effect.serviceOption(FactoryCoordinator);
  if (Option.isSome(coordinator)) yield* coordinator.value.notifyStatusChange(r);
  return 204;
});
