import { useGT } from "gt-react";
import { useState } from "react";

import type { IdeationDraftItem } from "./ideationTypes";

export interface PmDraftApproveCardProps {
  readonly versionNumber: number;
  readonly drafts: ReadonlyArray<IdeationDraftItem>;
  readonly isOwner: boolean;
  readonly busy?: boolean;
  readonly hold?: boolean;
  readonly onApproveDrafts: (
    selectedDraftIds: ReadonlyArray<string>,
    versionNumber: number,
  ) => void | Promise<void>;
  readonly onRequestChanges?: () => void;
}

/**
 * Port of `damage-control/web/src/cards/ApproveDraftsBody.tsx`: lets the owning PM select which
 * drafted build tickets to approve and freeze criteria for, or approve engineer-notes-only versions.
 */
export function PmDraftApproveCard(props: PmDraftApproveCardProps) {
  const gt = useGT();
  const {
    versionNumber,
    drafts,
    isOwner,
    busy = false,
    hold = false,
    onApproveDrafts,
    onRequestChanges,
  } = props;

  const [skippedIds, setSkippedIds] = useState<ReadonlyArray<string>>([]);
  const selectedIds = drafts.map((d) => d.id).filter((id) => !skippedIds.includes(id));
  const missingSelection = drafts.length > 0 && selectedIds.length === 0;

  const toggleDraft = (id: string) => {
    setSkippedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  return (
    <section
      aria-label={gt`Approve drafts`}
      data-testid="pm-draft-approve-card"
      className="space-y-3 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="space-y-1">
        <h3 className="font-semibold text-foreground">
          {gt`Approve drafts (v${{ version: versionNumber }})`}
        </h3>
        {drafts.length === 0 ? (
          <p className="text-muted-foreground">
            {gt`This version has no Build tickets. It has only engineer tasks.`}
          </p>
        ) : (
          <p className="text-muted-foreground">
            {drafts.length === 1
              ? gt`1 Build ticket. Clear the box to leave a ticket out.`
              : gt`${{ count: drafts.length }} Build tickets. Clear the box of a ticket to leave it out.`}
          </p>
        )}
      </div>

      {drafts.length > 0 && (
        <ul className="space-y-1.5">
          {drafts.map((draft) => {
            const checked = !skippedIds.includes(draft.id);
            return (
              <li
                key={draft.id}
                className="rounded border border-border/80 bg-muted/20 px-2.5 py-1.5"
              >
                <label className="flex cursor-pointer items-start gap-2">
                  <input
                    type="checkbox"
                    data-testid={`draft-checkbox-${draft.id}`}
                    checked={checked}
                    disabled={!isOwner || busy}
                    onChange={() => toggleDraft(draft.id)}
                    className="mt-0.5"
                  />
                  <span className="space-y-0.5">
                    <span className="block font-medium text-foreground">
                      <span className="mr-1.5 font-mono text-2xs text-muted-foreground">
                        {draft.id}
                      </span>
                      {draft.title}
                    </span>
                    {draft.summary && (
                      <span className="block text-2xs text-muted-foreground">{draft.summary}</span>
                    )}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}

      {missingSelection && (
        <p data-testid="draft-selection-error" role="alert" className="text-destructive">
          {gt`Choose one or more tickets.`}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="approve-drafts-btn"
          disabled={busy || hold || !isOwner || missingSelection}
          onClick={() => void onApproveDrafts(selectedIds, versionNumber)}
          className="rounded bg-primary px-3 py-1.5 font-medium text-primary-foreground disabled:opacity-50"
        >
          {gt`Approve & freeze criteria (${{ count: selectedIds.length }})`}
        </button>
        {onRequestChanges && (
          <button
            type="button"
            data-testid="drafts-request-changes-btn"
            disabled={busy}
            onClick={onRequestChanges}
            className="rounded border border-border bg-background px-3 py-1.5 font-medium hover:bg-muted disabled:opacity-50"
          >
            {gt`Request changes`}
          </button>
        )}
      </div>
    </section>
  );
}
