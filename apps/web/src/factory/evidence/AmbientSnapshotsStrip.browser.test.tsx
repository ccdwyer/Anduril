import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  DEFAULT_SNAPSHOT_BOUNDS,
  SnapshotId,
  type AmbientSnapshot,
  type SnapshotProjectConfig,
  type SnapshotRunUsage,
} from "@t3tools/contracts/factorySnapshots";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AmbientSnapshotsStrip } from "./AmbientSnapshotsStrip";

const SHA = "f".repeat(64);
const runId = FactoryRunId.make("run:1");
const projectId = ProjectId.make("proj:1");

const baseConfig: SnapshotProjectConfig = {
  projectId,
  enabled: true,
  bounds: { ...DEFAULT_SNAPSHOT_BOUNDS },
  sensitivePatterns: [TrimmedNonEmptyString.make("Keychain")],
  updatedAtMs: 1_700_000_000_000,
};

const baseUsage: SnapshotRunUsage = {
  runId,
  frames: 12,
  bytes: 4 * 1024 * 1024,
  pausedReason: null,
  updatedAtMs: 1_700_000_000_000,
};

const sampleStill: AmbientSnapshot = {
  snapshotId: SnapshotId.make("snap:1"),
  requestId: FactoryRequestId.make("req:1"),
  runId,
  projectId,
  store: "ambient",
  capturedAtMs: 1_700_000_030_000,
  trigger: "sampler_30s",
  sourceIdentity: TrimmedNonEmptyString.make("window:vite-preview"),
  frameSha256: SHA,
  bytes: 512_000,
  mimeType: TrimmedNonEmptyString.make("image/png"),
  expiresAtMs: 4_102_444_800_000,
  contentPath: TrimmedNonEmptyString.make("/api/factory/snapshots/snap%3A1/content"),
};

describe("AmbientSnapshotsStrip (B2-1)", () => {
  it("renders 'Ambient snapshot — not proof', usage bounds, and timestamped stills", async () => {
    await using screen = await render(
      <AmbientSnapshotsStrip snapshots={[sampleStill]} usage={baseUsage} config={baseConfig} />,
    );

    await expect
      .element(screen.getByTestId("ambient-not-proof-label"))
      .toHaveTextContent("Ambient snapshot: not proof");
    await expect
      .element(screen.getByTestId("ambient-usage"))
      .toHaveTextContent("12/200 · 4.0 MB/50 MB");
    await expect
      .element(screen.getByTestId("ambient-still-timestamp-snap:1"))
      .toHaveTextContent("2023-11-14 22:13:50 UTC");
  });

  it("hides stale, foreign and redirected snapshots before an image can load", async () => {
    await using screen = await render(
      <AmbientSnapshotsStrip
        usage={baseUsage}
        config={baseConfig}
        snapshots={[
          { ...sampleStill, expiresAtMs: 1_700_604_830_000 },
          { ...sampleStill, runId: FactoryRunId.make("run:other") },
          { ...sampleStill, projectId: ProjectId.make("other") },
          {
            ...sampleStill,
            contentPath: TrimmedNonEmptyString.make("https://invalid.example/image"),
          },
        ]}
      />,
    );
    expect(screen.container.querySelector("img")).toBeNull();
    expect(screen.getByRole("status").element().textContent).toContain(
      "mismatched snapshots hidden",
    );
  });

  it("displays sensitive_surface, unknown_source, and bounds_reached pause notices", async () => {
    await using screen = await render(
      <AmbientSnapshotsStrip
        snapshots={[]}
        usage={{ ...baseUsage, pausedReason: "sensitive_surface" }}
        config={baseConfig}
      />,
    );
    expect(screen.getByTestId("ambient-pause-notice").element().textContent).toContain(
      "sensitive surface",
    );

    await screen.rerender(
      <AmbientSnapshotsStrip
        snapshots={[]}
        usage={{ ...baseUsage, pausedReason: "unknown_source" }}
        config={baseConfig}
      />,
    );
    expect(screen.getByTestId("ambient-pause-notice").element().textContent).toContain(
      "unknown capture source",
    );

    await screen.rerender(
      <AmbientSnapshotsStrip
        snapshots={[]}
        usage={{ ...baseUsage, frames: 200, pausedReason: "bounds_reached" }}
        config={baseConfig}
      />,
    );
    expect(screen.getByTestId("ambient-pause-notice").element().textContent).toContain(
      "bounds reached",
    );
  });

  it("supports per-project off-switch while keeping text-only progress 100% readable", async () => {
    const onToggle = vi.fn();
    await using screen = await render(
      <AmbientSnapshotsStrip
        snapshots={[sampleStill]}
        usage={baseUsage}
        config={baseConfig}
        onToggleCapture={onToggle}
        textStatusSummary="Builder running verification checks on head deadbeef."
      />,
    );

    await userEvent.click(screen.getByTestId("ambient-capture-toggle"));
    expect(onToggle).toHaveBeenCalledWith(false);

    await screen.rerender(
      <AmbientSnapshotsStrip
        snapshots={[sampleStill]}
        usage={baseUsage}
        config={{ ...baseConfig, enabled: false }}
        onToggleCapture={onToggle}
        textStatusSummary="Builder running verification checks on head deadbeef."
      />,
    );

    expect(screen.getByTestId("ambient-pause-notice").element().textContent).toContain(
      "Text-only progress",
    );
    await expect
      .element(screen.getByTestId("ambient-text-only-summary"))
      .toHaveTextContent("Builder running verification checks on head deadbeef.");
  });
});
