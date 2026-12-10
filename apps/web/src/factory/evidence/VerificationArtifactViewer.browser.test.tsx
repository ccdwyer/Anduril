import {
  ArtifactId,
  CommandId,
  CriterionId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  type VerificationArtifact,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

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
  it("renders bound metadata, authenticated content link, and invalidated badge", async () => {
    const validArtifact = makeArtifact();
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
      <VerificationArtifactViewer artifacts={[validArtifact, invalidatedArtifact]} />,
    );

    const validRowText = screen
      .getByTestId("verification-artifact-art:valid-1")
      .element().textContent;
    expect(validRowText).toContain("deadbeef0042");
    expect(validRowText).toContain("build-web-42");
    expect(validRowText).toContain("Intent rev: 3");
    expect(validRowText).toContain(SHA_1);

    const link = screen.getByTestId("artifact-link-art:valid-1");
    await expect
      .element(link)
      .toHaveAttribute("href", "/api/factory/evidence/art%3Avalid-1/content");

    await expect
      .element(screen.getByTestId("artifact-invalidated-art:stale-2"))
      .toHaveTextContent("Invalidated");
  });
});
