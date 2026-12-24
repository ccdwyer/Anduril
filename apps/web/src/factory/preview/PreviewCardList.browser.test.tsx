import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { PreviewCardId, type PreviewCard } from "@t3tools/contracts/factoryPreview";
import { SteeringEffectKey } from "@t3tools/contracts/factorySteering";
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
  expiresAtMs: 2_100_000_000_000,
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
      remoteRef: TrimmedNonEmptyString.make("eas-build-999"),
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

    const update: PreviewCard = {
      ...deviceCard,
      artifactKind: "eas_compatible_update",
      artifactIdentity: TrimmedNonEmptyString.make("update-1"),
      remoteRef: TrimmedNonEmptyString.make("update-1"),
      previewUrl: TrimmedNonEmptyString.make("https://expo.dev/projects/app/updates/group-1"),
    };
    await screen.rerender(<PreviewCardList cards={[update]} />);
    await expect.element(installBox).toBeVisible();

    for (const card of [
      { ...deviceCard, expiresAtMs: null },
      { ...deviceCard, previewUrl: TrimmedNonEmptyString.make("https://expo.dev/builds/wrong") },
      {
        ...deviceCard,
        previewUrl: TrimmedNonEmptyString.make("http://127.0.0.1/builds/eas-build-999"),
      },
      { ...deviceCard, remoteRef: null },
      {
        ...deviceCard,
        binaryProvenance: {
          ...deviceCard.binaryProvenance,
          installableBinaryId: deviceCard.binaryProvenance.verifiedOnBinaryId,
        },
      },
      { ...update, previewUrl: deviceCard.previewUrl },
      {
        ...update,
        binaryProvenance: {
          ...update.binaryProvenance,
          verifiedOnBinaryId: update.binaryProvenance.installableBinaryId!,
        },
      },
    ]) {
      await screen.rerender(<PreviewCardList cards={[card]} />);
      expect(installBox.query()).toBeNull();
      expect(
        screen
          .getByTestId("preview-card-card:ios-device")
          .element()
          .getAttribute("data-preview-state"),
      ).toBe("blocked");
    }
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
    expect(expiredEdge).toContain("Publish preview");

    const ambigEdge = screen.getByTestId("preview-edge-card:ambig").element().textContent;
    expect(ambigEdge).toContain("submission_ambiguous");
    expect(ambigEdge).toContain("factory-effect-0123456789abcdef01234567");

    await userEvent.click(screen.getByTestId("preview-reconcile-card:ambig"));
    expect(onReconcile).toHaveBeenCalledWith(ambiguous.cardId);
  });

  it.each(["focus", "pageshow"])(
    "expires on %s without a refetch and hides private URL parameters",
    async (event) => {
      const card = baseCard({
        previewUrl: TrimmedNonEmptyString.make("https://preview.example.test/app?token=private"),
      });
      await using screen = await render(
        <PreviewCardList cards={[card]} onRefresh={vi.fn()} onRequestRevision={vi.fn()} />,
      );
      const link = screen.getByRole("link", { name: "Open web preview" });
      await expect.element(link).toHaveAttribute("href", card.previewUrl!);
      expect(screen.container.textContent).not.toContain("private");
      const clock = vi.spyOn(Date, "now").mockReturnValue(card.expiresAtMs!);
      try {
        window.dispatchEvent(
          event === "pageshow"
            ? new PageTransitionEvent(event, { persisted: true })
            : new Event(event),
        );
        await expect.element(link).not.toBeInTheDocument();
        await expect.element(screen.getByRole("status")).toBeVisible();
        expect(screen.getByRole("status").element().textContent).toContain("Publish preview");
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("prevents a device install at expiry before the timer runs and removes the QR code", async () => {
    const card = baseCard({
      artifactKind: "ios_device_build",
      artifactIdentity: TrimmedNonEmptyString.make("device-1"),
      remoteRef: TrimmedNonEmptyString.make("device-1"),
      previewUrl: TrimmedNonEmptyString.make("https://expo.dev/builds/device-1"),
      binaryProvenance: {
        environment: "device",
        runtimeVersion: null,
        nativeFingerprint: null,
        verifiedOnBinaryId: TrimmedNonEmptyString.make("sim-1"),
        installableBinaryId: TrimmedNonEmptyString.make("device-1"),
      },
    });
    await using screen = await render(<PreviewCardList cards={[card]} />);
    const install = screen.getByRole("link", { name: "Install on iOS device" });
    const box = screen.getByTestId("preview-device-install-card:default");
    await expect.element(box).toBeVisible();
    const clock = vi.spyOn(Date, "now").mockReturnValue(card.expiresAtMs!);
    try {
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      install.element().dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
      await expect.element(box).not.toBeInTheDocument();
      await expect
        .element(screen.getByRole("status"))
        .toHaveTextContent("Link expired. Request a fresh preview.");
    } finally {
      clock.mockRestore();
    }
  });

  it("blocks remote loopback, credentials, plaintext and wrong-build links", async () => {
    const cards = [
      baseCard({}),
      baseCard({
        previewUrl: TrimmedNonEmptyString.make("https://user:pass@preview.example.test"),
      }),
      baseCard({ previewUrl: TrimmedNonEmptyString.make("http://preview.example.test") }),
      baseCard({
        previewUrl: TrimmedNonEmptyString.make("https://preview.example.test"),
        remoteRef: TrimmedNonEmptyString.make("old-deployment"),
      }),
      baseCard({
        previewUrl: TrimmedNonEmptyString.make("https://preview.example.test"),
        remoteRef: null,
      }),
      baseCard({
        previewUrl: TrimmedNonEmptyString.make("https://preview.example.test"),
        buildId: TrimmedNonEmptyString.make("other"),
      }),
    ].map((card, i) => ({ ...card, cardId: PreviewCardId.make("blocked-" + i) }));
    await using screen = await render(<PreviewCardList cards={cards} />);
    expect(screen.container.querySelector("a")).toBeNull();
    expect(screen.container.textContent).toContain("Factory host");
    expect(screen.container.querySelectorAll('[data-preview-state="blocked"]')).toHaveLength(
      cards.length,
    );
  });

  it("states what the server checked on a hosted web preview", async () => {
    const hosted = baseCard({
      cardId: PreviewCardId.make("hosted"),
      previewUrl: TrimmedNonEmptyString.make("https://preview.example.test/static/abc/"),
    });
    await using screen = await render(<PreviewCardList cards={[hosted, baseCard({})]} localHost />);
    const scopes = screen.container.querySelectorAll("[data-testid^='preview-scope-']");
    expect([...scopes].map((node) => node.getAttribute("data-testid"))).toEqual([
      "preview-scope-hosted",
    ]);
    expect(scopes[0]?.textContent).toContain("Paths a script builds while it runs are not checked");
  });

  it("directs a blocked deployment to the project owner and lets the PM retry readback", async () => {
    const card = baseCard({
      state: "blocked",
      previewUrl: null,
      edgeDetail: "Deployment unavailable.",
    });
    const refresh = vi.fn();
    await using screen = await render(<PreviewCardList cards={[card]} onRefresh={refresh} />);
    expect(screen.container.querySelector("a")).toBeNull();
    expect(screen.container.textContent).toContain("Deployment unavailable.");
    expect(screen.container.textContent).toContain("project owner");
    await userEvent.click(screen.getByRole("button", { name: "Refresh previews" }));
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("shows a retry path after failed reconciliation", async () => {
    const card = baseCard({ state: "submission_ambiguous", previewUrl: null });
    await using screen = await render(
      <PreviewCardList
        cards={[card]}
        onReconcile={async () => {
          throw new Error("offline");
        }}
      />,
    );
    const button = screen.getByRole("button", { name: "Reconcile" });
    await userEvent.click(button);
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("alert").element().textContent).toContain("Refresh previews");
    await expect.element(button).toBeEnabled();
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
