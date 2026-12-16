// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 hashing for default matched-case evaluation and report IDs.
import * as NodeCrypto from "node:crypto";

import {
  FactoryImprovementError,
  type ImprovementProposal,
  OfflineEvalCaseDiff,
  OfflineEvalId,
  type OfflineEvalReport,
  type OfflineEvalTrialProvenance,
  type OfflineEvalVerdict,
  type ProposalId,
  type SplitEntityKind,
  SplitManifestId,
  type SplitManifestView,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { DataSplitPort } from "../splits/DataSplitPort.ts";
import { type EvaluateProposalInput, OfflineEvalPort } from "./OfflineEvalPort.ts";
import { ProposalStorePort } from "../proposals/ProposalStorePort.ts";

export const DEFAULT_MIN_REQUIRED_CASES = 5;

const isFactoryImprovementError = Schema.is(FactoryImprovementError);

const encodeCaseDiffJson = Schema.encodeSync(Schema.fromJsonString(OfflineEvalCaseDiff));
const decodeCaseDiffJson = Schema.decodeSync(Schema.fromJsonString(OfflineEvalCaseDiff));

export interface HeldOutEvalCaseDescriptor {
  readonly caseId: string;
  readonly entityKind: Extract<SplitEntityKind, "run" | "fixture">;
}

export interface MatchedCaseOutcome {
  readonly caseId: string;
  readonly baselinePassed: boolean;
  readonly candidatePassed: boolean;
  readonly groundTruthPassed: boolean;
  readonly baselineCostUsd: number;
  readonly candidateCostUsd: number;
  readonly notes?: string;
  /** What each side's trial reported about how it ran. A side without one makes the run invalid. */
  readonly baselineTrial?: OfflineEvalTrialProvenance;
  readonly candidateTrial?: OfflineEvalTrialProvenance;
}

export interface MatchedCaseEvaluationContext {
  readonly proposal: ImprovementProposal;
  readonly splitManifest: SplitManifestView;
  readonly heldOutCases: ReadonlyArray<HeldOutEvalCaseDescriptor>;
  /** Hash of `heldOutCases`, recorded on the report. */
  readonly caseSetSha256: string;
}

export type MatchedCaseEvaluatorFn = (
  context: MatchedCaseEvaluationContext,
) => Effect.Effect<ReadonlyArray<MatchedCaseOutcome>, FactoryImprovementError>;

export interface OfflineEvaluatorOptions {
  readonly caseRunner?: MatchedCaseEvaluatorFn;
  readonly defaultMinRequiredCases?: number;
  readonly now?: () => number;
}

interface OfflineEvalRunRow {
  readonly eval_id: string;
  readonly proposal_id: string;
  readonly split_manifest_id: string;
  readonly matched_case_count: number;
  readonly min_required_cases: number;
  readonly baseline_false_passes: number;
  readonly candidate_false_passes: number;
  readonly baseline_false_failures: number;
  readonly candidate_false_failures: number;
  readonly baseline_median_cost_usd: number;
  readonly candidate_median_cost_usd: number;
  readonly verdict: OfflineEvalVerdict;
  readonly completed_at_ms: number;
  readonly case_set_sha256: string | null;
  readonly invalid_reasons_json: string | null;
}

interface OfflineEvalCasePairRow {
  readonly case_id: string;
  readonly case_diff_json: string;
}

const computeMedian = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

const sha256Hex = (input: string): string =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const sha256Short = (input: string): string => sha256Hex(input).slice(0, 12);

const encodeReasonsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeReasonsJson = Schema.decodeSync(
  Schema.fromJsonString(Schema.Array(TrimmedNonEmptyString)),
);

/** Identifies the held-out case set: every case's kind and ID, in a fixed order. */
export const computeCaseSetSha256 = (cases: ReadonlyArray<HeldOutEvalCaseDescriptor>): string =>
  sha256Hex(
    cases
      .map((c) => `${c.entityKind}\t${c.caseId}`)
      .toSorted()
      .join("\n"),
  );

type TrialSide = "baseline" | "candidate";

const listValues = (values: ReadonlySet<string>) => [...values].toSorted().join(", ");

/**
 * Comparable only when every trial ran one model and tool set, each case's trials ran one fixture,
 * and only the candidate trial had the change. Otherwise a model fallback or an ignored candidate
 * looks like "no effect" or a false improvement. Returns why the comparison is invalid.
 */
export const checkReplayIntegrity = (
  cases: ReadonlyArray<{
    readonly caseId: string;
    readonly baselineTrial?: OfflineEvalTrialProvenance | undefined;
    readonly candidateTrial?: OfflineEvalTrialProvenance | undefined;
  }>,
): ReadonlyArray<string> => {
  const reasons: Array<string> = [];
  const models = new Set<string>();
  const toolSets = new Set<string>();
  const unrecorded: Array<string> = [];
  const unreported = { model: [] as string[], toolSet: [] as string[], fixture: [] as string[] };
  const fixtureMismatch: Array<string> = [];
  const candidateIgnored: Array<string> = [];
  const baselineContaminated: Array<string> = [];

  for (const item of cases) {
    const trials: ReadonlyArray<readonly [TrialSide, OfflineEvalTrialProvenance | undefined]> = [
      ["baseline", item.baselineTrial],
      ["candidate", item.candidateTrial],
    ];
    for (const [side, trial] of trials) {
      if (trial === undefined) {
        unrecorded.push(`${item.caseId} (${side})`);
        continue;
      }
      const label = `${item.caseId} (${side})`;
      if (trial.observedModel === null) unreported.model.push(label);
      else models.add(trial.observedModel);
      if (trial.toolSetSha256 === null) unreported.toolSet.push(label);
      else toolSets.add(trial.toolSetSha256);
      if (trial.fixtureSha256 === null) unreported.fixture.push(label);
    }
    const { baselineTrial, candidateTrial } = item;
    if (baselineTrial?.candidateApplied === true) baselineContaminated.push(item.caseId);
    if (candidateTrial !== undefined && !candidateTrial.candidateApplied) {
      candidateIgnored.push(item.caseId);
    }
    if (
      baselineTrial?.fixtureSha256 != null &&
      candidateTrial?.fixtureSha256 != null &&
      baselineTrial.fixtureSha256 !== candidateTrial.fixtureSha256
    ) {
      fixtureMismatch.push(item.caseId);
    }
  }

  const named = (ids: ReadonlyArray<string>) => ids.join(", ");
  if (unrecorded.length > 0) {
    reasons.push(`No record of how these trials ran: ${named(unrecorded)}.`);
  }
  if (unreported.model.length > 0) {
    reasons.push(
      `These trials did not report the model that answered: ${named(unreported.model)}.`,
    );
  }
  if (unreported.toolSet.length > 0) {
    reasons.push(`These trials did not report their tool set: ${named(unreported.toolSet)}.`);
  }
  if (unreported.fixture.length > 0) {
    reasons.push(`These trials did not report their fixture: ${named(unreported.fixture)}.`);
  }
  if (models.size > 1) {
    reasons.push(`Trials were answered by different models (${listValues(models)}).`);
  }
  if (toolSets.size > 1) reasons.push(`Trials ran with ${toolSets.size} different tool sets.`);
  if (fixtureMismatch.length > 0) {
    reasons.push(`Baseline and candidate ran different fixtures for: ${named(fixtureMismatch)}.`);
  }
  if (candidateIgnored.length > 0) {
    reasons.push(`The candidate change was not applied for: ${named(candidateIgnored)}.`);
  }
  if (baselineContaminated.length > 0) {
    reasons.push(
      `The baseline already had the candidate change for: ${named(baselineContaminated)}.`,
    );
  }
  return reasons;
};

/**
 * F-7 verdict gate: any false-pass increase fails unconditionally; sparse data yields inconclusive;
 * higher candidate false failures yields fail_regression; otherwise pass.
 */
export const computeOfflineEvalVerdict = (input: {
  readonly matchedCaseCount: number;
  readonly minRequiredCases: number;
  readonly baselineFalsePasses: number;
  readonly candidateFalsePasses: number;
  readonly baselineFalseFailures: number;
  readonly candidateFalseFailures: number;
}): OfflineEvalVerdict => {
  if (input.candidateFalsePasses > input.baselineFalsePasses) {
    return "fail_false_pass_increase";
  }
  if (input.matchedCaseCount < input.minRequiredCases) {
    return "inconclusive";
  }
  if (input.candidateFalseFailures > input.baselineFalseFailures) {
    return "fail_regression";
  }
  return "pass";
};

const TEST_TOOL_SET_SHA256 = sha256Hex("test-tool-set");
const TEST_FIXTURE_SHA256 = sha256Hex("test-fixture");

/** Trial records for a sound test comparison: one model, tool set and fixture on both sides. */
export const soundTestTrials = (): Pick<MatchedCaseOutcome, "baselineTrial" | "candidateTrial"> => {
  const trial = {
    observedModel: TrimmedNonEmptyString.make("test-model"),
    toolSetSha256: TEST_TOOL_SET_SHA256,
    fixtureSha256: TEST_FIXTURE_SHA256,
  };
  return {
    baselineTrial: { ...trial, candidateApplied: false },
    candidateTrial: { ...trial, candidateApplied: true },
  };
};

const withTestTrials = (outcome: MatchedCaseOutcome): MatchedCaseOutcome =>
  outcome.baselineTrial !== undefined || outcome.candidateTrial !== undefined
    ? outcome
    : { ...outcome, ...soundTestTrials() };

/**
 * Explicit deterministic test helper for matched-case evaluation over `held_out_eval` split
 * descriptors. MUST NOT be used as the default production evaluator (S4-03); pass explicitly via
 * `layerWith({ caseRunner: makeDeterministicTestCaseEvaluator() })` in tests only.
 */
export const makeDeterministicTestCaseEvaluator =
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
          ...soundTestTrials(),
        };
      }),
    );

/**
 * Convenience helper for injecting deterministic held-out case datasets in tests and R23 harnesses.
 * A case that gives neither trial record gets `soundTestTrials()`.
 */
export const makeDatasetCaseEvaluator =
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
      return cases.map(withTestTrials);
    });

const mapStoreError =
  (operation: string, projectId?: ImprovementProposal["projectId"]) =>
  (cause: unknown): FactoryImprovementError => {
    if (isFactoryImprovementError(cause)) return cause;
    return new FactoryImprovementError({
      reason: "store",
      message: `${operation} failed: ${String(cause)}`,
      ...(projectId !== undefined ? { projectId } : {}),
    });
  };

const parseCaseDiffOrFail = (
  raw: string,
  evalId: string,
  caseId: string,
): Effect.Effect<OfflineEvalCaseDiff, FactoryImprovementError> =>
  Effect.try({
    try: () => decodeCaseDiffJson(raw),
    catch: (cause) =>
      new FactoryImprovementError({
        reason: "store",
        message: `Failed to decode case diff ${caseId} for eval ${evalId}: ${String(cause)}`,
      }),
  });

const serializeCaseDiffOrFail = (
  diff: OfflineEvalCaseDiff,
  projectId: ImprovementProposal["projectId"],
): Effect.Effect<string, FactoryImprovementError> =>
  Effect.try({
    try: () => encodeCaseDiffJson(diff),
    catch: (cause) =>
      new FactoryImprovementError({
        reason: "store",
        projectId,
        message: `Failed to serialize case diff ${diff.caseId}: ${String(cause)}`,
      }),
  });

const rowToReport = (
  row: OfflineEvalRunRow,
  caseDiffs: ReadonlyArray<OfflineEvalCaseDiff>,
): OfflineEvalReport => ({
  evalId: OfflineEvalId.make(row.eval_id),
  proposalId: row.proposal_id as ProposalId,
  splitManifestId: SplitManifestId.make(row.split_manifest_id),
  matchedCaseCount: row.matched_case_count,
  minRequiredCases: row.min_required_cases,
  baselineFalsePasses: row.baseline_false_passes,
  candidateFalsePasses: row.candidate_false_passes,
  baselineFalseFailures: row.baseline_false_failures,
  candidateFalseFailures: row.candidate_false_failures,
  baselineMedianCostUsd: row.baseline_median_cost_usd,
  candidateMedianCostUsd: row.candidate_median_cost_usd,
  verdict: row.verdict,
  caseDiffs,
  completedAtMs: row.completed_at_ms,
  ...(row.case_set_sha256 !== null ? { caseSetSha256: row.case_set_sha256 } : {}),
  ...(row.invalid_reasons_json !== null
    ? { invalidReasons: decodeReasonsJson(row.invalid_reasons_json) }
    : {}),
});

const collectHeldOutDescriptors = (
  manifest: SplitManifestView,
): ReadonlyArray<HeldOutEvalCaseDescriptor> => {
  const seen = new Set<string>();
  const descriptors: Array<HeldOutEvalCaseDescriptor> = [];
  for (const runId of manifest.heldOutEvalRunIds) {
    const key = `run:${runId}`;
    if (!seen.has(key)) {
      seen.add(key);
      descriptors.push({ caseId: runId, entityKind: "run" });
    }
  }
  for (const fixtureId of manifest.heldOutEvalFixtureIds) {
    const key = `fixture:${fixtureId}`;
    if (!seen.has(key)) {
      seen.add(key);
      descriptors.push({ caseId: fixtureId, entityKind: "fixture" });
    }
  }
  return descriptors;
};

const make = Effect.fn("OfflineEvaluator.make")(function* (options: OfflineEvaluatorOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const proposalStore = yield* ProposalStorePort;
  const dataSplit = yield* DataSplitPort;

  // S4-03: Fail closed when no real caseRunner is configured (never fabricate passing verdicts).
  const caseRunner = options.caseRunner;
  const defaultMinCases = options.defaultMinRequiredCases ?? DEFAULT_MIN_REQUIRED_CASES;
  let evalSeq = 0;

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const hydrateReport = Effect.fn("OfflineEvaluator.hydrateReport")(function* (
    row: OfflineEvalRunRow,
  ) {
    const pairRows = yield* sql<OfflineEvalCasePairRow>`
      SELECT case_id, case_diff_json
      FROM factory_offline_eval_case_pairs
      WHERE eval_id = ${row.eval_id}
      ORDER BY case_id ASC
    `.pipe(Effect.mapError(mapStoreError("Load offline evaluation case diffs")));

    if (pairRows.length !== row.matched_case_count) {
      return yield* new FactoryImprovementError({
        reason: "store",
        message: `Eval ${row.eval_id} expected ${row.matched_case_count} case pairs, found ${pairRows.length}.`,
      });
    }
    const caseDiffs: Array<OfflineEvalCaseDiff> = [];
    for (const pairRow of pairRows) {
      const diff = yield* parseCaseDiffOrFail(pairRow.case_diff_json, row.eval_id, pairRow.case_id);
      if (diff.caseId !== pairRow.case_id) {
        return yield* new FactoryImprovementError({
          reason: "store",
          message: `Case diff ID mismatch for case ${pairRow.case_id} in eval ${row.eval_id}.`,
        });
      }
      caseDiffs.push(diff);
    }
    return rowToReport(row, caseDiffs);
  });

  const evaluateProposal: OfflineEvalPort["Service"]["evaluateProposal"] = Effect.fn(
    "OfflineEvaluator.evaluateProposal",
  )(function* (input: EvaluateProposalInput) {
    const minRequiredCases = input.minRequiredCases ?? defaultMinCases;
    if (!Number.isSafeInteger(minRequiredCases) || minRequiredCases < 1) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        message: `minRequiredCases must be a positive integer; received ${minRequiredCases}.`,
      });
    }

    const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
    if (Option.isNone(proposalOpt)) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        message: `Proposal ${input.proposalId} not found.`,
      });
    }
    const proposal = proposalOpt.value;

    const splitOpt = yield* dataSplit.getSplit(proposal.splitManifestId);
    if (Option.isNone(splitOpt) || splitOpt.value.projectId !== proposal.projectId) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId: proposal.projectId,
        message: `Split manifest ${proposal.splitManifestId} not found for proposal ${proposal.proposalId}.`,
      });
    }
    const splitManifest = splitOpt.value;

    const heldOutCases = collectHeldOutDescriptors(splitManifest);
    const caseSetSha256 = computeCaseSetSha256(heldOutCases);
    // Older manifests could reuse an ID across runs and fixtures. The runner returns only IDs.
    const formationIds = new Set<string>([
      ...splitManifest.proposalFormationRunIds,
      ...splitManifest.proposalFormationFixtureIds,
    ]);
    if (
      new Set(heldOutCases.map((item) => item.caseId)).size !== heldOutCases.length ||
      heldOutCases.some((item) => formationIds.has(item.caseId))
    ) {
      return yield* new FactoryImprovementError({
        reason: "split_overlap_rejected",
        projectId: proposal.projectId,
        message:
          "Evaluation case IDs are ambiguous. Create a split with unique run and fixture IDs.",
      });
    }
    const rawOutcomes: ReadonlyArray<MatchedCaseOutcome> =
      caseRunner !== undefined
        ? yield* caseRunner({
            proposal,
            splitManifest,
            heldOutCases,
            caseSetSha256,
          })
        : [];

    // Enforce exact matched denominators strictly inside `held_out_eval` via DataSplitPort.
    const seenCaseIds = new Set<string>();
    const caseDiffs: Array<OfflineEvalCaseDiff> = [];

    for (const outcome of rawOutcomes) {
      const trimmedCaseId = outcome.caseId.trim();
      if (trimmedCaseId.length === 0) {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          projectId: proposal.projectId,
          message: "Evaluation caseId must be non-empty.",
        });
      }
      if (seenCaseIds.has(trimmedCaseId)) {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          projectId: proposal.projectId,
          message: `Duplicate matched evaluation caseId ${trimmedCaseId} rejected.`,
        });
      }
      seenCaseIds.add(trimmedCaseId);

      if (
        !Number.isFinite(outcome.baselineCostUsd) ||
        outcome.baselineCostUsd < 0 ||
        !Number.isFinite(outcome.candidateCostUsd) ||
        outcome.candidateCostUsd < 0
      ) {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          projectId: proposal.projectId,
          message: `Evaluation case ${trimmedCaseId} has invalid negative or non-finite cost.`,
        });
      }

      const matchingMember = splitManifest.members.find(
        (member) =>
          (member.entityKind === "fixture" || member.entityKind === "run") &&
          member.entityId === trimmedCaseId,
      );
      const entityKind: Extract<SplitEntityKind, "run" | "fixture"> =
        matchingMember?.entityKind === "run" ? "run" : "fixture";

      yield* dataSplit.assertEntityInRole(
        proposal.splitManifestId,
        entityKind,
        trimmedCaseId,
        "held_out_eval",
      );

      caseDiffs.push({
        caseId: TrimmedNonEmptyString.make(trimmedCaseId),
        baselinePassed: outcome.baselinePassed,
        candidatePassed: outcome.candidatePassed,
        groundTruthPassed: outcome.groundTruthPassed,
        baselineFalsePass: outcome.baselinePassed && !outcome.groundTruthPassed,
        candidateFalsePass: outcome.candidatePassed && !outcome.groundTruthPassed,
        baselineFalseFailure: !outcome.baselinePassed && outcome.groundTruthPassed,
        candidateFalseFailure: !outcome.candidatePassed && outcome.groundTruthPassed,
        baselineCostUsd: outcome.baselineCostUsd,
        candidateCostUsd: outcome.candidateCostUsd,
        ...(outcome.notes !== undefined ? { notes: outcome.notes } : {}),
        ...(outcome.baselineTrial !== undefined ? { baselineTrial: outcome.baselineTrial } : {}),
        ...(outcome.candidateTrial !== undefined ? { candidateTrial: outcome.candidateTrial } : {}),
      });
    }

    const matchedCaseCount = caseDiffs.length;
    const baselineFalsePasses = caseDiffs.filter((c) => c.baselineFalsePass).length;
    const candidateFalsePasses = caseDiffs.filter((c) => c.candidateFalsePass).length;
    const baselineFalseFailures = caseDiffs.filter((c) => c.baselineFalseFailure).length;
    const candidateFalseFailures = caseDiffs.filter((c) => c.candidateFalseFailure).length;
    const baselineMedianCostUsd = computeMedian(caseDiffs.map((c) => c.baselineCostUsd));
    const candidateMedianCostUsd = computeMedian(caseDiffs.map((c) => c.candidateCostUsd));

    // S4-19: Every held_out_eval descriptor must have an outcome; partial results cannot pass.
    const missingHeldOutDescriptor = heldOutCases.some(
      (descriptor) => !seenCaseIds.has(descriptor.caseId),
    );

    const rawVerdict = computeOfflineEvalVerdict({
      matchedCaseCount,
      minRequiredCases,
      baselineFalsePasses,
      candidateFalsePasses,
      baselineFalseFailures,
      candidateFalseFailures,
    });
    const invalidReasons = caseDiffs.length > 0 ? checkReplayIntegrity(caseDiffs) : [];
    const verdict: OfflineEvalVerdict =
      caseRunner === undefined
        ? "inconclusive"
        : invalidReasons.length > 0
          ? "invalid"
          : rawVerdict === "pass" && missingHeldOutDescriptor
            ? "inconclusive"
            : rawVerdict;

    const completedAtMs = yield* currentTimeMs(input.nowMs);
    evalSeq += 1;
    const evalId = OfflineEvalId.make(
      `eval:${sha256Short(`${proposal.proposalId}:${completedAtMs}:${evalSeq}:${NodeCrypto.randomUUID()}`)}`,
    );

    const serializedDiffs: Array<readonly [string, string]> = [];
    for (const diff of caseDiffs) {
      serializedDiffs.push([diff.caseId, yield* serializeCaseDiffOrFail(diff, proposal.projectId)]);
    }

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO factory_offline_eval_runs (
              eval_id, proposal_id, split_manifest_id, matched_case_count, min_required_cases,
              baseline_false_passes, candidate_false_passes, baseline_false_failures,
              candidate_false_failures, baseline_median_cost_usd, candidate_median_cost_usd,
              verdict, completed_at_ms, case_set_sha256, invalid_reasons_json
            ) VALUES (
              ${evalId}, ${proposal.proposalId}, ${proposal.splitManifestId}, ${matchedCaseCount},
              ${minRequiredCases}, ${baselineFalsePasses}, ${candidateFalsePasses},
              ${baselineFalseFailures}, ${candidateFalseFailures}, ${baselineMedianCostUsd},
              ${candidateMedianCostUsd}, ${verdict}, ${completedAtMs}, ${caseSetSha256},
              ${invalidReasons.length > 0 ? encodeReasonsJson(invalidReasons) : null}
            )
          `;

          for (const [caseId, diffJson] of serializedDiffs) {
            yield* sql`
              INSERT INTO factory_offline_eval_case_pairs (
                eval_id, case_id, case_diff_json
              ) VALUES (
                ${evalId}, ${caseId}, ${diffJson}
              )
            `;
          }
        }),
      )
      .pipe(
        Effect.mapError(mapStoreError("Persist offline evaluation report", proposal.projectId)),
      );

    const sortedDiffs = [...caseDiffs].toSorted((a, b) => a.caseId.localeCompare(b.caseId));
    return {
      evalId,
      proposalId: proposal.proposalId,
      splitManifestId: proposal.splitManifestId,
      matchedCaseCount,
      minRequiredCases,
      baselineFalsePasses,
      candidateFalsePasses,
      baselineFalseFailures,
      candidateFalseFailures,
      baselineMedianCostUsd,
      candidateMedianCostUsd,
      verdict,
      caseDiffs: sortedDiffs,
      completedAtMs,
      caseSetSha256,
      ...(invalidReasons.length > 0
        ? { invalidReasons: invalidReasons.map((reason) => TrimmedNonEmptyString.make(reason)) }
        : {}),
    } satisfies OfflineEvalReport;
  });

  const getReport: OfflineEvalPort["Service"]["getReport"] = Effect.fn(
    "OfflineEvaluator.getReport",
  )(function* (evalId) {
    const rows = yield* sql<OfflineEvalRunRow>`
      SELECT
        eval_id, proposal_id, split_manifest_id, matched_case_count, min_required_cases,
        baseline_false_passes, candidate_false_passes, baseline_false_failures,
        candidate_false_failures, baseline_median_cost_usd, candidate_median_cost_usd,
        verdict, completed_at_ms, case_set_sha256, invalid_reasons_json
      FROM factory_offline_eval_runs
      WHERE eval_id = ${evalId}
      LIMIT 1
    `.pipe(Effect.mapError(mapStoreError("Get offline evaluation report")));

    if (rows[0] === undefined) return Option.none();
    return Option.some(yield* hydrateReport(rows[0]));
  });

  const getLatestReportForProposal: OfflineEvalPort["Service"]["getLatestReportForProposal"] =
    Effect.fn("OfflineEvaluator.getLatestReportForProposal")(function* (proposalId) {
      const rows = yield* sql<OfflineEvalRunRow>`
        SELECT
          eval_id, proposal_id, split_manifest_id, matched_case_count, min_required_cases,
          baseline_false_passes, candidate_false_passes, baseline_false_failures,
          candidate_false_failures, baseline_median_cost_usd, candidate_median_cost_usd,
          verdict, completed_at_ms, case_set_sha256, invalid_reasons_json
        FROM factory_offline_eval_runs
        WHERE proposal_id = ${proposalId}
        ORDER BY completed_at_ms DESC, rowid DESC
        LIMIT 1
      `.pipe(Effect.mapError(mapStoreError("Get latest offline evaluation report")));

      if (rows[0] === undefined) return Option.none();
      return Option.some(yield* hydrateReport(rows[0]));
    });

  return OfflineEvalPort.of({
    evaluateProposal,
    getReport,
    getLatestReportForProposal,
  });
});

export const layerWith = (
  options?: OfflineEvaluatorOptions,
): Layer.Layer<OfflineEvalPort, never, SqlClient.SqlClient | ProposalStorePort | DataSplitPort> =>
  Layer.effect(OfflineEvalPort, make(options));

export const makeLayer = (
  caseRunner: MatchedCaseEvaluatorFn,
  options?: Omit<OfflineEvaluatorOptions, "caseRunner">,
): Layer.Layer<OfflineEvalPort, never, SqlClient.SqlClient | ProposalStorePort | DataSplitPort> =>
  layerWith({ ...options, caseRunner });

export const layer: Layer.Layer<
  OfflineEvalPort,
  never,
  SqlClient.SqlClient | ProposalStorePort | DataSplitPort
> = layerWith();
