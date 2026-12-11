import { useGT } from "gt-react";

import { STAGE_LABELS, type IdeationShortPathOffer, type IdeationStage } from "./ideationTypes";

export interface PmVersionAcceptCardProps {
  readonly stage: IdeationStage;
  readonly versionNumber: number;
  readonly summary?: string;
  readonly openQuestionCount: number;
  readonly isOwner: boolean;
  readonly shortPathOffer?: IdeationShortPathOffer | null;
  readonly busy?: boolean;
  readonly onAcceptVersion: (versionNumber: number) => void | Promise<void>;
  readonly onRequestChanges?: () => void;
  readonly onSelectShortPath?: (offeredVersion: number) => void | Promise<void>;
}

/**
 * Port of `damage-control/web/src/cards/AcceptVersionBody.tsx`: allows the owning PM to accept
 * the current understanding/feasibility/plan version, request changes, or pick the offered
 * Short Path strictly when 0 open questions remain.
 */
export function PmVersionAcceptCard(props: PmVersionAcceptCardProps) {
  const gt = useGT();
  const {
    stage,
    versionNumber,
    summary,
    openQuestionCount,
    isOwner,
    shortPathOffer = null,
    busy = false,
    onAcceptVersion,
    onRequestChanges,
    onSelectShortPath,
  } = props;

  const stageLabel = STAGE_LABELS[stage];
  const shortPathEligible =
    stage === "discuss" &&
    shortPathOffer !== null &&
    shortPathOffer.offeredVersion === versionNumber &&
    openQuestionCount === 0;

  return (
    <section
      aria-label={gt`Accept version`}
      data-testid="pm-version-accept-card"
      className="space-y-3 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="space-y-1">
        <h3 className="font-semibold text-foreground">
          {gt`${{ stage: stageLabel }} version ${{ version: versionNumber }}`}
        </h3>
        <p className="text-muted-foreground">
          {gt`Read ${{ stage: stageLabel }} version ${{ version: versionNumber }} in the thread, then choose the next step.`}
        </p>
        {summary && <p className="rounded bg-muted/40 p-2 text-foreground">{summary}</p>}
      </div>

      {shortPathEligible && (
        <div
          data-testid="short-path-offer-box"
          className="space-y-2 rounded-md border border-success/40 bg-success/10 p-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-success-foreground">
              {gt`Short Path available`}
            </span>
            <span className="font-mono text-3xs text-success-foreground">
              v{shortPathOffer.offeredVersion}
            </span>
          </div>
          <p data-testid="short-path-reason" className="text-foreground">
            {shortPathOffer.reason}
          </p>
          <button
            type="button"
            data-testid="select-short-path-btn"
            disabled={busy || !isOwner || onSelectShortPath === undefined}
            onClick={() => void onSelectShortPath?.(shortPathOffer.offeredVersion)}
            className="rounded bg-primary px-3 py-1.5 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {gt`Use Short Path (skip Feasibility & Plan)`}
          </button>
          {!isOwner && (
            <p className="text-3xs text-muted-foreground">
              {gt`Only the owning PM can choose the Short Path.`}
            </p>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="accept-version-btn"
          disabled={busy || !isOwner}
          onClick={() => void onAcceptVersion(versionNumber)}
          className="rounded bg-primary px-3 py-1.5 font-medium text-primary-foreground disabled:opacity-50"
        >
          {gt`Accept version ${{ version: versionNumber }}`}
        </button>

        {onRequestChanges && (
          <button
            type="button"
            data-testid="request-changes-btn"
            disabled={busy}
            onClick={onRequestChanges}
            className="rounded border border-border bg-background px-3 py-1.5 font-medium hover:bg-muted disabled:opacity-50"
          >
            {gt`Request changes`}
          </button>
        )}
      </div>

      {!isOwner && (
        <p className="text-3xs text-muted-foreground">
          {gt`Only the owning PM can accept this version.`}
        </p>
      )}
    </section>
  );
}
