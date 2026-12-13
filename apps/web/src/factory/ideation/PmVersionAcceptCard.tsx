import { Button } from "~/components/ui/button";
import { useGT, useMessages } from "gt-react";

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

export function PmVersionAcceptCard(props: PmVersionAcceptCardProps) {
  const gt = useGT();
  const m = useMessages();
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

  const stageLabel = m(STAGE_LABELS[stage]);
  const blocked = openQuestionCount > 0;
  const reviewOnly = stage === "spec_review" || stage === "ready_for_build" || stage === "draft";
  const shortPathEligible =
    stage === "discuss" &&
    onSelectShortPath !== undefined &&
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
        {summary ? (
          <p className="whitespace-pre-wrap rounded bg-muted/40 p-2 text-foreground [overflow-wrap:anywhere]">
            {summary}
          </p>
        ) : (
          <p className="text-muted-foreground">{gt`Read the full version in the thread before continuing.`}</p>
        )}
        {blocked && (
          <p role="status">{gt`Answer the remaining questions before accepting this version. Open questions · ${{ count: openQuestionCount }}`}</p>
        )}
        {reviewOnly && (
          <p role="status">{gt`Review and freeze the acceptance criteria before starting a build.`}</p>
        )}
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
          <p data-testid="short-path-reason" className="text-foreground [overflow-wrap:anywhere]">
            {shortPathOffer.reason}
          </p>
          <Button
            size="compact"
            type="button"
            data-testid="select-short-path-btn"
            disabled={busy || !isOwner || onSelectShortPath === undefined}
            onClick={() => void onSelectShortPath?.(shortPathOffer.offeredVersion)}
          >
            {gt`Use Short Path (skip Feasibility & Plan)`}
          </Button>
          {!isOwner && (
            <p className="text-3xs text-muted-foreground">
              {gt`Only the owning PM can choose the Short Path.`}
            </p>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="compact"
          type="button"
          data-testid="accept-version-btn"
          disabled={busy || !isOwner || blocked || reviewOnly}
          onClick={() => void onAcceptVersion(versionNumber)}
        >
          {gt`Accept version ${{ version: versionNumber }}`}
        </Button>

        {onRequestChanges && (
          <Button
            size="compact"
            type="button"
            data-testid="request-changes-btn"
            disabled={busy || !isOwner}
            onClick={onRequestChanges}
            variant="outline"
          >
            {gt`Request changes`}
          </Button>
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
