import type {
  CriterionId,
  CriterionSpec,
  CriterionVerdict,
  RunAcceptance,
  SuiteAccounting,
  VerdictRecord,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

type Translate = ReturnType<typeof useGT>;

export interface GrantExceptionDraft {
  readonly criterionId: CriterionId;
  readonly rationale: string;
  readonly alternativesConsidered: ReadonlyArray<string>;
}

export interface VerdictSummaryTableProps {
  readonly criteria: ReadonlyArray<CriterionSpec>;
  readonly verdicts: ReadonlyArray<VerdictRecord>;
  readonly accounting: SuiteAccounting;
  readonly acceptance: RunAcceptance;
  readonly canGrantException?: boolean;
  readonly onGrantException?: (draft: GrantExceptionDraft) => void | Promise<void>;
}

function verdictBadgeClass(verdict: CriterionVerdict): string {
  switch (verdict) {
    case "pass":
      return "border-success/35 bg-success/12 text-success";
    case "fail":
      return "border-destructive/40 bg-destructive/12 text-destructive";
    case "blocked":
      return "border-warning/40 bg-warning-surface text-warning-foreground";
    case "exception":
      return "border-info/35 bg-info/12 text-info";
  }
}

function verdictLabel(verdict: CriterionVerdict, gt: Translate): string {
  switch (verdict) {
    case "pass":
      return gt`pass`;
    case "fail":
      return gt`fail`;
    case "blocked":
      return gt`blocked`;
    case "exception":
      return gt`exception`;
  }
}

/**
 * B2-3 PM UI: displays frozen criteria, N7 verdict badges (`pass`/`fail`/`blocked`/`exception`),
 * suite accounting, derived run acceptance banner, expected vs observed diff, and revision-bound
 * exception waiver controls.
 */
export function VerdictSummaryTable(props: VerdictSummaryTableProps) {
  const gt = useGT();
  const {
    criteria,
    verdicts,
    accounting,
    acceptance,
    canGrantException = false,
    onGrantException,
  } = props;

  const [waivingCriterionId, setWaivingCriterionId] = useState<CriterionId | null>(null);
  const [rationale, setRationale] = useState("");
  const [alternativesText, setAlternativesText] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const verdictsByCriterion = new Map<string, VerdictRecord>();
  for (const record of verdicts) {
    verdictsByCriterion.set(record.criterionId, record);
  }

  const handleSubmitWaiver = async (criterionId: CriterionId) => {
    const trimmedRationale = rationale.trim();
    if (trimmedRationale.length === 0 || !onGrantException) return;
    const alternativesConsidered = alternativesText
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    setSubmitting(true);
    try {
      await onGrantException({
        criterionId,
        rationale: trimmedRationale,
        alternativesConsidered,
      });
      setWaivingCriterionId(null);
      setRationale("");
      setAlternativesText("");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      aria-label={gt`Verification verdicts`}
      data-testid="verdict-summary-table"
      className="space-y-3 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div
        data-testid="verdict-acceptance-banner"
        className={`rounded-md border px-3 py-2 ${
          acceptance.accepted
            ? "border-success/35 bg-success/10 text-success"
            : "border-destructive/35 bg-destructive/10 text-destructive"
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold">
            {acceptance.accepted ? gt`Run accepted` : gt`Run not accepted`}
          </span>
          <span className="text-2xs opacity-85">
            {gt`Intent rev ${{ rev: acceptance.intentRevision }}`}
          </span>
        </div>
        {!acceptance.accepted && acceptance.blockingReasons.length > 0 ? (
          <ul className="mt-1 list-disc space-y-0.5 ps-4 text-2xs">
            {acceptance.blockingReasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        ) : null}
      </div>

      <div
        data-testid="verdict-suite-accounting"
        className="flex flex-wrap gap-2 text-2xs text-muted-foreground"
      >
        <span className="rounded border border-border px-2 py-0.5">
          {gt`Total: ${{ count: accounting.total }}`}
        </span>
        <span className="rounded border border-border px-2 py-0.5">
          {gt`Executed: ${{ count: accounting.executed }}`}
        </span>
        <span className="rounded border border-success/30 px-2 py-0.5 text-success">
          {gt`Passed: ${{ count: accounting.passed }}`}
        </span>
        <span className="rounded border border-destructive/30 px-2 py-0.5 text-destructive">
          {gt`Failed: ${{ count: accounting.failed }}`}
        </span>
        <span className="rounded border border-warning/35 px-2 py-0.5 text-warning-foreground">
          {gt`Blocked: ${{ count: accounting.blocked }}`}
        </span>
        <span className="rounded border border-info/30 px-2 py-0.5 text-info">
          {gt`Excepted: ${{ count: accounting.excepted }}`}
        </span>
      </div>

      {criteria.length === 0 ? (
        <p className="text-muted-foreground">
          {gt`No frozen verification criteria recorded for this run yet.`}
        </p>
      ) : (
        <div className="space-y-2">
          {criteria.map((criterion) => {
            const record = verdictsByCriterion.get(criterion.criterionId);
            const effectiveVerdict: CriterionVerdict =
              record === undefined || !record.valid ? "blocked" : record.verdict;
            const canWaive =
              canGrantException &&
              onGrantException !== undefined &&
              (effectiveVerdict === "fail" || effectiveVerdict === "blocked");
            const isWaiving = waivingCriterionId === criterion.criterionId;

            return (
              <div
                key={criterion.criterionId}
                data-testid={`verdict-row-${criterion.criterionId}`}
                className="space-y-1.5 rounded-md border border-border/80 bg-muted/20 p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      data-testid={`verdict-badge-${criterion.criterionId}`}
                      className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-2xs font-medium uppercase ${verdictBadgeClass(effectiveVerdict)}`}
                    >
                      {verdictLabel(effectiveVerdict, gt)}
                    </span>
                    <span className="font-medium text-foreground">{criterion.title}</span>
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                      {criterion.platform}
                    </span>
                    {record !== undefined && !record.valid ? (
                      <span className="rounded border border-warning/40 bg-warning-surface px-1.5 py-0.5 text-3xs text-warning-foreground">
                        {gt`Invalidated`}
                      </span>
                    ) : null}
                  </div>
                  {canWaive ? (
                    <button
                      type="button"
                      data-testid={`grant-exception-button-${criterion.criterionId}`}
                      className="rounded border border-border bg-background px-2 py-0.5 text-2xs font-medium hover:bg-muted"
                      onClick={() => {
                        setWaivingCriterionId(isWaiving ? null : criterion.criterionId);
                        setRationale("");
                        setAlternativesText("");
                      }}
                    >
                      {isWaiving ? gt`Cancel waiver` : gt`Grant exception waiver`}
                    </button>
                  ) : null}
                </div>

                <div className="grid gap-1 text-2xs sm:grid-cols-2">
                  <div className="rounded bg-background/80 p-1.5">
                    <span className="font-medium text-muted-foreground">{gt`Expected:`}</span>{" "}
                    <span>{record?.expectedSummary || criterion.expectationText}</span>
                  </div>
                  <div className="rounded bg-background/80 p-1.5">
                    <span className="font-medium text-muted-foreground">{gt`Observed:`}</span>{" "}
                    <span>
                      {record === undefined
                        ? gt`No check executed (derived blocked)`
                        : record.observedSummary}
                    </span>
                  </div>
                </div>

                {record?.blockedCause ? (
                  <p className="text-2xs text-warning-foreground">
                    {gt`Blocked cause: ${{ cause: record.blockedCause }}`}
                  </p>
                ) : null}

                {record?.waiver ? (
                  <div
                    data-testid={`verdict-waiver-${criterion.criterionId}`}
                    className="rounded border border-info/30 bg-info/8 p-1.5 text-2xs"
                  >
                    <p className="font-medium">
                      {gt`Exception waiver (intent rev ${{ rev: record.waiver.intentRevision }}, granted by ${{ actor: record.waiver.grantedBy }})`}
                    </p>
                    <p>{record.waiver.rationale}</p>
                  </div>
                ) : null}

                {isWaiving ? (
                  <div
                    data-testid={`waiver-form-${criterion.criterionId}`}
                    className="space-y-2 rounded border border-border bg-background p-2"
                  >
                    <p className="text-2xs font-medium">
                      {gt`Revision-bound exception waiver (bound to intent rev ${{ rev: criterion.intentRevision }})`}
                    </p>
                    <label className="block space-y-1">
                      <span className="text-2xs text-muted-foreground">{gt`Rationale`}</span>
                      <textarea
                        data-testid={`waiver-rationale-${criterion.criterionId}`}
                        rows={2}
                        value={rationale}
                        onChange={(event) => setRationale(event.target.value)}
                        placeholder={gt`Explain why this criterion is waived for this intent revision`}
                        className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-2xs text-muted-foreground">
                        {gt`Alternatives considered (one per line)`}
                      </span>
                      <textarea
                        data-testid={`waiver-alternatives-${criterion.criterionId}`}
                        rows={2}
                        value={alternativesText}
                        onChange={(event) => setAlternativesText(event.target.value)}
                        placeholder={gt`Fix in current revision`}
                        className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
                      />
                    </label>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        data-testid={`waiver-submit-${criterion.criterionId}`}
                        disabled={submitting || rationale.trim().length === 0}
                        className="rounded bg-foreground px-2.5 py-1 text-2xs font-medium text-background disabled:opacity-50"
                        onClick={() => void handleSubmitWaiver(criterion.criterionId)}
                      >
                        {submitting ? gt`Submitting…` : gt`Confirm exception waiver`}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
