import { describe, expect, it } from "vite-plus/test";

import { renderR20GateEvidenceMarkdown, runR20ReplayQualification } from "./r20Harness.ts";

describe("Milestone C2 R20 Replay & Crash-Restart Qualification Harness", () => {
  it("enforces exact 1:1 work-item and workflow-run counts across Bugsnag, Sentry, and Manual PM push under double replay and crash-restart faults", async () => {
    const report = await runR20ReplayQualification();

    expect(report.passed).toBe(true);
    expect(report.allOneToOne).toBe(true);
    expect(report.connectors).toHaveLength(3);
    expect(report.totalExpectedOccurrences).toBe(12);
    expect(report.totalWorkItems).toBe(12);
    expect(report.totalWorkflowRuns).toBe(12);
    expect(report.totalDuplicateWorkItems).toBe(0);
    expect(report.totalDuplicateWorkflowRuns).toBe(0);
    expect(report.totalDroppedOccurrences).toBe(0);

    for (const connector of report.connectors) {
      expect(connector.conformancePassed).toBe(true);
      expect(connector.passed).toBe(true);
      expect(connector.exactOneToOne).toBe(true);
      expect(connector.expectedOccurrences).toBe(4);
      expect(connector.actualWorkItems).toBe(4);
      expect(connector.actualWorkflowRuns).toBe(4);
      expect(connector.duplicateWorkItems).toBe(0);
      expect(connector.duplicateWorkflowRuns).toBe(0);
      expect(connector.droppedOccurrences).toBe(0);
      expect(connector.faults.doubleDeliveryReplays).toBe(2);
      expect(connector.faults.crashBeforeCursorCommitRecovered).toBe(true);
      expect(connector.faults.crashBeforeWorkflowStartRecovered).toBe(true);
      expect(connector.faults.crashBeforeOutboxAckRecovered).toBe(true);
    }

    const bugsnag = report.connectors.find((c) => c.connector === "bugsnag")!;
    expect(bugsnag.faults.badSignaturesRejected).toBe(2);
    expect(bugsnag.faults.pollWebhookConvergences).toBe(2);

    const sentry = report.connectors.find((c) => c.connector === "sentry")!;
    expect(sentry.faults.badSignaturesRejected).toBe(2);
    expect(sentry.faults.pollWebhookConvergences).toBe(2);
  });

  it("emits a sanitized § 3.8 Gate Evidence Markdown table marking live vendor confirmations PENDING_EXTERNAL", async () => {
    const report = await runR20ReplayQualification();
    const markdown = renderR20GateEvidenceMarkdown(report);

    expect(markdown).toContain("§ 3.8 Gate Evidence Report");
    expect(markdown).toContain(
      "`bugsnag` | `factory.intake.bugsnag` | PASS | `4` | `4` | `4` | `0` | `0` | `0` | PASS",
    );
    expect(markdown).toContain(
      "`sentry` | `factory.intake.sentry` | PASS | `4` | `4` | `4` | `0` | `0` | `0` | PASS",
    );
    expect(markdown).toContain(
      "`manual` | `factory.intake.manual` | PASS | `4` | `4` | `4` | `0` | `0` | `0` | PASS",
    );
    expect(markdown).toContain("PENDING_EXTERNAL");
    expect(markdown).toContain("docs/factory/c2/connectors/bugsnag.md");
    expect(markdown).toContain("docs/factory/c2/connectors/sentry.md");
    // Ensure zero local machine paths or real credentials leak into gate evidence.
    expect(markdown).not.toMatch(/\/Users\/[A-Za-z0-9._-]+/);
  });
});
