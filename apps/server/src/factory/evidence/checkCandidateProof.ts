import type {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
} from "@t3tools/contracts/factory";
import type { CriterionPlatform } from "@t3tools/contracts/factoryEvidence";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type { ArtifactStorePort } from "./artifacts/ArtifactStorePort.ts";
import type { VerdictPort } from "./verdicts/VerdictPort.ts";
import type { CandidateManifestRecord } from "../execution/ExecutionLedgerStore.ts";
import { isReadableProof } from "./artifacts/ReadableProof.ts";

export const LOST_PROOF_DETAIL =
  "Proof for this build is missing or changed since it was verified. Verify the build again before approving.";

/** Proof that is gone or changed since verification, unlike a viewer refusal or a failed read. */
export const hasLostProof = (blockingReasons: ReadonlyArray<string>) =>
  blockingReasons.some((reason) =>
    /^artifact_unretrievable_or_invalid:.+:(not_found|sha256_mismatch)$/.test(reason),
  );

/** Approval and delivery must both inspect the bytes for the exact reviewed candidate. */
export const checkCandidateProof = Effect.fn("checkCandidateProof")(function* <E = never>(
  manifest: Pick<
    CandidateManifestRecord,
    "requestId" | "runId" | "attemptId" | "headSha" | "buildId"
  >,
  input: {
    viewerActorId: SteeringAuthorId;
    onMobileProof?: (bytes: Uint8Array) => void;
    onConsoleProof?: (bytes: Uint8Array) => void;
    expectedIntentRevision: FactoryIntentRevision;
    disallowExceptions?: boolean;
    /** Every listed platform needs at least one criterion in the proof. */
    previewPlatforms?: ReadonlyArray<CriterionPlatform>;
  },
  verdicts: VerdictPort["Service"],
  artifacts: ArtifactStorePort["Service"],
  beforeFinalRead?: () => Effect.Effect<void, E>,
) {
  const blockingReasons: string[] = [];
  const evaluate = () =>
    verdicts.evaluateRun({
      requestId: manifest.requestId as FactoryRequestId,
      runId: manifest.runId as FactoryRunId,
      expectedIntentRevision: input.expectedIntentRevision,
      expectedHeadRevision: manifest.headSha,
      expectedBuildId: manifest.buildId,
      ...(input.disallowExceptions !== undefined
        ? { disallowExceptions: input.disallowExceptions }
        : {}),
    });
  const evalResult = yield* evaluate();
  if (
    evalResult.acceptance.requestId !== manifest.requestId ||
    evalResult.acceptance.runId !== manifest.runId ||
    evalResult.acceptance.intentRevision !== input.expectedIntentRevision
  ) {
    blockingReasons.push("candidate_report_mismatch");
  }
  if (!evalResult.acceptance.accepted) {
    blockingReasons.push(
      `verdict_not_accepted:${evalResult.acceptance.blockingReasons.join(",") || "rejected"}`,
    );
  }
  const platforms = input.previewPlatforms;
  if (
    platforms &&
    !platforms.every((platform) =>
      evalResult.criteria.some((criterion) => criterion.platform === platform),
    )
  ) {
    blockingReasons.push("candidate_report_mismatch");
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

  // readBytes enforces the viewer ACL and re-hashes the blob. A valid SQL row alone
  // cannot prove that the reviewer can still retrieve the evidence.
  const reviewed = new Set<string>();
  const referencedArtifactIds = new Set<string>();
  for (const verdict of evalResult.verdicts) {
    if (
      reviewed.has(verdict.criterionId) ||
      !verdict.valid ||
      verdict.invalidatedAtMs !== null ||
      verdict.requestId !== manifest.requestId ||
      verdict.runId !== manifest.runId ||
      verdict.attemptId !== manifest.attemptId ||
      verdict.intentRevision !== input.expectedIntentRevision ||
      (verdict.verdict !== "pass" && verdict.verdict !== "exception")
    ) {
      blockingReasons.push(`criterion_not_eligible:${verdict.criterionId}`);
    }
    reviewed.add(verdict.criterionId);
    if (verdict.artifactIds.length === 0) {
      blockingReasons.push(`criterion_without_evidence:${verdict.criterionId}`);
    }
    for (const artId of verdict.artifactIds) {
      referencedArtifactIds.add(artId);
      const proof = yield* artifacts.readBytes(artId, input.viewerActorId).pipe(Effect.result);
      if (proof._tag === "Failure") {
        blockingReasons.push(
          `artifact_unretrievable_or_invalid:${verdict.criterionId}:${proof.failure.reason}`,
        );
        continue;
      }
      const { artifact } = proof.success;
      if (
        !(yield* isReadableProof(proof.success)) ||
        artifact.artifactId !== artId ||
        artifact.requestId !== manifest.requestId ||
        artifact.runId !== manifest.runId ||
        artifact.binding.criterionId !== verdict.criterionId ||
        artifact.binding.attemptId !== verdict.attemptId ||
        artifact.binding.buildId !== manifest.buildId ||
        artifact.binding.headRevision !== manifest.headSha ||
        artifact.binding.intentRevision !== input.expectedIntentRevision
      ) {
        blockingReasons.push(`artifact_unretrievable_or_invalid:${artId}`);
      } else if (artifact.kind === "console_log") input.onConsoleProof?.(proof.success.bytes);
      else if (
        artifact.kind === "accessibility_tree" &&
        input.onMobileProof &&
        evalResult.criteria.some(
          (c) => c.criterionId === verdict.criterionId && platforms?.includes(c.platform),
        )
      )
        input.onMobileProof(proof.success.bytes);
    }
  }
  if (
    reviewed.size !== evalResult.accounting.total ||
    evalResult.criteria.some(
      (criterion) =>
        !reviewed.has(criterion.criterionId) ||
        criterion.requestId !== manifest.requestId ||
        criterion.intentRevision !== input.expectedIntentRevision,
    )
  ) {
    blockingReasons.push("incomplete_criterion_coverage");
  }
  if (referencedArtifactIds.size === 0) {
    blockingReasons.push("no_verification_artifacts_referenced");
  }
  if (blockingReasons.length === 0) {
    if (beforeFinalRead) yield* beforeFinalRead();
    if (!Equal.equals(evalResult, yield* evaluate())) {
      blockingReasons.push("candidate_proof_changed_during_read");
    }
  }

  return {
    blockingReasons,
    platforms: [...new Set(evalResult.criteria.map((criterion) => criterion.platform))],
    artifactCount: referencedArtifactIds.size,
    executedCriteriaCount: evalResult.accounting.executed,
    waivedCriteriaCount: evalResult.accounting.excepted,
  };
});
