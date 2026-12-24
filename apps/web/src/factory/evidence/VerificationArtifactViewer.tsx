import { TechnicalDetails } from "../TechnicalDetails";
import type { VerificationArtifact } from "@t3tools/contracts/factoryEvidence";
import { useGT } from "gt-react";
import { type ReactNode, useState } from "react";
import { isProofImage, useScreenshotImage } from "./AnnotateScreenshotImage";
import { Button } from "../../components/ui/button";

export interface VerificationArtifactViewerProps {
  readonly artifacts: ReadonlyArray<VerificationArtifact>;
  /** Proof the run's current verdicts reference; without it no proof is marked superseded. */
  readonly currentArtifactIds?: ReadonlySet<string>;
  /** Proof whose stored bytes are missing or changed. */
  readonly unavailableArtifactIds?: ReadonlySet<string>;
  readonly contentUrlFor?: (artifact: VerificationArtifact) => string;
  readonly canAnnotate?: (artifact: VerificationArtifact) => boolean;
  readonly renderAnnotation?: (artifact: VerificationArtifact, onClose: () => void) => ReactNode;
}

const defaultContentUrl = (artifact: VerificationArtifact): string =>
  `/api/factory/evidence/${encodeURIComponent(artifact.artifactId)}/content`;

function ProofPreview({ artifact }: { artifact: VerificationArtifact }) {
  const gt = useGT();
  const { binding, artifactId } = artifact;
  const { image, retry } = useScreenshotImage({
    artifactId,
    artifactSha256: binding.contentSha256,
    headSha: binding.headRevision,
    buildId: binding.buildId,
    criterionId: binding.criterionId,
    intentRevision: binding.intentRevision,
    imageUrl: defaultContentUrl(artifact),
  });
  if (!image) return <p role="status">{gt`Loading proof…`}</p>;
  if (image === "failed") {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2">
        {gt`Couldn’t load or verify this image.`}
        <Button type="button" variant="outline" size="compact" onClick={retry}>
          {gt`Retry preview`}
        </Button>
      </div>
    );
  }
  return (
    <img
      src={image.src}
      alt={gt`Proof ${{ id: artifactId }}`}
      className="max-h-96 max-w-full rounded object-contain"
    />
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * B2-2 PM UI: displays verification artifacts strictly from the `verification` store with all
 * § 3.7 bindings (`headRevision`, `buildId`, `intentRevision`, `contentSha256`), invalidated badge,
 * and authenticated content links.
 */
export function VerificationArtifactViewer(props: VerificationArtifactViewerProps) {
  const gt = useGT();
  const {
    contentUrlFor = defaultContentUrl,
    renderAnnotation,
    currentArtifactIds: current,
  } = props;
  const superseded = (artifact: VerificationArtifact) =>
    !!current && !current.has(artifact.artifactId);
  const artifacts = current
    ? props.artifacts.toSorted((a, b) => Number(superseded(a)) - Number(superseded(b)))
    : props.artifacts;
  const earlierCount = artifacts.filter(superseded).length;

  const [previewId, setPreviewId] = useState<string | null>(null);
  const staleCount = artifacts.filter(
    (artifact) => !artifact.valid || artifact.invalidatedAtMs !== null,
  ).length;
  return (
    <section
      aria-label={gt`Verification artifacts`}
      data-testid="verification-artifact-viewer"
      className="space-y-2 [overflow-wrap:anywhere] rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold text-foreground">{gt`Verification proof artifacts`}</h3>
        <span className="text-2xs text-muted-foreground">
          {current
            ? gt`${{ count: artifacts.length - earlierCount }} current · ${{ earlier: earlierCount }} superseded · ${{ stale: staleCount }} invalidated`
            : gt`${{ count: artifacts.length }} visible · ${{ stale: staleCount }} invalidated`}
        </span>
      </div>

      {artifacts.length === 0 ? (
        <p className="text-muted-foreground">{gt`No proof is visible for this run. Check your access. The build review shows whether this build can be verified again.`}</p>
      ) : (
        <ul className="space-y-2">
          {artifacts.map((artifact) => {
            const href = contentUrlFor(artifact);
            const unavailable = !!props.unavailableArtifactIds?.has(artifact.artifactId);
            const earlier = superseded(artifact);
            const canPreview =
              !unavailable &&
              href === defaultContentUrl(artifact) &&
              isProofImage(artifact.mimeType);
            const expanded = canPreview && previewId === artifact.artifactId;
            const invalidated = !artifact.valid || artifact.invalidatedAtMs !== null;
            return (
              <li
                key={artifact.artifactId}
                data-testid={`verification-artifact-${artifact.artifactId}`}
                className="space-y-1.5 rounded-md border border-border/80 bg-muted/20 p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs">
                      {artifact.kind}
                    </span>
                    <span className="text-2xs text-muted-foreground">
                      {artifact.mimeType} · {formatBytes(artifact.bytes)}
                    </span>
                    {invalidated ? (
                      <span
                        data-testid={`artifact-invalidated-${artifact.artifactId}`}
                        className="rounded border border-warning/40 bg-warning-surface px-1.5 py-0.5 text-3xs font-medium text-warning-foreground"
                      >
                        {gt`Invalidated`}
                      </span>
                    ) : earlier ? (
                      <span className="rounded border border-border px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
                        {gt`Superseded`}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {canPreview ? (
                      <Button
                        type="button"
                        size="compact"
                        variant="outline"
                        aria-expanded={expanded}
                        aria-label={gt`Preview ${{ id: artifact.artifactId }}`}
                        onClick={() => setPreviewId(expanded ? null : artifact.artifactId)}
                      >
                        {expanded ? gt`Hide preview` : gt`Preview`}
                      </Button>
                    ) : null}
                    {!invalidated &&
                    !earlier &&
                    renderAnnotation &&
                    canPreview &&
                    artifact.kind === "screenshot" &&
                    (props.canAnnotate?.(artifact) ?? true) ? (
                      <AnnotationButton
                        key={artifact.binding.contentSha256}
                        artifact={artifact}
                        renderAnnotation={renderAnnotation}
                      />
                    ) : null}
                    {unavailable ? null : (
                      <a
                        aria-label={
                          invalidated
                            ? gt`Open historical copy of ${{ id: artifact.artifactId }}`
                            : earlier
                              ? gt`Open earlier copy of ${{ id: artifact.artifactId }}`
                              : gt`Open proof ${{ id: artifact.artifactId }}`
                        }
                        href={href}
                        target="_blank"
                        rel="noreferrer"
                        data-testid={`artifact-link-${artifact.artifactId}`}
                        className="rounded border border-border bg-background px-2 py-0.5 text-2xs font-medium underline-offset-2 hover:underline"
                      >
                        {invalidated
                          ? gt`Open historical copy`
                          : earlier
                            ? gt`Open earlier copy`
                            : gt`Open proof`}
                      </a>
                    )}
                  </div>
                </div>

                {invalidated ? (
                  <p className="text-warning-foreground">{gt`For reference only. Do not use this criterion for approval until the build review shows current proof.`}</p>
                ) : earlier ? (
                  <p className="text-muted-foreground">{gt`From an earlier verification. It does not count toward approval.`}</p>
                ) : null}
                {unavailable ? (
                  <p role="status">{gt`This proof file is missing or changed, so it cannot be opened.`}</p>
                ) : null}
                {expanded ? (
                  <ProofPreview key={artifact.binding.contentSha256} artifact={artifact} />
                ) : null}
                <TechnicalDetails>
                  <span className="font-mono font-medium text-foreground">
                    {artifact.artifactId}
                  </span>
                  <dl className="grid grid-cols-1 gap-x-3 gap-y-1 font-mono text-2xs text-muted-foreground sm:grid-cols-2">
                    <div>
                      <dt className="inline font-sans font-medium">{gt`Head:`} </dt>
                      <dd className="inline text-foreground">{artifact.binding.headRevision}</dd>
                    </div>
                    <div>
                      <dt className="inline font-sans font-medium">{gt`Build:`} </dt>
                      <dd className="inline text-foreground">{artifact.binding.buildId}</dd>
                    </div>
                    <div>
                      <dt className="inline font-sans font-medium">{gt`Intent rev:`} </dt>
                      <dd className="inline text-foreground">{artifact.binding.intentRevision}</dd>
                    </div>
                    <div>
                      <dt className="inline font-sans font-medium">{gt`Criterion:`} </dt>
                      <dd className="inline text-foreground">{artifact.binding.criterionId}</dd>
                    </div>
                    <div>
                      <dt className="inline font-sans font-medium">{gt`Run`} </dt>
                      <dd className="inline text-foreground">{artifact.runId}</dd>
                    </div>
                    <div>
                      <dt className="inline font-sans font-medium">{gt`Attempt`} </dt>
                      <dd className="inline text-foreground">{artifact.binding.attemptId}</dd>
                    </div>
                    <div className="sm:col-span-2">
                      <dt className="inline font-sans font-medium">{gt`SHA-256:`} </dt>
                      <dd className="inline break-all text-foreground">
                        {artifact.binding.contentSha256}
                      </dd>
                    </div>
                  </dl>
                </TechnicalDetails>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function AnnotationButton({
  artifact,
  renderAnnotation,
}: {
  artifact: VerificationArtifact;
  renderAnnotation: NonNullable<VerificationArtifactViewerProps["renderAnnotation"]>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        data-testid={`artifact-annotate-${artifact.artifactId}`}
        onClick={() => setOpen(true)}
        size="compact"
        variant="outline"
        aria-label={gt`Annotate ${{ id: artifact.artifactId }}`}
      >
        {gt`Annotate`}
      </Button>
      {open ? renderAnnotation(artifact, () => setOpen(false)) : null}
    </>
  );
}
