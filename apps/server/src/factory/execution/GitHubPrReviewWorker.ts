import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision, FactoryRequestId } from "@t3tools/contracts/factory";
import { chatReleaseDecisionId } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { recordAcceptedReviewCorrections } from "../improvement/lessons/ReviewCorrections.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { isRequestSettled } from "../collaboration/RequestSettled.ts";
import { ExecutionLedgerStore, type ExecutionCorrelationRecord } from "./ExecutionLedgerStore.ts";
import { chatTargetChanged, type ExecutionRpcOptions } from "./ExecutionRpc.ts";
import {
  GitHubPrDeliveryError,
  GitHubPrDeliveryService,
  watchedPrStatuses,
} from "./GitHubPrDeliveryService.ts";
import { resolveServerProjectWorkspaceBinding } from "./ProjectWorkspaceBinding.ts";

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export const makePrReviewScan = Effect.fn("GitHubPrReviewWorker.make")(function* (
  resolveWorkspace?: ExecutionRpcOptions["resolveProjectWorkspace"],
) {
  const sql = yield* SqlClient.SqlClient;
  const roles = yield* ProjectRolePort;
  const ledger = yield* ExecutionLedgerStore;
  const delivery = yield* GitHubPrDeliveryService;
  // Observe only claims present at startup. Clock skew can put a previous process's
  // last write ahead of this process, and live writes can still be awaiting a reply.
  const recoverable = sql`status='remote_unknown_parked'
    AND ((pending_delivery='create' AND pr_number IS NULL AND pr_url IS NULL)
      OR (pending_delivery='merge' AND pr_number IS NOT NULL
        AND pending_merge_method IN ('merge','squash') AND pending_merge_base_sha IS NOT NULL)
      OR (pending_delivery IS NULL AND pr_number IS NOT NULL AND pr_url IS NOT NULL
        AND repair_head_sha=pr_head_sha AND pending_merge_method IS NULL AND pending_merge_base_sha IS NULL))`;
  // Settings sync can advance the row clock without changing the pending write. A correction
  // retains the old PR head, so also pin the candidate present at startup.
  const claimKey = sql`json_array(pending_delivery, pending_merge_method, pending_merge_base_sha,
    project_id, request_id, pm_actor_id, intent_revision, interpreted_run_id, repo, base_branch,
    pr_host, pr_number, pr_url, pr_branch, pr_head_sha, pr_decision_id, repair_head_sha)`;
  const claims = yield* sql<{
    correlation_id: string;
    identity: string;
    candidate_id: string | null;
  }>`
    SELECT correlation_id, ${claimKey} AS identity,
      (SELECT candidate_id FROM factory_candidate_manifests
        WHERE correlation_id=factory_execution_correlations.correlation_id
        ORDER BY created_at_ms DESC, candidate_id DESC LIMIT 1) AS candidate_id
    FROM factory_execution_correlations
    WHERE ${recoverable} AND pm_thread_id=request_id AND pm_actor_id IS NOT NULL
      AND pr_decision_id IS NOT NULL AND merge_commit_sha IS NULL
  `.pipe(
    // Once the server accepts new writes we can no longer recreate the startup snapshot.
    Effect.retry({ times: 1, while: (error) => error.isRetryable }),
    Effect.catch(() =>
      Effect.logWarning("factory.execution.pr-recovery-scan-failed").pipe(Effect.as([])),
    ),
  );
  const startup = new Map(claims.map((row) => [row.correlation_id, row]));
  const startupIds = encodeIds([...startup.keys()]);
  const resolve =
    resolveWorkspace ??
    ((id: string) => resolveServerProjectWorkspaceBinding(id, Option.some(sql)));
  let after = "";

  const review = Effect.fn("GitHubPrReviewWorker.review")(function* (correlationId: string) {
    const saved = Option.getOrNull(yield* ledger.getCorrelationById(correlationId));
    if (
      !saved?.pmActorId ||
      saved.pmThreadId !== saved.requestId ||
      !saved.repo ||
      !saved.baseBranch ||
      !saved.prDecisionId ||
      !saved.prHeadSha ||
      (!saved.prNumber && saved.pendingDelivery !== "create")
    )
      return;
    const claim = saved.status === "remote_unknown_parked" ? startup.get(correlationId) : undefined;
    if (saved.status === "remote_unknown_parked") {
      if (!claim) return;
      const [prior] = yield* sql`SELECT 1 FROM factory_execution_correlations
        WHERE correlation_id=${correlationId} AND ${recoverable}
          AND updated_at_ms=${saved.updatedAtMs} AND ${claimKey}=${claim.identity}`;
      if (!prior) return;
    }
    const { repo, baseBranch } = saved;
    const actorId = SteeringAuthorId.make(saved.pmActorId);
    const correcting = saved.status === "remote_unknown_parked" && !saved.pendingDelivery;
    const denied = new GitHubPrDeliveryError({
      reason: "eligibility_failed",
      message:
        "Delivery access or target changed. Refresh the request and check your project role.",
    });
    const checkAccess = Effect.fn("GitHubPrReviewWorker.checkAccess")(function* (
      current: ExecutionCorrelationRecord,
      write?: "open_pr",
    ) {
      const recovering =
        saved.status === "remote_unknown_parked" &&
        current.status === saved.status &&
        current.updatedAtMs === saved.updatedAtMs &&
        (current.pendingDelivery === "create"
          ? current.prNumber === null && current.prUrl === null
          : current.pendingDelivery === "merge"
            ? !!current.pendingMergeMethod &&
              !!current.pendingMergeBaseSha &&
              current.pendingMergeBaseSha === saved.pendingMergeBaseSha
            : correcting &&
              !current.pendingMergeMethod &&
              !current.pendingMergeBaseSha &&
              current.prHeadSha === saved.prHeadSha &&
              current.repairHeadSha === saved.prHeadSha &&
              current.prDecisionId === saved.prDecisionId &&
              current.prNumber === saved.prNumber &&
              current.prUrl === saved.prUrl);
      if (
        write ||
        current.pmActorId !== actorId ||
        current.pmThreadId !== saved.pmThreadId ||
        current.projectId !== saved.projectId ||
        current.requestId !== saved.requestId ||
        current.mergeCommitSha ||
        current.pendingDelivery !== saved.pendingDelivery ||
        (current.pendingDelivery || correcting
          ? !recovering
          : !watchedPrStatuses.includes(current.status)) ||
        current.repo !== repo ||
        current.baseBranch !== baseBranch ||
        chatTargetChanged(current, yield* resolve(current.projectId), repo, baseBranch)
      )
        return yield* denied;
      for (const action of ["approve", "open_pr"] as const) {
        if (
          (yield* roles
            .canAccessProject({ actorId, projectId: ProjectId.make(current.projectId), action })
            .pipe(Effect.mapError(() => denied))) &&
          (yield* roles
            .canAccessRequest(actorId, FactoryRequestId.make(current.requestId), action)
            .pipe(Effect.mapError(() => denied)))
        )
          return;
      }
      return yield* denied;
    });
    yield* checkAccess(saved);
    const manifest = Option.getOrNull(yield* ledger.getLatestCandidateManifest(correlationId));
    if (
      !manifest ||
      manifest.branchName !== saved.prBranch ||
      (claim && manifest.candidateId !== claim.candidate_id)
    )
      return;
    // A correction retains the previous PR receipt until the approved replacement is observed.
    if (
      correcting
        ? manifest.headSha === saved.prHeadSha || manifest.runId !== saved.interpretedRunId
        : manifest.headSha !== saved.prHeadSha
    )
      return;
    yield* delivery.checkPr({
      correlationId,
      repo,
      baseBranch,
      checkAccess,
      viewerActorId: actorId,
      title: "",
      summary: "",
      decisionId: SteeringDecisionId.make(
        correcting ? chatReleaseDecisionId(manifest.runId) : saved.prDecisionId,
      ),
      expectedPrNumber: saved.prNumber,
      automatic: true,
      expectedIntentRevision: FactoryIntentRevision.make(saved.intentRevision),
      expectedHeadSha: manifest.headSha,
      expectedBuildId: manifest.buildId,
    });
    // Accepted after reviewers asked for changes: a lesson candidate. Never holds up delivery.
    yield* recordAcceptedReviewCorrections({
      correlationId,
      projectId: ProjectId.make(saved.projectId),
      requestId: saved.requestId,
      intentRevision: saved.intentRevision,
      headSha: manifest.headSha,
      runId: manifest.runId,
    }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.catchCause((cause) =>
        Effect.logWarning("factory.lessons.review-correction-unrecorded", { correlationId, cause }),
      ),
    );
  });

  return Effect.gen(function* () {
    const rows = yield* sql<{ correlation_id: string; request_id: string; status: string }>`
      SELECT correlation_id, request_id, status FROM factory_execution_correlations
      WHERE ((status IN ${sql.in(watchedPrStatuses)} AND pending_delivery IS NULL AND pr_number IS NOT NULL)
          OR (${recoverable} AND correlation_id IN (SELECT value FROM json_each(${startupIds}))))
        AND pm_thread_id=request_id AND pm_actor_id IS NOT NULL
        AND pr_decision_id IS NOT NULL
        AND merge_commit_sha IS NULL
      ORDER BY correlation_id <= ${after}, correlation_id LIMIT 5`;
    for (const row of rows) {
      after = row.correlation_id;
      // A settled request's PR stays as it is: no review, repair or merge until it is reopened.
      // A write GitHub may already have received is still confirmed.
      if (row.status !== "remote_unknown_parked" && (yield* isRequestSettled(sql, row.request_id)))
        continue;
      // Pending checks and review feedback are reported as errors after saving their hold.
      yield* review(after).pipe(
        Effect.catchIf(
          (error) => error._tag === "GitHubPrDeliveryError" && error.reason !== "ledger_error",
          () => Effect.void,
        ),
        Effect.catchCause(() =>
          Effect.logWarning("factory.execution.pr-review-failed", { correlationId: after }),
        ),
      );
    }
  }).pipe(Effect.catchCause(() => Effect.logWarning("factory.execution.pr-review-scan-failed")));
});
