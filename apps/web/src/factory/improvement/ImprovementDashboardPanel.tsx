import {
  type CanaryRolloutState,
  type FactoryImprovementRecordOwnerDecisionInput,
  type FactoryImprovementRollbackCanaryInput,
  type FailureClusterView,
  type ImprovementProposal,
  type OfflineEvalReport,
  type OfflineEvalVerdict,
  type OwnerDecisionKind,
  type OwnerDecisionRecord,
  type ProjectId,
  type PromotionOutcomeReport,
  type PromotionScope,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

export interface ImprovementDashboardPanelProps {
  readonly projectId: ProjectId;
  readonly clusters: ReadonlyArray<FailureClusterView>;
  readonly clustersError?: string | null;
  readonly proposal?: ImprovementProposal | null;
  readonly evalReport?: OfflineEvalReport | null;
  readonly ownerDecision?: OwnerDecisionRecord | null;
  readonly rollout?: CanaryRolloutState | null;
  readonly outcomeReport?: PromotionOutcomeReport | null;
  readonly canApprove?: boolean;
  readonly canRollback?: boolean;
  readonly onRecordOwnerDecision?: (
    input: FactoryImprovementRecordOwnerDecisionInput,
  ) => void | Promise<OwnerDecisionRecord | undefined>;
  readonly onRollbackCanary?: (
    input: FactoryImprovementRollbackCanaryInput,
  ) => void | Promise<CanaryRolloutState | undefined>;
}

const formatUsd = (value: number): string => `$${value.toFixed(2)}`;
const formatPercent = (rate: number): string => `${(rate * 100).toFixed(1)}%`;

const verdictBadgeClass = (verdict: OfflineEvalVerdict): string => {
  switch (verdict) {
    case "pass":
      return "border-success/50 bg-success/15 text-success";
    case "fail_false_pass_increase":
      return "border-destructive/50 bg-destructive/15 text-destructive";
    case "fail_regression":
      return "border-destructive/40 bg-destructive/10 text-destructive";
    case "inconclusive":
      return "border-warning/50 bg-warning/15 text-warning";
  }
};

/**
 * Milestone F (`F-4`..`F-10`) Reviewed Improvement Dashboard:
 * Renders recurring failure clusters, matched-case offline evaluation metrics, owner scope review,
 * single-project canary status with immutable rollback pointer, and post-promotion outcome reports.
 */
export function ImprovementDashboardPanel(props: ImprovementDashboardPanelProps) {
  // R2-S4-25: Key stateful body by projectId so all form/error state resets cleanly on project switch.
  return <ImprovementDashboardPanelBody key={props.projectId} {...props} />;
}

function ImprovementDashboardPanelBody(props: ImprovementDashboardPanelProps) {
  const gt = useGT();
  const {
    projectId,
    clusters,
    clustersError = null,
    proposal = null,
    evalReport = null,
    ownerDecision = null,
    rollout = null,
    outcomeReport = null,
    canApprove = false,
    canRollback = false,
    onRecordOwnerDecision,
    onRollbackCanary,
  } = props;

  const [selectedScope, setSelectedScope] = useState<PromotionScope>(
    proposal?.requestedScope ?? "single_project",
  );
  const [decisionRationale, setDecisionRationale] = useState("");
  const [submittingDecision, setSubmittingDecision] = useState(false);
  const [decisionMessage, setDecisionMessage] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);

  const [rollbackReason, setRollbackReason] = useState("");
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackMessage, setRollbackMessage] = useState<string | null>(null);
  const [rollbackError, setRollbackError] = useState<string | null>(null);

  const evalPassed = evalReport?.verdict === "pass";
  const allowCrossProject = proposal?.requestedScope === "cross_project_sanitized";

  const verdictLabel = (verdict: OfflineEvalVerdict): string => {
    switch (verdict) {
      case "pass":
        return gt`Pass`;
      case "fail_false_pass_increase":
        return gt`Fail: false-pass increase`;
      case "fail_regression":
        return gt`Fail: regression`;
      case "inconclusive":
        return gt`Inconclusive (sparse data)`;
    }
  };

  const handleDecision = async (decision: OwnerDecisionKind) => {
    if (!proposal || !evalReport || !onRecordOwnerDecision) return;
    if (decision === "approve" && (!canApprove || !evalPassed)) return;
    const trimmed = decisionRationale.trim();
    if (trimmed.length === 0) return;

    setSubmittingDecision(true);
    setDecisionMessage(null);
    setDecisionError(null);
    try {
      await onRecordOwnerDecision({
        projectId,
        proposalId: proposal.proposalId,
        evalId: evalReport.evalId,
        decision,
        allowedScope: selectedScope,
        rationale: TrimmedNonEmptyString.make(trimmed),
      });
      setDecisionMessage(
        decision === "approve" ? gt`Owner approval recorded.` : gt`Owner rejection recorded.`,
      );
      setDecisionRationale("");
    } catch (error) {
      setDecisionError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : gt`Failed to record owner decision.`,
      );
    } finally {
      setSubmittingDecision(false);
    }
  };

  const handleManualRollback = async () => {
    if (!rollout || rollout.status !== "active" || !canRollback || !onRollbackCanary) return;
    const trimmed = rollbackReason.trim();
    if (trimmed.length === 0) return;

    setRollingBack(true);
    setRollbackMessage(null);
    setRollbackError(null);
    try {
      await onRollbackCanary({
        projectId,
        rolloutId: rollout.rolloutId,
        reason: TrimmedNonEmptyString.make(trimmed),
      });
      setRollbackMessage(gt`Manual canary rollback submitted.`);
      setRollbackReason("");
    } catch (error) {
      setRollbackError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : gt`Failed to submit manual canary rollback.`,
      );
    } finally {
      setRollingBack(false);
    }
  };

  return (
    <section
      data-testid="improvement-dashboard-panel"
      aria-label={gt`Reviewed improvement dashboard`}
      className="space-y-4 rounded-md border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="font-semibold text-foreground">{gt`Reviewed Improvement Governance`}</h3>
          <p className="text-2xs text-muted-foreground">
            {gt`Disjoint 3-way splits, matched-case offline evaluation, owner-gated promotion, and single-project canary rollback.`}
          </p>
        </div>
        <span
          data-testid="improvement-project-badge"
          className="rounded border border-border bg-muted/40 px-2 py-0.5 font-mono text-3xs text-muted-foreground"
        >
          {projectId}
        </span>
      </div>

      {/* (a) Recurring Failure Clusters */}
      <div
        data-testid="improvement-clusters-section"
        className="space-y-2 rounded border border-border bg-muted/10 p-2.5"
      >
        <div className="flex items-center justify-between">
          <h4 className="font-semibold text-foreground">{gt`Recurring Failure Clusters`}</h4>
          <span className="font-mono text-3xs text-muted-foreground">
            {clusters.length} {gt`clusters`}
          </span>
        </div>
        {clustersError ? (
          <div
            data-testid="improvement-clusters-error"
            role="alert"
            className="rounded border border-destructive/50 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive"
          >
            {clustersError}
          </div>
        ) : clusters.length === 0 ? (
          <p className="text-2xs text-muted-foreground">
            {gt`No recurring failure clusters detected for this project.`}
          </p>
        ) : (
          <ul className="space-y-1.5">
            {clusters.map((cluster) => (
              <li
                key={cluster.clusterId}
                data-testid={`improvement-cluster-row-${cluster.clusterId}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background px-2 py-1.5"
              >
                <div className="space-y-0.5">
                  <div className="font-mono font-medium text-foreground">{cluster.signature}</div>
                  <div className="text-3xs text-muted-foreground">
                    {cluster.normalizedCategory}: {cluster.sampleSummary}
                  </div>
                </div>
                <span
                  data-testid={`improvement-cluster-runs-${cluster.clusterId}`}
                  className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-3xs text-foreground"
                >
                  {cluster.runCount} {gt`runs`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* (b) Matched Offline Evaluation Comparison Table */}
      <div
        data-testid="improvement-eval-section"
        className="space-y-2 rounded border border-border bg-muted/10 p-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-semibold text-foreground">{gt`Matched-Case Offline Evaluation`}</h4>
          {evalReport ? (
            <span
              data-testid="improvement-eval-verdict-badge"
              data-verdict={evalReport.verdict}
              className={`rounded border px-2 py-0.5 font-mono text-3xs font-medium ${verdictBadgeClass(
                evalReport.verdict,
              )}`}
            >
              {verdictLabel(evalReport.verdict)}
            </span>
          ) : null}
        </div>
        {evalReport ? (
          <div className="space-y-2">
            <div
              data-testid="improvement-eval-matched-count"
              className="font-mono text-3xs text-muted-foreground"
            >
              {gt`Matched held-out cases`}: {evalReport.matchedCaseCount} /{" "}
              {evalReport.minRequiredCases} {gt`minimum required`}
            </div>
            <table
              data-testid="improvement-eval-table"
              className="w-full border-collapse text-left font-mono text-3xs"
            >
              <thead>
                <tr className="border-b border-border text-muted-foreground">
                  <th className="py-1 pr-2">{gt`Metric`}</th>
                  <th className="py-1 pr-2">{gt`Baseline`}</th>
                  <th className="py-1">{gt`Candidate`}</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-b border-border/50">
                  <td className="py-1 pr-2">{gt`False Passes`}</td>
                  <td data-testid="eval-baseline-false-passes" className="py-1 pr-2">
                    {evalReport.baselineFalsePasses}
                  </td>
                  <td data-testid="eval-candidate-false-passes" className="py-1">
                    {evalReport.candidateFalsePasses}
                  </td>
                </tr>
                <tr className="border-b border-border/50">
                  <td className="py-1 pr-2">{gt`False Failures`}</td>
                  <td data-testid="eval-baseline-false-failures" className="py-1 pr-2">
                    {evalReport.baselineFalseFailures}
                  </td>
                  <td data-testid="eval-candidate-false-failures" className="py-1">
                    {evalReport.candidateFalseFailures}
                  </td>
                </tr>
                <tr>
                  <td className="py-1 pr-2">{gt`Median Cost`}</td>
                  <td data-testid="eval-baseline-median-cost" className="py-1 pr-2">
                    {formatUsd(evalReport.baselineMedianCostUsd)}
                  </td>
                  <td data-testid="eval-candidate-median-cost" className="py-1">
                    {formatUsd(evalReport.candidateMedianCostUsd)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-2xs text-muted-foreground">
            {gt`No matched-case offline evaluation recorded yet.`}
          </p>
        )}
      </div>

      {/* (c) Typed Owner Approve/Reject Review Card */}
      <div
        data-testid="improvement-owner-review-card"
        className="space-y-2 rounded border border-border bg-muted/10 p-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-semibold text-foreground">{gt`Owner Promotion Review`}</h4>
          {ownerDecision ? (
            <span
              data-testid="improvement-owner-decision-badge"
              className="rounded border border-info/40 bg-info/15 px-2 py-0.5 font-mono text-3xs text-info"
            >
              {ownerDecision.decision} ({ownerDecision.allowedScope})
            </span>
          ) : null}
        </div>

        {proposal && evalReport ? (
          <div className="space-y-2">
            {!evalPassed ? (
              <p
                data-testid="improvement-advisory-only-notice"
                className="rounded border border-warning/40 bg-warning/10 px-2 py-1 text-2xs text-warning"
              >
                {gt`Advisory only: approval is blocked until matched offline evaluation reaches Pass.`}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <label
                htmlFor="improvement-scope-select"
                className="text-3xs font-medium text-muted-foreground"
              >
                {gt`Promotion Scope`}
              </label>
              <select
                id="improvement-scope-select"
                data-testid="improvement-scope-select"
                value={selectedScope}
                disabled={!canApprove || submittingDecision}
                onChange={(event) => setSelectedScope(event.target.value as PromotionScope)}
                className="rounded border border-border bg-background px-2 py-1 font-mono text-3xs text-foreground"
              >
                <option value="single_project">{gt`single_project`}</option>
                {allowCrossProject ? (
                  <option value="cross_project_sanitized">{gt`cross_project_sanitized`}</option>
                ) : null}
              </select>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="improvement-decision-rationale"
                className="block text-3xs font-medium text-muted-foreground"
              >
                {gt`Owner Rationale`}
              </label>
              <input
                id="improvement-decision-rationale"
                data-testid="improvement-decision-rationale"
                type="text"
                value={decisionRationale}
                disabled={!canApprove || submittingDecision}
                onChange={(event) => setDecisionRationale(event.target.value)}
                placeholder={gt`Record rationale for approving or rejecting promotion`}
                className="w-full rounded border border-border bg-background px-2 py-1 text-2xs text-foreground"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="improvement-approve-button"
                disabled={
                  !canApprove ||
                  !evalPassed ||
                  !onRecordOwnerDecision ||
                  submittingDecision ||
                  decisionRationale.trim().length === 0
                }
                onClick={() => void handleDecision("approve")}
                className="rounded border border-success/50 bg-success/15 px-2.5 py-1 text-2xs font-medium text-success hover:bg-success/25 disabled:opacity-50"
              >
                {gt`Approve Promotion`}
              </button>
              <button
                type="button"
                data-testid="improvement-reject-button"
                disabled={
                  !canApprove ||
                  !onRecordOwnerDecision ||
                  submittingDecision ||
                  decisionRationale.trim().length === 0
                }
                onClick={() => void handleDecision("reject")}
                className="rounded border border-destructive/50 bg-destructive/15 px-2.5 py-1 text-2xs font-medium text-destructive hover:bg-destructive/25 disabled:opacity-50"
              >
                {gt`Reject Proposal`}
              </button>
            </div>

            {decisionError ? (
              <p
                data-testid="improvement-decision-error"
                role="alert"
                className="rounded border border-destructive/50 bg-destructive/10 px-2 py-1 text-2xs text-destructive"
              >
                {decisionError}
              </p>
            ) : null}

            {decisionMessage ? (
              <p data-testid="improvement-decision-status" className="text-2xs text-success">
                {decisionMessage}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-2xs text-muted-foreground">
            {gt`Select a proposal with an offline evaluation report to record an owner decision.`}
          </p>
        )}
      </div>

      {/* (d) Active Single-Project Canary Status Card */}
      <div
        data-testid="improvement-canary-card"
        className="space-y-2 rounded border border-border bg-muted/10 p-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-semibold text-foreground">{gt`Single-Project Canary Rollout`}</h4>
          {rollout ? (
            <span
              data-testid="improvement-canary-status-badge"
              className="rounded border border-border bg-background px-2 py-0.5 font-mono text-3xs text-foreground"
            >
              {rollout.status}
            </span>
          ) : null}
        </div>

        {rollout ? (
          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-2 font-mono text-3xs sm:grid-cols-4">
              <div>
                <span className="text-muted-foreground">{gt`Canary Project`}: </span>
                <span data-testid="canary-project-id">{rollout.canaryProjectId}</span>
              </div>
              <div>
                <span className="text-muted-foreground">{gt`Runs`}: </span>
                <span data-testid="canary-run-count">{rollout.runCount}</span>
              </div>
              <div>
                <span className="text-muted-foreground">{gt`False Passes`}: </span>
                <span data-testid="canary-false-pass-count">{rollout.falsePassCount}</span>
              </div>
              <div>
                <span className="text-muted-foreground">{gt`Rollback Target`}: </span>
                <span data-testid="canary-rollback-pointer">
                  {rollout.rollbackPointer.targetKind}:{rollout.rollbackPointer.targetRef}@v
                  {rollout.rollbackPointer.previousVersion}
                </span>
              </div>
            </div>

            <div
              data-testid="canary-rollback-sha"
              className="truncate font-mono text-3xs text-muted-foreground"
            >
              {gt`Immutable Rollback SHA-256`}: {rollout.rollbackPointer.previousContentSha256}
            </div>

            {rollout.rollbackReason ? (
              <p data-testid="canary-rollback-reason" className="text-2xs text-warning">
                {gt`Rollback reason`}: {rollout.rollbackReason}
              </p>
            ) : null}

            {rollout.status === "active" ? (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  data-testid="improvement-rollback-reason-input"
                  type="text"
                  value={rollbackReason}
                  disabled={!canRollback || rollingBack}
                  onChange={(event) => setRollbackReason(event.target.value)}
                  placeholder={gt`Reason for manual rollback`}
                  className="min-w-48 flex-1 rounded border border-border bg-background px-2 py-1 text-2xs text-foreground"
                />
                <button
                  type="button"
                  data-testid="improvement-rollback-button"
                  disabled={
                    !canRollback ||
                    !onRollbackCanary ||
                    rollingBack ||
                    rollbackReason.trim().length === 0
                  }
                  onClick={() => void handleManualRollback()}
                  className="rounded border border-destructive/50 bg-destructive/15 px-2.5 py-1 text-2xs font-medium text-destructive hover:bg-destructive/25 disabled:opacity-50"
                >
                  {rollingBack ? gt`Rolling back…` : gt`Rollback Canary`}
                </button>
              </div>
            ) : null}

            {rollbackError ? (
              <p
                data-testid="improvement-rollback-error"
                role="alert"
                className="rounded border border-destructive/50 bg-destructive/10 px-2 py-1 text-2xs text-destructive"
              >
                {rollbackError}
              </p>
            ) : null}

            {rollbackMessage ? (
              <p data-testid="improvement-rollback-status" className="text-2xs text-success">
                {rollbackMessage}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-2xs text-muted-foreground">
            {gt`No canary rollout active for this proposal.`}
          </p>
        )}
      </div>

      {/* (e) Post-Promotion Outcome Report Card */}
      <div
        data-testid="improvement-outcome-card"
        className="space-y-2 rounded border border-border bg-muted/10 p-2.5"
      >
        <h4 className="font-semibold text-foreground">{gt`Post-Promotion Outcome Report`}</h4>
        {outcomeReport ? (
          <table
            data-testid="improvement-outcome-table"
            className="w-full border-collapse text-left font-mono text-3xs"
          >
            <thead>
              <tr className="border-b border-border text-muted-foreground">
                <th className="py-1 pr-2">{gt`Metric`}</th>
                <th className="py-1 pr-2">{gt`Baseline`}</th>
                <th className="py-1">{gt`Promoted`}</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-border/50">
                <td className="py-1 pr-2">{gt`Exact Run Count`}</td>
                <td data-testid="outcome-baseline-run-count" className="py-1 pr-2">
                  {outcomeReport.baselineRunCount}
                </td>
                <td data-testid="outcome-promoted-run-count" className="py-1">
                  {outcomeReport.promotedRunCount}
                </td>
              </tr>
              <tr className="border-b border-border/50">
                <td className="py-1 pr-2">{gt`Recurrence Rate`}</td>
                <td data-testid="outcome-baseline-recurrence" className="py-1 pr-2">
                  {formatPercent(outcomeReport.baselineRecurrenceRate)}
                </td>
                <td data-testid="outcome-promoted-recurrence" className="py-1">
                  {formatPercent(outcomeReport.promotedRecurrenceRate)}
                </td>
              </tr>
              <tr className="border-b border-border/50">
                <td className="py-1 pr-2">{gt`False Passes`}</td>
                <td data-testid="outcome-baseline-false-passes" className="py-1 pr-2">
                  {outcomeReport.baselineFalsePasses}
                </td>
                <td data-testid="outcome-promoted-false-passes" className="py-1">
                  {outcomeReport.promotedFalsePasses}
                </td>
              </tr>
              <tr className="border-b border-border/50">
                <td className="py-1 pr-2">{gt`False Failures`}</td>
                <td data-testid="outcome-baseline-false-failures" className="py-1 pr-2">
                  {outcomeReport.baselineFalseFailures}
                </td>
                <td data-testid="outcome-promoted-false-failures" className="py-1">
                  {outcomeReport.promotedFalseFailures}
                </td>
              </tr>
              <tr>
                <td className="py-1 pr-2">{gt`Mean Cost`}</td>
                <td data-testid="outcome-baseline-mean-cost" className="py-1 pr-2">
                  {formatUsd(outcomeReport.baselineMeanCostUsd)}
                </td>
                <td data-testid="outcome-promoted-mean-cost" className="py-1">
                  {formatUsd(outcomeReport.promotedMeanCostUsd)}
                </td>
              </tr>
            </tbody>
          </table>
        ) : (
          <p className="text-2xs text-muted-foreground">
            {gt`No post-promotion outcome report generated yet.`}
          </p>
        )}
      </div>
    </section>
  );
}
