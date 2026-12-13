import "../../index.css";
import { userEvent } from "vite-plus/test/browser";

import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import {
  AnnotateScreenshotModal,
  annotateDraftStorageKey,
  type ScreenshotArtifactBinding,
} from "./AnnotateScreenshotModal";
import { markFromDrag } from "./AnnotateStage";

const canvas = document.createElement("canvas");
canvas.width = 400;
canvas.height = 200;
const ctx = canvas.getContext("2d")!;
ctx.fillStyle = "#f3f6fa";
ctx.fillRect(0, 0, 400, 200);
ctx.fillStyle = "#223553";
ctx.fillRect(0, 0, 400, 44);
ctx.font = "bold 16px system-ui";
ctx.fillStyle = "white";
ctx.fillText("Inbox", 20, 28);
ctx.fillStyle = "#223553";
ctx.fillText("Review build 42", 20, 93);
const bytes = Uint8Array.from(atob(canvas.toDataURL().split(",")[1]!), (c) => c.charCodeAt(0));
const SHA_1 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
  b.toString(16).padStart(2, "0"),
).join("");
const mockScreenshot = () =>
  vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(
      async () => new Response(bytes, { headers: { "content-type": "image/png" } }),
    );

const DEMO_BINDING: ScreenshotArtifactBinding = {
  artifactId: "art:shot-42",
  artifactSha256: SHA_1,
  headSha: "deadbeef0042",
  buildId: "build-web-42",
  criterionId: "crit:1",
  intentRevision: 3,
  imageUrl: "/api/factory/evidence/art%3Ashot-42/content",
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
    using _network = mockScreenshot();
    window.localStorage.clear();
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    // Pre-populate a stored draft for (pm-alice, art:shot-42) to verify draft retention across reloads
    const storageKey = annotateDraftStorageKey("pm-alice", DEMO_BINDING);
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
            marks: [
              { n: 1, kind: "pin", x: 0.2, y: 0.2, comment: "Old spacing" },
              { n: 2, kind: "pin", x: 0.3, y: 0.2, comment: "Darken border" },
              { n: 3, kind: "pin", x: 0.4, y: 0.2, comment: "Show subtotal" },
            ],
            dispositions: [
              { markNumber: 1, result: "changed", reason: "Badge shifted to match spec." },
              { markNumber: 2, result: "unchanged", reason: "Border color stayed gray." },
              { markNumber: 3, result: "unchecked", reason: "Off-screen in capture." },
            ],
          },
          {
            annotationId: "ann:pending",
            intentRevision: 2,
            historical: false,
            marks: [{ n: 4, kind: "pin", x: 0.1, y: 0.5, comment: "Correct banner" }],
            dispositions: [],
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

    // Each result reads in plain words; an unchecked mark never reads as changed or passed.
    const badge = (n: number) =>
      screen.getByTestId(`disposition-badge-${n}`).element().textContent?.trim();
    await expect.element(screen.getByTestId("disposition-badge-1")).toBeVisible();
    expect(badge(1)).toBe("Changed");
    expect(badge(2)).toBe("Not changed");
    expect(badge(3)).toBe("Not checked");
    const history = screen.getByTestId("earlier-dispositions-panel").element().textContent;
    expect(history).toContain("Darken border");
    expect(history).toContain("Correct banner");
    expect(history).toContain("Awaiting verification");
    expect(history).toContain("Off-screen in capture.");

    // Submit sends full strict binding + normalized marks and clears local draft
    await expect.element(screen.getByTestId("annotate-submit-btn")).toBeEnabled();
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

  it("overlays each prior mark once when new feedback arrives at a repeated location", async () => {
    using _network = mockScreenshot();
    const panel = (...ids: string[]) => (
      <AnnotateScreenshotModal
        open
        userId="overlay"
        binding={DEMO_BINDING}
        earlierAnnotations={ids.map((annotationId) => ({
          annotationId,
          intentRevision: 2,
          historical: true,
          marks: [
            {
              n: 1,
              kind: "pin",
              x: annotationId === "new" ? 0.8 : 0.2,
              y: 0.3,
              comment: annotationId,
            },
          ],
          dispositions: [],
        }))}
        onSubmit={vi.fn()}
        onClose={vi.fn()}
      />
    );
    await using screen = await render(panel("second", "first"));
    const toggle = screen.getByRole("checkbox", { name: /Overlay earlier marks/ });
    const marks = () => screen.container.querySelectorAll('[data-testid="earlier-mark-1"]');
    await toggle.click();
    expect(marks()).toHaveLength(2);
    await screen.rerender(panel("new", "second", "first"));
    expect(marks()).toHaveLength(3);
    await toggle.click();
    expect(marks()).toHaveLength(0);
  });

  it("reuses the submission ID only for unchanged feedback after a lost reply", async () => {
    using _network = mockScreenshot();
    const key = annotateDraftStorageKey("retry", DEMO_BINDING);
    localStorage.setItem(
      key,
      JSON.stringify({
        submissionId: "sub:ambiguous",
        marks: [{ id: "pin", kind: "pin", x: 0.1, y: 0.2, comment: "Move" }],
        note: "",
      }),
    );
    const submit = vi.fn().mockRejectedValue(new Error("Connection lost"));
    const panel = (open: boolean) => (
      <AnnotateScreenshotModal
        open={open}
        userId="retry"
        binding={DEMO_BINDING}
        onSubmit={submit}
        onClose={vi.fn()}
      />
    );
    try {
      await using screen = await render(panel(true));
      const send = screen.getByTestId("annotate-submit-btn");
      await send.click();
      await screen.rerender(panel(false));
      await screen.rerender(panel(true));
      await screen.getByTestId("mark-comment-1").fill(" Move ");
      await screen.getByTestId("annotate-whole-note").fill("  ");
      await send.click();
      expect(submit.mock.calls[1]?.[0]).toEqual(submit.mock.calls[0]?.[0]);
      await screen.getByTestId("mark-comment-1").fill("Move left");
      await send.click();
      const changed = submit.mock.calls[2]?.[0];
      expect(changed.marks[0].comment).toBe("Move left");
      expect(changed.submissionId).not.toBe("sub:ambiguous");
      await send.click();
      expect(submit.mock.calls[3]?.[0]).toEqual(changed);
    } finally {
      localStorage.removeItem(key);
    }
  });

  it.each(["submit", "discard", "edit"])(
    "preserves another tab's newer screenshot feedback on %s",
    async (action) => {
      using _network = mockScreenshot();
      const key = annotateDraftStorageKey(action, DEMO_BINDING);
      const original = {
        submissionId: "sub:original",
        marks: [{ id: "pin", kind: "pin", x: 0.1, y: 0.2, comment: "Move" }],
        note: "",
      };
      const newer = JSON.stringify({ ...original, note: "Also check the narrow layout" });
      localStorage.setItem(key, JSON.stringify(original));
      try {
        const saveElsewhere = () => localStorage.setItem(key, newer);
        const close = vi.fn();
        await using screen = await render(
          <AnnotateScreenshotModal
            open
            userId={action}
            binding={DEMO_BINDING}
            onSubmit={saveElsewhere}
            onClose={close}
          />,
        );
        if (action === "submit") {
          await screen.getByTestId("annotate-submit-btn").click();
          expect(close).toHaveBeenCalledOnce();
        } else if (action === "discard") {
          await screen.getByTestId("annotate-cancel-btn").click();
          saveElsewhere();
          await screen.getByTestId("confirm-discard-btn").click();
          expect(close).toHaveBeenCalledOnce();
        } else {
          saveElsewhere();
          await screen.getByTestId("mark-comment-1").fill("Move left");
          await expect.element(screen.getByTestId("mark-comment-1")).toHaveValue("Move left");
        }
        expect(localStorage.getItem(key)).toBe(newer);
      } finally {
        localStorage.removeItem(key);
      }
    },
  );

  it("restores a removed mark in order without reverting subsequent edits", async () => {
    using _network = mockScreenshot();
    const key = annotateDraftStorageKey("undo", DEMO_BINDING);
    const box = { id: "box", kind: "box", x: 0.1, y: 0.2, w: 0.4, h: 0.3, comment: "Resize" };
    const pin = { id: "pin", kind: "pin", x: 0.5, y: 0.5, comment: "Move" };
    const draft = { submissionId: "sub:undo", marks: [box, pin], note: "" };
    localStorage.setItem(key, JSON.stringify(draft));
    await using screen = await render(
      <AnnotateScreenshotModal
        open
        userId="undo"
        binding={DEMO_BINDING}
        onSubmit={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await screen.getByTestId("remove-mark-1").click();
    await screen.getByTestId("mark-comment-1").fill("Move right");
    const undo = screen.getByRole("button", { name: "Undo remove mark #1" });
    await undo.click();
    await expect.element(undo).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("mark-comment-1")).toHaveValue("Resize");
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
      ...draft,
      marks: [box, { ...pin, comment: "Move right" }],
    });
    localStorage.removeItem(key);
  });

  it("uses decoded geometry, edits boxes by keyboard and isolates a changed binding", async () => {
    using _network = mockScreenshot();
    const props = {
      open: true,
      userId: "keyboard",
      binding: DEMO_BINDING,
      onSubmit: vi.fn(),
      onClose: vi.fn(),
    };
    await using screen = await render(<AnnotateScreenshotModal {...props} />);
    await screen.getByRole("button", { name: "Add box" }).click();
    const image = screen.getByRole("img").element().getBoundingClientRect();
    expect(image.width / image.height).toBeCloseTo(2);
    const box = screen.getByTestId("draft-mark-1").element() as HTMLButtonElement;
    await expect.element(screen.getByTestId("draft-mark-1")).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}{Alt>}{ArrowDown}{/Alt}{Enter}");
    const comment = screen.getByTestId("mark-comment-1");
    await expect.element(comment).toHaveFocus();
    await comment.fill("Move the badge");
    const rect = box.getBoundingClientRect();
    expect((rect.left - image.left) / image.width).toBeCloseTo(0.4025, 3);
    expect(rect.height / image.height).toBeCloseTo(0.205, 3);
    await screen.rerender(
      <AnnotateScreenshotModal {...props} binding={{ ...DEMO_BINDING, buildId: "another" }} />,
    );
    expect(screen.container.querySelector('[data-testid="mark-comment-1"]')).toBeNull();
    await screen.rerender(
      <AnnotateScreenshotModal
        {...props}
        binding={{ ...DEMO_BINDING, artifactSha256: "a".repeat(64) }}
      />,
    );
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("alert").element().textContent).toContain("Could not verify");
    await expect.element(screen.getByTestId("annotate-submit-btn")).toBeDisabled();
  });

  it("isolates local drafts by userId and confirms before discarding unsent marks", async () => {
    using _network = mockScreenshot();
    window.localStorage.clear();
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    // Seed draft for user A only
    const keyA = annotateDraftStorageKey("pm-alice", DEMO_BINDING);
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
