import {
  earlierChecksPassedText,
  personLookText,
  remoteProofText,
  unprovenChangeText,
} from "@t3tools/shared/factoryInbox";
import type { RequestProgress } from "@t3tools/shared/factoryBoardStatus";
import { ComparisonNote, comparisonFor } from "./ComparisonNote";
import { TechnicalDetails } from "../TechnicalDetails";
import type {
  CriterionId,
  CriterionSpec,
  CriterionVerdict,
  RunAcceptance,
  SuiteAccounting,
  VerdictRecord,
} from "@t3tools/contracts/factoryEvidence";
import { LOOK_WAITS, parsePersonLook } from "@t3tools/contracts/factoryIdeation";
import type { FactoryWorkItemOperation } from "@t3tools/contracts/factoryIntake";
import { useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";

type Translate = ReturnType<typeof useGT>;

export interface GrantExceptionDraft {
  readonly criterionId: CriterionId;
  readonly rationale: string;
  readonly alternativesConsidered: ReadonlyArray<string>;
}

export interface VerdictSummaryTableProps {
  readonly progress?: RequestProgress;
  /** Why this is not the build's current result: the check settings changed, or another attempt made it. */
  readonly earlierResult?: "settings" | "other_build" | undefined;
  /** A later check of this run still has to run, so the run is not accepted yet. */
  readonly waitsForCheck?: boolean | undefined;
  /** Whether the passed checks show a change is not known yet. */
  readonly boardBehind?: boolean | undefined;
  readonly operation?: FactoryWorkItemOperation | undefined;
  readonly criteria: ReadonlyArray<CriterionSpec>;
  readonly verdicts: ReadonlyArray<VerdictRecord>;
  readonly accounting: SuiteAccounting;
  readonly acceptance: RunAcceptance;
  /** What a person said about a build whose page opened, with their name when it is known. */
  readonly lookStatus?: string | undefined;
  readonly canGrantException?: boolean;
  readonly waiverStatus?: (
    criterionId: CriterionId,
  ) => "approved" | "pending" | "request" | "unavailable";
  readonly onAskForFix?: ((note: string, ticket?: string) => void) | undefined;
  readonly onRequestWaiver?: (criterionId: CriterionId) => Promise<void>;
  readonly onGrantException?: (draft: GrantExceptionDraft) => void | Promise<void>;
}

// The web verifier sends one string. Update these patterns when its wording changes
// and leave unfamiliar observations intact.
function visibleObservation(record: VerdictRecord) {
  const text = record.observedSummary;
  if (record.pluginName !== "factory.verifier.web") return text;
  const result = text.replace(
    / Build: (?:sandbox-exec|bwrap), network off\.(?: Network enabled for npm ci only\.)?$/,
    "",
  );
  if (record.verdict === "pass") {
    const index = result.lastIndexOf(" Verified at http");
    if (index > 0 && result.indexOf(" Not covered:", index) > index) return result.slice(0, index);
  }
  return result.replace(/Observed failure at https?:\/\/\S+: /, "");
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

function recovery(record: VerdictRecord | undefined, gt: Translate) {
  if (!record) return gt`No result yet. Run verification for this criterion.`;
  if (!record.valid || record.invalidatedAtMs !== null)
    return gt`This result expired. Run verification again for the current revision.`;
  switch (record.blockedCause) {
    case "head_mismatch":
    case "build_mismatch":
    case "invalidated":
      return gt`This result is stale. Verify the current commit and build again.`;
    case "missing_artifact":
      return gt`Proof is missing or does not match this check. Run verification again to capture new proof.`;
    case "plugin_disabled":
      return gt`Ask a project admin to enable this verifier, then run the check again.`;
    case "driver_unavailable":
      return gt`The test driver was unavailable. Restore the test environment and retry.`;
    case "result_without_click":
      return gt`This text appears without the click, so the check can't prove the button works. Send the build back or change the check.`;
    case "no_check_executed":
    case "no_verdict_recorded":
      return gt`No check completed. Review the verifier setup and retry.`;
    case "registry_auth":
      return gt`The build could not download a private package. Bind a registry token to the verifier, then verify again.`;
    case "restore_failed":
    case "pods_failed":
    case "build_failed":
      return gt`The verifier's build of this commit failed. Open the build log attached to this check to see why, fix the build, and verify again.`;
    case "timeout":
      return gt`The verifier's build of this commit did not finish in time. Open the build log attached to this check, then verify again.`;
    default:
      return gt`Review the verifier output. The build review shows whether this build can be verified again.`;
  }
}

export function VerdictSummaryTable(props: VerdictSummaryTableProps) {
  const { requestId, runId, intentRevision } = props.acceptance;
  return <RunVerdicts key={JSON.stringify([requestId, runId, intentRevision])} {...props} />;
}

function RunVerdicts(props: VerdictSummaryTableProps) {
  const gt = useGT();
  const location = remoteProofText(props.operation, gt);
  const {
    criteria,
    verdicts,
    accounting,
    acceptance,
    canGrantException = false,
    onGrantException,
  } = props;

  const [waivingVerdictId, setWaivingVerdictId] = useState<VerdictRecord["verdictId"] | null>(null);
  const [rationale, setRationale] = useState("");
  const [alternativesText, setAlternativesText] = useState("");
  const [waiverFailed, setWaiverFailed] = useState(false);
  const [failedRequest, setFailedRequest] = useState<VerdictRecord["verdictId"] | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const verdictsByCriterion = new Map<string, VerdictRecord>();
  for (const record of verdicts) {
    if (
      record.requestId !== acceptance.requestId ||
      record.runId !== acceptance.runId ||
      record.intentRevision !== acceptance.intentRevision
    )
      continue;
    verdictsByCriterion.set(record.criterionId, record);
  }

  const waiting =
    props.progress === "queued" ||
    props.progress === "building" ||
    props.progress === "resuming" ||
    props.progress === "checking" ||
    props.progress === "revising";
  const missing = waiting
    ? criteria.filter((criterion) => !verdictsByCriterion.has(criterion.criterionId)).length
    : 0;
  // Acceptance treats missing records as blocked. Only the display distinguishes pending checks.
  const blocked = Math.max(0, accounting.blocked - missing);
  const pendingOnly = missing > 0 && blocked === 0 && accounting.failed === 0;
  const previous =
    props.earlierResult ||
    (waiting &&
      (props.progress === "revising" ||
        props.progress === "building" ||
        props.progress === "resuming") &&
      (accounting.failed > 0 || blocked > 0));
  // The page check never answers what a person was asked to look for.
  const looks =
    criteria.length > 0 && criteria.every((c) => parsePersonLook(c.expectationText) !== null);
  const lookWaits =
    acceptance.blockingReasons.length === 1 && acceptance.blockingReasons[0] === LOOK_WAITS;
  const lookStatus = acceptance.accepted
    ? (props.lookStatus ?? gt`Judged by a person`)
    : lookWaits
      ? personLookText({}, gt)
      : accounting.failed > 0
        ? gt`A check failed.`
        : gt`The page check has no valid result.`;
  const unproven =
    acceptance.accepted && !props.earlierResult ? props.operation?.unprovenChange : undefined;
  const judged = looks && acceptance.accepted && lookStatus !== personLookText({}, gt);
  const handleSubmitWaiver = async (criterionId: CriterionId) => {
    const trimmedRationale = rationale.trim();
    if (trimmedRationale.length === 0 || !onGrantException) return;
    const alternativesConsidered = alternativesText
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    setWaiverFailed(false);
    setSubmitting(true);
    try {
      await onGrantException({
        criterionId,
        rationale: trimmedRationale,
        alternativesConsidered,
      });
      setWaivingVerdictId(null);
      setRationale("");
      setAlternativesText("");
    } catch {
      setWaiverFailed(true);
    }
    setSubmitting(false);
  };

  return (
    <section
      aria-label={gt`Verification verdicts`}
      data-testid="verdict-summary-table"
      className="space-y-3 [overflow-wrap:anywhere] rounded-lg border border-border bg-background p-3 text-xs"
    >
      {pendingOnly ? (
        <p
          role="status"
          className="text-muted-foreground"
        >{gt`Check results will appear here automatically.`}</p>
      ) : (
        <div
          data-testid="verdict-acceptance-banner"
          className={`rounded-md border px-3 py-2 ${
            props.earlierResult ||
            ((props.waitsForCheck || props.boardBehind) && acceptance.accepted) ||
            (looks && (lookWaits || (acceptance.accepted && !judged))) ||
            (unproven && !unproven.judgedBy)
              ? "border-border bg-muted text-muted-foreground"
              : acceptance.accepted
                ? "border-success/35 bg-success/10 text-success"
                : "border-destructive/35 bg-destructive/10 text-destructive"
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold">
              {previous && <>{gt`Earlier result`} · </>}
              {props.earlierResult === "other_build"
                ? gt`This result is from an earlier attempt, not from this build.`
                : props.earlierResult === "settings"
                  ? gt`Check settings changed since this result. Verify again before approving.`
                  : looks
                    ? lookStatus
                    : !acceptance.accepted
                      ? gt`Not all checks passed`
                      : unproven
                        ? unprovenChangeText(unproven, gt)
                        : props.boardBehind
                          ? gt`Checking build`
                          : accounting.excepted > 0
                            ? gt`Checks passed, ${{ waived: accounting.excepted }} waived`
                            : props.waitsForCheck
                              ? earlierChecksPassedText(gt)
                              : gt`Checks passed`}
            </span>
            <TechnicalDetails>
              <span className="text-2xs opacity-85">
                {gt`Intent rev ${{ rev: acceptance.intentRevision }}`}
              </span>
            </TechnicalDetails>
          </div>
          {location && <p>{location}</p>}
          {!acceptance.accepted &&
          acceptance.blockingReasons.length > 0 &&
          !(looks && lookWaits) ? (
            <details className="mt-1">
              <summary className="cursor-pointer">{gt`View verification details`}</summary>
              <ul className="mt-1 list-disc space-y-0.5 ps-4 text-2xs">
                {acceptance.blockingReasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      )}

      {!looks && (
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
          <span
            className={
              props.earlierResult
                ? "rounded border border-border px-2 py-0.5"
                : "rounded border border-success/30 px-2 py-0.5 text-success"
            }
          >
            {gt`Passed: ${{ count: accounting.passed }}`}
          </span>
          <span
            className={
              props.earlierResult
                ? "rounded border border-border px-2 py-0.5"
                : "rounded border border-destructive/30 px-2 py-0.5 text-destructive"
            }
          >
            {gt`Failed: ${{ count: accounting.failed }}`}
          </span>
          <span className="rounded border border-warning/35 px-2 py-0.5 text-warning-foreground">
            {gt`Blocked: ${{ count: blocked }}`}
          </span>
          <span className="rounded border border-info/30 px-2 py-0.5 text-info">
            {gt`Excepted: ${{ count: accounting.excepted }}`}
          </span>
        </div>
      )}

      {criteria.length === 0 ? (
        <p className="text-muted-foreground">
          {gt`No frozen verification criteria recorded for this run yet.`}
        </p>
      ) : (
        <div className="space-y-2">
          {criteria.map((criterion) => {
            const comparison = comparisonFor(props.operation, criterion.criterionId);
            const record = verdictsByCriterion.get(criterion.criterionId);
            const pending = waiting && !record;
            const effectiveVerdict: CriterionVerdict =
              record === undefined || !record.valid || record.invalidatedAtMs !== null
                ? "blocked"
                : record.verdict;
            const canWaive =
              criterion.intentRevision === acceptance.intentRevision &&
              criterion.requestId === acceptance.requestId &&
              record?.valid === true &&
              record.invalidatedAtMs === null &&
              // Lost proof is recovered by verifying again, not waived.
              record.blockedCause !== "missing_artifact" &&
              canGrantException &&
              onGrantException !== undefined &&
              (effectiveVerdict === "fail" || effectiveVerdict === "blocked");
            const observation = record && visibleObservation(record);
            const status = props.waiverStatus?.(criterion.criterionId) ?? "approved";
            const isWaiving =
              canWaive && status === "approved" && waivingVerdictId === record.verdictId;

            return (
              <div
                key={criterion.criterionId}
                data-testid={`verdict-row-${criterion.criterionId}`}
                className="space-y-1.5 rounded-md border border-border/80 bg-muted/20 p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {pending ? (
                      <span
                        data-testid={`verdict-badge-${criterion.criterionId}`}
                        className="text-muted-foreground"
                      >{gt`Not checked yet`}</span>
                    ) : looks && effectiveVerdict === "pass" ? null : (
                      <span
                        data-testid={`verdict-badge-${criterion.criterionId}`}
                        className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-2xs font-medium uppercase ${props.earlierResult ? "border-border text-muted-foreground" : verdictBadgeClass(effectiveVerdict)}`}
                      >
                        {verdictLabel(effectiveVerdict, gt)}
                      </span>
                    )}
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
                </div>
                <div className="grid gap-1 text-2xs sm:grid-cols-2">
                  <div className="rounded bg-background/80 p-1.5">
                    <span className="font-medium text-muted-foreground">{gt`Expected:`}</span>{" "}
                    <span>{record?.expectedSummary || criterion.expectationText}</span>
                    {comparison && record?.verdict === "pass" && (
                      <ComparisonNote result={comparison} />
                    )}
                  </div>
                  <div className="rounded bg-background/80 p-1.5">
                    <span className="font-medium text-muted-foreground">{gt`Observed:`}</span>{" "}
                    <span>
                      {record === undefined
                        ? gt`Awaiting verification`
                        : observation || gt`No visible observation`}
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {props.onAskForFix && effectiveVerdict === "fail" && record?.valid && (
                    <Button
                      size="compact"
                      onClick={() =>
                        props.onAskForFix?.(record.observedSummary || criterion.expectationText)
                      }
                    >{gt`Ask for a fix`}</Button>
                  )}
                  {canWaive && status === "request" && props.onRequestWaiver ? (
                    <Button
                      type="button"
                      size="compact"
                      variant="outline"
                      disabled={submitting}
                      onClick={async () => {
                        setFailedRequest(null);
                        setSubmitting(true);
                        try {
                          await props.onRequestWaiver?.(criterion.criterionId);
                        } catch {
                          setFailedRequest(record.verdictId);
                        }
                        setSubmitting(false);
                      }}
                    >{gt`Request waiver approval`}</Button>
                  ) : null}
                  {canWaive && status === "request" && failedRequest === record.verdictId ? (
                    <p role="alert">{gt`Waiver request was not confirmed. Refresh the check and retry.`}</p>
                  ) : null}
                  {canWaive && status === "pending" ? (
                    <span role="status">{gt`Awaiting approval in Decisions`}</span>
                  ) : null}
                  {canWaive && status === "approved" ? (
                    <Button
                      type="button"
                      data-testid={`grant-exception-button-${criterion.criterionId}`}
                      size="compact"
                      variant="outline"
                      disabled={submitting}
                      aria-expanded={isWaiving}
                      onClick={() => {
                        setWaiverFailed(false);
                        setWaivingVerdictId(isWaiving ? null : record.verdictId);
                        setRationale("");
                        setAlternativesText("");
                      }}
                    >
                      {isWaiving ? gt`Cancel waiver` : gt`Grant exception waiver`}
                    </Button>
                  ) : null}
                </div>

                {!pending && effectiveVerdict === "blocked" ? (
                  <p className="text-warning-foreground">{recovery(record, gt)}</p>
                ) : null}
                {record ? (
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-2xs text-muted-foreground">
                    <TechnicalDetails>
                      {observation !== record.observedSummary && <p>{record.observedSummary}</p>}
                      <p>{gt`Verifier ${{ name: record.pluginName }} · ${{ version: record.pluginVersion }}`}</p>
                      {gt`Attempt ${{ id: record.attemptId }}`}
                    </TechnicalDetails>
                    {record.artifactIds.length > 0 ? (
                      <details>
                        <summary className="cursor-pointer font-medium text-foreground">{gt`Proof references (${{ count: record.artifactIds.length }})`}</summary>
                        <ul className="font-mono">
                          {record.artifactIds.map((id) => (
                            <li key={id}>{id}</li>
                          ))}
                        </ul>
                      </details>
                    ) : record.executed ? (
                      <span>{gt`No proof visible to you`}</span>
                    ) : null}
                  </div>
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
                      <Textarea
                        data-testid={`waiver-rationale-${criterion.criterionId}`}
                        rows={2}
                        value={rationale}
                        onChange={(event) => setRationale(event.target.value)}
                        placeholder={gt`Explain why this criterion is waived for this intent revision`}
                        disabled={submitting}
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-2xs text-muted-foreground">
                        {gt`Alternatives considered (one per line)`}
                      </span>
                      <Textarea
                        data-testid={`waiver-alternatives-${criterion.criterionId}`}
                        rows={2}
                        value={alternativesText}
                        onChange={(event) => setAlternativesText(event.target.value)}
                        placeholder={gt`Fix in current revision`}
                        disabled={submitting}
                      />
                    </label>
                    {waiverFailed ? (
                      <p
                        role="alert"
                        className="text-destructive"
                      >{gt`Waiver not confirmed. Check the approval decision and your project permissions before retrying.`}</p>
                    ) : null}
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        data-testid={`waiver-submit-${criterion.criterionId}`}
                        disabled={submitting || rationale.trim().length === 0}
                        size="compact"
                        onClick={() => void handleSubmitWaiver(criterion.criterionId)}
                      >
                        {submitting ? gt`Submitting…` : gt`Confirm exception waiver`}
                      </Button>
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
