import "../../index.css";
import { CommandId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  ArtifactId,
  CriterionId,
  type VerificationArtifact,
} from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { VerificationArtifactViewer } from "./VerificationArtifactViewer";

const SHA_1 = "1".repeat(64);
const SHA_2 = "2".repeat(64);

const makeArtifact = (overrides?: Partial<VerificationArtifact>): VerificationArtifact => ({
  artifactId: ArtifactId.make("art:valid-1"),
  requestId: FactoryRequestId.make("req:1"),
  runId: FactoryRunId.make("run:1"),
  stepId: FactoryStepId.make("step:web"),
  store: "verification",
  kind: "screenshot",
  mimeType: TrimmedNonEmptyString.make("image/png"),
  bytes: 4096,
  binding: {
    buildId: TrimmedNonEmptyString.make("build-web-42"),
    headRevision: TrimmedNonEmptyString.make("deadbeef0042"),
    attemptId: FactoryAttemptId.make("attempt:1"),
    criterionId: CriterionId.make("crit:1"),
    toolCallId: TrimmedNonEmptyString.make("tool:shot-1"),
    contentSha256: SHA_1,
    intentRevision: FactoryIntentRevision.make(3),
    viewers: [SteeringAuthorId.make("environment-owner")],
  },
  recordedAtMs: 1_700_000_000_000,
  invalidatedAtMs: null,
  invalidatedByCommandId: null,
  valid: true,
  ...overrides,
});

describe("VerificationArtifactViewer (B2-2)", () => {
  it("retries a failed preview and clears the image when switching proofs", async () => {
    const bytes = Uint8Array.from(
      atob(document.createElement("canvas").toDataURL().split(",")[1]!),
      (c) => c.charCodeAt(0),
    );
    const contentSha256 = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    const first = makeArtifact({
      mimeType: TrimmedNonEmptyString.make("Image/PNG ; charset=binary"),
      binding: { ...makeArtifact().binding, contentSha256 },
    });
    const second = makeArtifact({ artifactId: ArtifactId.make("art:other") });
    using fetchImage = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockImplementation(
        async () => new Response(bytes, { headers: { "content-type": first.mimeType } }),
      );
    await using screen = await render(<VerificationArtifactViewer artifacts={[first, second]} />);
    expect(fetchImage).not.toHaveBeenCalled();
    const preview = screen.getByRole("button", { name: "Preview art:valid-1" });
    expect(preview.query()).not.toBeNull();
    await preview.click();
    await expect.element(screen.getByRole("alert")).toBeVisible();
    await screen.getByRole("button", { name: "Retry preview" }).click();
    await expect.element(screen.getByRole("img", { name: "Proof art:valid-1" })).toBeVisible();
    await screen.getByRole("button", { name: "Preview art:other" }).click();
    await expect.element(screen.getByRole("img")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(fetchImage).toHaveBeenCalledTimes(3);
  });

  it("does not preview custom external links", async () => {
    await using screen = await render(
      <VerificationArtifactViewer
        artifacts={[makeArtifact()]}
        contentUrlFor={() => "https://example.org/proof"}
      />,
    );
    await expect.element(screen.getByRole("button", { name: /Preview/ })).not.toBeInTheDocument();
  });

  it("renders bound metadata, authenticated content link, and invalidated badge", async () => {
    const validArtifact = makeArtifact();
    const otherImage = makeArtifact({ artifactId: ArtifactId.make("art:other"), kind: "other" });
    const invalidatedArtifact = makeArtifact({
      artifactId: ArtifactId.make("art:stale-2"),
      binding: {
        ...validArtifact.binding,
        buildId: TrimmedNonEmptyString.make("build-web-41"),
        headRevision: TrimmedNonEmptyString.make("deadbeef0041"),
        contentSha256: SHA_2,
        intentRevision: FactoryIntentRevision.make(2),
      },
      invalidatedAtMs: 1_700_000_005_000,
      invalidatedByCommandId: CommandId.make("cmd:steer-9"),
      valid: false,
    });

    await using screen = await render(
      <VerificationArtifactViewer
        artifacts={[validArtifact, invalidatedArtifact, otherImage]}
        renderAnnotation={() => null}
      />,
    );

    const validRowText = screen
      .getByTestId("verification-artifact-art:valid-1")
      .element().textContent;
    expect(validRowText).toContain("deadbeef0042");
    expect(validRowText).toContain("build-web-42");
    expect(validRowText).toContain("Intent rev: 3");
    expect(validRowText).toContain(SHA_1);
    expect(validRowText).toContain("attempt:1");
    await expect.element(screen.getByTestId("artifact-annotate-art:valid-1")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Preview art:other" })).toBeVisible();
    expect(screen.getByTestId("artifact-annotate-art:other").query()).toBeNull();
    await expect
      .element(screen.getByTestId("artifact-annotate-art:stale-2"))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId("artifact-link-art:stale-2"))
      .toHaveTextContent("Open historical copy");

    const link = screen.getByTestId("artifact-link-art:valid-1");
    await expect
      .element(link)
      .toHaveAttribute("href", "/api/factory/evidence/art%3Avalid-1/content");

    await expect
      .element(screen.getByTestId("artifact-invalidated-art:stale-2"))
      .toHaveTextContent("Invalidated");
  });

  it("shows the current proof first and marks superseded and unreadable proof", async () => {
    const current = makeArtifact({ artifactId: ArtifactId.make("art:current") });
    const earlier = makeArtifact({
      artifactId: ArtifactId.make("art:earlier"),
      binding: { ...current.binding, contentSha256: SHA_2 },
    });
    const lost = makeArtifact({
      artifactId: ArtifactId.make("art:lost"),
      binding: { ...current.binding, contentSha256: "3".repeat(64) },
    });
    await using screen = await render(
      <VerificationArtifactViewer
        artifacts={[lost, earlier, current]}
        currentArtifactIds={new Set(["art:current"])}
        unavailableArtifactIds={new Set(["art:lost"])}
        renderAnnotation={() => null}
      />,
    );
    const viewer = screen.getByTestId("verification-artifact-viewer").element();
    expect(viewer.textContent).toContain("1 current · 2 superseded");
    expect(viewer.querySelector("li")?.getAttribute("data-testid")).toBe(
      "verification-artifact-art:current",
    );
    await expect
      .element(screen.getByTestId("artifact-link-art:current"))
      .toHaveTextContent("Open proof");
    await expect.element(screen.getByTestId("artifact-annotate-art:current")).toBeVisible();
    for (const id of ["art:earlier", "art:lost"]) {
      const row = screen.getByTestId(`verification-artifact-${id}`).element().textContent;
      expect(row).toContain("Superseded");
      expect(row).toContain("does not count toward approval");
      expect(screen.getByTestId(`artifact-annotate-${id}`).query()).toBeNull();
    }
    await expect
      .element(screen.getByTestId("artifact-link-art:earlier"))
      .toHaveTextContent("Open earlier copy");
    expect(screen.getByTestId("artifact-link-art:lost").query()).toBeNull();
    expect(screen.getByRole("button", { name: "Preview art:lost" }).query()).toBeNull();
    expect(screen.getByTestId("verification-artifact-art:lost").element().textContent).toContain(
      "This proof file is missing or changed, so it cannot be opened.",
    );
  });
});
