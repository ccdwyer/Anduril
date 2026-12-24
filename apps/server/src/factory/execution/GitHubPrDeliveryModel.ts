import type { FactoryIntentRevision } from "@t3tools/contracts/factory";
import {
  FactoryGitHubIssue,
  type FactoryGitHubObservation,
  FactoryExecutionReviewRequirementRefusal,
} from "@t3tools/contracts/factoryExecution";
import type {
  FactoryCheckComparison,
  FactoryUnprovenChange,
} from "@t3tools/contracts/factoryIntake";
import type { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";

import { parseGitRemoteRepository } from "@t3tools/shared/git";

import * as Config from "effect/Config";

import * as Context from "effect/Context";

import * as Effect from "effect/Effect";

import * as Schema from "effect/Schema";

import {
  type CandidateManifestRecord,
  type ExecutionCorrelationRecord,
  type ExecutionMergeMethod,
  type ReviewRequirement,
} from "./ExecutionLedgerStore.ts";
import { candidateBaselineFindings, describeBaselineFinding } from "./BaselineTightening.ts";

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
      "already_open",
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
    githubIssue: Schema.optional(FactoryGitHubIssue),
    checks: Schema.optional(Schema.Array(Schema.String)),
    reviewers: Schema.optional(Schema.Array(Schema.String)),
    landing: Schema.optional(
      Schema.Struct({
        number: Schema.Number,
        url: Schema.String,
        head: Schema.String,
        reason: Schema.Literals(["history", "unavailable"]),
      }),
    ),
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
>()("t3/factory/execution/GitHubPrDeliveryModel/GitHubPrTransportPort") {}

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
    githubIssue: Schema.optional(FactoryGitHubIssue),
    reviewRequirement: Schema.optional(FactoryExecutionReviewRequirementRefusal),
  },
) {}

export interface DeliverMergedPrInput {
  readonly humanDelivery?: boolean;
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
  readonly projectCommands?: readonly string[];
  /** A person judged this website build. The computer only checked that its page opens. */
  readonly personLook?: true;
  readonly artifactCount: number;
  readonly executedCriteriaCount: number;
  readonly waivedCriteriaCount: number;
  readonly blockingReasons: ReadonlyArray<string>;
}

export class GitHubPrDeliveryService extends Context.Service<
  GitHubPrDeliveryService,
  {
    readonly observationFor: (
      row: ExecutionCorrelationRecord,
    ) => FactoryGitHubObservation | undefined;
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
      input: DeliverMergedPrInput & {
        readonly expectedPrNumber: number | null;
        readonly automatic?: boolean;
      },
    ) => Effect.Effect<ExecutionCorrelationRecord, GitHubPrDeliveryError>;
    readonly openPr: (
      input: DeliverMergedPrInput,
    ) => Effect.Effect<ExecutionCorrelationRecord, GitHubPrDeliveryError>;
    readonly addLocal: (
      input: DeliverMergedPrInput & { readonly undoPaths?: readonly string[] },
    ) => Effect.Effect<void, GitHubPrDeliveryError>;
    readonly deliverMergedPr: (
      input: DeliverMergedPrInput,
    ) => Effect.Effect<DeliverMergedPrResult, GitHubPrDeliveryError>;
  }
>()("t3/factory/execution/GitHubPrDeliveryModel/GitHubPrDeliveryService") {}

/** What a person sees when a GitHub write may or may not have happened. */
export const unconfirmedOutcome = {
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

export const buildRequestMarker = (correlationId: string, requestId: string): string =>
  `<!-- factory-request-marker:${correlationId}:${requestId} -->`;

/** Renders PR body with verifiable provenance, YOLO/YEET mode disclosure, and cleared sensitive paths. */
export const renderFactoryPrBody = (input: {
  readonly correlation: ExecutionCorrelationRecord;
  readonly manifest: CandidateManifestRecord;
  readonly summary: string;
  readonly decisionId: string;
  readonly executedCriteriaCount: number;
  readonly waivedCriteriaCount: number;
  readonly projectCommands?: readonly string[];
  readonly personLook?: true;
  readonly unproven?: FactoryUnprovenChange | undefined;
  readonly comparisons?: readonly FactoryCheckComparison[] | undefined;
  readonly artifactCount: number;
  readonly requestMarker: string;
}): string => {
  const looked = "- A person looked at this build and confirmed what they were asked to look for.";
  const checks = input.unproven?.checks ?? [];
  const alreadyTrue = checks.filter((check) => check.alreadyTrue).length;
  const comparing = checks.length - alreadyTrue;
  const notCompared = input.comparisons?.filter((c) => c.state === "not_compared").length ?? 0;
  const lines: Array<string> = [
    "## Summary",
    sanitizeUntrustedPrText(
      input.summary.trim() ||
        (input.projectCommands
          ? "Project change."
          : input.personLook || input.unproven
            ? "Website change."
            : "Factory verified change."),
    ),
    "",
    input.projectCommands
      ? "## Project checks and human review"
      : input.personLook || input.unproven?.judgedBy
        ? "## Page check and human review"
        : input.unproven
          ? "## Page check"
          : "## Verification & Provenance at PR Creation",
    `- Correlation ID: \`${input.correlation.correlationId}\``,
    `- Request ID: \`${input.correlation.requestId}\``,
    `- Head SHA: \`${input.manifest.headSha}\``,
    `- Build ID: \`${input.manifest.buildId}\``,
    `- Intent Revision: \`${input.correlation.intentRevision}\``,
    `- Approval Decision: \`${input.decisionId}\``,
    ...(input.projectCommands
      ? [
          "- The project's own commands passed: " + input.projectCommands.join(", ") + ".",
          "- A person judged the criteria individually. The commands did not establish feature coverage.",
        ]
      : input.personLook
        ? [
            "- The page opened without errors. The computer did not check the change itself.",
            looked,
            `- Evidence Artifacts: ${input.artifactCount}`,
          ]
        : [
            `- Executed Criteria: ${input.executedCriteriaCount - input.waivedCriteriaCount} passed, ${input.waivedCriteriaCount} waived (0 failed, 0 blocked)`,
            ...(alreadyTrue
              ? [
                  `- Already true before the build: ${alreadyTrue} of these. They do not show what this build changed.`,
                ]
              : []),
            ...(comparing
              ? [
                  `- Not yet known whether it was already true before the build: ${comparing} of these.`,
                ]
              : []),
            ...(notCompared
              ? [`- Not compared with the version before the build: ${notCompared} of these.`]
              : []),
            ...(input.unproven?.judgedBy ? [looked] : []),
            `- ${input.unproven ? "" : "Verified "}Evidence Artifacts: ${input.artifactCount}`,
          ]),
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

  const baselineFindings = candidateBaselineFindings(input.manifest);
  if (baselineFindings.length > 0) {
    lines.push(
      "",
      "## Needs a person to merge",
      "This change loosens a check baseline or edits a policy file, so Factory will not merge it:",
    );
    for (const finding of baselineFindings) {
      lines.push(`- ${sanitizeUntrustedPrText(describeBaselineFinding(finding))}`);
    }
  }

  lines.push("", input.requestMarker);
  return lines.join("\n");
};

/** Shown as is when a project owner settled the request while its PR was open. */
export const SETTLED_DELIVERY =
  "This request was settled, so Factory will not merge, repair or update its pull request. The pull request stays as it is. A project owner can reopen the request to continue.";
