// oxlint-disable effecttsgo/node-builtin-import -- Reconstruct the dispatch and job keys before considering replay.
import * as NodeCrypto from "node:crypto";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId, FactoryStepId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";
import { queueClient } from "../distributed/QueueClient.ts";
import { readManualApproval } from "../intake/manual/ManualPmPushPlugin.ts";
import { canSubmitWork } from "../roles/ProjectAccessGuard.ts";
import { isProjectRoot } from "../roles/RequestRoot.ts";
import { memberProviderPins } from "./MemberProviders.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

interface Candidate {
  run_id: string;
  project_id: string;
  request_id: string;
  correlation_id: string;
  outer_run_id: string;
  pm_actor_id: string;
  pm_thread_id: string | null;
  selected: number;
  spec_id: string | null;
  intent_revision: number;
  criteria_hash: string | null;
  node_id: string;
  role: "builder" | "reviewer";
  dispatch_id: string;
  turn_id: string;
  canonical_sha256: string;
}

// This scanner has no authority to start another turn. Only a terminal, non-branching
// step may replay. StepGovernance reuses an exact completion credit after a crash.
export const makeRemoteResume = Effect.fn("RemoteResume.make")(function* (bootTime: number) {
  const sql = yield* SqlClient.SqlClient;
  const queue = yield* queueClient;
  const roles = yield* ProjectRolePort;
  const leases = yield* LeasePort;
  const interpreter = yield* WorkflowInterpreterPort;
  const coordinator = yield* Effect.serviceOption(FactoryCoordinator);
  let after = "";
  const candidates = (dispatchId: string | null) => sql<Candidate>`
    SELECT r.run_id,r.project_id,r.canonical_sha256,c.correlation_id,c.request_id,c.outer_run_id,
      c.pm_actor_id,c.pm_thread_id,c.spec_id,c.intent_revision,c.criteria_hash,json_extract(r.input_json,'$.selectedWorkflowSha') IS NOT NULL AS selected,
      d.node_id,d.dispatch_id,d.turn_id,json_extract(n.value,'$.role') AS role
    FROM factory_interpreter_runs r
    JOIN factory_execution_correlations c ON c.interpreted_run_id=r.run_id AND c.project_id=r.project_id
      AND c.workflow_id=r.workflow_id AND c.workflow_version=r.version AND c.workflow_digest=r.canonical_sha256
    JOIN factory_workflow_starter_runs s ON s.run_id=c.outer_run_id AND s.project_id=c.project_id
      AND s.workflow_name=r.workflow_id AND s.status IN ('pending','running')
      AND r.run_id='interp-run-'||s.run_id
      AND r.idempotency_key='proj-idem'||char(31)||r.project_id||char(31)||s.idempotency_key
    JOIN factory_dispatch_outbox d ON d.correlation_id=c.correlation_id AND d.project_id=c.project_id
      AND d.request_id=c.request_id AND d.billing_actor_id=c.pm_actor_id
      AND d.node_id=r.current_node_id AND d.step_id=d.node_id AND d.attempt_id=r.run_id||':'||d.node_id
    JOIN json_each(r.definition_snapshot_json,'$.nodes') n ON json_extract(n.value,'$.nodeId')=r.current_node_id
    LEFT JOIN factory_interpreter_step_budgets b ON b.run_id=r.run_id AND b.node_id=r.current_node_id
    WHERE r.status='running' AND c.status='running' AND r.updated_at_ms<${bootTime} AND d.created_at_ms<${bootTime}
      AND r.pending_decision_id IS NULL AND r.failure_reason IS NULL
      AND c.pm_actor_id=json_extract(r.input_json,'$.pmActorId') AND c.pm_thread_id IS json_extract(r.input_json,'$.pmThreadId')
      AND (c.pm_thread_id IS NULL OR (c.pm_thread_id=c.request_id AND c.intent_revision=json_extract(r.input_json,'$.intentRevision')
        AND c.criteria_hash=json_extract(r.input_json,'$.criteriaHash') AND c.spec_id=json_extract(r.input_json,'$.specId')))
      AND NOT EXISTS (SELECT 1 FROM factory_execution_correlations other WHERE other.interpreted_run_id=r.run_id AND other.correlation_id!=c.correlation_id)
      AND c.workspace_path IS NOT NULL AND c.base_sha IS NOT NULL AND c.pr_branch IS NOT NULL
      AND json_extract(r.execution_context_json,'$.activeFanOutNodeId') IS NULL
      AND json_extract(n.value,'$.kind')='step' AND json_extract(n.value,'$.role') IN ('builder','reviewer')
      AND d.provider_family='codex' AND d.status='completed' AND d.settled_at_ms IS NOT NULL
      AND d.debit_pending=0 AND d.cost_usd IS NOT NULL AND d.pricing_source!='unknown'
      AND d.usage_json IS NOT NULL AND d.structured_output_json IS NOT NULL AND length(d.input_digest)=64
      AND d.thread_id='factory-'||d.turn_id
      AND NOT EXISTS (SELECT 1 FROM json_each(r.definition_snapshot_json,'$.edges') e
                      WHERE json_extract(e.value,'$.fromNodeId')=r.current_node_id)
      AND NOT EXISTS (SELECT 1 FROM json_each(r.completed_node_ids_json) WHERE value=r.current_node_id)
      AND (b.run_id IS NULL OR (
        b.turns_used=1 AND b.duration_ms_used=d.duration_ms AND b.cost_usd_used=d.cost_usd
        AND b.max_turns=json_extract(n.value,'$.budget.maxTurns')
        AND b.max_duration_ms=json_extract(n.value,'$.budget.maxDurationMs')
        AND b.max_cost_usd=json_extract(n.value,'$.budget.maxCostUsd')
      ))
      AND NOT EXISTS (SELECT 1 FROM factory_approval_wakeups w WHERE w.interpreted_run_id=r.run_id AND w.status NOT IN ('completed','cancelled'))
      AND ${dispatchId === null ? sql`d.dispatch_id>${after}` : sql`d.dispatch_id=${dispatchId}`}
    ORDER BY d.dispatch_id LIMIT 8`;

  const resume = Effect.fn("RemoteResume.resume")(function* (row: Candidate) {
    const {
      project_id: project,
      request_id: request,
      correlation_id: correlation,
      node_id: node,
      run_id: run,
      dispatch_id: dispatch,
    } = row;
    const builder = row.role === "builder";
    const job = (builder ? "build:" : "review:") + hash(dispatch);
    if (
      dispatch !==
        "disp:" + hash(encode([project, request, correlation, node, node, run + ":" + node])) ||
      row.turn_id !== job
    )
      return;
    const [passed] = yield* queue`SELECT 1 FROM factory_distributed_jobs WHERE job_id=${job}
      AND project_id=${project} AND request_id=${request} AND run_id=${correlation} AND step_id=${dispatch}
      AND action_id=${builder ? "build.codex" : "review.codex"} AND state='passed' AND ok=1`;
    if (!passed) return;

    // Serialize the final eligibility check, usage credit, cursor and outer receipt.
    // Take the SQLite write lock before reading. No provider call or successor node
    // is allowed inside this transaction. Git commit replay is dispatch-idempotent.
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [claimed] =
            yield* sql`UPDATE factory_interpreter_runs SET updated_at_ms=updated_at_ms
        WHERE run_id=${run} AND status='running' AND current_node_id=${node} AND updated_at_ms<${bootTime} RETURNING run_id`;
          if (!claimed) return;
          const [current, duplicate] = yield* candidates(dispatch);
          if (
            !current ||
            duplicate ||
            current.run_id !== run ||
            current.role !== row.role ||
            current.turn_id !== job ||
            current.project_id !== project ||
            current.request_id !== request ||
            current.correlation_id !== correlation ||
            current.node_id !== node ||
            current.canonical_sha256 !== row.canonical_sha256
          )
            return;
          const projectId = ProjectId.make(project);
          const actorId = SteeringAuthorId.make(current.pm_actor_id);
          if (!(yield* canSubmitWork(roles, actorId, projectId))) return;
          const thread = current.pm_thread_id;
          if (
            thread !== null &&
            (Option.getOrUndefined(
              yield* roles.getProjectForRequest(FactoryRequestId.make(thread)),
            ) !== project ||
              !(yield* isProjectRoot(sql, thread, project)))
          )
            return;
          if (thread !== null) {
            const approval = yield* readManualApproval(sql, project, thread, actorId);
            if (
              approval.specId !== current.spec_id ||
              approval.criteriaHash !== current.criteria_hash ||
              approval.intentRevision !== current.intent_revision
            )
              return;
          }
          if (
            current.selected &&
            !(yield* roles.listProjectMembers(projectId)).some(
              (member) => member.actorId === actorId && member.roles.includes("owner"),
            )
          )
            return;
          if (
            Option.isSome(
              yield* leases.getActiveLease(
                FactoryStepId.make(node),
                FactoryRequestId.make(request),
              ),
            )
          )
            return;
          const result = yield* interpreter.resumeRun(FactoryRunId.make(run));
          if (
            result.runId !== run ||
            result.pin.projectId !== project ||
            result.pin.canonicalSha256 !== current.canonical_sha256 ||
            (result.status !== "completed" && result.status !== "budget_exceeded") ||
            (result.status === "completed" && !result.completedNodeIds.some((id) => id === node))
          )
            return yield* Effect.fail("invalid remote replay");
          const output = encode({
            interpretedRunId: run,
            workflowId: result.pin.workflowId,
            version: result.pin.version,
            status: result.status,
            completedNodeIds: result.completedNodeIds,
          });
          const [outer] =
            yield* sql`UPDATE factory_workflow_starter_runs SET status=${result.status === "completed" ? "completed" : "failed"},
        version=${result.pin.version},output_json=${output},error_message=${result.failureReason},ended_at_ms=${result.updatedAtMs}
        WHERE run_id=${current.outer_run_id} AND project_id=${project} AND status IN ('pending','running') RETURNING run_id`;
          const [synced] =
            yield* sql`UPDATE factory_execution_correlations SET status=${result.status},updated_at_ms=${result.updatedAtMs}
        WHERE correlation_id=${correlation} AND interpreted_run_id=${run} AND status='running' RETURNING correlation_id`;
          if (!outer || !synced) return yield* Effect.fail("stale remote replay");
          // Board restarts read the starter receipt, so an open Board needs this commit.
          if (Option.isSome(coordinator)) yield* coordinator.value.notifyProjectChange(projectId);
        }),
      )
      .pipe(Effect.timeout("30 seconds"));
  });
  return Effect.gen(function* () {
    if ((yield* memberProviderPins) !== undefined) return;
    const rows = yield* candidates(null);
    for (const row of rows) {
      after = row.dispatch_id;
      yield* resume(row).pipe(
        Effect.catchCause(() =>
          Effect.logWarning("factory.execution.remote-resume-failed", {
            dispatchId: row.dispatch_id,
            action: "Inspect the saved workflow, checkout and remote receipt.",
          }),
        ),
      );
    }
    if (rows.length < 8) after = "";
  }).pipe(Effect.catchCause(() => Effect.logWarning("factory.execution.remote-scan-failed")));
});
