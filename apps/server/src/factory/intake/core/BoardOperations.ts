import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { type FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import {
  FactoryIntakeError,
  FactoryFeatureProgress,
  type FactoryBuilderQuestion,
  type FactoryWorkItem,
  type FactoryWorkItemOperation,
} from "@t3tools/contracts/factoryIntake";
import {
  CHAT_RELEASE_DECISION_SUFFIX,
  type FactoryProjectRole,
} from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { classifyOperation } from "@t3tools/shared/factoryBoardStatus";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as SqlClient from "effect/sql/SqlClient";
import {
  MAX_CHECK_RERUNS,
  readLastTries,
  readOpenChecks,
  tryStep,
} from "../../distributed/PausedChecks.ts";
import { queueWriterProblem } from "../../distributed/QueueOwnership.ts";
import { QueueClient } from "../../distributed/QueueClient.ts";
import { FEATURE_WAIT } from "../../features/FeatureAdmission.ts";
import { featureParentRecovery, liveFeatureProgress } from "../../features/FeatureRecovery.ts";
import {
  deliveredOrOpenForRequest,
  stepsLeftAfterPr,
} from "../../collaboration/QueuedBuildSettlement.ts";
import { readOpenQuestions, type OpenQuestion } from "../../inbox/OpenQuestions.ts";
import { deferralShown } from "../../collaboration/RequestSettled.ts";
import { REVIEW_SWITCH_UNREADABLE } from "../../execution/BuildsSwitch.ts";
import { personLooks } from "../../execution/PersonLook.ts";
import { REVIEW_STARTED } from "../../execution/ReviewOutcome.ts";
import type { WorkflowExecutionDelegate } from "../../workflows/WorkflowStarterPort.ts";
import { LOCAL_COORDINATOR_PAUSED } from "../../execution/LocalCoordinatorWorker.ts";
import {
  readBudgetReservation,
  readMemberBudgetHold,
} from "../../execution/ExecutionLedgerStore.ts";
import { queuedBriefChanged } from "../../roles/RequestRoot.ts";
import { readInstalledControlMode } from "../../steering/FactoryDrainControl.ts";
import { readEscalationDeadlines } from "../../steering/SteeringResolution.ts";
import { RESTART_LIMIT } from "../../execution/FactoryThreadGuards.ts";
import {
  admissionBudgetHolds,
  approvalBudgetHolds,
  approvalVerifierRefused,
  currentApprovalWakeup,
  outboxHeldByControl,
  pendingLedgerBudgetRetry,
  unstartedBriefChanged,
} from "./IntakeStore.ts";

// A lease older than this process may still belong to another live server. Never shorten it.
const startedAtMs = Math.floor(performance.timeOrigin);
const unavailableQueues = new WeakSet<SqlClient.SqlClient>();
const decodeProgress = Schema.decodeEffect(Schema.fromJsonString(FactoryFeatureProgress));
const spendKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.NullOr(Schema.String)])),
);
const encodeIds = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);

const asked = ({ threadId, askedAtMs, answerByMs }: OpenQuestion): FactoryBuilderQuestion => ({
  threadId,
  askedAtMs,
  ...(answerByMs === null ? {} : { answerByMs }),
});

// Resolve the whole page together. Group receipts separately so multiple turns and
// repeated references to a ticket revision cannot multiply a usage event.
const featureCosts = (sql: SqlClient.SqlClient, requests: string) =>
  sql<{
    project: string;
    parent: FactoryRequestId;
    request: string;
    amount: number | null;
    estimates: number;
    missing: number;
  }>`
    WITH visible(project,parent) AS (SELECT DISTINCT value->>0,value->>1 FROM json_each(${requests})),
    children AS (
      SELECT v.project,v.parent,c.request_id AS request,
        MIN(c.start_attempted=0 AND c.run_id IS NULL AND c.status IN ('planned','superseded')) AS unstarted
      FROM factory_feature_children c JOIN visible v
        ON v.project=c.project_id AND v.parent=c.parent_request_id
      GROUP BY v.project,v.parent,c.request_id
    ), members AS (
      SELECT project,parent,request,unstarted FROM children WHERE request<>parent
      UNION SELECT project,parent,parent,0 FROM children
    ), receipts AS (
      SELECT d.project_id,d.request_id,
        SUM(d.pricing_source='tariff_estimate' AND d.cost_usd>0 AND d.debit_pending=0
          AND d.settled_at_ms IS NOT NULL) AS estimates,
        MAX(d.debit_pending=1 OR d.cost_usd IS NULL OR d.pricing_source='unknown'
          OR d.settled_at_ms IS NULL) AS missing
      FROM factory_dispatch_outbox d
      WHERE EXISTS (SELECT 1 FROM members) AND d.input_digest IS NOT NULL
        AND (d.project_id,d.request_id) IN (SELECT project,request FROM members)
      GROUP BY d.project_id,d.request_id
    )
    SELECT m.project,m.parent,m.request,COALESCE(ROUND(SUM(e.cost_usd_delta),6),
      CASE WHEN m.unstarted AND r.request_id IS NULL THEN 0 END) AS amount,
      COALESCE(r.estimates,0) AS estimates,COALESCE(r.missing,0) AS missing
    FROM members m LEFT JOIN factory_org_budget_events e
      ON e.project_id=m.project AND e.request_id=m.request
      AND e.scope_kind='request' AND e.event_kind='usage_recorded'
    LEFT JOIN receipts r ON r.project_id=m.project AND r.request_id=m.request
    GROUP BY m.project,m.parent,m.request
  `;

/**
 * One bounded projection for the visible work items, regardless of card count.
 * Match the starter by its idempotency key during dispatch (before the receipt
 * lands), and match the current correlation by its outer run. A correction
 * keeps the request ID and must never make its predecessor look merged.
 */
export const readBoardOperations = Effect.fn("Intake.readBoardOperations")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId | undefined,
  items: readonly Pick<FactoryWorkItem, "workItemId" | "projectId">[],
  viewer?: SteeringAuthorId,
  approvalRoles: readonly (readonly [ProjectId, FactoryProjectRole | ""])[] = [],
  resolveWorkflow?: WorkflowExecutionDelegate["resolveEffectiveVersion"],
  getVersion?: WorkflowExecutionDelegate["getVersion"],
  configuredQueue?: SqlClient.SqlClient,
) {
  const scoped =
    projectId === undefined ? items : items.filter((item) => item.projectId === projectId);
  const queue = Option.getOrElse(
    yield* Effect.serviceOption(QueueClient),
    () => configuredQueue ?? sql,
  );
  const problem = () => (queue === sql ? Effect.undefined : queueWriterProblem(queue));
  if (!scoped.length)
    return {
      operations: [],
      queueUnavailable: yield* problem(),
      questionOf: () => Effect.undefined,
    };
  const ids = encodeIds(scoped.map((item) => [item.workItemId, item.projectId]));
  const storeError = () =>
    new FactoryIntakeError({
      reason: "store",
      message: "The project's workflow status could not be loaded.",
    });
  // Intake-only databases can predate the coordinator. Never infer a newer revision there.
  const tables = yield* sql<{ name: string }>`
    SELECT name FROM sqlite_schema WHERE type='table'
      AND name IN ('factory_requests','factory_collab_shared','factory_project_memberships',
        'factory_ingest_quarantine','factory_request_project_map','factory_steering_holds',
        'factory_feature_runs','orchestration_v2_projection_runs','factory_restore_recovery_state','factory_fleet_leases','factory_fleet_workers','factory_distributed_jobs')
  `.pipe(Effect.mapError(storeError));
  const previousLease = tables.some((row) => row.name === "factory_fleet_leases")
    ? sql`EXISTS (SELECT 1 FROM factory_fleet_leases l WHERE l.request_id=c.request_id
        AND l.project_id=w.project_id AND l.run_id=c.interpreted_run_id AND l.active=1
        AND l.acquired_at_ms < ${startedAtMs} AND l.expires_at_ms > unixepoch('subsec')*1000
        AND l.step_id=COALESCE(m.step_id, r.current_node_id))`
    : sql`FALSE`;
  const hasFeatures = tables.some((row) => row.name === "factory_feature_runs");
  // Only unfinished starters reuse their key. A retry must never revive the retired parent under that key.
  const featureParent = hasFeatures
    ? sql`EXISTS(SELECT 1 FROM factory_feature_runs f WHERE f.project_id=w.project_id
    AND f.request_id=w.request_id AND (f.retired=0 OR (s.status IN ('pending','running') AND f.active_run_id=s.run_id)))`
    : sql`FALSE`;
  const progress = hasFeatures
    ? sql`(SELECT json_object('id',f.feature_id,'generation',f.generation,'tickets',json(f.progress_json),
      'notice',json(CASE WHEN f.ready_head IS NOT NULL AND j.status IN ('failed','blocked') THEN json_object('code','verification')
      WHEN f.ready_head IS NOT NULL AND j.status='verified' AND json_extract(f.notice,'$.code')='checking' THEN NULL
      ELSE COALESCE(f.notice,f.failure,f.overlap) END))
    FROM factory_feature_runs f WHERE f.active_run_id=c.outer_run_id AND f.project_id=w.project_id AND f.request_id=c.request_id AND f.retired=0 AND f.restart_key IS NULL)`
    : sql`NULL`;
  // A feature's parent waits without an interpreter while tickets run. Only a
  // permanent refusal of the current revision counts, never a pending child claim.
  const ticketRefused = hasFeatures
    ? sql`(s.status='pending' AND EXISTS (
      SELECT 1 FROM factory_feature_runs f JOIN json_each(f.progress_json) t
      JOIN factory_feature_children child ON child.feature_id=f.feature_id
        AND child.ticket_id=t.value->>'id' AND child.revision=t.value->>'revision'
      JOIN factory_workflow_starter_runs cs ON cs.idempotency_key=child.child_key
        AND cs.project_id=f.project_id AND cs.workflow_name=child.workflow_name
      WHERE f.active_run_id=c.outer_run_id AND f.project_id=w.project_id AND f.request_id=c.request_id
        AND f.retired=0 AND f.restart_key IS NULL AND f.ready_head IS NULL
        AND child.status='failed' AND cs.status='failed' AND cs.output_json IS NULL
        AND t.value->>'state'='failed'
        AND NOT EXISTS (SELECT 1 FROM json_each(f.progress_json) sibling
          WHERE sibling.value->>'state' IN ('building','unknown','queued'))
    ))`
    : sql`FALSE`;
  const hasCoordinator = tables.some((row) => row.name === "factory_requests");
  const mode = yield* readInstalledControlMode(sql).pipe(Effect.mapError(storeError));
  const stepsLeft = yield* stepsLeftAfterPr(sql).pipe(Effect.mapError(storeError));
  const deferral = (yield* deferralShown(sql).pipe(Effect.mapError(storeError)))(
    sql`w.project_id`,
    sql`w.request_id`,
  );
  // The interpreter commits a failure before its starter saves the receipt that restarts read.
  const receiptPending = sql`r.status='failed' AND s.status IN ('pending','running') AND s.run_id=c.outer_run_id`;
  const controlHold =
    mode === "open"
      ? sql`NULL`
      : sql`CASE WHEN (${mode}='freeze' AND resume.status='pending') OR (
          (o.status='pending' OR (o.status='claimed' AND (c.interpreted_run_id IS NULL OR s.error_message IS NOT NULL)))
          AND q.action IS NOT 'settle' AND EXISTS (SELECT 1 FROM factory_intake_outbox
            WHERE outbox_id=o.outbox_id AND ${outboxHeldByControl(sql, mode)})) THEN ${mode} END`;
  const staleBrief = hasCoordinator
    ? sql`(((q.action IS 'settle' OR
        (s.status='pending' AND s.error_message IS NOT NULL AND w.source='manual'
          AND w.request_id IS NOT NULL AND w.workflow_run_id IS NULL
          AND json_type(o.payload_json,'$.intentRevision') IS 'integer'))
          AND ${queuedBriefChanged(sql)}) OR
        (s.run_id IS NULL AND ${unstartedBriefChanged(sql)}))`
    : sql`FALSE`;
  const quarantine = tables.some((row) => row.name === "factory_ingest_quarantine")
    ? sql`(SELECT h.since_ms FROM factory_ingest_quarantine h
        WHERE h.request_id=COALESCE(c.request_id,w.request_id) AND h.project_id=w.project_id
          AND h.released_at_ms IS NULL AND (o.status IN ('pending','claimed') OR c.correlation_id IS NOT NULL))`
    : sql`NULL`;
  const heldRequest =
    viewer && tables.some((row) => row.name === "factory_request_project_map")
      ? sql`(SELECT m.request_id FROM factory_request_project_map m
          WHERE m.project_id=w.project_id AND m.request_id=w.request_id AND ${quarantine} IS NOT NULL)`
      : sql`NULL`;
  const recovering = tables.some((row) => row.name === "factory_restore_recovery_state")
    ? sql`EXISTS (SELECT 1 FROM factory_restore_recovery_state WHERE singleton_id=1 AND mode<>'normal')`
    : sql`FALSE`;
  const settlementRevision =
    viewer && mode !== "freeze" && tables.some((row) => row.name === "factory_project_memberships")
      ? sql`CASE WHEN t.thread_id IS NOT NULL
          AND NOT ${recovering} AND (${mode}='open' OR q.action IS NOT 'settle')
          AND ((w.workflow_run_id IS NULL AND s.run_id IS NULL AND o.status='pending'
              AND o.attempts=0 AND o.dispatched_run_id IS NULL AND NOT (${staleBrief}))
            -- A started build: settle stops it; reopen once its run ended. A PR returns to review.
            OR (o.status='dispatched' AND (q.action IS NOT 'settle'
              OR (COALESCE(s.status,'') NOT IN ('pending','running')
                AND (c.pr_number IS NOT NULL OR NOT (${staleBrief}))))))
          AND EXISTS (SELECT 1 FROM factory_request_project_map m JOIN factory_project_memberships p
            ON p.project_id=m.project_id AND p.actor_id=${viewer} AND p.role='owner'
            WHERE m.request_id=w.request_id AND m.project_id=w.project_id)
          THEN COALESCE(q.revision,0) END`
      : sql`NULL`;
  const currentOwner = sql`${viewer ?? null}=(
    SELECT MIN(p.actor_id) FROM factory_project_memberships p
    JOIN factory_project_principals owner ON owner.actor_id=p.actor_id
    WHERE p.project_id=w.project_id AND p.role='owner'
      AND (p.expires_at_ms IS NULL OR p.expires_at_ms>unixepoch('subsec')*1000))`;
  const activeRequest = sql`(c.correlation_id IS NOT NULL OR o.status IN ('pending','claimed'))
    AND EXISTS (SELECT 1 FROM factory_request_project_map binding
      WHERE binding.request_id=t.thread_id AND binding.project_id=w.project_id)`;
  const holds =
    viewer &&
    tables.some((row) => row.name === "factory_steering_holds") &&
    tables.some((row) => row.name === "factory_project_memberships")
      ? sql`FROM factory_steering_holds h
          WHERE h.state='held' AND h.request_id=t.thread_id AND ${activeRequest}
            AND unixepoch(h.created_at,'subsec')>=0
            AND EXISTS (SELECT 1 FROM factory_project_memberships member
              WHERE member.project_id=w.project_id AND member.actor_id=${viewer}
                AND (member.expires_at_ms IS NULL OR member.expires_at_ms>unixepoch('subsec')*1000))
            AND ((h.escalation_level='author' AND h.escalation_recipient=${viewer})
              OR (h.escalation_level='owner' AND ${currentOwner}))`
      : null;
  const blockedAt = holds
    ? sql`(SELECT CAST(ROUND(MIN(unixepoch(e.escalated_at,'subsec'))*1000) AS INTEGER)
        FROM factory_steering_commands cmd JOIN factory_steering_blocked_escalations e USING(command_id)
        WHERE cmd.request_id=t.thread_id AND cmd.delivery_state='blocked' AND cmd.withdrawn_at IS NULL
          AND unixepoch(e.escalated_at,'subsec')>=0 AND ${activeRequest} AND ${currentOwner}
          AND NOT EXISTS (SELECT 1 FROM factory_steering_commands next WHERE next.resend_of=cmd.command_id))`
    : sql`NULL`;
  const stopAt = holds
    ? sql`(SELECT CAST(ROUND(MIN(unixepoch(s.escalated_at,'subsec'))*1000) AS INTEGER)
        FROM factory_steering_stop_holds s WHERE s.request_id=t.thread_id AND s.state='not_holding'
          AND unixepoch(s.escalated_at,'subsec')>=0 AND ${activeRequest} AND ${currentOwner})`
    : sql`NULL`;
  const deadlines = holds
    ? yield* readEscalationDeadlines.pipe(Effect.orElseSucceed(() => null))
    : null;
  const oldestHold = sql`CAST(ROUND(MIN(unixepoch(h.created_at,'subsec'))*1000) AS INTEGER)`;
  const holdSince = holds ? sql`(SELECT ${oldestHold} ${holds})` : sql`NULL`;
  const ownerDue =
    holds && deadlines
      ? sql`(SELECT ${oldestHold} + ${deadlines.ownerMs} ${holds} AND h.escalation_level='author')`
      : sql`NULL`;
  const assignee =
    viewer &&
    tables.some((row) => row.name === "factory_collab_shared") &&
    tables.some((row) => row.name === "factory_project_memberships")
      ? sql`(SELECT COALESCE(p.display_name,a.assignee)
          FROM factory_collab_shared a
          JOIN factory_request_project_map binding ON binding.project_id=a.project AND binding.request_id=a.request
          LEFT JOIN factory_project_principals p ON p.actor_id=a.assignee
          WHERE a.project=w.project_id AND a.request=COALESCE(c.request_id,t.thread_id)
            AND EXISTS (SELECT 1 FROM factory_project_memberships member
              WHERE member.project_id=a.project AND member.actor_id=a.assignee
                AND (member.expires_at_ms IS NULL OR member.expires_at_ms>unixepoch('subsec')*1000))
            AND EXISTS (SELECT 1 FROM factory_project_memberships reader
              WHERE reader.project_id=a.project AND reader.actor_id=${viewer}
                AND (reader.expires_at_ms IS NULL OR reader.expires_at_ms>unixepoch('subsec')*1000)))`
      : sql`NULL`;
  const revision = hasCoordinator
    ? sql`COALESCE((SELECT intent_revision FROM factory_requests WHERE request_id=c.request_id),0)`
    : sql`0`;
  const dispatchError = sql`CASE WHEN resume.status='pending' THEN resume.last_error
    WHEN o.status IN ('claimed','failed') AND s.status='pending' THEN s.error_message END`;
  const release = sql`d.decision_id='gate:' || c.interpreted_run_id || ${CHAT_RELEASE_DECISION_SUFFIX}
    AND c.pm_thread_id=c.request_id`;
  const currentBuild = sql`(m.status='committed'
    AND (c.base_sha IS NULL OR c.base_sha=m.base_sha)
    AND (c.workspace_path IS NULL OR c.workspace_path=m.workspace_path)
    AND (c.pr_branch IS NULL OR c.pr_branch=m.branch_name))`;
  const currentDecision = sql`d.request_id=c.request_id AND d.superseded_by IS NULL
    AND c.status NOT IN ('merged','superseded','cancelled','failed','budget_exceeded','timed_out')
    AND c.intent_revision=${revision}
    AND c.interpreted_run_id IS NOT NULL
    AND CASE WHEN json_valid(d.card_json) THEN
      json_extract(d.card_json,'$.projectId')=w.project_id
      AND COALESCE(json_extract(d.card_json,'$.requestId'),d.request_id)=c.request_id
      AND COALESCE(json_extract(d.card_json,'$.decisionId'),d.decision_id)=d.decision_id
      AND json_extract(d.card_json,'$.binding.intentRevision')=c.intent_revision
      AND json_extract(d.card_json,'$.binding.headRevision') IS m.head_sha
      AND json_extract(d.card_json,'$.binding.build') IS m.build_id
      AND (d.decision_id NOT GLOB 'gate:*' OR (
        instr(d.decision_id,'gate:' || c.interpreted_run_id || ':')=1
        AND (c.pm_thread_id IS NULL OR json_extract(d.card_json,'$.sourceThreadId')=c.pm_thread_id)
        AND CASE WHEN ${release} THEN json_extract(d.card_json,'$.stepId')='step:review'
          AND ${currentBuild} AND j.status IN ('verified','project_checks_passed') ELSE TRUE END
      ))
    END`;
  const bound = tables.some((row) => row.name === "factory_request_project_map")
    ? sql`EXISTS (SELECT 1 FROM factory_request_project_map binding
        WHERE binding.request_id=c.request_id AND binding.project_id=w.project_id)`
    : sql`FALSE`;
  // Older workflow cards predate requiredRole. Settlement reads the pinned node in that case.
  const requiredRole = sql`CASE WHEN ${release} THEN 'owner'
    WHEN json_extract(d.card_json,'$.requiredRole') IS NOT NULL THEN json_extract(d.card_json,'$.requiredRole')
    WHEN d.decision_id GLOB 'gate:*' THEN (
      SELECT CASE WHEN COUNT(*)=1 THEN MIN(json_extract(n.value,'$.approvalGate.requiredRole')) END
      FROM json_each(r.definition_snapshot_json,'$.nodes') n
      WHERE json_extract(n.value,'$.kind')='approval_gate' AND json_extract(n.value,'$.nodeId')=r.current_node_id
        AND 'gate:'||r.run_id||':'||r.current_node_id||':'||json_extract(n.value,'$.approvalGate.gateId')=d.decision_id)
    WHEN json_extract(d.card_json,'$.owner') GLOB 'role:*' THEN substr(json_extract(d.card_json,'$.owner'),6)
    ELSE '' END`;
  const openDecision = sql`d.state='open' AND ${currentDecision} AND ${bound}
    AND COALESCE(r.status,s.status,'running') NOT IN ('failed','cancelled','completed','timed_out','budget_exceeded')
    AND CASE WHEN json_valid(d.card_json) THEN
      (d.decision_id NOT GLOB 'gate:*' OR (r.status='waiting_approval' AND r.pending_decision_id=d.decision_id
        AND 'step:' || r.current_node_id=json_extract(d.card_json,'$.stepId')))
      AND json_array_length(d.card_json,'$.permittedActions')>0
      AND (w.project_id,${requiredRole}) IN (SELECT value->>0,value->>1 FROM json_each(${encodeIds(approvalRoles)}))
    END`;
  // The builds SendBack.reviewTarget accepts, for viewers who may decide. A feature's build also
  // needs a ticket to rebuild, so its own ticket actions lead there.
  const reviewable = sql`CASE WHEN r.status='waiting_approval' AND c.status IN ('running','waiting_approval')
    AND c.intent_revision=${revision} AND c.pr_number IS NULL AND c.local_delivery IS NULL
    AND c.pending_delivery IS NULL AND c.merge_commit_sha IS NULL AND w.source='manual'
    AND o.status='dispatched' AND s.status IN ('pending','running') AND NOT ${featureParent}
    AND m.base_sha=c.base_sha AND j.status IN ('failed','verified','blocked','project_checks_passed')
    THEN EXISTS (SELECT 1 FROM factory_steering_decisions d
      WHERE d.decision_id=r.pending_decision_id AND d.decision_id GLOB 'gate:*' AND d.state='open'
        AND d.superseded_by IS NULL AND d.request_id=c.request_id
        AND CASE WHEN json_valid(d.card_json) THEN json_extract(d.card_json,'$.projectId')=w.project_id
          AND json_extract(d.card_json,'$.binding.intentRevision')=c.intent_revision
          AND json_extract(d.card_json,'$.binding.headRevision')=m.head_sha
          AND json_extract(d.card_json,'$.binding.build')=m.build_id
          AND json_extract(d.card_json,'$.stepId')='step:' || r.current_node_id
          AND EXISTS (SELECT 1 FROM json_each(d.card_json,'$.permittedActions') a WHERE a.value='reject')
          AND (w.project_id,${requiredRole}) IN (SELECT value->>0,value->>1 FROM json_each(${encodeIds(approvalRoles)}))
        END) END`;
  const ownerViews = sql`(w.project_id,'owner') IN
    (SELECT value->>0,value->>1 FROM json_each(${encodeIds(approvalRoles)}))`;
  const rejected = sql`FROM factory_steering_decisions d WHERE d.request_id=c.request_id
    AND r.status='failed' AND d.state='closed' AND d.action='reject' AND d.superseded_by IS NULL
    AND instr(d.decision_id,'gate:' || r.run_id || ':')=1`;
  const rejection = sql`EXISTS (SELECT 1 ${rejected})`;
  const rejectionNote = sql`(SELECT CASE WHEN json_valid(d.decide_json)
    THEN json_extract(d.decide_json,'$.rationale') END ${rejected} ORDER BY d.decided_at DESC LIMIT 1)`;
  const rows = yield* sql<
    Omit<
      FactoryWorkItemOperation,
      "workerPaused" | "stepsLeftAfterPr" | "deferral" | "kindEditable"
    > & {
      correlationId: string | null;
      builderDispatch: string | null;
      refused: "retry" | "resubmit" | "ticket" | null;
      workflowDigest: string | null;
      workflowVersion: number | null;
      featureJson: string | null;
      starterStatus: string | null;
      deliveredOrOpen: number | null;
      previousLease: number;
      collected: number;
      oldCheck: number;
      restartLimit: number;
      receiptPending: number | null;
      correction: number | null;
      costSettled: number | null;
      reviewable: number | null;
      rejected: number | null;
      rejectNote: string | null;
      waitingForTickets: number | null;
      undone: number | null;
      workerPaused: number | null;
      kindEditable: number | null;
      stepsLeftAfterPr: "review" | "merged" | null;
      deferred: number | null;
      deferredUntilMs: number | null;
      retryingVerification: number;
      reviewCandidateId: string | null;
      budgetRetryRun: FactoryRunId | null;
    }
  >`
    SELECT
      c.correlation_id AS correlationId,
      (SELECT d.dispatch_id FROM factory_dispatch_outbox d WHERE d.project_id=w.project_id
        AND d.request_id=c.request_id AND d.correlation_id=c.correlation_id AND d.status='completed'
        AND d.attempt_id=m.attempt_id LIMIT 1) AS builderDispatch,
      j.status='running' AND j.claimed_at_ms < ${startedAtMs} AS oldCheck,
      CASE WHEN o.status='dispatched' AND s.status='failed' AND c.intent_revision=${revision}
        THEN EXISTS(SELECT 1 FROM factory_dispatch_outbox d
          WHERE d.correlation_id=c.correlation_id AND d.project_id=c.project_id AND d.request_id=c.request_id
            AND d.attempt_id IN (r.run_id || ':' || d.node_id,r.run_id || ':' || d.node_id || ':repair')
            AND d.node_id=r.current_node_id AND d.status='interrupted' AND d.error_message=${RESTART_LIMIT}
            AND d.settled_at_ms IS NOT NULL) END AS restartLimit,
      s.status AS starterStatus, ${previousLease} AS previousLease, ${receiptPending} AS receiptPending,
      CASE WHEN o.status='claimed' AND s.status='pending' AND c.intent_revision=${revision}
        AND c.status IN ('running','waiting_approval') AND r.status IN ('running','waiting_approval')
        THEN EXISTS(SELECT 1 FROM factory_dispatch_outbox d
          WHERE d.correlation_id=c.correlation_id AND d.project_id=c.project_id AND d.request_id=c.request_id
            AND d.attempt_id IN (r.run_id || ':' || d.node_id,r.run_id || ':' || d.node_id || ':repair')
            AND d.input_digest IS NOT NULL AND d.turn_id IS NOT NULL AND d.status='completed'
            AND d.settled_at_ms IS NOT NULL AND d.debit_pending=0
            AND d.node_id=r.current_node_id
            AND (instr(s.error_message,'Outcome and cost for ' || d.dispatch_id || ' are unconfirmed.')>0
              OR (s.error_message IS NULL AND o.last_error IS NULL AND (${previousLease} OR ${mode}='freeze'))))
      END AS collected,
      CASE WHEN json_valid(o.payload_json) THEN
        CASE WHEN json_type(o.payload_json,'$.reviewCorrection.version') IN ('integer','real')
        THEN CAST(json_extract(o.payload_json,'$.reviewCorrection.version') AS INTEGER) END END AS correction,
      CASE WHEN o.status='claimed' AND s.status='pending' AND c.intent_revision=${revision}
        THEN EXISTS(SELECT 1 FROM factory_dispatch_outbox d
          JOIN factory_dispatch_resolutions x ON x.dispatch_id=d.dispatch_id AND x.outcome='settled_estimate'
          WHERE d.correlation_id=c.correlation_id AND d.project_id=c.project_id AND d.request_id=c.request_id
            AND d.attempt_id IN (r.run_id || ':' || d.node_id,r.run_id || ':' || d.node_id || ':repair')
            AND d.settled_at_ms IS NOT NULL AND d.debit_pending=0
            AND instr(s.error_message,'Outcome and cost for ' || d.dispatch_id || ' are unconfirmed.')>0)
      END AS costSettled,
      ${reviewable} AS reviewable,
      ${rejection} AS rejected,
      CASE WHEN ${ownerViews} THEN ${rejectionNote} END AS rejectNote,
      (COALESCE(o.last_error,s.error_message)=${FEATURE_WAIT} AND
        (s.error_message IS NULL OR s.error_message=${FEATURE_WAIT})) AS waitingForTickets,
      ${progress} AS featureJson, c.workflow_digest AS workflowDigest,c.workflow_version AS workflowVersion,
      CASE WHEN w.source='manual' AND w.workflow_run_id IS NULL AND c.status='running'
        AND c.pending_delivery IS NULL AND c.pr_number IS NULL
        AND (r.status IS NULL OR r.status='running') AND (j.status IS NULL OR j.status NOT IN ('pending','running'))
        THEN CASE
          WHEN ${ticketRefused} THEN 'ticket'
          WHEN o.status='failed' AND NOT ${featureParent} AND s.output_json IS NULL AND s.status IN ('pending','failed')
            THEN CASE WHEN s.status='failed' AND r.run_id IS NOT NULL THEN 'resubmit' ELSE 'retry' END
        END END AS refused,
      w.work_item_id AS workItemId, w.project_id AS projectId,
      COALESCE(c.request_id,t.thread_id,${heldRequest}) AS requestId, t.thread_id AS chatId,
      COALESCE(c.workflow_id,o.workflow_name) AS workflow,
      c.interpreted_run_id AS runId, r.current_node_id AS currentNode,
      ${settlementRevision} AS settlementRevision,
      CASE WHEN q.action='settle' THEN ${deliveredOrOpenForRequest(sql)} END AS deliveredOrOpen,
      ${controlHold} AS controlHold,
      CASE WHEN o.status IN ('pending','claimed') AND s.status='pending'
        AND s.error_message=${LOCAL_COORDINATOR_PAUSED} THEN 1 END AS workerPaused,
      CASE WHEN q.action='settle' THEN ${stepsLeft(sql`w.project_id`, sql`w.request_id`)} END
        AS stepsLeftAfterPr,
      CASE WHEN o.status='pending' AND q.action IS NOT 'settle' AND ${deferral.held} THEN 1 END
        AS deferred,
      ${deferral.untilMs} AS deferredUntilMs,
      CASE WHEN o.status IN ('pending','claimed') AND ${staleBrief} THEN 'brief_changed'
        WHEN o.status IN ('pending','dispatched') AND q.action='settle' THEN 'settled'
        WHEN ${quarantine} IS NOT NULL THEN 'quarantined'
        WHEN o.status='claimed' AND (o.last_error IS NOT NULL
          OR (s.status='pending' AND s.error_message IS NOT NULL))
        THEN 'retry_pending' ELSE o.status END AS intake,
      CASE WHEN o.status IN ('claimed','failed') AND (w.project_id,'owner') IN
        (SELECT value->>0,value->>1 FROM json_each(${encodeIds(approvalRoles)}))
        THEN COALESCE(o.last_error, CASE WHEN o.status='failed' THEN s.error_message END) END AS startError, COALESCE(o.attempts,0) AS attempts,
      CASE WHEN (w.project_id,'owner') IN
        (SELECT value->>0,value->>1 FROM json_each(${encodeIds(approvalRoles)}))
        THEN CASE WHEN s.status='failed' AND s.output_json IS NULL AND r.status IN ('running','waiting_approval') THEN NULL
          WHEN o.status='failed' AND NOT ${featureParent} THEN 'start'
          WHEN o.status='dispatched' AND s.status='failed' THEN CASE WHEN (SELECT pr.pr_number
            FROM factory_execution_correlations pr
            WHERE pr.project_id=w.project_id AND pr.request_id=w.request_id) IS NULL
            THEN CASE WHEN NOT ${featureParent} THEN 'run' END ELSE 'pull_request' END
        END END AS restartable,
      CASE WHEN (w.project_id,'owner') IN
        (SELECT value->>0,value->>1 FROM json_each(${encodeIds(approvalRoles)})) THEN 1 END
        AS kindEditable,
      CASE WHEN (w.project_id,'owner') IN
        (SELECT value->>0,value->>1 FROM json_each(${encodeIds(approvalRoles)}))
        THEN CASE WHEN o.status='dispatched' AND s.status='failed' THEN s.error_message
          WHEN ${receiptPending} THEN r.failure_reason END END AS runError,
      CASE WHEN o.status='dispatched' AND s.status='failed' AND c.intent_revision=${revision}
        AND instr(s.error_message,'Candidate finalization failed after step "' || r.current_node_id || '" (no_commit_advance): ') = 1
        AND (w.project_id,'owner') IN (SELECT value->>0,value->>1 FROM json_each(${encodeIds(approvalRoles)}))
        THEN (SELECT CASE WHEN json_valid(d.structured_output_json) THEN
          CASE WHEN json_type(d.structured_output_json)='text'
            THEN substr(json_extract(d.structured_output_json,'$'),1,400) END END
          FROM factory_dispatch_outbox d WHERE d.correlation_id=c.correlation_id
            AND d.project_id=w.project_id AND d.request_id=c.request_id
            AND d.node_id=r.current_node_id AND d.attempt_id=r.run_id || ':' || r.current_node_id
            AND d.status='completed' AND d.settled_at_ms IS NOT NULL)
        END AS builderNote,
      COALESCE(r.status,s.status) AS run,
      CASE WHEN c.correlation_id IS NULL AND old.outer_run_id IS NOT NULL
        AND old.outer_run_id != COALESCE(w.workflow_run_id,s.run_id) AND o.status='dispatched'
        THEN 'superseded'
        WHEN c.pending_delivery IS NOT NULL THEN 'remote_unknown_parked'
        WHEN c.status='merged' AND (NULLIF(TRIM(c.merge_commit_sha),'') IS NULL OR (c.merge_method IS NULL AND c.local_delivery IS NULL))
        THEN 'remote_unknown_parked'
        WHEN c.status='pr_opened' AND c.repair_reason IS NOT NULL
          AND c.intent_revision=${revision} AND ${currentBuild} AND c.pr_head_sha=m.head_sha
        THEN 'pr_' || c.repair_reason ELSE c.status END AS execution,
      CASE WHEN m.candidate_id IS NOT NULL AND (c.intent_revision<>${revision} OR NOT ${currentBuild}
        OR (j.status IN ('verified','project_checks_passed') AND c.status IN ('superseded','failed','cancelled','timed_out','budget_exceeded')))
        THEN 'superseded' ELSE j.status END AS verification,
      CASE WHEN j.status='verified' AND ${currentBuild} AND c.intent_revision=${revision}
        AND o.dispatched_run_id=c.outer_run_id THEN ${approvalVerifierRefused(sql)}
        ELSE 0 END AS retryingVerification,
      (SELECT COUNT(*) FROM factory_steering_decisions d WHERE ${openDecision}) AS pendingApprovals,
      (SELECT CAST(ROUND(MIN(unixepoch(d.opened_at,'subsec'))*1000) AS INTEGER)
        FROM factory_steering_decisions d WHERE ${openDecision}
          AND unixepoch(d.opened_at,'subsec')>=0) AS approvalOpenedAtMs,
      (SELECT CAST(ROUND(unixepoch(d.decided_at,'subsec')*1000) AS INTEGER)
        FROM factory_steering_decisions d
        WHERE d.decision_id=COALESCE(r.pending_decision_id,'gate:' || c.interpreted_run_id || ${CHAT_RELEASE_DECISION_SUFFIX})
          AND d.state='closed' AND d.action IN ('approve','reject') AND ${currentDecision}) AS reviewedAtMs,
      (SELECT d.action FROM factory_steering_decisions d WHERE ${release} AND ${currentDecision}
        AND d.state='closed' AND d.action IN ('approve','reject')) AS releaseAction,
      CASE WHEN resume.status='failed' THEN resume.completed_at_ms END AS approvalResumeFailedAtMs,
      CASE WHEN ${dispatchError} GLOB '*Check the second review in Project setup.' THEN 'second_review'
        WHEN ${dispatchError} GLOB ${"*" + REVIEW_SWITCH_UNREADABLE} THEN 'review_builds'
        WHEN ${dispatchError} GLOB ${"*" + REVIEW_STARTED} THEN 'review_started'
        WHEN ${dispatchError} IS NOT NULL AND c.intent_revision=${revision}
        AND c.status IN ('running','waiting_approval') AND r.status IN ('running','waiting_approval')
        THEN (SELECT CASE WHEN d.debit_pending=1 THEN 'debit_pending' ELSE 'outcome_unknown' END
          FROM factory_dispatch_outbox d WHERE d.correlation_id=c.correlation_id
            AND d.project_id=c.project_id AND d.request_id=c.request_id AND d.input_digest IS NOT NULL
            AND d.attempt_id IN (r.run_id || ':' || d.node_id,r.run_id || ':' || d.node_id || ':repair')
            AND ((d.debit_pending=1 AND instr(${dispatchError},'Pending budget debit for ' || d.dispatch_id || ':')>0)
              OR (d.settled_at_ms IS NULL AND instr(${dispatchError},'Outcome and cost for ' || d.dispatch_id || ' are unconfirmed.')>0))
          LIMIT 1)
      END AS dispatchHold,
      (SELECT json_extract(d.card_json,'$.owner') FROM factory_steering_decisions d WHERE ${openDecision}
        ORDER BY d.opened_at,d.decision_id LIMIT 1) AS approver,
      ${assignee} AS assignee, c.pm_actor_id AS requester, m.head_sha AS head,
      CASE WHEN NULLIF(c.base_branch,'') IS NOT NULL THEN
        CASE WHEN NULLIF(c.repo,'') IS NULL THEN 'local' ELSE 'github' END END AS deliveryTarget,
      CASE WHEN c.status='merged' AND c.local_delivery IS NOT NULL THEN 'local' END AS deliveryKind,
      CASE WHEN c.status='merged' AND json_valid(c.local_delivery)
        THEN json_extract(c.local_delivery,'$.undo.completed') END AS undone,
      m.candidate_id AS reviewCandidateId, c.pr_number AS prNumber, c.pr_url AS prUrl,
      CASE WHEN c.pr_number IS NOT NULL AND c.repair_head_sha <> c.pr_head_sha
        THEN 1 ELSE 0 END AS prCorrections,
      ${holdSince} AS holdSinceMs, ${ownerDue} AS ownerEscalationDueAtMs,
      ${blockedAt} AS blockedEscalationAtMs, ${stopAt} AS stopEscalationAtMs,
      CASE WHEN rev.status IN ('checking','pr_opened') AND rev.error_message IS NOT NULL
        THEN 'remote_unknown_parked'
        WHEN rev.status='verified_restored' AND (
          rev.revert_pr_number IS NULL OR NULLIF(TRIM(rev.revert_pr_url),'') IS NULL
          OR rev.revert_pr_number=rev.source_pr_number
          OR (c.pr_url IS NOT NULL AND LOWER(rev.revert_pr_url) <>
            RTRIM(LOWER(c.pr_url),'0123456789') || rev.revert_pr_number)
          OR NULLIF(TRIM(rev.pre_run_tree_sha),'') IS NULL OR NULLIF(TRIM(rev.post_revert_tree_sha),'') IS NULL
          OR rev.exact_tree_match IS NOT (rev.pre_run_tree_sha=rev.post_revert_tree_sha))
        THEN 'remote_unknown_parked' ELSE rev.status END AS rollback,
      rev.revert_pr_number AS revertPrNumber, rev.revert_pr_url AS revertPrUrl,
      CASE WHEN rev.check_skipped_by IS NOT NULL THEN 'skipped' END AS rollbackCheck,
      rev.check_skipped_by AS checkSkippedBy,
      COALESCE(b.spent_cost_usd, (
        SELECT ROUND(SUM(e.cost_usd_delta),6) FROM factory_org_budget_events e
        WHERE e.project_id=w.project_id AND e.request_id=c.request_id
          AND e.scope_kind='request' AND e.event_kind='usage_recorded'
      )) AS spendUsd,b.max_cost_usd AS capUsd,
      (SELECT COUNT(*) FROM factory_dispatch_outbox charge
        WHERE charge.correlation_id=c.correlation_id AND charge.project_id=w.project_id
          AND charge.request_id=c.request_id AND charge.debit_pending=1
          AND charge.attempt_id IN (c.interpreted_run_id || ':' || charge.node_id,
            c.interpreted_run_id || ':' || charge.node_id || ':repair')) AS pendingCharges,
      (SELECT COUNT(*) FROM factory_dispatch_outbox charge
        WHERE charge.correlation_id=c.correlation_id AND charge.project_id=w.project_id
          AND charge.request_id=c.request_id AND charge.input_digest IS NOT NULL
          AND charge.settled_at_ms IS NOT NULL AND charge.debit_pending=0
          AND charge.cost_usd>0 AND charge.pricing_source='tariff_estimate') AS estimatedCharges,
      COALESCE(hold.reason,wake.reason) AS budgetHold, COALESCE(hold.scope,wake.scope) AS budgetHoldScope,
      COALESCE(hold.run_id,wake.run_id) AS budgetHoldRunId,
      CASE WHEN c.intent_revision=${revision} AND ${pendingLedgerBudgetRetry(sql)}
        THEN c.outer_run_id END AS budgetRetryRun,
      MAX(w.updated_at_ms,COALESCE(c.updated_at_ms,0),COALESCE(r.updated_at_ms,0),
          COALESCE(o.updated_at_ms,0), COALESCE(q.at_ms,0), COALESCE(j.claimed_at_ms,0), COALESCE(${quarantine},0),
          COALESCE(m.created_at_ms,0),COALESCE(b.updated_at_ms,0),COALESCE(hold.updated_at_ms,0),
          COALESCE(wake.updated_at_ms,0), COALESCE(rev.created_at_ms,0),COALESCE(rev.completed_at_ms,0),
          COALESCE((SELECT CAST(ROUND(MAX(unixepoch(d.opened_at,'subsec'))*1000) AS INTEGER)
            FROM factory_steering_decisions d WHERE ${openDecision}),0)) AS updatedAtMs
    FROM factory_work_items w
    LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id=w.request_id
      AND t.project_id=w.project_id AND t.deleted_at IS NULL AND w.source='manual'
      AND CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json,'$.lineage.rootThreadId')=w.request_id END
    LEFT JOIN factory_intake_outbox o ON o.idempotency_key=w.idempotency_key
      AND o.work_item_id=w.work_item_id AND o.project_id=w.project_id
    LEFT JOIN factory_intake_settlements q ON q.outbox_id=o.outbox_id
      AND q.revision=(SELECT MAX(revision) FROM factory_intake_settlements WHERE outbox_id=o.outbox_id)
    LEFT JOIN factory_workflow_starter_runs s ON s.idempotency_key=w.idempotency_key
      AND s.workflow_name=o.workflow_name AND s.project_id=w.project_id
    LEFT JOIN factory_execution_correlations old ON old.request_id=COALESCE(w.request_id,s.run_id)
      AND old.project_id=w.project_id
    LEFT JOIN factory_execution_correlations c ON c.correlation_id=old.correlation_id
      AND c.outer_run_id=COALESCE(w.workflow_run_id,s.run_id)
      AND NOT EXISTS (SELECT 1 FROM factory_interpreter_runs foreign_run
        WHERE foreign_run.run_id=c.interpreted_run_id AND foreign_run.project_id<>w.project_id)
    LEFT JOIN factory_revert_operations rev ON rev.revert_id=(
      SELECT latest.revert_id FROM factory_revert_operations latest
      WHERE latest.source_correlation_id=c.correlation_id AND latest.source_merge_sha=c.merge_commit_sha
        AND c.status='merged' AND c.pending_delivery IS NULL AND latest.source_merge_method=c.merge_method
        AND latest.source_pr_number IS c.pr_number AND latest.pre_run_tree_sha IS c.pre_run_tree_sha
      ORDER BY (latest.status NOT IN ('failed','conflict_parked') OR latest.revert_pr_number IS NOT NULL) DESC,
        latest.created_at_ms DESC,latest.revert_id DESC LIMIT 1
    )
    LEFT JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id AND r.project_id=w.project_id
    LEFT JOIN factory_approval_wakeups resume ON o.status='dispatched' AND o.dispatched_run_id=c.outer_run_id
      AND c.intent_revision=${revision} AND ${currentApprovalWakeup(sql)}
    LEFT JOIN factory_org_request_budgets b ON b.request_id=c.request_id AND b.project_id=w.project_id
    LEFT JOIN (${admissionBudgetHolds(sql)}) hold ON hold.run_id=c.outer_run_id
      AND hold.project_id=w.project_id AND o.status='claimed' AND c.intent_revision=${revision}
      AND hold.idempotency_key=o.idempotency_key AND hold.workflow_name=o.workflow_name
    LEFT JOIN (${approvalBudgetHolds(sql)}) wake ON wake.wakeup_id=resume.wakeup_id
    LEFT JOIN factory_candidate_manifests m ON m.candidate_id=(
      SELECT latest.candidate_id FROM factory_candidate_manifests latest
      WHERE latest.correlation_id=c.correlation_id
      ORDER BY latest.created_at_ms DESC, latest.candidate_id DESC LIMIT 1
    ) AND m.run_id=c.interpreted_run_id AND m.project_id=w.project_id AND m.request_id=c.request_id
    LEFT JOIN factory_candidate_jobs j ON j.candidate_id=m.candidate_id AND j.intent_revision=c.intent_revision
    WHERE (w.work_item_id,w.project_id) IN (SELECT value->>0,value->>1 FROM json_each(${ids}))
  `.pipe(Effect.mapError(storeError));
  const openChecks = yield* readOpenChecks(
    sql,
    rows.flatMap((row) => (row.runId && row.run === "running" ? [row.runId] : [])),
  ).pipe(Effect.mapError(storeError));
  const lastTries = yield* readLastTries(
    sql,
    rows.flatMap((row) => (row.runId && row.run === "failed" ? [row.runId] : [])),
  ).pipe(Effect.mapError(storeError));
  const pauses = new Map<string, NonNullable<FactoryWorkItemOperation["checkPause"]>>();
  const didNotRun = new Set<string>();
  for (const row of rows) {
    if (!row.runId || row.intake === "settled") continue;
    if (lastTries.get(row.runId)?.paused_at_ms != null) didNotRun.add(row.workItemId);
    const check = openChecks.get(row.runId);
    if (!check) continue;
    const owner = row.kindEditable === 1;
    pauses.set(row.workItemId, {
      runId: FactoryRunId.make(check.run_id),
      nodeId: check.node_id,
      check: check.action_id,
      waiting: check.paused_at_ms !== null,
      presses: check.presses,
      pressesLeft: Math.max(0, MAX_CHECK_RERUNS - check.presses),
      endsAtMs: check.ends_at_ms,
      hostName: check.host_name,
      reason: check.reason,
      ...(check.program ? { program: check.program } : {}),
      ...(owner && check.note ? { note: check.note } : {}),
      approvalWaiting: check.approval_waiting === 1,
      canRerun: owner,
    });
  }
  const looks = yield* personLooks(
    sql,
    rows.flatMap((row) =>
      row.reviewCandidateId && row.verification === "project_checks_passed"
        ? [row.reviewCandidateId]
        : [],
    ),
  ).pipe(Effect.mapError(storeError));
  const notices = new Map<string, FactoryWorkItemOperation["buildNotice"]>();
  const runs = rows.flatMap((row) =>
    row.runId && row.requestId && row.correlationId ? [row.runId, row.correlationId] : [],
  );
  let failedRead = false;
  if (
    runs.length &&
    tables.some((t) => t.name === "factory_fleet_workers") &&
    tables.some((t) => t.name === "factory_distributed_jobs")
  ) {
    // Renewals are at most five seconds apart. Allow two missed renewals plus transit time.
    const now = queue.onDialectOrElse({
      pg: () => queue`EXTRACT(EPOCH FROM clock_timestamp())*1000`,
      orElse: () => queue`unixepoch('subsec')*1000`,
    });
    // Agent jobs use the correlation and dispatch. Script jobs use the interpreter run and node.
    const readJobs = queue<{
      project_id: string;
      request_id: string;
      run_id: string;
      step_id: string;
      action_id: string;
      state: string;
      worker_id: string;
      updated_at_ms: number;
      quiet: number | boolean;
      check_not_run_reason: string | null;
    }>`
      SELECT project_id,request_id,run_id,step_id,action_id,state,worker_id,updated_at_ms,check_not_run_reason,
       updated_at_ms+12000 < ${now} AS quiet FROM factory_distributed_jobs
      WHERE project_id IN ${queue.in([...new Set(rows.map((row) => row.projectId))])}
        AND request_id IN ${queue.in([...new Set(rows.flatMap((row) => (row.requestId ? [row.requestId] : [])))])}
        AND run_id IN ${queue.in(runs)} AND worker_id IS NOT NULL AND action_id!='review.codex'
        AND (state IN ('running','passed') OR (state='indeterminate' AND indeterminate_reason IS NULL))
      ORDER BY created_at_ms,job_id`;
    const jobs = yield* queue === sql
      ? readJobs.pipe(Effect.mapError(storeError))
      : readJobs.pipe(
          Effect.timeout("1 second"),
          Effect.tap(() => Effect.sync(() => unavailableQueues.delete(queue))),
          Effect.catch(() =>
            Effect.gen(function* () {
              failedRead = true;
              if (!unavailableQueues.has(queue)) {
                unavailableQueues.add(queue);
                yield* Effect.logWarning(
                  "Board remote notices unavailable. The job queue did not respond successfully.",
                );
              }
              return [] as const;
            }),
          ),
        );
    if (jobs.length) {
      const workers = yield* sql<{
        worker_id: string;
        host_name: string;
      }>`SELECT worker_id,host_name FROM factory_fleet_workers
        WHERE worker_id IN ${sql.in([...new Set(jobs.map((j) => j.worker_id))])}`.pipe(
        Effect.mapError(storeError),
      );
      const names = new Map(workers.map((w) => [w.worker_id, w.host_name]));
      const byRun = Map.groupBy(jobs, (j) => j.run_id);
      for (const row of rows) {
        if (
          !row.runId ||
          !row.correlationId ||
          row.intake === "settled" ||
          row.execution === "superseded"
        )
          continue;
        const matching = (id: string) =>
          byRun
            .get(id)
            ?.filter((j) => j.project_id === row.projectId && j.request_id === row.requestId) ?? [];
        const checks = matching(row.runId).filter((j) => j.action_id !== "build.codex");
        // A check that was run again has one job for each try. Only the last one counts.
        const again = openChecks.get(row.runId) ?? lastTries.get(row.runId);
        const step = again ? tryStep(again.node_id, again.attempt) : row.currentNode;
        const current = checks.find((j) => j.step_id === step);
        const reason = current?.check_not_run_reason;
        const ranNothing = reason != null;
        // No try can run a version that a worker refused, so that build ends without a wait.
        if (row.run === "failed" && (again ? reason === "source_refused" : ranNothing))
          didNotRun.add(row.workItemId);
        const builders = matching(row.correlationId).filter((j) => j.action_id === "build.codex");
        const builder = builders.find(
          (j) => j.step_id === row.builderDispatch && j.state === "passed",
        );
        const name = (j: (typeof jobs)[number]) => names.get(j.worker_id) ?? j.worker_id;
        if (
          (current?.state === "indeterminate" &&
            !ranNothing &&
            (row.run === "failed" || row.run === "running")) ||
          (row.dispatchHold === "outcome_unknown" &&
            builders.some((j) => j.state === "indeterminate"))
        )
          notices.set(row.workItemId, "remote_unknown");
        else if (current?.state === "running" && row.run === "running")
          notices.set(row.workItemId, [
            "remote_check",
            name(current),
            Number(current.updated_at_ms),
            !!current.quiet,
          ]);
        else if (row.verification === "verified") {
          const passed = [...new Set(checks.filter((j) => j.state === "passed").map(name))];
          if (builder || passed.length)
            notices.set(row.workItemId, ["locations", builder ? name(builder) : null, passed]);
        }
      }
    }
  }
  const queueUnavailable = failedRead ? ("unreachable" as const) : yield* problem();
  const totals = new Map<
    string,
    { amount: number | null; incomplete: boolean; estimates: number }
  >();
  const parents = new Map<string, FactoryRequestId>();
  if (hasFeatures) {
    const requests = rows.flatMap(({ projectId, requestId }) =>
      requestId ? [[projectId, requestId] as const] : [],
    );
    const costs = yield* featureCosts(sql, encodeIds(requests)).pipe(Effect.mapError(storeError));
    for (const cost of costs) {
      const key = spendKey([cost.project, cost.parent]);
      const total = totals.get(key) ?? { amount: null, incomplete: false, estimates: 0 };
      const child = cost.request !== cost.parent;
      if (child) parents.set(spendKey([cost.project, cost.request]), cost.parent);
      if (cost.amount !== null) total.amount = (total.amount ?? 0) + cost.amount;
      if (cost.missing || (child && cost.amount === null)) total.incomplete = true;
      total.estimates += cost.estimates;
      totals.set(key, total);
    }
  }
  const questions = new Map<string, OpenQuestion>();
  const openQuestions = yield* readOpenQuestions(sql, startedAtMs).pipe(
    Effect.mapError(storeError),
  );
  const shownRequests = new Set(rows.map((row) => spendKey([row.projectId, row.requestId])));
  for (const question of openQuestions) {
    const own = spendKey([question.projectId, question.requestId]);
    const parent = parents.get(own);
    // A ticket without its own card asks on its feature's.
    const key = !shownRequests.has(own) && parent ? spendKey([question.projectId, parent]) : own;
    if (!questions.has(key)) questions.set(key, question);
  }
  // Only recorded refusals need a live workflow or budget lookup.
  const operations = yield* Effect.forEach(
    rows,
    Effect.fnUntraced(function* ({
      correlationId: _correlationId,
      builderDispatch: _builderDispatch,
      budgetRetryRun,
      undone,
      featureJson,
      starterStatus,
      previousLease,
      collected,
      correction,
      costSettled,
      reviewable,
      rejected,
      rejectNote,
      waitingForTickets,
      refused,
      workflowDigest,
      workflowVersion,
      deliveredOrOpen,
      ...op
    }) {
      const pause = pauses.get(op.workItemId);
      if (pause) {
        op.checkPause = pause;
        // The press failed, not an approval. Its reason is in the note.
        op.approvalResumeFailedAtMs = null;
      }
      if (didNotRun.has(op.workItemId)) op.checkNotRun = true;
      if (op.intake === "settled") op.reopenQueuesBuild = !deliveredOrOpen;
      const key = spendKey([op.projectId, op.requestId]);
      const parentRequest = parents.get(key);
      if (parentRequest) op.spendIncludedIn = parentRequest;
      const total = totals.get(key);
      if (total) {
        const amount = total.amount === null ? null : Number(total.amount.toFixed(6));
        op.spendUsd = total.incomplete ? null : amount;
        if (total.incomplete && amount !== null && amount > 0) op.spendAtLeastUsd = amount;
        op.estimatedCharges = total.estimates;
      }
      if (op.settlementRevision != null && op.intake === "dispatched") {
        op.settlementMayStop =
          starterStatus === null || starterStatus === "pending" || starterStatus === "running";
      }
      if (
        collected &&
        (op.intake === "retry_pending" || op.intake === "claimed") &&
        !op.dispatchHold
      ) {
        op.intake = "claimed";
        op.startError = null;
        if (!op.verification && !op.pendingApprovals) op.checkingResult = true;
      }
      if (previousLease && !op.pendingApprovals && !op.checkingResult && !op.verification)
        op.resuming = true;
      if (correction && correction >= 2) {
        op.revising = true;
        op.fixesRequested = correction - 1;
      }
      if (costSettled && op.intake === "retry_pending" && !op.dispatchHold) {
        op.costAccepted = true;
        op.startError = null;
      }
      if (reviewable) op.reviewOpen = true;
      const judgedBy = op.reviewCandidateId ? looks.get(op.reviewCandidateId) : undefined;
      if (judgedBy !== undefined) op.personLook = judgedBy ? { judgedBy } : {};
      if (rejected) op.reviewStopped = { note: rejectNote?.trim() || null };
      if (undone === 1) op.deliveryUndone = true;
      if (featureJson)
        op.feature = yield* decodeProgress(featureJson).pipe(Effect.mapError(storeError));
      // The starter reserves an interpreter id before the feature has a run to inspect.
      if (op.feature && waitingForTickets && op.intake === "retry_pending") {
        op.intake = "claimed";
        op.startError = null;
        if (!op.run || op.run === "pending") op.runId = null;
      }
      if (
        op.feature &&
        op.requestId &&
        op.intake === "claimed" &&
        tables.some((t) => t.name === "orchestration_v2_projection_runs")
      ) {
        op.feature = yield* liveFeatureProgress(sql, op.projectId, op.requestId, op.feature).pipe(
          Effect.mapError(storeError),
        );
        if (op.feature.tickets.some((t) => t.restartAttemptId)) op.resuming = true;
      }
      const parent =
        op.feature && op.intake === "failed" && !op.dispatchHold && !op.budgetHold
          ? yield* featureParentRecovery(sql, op.projectId, op.workItemId, resolveWorkflow)
          : null;
      if (parent === "retry") {
        op.restartable = op.kindEditable ? "start" : null;
        op.stoppedStartAction = "retry";
        op.run = "failed";
        op.execution = "failed";
        return op;
      }
      if ((refused || parent === "workflow_changed") && !op.dispatchHold && !op.budgetHold) {
        if (op.feature) {
          if (!op.workflow || !workflowDigest) return op;
          // Prerequisites and access can be repaired under the same workflow.
          if (parent !== "workflow_changed") {
            if (refused !== "ticket" || !resolveWorkflow) return op;
            const active = yield* resolveWorkflow(
              op.projectId,
              WorkflowDefId.make(op.workflow),
            ).pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isNone(active) || active.value.canonicalSha256 === workflowDigest) return op;
          }
          if (
            getVersion &&
            workflowVersion &&
            op.feature.tickets.some((t) => t.state === "verified")
          ) {
            const saved = yield* getVersion(
              op.projectId,
              WorkflowDefId.make(op.workflow),
              workflowVersion,
            ).pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isSome(saved) && saved.value.canonicalSha256 === workflowDigest)
              op.restoreWorkflow = op.kindEditable ? "owner" : "ask";
          }
          op.startError = null;
        }
        op.stoppedStartAction = !op.feature && refused === "retry" ? "retry" : "resubmit";
        op.run = "failed";
        op.execution = "failed";
        if (op.stoppedStartAction === "resubmit") op.restartable = null;
      }
      if (!budgetRetryRun || !op.requestId || op.budgetHold) return op;
      const [scope] = yield* sql<{
        projectCap: number;
        requestCap: number;
        dispatch: string | null;
      }>`
      SELECT EXISTS(SELECT 1 FROM factory_org_project_budgets WHERE project_id=${op.projectId}) AS projectCap,
        EXISTS(SELECT 1 FROM factory_org_request_budgets WHERE project_id=${op.projectId}
          AND request_id=${op.requestId}) AS requestCap,
        (SELECT dispatch_id FROM factory_dispatch_outbox WHERE project_id=${op.projectId}
          AND request_id=${op.requestId} AND attempt_id=${op.runId} || ':' || ${op.currentNode}
          AND input_digest IS NOT NULL) AS dispatch`;
      if (!scope) return op;
      const member = yield* readMemberBudgetHold(sql, op.projectId, op.requester, scope.dispatch);
      if (member) {
        op.budgetHoldScope = "member";
        op.budgetHold =
          member === "limit"
            ? "max_cost_usd"
            : member === "pending"
              ? "settlement_pending"
              : "owner_required";
      } else if (
        (scope.projectCap || scope.requestCap) &&
        (yield* readBudgetReservation(
          sql,
          op.projectId,
          op.requestId,
          !!scope.projectCap,
          scope.dispatch,
        ))
      ) {
        op.budgetHoldScope = scope.projectCap ? "project" : "request";
        op.budgetHold = "reserved";
      }
      if (op.budgetHold) op.budgetHoldRunId = budgetRetryRun;
      return op;
    }),
  ).pipe(
    // A budget refusal names other turns, and a paused server is not a start failure.
    // Their holds already say what to do.
    Effect.map((ops) =>
      ops.map(
        ({
          oldCheck,
          restartLimit,
          receiptPending,
          workerPaused,
          stepsLeftAfterPr,
          deferred,
          deferredUntilMs,
          kindEditable,
          ...rest
        }) => {
          const withFlags: typeof rest & Pick<FactoryWorkItemOperation, "kindEditable"> =
            kindEditable ? { ...rest, kindEditable: true } : rest;
          const shown: typeof withFlags & Pick<FactoryWorkItemOperation, "deferral"> = deferred
            ? { ...withFlags, deferral: { untilMs: deferredUntilMs } }
            : withFlags;
          const op = stepsLeftAfterPr ? { ...shown, stepsLeftAfterPr } : shown;
          // A check claim or restart receipt can outlive the request that created it.
          const { lane, reason } = classifyOperation(op);
          if (
            !op.rollback &&
            !op.execution?.startsWith("pr_") &&
            lane !== "done" &&
            lane !== "review" &&
            reason !== "remote"
          ) {
            if (restartLimit) op.buildNotice = "restart_limit";
            else if (mode === "freeze" && op.checkingResult) op.buildNotice = "result_frozen";
            else if (op.verification === "running" && oldCheck)
              op.buildNotice = mode === "freeze" ? "checks_frozen" : "checks_restarting";
            else if (mode === "freeze" && op.verification === "pending")
              op.buildNotice = "checks_frozen";
          }
          const remote = notices.get(op.workItemId);
          if (remote && !op.buildNotice) op.buildNotice = remote;
          if (receiptPending) op.finishing = true;
          const question = questions.get(spendKey([op.projectId, op.requestId]));
          if (question && lane === "active")
            op.question = {
              ...asked(question),
              ...(question.remindAtMs !== null &&
                mode !== "freeze" && { remindAtMs: question.remindAtMs }),
            };
          return workerPaused
            ? { ...op, workerPaused: true as const, startError: null }
            : op.budgetHold
              ? { ...op, startError: null }
              : op;
        },
      ),
    ),
    Effect.mapError(storeError),
  );
  /** The question a request's build waits on. A feature's tickets ask under their own requests. */
  const questionOf = Effect.fn("Intake.questionOf")(function* (
    projectId: ProjectId,
    requestId: FactoryRequestId | null,
  ) {
    const open = openQuestions.filter((question) => question.projectId === projectId);
    if (!open.length || requestId === null) return undefined;
    const own = open.find((question) => question.requestId === requestId);
    if (own || !hasFeatures) return own && asked(own);
    const tickets = new Set(
      (yield* sql<{ request: string }>`SELECT c.request_id AS request
        FROM factory_feature_runs f JOIN factory_feature_children c ON c.feature_id=f.feature_id
        WHERE f.project_id=${projectId} AND f.request_id=${requestId} AND f.retired=0`.pipe(
        Effect.mapError(storeError),
      )).map((row) => row.request),
    );
    const ticket = open.find((question) => tickets.has(question.requestId));
    return ticket && asked(ticket);
  });
  return { operations, queueUnavailable, questionOf };
});
