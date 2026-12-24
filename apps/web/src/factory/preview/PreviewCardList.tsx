import { TechnicalDetails } from "../TechnicalDetails";
import type {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type {
  PreviewArtifactKind,
  PreviewCard,
  PreviewCardId,
  PreviewEdgeState,
} from "@t3tools/contracts/factoryPreview";
import { useGT } from "gt-react";
import { isLocalLoopbackHost, isWildcardHost } from "@t3tools/shared/hostClassification";
import { useEffect, useState, type MouseEvent } from "react";

import { Button } from "../../components/ui/button";
import { QRCodeSvg } from "../../components/ui/qr-code";

type Translate = ReturnType<typeof useGT>;

export interface PreviewRevisionContext {
  readonly cardId: PreviewCardId;
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId;
  readonly intentRevision: FactoryIntentRevision;
  readonly artifactKind: PreviewArtifactKind;
  readonly artifactIdentity: string;
  readonly testedHead: string;
  readonly buildId: string;
}

function isSafeHttpPreviewUrl(rawUrl: string | null | undefined): rawUrl is string {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return (
      !parsed.username &&
      !parsed.password &&
      (parsed.protocol === "http:" || parsed.protocol === "https:")
    );
  } catch {
    return false;
  }
}

function hasDeviceDestination(card: PreviewCard, url: URL | null): boolean {
  const { environment, installableBinaryId, verifiedOnBinaryId } = card.binaryProvenance;
  return (
    url?.origin === "https://expo.dev" &&
    environment === "device" &&
    !!installableBinaryId &&
    installableBinaryId !== verifiedOnBinaryId &&
    (card.artifactKind === "ios_device_build"
      ? installableBinaryId === card.artifactIdentity &&
        url.pathname.endsWith(`/builds/${encodeURIComponent(installableBinaryId)}`)
      : /\/updates\/[^/]+$/.test(url.pathname))
  );
}

export interface PreviewCardListProps {
  readonly localHost?: boolean;
  readonly onRefresh?: () => void;
  readonly cards: ReadonlyArray<PreviewCard>;
  readonly onReconcile?: (cardId: PreviewCardId) => void | Promise<void>;
  readonly onRequestRevision?: (context: PreviewRevisionContext) => void;
  readonly onRequestFreshBinary?: (card: PreviewCard) => void;
}

function artifactKindLabel(kind: PreviewArtifactKind, gt: Translate): string {
  switch (kind) {
    case "web_preview":
      return gt`Web preview`;
    case "ios_simulator_build":
      return gt`iOS Simulator build`;
    case "ios_device_build":
      return gt`iOS device build (EAS)`;
    case "eas_compatible_update":
      return gt`EAS compatible update`;
  }
}

function edgeStateLabel(state: PreviewEdgeState, gt: Translate): string {
  switch (state) {
    case "ready":
      return gt`Ready`;
    case "needs_fresh_binary":
      return gt`Needs fresh binary`;
    case "link_expired":
      return gt`Link expired`;
    case "submission_ambiguous":
      return gt`Submission ambiguous`;
    case "blocked":
      return gt`Blocked`;
  }
}

function edgeStateBadgeClass(state: PreviewEdgeState): string {
  switch (state) {
    case "ready":
      return "border-success/35 bg-success/12 text-success";
    case "needs_fresh_binary":
    case "link_expired":
    case "submission_ambiguous":
      return "border-warning/40 bg-warning-surface text-warning-foreground";
    case "blocked":
      return "border-destructive/40 bg-destructive/12 text-destructive";
  }
}

/**
 * B2-9 / B2-10 PM UI: renders preview cards with strict simulator-vs-device binary identity
 * separation, QR/install link for eligible device previews, all 3 named edge states
 * (`needs_fresh_binary`, `link_expired`, `submission_ambiguous` + Reconcile), and a
 * "Request revision" button wired to `onRequestRevision(context)`.
 */
export function PreviewCardList(props: PreviewCardListProps) {
  const gt = useGT();
  const { cards, onReconcile, onRequestRevision, onRequestFreshBinary } = props;
  const [reconcilingCardId, setReconcilingCardId] = useState<PreviewCardId | null>(null);

  const [failedCard, setFailedCard] = useState<PreviewCardId | null>(null);
  const [now, setNow] = useState(Date.now);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Expire open cards at the next deadline and after browser suspension.
  useEffect(() => {
    const update = () => setNow(Date.now());
    const deadline = cards.reduce(
      (next, card) =>
        card.state === "ready" && card.expiresAtMs !== null && card.expiresAtMs > now
          ? Math.min(next, card.expiresAtMs)
          : next,
      Infinity,
    );
    const timer = Number.isFinite(deadline)
      ? window.setTimeout(update, Math.min(2_147_483_647, Math.max(0, deadline - Date.now())))
      : undefined;
    window.addEventListener("focus", update);
    window.addEventListener("pageshow", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", update);
      window.removeEventListener("pageshow", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [cards, now]);

  const handleReconcile = async (cardId: PreviewCardId) => {
    if (!onReconcile) return;
    setFailedCard(null);
    setReconcilingCardId(cardId);
    try {
      await onReconcile(cardId);
    } catch {
      setFailedCard(cardId);
    }
    setReconcilingCardId(null);
  };

  return (
    <section
      aria-label={gt`Verified previews`}
      data-testid="preview-card-list"
      className="space-y-2.5 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex items-center justify-between">
        <h3 className="font-semibold text-foreground">{gt`Previews`}</h3>
        {props.onRefresh ? (
          <Button
            size="compact"
            variant="outline"
            onClick={props.onRefresh}
          >{gt`Refresh previews`}</Button>
        ) : null}
        <span className="text-2xs text-muted-foreground">
          {gt`${{ count: cards.length }} total`}
        </span>
      </div>

      {cards.length === 0 ? (
        <p className="text-muted-foreground">
          {gt`No preview cards published for this request yet.`}
        </p>
      ) : (
        <div className="space-y-2.5">
          {cards.toReversed().map((stored) => {
            const url = isSafeHttpPreviewUrl(stored.previewUrl) ? new URL(stored.previewUrl) : null;
            const local = url !== null && isLocalLoopbackHost(url.hostname);
            const expired = stored.expiresAtMs !== null && stored.expiresAtMs <= now;
            const web = stored.artifactKind === "web_preview";
            const unavailable =
              stored.artifactKind !== "ios_simulator_build" &&
              (stored.remoteRef !== stored.artifactIdentity ||
                !stored.expiresAtMs ||
                stored.expiresAtMs > 8.64e15 ||
                (web
                  ? !url ||
                    isWildcardHost(url.hostname) ||
                    (!local && url.protocol !== "https:") ||
                    url.origin === window.location.origin ||
                    stored.binaryProvenance.environment !== "web" ||
                    stored.binaryProvenance.verifiedOnBinaryId !== stored.buildId
                  : !hasDeviceDestination(stored, url)));
            const card: PreviewCard =
              stored.state !== "ready"
                ? stored
                : expired
                  ? { ...stored, state: "link_expired" }
                  : unavailable || (web && local && !props.localHost)
                    ? {
                        ...stored,
                        state: "blocked",
                        edgeDetail:
                          !unavailable && local
                            ? gt`Open this preview on the Factory host. This address only works on that machine.`
                            : gt`Refresh previews to confirm the destination, build and expiry before opening.`,
                      }
                    : stored;
            const safePreviewUrl = card.state === "ready" ? (url?.href ?? null) : null;
            const isDeviceInstallable =
              card.state === "ready" &&
              safePreviewUrl !== null &&
              (card.artifactKind === "ios_device_build" ||
                card.artifactKind === "eas_compatible_update");
            const isWebReady =
              card.state === "ready" &&
              safePreviewUrl !== null &&
              card.artifactKind === "web_preview";
            const preventExpiredNavigation = (event: MouseEvent<HTMLAnchorElement>) => {
              const clickedAt = Date.now();
              if (card.expiresAtMs !== null && clickedAt >= card.expiresAtMs) {
                event.preventDefault();
                setNow(clickedAt);
              }
            };
            const isReconciling = reconcilingCardId === card.cardId;

            return (
              <article
                key={card.cardId}
                data-testid={`preview-card-${card.cardId}`}
                data-preview-state={card.state}
                className="min-w-0 space-y-2 rounded-md border border-border/80 bg-muted/20 p-2.5 [overflow-wrap:anywhere]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      data-testid={`preview-kind-${card.cardId}`}
                      className="font-semibold text-foreground"
                    >
                      {artifactKindLabel(card.artifactKind, gt)}
                    </span>

                    <span
                      data-testid={`preview-state-${card.cardId}`}
                      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-3xs font-medium ${edgeStateBadgeClass(card.state)}`}
                    >
                      {edgeStateLabel(card.state, gt)}
                    </span>
                  </div>

                  <button
                    type="button"
                    data-testid={`preview-request-revision-${card.cardId}`}
                    disabled={onRequestRevision === undefined}
                    onClick={() =>
                      onRequestRevision?.({
                        cardId: card.cardId,
                        requestId: card.requestId,
                        runId: card.runId,
                        stepId: card.stepId,
                        intentRevision: card.intentRevision,
                        artifactKind: card.artifactKind,
                        artifactIdentity: card.artifactIdentity,
                        testedHead: card.testedHead,
                        buildId: card.buildId,
                      })
                    }
                    className="rounded border border-border bg-background px-2 py-0.5 text-2xs font-medium hover:bg-muted disabled:opacity-50"
                  >
                    {gt`Request revision`}
                  </button>
                </div>

                <TechnicalDetails>
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                    {gt`Revision ${{ revision: card.intentRevision }}`}
                  </span>
                  <dl className="grid grid-cols-1 gap-y-1 font-mono text-2xs text-muted-foreground sm:grid-cols-2 sm:gap-x-3">
                    <div>
                      <dt className="inline font-sans font-medium">{gt`Artifact:`} </dt>
                      <dd
                        data-testid={`preview-artifact-identity-${card.cardId}`}
                        className="inline text-foreground"
                      >
                        {card.artifactIdentity}
                      </dd>
                    </div>
                    <div>
                      <dt className="inline font-sans font-medium">{gt`Tested head:`} </dt>
                      <dd
                        data-testid={`preview-tested-head-${card.cardId}`}
                        className="inline text-foreground"
                      >
                        {card.testedHead}
                      </dd>
                    </div>
                  </dl>
                  {web ? (
                    <p className="text-muted-foreground">
                      {gt`Run`} <code>{card.runId}</code>
                    </p>
                  ) : null}
                  {card.artifactKind === "web_preview" && (
                    <p data-testid={`preview-verified-binary-${card.cardId}`}>
                      {gt`Verified web build:`} {card.binaryProvenance.verifiedOnBinaryId}
                    </p>
                  )}
                </TechnicalDetails>
                {card.artifactKind !== "web_preview" && (
                  <dl className="grid gap-1 font-mono text-2xs">
                    <div data-testid={`preview-verified-binary-${card.cardId}`}>
                      <dt className="inline font-sans font-medium">
                        {gt`Evidence verified on simulator binary:`}{" "}
                      </dt>
                      <dd className="inline text-foreground">
                        {card.binaryProvenance.verifiedOnBinaryId}
                      </dd>
                    </div>
                    <div
                      className="sm:col-span-2"
                      data-testid={`preview-installable-binary-${card.cardId}`}
                    >
                      <dt className="inline font-sans font-medium">
                        {gt`Installable device binary:`}{" "}
                      </dt>
                      <dd className="inline text-foreground">
                        {card.binaryProvenance.installableBinaryId ??
                          gt`None (simulator build only, not installable on device)`}
                      </dd>
                    </div>
                  </dl>
                )}
                {/* Ready links & QR code for eligible iOS device preview */}
                {isWebReady && safePreviewUrl !== null ? (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <a
                      href={safePreviewUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={preventExpiredNavigation}
                      onAuxClick={preventExpiredNavigation}
                      data-testid={`preview-open-link-${card.cardId}`}
                      className="inline-flex items-center rounded bg-foreground px-2.5 py-1 text-2xs font-medium text-background"
                    >
                      {gt`Open web preview`}
                    </a>
                    <code>{local ? gt`Local host` : url?.origin}</code>
                    {card.expiresAtMs !== null ? (
                      <time
                        className="text-muted-foreground"
                        dateTime={new Date(card.expiresAtMs).toISOString()}
                      >
                        {gt`Expires ${{ deadline: new Date(card.expiresAtMs).toLocaleString() }}`}
                      </time>
                    ) : null}
                  </div>
                ) : null}
                {/* Hosted previews share an origin, so readback covers only the files it can name. */}
                {isWebReady && safePreviewUrl !== null && !local ? (
                  <p data-testid={`preview-scope-${card.cardId}`} className="text-muted-foreground">
                    {gt`Checked: every file of this build in its preview folder, plus the files its pages, scripts and styles name. Paths a script builds while it runs are not checked.`}
                  </p>
                ) : null}

                {isDeviceInstallable && safePreviewUrl !== null ? (
                  <div
                    data-testid={`preview-device-install-${card.cardId}`}
                    className="flex flex-wrap items-center gap-3 rounded border border-border bg-background p-2"
                  >
                    <QRCodeSvg
                      value={safePreviewUrl}
                      size={84}
                      marginSize={2}
                      title={gt`Scan to install iOS device preview`}
                    />
                    <div className="space-y-1">
                      <p className="font-medium text-foreground">
                        {gt`Eligible iOS device install`}
                      </p>
                      <a
                        href={safePreviewUrl}
                        target="_blank"
                        rel="noreferrer"
                        onClick={preventExpiredNavigation}
                        onAuxClick={preventExpiredNavigation}
                        data-testid={`preview-install-link-${card.cardId}`}
                        className="inline-flex items-center rounded bg-foreground px-2.5 py-1 text-2xs font-medium text-background"
                      >
                        {gt`Install on iOS device`}
                      </a>
                      {card.binaryProvenance.runtimeVersion ? (
                        <p className="font-mono text-3xs text-muted-foreground">
                          {gt`Runtime: ${{ rv: card.binaryProvenance.runtimeVersion }}`}
                        </p>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {/* Named B2-10 edge states */}
                {card.state === "needs_fresh_binary" ? (
                  <div
                    data-testid={`preview-edge-${card.cardId}`}
                    className="space-y-1.5 rounded border border-warning/40 bg-warning-surface p-2 text-2xs text-warning-foreground"
                  >
                    <p className="font-medium">
                      {gt`needs_fresh_binary: Native changes require a fresh iOS binary before OTA updates can ship.`}
                    </p>
                    {card.edgeDetail ? <p>{card.edgeDetail}</p> : null}
                    {onRequestFreshBinary ? (
                      <button
                        type="button"
                        data-testid={`preview-build-fresh-${card.cardId}`}
                        onClick={() => onRequestFreshBinary(card)}
                        className="rounded border border-warning/50 bg-background px-2 py-0.5 font-medium text-foreground hover:bg-muted"
                      >
                        {gt`Submit fresh iOS device build`}
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {card.state === "link_expired" ? (
                  <div
                    data-testid={`preview-edge-${card.cardId}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/40 bg-warning-surface p-2 text-2xs text-warning-foreground"
                  >
                    <p role="status">
                      {web
                        ? gt`Link expired. In candidate review, choose Publish preview for the current verified build.`
                        : gt`Link expired. Request a fresh preview.`}
                    </p>
                  </div>
                ) : null}

                {card.state === "submission_ambiguous" ? (
                  <div
                    data-testid={`preview-edge-${card.cardId}`}
                    className="space-y-1.5 rounded border border-warning/40 bg-warning-surface p-2 text-2xs text-warning-foreground"
                  >
                    <p className="font-medium">
                      {gt`submission_ambiguous: Submission outcome unconfirmed; do not blindly retry.`}
                    </p>
                    {card.edgeDetail ? <p>{card.edgeDetail}</p> : null}
                    {failedCard === card.cardId ? (
                      <p role="alert">{gt`Reconciliation failed. Refresh previews and check the deployment before retrying.`}</p>
                    ) : null}
                    {card.remoteRef ? (
                      <p className="font-mono text-3xs">
                        {gt`Readback key: ${{ key: card.remoteRef }}`}
                      </p>
                    ) : null}
                    <button
                      type="button"
                      data-testid={`preview-reconcile-${card.cardId}`}
                      disabled={reconcilingCardId !== null || onReconcile === undefined}
                      onClick={() => void handleReconcile(card.cardId)}
                      className="rounded bg-foreground px-2.5 py-1 font-medium text-background disabled:opacity-50"
                    >
                      {isReconciling ? gt`Reconciling…` : gt`Reconcile`}
                    </button>
                  </div>
                ) : null}

                {card.state === "blocked" ? (
                  <div
                    data-testid={`preview-edge-${card.cardId}`}
                    className="rounded border border-destructive/40 bg-destructive/10 p-2 text-2xs text-destructive"
                  >
                    <p className="font-medium">{gt`Preview blocked`}</p>
                    {card.edgeDetail ? <p>{card.edgeDetail}</p> : null}
                    {card.blockedReason === "proof_unavailable" ? (
                      <p>{gt`Ask the project owner to check access to this build’s proof or run verification again.`}</p>
                    ) : web && stored.state === "blocked" ? (
                      <p>{gt`If refreshing doesn’t restore the preview, ask the project owner to check the preview host and the latest verified build.`}</p>
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
