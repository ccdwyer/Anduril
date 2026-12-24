// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stable digests for fake trial records.
import * as NodeCrypto from "node:crypto";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { ImprovementProposal, ProposalId } from "@t3tools/contracts/factoryImprovement";
import * as Effect from "effect/Effect";

import type { MatchedCaseEvaluatorFn, MatchedCaseOutcome } from "../evaluation/OfflineEvaluator.ts";

// Test-only case runners: production must supply real trial records or the run is invalid.

const sha256Hex = (input: string): string =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const sha256Short = (input: string): string => sha256Hex(input).slice(0, 12);

const FAKE_TOOL_SET_SHA256 = sha256Hex("test-tool-set");
const FAKE_FIXTURE_SHA256 = sha256Hex("test-fixture");

/** Trial records for a sound test comparison: one model, tool set and fixture on both sides. */
export const fakeSoundTrials = (): Pick<MatchedCaseOutcome, "baselineTrial" | "candidateTrial"> => {
  const trial = {
    observedModel: TrimmedNonEmptyString.make("test-model"),
    toolSetSha256: FAKE_TOOL_SET_SHA256,
    fixtureSha256: FAKE_FIXTURE_SHA256,
  };
  return {
    baselineTrial: { ...trial, candidateApplied: false },
    candidateTrial: { ...trial, candidateApplied: true },
  };
};

const withFakeTrials = (outcome: MatchedCaseOutcome): MatchedCaseOutcome =>
  outcome.baselineTrial !== undefined || outcome.candidateTrial !== undefined
    ? outcome
    : { ...outcome, ...fakeSoundTrials() };

/**
 * Explicit deterministic test helper for matched-case evaluation over `held_out_eval` split
 * descriptors. MUST NOT be used as the default production evaluator (S4-03); pass explicitly via
 * `layerWith({ caseRunner: makeFakeHeldOutCaseEvaluator() })` in tests only.
 */
export const makeFakeHeldOutCaseEvaluator =
  (): MatchedCaseEvaluatorFn =>
  ({ proposal, heldOutCases }) =>
    Effect.succeed(
      heldOutCases.map((descriptor, idx): MatchedCaseOutcome => {
        const hashPrefix = Number.parseInt(
          sha256Short(`${proposal.proposalId}:${descriptor.caseId}`).slice(0, 4),
          16,
        );
        const baselineCostUsd = Number((0.4 + (hashPrefix % 20) * 0.01).toFixed(4));
        const candidateCostUsd = Number((baselineCostUsd * 0.92).toFixed(4));
        const baselineFailedTrueCase = idx % 3 === 0;
        return {
          caseId: descriptor.caseId,
          baselinePassed: !baselineFailedTrueCase,
          candidatePassed: true,
          groundTruthPassed: true,
          baselineCostUsd,
          candidateCostUsd,
          notes: `Deterministic test held-out matched case (${descriptor.entityKind})`,
          ...fakeSoundTrials(),
        };
      }),
    );

/**
 * Injects held-out case datasets in tests.
 * A case that gives neither trial record gets `fakeSoundTrials()`.
 */
export const makeFakeDatasetCaseEvaluator =
  (
    resolveCases:
      | ReadonlyMap<ProposalId, ReadonlyArray<MatchedCaseOutcome>>
      | ((proposal: ImprovementProposal) => ReadonlyArray<MatchedCaseOutcome>),
  ): MatchedCaseEvaluatorFn =>
  ({ proposal }) =>
    Effect.sync(() => {
      const cases =
        typeof resolveCases === "function"
          ? resolveCases(proposal)
          : (resolveCases.get(proposal.proposalId) ?? []);
      return cases.map(withFakeTrials);
    });
