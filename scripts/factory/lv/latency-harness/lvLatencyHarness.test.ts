import {
  LIVE_VIEWING_TRIAL_TARGET_P95_MS,
  LiveViewingPathMeasurement,
} from "@t3tools/contracts/factoryLiveViewing";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_LV2_INCLUDED_SAMPLES_PER_PATH,
  DEFAULT_LV2_INTENTIONAL_DISCONNECT_TRIALS_PER_PATH,
  computeNearestRankP95,
  renderLvLatencyEvidenceMarkdown,
  runLvLatencyHarness,
} from "./lvLatencyHarness.ts";

const isValidMeasurement = Schema.is(LiveViewingPathMeasurement);

describe("LV-2 § 3.8 Independent Local vs Relayed Latency Harness", () => {
  it("measures >= 100 independent local and >= 100 independent relayed loopback trials with intentional-disconnect exclusions and LOCAL_ONLY evidence", async () => {
    const report = await runLvLatencyHarness();

    expect(report.passed).toBe(true);
    expect(report.usesProductionServices).toBe(true);
    expect(report.intentionalDisconnectsExecuted).toBe(
      DEFAULT_LV2_INTENTIONAL_DISCONNECT_TRIALS_PER_PATH * 2,
    );
    expect(report.certificationStatus).toBe("LOCAL_ONLY");
    expect(report.externalTrialsStatus).toBe("PENDING_EXTERNAL");
    expect(report.releaseGateClaimed).toBe(false);
    expect(report.independentDistributionsVerified).toBe(true);
    expect(report.targetP95Ms).toBe(LIVE_VIEWING_TRIAL_TARGET_P95_MS);

    expect(isValidMeasurement(report.local)).toBe(true);
    expect(isValidMeasurement(report.relayed)).toBe(true);

    // Local independent distribution (>= 100 included samples + 3 excluded intentional disconnects).
    expect(report.local.networkPath).toBe("local");
    expect(report.local.includedSamples).toBe(DEFAULT_LV2_INCLUDED_SAMPLES_PER_PATH);
    expect(report.local.excludedCount).toBe(DEFAULT_LV2_INTENTIONAL_DISCONNECT_TRIALS_PER_PATH);
    expect(report.local.exclusionsByReason["intentional_disconnect"]).toBe(
      DEFAULT_LV2_INTENTIONAL_DISCONNECT_TRIALS_PER_PATH,
    );
    expect(report.local.totalTrials).toBe(
      DEFAULT_LV2_INCLUDED_SAMPLES_PER_PATH + DEFAULT_LV2_INTENTIONAL_DISCONNECT_TRIALS_PER_PATH,
    );
    expect(report.local.p95Ms).toBeLessThan(LIVE_VIEWING_TRIAL_TARGET_P95_MS);
    expect(report.local.passed).toBe(true);

    // Relayed independent distribution (>= 100 included samples + 3 excluded intentional disconnects).
    expect(report.relayed.networkPath).toBe("relayed");
    expect(report.relayed.includedSamples).toBe(DEFAULT_LV2_INCLUDED_SAMPLES_PER_PATH);
    expect(report.relayed.excludedCount).toBe(DEFAULT_LV2_INTENTIONAL_DISCONNECT_TRIALS_PER_PATH);
    expect(report.relayed.exclusionsByReason["intentional_disconnect"]).toBe(
      DEFAULT_LV2_INTENTIONAL_DISCONNECT_TRIALS_PER_PATH,
    );
    expect(report.relayed.totalTrials).toBe(
      DEFAULT_LV2_INCLUDED_SAMPLES_PER_PATH + DEFAULT_LV2_INTENTIONAL_DISCONNECT_TRIALS_PER_PATH,
    );
    expect(report.relayed.p95Ms).toBeLessThan(LIVE_VIEWING_TRIAL_TARGET_P95_MS);
    expect(report.relayed.passed).toBe(true);

    // Real loopback HMAC relay & viewer receiver accounted for every included frame.
    expect(report.relayVerifiedFrames).toBe(DEFAULT_LV2_INCLUDED_SAMPLES_PER_PATH);
    expect(report.relayRejectedFrames).toBe(0);
    expect(report.viewerVerifiedFrames).toBe(DEFAULT_LV2_INCLUDED_SAMPLES_PER_PATH * 2);

    // Clock-offset sync measured per session.
    expect(report.localClockSync.probes).toBe(5);
    expect(report.relayedClockSync.probes).toBe(5);
    expect(Number.isFinite(report.localClockSync.offsetMs)).toBe(true);
    expect(Number.isFinite(report.relayedClockSync.offsetMs)).toBe(true);

    // Evidence Markdown is sanitized, marks LOCAL_ONLY + PENDING_EXTERNAL, and never claims gate passed.
    expect(report.evidenceSha256).toHaveLength(64);
    expect(report.evidenceMarkdown).toContain("LOCAL_ONLY");
    expect(report.evidenceMarkdown).toContain("PENDING_EXTERNAL");
    expect(report.evidenceMarkdown).toContain("Release Gate Claimed:** `false`");
    expect(report.evidenceMarkdown).toContain("intentional_disconnect=3");
    const forbiddenHomePrefix = ["", "Users", ""].join("/");
    expect(report.evidenceMarkdown).not.toContain(forbiddenHomePrefix);
  });

  it("records individual misses with traceIds and fails when relayed latency exceeds targetP95Ms", async () => {
    const report = await runLvLatencyHarness({
      includedSamplesPerPath: 10,
      intentionalDisconnectTrialsPerPath: 1,
      targetP95Ms: 5,
      relayHopSimulatedDelayMs: 12,
      framePayloadBytes: 1_024,
    });

    expect(report.local.includedSamples).toBe(10);
    expect(report.relayed.includedSamples).toBe(10);
    expect(report.relayed.passed).toBe(false);
    expect(report.passed).toBe(false);
    expect(report.relayed.missCount).toBeGreaterThan(0);
    expect(report.relayed.misses.length).toBe(report.relayed.missCount);
    for (const miss of report.relayed.misses) {
      expect(miss.latencyMs).toBeGreaterThan(5);
      expect(miss.traceId).toContain("lv2-relayed-trial-");
    }

    const rendered = renderLvLatencyEvidenceMarkdown(report);
    expect(rendered).toContain("FAIL (LOCAL_ONLY)");
    expect(rendered).toContain(report.relayed.misses[0]!.traceId);
    expect(computeNearestRankP95([10, 20, 30, 40, 50])).toBe(50);
  });
});
