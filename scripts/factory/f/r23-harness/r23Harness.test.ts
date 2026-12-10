import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";

import { runR23Harness } from "./r23Harness.ts";

describe("Milestone F (R23) End-to-End Qualification Harness", () => {
  it("executes the full 2-class improvement loop on REAL Milestone F SQLite services with auto and manual rollback and emits LOCAL_ONLY evidence", async () => {
    const report = await runR23Harness({ baseTimeMs: 1_700_000_000_000 });

    expect(report.usesProductionServices).toBe(true);
    expect(report.passed).toBe(true);
    expect(report.certificationStatus).toBe("LOCAL_ONLY");
    expect(report.externalSignOffStatus).toBe("PENDING_EXTERNAL");
    expect(report.milestoneGateClaimed).toBe(false);

    expect(report.splitOverlapRejected).toBe(true);
    expect(report.selfBlessingFixtureRejected).toBe(true);
    expect(report.selfBlessingEvaluatorRejected).toBe(true);
    expect(report.falsePassIncreaseRejectedDespiteHalfCost).toBe(true);
    expect(report.sparseMatchedCasesInconclusive).toBe(true);
    expect(report.unapprovedPromotionBlocked).toBe(true);

    expect(report.failureClasses).toHaveLength(2);
    const [class1, class2] = report.failureClasses;
    expect(class1).toBeDefined();
    expect(class2).toBeDefined();

    // Class 1: automatic rollback on 1st false pass; real pre-rollout baseline (5 runs, 3 matching sig1 -> 0.6).
    expect(class1!.attributedRunCount).toBe(3);
    expect(class1!.passingEvalVerdict).toBe("pass");
    expect(class1!.ownerApprovedScope).toBe("single_project");
    expect(class1!.nonCanaryControlUnaffected).toBe(true);
    expect(class1!.finalRolloutStatus).toBe("auto_rolled_back");
    expect(class1!.rollbackRestoredVersion).toBe(1);
    expect(class1!.outcomeReport.baselineRunCount).toBe(5);
    expect(class1!.outcomeReport.baselineRecurrenceRate).toBeCloseTo(0.6, 5);
    expect(class1!.outcomeReport.promotedRunCount).toBe(2);
    expect(class1!.outcomeReport.promotedFalsePasses).toBe(1);

    // Class 2: manual owner rollback; real pre-rollout baseline (5 runs, 2 matching sig2 -> 0.4).
    expect(class2!.attributedRunCount).toBe(2);
    expect(class2!.passingEvalVerdict).toBe("pass");
    expect(class2!.ownerApprovedScope).toBe("cross_project_sanitized");
    expect(class2!.nonCanaryControlUnaffected).toBe(true);
    expect(class2!.finalRolloutStatus).toBe("manual_rolled_back");
    expect(class2!.rollbackRestoredVersion).toBe(1);
    expect(class2!.outcomeReport.baselineRunCount).toBe(5);
    expect(class2!.outcomeReport.baselineRecurrenceRate).toBeCloseTo(0.4, 5);
    expect(class2!.outcomeReport.promotedRunCount).toBe(2);
    expect(class2!.outcomeReport.promotedFalsePasses).toBe(0);

    // Evidence report is strictly sanitized and marks Part B PENDING_EXTERNAL.
    expect(report.evidenceSha256).toHaveLength(64);
    expect(report.evidenceMarkdown).toContain("LOCAL_ONLY");
    expect(report.evidenceMarkdown).toContain("PENDING_EXTERNAL");
    const forbiddenHomePrefix = ["", "Users", ""].join("/");
    expect(report.evidenceMarkdown).not.toContain(forbiddenHomePrefix);
  });

  it("S4-07: proves the harness runs real OfflineEvaluator by failing when an evaluator fault is injected", async () => {
    await expect(
      runR23Harness({
        baseTimeMs: 1_700_000_000_000,
        caseRunnerOverride: () => Effect.succeed([]),
      }),
    ).rejects.toThrow();
  });
});
