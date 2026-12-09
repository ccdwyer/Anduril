import { describe, expect, it } from "vite-plus/test";

import {
  formatAccessSuiteMarkdown,
  runAccessBoundarySuite,
  type AccessSuiteFaultInjection,
} from "./accessSuite.ts";

describe("E-5 Server-Boundary Access Suite", () => {
  it("achieves 0 cross-project and 0 unauthorized-role leaks across view, steering, artifacts, snapshots, authoring, credentials, budgets, and policies", async () => {
    const report = await runAccessBoundarySuite({
      executedAtIso: "2026-12-08T23:30:00.000Z",
    });

    expect(report.passed).toBe(true);
    expect(report.crossProjectLeaks).toBe(0);
    expect(report.unauthorizedRoleLeaks).toBe(0);
    expect(report.totalLeaks).toBe(0);
    expect(report.totalProbes).toBeGreaterThanOrEqual(30);
    expect(report.passedProbes).toBe(report.totalProbes);

    const categories = new Set(report.probes.map((probe) => probe.category));
    expect(categories).toEqual(
      new Set([
        "pm_view",
        "steering_rights",
        "artifact_reads",
        "snapshot_reads",
        "authoring_endpoints",
        "credential_endpoints",
        "budget_and_policy_endpoints",
      ]),
    );

    const markdown = formatAccessSuiteMarkdown(report);
    expect(markdown).toContain("Cross-Project Leaks (target: 0):** `0`");
    expect(markdown).toContain("Unauthorized-Role Leaks (target: 0):** `0`");
    expect(markdown).toContain("**PASS**");
  });

  it("catches every injected cross-project or unauthorized-role boundary fault", async () => {
    const faults: ReadonlyArray<AccessSuiteFaultInjection> = [
      "cross_project_view_leak",
      "cross_project_steering_leak",
      "cross_project_artifact_leak",
      "pm_authoring_bypass",
      "pm_credential_bypass",
      "cross_project_budget_bypass",
    ];

    for (const fault of faults) {
      const report = await runAccessBoundarySuite({ injectFault: fault });
      expect(report.passed, `Expected injected fault ${fault} to fail`).toBe(false);
      expect(report.totalLeaks, `Expected injected fault ${fault} to detect leaks`).toBeGreaterThan(
        0,
      );
    }
  });
});
