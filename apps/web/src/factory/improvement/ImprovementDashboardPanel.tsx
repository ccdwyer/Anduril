import { type ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  CanaryRolloutState,
  FactoryImprovementRecordOwnerDecisionInput,
  FactoryImprovementRollbackCanaryInput,
  FailureClusterView,
  ImprovementProposal,
  OfflineEvalInvalidReasonEntry,
  OfflineEvalReport,
  OfflineEvalVerdict,
  OwnerDecisionKind,
  OwnerDecisionRecord,
  PromotionOutcomeReport,
  PromotionScope,
} from "@t3tools/contracts/factoryImprovement";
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
    case "invalid":
      return "border-destructive/50 bg-destructive/15 text-destructive";
  }
};

/**
 * Milestone F (`F-4`..`F-10`) Reviewed Improvement Dashboard:
 * Renders recurring failure clusters, matched-case offline evaluation metrics, owner scope review,
 * single-project canary status with immutable rollback pointer, and post-promotion outcome reports.
 */
export function ImprovementDashboardPanel(props: ImprovementDashboardPanelProps) {
  const proposal = props.proposal?.projectId === props.projectId ? props.proposal : null;
  const evalReport =
    proposal &&
    props.evalReport?.proposalId === proposal.proposalId &&
    props.evalReport.splitManifestId === proposal.splitManifestId
      ? props.evalReport
      : null;
  const rollout =
    props.rollout &&
    (proposal
      ? props.rollout.proposalId === proposal.proposalId &&
        props.rollout.rollbackPointer.targetKind === proposal.targetKind &&
        props.rollout.rollbackPointer.targetRef === proposal.targetRef
      : props.rollout.canaryProjectId === props.projectId)
      ? props.rollout
      : null;
  const ownerDecision =
    evalReport &&
    props.ownerDecision?.evalId === evalReport.evalId &&
    props.ownerDecision.proposalId === evalReport.proposalId
      ? props.ownerDecision
      : null;
  const outcomeReport =
    rollout &&
    props.outcomeReport?.rolloutId === rollout.rolloutId &&
    props.outcomeReport.proposalId === rollout.proposalId &&
    props.outcomeReport.promotedRunCount === rollout.runCount
      ? props.outcomeReport
      : null;
  const mismatch = Boolean(
    (props.proposal && !proposal) ||
    (props.evalReport && !evalReport) ||
    (props.ownerDecision && !ownerDecision) ||
    (props.rollout && !rollout) ||
    (props.outcomeReport && !outcomeReport),
  );
  return (
    <ImprovementDashboardPanelBody
      key={JSON.stringify([
        props.projectId,
        proposal?.proposalId,
        evalReport?.evalId,
        rollout?.rolloutId,
      ])}
      {...props}
      clusters={props.clusters.filter((cluster) => cluster.projectId === props.projectId)}
      proposal={proposal}
      evalReport={evalReport}
      ownerDecision={ownerDecision}
      rollout={rollout}
      outcomeReport={outcomeReport}
      mismatch={mismatch}
    />
  );
}

function ImprovementDashboardPanelBody(
  props: ImprovementDashboardPanelProps & { readonly mismatch: boolean },
) {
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

  const [selectedScope, setSelectedScope] = useState<PromotionScope>("single_project");
  const [decisionRationale, setDecisionRationale] = useState("");
  const [submittingDecision, setSubmittingDecision] = useState(false);
  const [decisionMessage, setDecisionMessage] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);

  const [rollbackReason, setRollbackReason] = useState("");
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackMessage, setRollbackMessage] = useState<string | null>(null);
  const [rollbackError, setRollbackError] = useState<string | null>(null);

  const evalPassed =
    evalReport?.verdict === "pass" &&
    evalReport.matchedCaseCount >= evalReport.minRequiredCases &&
    evalReport.candidateFalsePasses <= evalReport.baselineFalsePasses &&
    evalReport.candidateFalseFailures <= evalReport.baselineFalseFailures;
  const allowCrossProject = proposal?.requestedScope === "cross_project_sanitized";

  const invalidReasonText = (reason: OfflineEvalInvalidReasonEntry): string => {
    if (typeof reason === "string") return reason;
    if ("trials" in reason) {
      const trials = reason.trials
        .map(({ caseId, side }) =>
          side === "baseline" ? gt`${{ caseId }} (baseline)` : gt`${{ caseId }} (candidate)`,
        )
        .join(", ");
      switch (reason.code) {
        case "trials_unrecorded":
          return gt`No record of how these trials ran: ${{ trials }}.`;
        case "model_unreported":
          return gt`These trials did not report the model that answered: ${{ trials }}.`;
        case "tool_set_unreported":
          return gt`These trials did not report their tool set: ${{ trials }}.`;
        case "fixture_unreported":
          return gt`These trials did not report their fixture: ${{ trials }}.`;
      }
    }
    if ("caseIds" in reason) {
      const cases = reason.caseIds.join(", ");
      switch (reason.code) {
        case "fixtures_differ":
          return gt`Baseline and candidate ran different fixtures for: ${{ cases }}.`;
        case "candidate_not_applied":
          return gt`The candidate change was not applied for: ${{ cases }}.`;
        case "baseline_has_candidate":
          return gt`The baseline already had the candidate change for: ${{ cases }}.`;
      }
    }
    if (reason.code === "models_differ") {
      const models = reason.models.join(", ");
      return gt`Trials were answered by different models (${{ models }}).`;
    }
    const { count } = reason;
    return gt`Trials ran with different tool sets: ${{ count }}.`;
  };

  const verdictLabel = (verdict: OfflineEvalVerdict): string => {
    switch (verdict) {
      case "pass":
        return gt`Pass`;
      case "fail_false_pass_increase":
        return gt`Fail: false-pass increase`;
      case "fail_regression":
        return gt`Fail: regression`;
      case "inconclusive":
        return gt`Inconclusive`;
      case "invalid":
        return gt`Invalid comparison`;
    }
  };

  const handleDecision = async (decision: OwnerDecisionKind) => {
    if (!proposal || !evalReport || !canApprove || !onRecordOwnerDecision || submittingDecision)
      return;
    if (decision === "approve" && (!canApprove || !evalPassed)) return;
    const trimmed = decisionRationale.trim();
    if (trimmed.length === 0) return;

    setSubmittingDecision(true);
    setDecisionMessage(null);
    setDecisionError(null);
    try {
      const receipt = await onRecordOwnerDecision({
        projectId,
        proposalId: proposal.proposalId,
        evalId: evalReport.evalId,
        decision,
        allowedScope: selectedScope,
        rationale: TrimmedNonEmptyString.make(trimmed),
      });
      if (
        !receipt ||
        receipt.proposalId !== proposal.proposalId ||
        receipt.evalId !== evalReport.evalId ||
        receipt.decision !== decision ||
        receipt.allowedScope !== selectedScope ||
        receipt.rationale !== trimmed
      ) {
        setDecisionError(
          gt`Decision unconfirmed. Refresh and check the owner record before retrying.`,
        );
        setSubmittingDecision(false);
        return;
      }
      setDecisionMessage(
        decision === "approve" ? gt`Owner approval recorded.` : gt`Owner rejection recorded.`,
      );
      setDecisionRationale("");
      setSubmittingDecision(false);
    } catch (error) {
      setDecisionError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : gt`Failed to record owner decision.`,
      );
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
      const receipt = await onRollbackCanary({
        projectId,
        rolloutId: rollout.rolloutId,
        reason: TrimmedNonEmptyString.make(trimmed),
      });
      if (
        !receipt ||
        receipt.rolloutId !== rollout.rolloutId ||
        receipt.proposalId !== rollout.proposalId ||
        receipt.canaryProjectId !== rollout.canaryProjectId ||
        receipt.status !== "manual_rolled_back" ||
        receipt.rollbackPointer.previousContentSha256 !==
          rollout.rollbackPointer.previousContentSha256 ||
        receipt.rollbackPointer.previousVersion !== rollout.rollbackPointer.previousVersion
      ) {
        setRollbackError(
          gt`Rollback unconfirmed. Refresh and check the canary version before retrying.`,
        );
        setRollingBack(false);
        return;
      }
      setRollbackMessage(
        gt`Manual rollback recorded. Verify the next run uses the previous version.`,
      );
      setRollbackReason("");
      setRollingBack(false);
    } catch (error) {
      setRollbackError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : gt`Failed to submit manual canary rollback.`,
      );
      setRollingBack(false);
    }
  };

  return (
    <section
      data-testid="improvement-dashboard-panel"
      aria-label={gt`Reviewed improvement dashboard`}
      className="min-w-0 space-y-3 rounded-md border border-border bg-background p-3 text-xs wrap-anywhere"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="font-semibold text-foreground">{gt`Improvement experiments`}</h3>
          <p className="text-xs text-muted-foreground">
            {gt`Review the change and compare it with the baseline. Approval allows a separate canary start.`}
          </p>
        </div>
        <span
          data-testid="improvement-project-badge"
          className="rounded border border-border bg-muted/40 px-2 py-0.5 font-mono text-xs text-muted-foreground"
        >
          {projectId}
        </span>
      </div>

      {props.mismatch ? (
        <p
          role="alert"
          className="text-warning"
        >{gt`Some records are stale or belong to another experiment. Refresh before acting on missing evidence.`}</p>
      ) : null}
      {proposal ? (
        <div className="space-y-1 rounded border border-border p-3">
          <h4 className="text-sm font-semibold">{proposal.title ?? gt`Proposed change`}</h4>
          <p className="font-mono">
            {proposal.targetKind} · {proposal.targetRef}
          </p>
          {proposal.rationale ? <p>{proposal.rationale}</p> : null}
          <p className="text-muted-foreground">
            {gt`Proposed by`} {proposal.createdBy ?? gt`Unknown`} · {proposal.sourceRunIds.length}{" "}
            {gt`source runs`}
          </p>
          <details>
            <summary className="cursor-pointer font-medium">{gt`Inspect patch and source runs`}</summary>
            <pre className="my-2 max-h-48 overflow-auto rounded bg-muted p-2 whitespace-pre-wrap">
              {JSON.stringify(proposal.candidatePatchJson, null, 2)}
            </pre>
            <p>
              {gt`Source runs`} · {proposal.sourceRunIds.join(", ")}
            </p>
            <p>
              {gt`Proposal`} · {proposal.proposalId} · {gt`Split`} · {proposal.splitManifestId}
            </p>
          </details>
        </div>
      ) : null}

      {/* (a) Recurring Failure Clusters */}
      <div
        data-testid="improvement-clusters-section"
        className="space-y-2 rounded border border-border bg-muted/10 p-2.5"
      >
        <div className="flex items-center justify-between">
          <h4 className="font-semibold text-foreground">{gt`Recurring Failure Clusters`}</h4>
          <span className="font-mono text-xs text-muted-foreground">
            {clusters.length} {clusters.length === 1 ? gt`cluster` : gt`clusters`}
          </span>
        </div>
        {!proposal && clusters.length > 0 && !clustersError ? (
          <p className="text-muted-foreground">{gt`Expand a failure to inspect its runs. Ask the owner to reserve separate evaluation cases before drafting a change.`}</p>
        ) : null}
        {clustersError ? (
          <div
            data-testid="improvement-clusters-error"
            role="alert"
            className="rounded border border-destructive/50 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
          >
            {clustersError}
          </div>
        ) : clusters.length === 0 ? (
          <p className="text-xs text-muted-foreground">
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
                  <details>
                    <summary className="cursor-pointer font-mono font-medium text-foreground">
                      {cluster.signature}
                    </summary>
                    <p className="mt-1 text-muted-foreground">{cluster.sampleSummary}</p>
                    <p className="mt-2 font-medium">{gt`Source runs available for review`}</p>
                    <ul className="max-h-32 overflow-auto font-mono">
                      {cluster.sourceRunIds.map((runId) => (
                        <li key={runId}>{runId}</li>
                      ))}
                    </ul>
                  </details>
                  <p className="text-muted-foreground">{cluster.normalizedCategory}</p>
                </div>
                <span
                  data-testid={`improvement-cluster-runs-${cluster.clusterId}`}
                  className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-foreground"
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
              className={`rounded border px-2 py-0.5 font-mono text-xs font-medium ${verdictBadgeClass(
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
              className="font-mono text-xs text-muted-foreground"
            >
              {gt`Matched held-out cases`}: {evalReport.matchedCaseCount} /{" "}
              {evalReport.minRequiredCases} {gt`minimum required`}
            </div>
            <p className="text-muted-foreground">
              {gt`Evaluation`} · {evalReport.evalId}
            </p>
            {evalReport.invalidReasons && evalReport.invalidReasons.length > 0 ? (
              <div data-testid="improvement-eval-invalid-reasons" className="text-destructive">
                <p className="font-medium">{gt`Baseline and candidate trials are not comparable:`}</p>
                <ul className="list-disc pl-4">
                  {evalReport.invalidReasons.map((reason) => {
                    const text = invalidReasonText(reason);
                    return <li key={text}>{text}</li>;
                  })}
                </ul>
              </div>
            ) : null}
            {evalReport.matchedCaseCount > 0 ? (
              <table
                data-testid="improvement-eval-table"
                className="w-full border-collapse text-left font-mono text-xs"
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
            ) : (
              <p>{gt`No matched evidence. Check the evaluator and held-out dataset before rerunning.`}</p>
            )}
            <p className="text-muted-foreground">{gt`A false pass accepts a bad result. Lower cost cannot offset more false passes or false failures.`}</p>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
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
              className="rounded border border-info/40 bg-info/15 px-2 py-0.5 font-mono text-xs text-info"
            >
              {ownerDecision.decision} ({ownerDecision.allowedScope})
            </span>
          ) : null}
        </div>

        {proposal && evalReport ? (
          <div className="space-y-2">
            {ownerDecision ? (
              <p>
                {ownerDecision.ownerId} · {ownerDecision.rationale}
              </p>
            ) : null}
            <p className="text-muted-foreground">
              {canApprove && onRecordOwnerDecision
                ? gt`An independent owner must give a reason. Rejecting a proposal blocks promotion but does not stop an active canary.`
                : gt`Read only. Ask a project owner to review this evaluation.`}
            </p>
            {!evalPassed ? (
              <p
                data-testid="improvement-advisory-only-notice"
                className="rounded border border-warning/40 bg-warning/10 px-2 py-1 text-xs text-warning"
              >
                {gt`Advisory only: approval is blocked until matched offline evaluation reaches Pass.`}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <label
                htmlFor="improvement-scope-select"
                className="text-xs font-medium text-muted-foreground"
              >
                {gt`Promotion Scope`}
              </label>
              <select
                id="improvement-scope-select"
                data-testid="improvement-scope-select"
                value={selectedScope}
                disabled={!canApprove || !onRecordOwnerDecision || submittingDecision}
                onChange={(event) => setSelectedScope(event.target.value as PromotionScope)}
                className="rounded border border-border bg-background px-2 py-1 font-mono text-xs text-foreground"
              >
                <option value="single_project">{gt`This project only`}</option>
                {allowCrossProject ? (
                  <option value="cross_project_sanitized">{gt`Across projects (sanitized)`}</option>
                ) : null}
              </select>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="improvement-decision-rationale"
                className="block text-xs font-medium text-muted-foreground"
              >
                {gt`Owner Rationale`}
              </label>
              <input
                id="improvement-decision-rationale"
                data-testid="improvement-decision-rationale"
                type="text"
                value={decisionRationale}
                disabled={!canApprove || !onRecordOwnerDecision || submittingDecision}
                onChange={(event) => setDecisionRationale(event.target.value)}
                placeholder={gt`Record rationale for approving or rejecting promotion`}
                className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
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
                className="rounded border border-success/50 bg-success/15 px-2.5 py-1 text-xs font-medium text-success hover:bg-success/25 disabled:opacity-50"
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
                className="rounded border border-destructive/50 bg-destructive/15 px-2.5 py-1 text-xs font-medium text-destructive hover:bg-destructive/25 disabled:opacity-50"
              >
                {gt`Reject Proposal`}
              </button>
            </div>

            {decisionError ? (
              <p
                data-testid="improvement-decision-error"
                role="alert"
                className="rounded border border-destructive/50 bg-destructive/10 px-2 py-1 text-xs text-destructive"
              >
                {decisionError}
              </p>
            ) : null}

            {decisionMessage ? (
              <p
                role="status"
                data-testid="improvement-decision-status"
                className="text-xs text-success"
              >
                {decisionMessage}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {gt`Review requires a proposal and its matching evaluation. Ask the project owner for both records.`}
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
              className="rounded border border-border bg-background px-2 py-0.5 font-mono text-xs text-foreground"
            >
              {rollout.status}
            </span>
          ) : null}
        </div>

        {rollout ? (
          <div className="space-y-2">
            <p className="font-medium">
              {gt`Candidate`}{" "}
              {rollout.candidateVersion !== undefined
                ? `v${rollout.candidateVersion}`
                : gt`Version unavailable`}{" "}
              · {rollout.rolloutId}
            </p>
            {rollout.status === "active" ? (
              <p>
                {rollout.runCount === 0
                  ? gt`Waiting for the first run. Promotion is blocked.`
                  : gt`The first false pass automatically rolls back this canary.`}
              </p>
            ) : null}
            <div className="grid grid-cols-2 gap-2 font-mono text-xs sm:grid-cols-4">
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
              className="font-mono text-xs text-muted-foreground"
            >
              {rollout.candidateContentSha256 ? (
                <p>
                  {gt`Candidate SHA-256`} · {rollout.candidateContentSha256}
                </p>
              ) : null}
              {gt`Immutable Rollback SHA-256`}: {rollout.rollbackPointer.previousContentSha256}
            </div>

            {rollout.rollbackReason ? (
              <p data-testid="canary-rollback-reason" className="text-xs text-warning">
                {gt`Rollback reason`}: {rollout.rollbackReason}
              </p>
            ) : null}

            {rollout.status === "active" && !rollbackMessage ? (
              <div className="flex flex-wrap items-center gap-2">
                <p className="w-full">
                  {canRollback && onRollbackCanary
                    ? gt`Give a reason to restore the rollback target on the canary project.`
                    : gt`Ask an owner or operator on the canary project to roll back.`}
                </p>
                <input
                  aria-label={gt`Reason for manual rollback`}
                  data-testid="improvement-rollback-reason-input"
                  type="text"
                  value={rollbackReason}
                  disabled={!canRollback || !onRollbackCanary || rollingBack}
                  onChange={(event) => setRollbackReason(event.target.value)}
                  placeholder={gt`Reason for manual rollback`}
                  className="min-w-0 basis-48 grow rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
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
                  className="rounded border border-destructive/50 bg-destructive/15 px-2.5 py-1 text-xs font-medium text-destructive hover:bg-destructive/25 disabled:opacity-50"
                >
                  {rollingBack ? gt`Rolling back…` : gt`Rollback Canary`}
                </button>
              </div>
            ) : null}

            {rollbackError ? (
              <p
                data-testid="improvement-rollback-error"
                role="alert"
                className="rounded border border-destructive/50 bg-destructive/10 px-2 py-1 text-xs text-destructive"
              >
                {rollbackError}
              </p>
            ) : null}

            {rollbackMessage ? (
              <p
                role="status"
                data-testid="improvement-rollback-status"
                className="text-xs text-success"
              >
                {rollbackMessage}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">{gt`No canary record loaded.`}</p>
        )}
      </div>

      {/* (e) Observed outcomes Card */}
      <div
        data-testid="improvement-outcome-card"
        className="space-y-2 rounded border border-border bg-muted/10 p-2.5"
      >
        <h4 className="font-semibold text-foreground">{gt`Observed outcomes`}</h4>
        {outcomeReport ? (
          <table
            data-testid="improvement-outcome-table"
            className="w-full border-collapse text-left font-mono text-xs"
          >
            <caption className="mb-2 text-left font-sans text-muted-foreground">{gt`Baseline error counts come from offline evaluation. Canary counts come from recorded runs.`}</caption>
            <thead>
              <tr className="border-b border-border text-muted-foreground">
                <th className="py-1 pr-2">{gt`Metric`}</th>
                <th className="py-1 pr-2">{gt`Baseline`}</th>
                <th className="py-1">{gt`Canary`}</th>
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
                  {outcomeReport.baselineRunCount
                    ? formatPercent(outcomeReport.baselineRecurrenceRate)
                    : gt`No runs`}
                </td>
                <td data-testid="outcome-promoted-recurrence" className="py-1">
                  {outcomeReport.promotedRunCount
                    ? formatPercent(outcomeReport.promotedRecurrenceRate)
                    : gt`No runs`}
                </td>
              </tr>
              <tr className="border-b border-border/50">
                <td className="py-1 pr-2">{gt`False Passes`}</td>
                <td data-testid="outcome-baseline-false-passes" className="py-1 pr-2">
                  {outcomeReport.baselineRunCount ? outcomeReport.baselineFalsePasses : gt`No runs`}
                </td>
                <td data-testid="outcome-promoted-false-passes" className="py-1">
                  {outcomeReport.promotedRunCount ? outcomeReport.promotedFalsePasses : gt`No runs`}
                </td>
              </tr>
              <tr className="border-b border-border/50">
                <td className="py-1 pr-2">{gt`False Failures`}</td>
                <td data-testid="outcome-baseline-false-failures" className="py-1 pr-2">
                  {outcomeReport.baselineRunCount
                    ? outcomeReport.baselineFalseFailures
                    : gt`No runs`}
                </td>
                <td data-testid="outcome-promoted-false-failures" className="py-1">
                  {outcomeReport.promotedRunCount
                    ? outcomeReport.promotedFalseFailures
                    : gt`No runs`}
                </td>
              </tr>
              <tr>
                <td className="py-1 pr-2">{gt`Mean Cost`}</td>
                <td data-testid="outcome-baseline-mean-cost" className="py-1 pr-2">
                  {outcomeReport.baselineRunCount
                    ? formatUsd(outcomeReport.baselineMeanCostUsd)
                    : gt`No runs`}
                </td>
                <td data-testid="outcome-promoted-mean-cost" className="py-1">
                  {outcomeReport.promotedRunCount
                    ? formatUsd(outcomeReport.promotedMeanCostUsd)
                    : gt`No runs`}
                </td>
              </tr>
            </tbody>
          </table>
        ) : (
          <p className="text-xs text-muted-foreground">
            {gt`No post-promotion outcome report generated yet.`}
          </p>
        )}
      </div>
    </section>
  );
}
