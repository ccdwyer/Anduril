import type { VerificationArtifact } from "@t3tools/contracts";
import { useGT } from "gt-react";

export interface VerificationArtifactViewerProps {
  readonly artifacts: ReadonlyArray<VerificationArtifact>;
  readonly contentUrlFor?: (artifact: VerificationArtifact) => string;
  readonly onAnnotateScreenshot?: (artifact: VerificationArtifact) => void;
}

const defaultContentUrl = (artifact: VerificationArtifact): string =>
  `/api/factory/evidence/${encodeURIComponent(artifact.artifactId)}/content`;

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
  const { artifacts, contentUrlFor = defaultContentUrl, onAnnotateScreenshot } = props;

  return (
    <section
      aria-label={gt`Verification artifacts`}
      data-testid="verification-artifact-viewer"
      className="space-y-2 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex items-center justify-between">
        <h3 className="font-semibold text-foreground">{gt`Verification proof artifacts`}</h3>
        <span className="text-2xs text-muted-foreground">
          {gt`${{ count: artifacts.length }} bound`}
        </span>
      </div>

      {artifacts.length === 0 ? (
        <p className="text-muted-foreground">{gt`No verification artifacts recorded yet.`}</p>
      ) : (
        <ul className="space-y-2">
          {artifacts.map((artifact) => {
            const href = contentUrlFor(artifact);
            const invalidated = !artifact.valid || artifact.invalidatedAtMs !== null;
            return (
              <li
                key={artifact.artifactId}
                data-testid={`verification-artifact-${artifact.artifactId}`}
                className="space-y-1.5 rounded-md border border-border/80 bg-muted/20 p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono font-medium text-foreground">
                      {artifact.artifactId}
                    </span>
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
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {onAnnotateScreenshot !== undefined &&
                    (artifact.kind === "screenshot" || artifact.mimeType.startsWith("image/")) ? (
                      <button
                        type="button"
                        data-testid={`artifact-annotate-${artifact.artifactId}`}
                        onClick={() => onAnnotateScreenshot(artifact)}
                        className="rounded border border-primary/40 bg-primary/10 px-2 py-0.5 text-2xs font-medium text-primary hover:bg-primary/20"
                      >
                        {gt`Annotate`}
                      </button>
                    ) : null}
                    <a
                      href={href}
                      target="_blank"
                      rel="noreferrer"
                      data-testid={`artifact-link-${artifact.artifactId}`}
                      className="rounded border border-border bg-background px-2 py-0.5 text-2xs font-medium underline-offset-2 hover:underline"
                    >
                      {gt`Open proof`}
                    </a>
                  </div>
                </div>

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
                  <div className="sm:col-span-2">
                    <dt className="inline font-sans font-medium">{gt`SHA-256:`} </dt>
                    <dd className="inline break-all text-foreground">
                      {artifact.binding.contentSha256}
                    </dd>
                  </div>
                </dl>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
