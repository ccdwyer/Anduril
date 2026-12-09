import { describe, expect, it } from "vite-plus/test";

import { runUpgradeKillDrill } from "./upgradeKillDrill.ts";

describe("E-9 Crash-Safe Upgrade Real SIGKILL Drill", () => {
  it("recovers cleanly after real SIGKILL mid-migration with 100% of open requests, active holds, and outbound claims intact", async () => {
    const report = await runUpgradeKillDrill();

    expect(report.passed).toBe(true);
    expect(report.terminationSignal).toBe("SIGKILL");
    expect(report.childPid).toBeGreaterThan(0);
    expect(report.recoveredFromState).toBe("migrating");
    expect(report.resumeCommitted).toBe(true);
    expect(report.integrityCheckOk).toBe(true);
    expect(report.newSchemaTablePresentAfterResume).toBe(true);
    expect(report.openRequestsAfter).toBe(report.openRequestsBefore);
    expect(report.openRequestsAfter).toBe(3);
    expect(report.activeHoldsAfter).toBe(report.activeHoldsBefore);
    expect(report.activeHoldsAfter).toBe(2);
    expect(report.outboundClaimsAfter).toBe(report.outboundClaimsBefore);
    expect(report.outboundClaimsAfter).toBe(3);
  });
});
