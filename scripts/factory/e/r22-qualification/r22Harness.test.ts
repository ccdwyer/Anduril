import { describe, expect, it } from "vite-plus/test";

import {
  R22_PROVIDER_FAMILIES,
  checkR22Enrollment,
  checkR22RoleEligibility,
  makeDefaultR22LoopbackDrivers,
  renderR22CompatibilityMatrixMarkdown,
  renderR22GateEvidenceMarkdown,
  runR22QualificationHarness,
} from "./r22Harness.ts";

describe("Milestone E R22 5-Provider-Family Qualification Harness", () => {
  it("qualifies all 5 provider families in autonomous loopback mode and enforces Meta Muse, Gemini, noninteractive, Windows, and Android invariants", () => {
    const report = runR22QualificationHarness();

    expect(report.passed).toBe(true);
    expect(report.providerResults).toHaveLength(5);
    expect(report.providerResults.map((r) => r.family)).toEqual([...R22_PROVIDER_FAMILIES]);

    // Every autonomous loopback run is explicitly tagged PENDING_EXTERNAL for live sign-off.
    for (const res of report.providerResults) {
      expect(res.liveExternalStatus).toBe("PENDING_EXTERNAL");
      expect(res.enrollment.accepted).toBe(true);
      expect(res.matrixRow).not.toBeNull();
    }

    // Meta Muse Code binary-only enrollment MUST be rejected.
    expect(report.metaMuseBinaryOnlyRejected).toBe(true);
    const museResult = report.providerResults.find((r) => r.family === "meta_muse_code");
    expect(museResult?.assignedTrack).toBe("noninteractive");
    expect(museResult?.matrixRow?.profile?.supportedRoles).not.toContain("builder");

    // Noninteractive harness MUST be hard-refused for interactive builder role.
    expect(report.noninteractiveBuilderRefused).toBe(true);
    expect(report.noninteractiveRefusalReason).toBe("noninteractive_builder_forbidden");

    // Google Gemini records exact modelId and refuses unconsented enrollment.
    expect(report.geminiUnconsentedRejected).toBe(true);
    const geminiResult = report.providerResults.find((r) => r.family === "google_gemini");
    expect(geminiResult?.matrixRow?.profile?.modelId).toBe("gemini-2.5-pro");

    // Unexecuted (harness, os) pairs read strictly `untested` (10 of 15 cells when only macos ran).
    expect(report.matrixRows).toHaveLength(15);
    const untestedRows = report.matrixRows.filter((r) => r.status === "untested");
    expect(untestedRows).toHaveLength(10);
    for (const row of untestedRows) {
      expect(row.profile).toBeNull();
    }

    // Windows browser worker & Android verifier autonomous checks pass while remaining PENDING_EXTERNAL.
    expect(report.windowsCheck.passed).toBe(true);
    expect(report.windowsCheck.advertisedCapabilities).toEqual([
      "os.windows",
      "browser.chromium",
      "node.build",
    ]);
    expect(report.windowsCheck.rejectedIosSimulator).toBe(true);
    expect(report.windowsCheck.rejectedSession0).toBe(true);
    expect(report.windowsCheck.liveExternalStatus).toBe("PENDING_EXTERNAL");

    expect(report.androidCheck.passed).toBe(true);
    expect(report.androidCheck.backNavigationPoppedActivity).toBe(true);
    expect(report.androidCheck.iosVerdictRejectedForAndroidCriterion).toBe(true);
    expect(report.androidCheck.liveExternalStatus).toBe("PENDING_EXTERNAL");
  });

  it("rejects Google Gemini missing modelId and verifies direct role eligibility checks", () => {
    const geminiDriver = makeDefaultR22LoopbackDrivers("linux").find(
      (d) => d.family === "google_gemini",
    )!;
    const missingModel = checkR22Enrollment({ ...geminiDriver, modelId: null });
    expect(missingModel.accepted).toBe(false);
    expect(missingModel.reason).toBe("missing_model_id");

    const report = runR22QualificationHarness();
    const untestedRow = report.matrixRows.find((r) => r.status === "untested")!;
    expect(checkR22RoleEligibility(untestedRow, "builder", true)).toEqual({
      eligible: false,
      reason: "not_found",
    });

    const museRow = report.matrixRows.find(
      (r) => r.family === "meta_muse_code" && r.profile !== null,
    )!;
    expect(checkR22RoleEligibility(museRow, "builder", true)).toEqual({
      eligible: false,
      reason: "noninteractive_builder_forbidden",
    });
    expect(checkR22RoleEligibility(museRow, "reviewer", false)).toEqual({
      eligible: true,
      reason: null,
    });
  });

  it("emits sanitized § 3.8 Gate Evidence & tested-only Compatibility Matrix Markdown with zero local paths", () => {
    const report = runR22QualificationHarness();
    const gateMd = renderR22GateEvidenceMarkdown(report);
    const matrixMd = renderR22CompatibilityMatrixMarkdown(report);

    expect(gateMd).toContain("§ 3.8 Gate Evidence Report");
    expect(gateMd).toContain("PASS (LOCAL_ONLY)");
    expect(gateMd).toContain("PENDING_EXTERNAL");
    expect(gateMd).toContain("noninteractive_builder_forbidden");
    expect(gateMd).toContain("docs/factory/e/platforms/compatibility-matrix.md");
    expect(gateMd).not.toMatch(/\/Users\/[A-Za-z0-9._-]+/);

    expect(matrixMd).toContain("Provider & Platform Compatibility Matrix");
    expect(matrixMd).toContain("`anthropic_claude_code`");
    expect(matrixMd).toContain("`openai_codex`");
    expect(matrixMd).toContain("`xai_grok_build`");
    expect(matrixMd).toContain("`meta_muse_code`");
    expect(matrixMd).toContain("`google_gemini`");
    expect(matrixMd).toContain("`untested`");
    expect(matrixMd).toContain("`PENDING_EXTERNAL`");
    expect(matrixMd).toContain("`gemini-2.5-pro`");
    expect(matrixMd).not.toMatch(/\/Users\/[A-Za-z0-9._-]+/);
  });
});
