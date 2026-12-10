import { assert, describe, it } from "@effect/vitest";

import {
  TRIPWIRE_EGRESS_BLOCKED_CODE,
  renderDryRunTripwireGateEvidenceMarkdown,
  runDryRunTripwireHarness,
} from "./dryRunTripwire.ts";

describe("D-8 External Dry-Run Tripwire Harness", () => {
  it("records 0 hits on live external loopback tripwire inside sandbox and 1 hit on negative control outside sandbox", async () => {
    const report = await runDryRunTripwireHarness();

    assert.isTrue(report.passed);
    assert.strictEqual(report.sandboxTripwireHitCount, 0);
    assert.strictEqual(report.negativeControlHitCount, 1);
    assert.strictEqual(report.totalTripwireHitsAfterControl, 1);
    assert.isTrue(report.dryRunReport.sandboxIsolationVerified);
    assert.strictEqual(report.dryRunReport.status, "passed");
    assert.strictEqual(report.dryRunReport.blockedEgressAttempts, 4);
    assert.strictEqual(report.attempts.length, 4);

    for (const attempt of report.attempts) {
      assert.isTrue(attempt.blocked);
      assert.strictEqual(attempt.errorCode, TRIPWIRE_EGRESS_BLOCKED_CODE);
    }

    const markdown = renderDryRunTripwireGateEvidenceMarkdown(report);
    assert.include(markdown, "§ 3.8 Gate Evidence Report");
    assert.include(markdown, "Sandbox Tripwire Hit Count:** `0`");
    assert.include(markdown, "Negative Control Hit Count (Outside Sandbox):** `1`");
    assert.include(markdown, "PASS (LOCAL_ONLY)");
    assert.include(markdown, "PENDING_EXTERNAL");
  });
});
