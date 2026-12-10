import type {
  WorkflowDraftConflict,
  WorkflowStructuralDiffEntry,
  WorkflowStructuralDiffKind,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

type Translate = ReturnType<typeof useGT>;

export interface DraftConflictModalProps {
  readonly conflict: WorkflowDraftConflict | null;
  readonly onReloadLatest?: () => void | Promise<void>;
  readonly onDismiss: () => void;
}

function diffKindClass(kind: WorkflowStructuralDiffKind): string {
  switch (kind) {
    case "node_added":
    case "edge_added":
      return "border-success/40 bg-success/12 text-success";
    case "node_removed":
    case "edge_removed":
    case "approval_gate_removed":
    case "approval_gate_weakened":
      return "border-destructive/40 bg-destructive/12 text-destructive";
    case "node_modified":
    case "edge_modified":
    case "budget_modified":
    case "template_pin_modified":
    case "entry_node_changed":
    case "metadata_modified":
      return "border-warning/40 bg-warning-surface text-warning-foreground";
  }
}

function diffKindLabel(kind: WorkflowStructuralDiffKind, gt: Translate): string {
  switch (kind) {
    case "node_added":
      return gt`Node added`;
    case "node_removed":
      return gt`Node removed`;
    case "node_modified":
      return gt`Node modified`;
    case "edge_added":
      return gt`Edge added`;
    case "edge_removed":
      return gt`Edge removed`;
    case "edge_modified":
      return gt`Edge modified`;
    case "budget_modified":
      return gt`Budget modified`;
    case "template_pin_modified":
      return gt`Template pin modified`;
    case "approval_gate_removed":
      return gt`Approval gate removed`;
    case "approval_gate_weakened":
      return gt`Approval gate weakened`;
    case "entry_node_changed":
      return gt`Entry node changed`;
    case "metadata_modified":
      return gt`Metadata modified`;
  }
}

function formatDiffSnippet(value: WorkflowStructuralDiffEntry["before"]): string | null {
  if (value === undefined) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * D-7: Optimistic-concurrency conflict modal showing the exact `WorkflowDraftConflict` structural
 * diff (`diffEntries`) when a concurrent admin saves or publishes against a stale `baseVersion`.
 */
export function DraftConflictModal(props: DraftConflictModalProps) {
  const gt = useGT();
  const { conflict, onReloadLatest, onDismiss } = props;

  if (conflict === null) {
    return null;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={gt`Draft version conflict`}
      data-testid="draft-conflict-modal"
      className="space-y-3 rounded-lg border border-destructive/50 bg-background p-3 text-xs shadow-lg"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-2">
        <div className="space-y-0.5">
          <h3 className="font-semibold text-destructive">
            {gt`Concurrent edit conflict: save rejected`}
          </h3>
          <p
            data-testid="draft-conflict-versions"
            className="font-mono text-3xs text-muted-foreground"
          >
            {conflict.expectedDraftRevision !== undefined &&
            conflict.currentDraftRevision !== undefined
              ? gt`Draft ${conflict.draftId}: expected base v${conflict.expectedBaseVersion}, latest is v${conflict.currentLatestVersion} (rev ${conflict.expectedDraftRevision} -> ${conflict.currentDraftRevision})`
              : gt`Draft ${conflict.draftId}: expected base v${conflict.expectedBaseVersion}, latest is v${conflict.currentLatestVersion}`}
          </p>
        </div>

        <button
          type="button"
          data-testid="draft-conflict-dismiss"
          onClick={onDismiss}
          className="rounded border border-border bg-muted/40 px-2 py-0.5 text-3xs text-muted-foreground hover:bg-muted"
        >
          {gt`Dismiss`}
        </button>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-2xs">
          <span className="font-medium text-foreground">{gt`Structural diff`}</span>
          <span
            data-testid="draft-conflict-entry-count"
            className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
          >
            {gt`${conflict.diffEntries.length} changes`}
          </span>
        </div>

        {conflict.diffEntries.length === 0 ? (
          <p className="text-2xs text-muted-foreground">
            {gt`No structural diff entries were reported by the server.`}
          </p>
        ) : (
          <ul
            data-testid="draft-conflict-diff-list"
            className="max-h-60 space-y-1.5 overflow-y-auto"
          >
            {conflict.diffEntries.map((entry, idx) => {
              const beforeText = formatDiffSnippet(entry.before);
              const afterText = formatDiffSnippet(entry.after);
              return (
                <li
                  key={`${entry.kind}:${entry.path}:${entry.nodeId ?? ""}:${entry.edgeId ?? ""}:${entry.summary}`}
                  data-testid={`draft-conflict-diff-entry-${idx}`}
                  className="space-y-1 rounded border border-border bg-muted/20 p-2"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-medium ${diffKindClass(entry.kind)}`}
                    >
                      {diffKindLabel(entry.kind, gt)}
                    </span>
                    <span className="font-mono text-3xs text-muted-foreground">{entry.path}</span>
                    {entry.nodeId !== undefined ? (
                      <span className="rounded bg-muted px-1 py-0.5 font-mono text-3xs text-foreground">
                        {entry.nodeId}
                      </span>
                    ) : null}
                  </div>

                  <p className="text-2xs text-foreground">{entry.summary}</p>

                  {beforeText !== null || afterText !== null ? (
                    <div className="grid gap-1 font-mono text-3xs sm:grid-cols-2">
                      {beforeText !== null ? (
                        <div className="overflow-x-auto rounded border border-destructive/30 bg-destructive/5 p-1 text-destructive">
                          {gt`Before:`} {beforeText}
                        </div>
                      ) : null}
                      {afterText !== null ? (
                        <div className="overflow-x-auto rounded border border-success/30 bg-success/5 p-1 text-success">
                          {gt`After:`} {afterText}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-2">
        {onReloadLatest ? (
          <button
            type="button"
            data-testid="draft-conflict-reload"
            onClick={() => {
              void onReloadLatest();
            }}
            className="rounded border border-info/40 bg-info/15 px-2.5 py-1 text-2xs font-medium text-info hover:bg-info/25"
          >
            {gt`Reload latest version`}
          </button>
        ) : null}
      </div>
    </div>
  );
}
