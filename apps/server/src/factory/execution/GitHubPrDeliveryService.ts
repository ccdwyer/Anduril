import {
  CHAT_RELEASE_STEP_ID,
  chatReleaseDecisionId,
  type DecisionRecordView,
  decisionGateRole,
  FactoryExecutionReviewRequirementRefusal,
  type FactoryIntentRevision,
  FactoryRequestId,
  isReleaseGateRole,
  type SteeringAuthorId,
  type SteeringDecisionId,
} from "@t3tools/contracts";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  checkCandidateProof,
  hasLostProof,
  LOST_PROOF_DETAIL,
} from "../evidence/checkCandidateProof.ts";
import { mobileCoverage } from "../evidence/mobileCoverage.ts";
import { ArtifactStorePort } from "../b2/ports/ArtifactStorePort.ts";
import { DecisionReadPort } from "../b2/ports/DecisionReadPort.ts";
import { VerdictPort } from "../b2/ports/VerdictPort.ts";
import { isRequestSettled } from "../collaboration/RequestSettled.ts";
import { FeatureApprovalGate, featureDeliveryHold } from "../features/FeatureScheduler.ts";
import { ReadOnlyRecoveryGuardPort } from "../e/ports/ReadOnlyRecoveryGuardPort.ts";
import {
  ExecutionLedgerStore,
  isExecutionStopped,
  type CandidateManifestRecord,
  type ExecutionCorrelationRecord,
  type ExecutionMergeMethod,
  type ReviewRequirement,
  type UpdateCorrelationPatch,
} from "./ExecutionLedgerStore.ts";

export type { ReviewRequirement };

interface LandedHistory {
  readonly landedBaseSha?: string | null;
  readonly landedTreeSha?: string | null;
}

export interface RemotePullRequestView extends LandedHistory {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly state: "open" | "closed" | "merged";
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly headSha: string;
  readonly body: string;
  readonly mergeCommitSha?: string | null;
  readonly mergeMethod?: ExecutionMergeMethod | null;
  /** The pending merge base the transport proved this landing builds on, when the base moved. */
  readonly landedAfterBaseSha?: string | null;
}

export interface RemoteMergeResult extends LandedHistory {
  readonly merged: boolean;
  readonly mergeCommitSha: string;
  readonly mergeMethod: ExecutionMergeMethod;
}

export class GitHubPrTransportError extends Schema.TaggedError<GitHubPrTransportError>()(
  "GitHubPrTransportError",
  {
    reason: Schema.Literals([
      "push_failed",
      "create_failed",
      "merge_failed",
      "merge_blocked",
      "pr_pending_review",
      "pr_pending_checks",
      "pr_closed",
      "pr_conflict",
      "eligibility_changed",
      "readback_failed",
      "ambiguous_readback",
      "rate_limited",
    ]),
    message: Schema.String,
    feedback: Schema.optional(Schema.Literals(["changes_requested", "ci_failed"])),
  },
) {}

export const watchedPrStatuses = [
  "pr_opened",
  "pr_closed",
  "pr_pending_checks",
  "pr_pending_review",
  "pr_blocked",
  "pr_conflict",
];

export interface PrReviewTarget {
  readonly repo: string;
  readonly prNumber: number;
  readonly expectedHeadSha: string;
  readonly expectedBaseBranch: string;
  readonly expectedHeadBranch: string;
  readonly requestMarker: string;
  /** Approvals the base branch required when the PR opened; the head needs that many. */
  readonly requiredApprovals?: number;
}

/** Whether GitHub may still land an open PR: queued, set to auto-merge, or already moved on. */
export type MergeActivity =
  | { readonly status: "idle" }
  | { readonly status: "active"; readonly detail: string };

/**
 * Pluggable GitHub PR transport port.
 * Wave 2 wires `GitManager` + `ThreadPullRequestService` / `gh`; unit tests inject fake or local remotes.
 * NEVER supports `--no-verify` direct local merge: merges always go through the provider merge API.
 */
export class GitHubPrTransportPort extends Context.Service<
  GitHubPrTransportPort,
  {
    readonly pushBranch: (input: {
      /** Run after resolving and validating the remote, immediately before git push. */
      readonly beforePush: () => Effect.Effect<
        void,
        GitHubPrTransportError | GitHubPrDeliveryError
      >;
      readonly repo: string;
      readonly workspacePath: string;
      readonly branchName: string;
      readonly headSha: string;
      readonly expectedPreviousHeadSha?: string;
    }) => Effect.Effect<
      { readonly pushed: true; readonly confirmHead?: Effect.Effect<void, GitHubPrTransportError> },
      GitHubPrTransportError | GitHubPrDeliveryError
    >;
    /** MUST return BOTH open and closed/merged PRs matching repo/base/head/marker. */
    readonly findPullRequests: (input: {
      readonly expectedMergeBaseSha?: string;
      /** The method Factory dispatched. Without it a merged PR is checked as a two-parent merge. */
      readonly expectedMergeMethod?: "merge" | "squash";
      /** Candidate checkout used to compare a squash landing with the tree the PR produces. */
      readonly workspacePath?: string;
      readonly repo: string;
      readonly baseBranch: string;
      readonly headBranch: string;
      readonly requestMarker: string;
    }) => Effect.Effect<ReadonlyArray<RemotePullRequestView>, GitHubPrTransportError>;
    readonly createPullRequest: (input: {
      readonly repo: string;
      readonly baseBranch: string;
      readonly headBranch: string;
      readonly title: string;
      readonly body: string;
    }) => Effect.Effect<RemotePullRequestView, GitHubPrTransportError>;
    readonly checkPullRequest?: (
      input: PrReviewTarget & {
        /** The base the change was verified on; the check holds while the base branch no longer contains it. */
        readonly verifiedBaseSha?: string;
      },
    ) => Effect.Effect<void, GitHubPrTransportError>;
    /** The approvals GitHub requires before a PR into this branch can merge. */
    readonly readReviewRequirement?: (input: {
      readonly repo: string;
      readonly baseBranch: string;
    }) => Effect.Effect<ReviewRequirement, GitHubPrTransportError>;
    /** "idle" only when the PR is open on the expected head and nothing can still merge it. */
    readonly readMergeActivity?: (
      input: PrReviewTarget,
    ) => Effect.Effect<MergeActivity, GitHubPrTransportError>;
    readonly mergePullRequest: (
      input: PrReviewTarget & {
        readonly mergeMethod: ExecutionMergeMethod;
        /** The base the change was verified on; the merge refuses once the base branch no longer contains it. */
        readonly verifiedBaseSha?: string;
        /** Confirm remote readiness after local checks, before recording a pending merge. */
        readonly beforeMerge?: (
          baseSha?: string,
          confirmReady?: Effect.Effect<void, GitHubPrTransportError>,
        ) => Effect.Effect<void, GitHubPrTransportError | GitHubPrDeliveryError>;
        readonly commitTitle?: string;
        readonly commitMessage?: string;
      },
    ) => Effect.Effect<RemoteMergeResult, GitHubPrTransportError | GitHubPrDeliveryError>;
  }
>()("t3/factory/execution/GitHubPrDeliveryService/GitHubPrTransportPort") {}

/** Git can expand origin into several push URLs. Every push must have one bound target. */
export function matchesFactoryPushTarget(repo: string, urls: string, defaultHost: string) {
  const targets = urls.trim().split(/\r?\n/);
  if (targets.length !== 1) return false;
  const remote = parseGitRemoteRepository(targets[0]!);
  if (!remote) return false;
  const parts = repo.trim().toLowerCase().split("/");
  const host = parts.length === 3 ? parts.shift() : defaultHost.toLowerCase();
  return parts.length === 2 && remote.host === host && remote.path === parts.join("/");
}

export const resolveRepository = Effect.fn("GitHubPrDeliveryService.resolveRepository")(function* (
  repo: string,
) {
  const host = yield* Config.String("GH_HOST").pipe(Config.withDefault("github.com"));
  const repository = (
    repo.split("/").length === 2 ? `${host || "github.com"}/${repo}` : repo
  ).toLowerCase();
  const matchesTarget = (pr: Pick<RemotePullRequestView, "prNumber" | "prUrl">) =>
    Number.isSafeInteger(pr.prNumber) &&
    pr.prNumber > 0 &&
    pr.prUrl.toLowerCase() === `https://${repository}/pull/${pr.prNumber}`;
  return { prHost: repository.split("/")[0]!, matchesTarget };
});

export const resolvePrTarget = (repo: string) =>
  resolveRepository(repo).pipe(Effect.map(({ matchesTarget }) => matchesTarget));

/** Only a confirmed, reviewed and green GitHub head can cross the live merge boundary. */
export const gitHubMergeHold = (
  snapshot: unknown,
  expected: Pick<
    Parameters<GitHubPrTransportPort["Service"]["mergePullRequest"]>[0],
    | "expectedBaseBranch"
    | "expectedHeadBranch"
    | "expectedHeadSha"
    | "requestMarker"
    | "requiredApprovals"
  >,
  withdrawals: readonly { readonly login: string | null; readonly requestsChanges: boolean }[] = [],
): {
  readonly message: string;
  readonly reason?: "merge_blocked" | "pr_conflict" | "pr_pending_review" | "pr_pending_checks";
  readonly feedback?: "changes_requested" | "ci_failed";
} | null => {
  if (!snapshot || typeof snapshot !== "object") return { message: "missing PR snapshot" };
  const pr = snapshot as Record<string, unknown>;
  if (
    pr.state !== "OPEN" ||
    pr.isDraft !== false ||
    pr.isCrossRepository !== false ||
    pr.headRefOid !== expected.expectedHeadSha ||
    pr.baseRefName !== expected.expectedBaseBranch ||
    pr.headRefName !== expected.expectedHeadBranch ||
    typeof pr.body !== "string" ||
    !pr.body.includes(expected.requestMarker)
  ) {
    return { message: "PR is not open and ready on the verified head and base" };
  }
  if (pr.mergeStateStatus === "DIRTY") {
    return {
      reason: "pr_conflict",
      message: "Resolve conflicts on this PR and verify the replacement build",
    };
  }
  // The review history can still contain an approval the same reviewer has withdrawn.
  const approvers = new Set<string | null>();
  for (const review of Array.isArray(pr.reviews) ? pr.reviews : []) {
    if (!review || typeof review !== "object") continue;
    const { state, commit, author } = review as Record<string, unknown>;
    const login =
      author && typeof author === "object" && "login" in author && typeof author.login === "string"
        ? author.login.toLowerCase()
        : null;
    if (
      state === "APPROVED" &&
      !!commit &&
      typeof commit === "object" &&
      "oid" in commit &&
      commit.oid === expected.expectedHeadSha &&
      // A missing reviewer identity cannot establish that a withdrawal was someone else's.
      !withdrawals.some((review) => !login || !review.login || review.login === login)
    )
      approvers.add(login);
  }
  // Reviews without an author can show one approval but never a second distinct reviewer.
  const approvals = approvers.size - Number(approvers.has(null) && approvers.size > 1);
  const required = Math.max(1, expected.requiredApprovals ?? 1);
  const approved = pr.reviewDecision === "APPROVED" && approvals >= required;
  // The overall verdict can survive a new push. Only feedback on this head can start a repair.
  if (!approved && withdrawals.some((review) => review.requestsChanges)) {
    return { message: "changes requested by reviewers", feedback: "changes_requested" };
  }
  if (
    Array.isArray(pr.statusCheckRollup) &&
    pr.statusCheckRollup.some((item: unknown) => {
      if (!item || typeof item !== "object") return false;
      const check = item as Record<string, unknown>;
      return check.__typename === "StatusContext"
        ? check.state === "FAILURE" || check.state === "ERROR"
        : check.__typename === "CheckRun" &&
            check.status === "COMPLETED" &&
            (check.conclusion === "FAILURE" || check.conclusion === "TIMED_OUT");
    })
  ) {
    return { message: "CI failed", feedback: "ci_failed" };
  }
  if (!approved)
    return {
      reason: "pr_pending_review",
      message:
        required > 1
          ? `waiting for ${required} approving reviews on the verified head (${Math.min(approvals, required)} so far)`
          : "waiting for approving review on the verified head",
    };
  if (
    Array.isArray(pr.statusCheckRollup) &&
    pr.statusCheckRollup.some((item: unknown) => {
      if (!item || typeof item !== "object") return false;
      const check = item as Record<string, unknown>;
      return (
        (check.__typename === "StatusContext" && check.state === "PENDING") ||
        (check.__typename === "CheckRun" &&
          typeof check.status === "string" &&
          ["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED"].includes(check.status))
      );
    })
  )
    return { reason: "pr_pending_checks", message: "waiting for CI to finish" };
  if (pr.mergeStateStatus === "BLOCKED") {
    return {
      message: "GitHub blocked the merge. Check the branch rules and required checks",
      reason: "merge_blocked",
    };
  }
  if (!Array.isArray(pr.statusCheckRollup)) return { message: "unknown CI result" };
  if (pr.statusCheckRollup.length === 0) {
    return { reason: "pr_pending_checks", message: "no CI checks reported yet" };
  }
  if (pr.mergeStateStatus !== "CLEAN") return { message: "mergeability is not clean" };
  let hasSuccessfulCheck = false;
  for (const item of pr.statusCheckRollup) {
    if (!item || typeof item !== "object") return { message: "unknown CI result" };
    const check = item as Record<string, unknown>;
    if (check.__typename === "StatusContext" && check.state === "SUCCESS") {
      hasSuccessfulCheck = true;
    } else if (
      check.__typename === "CheckRun" &&
      check.status === "COMPLETED" &&
      check.conclusion === "SUCCESS"
    ) {
      hasSuccessfulCheck = true;
    } else if (
      check.__typename !== "CheckRun" ||
      check.status !== "COMPLETED" ||
      (check.conclusion !== "NEUTRAL" && check.conclusion !== "SKIPPED")
    ) {
      return { message: "CI is pending, failed or unknown" };
    }
  }
  return hasSuccessfulCheck ? null : { message: "no successful CI checks" };
};

export class GitHubPrDeliveryError extends Schema.TaggedError<GitHubPrDeliveryError>()(
  "GitHubPrDeliveryError",
  {
    reason: Schema.Literals([
      "not_found",
      "eligibility_failed",
      "closed_pr_conflict",
      "remote_unknown_parked",
      "transport_error",
      "ledger_error",
    ]),
    message: Schema.String,
    blockingReasons: Schema.optional(Schema.Array(Schema.String)),
    /** The branch now requires fewer approvals than when the PR opened, or cannot say. */
    reviewRequirement: Schema.optional(FactoryExecutionReviewRequirementRefusal),
  },
) {}

export interface DeliverMergedPrInput {
  /** RPC sessions can lose project or request access while waiting for GitHub. */
  readonly checkAccess?: (
    correlation: ExecutionCorrelationRecord,
    effect?: "open_pr",
  ) => Effect.Effect<void, GitHubPrDeliveryError>;
  readonly correlationId: string;
  readonly repo: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly summary: string;
  readonly decisionId: SteeringDecisionId;
  readonly viewerActorId: SteeringAuthorId;
  readonly expectedHeadSha: string;
  readonly expectedBuildId: string;
  readonly expectedIntentRevision: FactoryIntentRevision;
  readonly mergeMethod?: ExecutionMergeMethod;
  readonly disallowExceptions?: boolean;
  readonly nowMs?: number;
}

export interface DeliverMergedPrResult {
  readonly correlationId: string;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly prBranch: string;
  readonly headSha: string;
  readonly mergeCommitSha: string;
  readonly mergeMethod: ExecutionMergeMethod;
  readonly adoptedExistingPr: boolean;
  readonly alreadyMerged: boolean;
  readonly body: string;
}

export const candidateMatchesExecution = (
  manifest: CandidateManifestRecord,
  correlation: ExecutionCorrelationRecord,
) =>
  manifest.status === "committed" &&
  manifest.correlationId === correlation.correlationId &&
  manifest.projectId === correlation.projectId &&
  manifest.requestId === correlation.requestId &&
  (correlation.interpretedRunId === null || manifest.runId === correlation.interpretedRunId) &&
  (correlation.baseSha === null || manifest.baseSha === correlation.baseSha) &&
  (correlation.workspacePath === null || manifest.workspacePath === correlation.workspacePath) &&
  (correlation.prBranch === null || manifest.branchName === correlation.prBranch);

export interface EligibilityCheckResult {
  readonly eligible: boolean;
  readonly correlation: ExecutionCorrelationRecord;
  readonly manifest: CandidateManifestRecord;
  readonly artifactCount: number;
  readonly executedCriteriaCount: number;
  readonly waivedCriteriaCount: number;
  readonly blockingReasons: ReadonlyArray<string>;
}

export class GitHubPrDeliveryService extends Context.Service<
  GitHubPrDeliveryService,
  {
    readonly verifyDeliveryEligibility: (input: {
      readonly correlationId: string;
      readonly decisionId: SteeringDecisionId;
      readonly viewerActorId: SteeringAuthorId;
      readonly expectedHeadSha: string;
      readonly expectedBuildId: string;
      readonly expectedIntentRevision: FactoryIntentRevision;
      readonly disallowExceptions?: boolean;
    }) => Effect.Effect<EligibilityCheckResult, GitHubPrDeliveryError>;
    readonly checkPr: (
      input: DeliverMergedPrInput & { readonly expectedPrNumber: number | null },
    ) => Effect.Effect<ExecutionCorrelationRecord, GitHubPrDeliveryError>;
    readonly openPr: (
      input: DeliverMergedPrInput,
    ) => Effect.Effect<ExecutionCorrelationRecord, GitHubPrDeliveryError>;
    readonly deliverMergedPr: (
      input: DeliverMergedPrInput,
    ) => Effect.Effect<DeliverMergedPrResult, GitHubPrDeliveryError>;
  }
>()("t3/factory/execution/GitHubPrDeliveryService") {}

/** What a person sees when a GitHub write may or may not have happened. */
const unconfirmedOutcome = {
  createPullRequest:
    "GitHub did not confirm whether the pull request was opened. Check the pull request before opening it again.",
  mergePullRequest:
    "GitHub did not confirm whether the pull request merged. Check the pull request before retrying delivery.",
  checkPullRequest:
    "GitHub did not confirm the state of the pull request. Check the pull request again before retrying delivery.",
  findPullRequests:
    "GitHub did not confirm which pull requests are open for this branch. Check the pull request before retrying delivery.",
  pushBranch:
    "GitHub did not confirm the branch update. Check the pull request before retrying delivery.",
  confirmPublishedHead:
    "GitHub did not confirm the published branch. Check the pull request before retrying delivery.",
} as const;

const CLOSING_KEYWORD_RE = /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b/gi;
const GITHUB_MENTION_RE = /(?<![A-Za-z0-9_])@(?=[A-Za-z0-9])/g;

/** Defuses GitHub closing keywords and @mentions in untrusted model text (DC `open_pr.py`). */
export const sanitizeUntrustedPrText = (raw: string): string =>
  raw
    .replace(/\r\n?/g, "\n")
    .replace(CLOSING_KEYWORD_RE, (match) => `${match.slice(0, 2)}\u200b${match.slice(2)}`)
    .replace(GITHUB_MENTION_RE, "@\u200b");

const buildRequestMarker = (correlationId: string, requestId: string): string =>
  `<!-- factory-request-marker:${correlationId}:${requestId} -->`;

/** Renders PR body with verifiable provenance, YOLO/YEET mode disclosure, and cleared sensitive paths. */
const renderFactoryPrBody = (input: {
  readonly correlation: ExecutionCorrelationRecord;
  readonly manifest: CandidateManifestRecord;
  readonly summary: string;
  readonly decisionId: string;
  readonly executedCriteriaCount: number;
  readonly waivedCriteriaCount: number;
  readonly artifactCount: number;
  readonly requestMarker: string;
}): string => {
  const lines: Array<string> = [
    "## Summary",
    sanitizeUntrustedPrText(input.summary.trim() || "Factory verified change."),
    "",
    "## Verification & Provenance at PR Creation",
    `- Correlation ID: \`${input.correlation.correlationId}\``,
    `- Request ID: \`${input.correlation.requestId}\``,
    `- Head SHA: \`${input.manifest.headSha}\``,
    `- Build ID: \`${input.manifest.buildId}\``,
    `- Intent Revision: \`${input.correlation.intentRevision}\``,
    `- Approval Decision: \`${input.decisionId}\``,
    `- Executed Criteria: ${input.executedCriteriaCount - input.waivedCriteriaCount} passed, ${input.waivedCriteriaCount} waived (0 failed, 0 blocked)`,
    `- Verified Evidence Artifacts: ${input.artifactCount}`,
  ];

  if (input.correlation.yoloBuilt || input.correlation.yeetBuilt) {
    lines.push("", "## YOLO / YEET Mode Provenance");
    if (input.correlation.yoloBuilt) {
      lines.push(
        "- **YOLO mode**: Built in YOLO mode (Factory answered technical questions itself).",
      );
    }
    if (input.correlation.yeetBuilt) {
      lines.push(
        "- **YEET mode**: Built in YEET mode (Factory answered product questions itself).",
      );
    }
  }

  if (input.manifest.sensitivePaths.length > 0 || input.manifest.sensitiveClearedBy === "yolo") {
    lines.push("", "## Sensitive Paths");
    if (input.manifest.sensitiveClearedBy === "yolo") {
      lines.push(
        "- Sensitive code clearance: **YOLO mode** cleared sensitive paths in place of an engineer's review.",
      );
    } else if (input.manifest.sensitiveClearedBy === "engineer") {
      lines.push(
        "- Sensitive code clearance: An engineer cleared these sensitive paths before verification.",
      );
    }
    for (const p of input.manifest.sensitivePaths) {
      lines.push(`- \`${p}\``);
    }
  }

  lines.push("", input.requestMarker);
  return lines.join("\n");
};

/** Shown as is when a project owner settled the request while its PR was open. */
export const SETTLED_DELIVERY =
  "This request was settled, so Factory will not merge, repair or update its pull request. The pull request stays as it is. A project owner can reopen the request to continue.";

const make = Effect.gen(function* () {
  const ledger = yield* ExecutionLedgerStore;
  // Absent in hosts without the collaboration store, where nothing can be settled.
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  const recovery = yield* ReadOnlyRecoveryGuardPort;
  const decisions = yield* DecisionReadPort;
  const verdicts = yield* VerdictPort;
  const artifacts = yield* ArtifactStorePort;
  const transport = yield* GitHubPrTransportPort;
  const constructedFeatureGate = yield* Effect.serviceOption(FeatureApprovalGate);

  const verifyDeliveryEligibility = Effect.fn("GitHubPrDeliveryService.verifyDeliveryEligibility")(
    function* (
      input: Parameters<GitHubPrDeliveryService["Service"]["verifyDeliveryEligibility"]>[0],
      checkAccess?: DeliverMergedPrInput["checkAccess"],
    ) {
      const corrOpt = yield* ledger.getCorrelationById(input.correlationId).pipe(
        Effect.mapError(
          (err) =>
            new GitHubPrDeliveryError({
              reason: "ledger_error",
              message: `Failed loading correlation ${input.correlationId}: ${err.message}`,
            }),
        ),
      );
      if (Option.isNone(corrOpt)) {
        return yield* new GitHubPrDeliveryError({
          reason: "not_found",
          message: `Execution correlation ${input.correlationId} not found.`,
        });
      }
      const correlation = corrOpt.value;

      const manifestOpt = yield* ledger.getLatestCandidateManifest(input.correlationId).pipe(
        Effect.mapError(
          (err) =>
            new GitHubPrDeliveryError({
              reason: "ledger_error",
              message: `Failed loading candidate manifest for ${input.correlationId}: ${err.message}`,
            }),
        ),
      );
      if (Option.isNone(manifestOpt)) {
        return yield* new GitHubPrDeliveryError({
          reason: "eligibility_failed",
          message: `No committed candidate manifest exists for correlation ${input.correlationId}.`,
          blockingReasons: ["missing_candidate_manifest"],
        });
      }
      const manifest = manifestOpt.value;
      const blockingReasons: Array<string> = [];
      if (isExecutionStopped(correlation.status)) {
        blockingReasons.push("workflow_stopped:" + correlation.status);
      }

      // 1. Exact (headSha, buildId, intentRevision) tuple match
      if (manifest.headSha !== input.expectedHeadSha) {
        blockingReasons.push(
          `head_sha_mismatch: manifest=${manifest.headSha}, expected=${input.expectedHeadSha}`,
        );
      }
      if (manifest.buildId !== input.expectedBuildId) {
        blockingReasons.push(
          `build_id_mismatch: manifest=${manifest.buildId}, expected=${input.expectedBuildId}`,
        );
      }
      if (correlation.intentRevision !== input.expectedIntentRevision) {
        blockingReasons.push(
          `intent_revision_mismatch: correlation=${correlation.intentRevision}, expected=${input.expectedIntentRevision}`,
        );
      }

      // The request and run must agree even for incident intake without a PM thread.
      if (
        correlation.correlationId !== input.correlationId ||
        !candidateMatchesExecution(manifest, correlation)
      ) {
        blockingReasons.push("candidate_identity_mismatch");
      }
      // Every path ships only this candidate's verified job. Proof reads alone accept stale passes.
      const job = yield* ledger
        .getCandidateVerification(manifest.candidateId)
        .pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryError({ reason: "eligibility_failed", message: err.message }),
          ),
        );
      if (job?.status !== "verified" || job.intentRevision !== correlation.intentRevision) {
        blockingReasons.push("unverified_candidate");
      }
      const blockedDetail =
        job?.status === "blocked" && job.detail === "missing_frozen_criteria"
          ? "This request has no acceptance criteria, so its candidate cannot be verified or shipped as it stands."
          : null;
      if (
        correlation.pmThreadId &&
        (correlation.interpretedRunId === null ||
          input.decisionId !== chatReleaseDecisionId(manifest.runId))
      ) {
        blockingReasons.push("unverified_or_superseded_release");
      }

      const details = blockedDetail ? [blockedDetail] : [];
      const readDecision = (decisionId: SteeringDecisionId) =>
        decisions.getDecision(decisionId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryError({
                reason: "eligibility_failed",
                message: `Failed loading decision ${decisionId}: ${err.message}`,
              }),
          ),
        );
      const listRequestCards = decisions
        .listForRequest(FactoryRequestId.make(correlation.requestId))
        .pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryError({
                reason: "eligibility_failed",
                message: `Failed listing decisions for ${correlation.requestId}: ${err.message}`,
              }),
          ),
        );
      // Only a release gate approves a PR: a gate this run's workflow opened that needs a release
      // role, which settlement made the decider hold. A waiver or a weaker gate never does.
      const isRunGate = (card: DecisionRecordView) => {
        const node = card.stepId.startsWith("step:") ? card.stepId.slice(5) : "";
        const prefix = `gate:${manifest.runId}:${node}:`;
        return (
          node !== "" &&
          card.decisionId.startsWith(prefix) &&
          card.decisionId.length > prefix.length
        );
      };
      const isReleaseGate = (card: DecisionRecordView) =>
        isRunGate(card) && isReleaseGateRole(decisionGateRole(card));
      const forBuild = (card: DecisionRecordView) =>
        card.headRevision === input.expectedHeadSha && card.build === input.expectedBuildId;
      const approved = (card: DecisionRecordView) =>
        card.state === "closed" && card.action === "approve" && card.approvalValid;
      // Cards opened in the same millisecond keep the order the decision store lists them in.
      const openedBefore = (a: DecisionRecordView, b: DecisionRecordView) =>
        a.openedAtMs < b.openedAtMs ||
        (a.openedAtMs === b.openedAtMs && a.decisionId < b.decisionId);

      // The immutable decision card pins the required reviewer. A replacement head
      // needs its own approval, while a retry must keep the original gate or take a later
      // release gate for the same build.
      if (correlation.prDecisionId != null) {
        const pinnedId = correlation.prDecisionId;
        const sameHead = correlation.prHeadSha === manifest.headSha;
        const sameDecision = pinnedId === input.decisionId;
        let supersedesPin = false;
        if (sameHead && !sameDecision) {
          const later = yield* readDecision(input.decisionId);
          supersedesPin =
            later !== undefined &&
            isReleaseGate(later) &&
            forBuild(later) &&
            (yield* listRequestCards).some(
              (card) =>
                card.decisionId === pinnedId &&
                openedBefore(card, later) &&
                forBuild(card) &&
                isReleaseGate(card),
            );
        }
        if (sameHead !== sameDecision && !supersedesPin) {
          blockingReasons.push("approval_gate_changed");
        }
      }

      // A change to a bound mobile app needs a check on that platform; web proof alone cannot ship it.
      const { required } = Option.isSome(sqlOpt)
        ? yield* mobileCoverage(
            sqlOpt.value,
            manifest.projectId,
            manifest.changedPaths,
            manifest,
          ).pipe(
            Effect.mapError(
              (err) =>
                new GitHubPrDeliveryError({
                  reason: "eligibility_failed",
                  message: `Verifier bindings could not be read: ${err.message}`,
                }),
            ),
          )
        : { required: [] };
      // Permissions can change during blob reads and verdicts can change during authorization.
      const proof = yield* checkCandidateProof(
        manifest,
        required.length > 0
          ? { ...input, previewPlatforms: required.map((requirement) => requirement.platform) }
          : input,
        verdicts,
        artifacts,
        blockingReasons.length === 0 && checkAccess ? () => checkAccess(correlation) : undefined,
      ).pipe(
        Effect.mapError((err) =>
          err._tag === "GitHubPrDeliveryError"
            ? err
            : new GitHubPrDeliveryError({
                reason: "eligibility_failed",
                message: `Verdict evaluation failed: ${err.message}`,
              }),
        ),
      );
      blockingReasons.push(...proof.blockingReasons);
      const unchecked = required.find(
        (requirement) => requirement.unavailable || !proof.platforms.includes(requirement.platform),
      );
      if (unchecked) {
        blockingReasons.push(`mobile_not_checked:${unchecked.platform}`);
        details.push(unchecked.detail);
      }
      const decision = yield* readDecision(input.decisionId);
      if (decision === undefined) {
        blockingReasons.push(`approval_decision_not_found:${input.decisionId}`);
      } else {
        const runCards = isReleaseGate(decision) ? yield* listRequestCards : [];
        // Every other live release gate for this build counts: one awaiting a decision blocks the
        // merge whenever it opened, and a later approved one replaces any gate but the PR's own.
        // A superseded or invalidated card neither blocks nor counts.
        const otherGates = runCards.filter(
          (card) =>
            card.decisionId !== decision.decisionId &&
            card.supersededBy === null &&
            !(card.state === "closed" && card.action === "approve" && !card.approvalValid) &&
            forBuild(card) &&
            isReleaseGate(card),
        );
        const waiting = otherGates
          .filter((card) => !approved(card))
          .reduce<DecisionRecordView | undefined>(
            (latest, card) => (!latest || openedBefore(latest, card) ? card : latest),
            undefined,
          );
        const pinned =
          correlation.prDecisionId === decision.decisionId &&
          correlation.prHeadSha === manifest.headSha;
        const replaced = otherGates.some((card) => approved(card) && openedBefore(decision, card));
        if (!isReleaseGate(decision) || (replaced && !pinned)) {
          blockingReasons.push("approval_not_release_gate");
          if (isRunGate(decision) && decisionGateRole(decision) === undefined) {
            details.push(
              "This approval was recorded without the role its gate requires, so it cannot release this build. Rebuild the change and approve the new build.",
            );
          }
        } else if (waiting) {
          blockingReasons.push(`approval_waiting:${waiting.decisionId}`);
          details.push(
            `Merging waits for the release decision ${waiting.decisionId}, which is ${waiting.state === "open" ? "still open" : "not approved"}.`,
          );
        }
        if (
          correlation.pmThreadId &&
          (decision.stepId !== CHAT_RELEASE_STEP_ID ||
            decision.sourceThreadId !== correlation.pmThreadId)
        ) {
          blockingReasons.push("approval_release_gate_mismatch");
        }
        if (decision.project !== correlation.projectId)
          blockingReasons.push("approval_project_mismatch");
        if (decision.requestId !== correlation.requestId) {
          blockingReasons.push("approval_request_mismatch");
        }
        if (decision.state !== "closed" || decision.action !== "approve") {
          blockingReasons.push(
            `approval_not_granted:state=${decision.state},action=${String(decision.action)}`,
          );
        }
        if (
          decision.decisionId !== input.decisionId ||
          decision.supersededBy !== null ||
          !decision.permittedActions.includes("approve") ||
          !decision.approvalValid
        ) {
          blockingReasons.push("approval_invalidated_or_stale");
        }
        if (decision.intentRevision !== input.expectedIntentRevision) {
          blockingReasons.push("approval_intent_revision_mismatch");
        }
        if (decision.headRevision !== input.expectedHeadSha) {
          blockingReasons.push("approval_head_revision_mismatch");
        }
        if (decision.build !== input.expectedBuildId) {
          blockingReasons.push("approval_build_mismatch");
        }
      }

      // A feature build approved earlier may since have gone stale: ask the feature gate again.
      const featureHold = yield* featureDeliveryHold(
        Option.orElse(
          yield* Effect.serviceOption(FeatureApprovalGate),
          () => constructedFeatureGate,
        ),
        sqlOpt,
        { requestId: correlation.requestId, runId: manifest.runId, headSha: manifest.headSha },
      );
      if (featureHold !== undefined) {
        blockingReasons.push(featureHold.reason);
        details.push(featureHold.detail);
      }

      return {
        eligible: blockingReasons.length === 0,
        correlation,
        manifest,
        artifactCount: proof.artifactCount,
        executedCriteriaCount: proof.executedCriteriaCount,
        waivedCriteriaCount: proof.waivedCriteriaCount,
        blockingReasons,
        blockedDetail: details.length > 0 ? details.join(" ") : null,
      };
    },
  );

  const assertEligible = Effect.fn("GitHubPrDeliveryService.assertEligible")(function* (
    stage: "pre_pr_open" | "pre_push" | "pre_create" | "pre_merge",
    input: DeliverMergedPrInput,
    confirmOnly = false,
  ) {
    const checkAccess = input.checkAccess;
    const check = yield* verifyDeliveryEligibility(
      input,
      checkAccess && (stage === "pre_push" || stage === "pre_create")
        ? (current) => checkAccess(current, "open_pr")
        : checkAccess,
    );
    // A write GitHub may already have taken is still read back and recorded on a settled
    // request, so a landed merge stays revertable. Every new write passes a write stage here.
    const reconciling =
      confirmOnly &&
      stage === "pre_pr_open" &&
      (check.correlation.pendingDelivery != null ||
        check.correlation.status === "remote_unknown_parked");
    const settled =
      !reconciling && Option.isSome(sqlOpt)
        ? yield* isRequestSettled(sqlOpt.value, check.correlation.requestId).pipe(
            Effect.mapError(
              (err) =>
                new GitHubPrDeliveryError({
                  reason: "ledger_error",
                  message: `Failed reading whether the request was settled: ${err.message}`,
                }),
            ),
          )
        : false;
    if (settled) {
      return yield* new GitHubPrDeliveryError({
        reason: "eligibility_failed",
        message: SETTLED_DELIVERY,
        blockingReasons: ["request_settled"],
      });
    }
    // A feature hold or a missing mobile check does not stop that read-back either; both still
    // guard every new write stage. A platform gap also reports as candidate_report_mismatch.
    const mobileGap = check.blockingReasons.some((reason) =>
      reason.startsWith("mobile_not_checked:"),
    );
    const blocking = reconciling
      ? check.blockingReasons.filter(
          (reason) =>
            !reason.startsWith("feature_") &&
            !reason.startsWith("mobile_not_checked:") &&
            !(mobileGap && reason === "candidate_report_mismatch"),
        )
      : check.blockingReasons;
    if (blocking.length > 0) {
      return yield* new GitHubPrDeliveryError({
        reason: "eligibility_failed",
        message: hasLostProof(check.blockingReasons)
          ? LOST_PROOF_DETAIL
          : `Server-side eligibility check (${stage}) refused delivery: ${check.blockingReasons.join("; ")}${check.blockedDetail ? `. ${check.blockedDetail}` : ""}`,
        blockingReasons: [...check.blockingReasons],
      });
    }
    const write = yield* recovery
      .assertWriteAllowed(FactoryRequestId.make(check.correlation.requestId))
      .pipe(
        Effect.mapError(
          (err) =>
            new GitHubPrDeliveryError({ reason: "eligibility_failed", message: err.message }),
        ),
      );
    if (!write.allowed) {
      return yield* new GitHubPrDeliveryError({
        reason: "eligibility_failed",
        message:
          write.reason ??
          "Coordinator is read-only. Run reconciliation and check for unresolved effects before resuming writes.",
      });
    }
    return check;
  });

  const preparePr = Effect.fn("GitHubPrDeliveryService.preparePr")(function* (
    input: DeliverMergedPrInput,
    check?: { readonly expectedPrNumber: number | null },
  ) {
    const mergeMethod: ExecutionMergeMethod = input.mergeMethod ?? "squash";

    // Step 1: Server-side eligibility check BEFORE PR open / push
    let verified = yield* assertEligible("pre_pr_open", input, check !== undefined);
    const { correlation, manifest } = verified;
    let recorded = correlation;
    const recordDelivery = Effect.fn("GitHubPrDeliveryService.recordDelivery")(function* (
      patch: UpdateCorrelationPatch,
    ) {
      recorded = yield* ledger
        .updateCorrelation(input.correlationId, {
          prDecisionId: input.decisionId,
          ...patch,
          expectedDelivery: recorded,
          ...(patch.pendingDelivery ? { expectedCandidateId: manifest.candidateId } : {}),
          ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
        })
        .pipe(
          Effect.tapError((err) =>
            Effect.gen(function* () {
              if (
                err.reason !== "conflict" ||
                recorded.pendingDelivery !== "create" ||
                patch.status !== "pr_opened" ||
                !patch.prNumber ||
                !patch.prUrl
              )
                return;
              // A stop during creation must retain the PR receipt without reopening delivery.
              const current = Option.getOrNull(
                yield* ledger.getCorrelationById(input.correlationId),
              );
              if (!current || !isExecutionStopped(current.status)) return;
              yield* ledger.updateCorrelation(input.correlationId, {
                expectedDelivery: { ...recorded, status: current.status },
                prNumber: patch.prNumber,
                prUrl: patch.prUrl,
                pendingDelivery: null,
              });
            }),
          ),
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryError({
                reason: err.reason === "conflict" ? "eligibility_failed" : "ledger_error",
                message:
                  err.reason === "conflict"
                    ? "The delivery target or recorded PR changed. Refresh before retrying."
                    : err.message,
              }),
          ),
        );
    });

    // Transport reads can block for a long time. Recheck the exact candidate before
    // each external write, including after the live transport waits for review and CI.
    const recheck = Effect.fn("GitHubPrDeliveryService.recheck")(function* (
      stage: "pre_push" | "pre_create" | "pre_merge" | "pre_pr_open",
      request: DeliverMergedPrInput = input,
    ) {
      const current = yield* assertEligible(stage, request, check !== undefined);
      // Recheck the target and candidate together after slow reads.
      const staleDelivery =
        (stage === "pre_push" || check !== undefined) &&
        !(yield* ledger
          .isDeliveryCurrent(recorded, manifest.candidateId)
          .pipe(
            Effect.mapError(
              (err) => new GitHubPrDeliveryError({ reason: "ledger_error", message: err.message }),
            ),
          ));
      if (
        staleDelivery ||
        current.manifest.candidateId !== manifest.candidateId ||
        current.manifest.branchName !== manifest.branchName ||
        current.manifest.workspacePath !== manifest.workspacePath ||
        current.manifest.buildDigest !== manifest.buildDigest ||
        current.manifest.runId !== manifest.runId ||
        current.correlation.pmThreadId !== recorded.pmThreadId ||
        current.correlation.interpretedRunId !== recorded.interpretedRunId ||
        current.correlation.prDecisionId !== recorded.prDecisionId ||
        current.correlation.prHost !== recorded.prHost ||
        current.correlation.prNumber !== recorded.prNumber ||
        current.correlation.prHeadSha !== recorded.prHeadSha ||
        current.correlation.prBranch !== recorded.prBranch ||
        current.correlation.mergeCommitSha !== recorded.mergeCommitSha ||
        current.correlation.landedBaseSha !== recorded.landedBaseSha ||
        current.correlation.landedTreeSha !== recorded.landedTreeSha ||
        current.correlation.repo !== recorded.repo ||
        current.correlation.baseBranch !== recorded.baseBranch
      ) {
        return yield* new GitHubPrDeliveryError({
          reason: "eligibility_failed",
          message: "The candidate or delivery target changed during delivery.",
          blockingReasons: ["candidate_or_target_changed"],
        });
      }
      return current;
    });

    const mapTransportError = Effect.fn("GitHubPrDeliveryService.mapTransportError")(function* (
      operation: keyof typeof unconfirmedOutcome | "reconcilePullRequest",
      err: GitHubPrTransportError,
    ) {
      if (err.reason === "eligibility_changed") {
        return yield* new GitHubPrDeliveryError({
          reason: "eligibility_failed",
          message: err.message,
        });
      }
      const confirmed =
        recorded.status === "merged" &&
        recorded.prNumber !== null &&
        !!recorded.mergeCommitSha &&
        !!recorded.mergeMethod;
      // An unavailable read of a known PR needs another scan. An uncertain write stays parked.
      if (
        err.reason === "readback_failed" &&
        recorded.prNumber !== null &&
        recorded.prHeadSha === manifest.headSha &&
        recorded.prDecisionId === input.decisionId &&
        !recorded.pendingDelivery &&
        !recorded.mergeCommitSha &&
        watchedPrStatuses.includes(recorded.status)
      ) {
        yield* recheck("pre_pr_open");
        yield* recordDelivery({ expectedCandidateId: manifest.candidateId, status: "pr_blocked" });
        return yield* new GitHubPrDeliveryError({
          reason: "transport_error",
          message: err.message,
        });
      }
      if (
        recorded.pendingDelivery ||
        err.reason === "ambiguous_readback" ||
        (err.reason === "readback_failed" && !confirmed)
      ) {
        // Without the commit, the merged status is the only evidence against replay.
        if (
          !recorded.pendingDelivery &&
          recorded.status !== "remote_unknown_parked" &&
          !(recorded.status === "merged" && !recorded.mergeCommitSha)
        ) {
          yield* recheck("pre_pr_open");
          yield* recordDelivery({
            expectedCandidateId: manifest.candidateId,
            prDecisionId: recorded.prDecisionId ?? null,
            repairReason: null,
            status: "remote_unknown_parked",
          });
        }
        if (operation === "reconcilePullRequest")
          return yield* new GitHubPrDeliveryError({
            reason: "remote_unknown_parked",
            message: err.message,
          });
        // gh's raw output can hold a stack trace or the whole command line; it belongs in the log.
        yield* Effect.logWarning("factory.execution.pr-delivery-unconfirmed", {
          correlationId: correlation.correlationId,
          operation,
          reason: err.reason,
          detail: err.message.slice(0, 2000),
        });
        return yield* new GitHubPrDeliveryError({
          reason: "remote_unknown_parked",
          message: unconfirmedOutcome[operation],
        });
      }
      return yield* new GitHubPrDeliveryError({
        reason: "transport_error",
        message: err.message,
      });
    });

    // H-4: Refuse repo/baseBranch mismatch against server-persisted correlation binding.
    if (correlation.repo !== null && correlation.repo !== input.repo) {
      return yield* new GitHubPrDeliveryError({
        reason: "eligibility_failed",
        message: `Refusing PR delivery: repo "${input.repo}" does not match server-bound correlation repo "${correlation.repo}".`,
        blockingReasons: ["repo_mismatch"],
      });
    }
    if (correlation.baseBranch !== null && correlation.baseBranch !== input.baseBranch) {
      return yield* new GitHubPrDeliveryError({
        reason: "eligibility_failed",
        message: `Refusing PR delivery: baseBranch "${input.baseBranch}" does not match server-bound correlation baseBranch "${correlation.baseBranch}".`,
        blockingReasons: ["base_branch_mismatch"],
      });
    }

    // A review can authorize one replacement on the recorded open PR. It never
    // authorizes a push or a merge without the replacement's own proof and approval.
    const repairing =
      correlation.repairHeadSha != null &&
      correlation.repairHeadSha === correlation.prHeadSha &&
      correlation.prHeadSha !== manifest.headSha &&
      correlation.prBranch === manifest.branchName &&
      correlation.prNumber !== null &&
      correlation.prUrl !== null &&
      correlation.pendingDelivery == null &&
      correlation.mergeCommitSha === null;
    const checkingUpdate =
      repairing && correlation.prDecisionId && correlation.status === "remote_unknown_parked";
    if (
      check &&
      ((check.expectedPrNumber === null && correlation.pendingDelivery !== "create") ||
        correlation.prNumber !== check.expectedPrNumber ||
        correlation.prBranch !== manifest.branchName ||
        (!checkingUpdate &&
          (correlation.prHeadSha !== manifest.headSha ||
            correlation.prDecisionId !== input.decisionId)))
    ) {
      return yield* new GitHubPrDeliveryError({
        reason: "eligibility_failed",
        message: "Refresh the request and check the recorded pull request and build.",
      });
    }
    if (
      !manifest.branchName.trim() ||
      manifest.branchName === input.baseBranch ||
      (!repairing && correlation.prHeadSha !== null && correlation.prHeadSha !== manifest.headSha)
    ) {
      return yield* new GitHubPrDeliveryError({
        reason: "eligibility_failed",
        message:
          "Use a separate candidate branch and reconcile any recorded PR with this head before delivery.",
        blockingReasons: ["candidate_branch_or_head_mismatch"],
      });
    }

    const requestMarker = buildRequestMarker(correlation.correlationId, correlation.requestId);

    // Step 2: Reconcile open AND closed remote PRs by (repo, baseBranch, headBranch, requestMarker)
    // A two-parent merge outside Factory is identifiable from the verified base and head.
    // A single parent alone cannot distinguish a squash from a rebase.
    const pendingMerge =
      correlation.pendingDelivery === "merge" ? (correlation.pendingMergeMethod ?? null) : null;
    const expectedMergeBaseSha = pendingMerge
      ? correlation.pendingMergeBaseSha
      : (correlation.pendingDelivery === "create" ||
            (!correlation.pendingDelivery && correlation.prNumber !== null)) &&
          (correlation.prHeadSha === manifest.headSha || repairing) &&
          (!correlation.mergeCommitSha ||
            !correlation.mergeMethod ||
            (correlation.mergeMethod === "merge" &&
              (!correlation.landedBaseSha || !correlation.landedTreeSha)))
        ? (correlation.landedBaseSha ?? manifest.baseSha)
        : null;
    const prLookup = {
      repo: input.repo,
      baseBranch: input.baseBranch,
      headBranch: manifest.branchName,
      requestMarker,
      ...(expectedMergeBaseSha ? { expectedMergeBaseSha } : {}),
      ...(expectedMergeBaseSha && pendingMerge
        ? { expectedMergeMethod: pendingMerge, workspacePath: manifest.workspacePath }
        : {}),
    };
    const readPrs = () =>
      transport
        .findPullRequests(prLookup)
        .pipe(Effect.catch((err) => mapTransportError("findPullRequests", err)));

    const park = (message: string) =>
      mapTransportError(
        "reconcilePullRequest",
        new GitHubPrTransportError({ reason: "ambiguous_readback", message }),
      );
    const { prHost, matchesTarget } = yield* resolveRepository(input.repo).pipe(
      Effect.mapError(
        () =>
          new GitHubPrDeliveryError({
            reason: "eligibility_failed",
            message: "Cannot resolve the configured GitHub host.",
          }),
      ),
    );
    const { prNumber, prUrl } = correlation;
    if (
      (correlation.prHost !== undefined && correlation.prHost !== prHost) ||
      ((prNumber !== null || prUrl !== null) &&
        (prNumber === null || prUrl === null || !matchesTarget({ prNumber, prUrl })))
    ) {
      return yield* park(
        "PR identity, branch or head changed. Reconcile the recorded PR before retrying.",
      );
    }
    const remotePrs = yield* readPrs();
    const matchesRequest = (pr: RemotePullRequestView, headSha = manifest.headSha) =>
      matchesTarget(pr) &&
      pr.baseBranch === input.baseBranch &&
      pr.headBranch === manifest.branchName &&
      pr.body.includes(requestMarker) &&
      pr.headSha === headSha &&
      (correlation.prNumber === null || correlation.prNumber === pr.prNumber) &&
      (correlation.prUrl === null || correlation.prUrl.toLowerCase() === pr.prUrl.toLowerCase());
    if (
      remotePrs.length > 1 ||
      (remotePrs.length === 0 && correlation.pendingDelivery === "create" && !check) ||
      (remotePrs.length === 0 && (correlation.prNumber !== null || correlation.prUrl !== null)) ||
      remotePrs.some(
        (pr) =>
          !matchesRequest(pr) &&
          !(repairing && pr.state === "open" && matchesRequest(pr, correlation.repairHeadSha)),
      )
    ) {
      return yield* park(
        "PR identity, branch or head changed. Reconcile the recorded PR before retrying.",
      );
    }
    if (remotePrs.length === 0 && correlation.pendingDelivery === "create") {
      // Only a person checking clears this. GitHub allows one open PR per branch and base,
      // so opening it again cannot duplicate one that a stale read missed.
      yield* recheck("pre_pr_open");
      const settled = Option.isSome(sqlOpt)
        ? yield* isRequestSettled(sqlOpt.value, correlation.requestId).pipe(
            Effect.orElseSucceed(() => false),
          )
        : false;
      yield* recordDelivery({ expectedCandidateId: manifest.candidateId, pendingDelivery: null });
      return yield* new GitHubPrDeliveryError({
        reason: "remote_unknown_parked",
        message: settled
          ? "GitHub has no pull request for this branch, so it was never opened. This request is settled, so nothing more happens unless you reopen the request first."
          : "GitHub has no pull request for this branch, so it was not opened. Open it again.",
      });
    }
    const adoptLanded = Effect.fn("GitHubPrDeliveryService.adoptLanded")(function* (
      existingMerged: RemotePullRequestView,
    ) {
      yield* recheck("pre_pr_open");
      const mergeCommitSha = existingMerged.mergeCommitSha?.trim();
      // GitHub can omit the method on readback. Only reuse a previously confirmed
      // receipt for the very same PR and merge object, never the requested method.
      const previous =
        correlation.prNumber === existingMerged.prNumber &&
        correlation.mergeCommitSha === mergeCommitSha
          ? correlation
          : null;
      const recordedMethod = existingMerged.mergeMethod ?? previous?.mergeMethod;
      const landedBaseSha = existingMerged.landedBaseSha ?? previous?.landedBaseSha;
      const landedTreeSha = existingMerged.landedTreeSha ?? previous?.landedTreeSha;
      if (
        !mergeCommitSha ||
        !landedBaseSha?.trim() ||
        !landedTreeSha?.trim() ||
        !recordedMethod ||
        recordedMethod === "rebase" ||
        (correlation.pendingMergeMethod != null &&
          recordedMethod !== correlation.pendingMergeMethod) ||
        (correlation.pendingMergeBaseSha != null &&
          (existingMerged.landedAfterBaseSha ?? existingMerged.landedBaseSha) !==
            correlation.pendingMergeBaseSha) ||
        (correlation.mergeCommitSha !== null && correlation.mergeCommitSha !== mergeCommitSha) ||
        (correlation.landedBaseSha != null &&
          existingMerged.landedBaseSha != null &&
          correlation.landedBaseSha !== existingMerged.landedBaseSha) ||
        (correlation.landedTreeSha != null &&
          existingMerged.landedTreeSha != null &&
          correlation.landedTreeSha !== existingMerged.landedTreeSha) ||
        (correlation.mergeMethod !== null && correlation.mergeMethod !== recordedMethod)
      ) {
        return yield* park(
          `Cannot establish the landed history for merged PR #${existingMerged.prNumber}.`,
        );
      }
      yield* recordDelivery({
        expectedCandidateId: manifest.candidateId,
        repo: input.repo,
        baseBranch: input.baseBranch,
        prHost,
        prNumber: existingMerged.prNumber,
        prUrl: existingMerged.prUrl,
        prBranch: manifest.branchName,
        prHeadSha: manifest.headSha,
        mergeCommitSha,
        mergeMethod: recordedMethod,
        landedBaseSha,
        landedTreeSha,
        sourceLandedShas: [mergeCommitSha],
        status: "merged",
        repairReason: null,
        pendingDelivery: null,
        pendingMergeMethod: null,
        pendingMergeBaseSha: null,
      });
      const receipt: DeliverMergedPrResult = {
        correlationId: correlation.correlationId,
        prNumber: existingMerged.prNumber,
        prUrl: existingMerged.prUrl,
        prBranch: manifest.branchName,
        headSha: manifest.headSha,
        mergeCommitSha,
        mergeMethod: recordedMethod,
        adoptedExistingPr: true,
        alreadyMerged: true,
        body: existingMerged.body,
      };
      return receipt;
    });
    const existingMerged = remotePrs.find((pr) => pr.state === "merged");
    if (existingMerged !== undefined) {
      const receipt = yield* adoptLanded(existingMerged);
      return { correlation: recorded, merge: Effect.succeed(receipt) };
    }

    if (correlation.pendingDelivery === "merge") {
      const open = remotePrs.find((pr) => pr.state === "open");
      // Merge again only once GitHub shows nothing can still land this PR.
      const activity = open
        ? yield* (
            transport.readMergeActivity?.({
              repo: input.repo,
              prNumber: open.prNumber,
              expectedHeadSha: manifest.headSha,
              expectedBaseBranch: input.baseBranch,
              expectedHeadBranch: manifest.branchName,
              requestMarker,
            }) ?? Effect.succeed<MergeActivity>({ status: "active", detail: "" })
          ).pipe(
            Effect.catch((error) =>
              Effect.succeed<MergeActivity>({ status: "active", detail: error.message }),
            ),
          )
        : undefined;
      if (activity?.status !== "idle") {
        return yield* park(
          open && activity?.detail
            ? `The merge of PR #${open.prNumber} is unconfirmed: ${activity.detail} Check again later.`
            : "PR identity, branch or head changed. Reconcile the recorded PR before retrying.",
        );
      }
      yield* recheck("pre_pr_open");
      yield* recordDelivery({
        expectedCandidateId: manifest.candidateId,
        pendingDelivery: null,
        pendingMergeMethod: null,
        pendingMergeBaseSha: null,
        status: "pr_opened",
      });
    }
    if (correlation.status === "merged" || correlation.mergeCommitSha !== null) {
      return yield* park("A confirmed merge no longer matches the remote PR.");
    }
    let existingOpen = remotePrs.find((pr) => pr.state === "open");
    const existingClosedSameHead = remotePrs.find(
      (pr) => pr.state === "closed" && pr.headSha === manifest.headSha,
    );
    if (existingOpen === undefined && existingClosedSameHead !== undefined) {
      yield* recheck("pre_pr_open");
      if (!check || recorded.status !== "pr_closed")
        yield* recordDelivery({
          expectedCandidateId: manifest.candidateId,
          repo: input.repo,
          baseBranch: input.baseBranch,
          prBranch: manifest.branchName,
          prHeadSha: manifest.headSha,
          prHost,
          prNumber: existingClosedSameHead.prNumber,
          prUrl: existingClosedSameHead.prUrl,
          pendingDelivery: null,
          repairReason: null,
          status: "pr_closed",
        });
      return yield* new GitHubPrDeliveryError({
        reason: "closed_pr_conflict",
        message: `PR #${existingClosedSameHead.prNumber} for this build is closed on GitHub. Reopen it before retrying delivery; Factory will not open a second pull request for the same build.`,
      });
    }

    if (mergeMethod === "rebase") {
      return yield* new GitHubPrDeliveryError({
        reason: "eligibility_failed",
        message: "Rebase delivery requires verified landed commit ranges. Use squash or merge.",
        blockingReasons: ["unverified_rebase_history"],
      });
    }

    let activePr: RemotePullRequestView;
    let adoptedExistingPr = false;

    const repairTip =
      repairing && existingOpen?.headSha === correlation.repairHeadSha
        ? correlation.repairHeadSha
        : null;
    if (check && (!existingOpen || repairTip !== null)) {
      return yield* park("Cannot confirm the recorded pull request without changing its branch.");
    }
    if (existingOpen === undefined || repairTip !== null) {
      yield* recheck("pre_push");
      const published = yield* transport
        .pushBranch({
          ...(repairTip !== null ? { expectedPreviousHeadSha: repairTip } : {}),
          beforePush: () =>
            recheck("pre_push", {
              ...input,
              checkAccess: Effect.fn("GitHubPrDeliveryService.checkPushTarget")(
                function* (current, action) {
                  // The branch lease cannot detect a closed or retargeted PR.
                  if (repairTip !== null) {
                    const prs = yield* readPrs();
                    if (
                      prs.length !== 1 ||
                      prs[0]?.state !== "open" ||
                      !matchesRequest(prs[0], repairTip)
                    ) {
                      return yield* park(
                        "Cannot confirm the original open PR before updating its branch.",
                      );
                    }
                  }
                  if (input.checkAccess) yield* input.checkAccess(current, action);
                },
              ),
            }).pipe(
              // Keep the previous PR receipt until a fresh read confirms the correction.
              Effect.andThen(() =>
                recordDelivery({
                  expectedCandidateId: manifest.candidateId,
                  repo: input.repo,
                  prHost,
                  baseBranch: input.baseBranch,
                  prBranch: manifest.branchName,
                  prHeadSha: repairTip ?? manifest.headSha,
                  ...(repairTip !== null ? { prDecisionId: recorded.prDecisionId ?? null } : {}),
                  status: "remote_unknown_parked",
                }),
              ),
            ),
          repo: input.repo,
          workspacePath: manifest.workspacePath,
          branchName: manifest.branchName,
          headSha: manifest.headSha,
        })
        .pipe(
          Effect.catchTags({
            GitHubPrTransportError: (err) =>
              recorded.status === "remote_unknown_parked" && err.reason === "push_failed"
                ? park(
                    "The branch update is unconfirmed. Check the remote branch and pull request before retrying.",
                  )
                : mapTransportError("pushBranch", err),
          }),
        );
      yield* recheck("pre_pr_open");
      // A PR can appear during proof reads. Confirm both the PR and the branch before creation.
      verified = yield* recheck(repairTip === null ? "pre_create" : "pre_pr_open", {
        ...input,
        checkAccess: Effect.fn("GitHubPrDeliveryService.checkPublishedBranch")(
          function* (current, action) {
            const refreshed = yield* readPrs();
            if (refreshed.length > 1 || (repairTip !== null && refreshed.length !== 1)) {
              return yield* park(
                "Could not confirm the original pull request after updating its branch.",
              );
            }
            existingOpen = refreshed[0];
            if (!existingOpen && published.confirmHead)
              yield* published.confirmHead.pipe(
                Effect.catch((err) => mapTransportError("confirmPublishedHead", err)),
              );
            if (input.checkAccess) yield* input.checkAccess(current, action);
          },
        ),
      });
    }

    if (existingOpen !== undefined) {
      adoptedExistingPr = true;
      activePr = existingOpen;
    } else {
      const prBody = renderFactoryPrBody({
        ...verified,
        summary: input.summary,
        decisionId: input.decisionId,
        requestMarker,
      });
      // Merging later needs at least the review the branch required when the PR opened.
      const reviewRequirement = yield* (
        transport.readReviewRequirement?.({ repo: input.repo, baseBranch: input.baseBranch }) ??
        Effect.succeed<ReviewRequirement>({ status: "unreadable" })
      ).pipe(Effect.orElseSucceed((): ReviewRequirement => ({ status: "unreadable" })));
      // Persist intent before dispatch. An empty provider read cannot disprove creation.
      yield* recordDelivery({
        repo: input.repo,
        baseBranch: input.baseBranch,
        prBranch: manifest.branchName,
        prHeadSha: manifest.headSha,
        reviewRequirement,
        pendingDelivery: "create",
        status: "remote_unknown_parked",
      });
      activePr = yield* transport
        .createPullRequest({
          repo: input.repo,
          baseBranch: input.baseBranch,
          headBranch: manifest.branchName,
          title: sanitizeUntrustedPrText(input.title.trim()),
          body: prBody,
        })
        .pipe(
          Effect.catch((err) =>
            err.reason === "create_failed"
              ? // GitHub refused the request, so no PR exists and opening it again is safe.
                recordDelivery({ pendingDelivery: null, status: correlation.status }).pipe(
                  Effect.andThen(
                    new GitHubPrDeliveryError({
                      reason: "transport_error",
                      message: `GitHub did not open the pull request: ${err.message}. Fix the cause, then open it again.`,
                    }),
                  ),
                )
              : mapTransportError("createPullRequest", err),
          ),
        );
    }

    if (activePr.state !== "open" || !matchesRequest(activePr)) {
      return yield* park("The pull request does not match the verified request and head.");
    }

    const target = {
      repo: input.repo,
      prNumber: activePr.prNumber,
      expectedHeadSha: manifest.headSha,
      expectedBaseBranch: input.baseBranch,
      expectedHeadBranch: manifest.branchName,
      requestMarker,
      ...(recorded.reviewRequirement?.status === "known"
        ? { requiredApprovals: recorded.reviewRequirement.approvals }
        : {}),
    };
    // Unchanged closures do not advance the ledger timestamp. A delayed open
    // result must still match the remote before it can clear that hold.
    const confirmReopen = Effect.fn("GitHubPrDeliveryService.confirmReopen")(function* () {
      if (recorded.status !== "pr_closed") return;
      const prs = yield* readPrs();
      if (prs.length === 1 && prs[0]?.state === "open" && matchesRequest(prs[0])) return;
      return yield* new GitHubPrDeliveryError({
        reason: "eligibility_failed",
        message: "The delivery target or recorded PR changed. Refresh before retrying.",
      });
    });
    const handleReviewError = Effect.fn("GitHubPrDeliveryService.handleReviewError")(function* (
      err: GitHubPrTransportError,
    ) {
      const operation = check ? "checkPullRequest" : "mergePullRequest";
      if (recorded.pendingDelivery || err.reason === "eligibility_changed") {
        return yield* mapTransportError(operation, err);
      }
      yield* recheck(check ? "pre_pr_open" : "pre_merge");
      if (err.reason !== "pr_closed") yield* confirmReopen();
      // The PR lookup confirmed this head even if reading its checks failed.
      const blocked = err.reason === "merge_blocked" || err.reason === "readback_failed";
      if (
        err.reason === "pr_pending_review" ||
        err.reason === "pr_pending_checks" ||
        blocked ||
        err.reason === "pr_closed"
      ) {
        yield* recordDelivery({
          expectedCandidateId: manifest.candidateId,
          prHeadSha: manifest.headSha,
          status: blocked ? "pr_blocked" : err.reason,
          repairReason: null,
        });
        if (err.reason === "readback_failed")
          return yield* new GitHubPrDeliveryError({
            reason: "transport_error",
            message: err.message,
          });
      } else if (err.feedback || err.reason === "pr_conflict") {
        yield* recordDelivery({
          expectedCandidateId: manifest.candidateId,
          prHeadSha: manifest.headSha,
          repairHeadSha: recorded.repairHeadSha ?? manifest.headSha,
          repairReason: err.feedback ?? null,
          status: err.reason === "pr_conflict" ? "pr_conflict" : "pr_opened",
        });
      }
      return yield* mapTransportError(operation, err);
    });
    // A branch whose review rule fell below, or out of sight of, what it required at opening.
    const loosenedReview = Effect.gen(function* () {
      const opened = recorded.reviewRequirement;
      if (opened?.status !== "known") return undefined;
      const live = yield* (
        transport.readReviewRequirement?.({ repo: input.repo, baseBranch: input.baseBranch }) ??
        Effect.succeed<ReviewRequirement>({ status: "unreadable" })
      ).pipe(Effect.orElseSucceed((): ReviewRequirement => ({ status: "unreadable" })));
      const liveApprovals =
        live.status === "known" ? live.approvals : live.status === "unprotected" ? 0 : null;
      return liveApprovals === null || liveApprovals < opened.approvals
        ? { required: opened.approvals, live: liveApprovals }
        : undefined;
    });
    // Recover the creation receipt first. Review and CI can be unavailable independently.
    if (check && check.expectedPrNumber !== null) {
      if (!transport.checkPullRequest) {
        return yield* new GitHubPrDeliveryError({
          reason: "transport_error",
          message: "This provider does not support checking pull requests.",
        });
      }
      yield* recheck("pre_pr_open");
      yield* transport
        .checkPullRequest({ ...target, verifiedBaseSha: manifest.baseSha })
        .pipe(Effect.catch(handleReviewError));
    }
    const stillBlocked =
      !!check && recorded.status === "pr_blocked" && (yield* loosenedReview) !== undefined;
    if (adoptedExistingPr) {
      yield* recheck("pre_pr_open");
      yield* confirmReopen();
    }

    // Preserve a confirmed PR even when proof or permission expired after creation.
    yield* recordDelivery({
      repo: input.repo,
      baseBranch: input.baseBranch,
      ...(adoptedExistingPr ? { expectedCandidateId: manifest.candidateId } : {}),
      ...(repairing || check ? { repairReason: null } : {}),
      prHost,
      prNumber: activePr.prNumber,
      prUrl: activePr.prUrl,
      prBranch: manifest.branchName,
      prHeadSha: manifest.headSha,
      pendingDelivery: null,
      pendingMergeMethod: null,
      pendingMergeBaseSha: null,
      status:
        stillBlocked ||
        (!check &&
          !repairing &&
          recorded.status !== "pr_closed" &&
          watchedPrStatuses.includes(recorded.status))
          ? recorded.status
          : "pr_opened",
    });

    const merge = Effect.gen(function* () {
      // Step 3: Re-verify server-side eligibility IMMEDIATELY BEFORE merge
      yield* recheck("pre_merge");

      // Step 4: Merge via provider/GitHub merge API (Chris's Rule 4: delivery ends when MERGED!)
      const mergeRes = yield* transport
        .mergePullRequest({
          ...target,
          mergeMethod,
          verifiedBaseSha: manifest.baseSha,
          beforeMerge: Effect.fn("GitHubPrDeliveryService.beforeMerge")(
            function* (baseSha, confirmReady) {
              const loosened = yield* loosenedReview;
              if (loosened) {
                yield* recordDelivery({
                  expectedCandidateId: manifest.candidateId,
                  prHeadSha: manifest.headSha,
                  status: "pr_blocked",
                  repairReason: null,
                });
                return yield* new GitHubPrDeliveryError({
                  reason: "eligibility_failed",
                  message:
                    loosened.live === null
                      ? `${input.baseBranch} required ${loosened.required} approvals when PR #${activePr.prNumber} opened, and its review rules can no longer be read. Restore read access or the rule on GitHub, then retry delivery.`
                      : `${input.baseBranch} required ${loosened.required} approvals when PR #${activePr.prNumber} opened and now requires ${loosened.live}. Restore the review rule on GitHub, then retry delivery.`,
                  reviewRequirement: loosened,
                });
              }
              // Proof, approval and readiness are checked last, after the slow rule read.
              yield* recheck("pre_merge");
              if (confirmReady) {
                // Read CI and reviews after the last proof bytes, before the final role and verdict checks.
                yield* recheck("pre_merge", {
                  ...input,
                  checkAccess: (current) =>
                    confirmReady.pipe(
                      Effect.catch(handleReviewError),
                      Effect.andThen(() => input.checkAccess?.(current) ?? Effect.void),
                    ),
                });
              }
              yield* recordDelivery({
                pendingDelivery: "merge",
                pendingMergeMethod: mergeMethod,
                pendingMergeBaseSha: baseSha ?? null,
                status: "remote_unknown_parked",
              });
            },
          ),
          commitTitle: sanitizeUntrustedPrText(input.title.trim()),
        })
        .pipe(
          Effect.catchTags({
            GitHubPrTransportError: (err) =>
              // Refused before the pending merge was recorded: a stale read may have hidden an earlier merge.
              recorded.pendingDelivery
                ? handleReviewError(err)
                : transport.findPullRequests(prLookup).pipe(
                    Effect.orElseSucceed((): ReadonlyArray<RemotePullRequestView> => []),
                    Effect.flatMap((prs) =>
                      prs.length === 1 && prs[0]!.state === "merged" && matchesRequest(prs[0]!)
                        ? adoptLanded(prs[0]!)
                        : handleReviewError(err),
                    ),
                  ),
          }),
        );
      if ("alreadyMerged" in mergeRes) return mergeRes;

      if (!mergeRes.merged) {
        return yield* new GitHubPrDeliveryError({
          reason: "transport_error",
          message: `Provider merge API returned merged=false for PR #${activePr.prNumber}.`,
        });
      }

      if (
        !mergeRes.mergeCommitSha.trim() ||
        !mergeRes.landedBaseSha?.trim() ||
        !mergeRes.landedTreeSha?.trim() ||
        mergeRes.mergeMethod !== mergeMethod ||
        (recorded.pendingMergeBaseSha != null &&
          mergeRes.landedBaseSha !== recorded.pendingMergeBaseSha)
      ) {
        return yield* park(`PR #${activePr.prNumber} returned an unconfirmed merge identity.`);
      }

      yield* recordDelivery({
        mergeCommitSha: mergeRes.mergeCommitSha,
        mergeMethod: mergeRes.mergeMethod,
        landedBaseSha: mergeRes.landedBaseSha,
        landedTreeSha: mergeRes.landedTreeSha,
        sourceLandedShas: [mergeRes.mergeCommitSha],
        repairReason: null,
        pendingDelivery: null,
        pendingMergeMethod: null,
        pendingMergeBaseSha: null,
        status: "merged",
      });

      return {
        correlationId: correlation.correlationId,
        prNumber: activePr.prNumber,
        prUrl: activePr.prUrl,
        prBranch: manifest.branchName,
        headSha: manifest.headSha,
        mergeCommitSha: mergeRes.mergeCommitSha,
        mergeMethod: mergeRes.mergeMethod,
        adoptedExistingPr,
        alreadyMerged: false,
        body: activePr.body,
      };
    });
    return { correlation: recorded, merge };
  });

  return GitHubPrDeliveryService.of({
    verifyDeliveryEligibility,
    checkPr: Effect.fn("GitHubPrDeliveryService.checkPr")((input) =>
      preparePr(input, input).pipe(Effect.map((pr) => pr.correlation)),
    ),
    openPr: Effect.fn("GitHubPrDeliveryService.openPr")((input) =>
      preparePr(input).pipe(Effect.map((pr) => pr.correlation)),
    ),
    deliverMergedPr: Effect.fn("GitHubPrDeliveryService.deliverMergedPr")((input) =>
      preparePr(input).pipe(Effect.flatMap((pr) => pr.merge)),
    ),
  });
});

export const layer: Layer.Layer<
  GitHubPrDeliveryService,
  never,
  | ExecutionLedgerStore
  | DecisionReadPort
  | VerdictPort
  | ArtifactStorePort
  | GitHubPrTransportPort
  | ReadOnlyRecoveryGuardPort
> = Layer.effect(GitHubPrDeliveryService, make);
