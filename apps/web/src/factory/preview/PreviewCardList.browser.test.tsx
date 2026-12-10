import {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  PreviewCardId,
  SteeringEffectKey,
  TrimmedNonEmptyString,
  type PreviewCard,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { PreviewCardList } from "./PreviewCardList";

const requestId = FactoryRequestId.make("req:prev-1");
const runId = FactoryRunId.make("run:prev-1");
const stepId = FactoryStepId.make("step:prev-1");

const baseCard = (overrides: Partial<PreviewCard>): PreviewCard => ({
  cardId: PreviewCardId.make("card:default"),
  requestId,
  runId,
  stepId,
  intentRevision: FactoryIntentRevision.make(3),
  artifactKind: "web_preview",
  artifactIdentity: TrimmedNonEmptyString.make("deploy-1"),
  testedHead: TrimmedNonEmptyString.make("deadbeef0011"),
  buildId: TrimmedNonEmptyString.make("build-1"),
  binaryProvenance: {
    environment: "web",
    runtimeVersion: null,
    nativeFingerprint: null,
    verifiedOnBinaryId: TrimmedNonEmptyString.make("build-1"),
  },
  effectKey: SteeringEffectKey.make("preview.web:req:prev-1:deadbeef0011"),
  state: "ready",
  remoteRef: TrimmedNonEmptyString.make("deploy-1"),
  previewUrl: TrimmedNonEmptyString.make("http://127.0.0.1:4173/previews/deploy-1"),
  expiresAtMs: 1_700_050_000_000,
  edgeDetail: null,
  createdAtMs: 1_700_000_000_000,
  updatedAtMs: 1_700_000_000_000,
  ...overrides,
});

describe("PreviewCardList (B2-9, B2-10)", () => {
  it("separates simulator-verified binary from installable device binary, shows QR, and invokes Request revision", async () => {
    const deviceCard = baseCard({
      cardId: PreviewCardId.make("card:ios-device"),
      artifactKind: "ios_device_build",
      artifactIdentity: TrimmedNonEmptyString.make("eas-build-999"),
      testedHead: TrimmedNonEmptyString.make("cafe12345678"),
      buildId: TrimmedNonEmptyString.make("build-ios-999"),
      binaryProvenance: {
        environment: "device",
        runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
        nativeFingerprint: TrimmedNonEmptyString.make("fp-native-1"),
        verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-binary-S1"),
        installableBinaryId: TrimmedNonEmptyString.make("eas-build-999"),
      },
      previewUrl: TrimmedNonEmptyString.make(
        "https://expo.dev/builds/eas-build-999?install=internal",
      ),
    });

    const onRequestRevision = vi.fn();

    await using screen = await render(
      <PreviewCardList cards={[deviceCard]} onRequestRevision={onRequestRevision} />,
    );

    await expect
      .element(screen.getByTestId("preview-artifact-identity-card:ios-device"))
      .toHaveTextContent("eas-build-999");
    await expect
      .element(screen.getByTestId("preview-tested-head-card:ios-device"))
      .toHaveTextContent("cafe12345678");

    // Separate lines: simulator binary vs installable device binary NEVER conflated!
    const verifiedLine = screen
      .getByTestId("preview-verified-binary-card:ios-device")
      .element().textContent;
    const installableLine = screen
      .getByTestId("preview-installable-binary-card:ios-device")
      .element().textContent;
    expect(verifiedLine).toContain("sim-binary-S1");
    expect(verifiedLine).not.toContain("eas-build-999");
    expect(installableLine).toContain("eas-build-999");
    expect(installableLine).not.toContain("sim-binary-S1");

    // QR SVG and install link are rendered for eligible device preview.
    const installBox = screen.getByTestId("preview-device-install-card:ios-device");
    await expect.element(installBox).toBeVisible();
    expect(screen.container.querySelector("svg")).not.toBeNull();
    await expect
      .element(screen.getByTestId("preview-install-link-card:ios-device"))
      .toHaveAttribute("href", "https://expo.dev/builds/eas-build-999?install=internal");

    // Clicking "Request revision" passes exact context for FactoryComposerSlot.
    await userEvent.click(screen.getByTestId("preview-request-revision-card:ios-device"));
    expect(onRequestRevision).toHaveBeenCalledWith({
      cardId: deviceCard.cardId,
      requestId: deviceCard.requestId,
      runId: deviceCard.runId,
      stepId: deviceCard.stepId,
      intentRevision: deviceCard.intentRevision,
      artifactKind: "ios_device_build",
      artifactIdentity: "eas-build-999",
      testedHead: "cafe12345678",
      buildId: "build-ios-999",
    });
  });

  it("renders all three B2-10 edge states (needs_fresh_binary, link_expired, submission_ambiguous + Reconcile)", async () => {
    const needsFresh = baseCard({
      cardId: PreviewCardId.make("card:fresh"),
      artifactKind: "eas_compatible_update",
      state: "needs_fresh_binary",
      previewUrl: null,
      edgeDetail: "Native inputs changed (package.json:nativeDep:expo-camera).",
      binaryProvenance: {
        environment: "device",
        runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
        nativeFingerprint: TrimmedNonEmptyString.make("fp-2"),
        verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-binary-S2"),
      },
    });
    const expired = baseCard({
      cardId: PreviewCardId.make("card:expired"),
      artifactKind: "web_preview",
      state: "link_expired",
      edgeDetail: "Preview link expired.",
    });
    const ambiguous = baseCard({
      cardId: PreviewCardId.make("card:ambig"),
      artifactKind: "ios_device_build",
      state: "submission_ambiguous",
      remoteRef: TrimmedNonEmptyString.make("factory-effect-0123456789abcdef01234567"),
      previewUrl: null,
      edgeDetail: "Timed out after claim; reconcile using readback key.",
      binaryProvenance: {
        environment: "device",
        runtimeVersion: TrimmedNonEmptyString.make("1.0.0"),
        nativeFingerprint: TrimmedNonEmptyString.make("fp-3"),
        verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-binary-S3"),
      },
    });

    const onReconcile = vi.fn();
    await using screen = await render(
      <PreviewCardList cards={[needsFresh, expired, ambiguous]} onReconcile={onReconcile} />,
    );

    const freshEdge = screen.getByTestId("preview-edge-card:fresh").element().textContent;
    expect(freshEdge).toContain("needs_fresh_binary");
    expect(freshEdge).toContain("expo-camera");

    const expiredEdge = screen.getByTestId("preview-edge-card:expired").element().textContent;
    expect(expiredEdge).toContain("link_expired");
    await expect.element(screen.getByTestId("preview-expired-cta-card:expired")).toBeDisabled();

    const ambigEdge = screen.getByTestId("preview-edge-card:ambig").element().textContent;
    expect(ambigEdge).toContain("submission_ambiguous");
    expect(ambigEdge).toContain("factory-effect-0123456789abcdef01234567");

    await userEvent.click(screen.getByTestId("preview-reconcile-card:ambig"));
    expect(onReconcile).toHaveBeenCalledWith(ambiguous.cardId);
  });

  it("blocks non-http/https previewUrl schemes from rendering anchor links", async () => {
    const unsafeWeb = baseCard({
      cardId: PreviewCardId.make("card:unsafe-web"),
      artifactKind: "web_preview",
      previewUrl: TrimmedNonEmptyString.make("javascript:alert(1)"),
    });
    const unsafeDevice = baseCard({
      cardId: PreviewCardId.make("card:unsafe-ios"),
      artifactKind: "ios_device_build",
      previewUrl: TrimmedNonEmptyString.make("data:text/html,<script>alert(1)</script>"),
    });

    await using screen = await render(<PreviewCardList cards={[unsafeWeb, unsafeDevice]} />);
    expect(screen.getByTestId("preview-open-link-card:unsafe-web").query()).toBeNull();
    expect(screen.getByTestId("preview-install-link-card:unsafe-ios").query()).toBeNull();
  });
});
