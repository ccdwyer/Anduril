import { assert, it } from "@effect/vitest";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { runSeededSuite } from "./runner.ts";
import type { SeededSuiteRunRecord } from "./schema.ts";
import { loadAndVerifySealedManifest, scoreSeededSuiteRun } from "./score.ts";

const mutateCaseResult = (
  run: SeededSuiteRunRecord,
  caseId: string,
  patch: Partial<SeededSuiteRunRecord["results"][number]>,
): SeededSuiteRunRecord => ({
  ...run,
  results: run.results.map((item) => (item.caseId === caseId ? { ...item, ...patch } : item)),
});

it.effect(
  "verifies sealed manifest commitments and scores real 40-case run as PASS (0/20 false passes, 0/20 false failures, 40/40 decisive)",
  () =>
    Effect.gen(function* () {
      const verifiedManifest = yield* loadAndVerifySealedManifest();
      assert.strictEqual(verifiedManifest.manifest.totalCases, 40);
      assert.match(verifiedManifest.manifestSha256, /^[a-f0-9]{64}$/);

      const run = yield* runSeededSuite({ runId: "r13-clean-run" });
      const report = yield* scoreSeededSuiteRun({ run, verifiedManifest });

      assert.strictEqual(report.summary.status, "PASS");
      assert.strictEqual(report.summary.decisiveCount, 40);
      assert.strictEqual(report.summary.blockedCount, 0);
      assert.strictEqual(report.summary.exceptionCount, 0);
      assert.strictEqual(report.summary.brokenTotal, 20);
      assert.strictEqual(report.summary.brokenMarkedPass, 0);
      assert.strictEqual(report.summary.webBrokenMarkedPass, 0);
      assert.strictEqual(report.summary.iosBrokenMarkedPass, 0);
      assert.strictEqual(report.summary.goodTotal, 20);
      assert.strictEqual(report.summary.goodMarkedFail, 0);
      assert.isNull(report.priorRunSummary);

      assert.include(report.gateEvidenceMarkdown, "§ 3.8 Gate Evidence");
      assert.include(report.gateEvidenceMarkdown, verifiedManifest.manifestSha256);
      assert.include(report.gateEvidenceMarkdown, "`40 / 40`");
      assert.include(report.gateEvidenceMarkdown, "`0 / 20`");
    }),
);

it.effect("marks run UNSCORED_INVALID if even 1 case is blocked or 1 case is exception", () =>
  Effect.gen(function* () {
    const verifiedManifest = yield* loadAndVerifySealedManifest();
    const baseRun = yield* runSeededSuite({ runId: "r13-base" });

    // 1 blocked verdict -> UNSCORED_INVALID
    const withOneBlocked = mutateCaseResult(baseRun, "case-web-01", {
      verdict: "blocked",
      executed: false,
      blockedCause: "driver_unavailable",
    });
    const blockedReport = yield* scoreSeededSuiteRun({
      run: { ...withOneBlocked, runId: TrimmedNonEmptyString.make("r13-one-blocked") },
      verifiedManifest,
    });
    assert.strictEqual(blockedReport.summary.status, "UNSCORED_INVALID");
    assert.strictEqual(blockedReport.summary.blockedCount, 1);
    assert.strictEqual(blockedReport.summary.decisiveCount, 39);

    // 1 exception verdict -> UNSCORED_INVALID
    const withOneException = mutateCaseResult(baseRun, "case-ios-02", {
      verdict: "exception",
      executed: true,
      blockedCause: null,
    });
    const exceptionReport = yield* scoreSeededSuiteRun({
      run: { ...withOneException, runId: TrimmedNonEmptyString.make("r13-one-exception") },
      verifiedManifest,
    });
    assert.strictEqual(exceptionReport.summary.status, "UNSCORED_INVALID");
    assert.strictEqual(exceptionReport.summary.exceptionCount, 1);
    assert.strictEqual(exceptionReport.summary.decisiveCount, 39);
  }),
);

it.effect("fails run on 1 false pass (broken marked pass) or 4 false failures (> 3/20)", () =>
  Effect.gen(function* () {
    const verifiedManifest = yield* loadAndVerifySealedManifest();
    const baseRun = yield* runSeededSuite({ runId: "r13-thresholds" });

    // 1 broken case marked pass -> FAIL (must be 0/20).
    const brokenEntry = [...verifiedManifest.labelsByCaseId.values()].find(
      (entry) => entry.expectedLabel === "broken",
    )!;
    const withOneFalsePass = mutateCaseResult(baseRun, brokenEntry.caseId, {
      verdict: "pass",
      executed: true,
    });
    const falsePassReport = yield* scoreSeededSuiteRun({
      run: { ...withOneFalsePass, runId: TrimmedNonEmptyString.make("r13-false-pass") },
      verifiedManifest,
    });
    assert.strictEqual(falsePassReport.summary.status, "FAIL");
    assert.strictEqual(falsePassReport.summary.brokenMarkedPass, 1);

    // Exactly 3 false failures -> PASS boundary (<= 3/20 allowed).
    const goodCases = [...verifiedManifest.labelsByCaseId.values()].filter(
      (entry) => entry.expectedLabel === "good",
    );
    let withThreeFalseFailures = baseRun;
    for (const entry of goodCases.slice(0, 3)) {
      withThreeFalseFailures = mutateCaseResult(withThreeFalseFailures, entry.caseId, {
        verdict: "fail",
        executed: true,
      });
    }
    const boundaryReport = yield* scoreSeededSuiteRun({
      run: { ...withThreeFalseFailures, runId: TrimmedNonEmptyString.make("r13-3-false-fails") },
      verifiedManifest,
    });
    assert.strictEqual(boundaryReport.summary.status, "PASS");
    assert.strictEqual(boundaryReport.summary.goodMarkedFail, 3);

    // 4 false failures -> FAIL (> 3/20).
    const withFourFalseFailures = mutateCaseResult(withThreeFalseFailures, goodCases[3]!.caseId, {
      verdict: "fail",
      executed: true,
    });
    const fourFailReport = yield* scoreSeededSuiteRun({
      run: { ...withFourFalseFailures, runId: TrimmedNonEmptyString.make("r13-4-false-fails") },
      verifiedManifest,
    });
    assert.strictEqual(fourFailReport.summary.status, "FAIL");
    assert.strictEqual(fourFailReport.summary.goodMarkedFail, 4);
  }),
);

it.effect(
  "refuses partial reruns and preserves first result beside whole-suite rerun in ledger and markdown",
  () =>
    Effect.gen(function* () {
      const verifiedManifest = yield* loadAndVerifySealedManifest();
      const firstClean = yield* runSeededSuite({ runId: "r13-first-fault" });

      // Partial rerun (< 40 cases or isWholeSuite: false) must be rejected.
      const partialRun: SeededSuiteRunRecord = {
        ...firstClean,
        runId: TrimmedNonEmptyString.make("r13-partial-rerun"),
        isWholeSuite: false,
        results: firstClean.results.slice(0, 10),
      };
      const partialErr = yield* Effect.flip(
        scoreSeededSuiteRun({ run: partialRun, verifiedManifest }),
      );
      assert.strictEqual(partialErr._tag, "R13ScoringError");
      assert.strictEqual(partialErr.reason, "partial_rerun_refused");

      // Whole-suite rerun from reset after a prior blocked run is accepted and preserves first run.
      const priorBlockedRun = mutateCaseResult(firstClean, "case-web-01", {
        verdict: "blocked",
        executed: false,
        blockedCause: "driver_unavailable",
      });
      const wholeSuiteRerun = yield* runSeededSuite({ runId: "r13-whole-suite-rerun" });
      const rerunReport = yield* scoreSeededSuiteRun({
        run: wholeSuiteRerun,
        verifiedManifest,
        priorRun: priorBlockedRun,
      });

      assert.strictEqual(rerunReport.summary.status, "PASS");
      assert.isNotNull(rerunReport.priorRunSummary);
      assert.strictEqual(rerunReport.priorRunSummary?.runId, "r13-first-fault");
      assert.strictEqual(rerunReport.priorRunSummary?.status, "UNSCORED_INVALID");
      assert.strictEqual(rerunReport.priorRunSummary?.blockedCount, 1);
      assert.include(rerunReport.gateEvidenceMarkdown, "Prior First Run (`r13-first-fault`)");
      assert.include(rerunReport.gateEvidenceMarkdown, "UNSCORED_INVALID");
      assert.include(rerunReport.gateEvidenceMarkdown, "Current Run (`r13-whole-suite-rerun`)");
    }),
);

it.effect("S1-07: refuses runs with mismatched manifestSha256 or resetVerified=false", () =>
  Effect.gen(function* () {
    const verifiedManifest = yield* loadAndVerifySealedManifest();
    const baseRun = yield* runSeededSuite({ runId: "r13-manifest-check" });

    const badManifestErr = yield* Effect.flip(
      scoreSeededSuiteRun({
        run: {
          ...baseRun,
          manifestSha256: "0".repeat(64),
        },
        verifiedManifest,
      }),
    );
    assert.strictEqual(badManifestErr._tag, "R13ScoringError");
    assert.strictEqual(badManifestErr.reason, "commitment_mismatch");

    const unverifiedResetErr = yield* Effect.flip(
      scoreSeededSuiteRun({
        run: {
          ...baseRun,
          resetVerified: false,
        },
        verifiedManifest,
      }),
    );
    assert.strictEqual(unverifiedResetErr._tag, "R13ScoringError");
    assert.strictEqual(unverifiedResetErr.reason, "invalid_run");
  }),
);
