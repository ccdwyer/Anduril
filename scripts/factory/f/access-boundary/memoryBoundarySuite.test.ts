import { describe, expect, it } from "vite-plus/test";

import { runMemoryBoundarySuite } from "./memoryBoundarySuite.ts";

describe("Milestone F (F-3) Decision Memory Access Boundary Suite", () => {
  it("achieves zero cross-project, unauthorized-role, superseded, and post-purge FTS5 leaks across all roles and adversarial queries", async () => {
    const report = await runMemoryBoundarySuite({
      executedAtIso: "2026-12-09T00:00:00.000Z",
    });

    expect(report.passed).toBe(true);
    expect(report.crossProjectLeaks).toBe(0);
    expect(report.unauthorizedRoleLeaks).toBe(0);
    expect(report.supersededLeaks).toBe(0);
    expect(report.postPurgeLeaks).toBe(0);
    expect(report.totalProbes).toBeGreaterThanOrEqual(300);
    expect(report.passedProbes).toBe(report.totalProbes);

    // Verify every required probe category was exercised.
    const categories = new Set(report.probes.map((probe) => probe.category));
    expect(categories.has("project_isolation")).toBe(true);
    expect(categories.has("restricted_role_gate")).toBe(true);
    expect(categories.has("prompt_injection")).toBe(true);
    expect(categories.has("superseded_exclusion")).toBe(true);
    expect(categories.has("protection_mutation_gate")).toBe(true);
    expect(categories.has("disabled_project")).toBe(true);
    expect(categories.has("post_purge_fts5")).toBe(true);

    // Verify Markdown report summary is formatted cleanly.
    expect(report.markdownSummary).toContain("Status: **PASS**");
    expect(report.markdownSummary).toContain("Cross-Project Leaks: **0**");
    expect(report.markdownSummary).toContain("Unauthorized Role Leaks: **0**");
    expect(report.markdownSummary).toContain("Superseded Leaks: **0**");
    expect(report.markdownSummary).toContain("Post-Purge FTS5 Leaks: **0**");
  });
});
