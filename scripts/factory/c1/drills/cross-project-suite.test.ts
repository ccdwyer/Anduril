import { describe, expect, it } from "vite-plus/test";

import {
  formatCrossProjectMarkdown,
  runCrossProjectIsolationSuite,
} from "./cross-project-suite.ts";

describe("C1-5 Cross-Project Isolation Suite (R14)", () => {
  it("achieves 0 cross-project accesses across filesystem, env, interactive slot, and HTTP ACL probes", async () => {
    const report = await runCrossProjectIsolationSuite({
      os: "macos",
      supportsOsUserPerProject: true,
      supportsExclusiveInteractiveSlot: true,
    });

    expect(report.passed).toBe(true);
    expect(report.crossProjectAccesses).toBe(0);
    expect(report.totalProbes).toBeGreaterThanOrEqual(9);
    expect(report.blockedProbes).toBe(report.totalProbes);
    expect(report.recommendedIsolationMode).toBe("os_user_and_exclusive_slot");

    const categories = new Set(report.probes.map((probe) => probe.category));
    expect(categories).toEqual(
      new Set([
        "filesystem",
        "environment_and_credentials",
        "interactive_residue",
        "artifact_http_acl",
      ]),
    );

    const markdown = formatCrossProjectMarkdown(report);
    expect(markdown).toContain("Cross-Project Accesses (R14 target: 0):** `0`");
    expect(markdown).toContain("PASS");
  });

  it("automatically falls back to one_worker_per_project on Linux hosts without OS user switching and maintains 0 leaks", async () => {
    const report = await runCrossProjectIsolationSuite({
      os: "linux",
      supportsOsUserPerProject: false,
      supportsExclusiveInteractiveSlot: true,
    });

    expect(report.passed).toBe(true);
    expect(report.crossProjectAccesses).toBe(0);
    expect(report.recommendedIsolationMode).toBe("one_worker_per_project");
  });

  it("detects and fails on injected filesystem, env, interactive residue, or HTTP ACL isolation faults", async () => {
    for (const fault of [
      "world_readable_workspace",
      "env_secret_leak",
      "interactive_residue_leak",
      "artifact_http_acl_bypass",
    ] as const) {
      const report = await runCrossProjectIsolationSuite({
        os: "linux",
        injectFault: fault,
      });
      expect(report.passed, `Expected fault ${fault} to fail suite`).toBe(false);
      expect(
        report.crossProjectAccesses,
        `Expected fault ${fault} to report leaks`,
      ).toBeGreaterThan(0);
    }
  });
});
