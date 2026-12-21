import type { makeGitHubObservations } from "./GitHubObservations.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as Option from "effect/Option";

import * as SqlClient from "effect/sql/SqlClient";

import { isRequestSettled } from "../collaboration/RequestSettled.ts";

import {
  ExecutionLedgerStore,
  isExecutionStopped,
  type ExecutionMergeMethod,
  type ReviewRequirement,
  type UpdateCorrelationPatch,
} from "./ExecutionLedgerStore.ts";

import {
  GitHubPrDeliveryError,
  GitHubPrTransportError,
  GitHubPrTransportPort,
  buildRequestMarker,
  renderFactoryPrBody,
  resolveRepository,
  sanitizeUntrustedPrText,
  unconfirmedOutcome,
  watchedPrStatuses,
  type DeliverMergedPrInput,
  type DeliverMergedPrResult,
  type MergeActivity,
  type RemotePullRequestView,
} from "./GitHubPrDeliveryModel.ts";

import {
  makeEligibility,
  NEEDS_PERSON_TO_MERGE,
  needsPersonDetail,
} from "./GitHubPrEligibility.ts";
import { candidateBaselineFindings } from "./BaselineTightening.ts";
import { recordRepairFindings } from "./RepairRounds.ts";
import { shownChanges } from "../verification/ShownChanges.ts";

export const makePreparePr = (
  deps: {
    readonly observations: ReturnType<typeof makeGitHubObservations>;
    readonly ledger: ExecutionLedgerStore["Service"];
    readonly transport: GitHubPrTransportPort["Service"];
    readonly sqlOpt: Option.Option<SqlClient.SqlClient>;
  },
  assertEligible: ReturnType<typeof makeEligibility>["assertEligible"],
) => {
  const { ledger, transport, sqlOpt, observations } = deps;
  const preparePr = Effect.fn("GitHubPrDeliveryService.preparePr")(function* (
    input: DeliverMergedPrInput,
    check?: { readonly expectedPrNumber: number | null; readonly automatic?: boolean },
  ) {
    const mergeMethod: ExecutionMergeMethod = input.mergeMethod ?? "squash";

    // Step 1: Server-side eligibility check BEFORE PR open / push
    let verified = yield* assertEligible("pre_pr_open", input, check !== undefined);
    const { correlation, manifest } = verified;
    if (correlation.localDelivery !== undefined)
      return yield* new GitHubPrDeliveryError({
        reason: "eligibility_failed",
        message: "Check the local delivery in your project before opening a pull request.",
      });
    let recorded = correlation;
    const recordDelivery = Effect.fn("GitHubPrDeliveryService.recordDelivery")(function* (
      patch: UpdateCorrelationPatch,
    ) {
      const previous = recorded;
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
      observations.change(previous, recorded);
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
      const last = observations.read(recorded);
      const landing =
        err.landing &&
        err.landing.number === recorded.prNumber &&
        err.landing.head === recorded.prHeadSha &&
        err.landing.url.toLowerCase() === recorded.prUrl?.toLowerCase()
          ? err.landing.reason
          : undefined;
      const issue = err.githubIssue ? { githubIssue: err.githubIssue } : {};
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
        observations.failed(recorded, last, landing);
        return yield* new GitHubPrDeliveryError({
          ...issue,
          reason: "transport_error",
          message: err.message,
        });
      }
      if (
        recorded.pendingDelivery ||
        (err.reason === "push_failed" && !!err.githubIssue) ||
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
        if (operation === "findPullRequests" || landing)
          observations.failed(recorded, last, landing);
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
          ...issue,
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
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to resolve the configured GitHub host", { cause }),
      ),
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
    let remotePrs = yield* readPrs();
    if (!remotePrs.length && correlation.pendingDelivery === "create" && check) {
      if (check.automatic) return yield* park(unconfirmedOutcome.createPullRequest);
      // GitHub's list can lag a create. Only a manual check with two separated
      // empty reads may release the claim, and neither read can exclude closed PRs.
      yield* Effect.sleep("3 seconds");
      yield* recheck("pre_pr_open");
      remotePrs = yield* readPrs();
    }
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
          ? "GitHub showed no pull request for this branch in two checks. This request is settled, so nothing more happens unless you reopen the request first."
          : "GitHub showed no pull request for this branch in two checks. Check GitHub before trying to open it again.",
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
              recorded.status === "remote_unknown_parked" &&
              err.reason === "push_failed" &&
              !err.githubIssue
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
      // An approval given before this rule still delivers; the text just says what the check shows.
      const shown = Option.isSome(sqlOpt)
        ? yield* shownChanges(sqlOpt.value, [manifest.candidateId]).pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Could not read whether passed checks show a change", error),
            ),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
      const prBody = renderFactoryPrBody({
        ...verified,
        ...shown?.get(manifest.candidateId),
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
          Effect.catch(
            Effect.fn("GitHubPrDeliveryService.reconcileCreate")(function* (
              err: GitHubPrTransportError,
            ) {
              if (err.reason === "already_open") {
                const matches = yield* readPrs();
                const [existing] = matches;
                if (
                  matches.length === 1 &&
                  existing?.state === "open" &&
                  matchesRequest(existing)
                ) {
                  adoptedExistingPr = true;
                  return existing;
                }
                return yield* park(unconfirmedOutcome.createPullRequest);
              }
              return yield* err.reason === "create_failed"
                ? // GitHub refused the request, so no PR exists and opening it again is safe.
                  recordDelivery({ pendingDelivery: null, status: correlation.status }).pipe(
                    Effect.andThen(
                      new GitHubPrDeliveryError({
                        ...(err.githubIssue ? { githubIssue: err.githubIssue } : {}),
                        reason: "transport_error",
                        message: `GitHub did not open the pull request: ${err.message}. Fix the cause, then open it again.`,
                      }),
                    ),
                  )
                : mapTransportError("createPullRequest", err);
            }),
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
      const last = observations.read(recorded);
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
        if (err.reason === "readback_failed") {
          observations.failed(recorded, last);
          return yield* new GitHubPrDeliveryError({
            ...(err.githubIssue ? { githubIssue: err.githubIssue } : {}),
            reason: "transport_error",
            message: err.message,
          });
        }
        if (err.reason !== "pr_closed")
          observations.success(recorded, yield* Clock.currentTimeMillis, err);
      } else if (err.feedback || err.reason === "pr_conflict") {
        yield* recordDelivery({
          expectedCandidateId: manifest.candidateId,
          prHeadSha: manifest.headSha,
          repairHeadSha: recorded.repairHeadSha ?? manifest.headSha,
          repairReason: err.feedback ?? null,
          status: err.reason === "pr_conflict" ? "pr_conflict" : "pr_opened",
        });
        if (err.feedback && Option.isSome(sqlOpt))
          yield* recordRepairFindings(sqlOpt.value, {
            correlationId: input.correlationId,
            intentRevision: recorded.intentRevision,
            headSha: manifest.headSha,
            source: err.feedback,
            nowMs: input.nowMs ?? (yield* Clock.currentTimeMillis),
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("factory.execution.repair-findings-unrecorded", { cause }),
            ),
          );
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

    if (check?.expectedPrNumber) observations.success(recorded, yield* Clock.currentTimeMillis);
    const merge = Effect.gen(function* () {
      const baselineFindings = candidateBaselineFindings(manifest);
      if (baselineFindings.length > 0) {
        yield* recordDelivery({
          expectedCandidateId: manifest.candidateId,
          prHeadSha: manifest.headSha,
          status: "pr_blocked",
          repairReason: null,
        });
        return yield* new GitHubPrDeliveryError({
          reason: "eligibility_failed",
          message: needsPersonDetail(baselineFindings),
          blockingReasons: [NEEDS_PERSON_TO_MERGE],
        });
      }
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
  return preparePr;
};
