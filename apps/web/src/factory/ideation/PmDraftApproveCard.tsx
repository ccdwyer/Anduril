import { Checkbox } from "~/components/ui/checkbox";
import { Button } from "~/components/ui/button";
import { useGT } from "gt-react";
import { useState } from "react";

import type { IdeationDraftItem } from "./ideationTypes";

export interface PmDraftApproveCardProps {
  readonly cost?: React.ReactNode;
  readonly versionNumber: number;
  readonly wholeFeatureCheck?: string;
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

export function PmDraftApproveCard(props: PmDraftApproveCardProps) {
  return <DraftSelection key={JSON.stringify([props.versionNumber, props.drafts])} {...props} />;
}

function DraftSelection(props: PmDraftApproveCardProps) {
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
  const summaries = drafts
    .filter((d) => selectedIds.includes(d.id))
    .map((d) => d.summary)
    .filter(Boolean);
  const staleCheck = !!props.wholeFeatureCheck && selectedIds.length > 1 && skippedIds.length > 0;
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
        <p role="status" className="text-muted-foreground [overflow-wrap:anywhere]">
          {drafts.length === 0
            ? gt`No build tickets are listed. Review the engineer notes in the thread.`
            : gt`${{ selected: selectedIds.length }} of ${{ total: drafts.length }} tickets selected`}
          {skippedIds.length > 0 && <> · {gt`Excluded · ${{ ids: skippedIds.join(", ") }}`}</>}
        </p>
        {!isOwner && <p>{gt`Only the owning PM can approve drafts.`}</p>}
        {hold && <p>{gt`Answer the open questions above before approving.`}</p>}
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
                  <Checkbox
                    data-testid={`draft-checkbox-${draft.id}`}
                    checked={checked}
                    disabled={!isOwner || busy}
                    onCheckedChange={() => toggleDraft(draft.id)}
                  />
                  <span className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                    <span className="block font-medium text-foreground">
                      <span className="mr-1.5 font-mono text-2xs text-muted-foreground">
                        {draft.id}
                      </span>
                      {draft.title}
                    </span>
                    {draft.summary && (
                      <span className="block whitespace-pre-wrap text-muted-foreground">
                        {draft.summary}
                      </span>
                    )}
                  </span>
                </label>
                {draft.dependsOn?.length ? (
                  <p className="mt-1 pl-6 text-muted-foreground [overflow-wrap:anywhere]">{gt`Requires · ${{ ids: draft.dependsOn.join(", ") }}`}</p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {selectedIds.length > 1 && props.wholeFeatureCheck && (
        <p className="wrap-anywhere">
          <strong>{gt`Whole feature`}</strong> · {props.wholeFeatureCheck}
        </p>
      )}
      {new Set(summaries).size < summaries.length && (
        <p role="alert">{gt`Two tickets use the same check. Give each one a result you can verify separately.`}</p>
      )}
      {staleCheck && (
        <p
          role="alert"
          className="text-destructive"
        >{gt`Request changes so the whole-feature check fits the remaining tickets.`}</p>
      )}
      {missingSelection && (
        <p data-testid="draft-selection-error" role="alert" className="text-destructive">
          {gt`Choose one or more tickets.`}
        </p>
      )}

      {drafts.length > 0 && props.cost}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="compact"
          type="button"
          data-testid="approve-drafts-btn"
          disabled={busy || hold || !isOwner || missingSelection || staleCheck}
          onClick={() => void onApproveDrafts(selectedIds, versionNumber)}
        >
          {drafts.length === 0
            ? gt`Approve engineer notes`
            : gt`Approve selected tickets (${{ count: selectedIds.length }})`}
        </Button>
        {onRequestChanges && (
          <Button
            size="compact"
            type="button"
            data-testid="drafts-request-changes-btn"
            disabled={busy || !isOwner}
            onClick={onRequestChanges}
            variant="outline"
          >
            {gt`Request changes`}
          </Button>
        )}
      </div>
    </section>
  );
}
