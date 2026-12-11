import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import {
  AnnotateScreenshotModal,
  annotateDraftStorageKey,
  type ScreenshotArtifactBinding,
} from "./AnnotateScreenshotModal";
import { markFromDrag } from "./AnnotateStage";

const SHA_1 = "e".repeat(64);
const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const DEMO_BINDING: ScreenshotArtifactBinding = {
  artifactId: "art:shot-42",
  artifactSha256: SHA_1,
  headSha: "deadbeef0042",
  buildId: "build-web-42",
  criterionId: "crit:1",
  intentRevision: 3,
  imageUrl: TINY_PNG,
  imageAlt: "Inbox screenshot",
  imageSize: { width: 400, height: 300 },
};

describe("AnnotateScreenshotModal & AnnotateStage", () => {
  it("computes normalized pin and box shapes cleanly in image space", () => {
    const view = { scale: 1, x: 0, y: 0 };
    const image = { width: 400, height: 200 };

    // Small press (< 8px) -> pin
    const pin = markFromDrag({ x: 100, y: 50 }, { x: 102, y: 52 }, view, image);
    expect(pin).toEqual({ kind: "pin", x: 0.25, y: 0.25 });

    // Large drag (>= 8px in both axes) -> normalized box
    const box = markFromDrag({ x: 40, y: 20 }, { x: 240, y: 120 }, view, image);
    expect(box).toEqual({ kind: "box", x: 0.1, y: 0.1, w: 0.5, h: 0.5 });
  });

  it("retains local drafts per (userId, artifactId), renders dispositions, and submits strictly bound payloads", async () => {
    window.localStorage.clear();
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    // Pre-populate a stored draft for (pm-alice, art:shot-42) to verify draft retention across reloads
    const storageKey = annotateDraftStorageKey("pm-alice", DEMO_BINDING.artifactId);
    window.localStorage.setItem(
      storageKey,
      JSON.stringify({
        submissionId: "sub:persisted-1",
        marks: [
          {
            id: "mark:1",
            kind: "pin",
            x: 0.5,
            y: 0.5,
            comment: "Align header badge",
          },
        ],
        note: "Check spacing on narrow viewports",
      }),
    );

    await using screen = await render(
      <AnnotateScreenshotModal
        open={true}
        userId="pm-alice"
        binding={DEMO_BINDING}
        earlierAnnotations={[
          {
            annotationId: "ann:prev",
            intentRevision: 2,
            historical: true,
            marks: [{ n: 1, kind: "pin", x: 0.2, y: 0.2, comment: "Old spacing" }],
            dispositions: [
              { markNumber: 1, result: "changed", reason: "Badge shifted to match spec." },
              { markNumber: 2, result: "unchanged", reason: "Border color stayed gray." },
              { markNumber: 3, result: "unchecked", reason: "Off-screen in capture." },
            ],
          },
        ]}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    );

    // Binding metadata visible
    const summary = screen.getByTestId("annotate-binding-summary").element().textContent;
    expect(summary).toContain("art:shot-42");
    expect(summary).toContain("deadbeef0042");
    expect(summary).toContain("build-web-42");
    expect(summary).toContain("crit:1");
    expect(summary).toContain("rev: 3");

    // Restored draft mark & comment visible
    await expect.element(screen.getByTestId("mark-comment-1")).toHaveValue("Align header badge");

    // Disposition badges (changed | unchanged | unchecked) rendered
    await expect.element(screen.getByTestId("disposition-badge-1")).toHaveTextContent("changed");
    await expect.element(screen.getByTestId("disposition-badge-2")).toHaveTextContent("unchanged");
    await expect.element(screen.getByTestId("disposition-badge-3")).toHaveTextContent("unchecked");

    // Submit sends full strict binding + normalized marks and clears local draft
    await screen.getByTestId("annotate-submit-btn").click();
    expect(onSubmit).toHaveBeenCalledWith({
      artifactId: "art:shot-42",
      artifactSha256: SHA_1,
      headSha: "deadbeef0042",
      buildId: "build-web-42",
      criterionId: "crit:1",
      intentRevision: 3,
      submissionId: "sub:persisted-1",
      marks: [{ n: 1, kind: "pin", x: 0.5, y: 0.5, comment: "Align header badge" }],
      note: "Check spacing on narrow viewports",
    });
    expect(onClose).toHaveBeenCalled();
    expect(window.localStorage.getItem(storageKey)).toBeNull();
  });

  it("isolates local drafts by userId and confirms before discarding unsent marks", async () => {
    window.localStorage.clear();
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    // Seed draft for user A only
    const keyA = annotateDraftStorageKey("pm-alice", DEMO_BINDING.artifactId);
    window.localStorage.setItem(
      keyA,
      JSON.stringify({
        submissionId: "sub:alice",
        marks: [{ id: "m1", kind: "pin", x: 0.3, y: 0.3, comment: "Alice mark" }],
        note: "",
      }),
    );

    // Render as user B -> must NOT see user A's draft
    await using screenB = await render(
      <AnnotateScreenshotModal
        open={true}
        userId="pm-bob"
        binding={DEMO_BINDING}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    );
    await expect.element(screenB.getByTestId("annotate-submit-btn")).toBeDisabled();

    // Render as user A -> cancel prompts discard confirmation
    await using screenA = await render(
      <AnnotateScreenshotModal
        open={true}
        userId="pm-alice"
        binding={DEMO_BINDING}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    );
    await screenA.getByTestId("annotate-cancel-btn").click();
    await expect.element(screenA.getByTestId("annotate-discard-confirm")).toBeVisible();
    await screenA.getByTestId("confirm-discard-btn").click();
    expect(onClose).toHaveBeenCalled();
    expect(window.localStorage.getItem(keyA)).toBeNull();
  });
});
