import {
  CriterionId,
  type FactoryFeatureProgress,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import { buildsDecision } from "../execution/BuildsSwitch.ts";
import { ExecutionLedgerStore, isExecutionStopped } from "../execution/ExecutionLedgerStore.ts";
import { runGit } from "../execution/WorktreeSessionCoordinator.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { readInstalledControlMode } from "../steering/FactoryDrainControl.ts";
import { FEATURE_WAIT, decodePlan, mergeChecks } from "./FeatureAdmission.ts";
import {
  findChildOverlaps,
  integrateFeature,
  publishIntegration,
  verifyIntegration,
  type IntegrationStepInput,
} from "./FeatureIntegration.ts";
import {
  FeatureApprovalGate,
  FeatureChildProofPort,
  FeatureScheduler,
  requestIdOf,
} from "./FeatureScheduler.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
type Notice = NonNullable<FactoryFeatureProgress["notice"]>;
const decodeCorrections = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ id: Schema.String, generation: Schema.Number, note: Schema.String }),
    ),
  ),
);
const decodeProblem = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      tickets: Schema.Array(Schema.String),
      reason: Schema.String,
      check: Schema.optionalKey(Schema.String),
    }),
  ),
);
interface Run {
  generation: number;
  active_run_id: string;
  corrections: string;
  intended_head: string | null;
  feature_id: string;
  project_id: string;
  request_id: string;
  plan_json: string;
  base_sha: string;
  ready_head: string | null;
  failed_inputs: string | null;
  status: string;
  retired: number;
}

const advance = Effect.fn("FeatureRuntime.advance")(function* (run: Run) {
  const sql = yield* SqlClient.SqlClient;
  const scheduler = yield* FeatureScheduler;
  const ledger = yield* ExecutionLedgerStore;
  const verdicts = yield* VerdictPort;
  const roles = yield* ProjectRolePort;
  const proofs = yield* FeatureChildProofPort;
  const {
    feature_id: featureId,
    project_id: projectId,
    request_id: requestId,
    base_sha: baseSha,
  } = run;
  const parent = Option.getOrUndefined(yield* ledger.getCorrelationByRequest(requestId));
  const notice = (value: Notice | null) => {
    const json = value ? encode(value) : null;
    return sql`UPDATE factory_feature_runs SET notice=${json} WHERE feature_id=${featureId} AND generation=${run.generation} AND notice IS NOT ${json}`.pipe(
      Effect.asVoid,
    );
  };
  if (
    !parent ||
    parent.outerRunId !== run.active_run_id ||
    parent.projectId !== projectId ||
    isExecutionStopped(parent.status) ||
    isExecutionStopped(run.status) ||
    parent.status === "merged" ||
    run.retired
  ) {
    const [has] = yield* sql`SELECT 1 FROM factory_feature_children WHERE feature_id=${featureId}`;
    if (has) {
      if (run.retired) yield* scheduler.advance(featureId);
      else yield* scheduler.retire(featureId);
    }
    yield* sql`UPDATE factory_feature_runs SET retired=1 WHERE feature_id=${featureId}`;
    return;
  }
  if (parent.prNumber !== null) return;
  if (!parent.repoPath || !parent.workflowId) return yield* notice({ code: "repository" });
  if ((yield* buildsDecision(sql, projectId)) !== null)
    return yield* notice({ code: "builds_off" });
  if ((yield* readInstalledControlMode(sql)) !== "open") return yield* notice({ code: "paused" });
  const approved = yield* decodePlan(run.plan_json);
  const corrections = yield* decodeCorrections(run.corrections);
  const tickets = approved.map((t) => {
    const correction = corrections.findLast((c) => c.id === t.id);
    return correction
      ? {
          ...t,
          content: { draft: t.content, note: correction.note, generation: correction.generation },
        }
      : t;
  });
  const review = yield* sql<{
    name: string;
  }>`SELECT b.plugin_name AS name FROM factory_plugin_project_bindings b JOIN factory_plugins p ON p.name=b.plugin_name
    WHERE b.project_id=${projectId} AND b.enabled=1 AND p.kind='verifier' AND b.requires_review=1 ORDER BY b.plugin_name`;
  if (review.length) return yield* notice({ code: "settings", tickets: review.map((v) => v.name) });
  if (run.ready_head) {
    const gate = yield* (yield* FeatureApprovalGate).approvalBlocker({
      requestId,
      runId: parent.interpretedRunId ?? "",
      headSha: run.ready_head,
    });
    if (gate.inFeature && !gate.approvable)
      return yield* notice({ code: "proof", ...(gate.ticketId ? { ticket: gate.ticketId } : {}) });
    return yield* notice(null);
  }
  const criteria = yield* verdicts.listCriteria(
    FactoryRequestId.make(requestId),
    FactoryIntentRevision.make(parent.intentRevision),
  );
  if (!criteria.length) return yield* notice({ code: "plan" });
  for (const ticket of tickets) {
    const childId = FactoryRequestId.make(requestIdOf(projectId, featureId, ticket.id));
    const revision = FactoryIntentRevision.make(0);
    const scoped = criteria.filter((c) =>
      c.scopeStepIds.some((step) => step === ticket.id || step === "build"),
    );
    if (!scoped.length) return yield* notice({ code: "plan" });
    yield* roles.bindRequestProject(childId, ProjectId.make(projectId));
    yield* verdicts.freezeCriteria({
      requestId: childId,
      intentRevision: revision,
      criteria: scoped.map((c) => ({
        ...c,
        criterionId: CriterionId.make(`${childId}:${c.criterionId}`),
        requestId: childId,
        intentRevision: revision,
        scopeStepIds: [FactoryStepId.make("build")],
      })),
    });
  }
  const initial = encode(tickets.map(({ id, title }) => ({ id, title, state: "queued" })));
  yield* sql`UPDATE factory_feature_runs SET progress_json=${initial} WHERE feature_id=${featureId} AND generation=${run.generation} AND progress_json='[]'`;
  const view = yield* scheduler.plan({
    featureId,
    projectId,
    requestId,
    workflowName: parent.workflowId,
    tickets,
  });
  const steps: IntegrationStepInput[] = [];
  const progress: Array<FactoryFeatureProgress["tickets"][number]> = [];
  let problem: Notice | null = null;
  for (const ticket of tickets) {
    const child = view.children.find((c) => c.ticketId === ticket.id);
    if (!child) return yield* notice({ code: "plan" });
    const proof = child.runId
      ? yield* proofs.proofOf({ projectId, requestId: child.requestId, runId: child.runId })
      : undefined;
    if (proof?.state === "verified" && proof.runId === child.runId && child.status === "dispatched")
      steps.push({ ticketId: ticket.id, headSha: proof.headSha });
    const wait = child.waitingOn[0];
    const prerequisite = child.lastError?.split("feature-prerequisites:")[1];
    if (prerequisite) {
      const detail = yield* decodeProblem(prerequisite);
      problem = {
        code: "prerequisites",
        tickets: detail.tickets,
        ...(detail.check ? { check: detail.check } : {}),
      };
    }
    progress.push({
      id: ticket.id,
      title: ticket.title,
      ...(wait ? { waitingFor: child.waitingOn.map((w) => w.ticketId) } : {}),
      state:
        proof?.state === "verified"
          ? "verified"
          : child.status === "failed" || proof?.state === "stopped" || proof?.verificationFailed
            ? "failed"
            : proof && proof.state !== "pending"
              ? "proof"
              : wait?.reason === "slot"
                ? "queued"
                : wait?.reason.startsWith("budget")
                  ? "budget"
                  : wait
                    ? ticket.sharedWith.includes(wait.ticketId)
                      ? "shared"
                      : "waiting"
                    : child.status === "ready" || child.lastError
                      ? "unknown"
                      : "building",
    });
  }
  const json = encode(progress);
  yield* sql`UPDATE factory_feature_runs SET progress_json=${json} WHERE feature_id=${featureId} AND generation=${run.generation} AND progress_json<>${json}`;
  yield* notice(problem);
  if (steps.length !== tickets.length) return;
  const repoPath = parent.repoPath;
  const checks = yield* mergeChecks(sql, projectId);
  const inputs = encode({ steps, checks });
  if (run.failed_inputs === inputs) return;
  const overlaps = yield* findChildOverlaps(repoPath, baseSha, steps);
  const integration = yield* integrateFeature({
    featureId: run.active_run_id,
    projectId,
    repoPath,
    baseSha,
    steps,
    contentChecks: checks,
    expectedHead: null,
    prepareOnly: true,
  });
  if (!integration.ok) {
    if (integration.reason === "branch_moved") return yield* notice({ code: "branch" });
    const detail: Notice = {
      ticket: integration.ticketId,
      ...(integration.reason === "content_check_failed"
        ? { code: "check", check: integration.problems[0]!.check }
        : { code: integration.reason === "conflict" ? "conflict" : "base" }),
    };
    return yield* sql`UPDATE factory_feature_runs SET failure=${encode(detail)},failed_inputs=${inputs} WHERE feature_id=${featureId} AND generation=${run.generation}`.pipe(
      Effect.asVoid,
    );
  }
  // A crash after update-ref leaves the exact commit we intended to publish. Never
  // infer ownership from a branch name, or accept a different commit with the same tree.
  const [intent] = yield* sql`UPDATE factory_feature_runs SET intended_head=${integration.head}
    WHERE feature_id=${featureId} AND generation=${run.generation} AND active_run_id=${run.active_run_id}
      AND retired=0 AND ready_head IS NULL AND (intended_head IS NULL OR intended_head=${integration.head}) RETURNING feature_id`;
  if (!intent) return yield* notice({ code: "branch" });
  const published = yield* publishIntegration(repoPath, run.active_run_id, integration, null);
  if (!published.ok) return yield* notice({ code: "branch" });
  // integrateFeature already checked the merged contents at every step. Pin those checks
  // to the actual commits before handing the final head to candidate verification.
  const proof = yield* verifyIntegration(
    integration,
    (head, tree) =>
      runGit(repoPath, ["rev-parse", "--verify", head + "^{tree}"]).pipe(
        Effect.map((commit) =>
          commit.code === 0 && commit.stdout.trim() === tree
            ? { verdict: "passed" as const }
            : { verdict: "blocked" as const, detail: "Integration commit changed." },
        ),
      ),
    new Map(),
  );
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const [current] =
        yield* sql`SELECT 1 FROM factory_feature_runs WHERE feature_id=${featureId} AND generation=${run.generation} AND intended_head=${integration.head} AND retired=0`;
      if (!current) return;
      yield* scheduler.recordIntegration({ featureId, integration, proof });
      if (!proof.verified) return yield* notice({ code: "branch" });
      const [bound] =
        yield* sql`UPDATE factory_execution_correlations SET pr_branch=${integration.branch},base_sha=${baseSha}
      WHERE outer_run_id=${run.active_run_id} AND request_id=${requestId} AND project_id=${projectId} AND status='running'
      AND ((workspace_path IS NULL AND pr_branch IS NULL) OR (pr_branch=${integration.branch} AND base_sha=${baseSha})) AND intent_revision=${parent.intentRevision} RETURNING request_id`;
      if (!bound) return yield* notice({ code: "branch" });
      const hint: Notice = overlaps.length
        ? { code: "overlap", tickets: [...new Set(overlaps.flatMap((o) => o.ticketIds))] }
        : { code: "checking" };
      yield* sql`UPDATE factory_feature_runs SET ready_head=${integration.head},failure=NULL,overlap=${overlaps.length ? encode(hint) : null},notice=${encode(hint)} WHERE feature_id=${featureId} AND retired=0`;
      // Wake only a released retry. An active claimant has cleared last_error.
      yield* sql`UPDATE factory_intake_outbox SET status='pending',claimed_at_ms=NULL
        WHERE project_id=${projectId} AND status='claimed' AND last_error IS NOT NULL
        AND idempotency_key IN (SELECT idempotency_key FROM factory_workflow_starter_runs
          WHERE run_id=${run.active_run_id} AND status='pending' AND error_message=${FEATURE_WAIT})`;
    }),
  );
});

export const reconcileFeatures = Effect.fn("FeatureRuntime.reconcile")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<Run>`SELECT f.*,s.status FROM factory_feature_runs f
    JOIN factory_workflow_starter_runs s ON s.run_id=f.active_run_id
    WHERE (f.retired=0 AND f.restart_key IS NULL) OR EXISTS (SELECT 1 FROM factory_feature_children t WHERE t.feature_id=f.feature_id AND t.status='superseding')`;
  for (const row of rows)
    yield* advance(row).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Feature advance failed", { cause }).pipe(
          Effect.andThen(
            sql`UPDATE factory_feature_runs SET notice='{"code":"plan"}' WHERE feature_id=${row.feature_id}`,
          ),
        ),
      ),
    );
});
