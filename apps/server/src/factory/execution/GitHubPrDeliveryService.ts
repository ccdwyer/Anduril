import {
  type FactoryIntentRevision,
  type FactoryRequestId,
  type FactoryRunId,
  type SteeringAuthorId,
  type SteeringDecisionId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ArtifactStorePort } from "../b2/ports/ArtifactStorePort.ts";
import { DecisionReadPort } from "../b2/ports/DecisionReadPort.ts";
import { VerdictPort } from "../b2/ports/VerdictPort.ts";
import {
  ExecutionLedgerStore,
  type CandidateManifestRecord,
  type ExecutionCorrelationRecord,
  type ExecutionMergeMethod,
} from "./ExecutionLedgerStore.ts";

export interface RemotePullRequestView {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly state: "open" | "closed" | "merged";
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly headSha: string;
  readonly body: string;
  readonly mergeCommitSha?: string | null;
  readonly mergeMethod?: ExecutionMergeMethod | null;
}

export interface RemoteMergeResult {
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
      "readback_failed",
      "ambiguous_readback",
      "rate_limited",
    ]),
    message: Schema.String,
  },
) {}

/**
 * Pluggable GitHub PR transport port.
 * Wave 2 wires `GitManager` + `ThreadPullRequestService` / `gh`; unit tests inject fake or local remotes.
 * NEVER supports `--no-verify` direct local merge: merges always go through the provider merge API.
 */
export class GitHubPrTransportPort extends Context.Service<
  GitHubPrTransportPort,
  {
    readonly pushBranch: (input: {
      readonly repo: string;
      readonly workspacePath: string;
      readonly branchName: string;
      readonly headSha: string;
    }) => Effect.Effect<{ readonly pushed: true }, GitHubPrTransportError>;
    /** MUST return BOTH open and closed/merged PRs matching repo/base/head/marker. */
    readonly findPullRequests: (input: {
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
    readonly mergePullRequest: (input: {
      readonly repo: string;
      readonly prNumber: number;
      readonly expectedHeadSha: string;
      readonly mergeMethod: ExecutionMergeMethod;
      readonly commitTitle?: string;
      readonly commitMessage?: string;
    }) => Effect.Effect<RemoteMergeResult, GitHubPrTransportError>;
  }
>()("t3/factory/execution/GitHubPrDeliveryService/GitHubPrTransportPort") {}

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
  },
) {}

export interface DeliverMergedPrInput {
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

export interface EligibilityCheckResult {
  readonly eligible: boolean;
  readonly correlation: ExecutionCorrelationRecord;
  readonly manifest: CandidateManifestRecord;
  readonly artifactCount: number;
  readonly executedCriteriaCount: number;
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
    readonly deliverMergedPr: (
      input: DeliverMergedPrInput,
    ) => Effect.Effect<DeliverMergedPrResult, GitHubPrDeliveryError>;
  }
>()("t3/factory/execution/GitHubPrDeliveryService") {}

const CLOSING_KEYWORD_RE = /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b/gi;
const GITHUB_MENTION_RE = /(?<![A-Za-z0-9_])@(?=[A-Za-z0-9])/g;

/** Defuses GitHub closing keywords and @mentions in untrusted model text (DC `open_pr.py`). */
const sanitizeUntrustedPrText = (raw: string): string =>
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
  readonly artifactCount: number;
  readonly requestMarker: string;
}): string => {
  const lines: Array<string> = [
    "## Summary",
    sanitizeUntrustedPrText(input.summary.trim() || "Factory verified change."),
    "",
    "## Verification & Provenance",
    `- Correlation ID: \`${input.correlation.correlationId}\``,
    `- Request ID: \`${input.correlation.requestId}\``,
    `- Head SHA: \`${input.manifest.headSha}\``,
    `- Build ID: \`${input.manifest.buildId}\``,
    `- Intent Revision: \`${input.correlation.intentRevision}\``,
    `- Approval Decision: \`${input.decisionId}\``,
    `- Executed Criteria: ${input.executedCriteriaCount} passed (0 failed, 0 blocked)`,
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

const make = Effect.gen(function* () {
  const ledger = yield* ExecutionLedgerStore;
  const decisions = yield* DecisionReadPort;
  const verdicts = yield* VerdictPort;
  const artifacts = yield* ArtifactStorePort;
  const transport = yield* GitHubPrTransportPort;

  const verifyDeliveryEligibility: GitHubPrDeliveryService["Service"]["verifyDeliveryEligibility"] =
    Effect.fn("GitHubPrDeliveryService.verifyDeliveryEligibility")(function* (input) {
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

      // 2. Authorized approval decision check
      const decisionOpt = yield* decisions.getDecision(input.decisionId).pipe(
        Effect.mapError(
          (err) =>
            new GitHubPrDeliveryError({
              reason: "eligibility_failed",
              message: `Failed loading decision ${input.decisionId}: ${err.message}`,
            }),
        ),
      );
      if (Option.isNone(decisionOpt)) {
        blockingReasons.push(`approval_decision_not_found:${input.decisionId}`);
      } else {
        const decision = decisionOpt.value;
        if (decision.requestId !== correlation.requestId) {
          blockingReasons.push("approval_request_mismatch");
        }
        if (decision.state !== "closed" || decision.action !== "approve") {
          blockingReasons.push(
            `approval_not_granted:state=${decision.state},action=${String(decision.action)}`,
          );
        }
        if (!decision.approvalValid) {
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

      // 3. VerdictPort.evaluateRun check: accepted, executed:true, zero unexecuted/blocked/failed
      const evalResult = yield* verdicts
        .evaluateRun({
          requestId: correlation.requestId as FactoryRequestId,
          runId: manifest.runId as FactoryRunId,
          expectedIntentRevision: input.expectedIntentRevision,
          expectedHeadRevision: input.expectedHeadSha,
          expectedBuildId: input.expectedBuildId,
          ...(input.disallowExceptions !== undefined
            ? { disallowExceptions: input.disallowExceptions }
            : {}),
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryError({
                reason: "eligibility_failed",
                message: `Verdict evaluation failed: ${err.message}`,
              }),
          ),
        );

      if (!evalResult.acceptance.accepted) {
        blockingReasons.push(
          `verdict_not_accepted:${evalResult.acceptance.blockingReasons.join(",") || "rejected"}`,
        );
      }
      if (evalResult.accounting.total === 0) {
        blockingReasons.push("zero_criteria_evaluated");
      }
      if (evalResult.accounting.executed < evalResult.accounting.total) {
        blockingReasons.push(
          `unexecuted_criteria:${evalResult.accounting.executed}/${evalResult.accounting.total}`,
        );
      }
      if (evalResult.accounting.blocked > 0) {
        blockingReasons.push(`blocked_criteria:${evalResult.accounting.blocked}`);
      }
      if (evalResult.accounting.failed > 0) {
        blockingReasons.push(`failed_criteria:${evalResult.accounting.failed}`);
      }
      const unexecutedVerdict = evalResult.verdicts.find((v) => !v.executed);
      if (unexecutedVerdict !== undefined) {
        blockingReasons.push(`criterion_not_executed:${unexecutedVerdict.criterionId}`);
      }

      // 4. Retrievable verification artifacts check
      const referencedArtifactIds = new Set<string>();
      for (const v of evalResult.verdicts) {
        for (const artId of v.artifactIds) {
          referencedArtifactIds.add(artId);
        }
      }
      if (referencedArtifactIds.size === 0) {
        blockingReasons.push("no_verification_artifacts_referenced");
      } else {
        for (const artId of referencedArtifactIds) {
          const artOpt = yield* artifacts.get(artId as never, input.viewerActorId).pipe(
            Effect.mapError(
              (err) =>
                new GitHubPrDeliveryError({
                  reason: "eligibility_failed",
                  message: `Artifact ${artId} access failed: ${err.message}`,
                }),
            ),
          );
          if (Option.isNone(artOpt) || !artOpt.value.valid) {
            blockingReasons.push(`artifact_unretrievable_or_invalid:${artId}`);
          }
        }
      }

      return {
        eligible: blockingReasons.length === 0,
        correlation,
        manifest,
        artifactCount: referencedArtifactIds.size,
        executedCriteriaCount: evalResult.accounting.executed,
        blockingReasons,
      };
    });

  const assertEligible = Effect.fn("GitHubPrDeliveryService.assertEligible")(function* (
    stage: "pre_pr_open" | "pre_merge",
    input: DeliverMergedPrInput,
  ) {
    const check = yield* verifyDeliveryEligibility({
      correlationId: input.correlationId,
      decisionId: input.decisionId,
      viewerActorId: input.viewerActorId,
      expectedHeadSha: input.expectedHeadSha,
      expectedBuildId: input.expectedBuildId,
      expectedIntentRevision: input.expectedIntentRevision,
      ...(input.disallowExceptions !== undefined
        ? { disallowExceptions: input.disallowExceptions }
        : {}),
    });
    if (!check.eligible) {
      return yield* new GitHubPrDeliveryError({
        reason: "eligibility_failed",
        message: `Server-side eligibility check (${stage}) refused delivery: ${check.blockingReasons.join("; ")}`,
        blockingReasons: [...check.blockingReasons],
      });
    }
    return check;
  });

  const mapTransportError = Effect.fn("GitHubPrDeliveryService.mapTransportError")(function* (
    correlationId: string,
    operation: string,
    err: GitHubPrTransportError,
  ) {
    if (err.reason === "ambiguous_readback" || err.reason === "readback_failed") {
      yield* ledger
        .updateCorrelation(correlationId, { status: "remote_unknown_parked" })
        .pipe(Effect.ignore);
      return yield* new GitHubPrDeliveryError({
        reason: "remote_unknown_parked",
        message: `${operation} parked on unknown remote readback: ${err.message}`,
      });
    }
    return yield* new GitHubPrDeliveryError({
      reason: "transport_error",
      message: `${operation} failed (${err.reason}): ${err.message}`,
    });
  });

  const deliverMergedPr: GitHubPrDeliveryService["Service"]["deliverMergedPr"] = Effect.fn(
    "GitHubPrDeliveryService.deliverMergedPr",
  )(function* (input) {
    const mergeMethod: ExecutionMergeMethod = input.mergeMethod ?? "squash";

    // Step 1: Server-side eligibility check BEFORE PR open / push
    const preOpenCheck = yield* assertEligible("pre_pr_open", input);
    const { correlation, manifest } = preOpenCheck;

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

    const requestMarker = buildRequestMarker(correlation.correlationId, correlation.requestId);
    const prBody = renderFactoryPrBody({
      correlation,
      manifest,
      summary: input.summary,
      decisionId: input.decisionId,
      executedCriteriaCount: preOpenCheck.executedCriteriaCount,
      artifactCount: preOpenCheck.artifactCount,
      requestMarker,
    });

    // Step 2: Reconcile open AND closed remote PRs by (repo, baseBranch, headBranch, requestMarker)
    const remotePrs = yield* transport
      .findPullRequests({
        repo: input.repo,
        baseBranch: input.baseBranch,
        headBranch: manifest.branchName,
        requestMarker,
      })
      .pipe(Effect.catch((err) => mapTransportError(input.correlationId, "findPullRequests", err)));

    const matchingPrs = remotePrs.filter(
      (pr) =>
        (pr.baseBranch === input.baseBranch && pr.headBranch === manifest.branchName) ||
        pr.body.includes(requestMarker),
    );

    const existingMerged = matchingPrs.find(
      (pr) => pr.state === "merged" && pr.headSha === manifest.headSha,
    );
    if (existingMerged !== undefined) {
      const mergeCommitSha = existingMerged.mergeCommitSha ?? existingMerged.headSha;
      const recordedMethod = existingMerged.mergeMethod ?? mergeMethod;
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      yield* ledger
        .updateCorrelation(correlation.correlationId, {
          repo: correlation.repo ?? input.repo,
          baseBranch: correlation.baseBranch ?? input.baseBranch,
          prNumber: existingMerged.prNumber,
          prUrl: existingMerged.prUrl,
          prBranch: manifest.branchName,
          prHeadSha: manifest.headSha,
          mergeCommitSha,
          mergeMethod: recordedMethod,
          status: "merged",
          nowMs,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryError({
                reason: "ledger_error",
                message: `Failed updating correlation after adopting merged PR: ${err.message}`,
              }),
          ),
        );
      return {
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
    }

    const existingOpen = matchingPrs.find((pr) => pr.state === "open");
    const existingClosedSameHead = matchingPrs.find(
      (pr) => pr.state === "closed" && pr.headSha === manifest.headSha,
    );
    if (existingOpen === undefined && existingClosedSameHead !== undefined) {
      return yield* new GitHubPrDeliveryError({
        reason: "closed_pr_conflict",
        message: `Refusing to open duplicate PR: closed PR #${existingClosedSameHead.prNumber} already exists for headSha ${manifest.headSha}.`,
      });
    }

    let activePr: RemotePullRequestView;
    let adoptedExistingPr = false;

    if (existingOpen !== undefined) {
      activePr = existingOpen;
      adoptedExistingPr = true;
    } else {
      // Push branch and open PR
      yield* transport
        .pushBranch({
          repo: input.repo,
          workspacePath: manifest.workspacePath,
          branchName: manifest.branchName,
          headSha: manifest.headSha,
        })
        .pipe(Effect.catch((err) => mapTransportError(input.correlationId, "pushBranch", err)));

      activePr = yield* transport
        .createPullRequest({
          repo: input.repo,
          baseBranch: input.baseBranch,
          headBranch: manifest.branchName,
          title: sanitizeUntrustedPrText(input.title.trim()),
          body: prBody,
        })
        .pipe(
          Effect.catch((err) => mapTransportError(input.correlationId, "createPullRequest", err)),
        );
    }

    // Record open PR identity durably before merge attempt
    yield* ledger
      .updateCorrelation(correlation.correlationId, {
        repo: correlation.repo ?? input.repo,
        baseBranch: correlation.baseBranch ?? input.baseBranch,
        prNumber: activePr.prNumber,
        prUrl: activePr.prUrl,
        prBranch: manifest.branchName,
        prHeadSha: manifest.headSha,
        status: "pr_opened",
        ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new GitHubPrDeliveryError({
              reason: "ledger_error",
              message: `Failed recording PR #${activePr.prNumber}: ${err.message}`,
            }),
        ),
      );

    // Step 3: Re-verify server-side eligibility IMMEDIATELY BEFORE merge
    yield* assertEligible("pre_merge", input);

    // Step 4: Merge via provider/GitHub merge API (Chris's Rule 4: delivery ends when MERGED!)
    const mergeRes = yield* transport
      .mergePullRequest({
        repo: input.repo,
        prNumber: activePr.prNumber,
        expectedHeadSha: manifest.headSha,
        mergeMethod,
        commitTitle: sanitizeUntrustedPrText(input.title.trim()),
      })
      .pipe(Effect.catch((err) => mapTransportError(input.correlationId, "mergePullRequest", err)));

    if (!mergeRes.merged) {
      return yield* new GitHubPrDeliveryError({
        reason: "transport_error",
        message: `Provider merge API returned merged=false for PR #${activePr.prNumber}.`,
      });
    }

    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    yield* ledger
      .updateCorrelation(correlation.correlationId, {
        repo: correlation.repo ?? input.repo,
        baseBranch: correlation.baseBranch ?? input.baseBranch,
        prNumber: activePr.prNumber,
        prUrl: activePr.prUrl,
        prBranch: manifest.branchName,
        prHeadSha: manifest.headSha,
        mergeCommitSha: mergeRes.mergeCommitSha,
        mergeMethod: mergeRes.mergeMethod,
        status: "merged",
        nowMs,
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new GitHubPrDeliveryError({
              reason: "ledger_error",
              message: `Failed recording merge commit for PR #${activePr.prNumber}: ${err.message}`,
            }),
        ),
      );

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

  return GitHubPrDeliveryService.of({
    verifyDeliveryEligibility,
    deliverMergedPr,
  });
});

export const layer: Layer.Layer<
  GitHubPrDeliveryService,
  never,
  ExecutionLedgerStore | DecisionReadPort | VerdictPort | ArtifactStorePort | GitHubPrTransportPort
> = Layer.effect(GitHubPrDeliveryService, make);
