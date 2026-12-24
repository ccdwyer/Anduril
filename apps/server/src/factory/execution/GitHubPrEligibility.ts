import { readProjectJudgment } from "./ProjectJudgment.ts";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import type { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import {
  CHAT_RELEASE_STEP_ID,
  chatReleaseDecisionId,
  decisionGateRole,
  isReleaseGateRole,
} from "@t3tools/contracts/factoryRoles";
import type { SteeringDecisionId } from "@t3tools/contracts/factorySteering";

import * as Effect from "effect/Effect";

import * as Option from "effect/Option";

import * as SqlClient from "effect/sql/SqlClient";

import {
  checkCandidateProof,
  hasLostProof,
  LOST_PROOF_DETAIL,
} from "../evidence/checkCandidateProof.ts";

import { mobileCoverage } from "../evidence/mobileCoverage.ts";

import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";

import { DecisionReadPort } from "../evidence/decisions/DecisionReadPort.ts";

import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";

import { isRequestSettled } from "../collaboration/RequestSettled.ts";

import { FeatureApprovalGate, featureDeliveryHold } from "../features/FeatureScheduler.ts";

import { ReadOnlyRecoveryGuardPort } from "../ops/backup/ReadOnlyRecoveryGuardPort.ts";

import { candidateBaselineFindings, describeBaselineFinding } from "./BaselineTightening.ts";

import { ExecutionLedgerStore, isExecutionStopped } from "./ExecutionLedgerStore.ts";

import {
  GitHubPrDeliveryError,
  SETTLED_DELIVERY,
  candidateMatchesExecution,
  type DeliverMergedPrInput,
} from "./GitHubPrDeliveryModel.ts";

import type { GitHubPrDeliveryService } from "./GitHubPrDeliveryModel.ts";

/** A flagged candidate may open its PR, but only a person merges it. */
export const NEEDS_PERSON_TO_MERGE = "needs_person_to_merge";

export const needsPersonDetail = (
  findings: ReadonlyArray<Parameters<typeof describeBaselineFinding>[0]>,
) =>
  `Factory will not merge this pull request: ${findings.map(describeBaselineFinding).join("; ")}. A person must review and merge it on GitHub.`;

export const makeEligibility = (deps: {
  readonly ledger: ExecutionLedgerStore["Service"];
  readonly sqlOpt: Option.Option<SqlClient.SqlClient>;
  readonly recovery: ReadOnlyRecoveryGuardPort["Service"];
  readonly decisions: DecisionReadPort["Service"];
  readonly verdicts: VerdictPort["Service"];
  readonly artifacts: ArtifactStorePort["Service"];
  readonly constructedFeatureGate: Option.Option<FeatureApprovalGate["Service"]>;
}) => {
  const { ledger, sqlOpt, recovery, decisions, verdicts, artifacts, constructedFeatureGate } = deps;
  const verifyDeliveryEligibility = Effect.fn("GitHubPrDeliveryService.verifyDeliveryEligibility")(
    function* (
      input: Parameters<GitHubPrDeliveryService["Service"]["verifyDeliveryEligibility"]>[0],
      checkAccess?: DeliverMergedPrInput["checkAccess"],
      humanDelivery = false,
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
      // Background review and repair never carry a human delivery authorization.
      const job = yield* ledger
        .getCandidateVerification(manifest.candidateId)
        .pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryError({ reason: "eligibility_failed", message: err.message }),
          ),
        );
      const recorded =
        job?.status === "project_checks_passed" && Option.isSome(sqlOpt)
          ? yield* readProjectJudgment(sqlOpt.value, manifest, input.decisionId)
          : undefined;
      // A website keeps its page proof below, so its judgment adds a condition and removes none.
      const judgment = recorded?.look || (humanDelivery && checkAccess) ? recorded : undefined;
      const judged = judgment?.passed && judgment.confirmed;
      const commandsOnly = judged && !judgment.look;
      if (
        (job?.status !== "verified" && !judged) ||
        job?.intentRevision !== correlation.intentRevision
      ) {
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
      const { required } =
        !commandsOnly && Option.isSome(sqlOpt)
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
      if (commandsOnly && checkAccess) yield* checkAccess(correlation);
      const proof = commandsOnly
        ? {
            artifactCount: 0,
            executedCriteriaCount: 0,
            waivedCriteriaCount: 0,
            blockingReasons: [],
            platforms: [] as string[],
          }
        : yield* checkCandidateProof(
            manifest,
            required.length > 0
              ? { ...input, previewPlatforms: required.map((requirement) => requirement.platform) }
              : input,
            verdicts,
            artifacts,
            blockingReasons.length === 0 && checkAccess
              ? () => checkAccess(correlation)
              : undefined,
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
      if (judged && decision?.decidedBy !== judged.actor)
        blockingReasons.push("judgment_actor_mismatch");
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

      const baselineFindings = candidateBaselineFindings(manifest);
      if (baselineFindings.length > 0) {
        blockingReasons.push(NEEDS_PERSON_TO_MERGE);
        details.push(needsPersonDetail(baselineFindings));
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
        ...(commandsOnly ? { projectCommands: judgment.commands.map((c) => c.command) } : {}),
        ...(judged && judgment.look ? { personLook: true as const } : {}),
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
      input.humanDelivery === true,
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
    const blocking = (
      reconciling
        ? check.blockingReasons.filter(
            (reason) =>
              !reason.startsWith("feature_") &&
              !reason.startsWith("mobile_not_checked:") &&
              !(mobileGap && reason === "candidate_report_mismatch"),
          )
        : check.blockingReasons
    ).filter((reason) => stage === "pre_merge" || reason !== NEEDS_PERSON_TO_MERGE);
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
  return { verifyDeliveryEligibility, assertEligible };
};
