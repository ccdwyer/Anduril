import type { WorkflowTrustedActionNode } from "@t3tools/contracts/factoryAuthoring";
import { useGT } from "gt-react";

export interface TrustedActionNodeCardProps {
  readonly node: WorkflowTrustedActionNode;
  readonly selected?: boolean;
  readonly variant?: "canvas" | "inspector";
  readonly onSelect?: () => void;
}

function truncateSha256(sha256: string): string {
  if (sha256.length <= 14) return sha256;
  return `${sha256.slice(0, 12)}…`;
}

/**
 * N13 / D-4: Renders an opaque, operator-registered `trusted_action` node with an explicit lock
 * badge, `actionId`, `version`, and truncated `contentSha256`. Script source is never inlined or
 * editable from the visual canvas.
 */
export function TrustedActionNodeCard(props: TrustedActionNodeCardProps) {
  const gt = useGT();
  const { node, selected = false, variant = "canvas", onSelect } = props;
  const { trustedAction } = node;
  const truncatedHash = truncateSha256(trustedAction.contentSha256);

  const cardBody = (
    <div
      data-testid={`trusted-action-card-${node.nodeId}`}
      data-editable="false"
      data-action-id={trustedAction.actionId}
      data-content-sha256={trustedAction.contentSha256}
      className={`space-y-1.5 rounded-md border p-2 text-left text-xs wrap-anywhere ${
        selected
          ? "border-warning bg-warning-surface/70 ring-1 ring-warning"
          : "border-warning/40 bg-warning-surface/40"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span
          data-testid={`trusted-action-lock-badge-${node.nodeId}`}
          className="inline-flex items-center gap-1 rounded border border-warning/50 bg-background px-1.5 py-0.5 font-mono text-3xs font-semibold text-warning-foreground"
        >
          <span aria-hidden="true">🔒</span>
          <span>{gt`Locked · Trusted Action`}</span>
        </span>
        <span
          data-testid={`trusted-action-version-${node.nodeId}`}
          className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
        >
          {`v${trustedAction.version}`}
        </span>
      </div>

      <div className="font-semibold text-foreground">{trustedAction.displayLabel}</div>

      <div className="space-y-0.5 font-mono text-3xs text-muted-foreground">
        <div data-testid={`trusted-action-id-${node.nodeId}`}>
          {gt`Action:`} <span className="text-foreground">{trustedAction.actionId}</span>
        </div>
        <div data-testid={`trusted-action-sha-${node.nodeId}`}>
          {gt`SHA-256:`}{" "}
          <span className="text-foreground">
            {variant === "inspector" ? trustedAction.contentSha256 : truncatedHash}
          </span>
        </div>
      </div>

      {variant === "inspector" ? (
        <p
          data-testid={`trusted-action-readonly-notice-${node.nodeId}`}
          className="rounded border border-border bg-background/80 p-1.5 text-3xs text-muted-foreground"
        >
          {gt`Read-only script reference. Compare the ID, version and full digest with the operator registry. Only an operator can register a replacement.`}
        </p>
      ) : (
        <div className="text-3xs text-muted-foreground">{gt`Read-only reference`}</div>
      )}
    </div>
  );

  if (onSelect) {
    return (
      <button
        type="button"
        data-testid={`canvas-node-select-${node.nodeId}`}
        onClick={onSelect}
        className="w-full cursor-pointer text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {cardBody}
      </button>
    );
  }

  return cardBody;
}
