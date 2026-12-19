import {
  CriterionId,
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
  verifyIntegration,
  type IntegrationStepInput,
} from "./FeatureIntegration.ts";
import { FeatureChildProofPort, FeatureScheduler, requestIdOf } from "./FeatureScheduler.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
interface Run {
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
  const notice = (text: string) =>
    sql`UPDATE factory_feature_runs SET notice=${text} WHERE feature_id=${featureId} AND notice IS NOT ${text}`.pipe(
      Effect.asVoid,
    );
  if (
    !parent ||
    parent.outerRunId !== featureId ||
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
  if (run.ready_head) return;
  if (!parent.repoPath || !parent.workflowId)
    return yield* notice("Connect the project repository and workflow.");
  if ((yield* buildsDecision(sql, projectId)) !== null)
    return yield* notice("Ask an owner to turn builds on.");
  if ((yield* readInstalledControlMode(sql)) !== "open")
    return yield* notice("Waiting for an operator to resume Factory.");
  const tickets = yield* decodePlan(run.plan_json);
  const criteria = yield* verdicts.listCriteria(
    FactoryRequestId.make(requestId),
    FactoryIntentRevision.make(parent.intentRevision),
  );
  if (!criteria.length) return yield* notice("Approve checks for these tickets before building.");
  for (const ticket of tickets) {
    const childId = FactoryRequestId.make(requestIdOf(projectId, featureId, ticket.id));
    const revision = FactoryIntentRevision.make(0);
    const scoped = criteria.filter((c) =>
      c.scopeStepIds.some((step) => step === ticket.id || step === "build"),
    );
    if (!scoped.length) return yield* notice("Give each ticket an approved check before building.");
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
  const label = (t: (typeof tickets)[number]) => t.id + " · " + t.title;
  const waiting = (t: (typeof tickets)[number], id: string) =>
    t.sharedWith.includes(id)
      ? `Waiting for ${id} because both tickets edit the same file.`
      : `Waiting for ${id}`;
  const initial = encode(
    tickets.map((t) => ({
      ticket: label(t),
      state: t.dependsOn[0] ? waiting(t, t.dependsOn[0]) : "Queued",
    })),
  );
  yield* sql`UPDATE factory_feature_runs SET progress_json=${initial} WHERE feature_id=${featureId} AND progress_json='[]'`;
  const view = yield* scheduler.plan({
    featureId,
    projectId,
    requestId,
    workflowName: parent.workflowId,
    tickets,
  });
  const steps: IntegrationStepInput[] = [];
  const progress = [];
  for (const ticket of tickets) {
    const child = view.children.find((c) => c.ticketId === ticket.id);
    if (!child) return yield* notice("Review the changed plan before continuing.");
    const proof = child.runId
      ? yield* proofs.proofOf({ projectId, requestId: child.requestId, runId: child.runId })
      : undefined;
    if (proof?.state === "verified" && proof.runId === child.runId && child.status === "dispatched")
      steps.push({ ticketId: ticket.id, headSha: proof.headSha });
    const wait = child.waitingOn[0];
    progress.push({
      ticket: label(ticket),
      state:
        proof?.state === "verified"
          ? "Verified"
          : child.status === "failed" || (proof && proof.state !== "pending")
            ? "Review this ticket and correct its build."
            : wait?.reason.startsWith("budget")
              ? "Ask an owner to check the budget."
              : wait
                ? waiting(ticket, wait.ticketId)
                : child.lastError
                  ? "Check the workflow and worker availability."
                  : "Building and checking",
    });
  }
  const json = encode(progress);
  yield* sql`UPDATE factory_feature_runs SET progress_json=${json},notice=NULL,failed_inputs=NULL WHERE feature_id=${featureId} AND progress_json<>${json}`;
  if (steps.length !== tickets.length) return;
  const repoPath = parent.repoPath;
  const checks = yield* mergeChecks(sql, projectId);
  const inputs = encode({ steps, checks });
  if (run.failed_inputs === inputs) return;
  const overlaps = yield* findChildOverlaps(repoPath, baseSha, steps);
  const [previous] = yield* sql<{
    head_sha: string;
  }>`SELECT head_sha FROM factory_feature_integrations WHERE feature_id=${featureId}`;
  const integration = yield* integrateFeature({
    featureId,
    projectId,
    repoPath,
    baseSha,
    steps,
    contentChecks: checks,
    expectedHead: previous?.head_sha ?? null,
  });
  if (!integration.ok) {
    switch (integration.reason) {
      case "branch_moved":
        return yield* notice("The integration branch moved. Ask an owner to check it.");
      case "conflict":
        return yield* notice(`Resolve the merge conflict in ticket ${integration.ticketId}.`);
      case "not_built_on_base":
        return yield* notice(`Rebuild ticket ${integration.ticketId} on the approved base.`);
      case "content_check_failed":
        const detail = `Fix ticket ${integration.ticketId}. The combined changes failed “${integration.problems[0]?.check}”.`;
        return yield* sql`UPDATE factory_feature_runs SET notice=${detail},failed_inputs=${inputs} WHERE feature_id=${featureId}`.pipe(
          Effect.asVoid,
        );
    }
  }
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
      yield* scheduler.recordIntegration({ featureId, integration, proof });
      if (!proof.verified) return;
      const [bound] =
        yield* sql`UPDATE factory_execution_correlations SET pr_branch=${integration.branch},base_sha=${baseSha}
      WHERE outer_run_id=${featureId} AND request_id=${requestId} AND project_id=${projectId} AND status='running'
      AND workspace_path IS NULL AND pr_branch IS NULL AND intent_revision=${parent.intentRevision} RETURNING request_id`;
      if (!bound) return;
      const hint = overlaps.length
        ? `Shared files in ${overlaps.map((o) => o.ticketIds.join(" and ")).join(", ")}. Review the combined build.`
        : "Checking the combined build before review.";
      yield* sql`UPDATE factory_feature_runs SET ready_head=${integration.head},notice=${hint} WHERE feature_id=${featureId} AND retired=0`;
      // Wake only a released retry. An active claimant has cleared last_error.
      yield* sql`UPDATE factory_intake_outbox SET status='pending',claimed_at_ms=NULL
        WHERE project_id=${projectId} AND status='claimed' AND last_error IS NOT NULL
        AND idempotency_key IN (SELECT idempotency_key FROM factory_workflow_starter_runs
          WHERE run_id=${featureId} AND status='pending' AND error_message=${FEATURE_WAIT})`;
    }),
  );
});

export const reconcileFeatures = Effect.fn("FeatureRuntime.reconcile")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<Run>`SELECT f.*,s.status FROM factory_feature_runs f
    JOIN factory_workflow_starter_runs s ON s.run_id=f.feature_id
    WHERE f.retired=0 OR EXISTS (SELECT 1 FROM factory_feature_children t WHERE t.feature_id=f.feature_id AND t.status='superseding')`;
  for (const row of rows)
    yield* advance(row).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Feature advance failed", { cause }).pipe(
          Effect.andThen(
            sql`UPDATE factory_feature_runs SET notice='Check the approved plan, repository and verifier settings.' WHERE feature_id=${row.feature_id}`,
          ),
        ),
      ),
    );
});
