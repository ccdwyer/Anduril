import { describe, expect, it } from "vite-plus/test";

import {
  R14_MAX_RECOVERY_MS,
  R19_INTERRUPTION_SCENARIOS,
  renderGateEvidenceMarkdown,
  runInterruptionDrill,
} from "./interruption-drill.ts";

describe("C1-9 R14 & R19 20-Interruption Drill Harness", () => {
  it("defines exactly 20 scripted scenarios split 10 pre-effect and 10 post-effect covering all required failure modes", () => {
    expect(R19_INTERRUPTION_SCENARIOS).toHaveLength(20);
    const pre = R19_INTERRUPTION_SCENARIOS.filter((s) => s.phase === "pre_effect");
    const post = R19_INTERRUPTION_SCENARIOS.filter((s) => s.phase === "post_effect");
    expect(pre).toHaveLength(10);
    expect(post).toHaveLength(10);

    const kinds = new Set(R19_INTERRUPTION_SCENARIOS.map((s) => s.interruptionKind));
    expect(kinds).toEqual(
      new Set([
        "worker_sigkill",
        "lease_expiry_partition",
        "race_acquire",
        "mid_step_drain",
        "mid_step_revoke",
        "host_sleep",
        "host_screen_lock",
        "host_lost_capture_permission",
        "host_simulator_contention",
        "checkpoint_reassign",
      ]),
    );
  });

  it("executes all 20 interruptions with 20/20 pass, 0 duplicate effects, 0 cross-project accesses, and recovery <= 300_000 ms", async () => {
    const report = await runInterruptionDrill();

    expect(report.passed).toBe(true);
    expect(report.totalTrials).toBe(20);
    expect(report.preEffectCount).toBe(10);
    expect(report.postEffectCount).toBe(10);
    expect(report.passedTrials).toBe(20);
    expect(report.failedTrials).toBe(0);
    expect(report.duplicateEffects).toBe(0);
    expect(report.crossProjectAccesses).toBe(0);
    expect(report.staleFenceRejections).toBe(20);
    expect(report.raceConflictsBlocked).toBe(2);
    expect(report.wipesConfirmed).toBe(2);
    expect(report.checkpointsVerified).toBe(12);
    expect(report.allWithinSla).toBe(true);
    expect(report.maxRecoveryMs).toBeLessThanOrEqual(R14_MAX_RECOVERY_MS);
    expect(report.maxRecoveryMs).toBeLessThan(10_000);

    for (const trial of report.trials) {
      expect(trial.passed, `Trial ${trial.id} failed`).toBe(true);
      expect(trial.remoteEffectsCreated).toBe(1);
      expect(trial.duplicateEffects).toBe(0);
      expect(trial.crossProjectAccesses).toBe(0);
      expect(trial.recoveryFence).toBeGreaterThan(trial.initialFence);
    }

    const markdown = renderGateEvidenceMarkdown(report);
    expect(markdown).toContain("§ 3.8 Gate Evidence Report");
    expect(markdown).toContain("`20` (10 pre / 10 post)");
    expect(markdown).toContain("R14 Duplicate PRs / Previews / Builds | `0` | `0` | PASS");
    expect(markdown).toContain("PENDING_EXTERNAL");
    // Sanitization check: never leak local user directories into gate evidence markdown.
    expect(markdown).not.toMatch(/\/Users\/[A-Za-z0-9._-]+/);
  });
});
