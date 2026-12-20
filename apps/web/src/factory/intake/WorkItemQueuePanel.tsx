import { MANUAL_PM_PUSH_PLUGIN_NAME } from "@t3tools/contracts";
import type {
  FactoryIntakeTriggerPollNowInput,
  FactoryWorkItem,
  FactoryWorkItemOperation,
  IntakeCursorState,
  IntakeSeverity,
  IntakeTriggerKind,
  ProjectId,
} from "@t3tools/contracts";
import { requestProgress, needsReconciliation } from "@t3tools/shared/factoryBoardStatus";
import { useGT } from "gt-react";
import { type ReactNode, useState } from "react";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useClientSettings } from "~/hooks/useSettings";
import { formatFullTimestamp } from "~/timestampFormat";
import { Button } from "~/components/ui/button";
import { mobileVerifierFix } from "./MobileVerifierNotice";
import { type ServerHealth, waitingForDispatch } from "./serverHealth";
import { featureProgress } from "../workspace/FeatureTickets";
import { budgetStarterId, projectTickets, type Ticket } from "../workspace/operationsModel";

type Translate = ReturnType<typeof useGT>;

export interface WorkItemQueuePanelProps {
  readonly projectId: ProjectId;
  readonly reviewRequestId?: string;
  readonly serverOffsetMs?: number;
  readonly workItems: ReadonlyArray<FactoryWorkItem>;
  readonly operations?: ReadonlyArray<FactoryWorkItemOperation>;
  readonly cursors?: ReadonlyArray<IntakeCursorState>;
  readonly onRefresh?: () => void;
  readonly onTriggerPollNow?: (input: FactoryIntakeTriggerPollNowInput) => void | Promise<void>;
  /** What the server reports about its workers; unset is unknown. */
  readonly workers?: { health: ServerHealth | undefined; link: ReactNode | null };
}

function severityBadgeClass(severity: IntakeSeverity): string {
  switch (severity) {
    case "critical":
      return "border-destructive/40 bg-destructive/12 text-destructive";
    case "high":
      return "border-warning/40 bg-warning-surface text-warning-foreground";
    case "medium":
      return "border-info/35 bg-info/10 text-info";
    case "low":
      return "border-border bg-muted text-foreground";
    case "info":
      return "border-border bg-background text-muted-foreground";
  }
}

function severityLabel(severity: IntakeSeverity, gt: Translate): string {
  switch (severity) {
    case "critical":
      return gt`critical`;
    case "high":
      return gt`high`;
    case "medium":
      return gt`medium`;
    case "low":
      return gt`low`;
    case "info":
      return gt`info`;
  }
}

function triggerLabel(trigger: IntakeTriggerKind, gt: Translate): string {
  switch (trigger) {
    case "first_seen":
      return gt`first seen`;
    case "reopened":
      return gt`reopened`;
    case "manual":
      return gt`manual`;
  }
}

function sourceBadgeClass(source: string): string {
  const normalized = source.toLowerCase();
  if (normalized.includes("bugsnag")) {
    return "border-info/35 bg-info/10 text-info";
  }
  if (normalized.includes("sentry")) {
    return "border-warning/40 bg-warning-surface text-warning-foreground";
  }
  if (normalized === "manual") {
    return "border-success/35 bg-success/12 text-success";
  }
  return "border-border bg-muted text-muted-foreground";
}

function isSafeHttpUrl(value: string): boolean {
  const url = URL.parse(value);
  return (
    url !== null &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password
  );
}

export function verifierFix(
  hold: NonNullable<FactoryWorkItemOperation["webVerifierHold"]>,
  gt: Translate,
) {
  switch (hold) {
    case "server":
      return gt`Ask the server administrator to enable the web verifier and restart the server.`;
    case "missing":
      return gt`Ask a project owner to configure the browser check for this project.`;
    case "disabled":
      return gt`Ask a project owner to enable the browser check.`;
    case "review":
      return gt`Ask a project owner to review and save the updated browser check settings.`;
    case "invalid":
      return gt`Ask a project owner to set a supported build command and an HTTP or HTTPS preview URL in the browser check.`;
    case "unavailable":
      return gt`Could not check the web preset. Refresh or contact the server administrator.`;
  }
}

export function budgetStopLabel(operation: FactoryWorkItemOperation, gt: Translate) {
  const scope =
    operation.budgetHoldScope === "member"
      ? gt`Member limit`
      : operation.budgetHoldScope === "project"
        ? gt`Project budget`
        : gt`Request cap`;
  if (operation.budgetHold === "owner_required") return gt`Request owner required`;
  if (operation.budgetHold === "settlement_pending")
    return scope + " · " + gt`Budget charge pending`;
  if (operation.budgetHold === "reserved") return scope + " · " + gt`Budget reserved`;
  const reason =
    operation.budgetHold === "max_turns"
      ? gt`Turn limit reached`
      : operation.budgetHold === "max_duration_ms"
        ? gt`Time limit reached`
        : operation.budgetHold === "max_cost_usd"
          ? gt`Cost limit reached`
          : gt`Budget reached`;
  return scope + " · " + reason;
}

export function budgetNextStep(operation: FactoryWorkItemOperation, gt: Translate) {
  if (needsReconciliation(operation))
    return gt`Ask a project operator to reconcile the earlier turn. The same run resumes automatically.`;
  if (operation.budgetHold === "owner_required")
    return gt`Ask a project owner to confirm who requested this work before retrying.`;
  return gt`Ask a project owner or operator to raise the limit above recorded usage. The same run resumes automatically.`;
}

const workerPausedStop = (gt: Translate) => ({
  label: gt`Paused on this server`,
  action: gt`A project owner or operator can choose Resume in Connections → Workers → This server. Queued builds then start on their own. You do not need to submit again.`,
});

export function deliveryStop(ticket: Ticket, gt: Translate) {
  const correction = ticket.operation?.prCorrections
    ? gt`One correction has already been published. Resolve the feedback on this build or start a new request for further changes.`
    : null;
  switch (ticket.reason) {
    case "paused": {
      if (!ticket.operation?.controlHold && ticket.operation?.workerPaused)
        return workerPausedStop(gt);
      const label =
        ticket.operation?.controlHold === "freeze" ? gt`Factory frozen` : gt`New requests paused`;
      return {
        label: ticket.operation?.budgetHold
          ? label + " · " + budgetStopLabel(ticket.operation, gt)
          : label,
        action: gt`A global operator resumes Factory for every project on this server. This work then starts on its own. You do not need to submit again.`,
      };
    }
    case "reconcile":
      if (ticket.operation?.dispatchHold === "review_builds")
        return {
          label: gt`Second review on hold`,
          action: gt`Check the builds switch in Project setup. Factory could not read it.`,
        };
      if (ticket.operation?.dispatchHold === "review_started")
        return {
          label: gt`Second review on hold`,
          action: gt`The second review may already have started. Check Run detail and resolve any pending charge before this build continues.`,
        };
      if (ticket.operation?.dispatchHold === "second_review")
        return {
          label: gt`Second review on hold`,
          action: gt`Check the pinned Claude model, sign-in and price under Project setup. Changing the reviewer applies only to new requests.`,
        };
      return {
        label:
          ticket.operation?.dispatchHold === "debit_pending"
            ? gt`Budget charge pending`
            : ticket.operation?.dispatchHold === "outcome_unknown"
              ? gt`Provider result unconfirmed`
              : gt`Could not resume after review`,
        action:
          ticket.operation?.dispatchHold === "outcome_unknown"
            ? gt`A provider turn has no confirmed outcome or cost. A project owner can settle it at the estimated price (shown as an estimate) in Run detail.`
            : gt`Ask a project operator to check the run and provider receipts before retrying.`,
      };
    case "prChanges":
      return {
        label: "GitHub · " + gt`Changes requested`,
        action:
          correction ??
          gt`A reviewer requested changes on GitHub, or a review conversation is still open. Once the reviewer approves or dismisses the request and the conversations are resolved, check the pull request again.`,
      };
    case "prCiFailed":
      return {
        label: "GitHub · " + gt`Checks failed`,
        action:
          correction ??
          gt`A GitHub check failed on this pull request. Fix it or run it again on GitHub, then check the pull request again.`,
      };
    case "prConflict":
      return {
        label: gt`Resolve conflicts`,
        action:
          correction ??
          gt`Resolve conflicts on this pull request, then verify and approve the new build.`,
      };
    case "prClosed":
      return {
        label: gt`Closed`,
        action: gt`Reopen this pull request on GitHub before retrying delivery.`,
      };
    case "prBlocked":
    case "remote":
      return {
        label: ticket.reason === "remote" ? gt`Remote state unconfirmed` : gt`Blocked`,
        action: gt`Confirm the remote branch and pull request state before retrying delivery.`,
      };
    case "rollback":
      // No in-app retry exists for a conflicting revert.
      if (ticket.operation?.rollback === "conflict_parked")
        return {
          label: gt`Rollback` + " · " + gt`Stopped by a conflict`,
          action: gt`Revert it by hand in a separate pull request and resolve the conflicting files with the branch owner.`,
        };
      // The server ends this attempt with its reason, and the revert panel offers a fresh one.
      if (ticket.operation?.rollback === "failed" && ticket.operation.revertPrNumber == null)
        return {
          label: gt`Rollback` + " · " + gt`No pull request opened`,
          action: gt`Nothing was published. Fix the cause, then choose Review retry in the build review.`,
        };
      if (ticket.operation?.rollback === "pr_opened")
        return {
          label: gt`Rollback` + " · " + gt`Pull request open`,
          action: gt`Check again when GitHub review and CI finish.`,
        };
      return {
        label:
          ticket.operation?.rollback === "remote_unknown_parked"
            ? gt`Rollback` + " · " + gt`Remote outcome unconfirmed`
            : ticket.operation?.rollback === "merged"
              ? gt`Rollback` + " · " + gt`Merge recorded · verification pending`
              : gt`Rollback needs attention`,
        action: gt`Have an operator verify the target branch and rollback result before retrying.`,
      };
    default:
      return null;
  }
}

// Chat also shows the candidate review. Its checks can finish between queue polls.
export function chatProgress(
  ticket: Ticket | undefined,
  gt: Translate,
  name?: (actorId: string) => string | null | undefined,
) {
  return (ticket?.reason === "checking" && !ticket.operation?.resuming) ||
    ticket?.reason === "verified"
    ? gt`See Review build for the latest check results.`
    : runProgress(ticket, gt, name);
}

export function runProgress(
  ticket: Ticket | undefined,
  gt: Translate,
  name?: (actorId: string) => string | null | undefined,
) {
  const progress = requestProgress(ticket?.operation ?? null);
  if (progress === "revising") return gt`Updating the build after your note`;
  if (progress === "resuming") return gt`Picking up where it left off, up to 5 minutes.`;
  switch (ticket?.reason) {
    case "tickets":
    case "ticketBlocked":
      return ticket.operation?.feature ? featureProgress(ticket.operation.feature, gt) : null;
    case "running":
      // Step ids are workflow-authored; only the bundled ones have a worded state.
      switch (ticket.operation?.currentNode) {
        case "build":
          return gt`Building`;
        case "verify":
          return gt`Verifying build`;
        case "spec_review":
          return gt`Reviewing spec`;
        default:
          return gt`Workflow running`;
      }
    case "checking":
      return ticket.operation?.verification === "pending"
        ? gt`Verification queued`
        : gt`Checking build`;
    case "verified":
      return gt`Verified build`;
    case "answered":
      return gt`Review submitted`;
    case "pr":
      return gt`Pull request open`;
    case "restored": {
      if (ticket.operation?.rollbackCheck !== "skipped") return gt`Rollback verified`;
      const skippedBy = ticket.operation.checkSkippedBy;
      const owner = skippedBy ? name?.(skippedBy) : null;
      // An unresolved account id is not a name.
      return owner && owner !== skippedBy
        ? gt`Rollback merged with the build check skipped by ${{ owner }}`
        : gt`Rollback merged with the build check skipped`;
    }
    case "reverting":
      return gt`Rollback in progress`;
    case "completed":
      return ticket.operation?.releaseAction === "approve" &&
        ticket.operation.head &&
        ticket.operation.verification === "verified" &&
        ticket.operation.prNumber == null
        ? ticket.operation.deliveryTarget === "local"
          ? gt`Approved · not yet added to your project`
          : ticket.operation.deliveryTarget === "github"
            ? gt`Approved · not yet merged on GitHub`
            : gt`Approved`
        : gt`Workflow completed`;
    case "merged":
      return ticket.operation?.deliveryKind === "local" ? gt`Added to your project` : gt`Merged`;
    case "prPendingReview":
      return "GitHub · " + gt`Awaiting review`;
    case "prPendingChecks":
      return "GitHub · " + gt`Checks pending`;
    default:
      return null;
  }
}

/** A verified build the review would send back for verifying again, in the review's words. */
export const needsVerifyAgain = (operation: Ticket["operation"] | undefined) =>
  operation?.reverify === "proof_lost" || operation?.reverify === "settings_changed";

export function reverifyGuidance(operation: Ticket["operation"] | undefined, gt: Translate) {
  switch (operation?.reverify) {
    case "proof_lost":
      return gt`Proof for this build is missing or changed since it was verified. Verify the build again before approving.`;
    case "settings_changed":
      return gt`Verifier settings changed since this build was verified. Verify the build again before approving.`;
    case "verifier_off":
      return gt`Verification this build needs is turned off for this project. Ask a project owner to turn it on in Project setup, then verify the build again.`;
    default:
      return null;
  }
}

export function approvalGuidance(operation: Ticket["operation"] | undefined, gt: Translate) {
  if (!operation?.pendingApprovals) return null;
  return (
    <>
      {gt`Approval needed`} · {operation.approver ?? gt`Owner`} ·{" "}
      {gt`Check the run evidence and latest build before deciding. The listed owner routes the review.`}
    </>
  );
}

export function stoppedRunGuidance(ticket: Ticket | undefined, gt: Translate, noProvider = false) {
  switch (ticket?.reason) {
    case "ticketBlocked":
      return runProgress(ticket, gt);
    case "unknown":
      return ticket.item.workflowRunId || ticket.operation?.runId
        ? gt`Refresh the board. If status stays unavailable, ask a project operator to check this request on the board.`
        : null;
    case "approval":
      return approvalGuidance(ticket.operation, gt);
    case "waiting":
      return (
        <>
          {gt`Waiting at gate`} ·{" "}
          {gt`No decision is listed for you. Ask a project owner to check who can review this run.`}
        </>
      );
    case "budget":
      if (ticket.operation?.budgetHold) return admissionGuidance(ticket.operation, gt);
      return (
        <>
          {gt`Budget reached`} ·{" "}
          {gt`Ask the project owner to review the request spend and budget limit before resuming.`}
        </>
      );
    case "verification":
      if (ticket.operation?.webVerifierHold || ticket.operation?.mobileVerifierHold) return null;
      return (
        <>
          {needsVerifyAgain(ticket.operation) ? gt`Verify again` : gt`Verification blocked`} ·{" "}
          {reverifyGuidance(ticket.operation, gt) ??
            gt`Check the verifier setup. The build review shows whether this build can be verified again.`}
        </>
      );
    case "verificationFailed":
      return (
        <>
          {gt`Verification failed`} ·{" "}
          {gt`Open Review build to see what happened. In Decisions, choose Ask for a fix or Stop here.`}
        </>
      );
    case "stale":
    case "superseded":
      return (
        <>
          {ticket.reason === "stale" ? gt`Build superseded` : gt`Replaced by a later run`} ·{" "}
          {gt`Find the latest request revision and check its build before reviewing.`}
        </>
      );
    case "cancelled":
      return gt`Cancelled`;
    case "failed":
      return (
        <>
          {gt`Workflow failed`} · {failedRunNextStep(ticket.operation, gt, noProvider)}
        </>
      );
    default: {
      const stop = ticket && deliveryStop(ticket, gt);
      return stop ? (
        <>
          {stop.label} · {stop.action}
        </>
      ) : null;
    }
  }
}

/** Owners read why the run failed and can start it again; everyone else learns who can. */
export function failedRunNextStep(
  operation: FactoryWorkItemOperation | null | undefined,
  gt: Translate,
  noProvider = false,
) {
  if (operation?.stoppedStartAction === "retry") return startFailureNextStep(operation, gt);
  if (operation?.restoreWorkflow)
    return operation.restoreWorkflow === "owner"
      ? gt`Restore the earlier workflow version to keep the finished tickets, or submit a new request.`
      : gt`Ask a project owner to restore the earlier workflow version to keep the finished tickets.`;
  if (operation?.stoppedStartAction === "resubmit") {
    return (
      <>
        {gt`The build stopped. Review the workflow and any charges, then submit a new request.`}
        {operation.startError && (
          <>
            {" "}
            {gt`Reason:`} {operation.startError}
          </>
        )}
      </>
    );
  }
  if (operation?.restartable === "run" && operation.runError?.includes("(no_commit_advance)")) {
    const note = operation.builderNote?.trim();
    return (
      <span className="wrap-anywhere">
        {gt`The builder stopped without saving a change.`}{" "}
        {note && (
          <>
            {gt`Builder’s note:`} <bdi>{note}</bdi>{" "}
          </>
        )}
        {gt`Open the request and choose Revise spec to change the request or its check first.`}
      </span>
    );
  }
  // A run error already ends with its own next step, so it replaces the generic one.
  if (operation?.runError && operation.restartable === "run")
    return (
      <>
        {gt`Reason:`} {operation.runError}
      </>
    );
  // Only owners get the run error; without a provider no build can run, so say who can fix it.
  if (noProvider && !operation?.runError)
    return gt`Builds can't run until the server administrator sets up a model provider for this project. Then a project owner can start it again.`;
  return (
    <>
      {operation?.runError ? (
        <>
          {gt`Reason:`} {operation.runError}{" "}
        </>
      ) : null}
      {operation?.restartable === "run"
        ? gt`Fix the cause, then start it again.`
        : operation && operation.restartable == null && operation.prNumber == null
          ? gt`Check the failed step and its evidence. A project owner can start it again.`
          : gt`Check the failed step and its evidence before retrying.`}
    </>
  );
}

/** Owners get the server's reason; everyone else learns who can see it. */
export function startFailureNextStep(operation: FactoryWorkItemOperation, gt: Translate) {
  const stopped = operation.intake === "failed";
  if (!operation.startError)
    return stopped
      ? gt`A project owner can see why on the project board and start it again.`
      : gt`If it keeps failing, a project owner can see why on the project board.`;
  return (
    <>
      {gt`Reason:`} {operation.startError}{" "}
      {!stopped
        ? gt`Fix the cause and the next retry picks it up.`
        : operation.restartable === "start"
          ? gt`Fix the cause, then start it again.`
          : gt`Fix the cause, then ask the requester to submit again.`}
    </>
  );
}

export function admissionGuidance(
  operation: FactoryWorkItemOperation | null | undefined,
  gt: Translate,
  workers: { health: ServerHealth | undefined; link: ReactNode | null } = {
    health: undefined,
    link: null,
  },
) {
  if (operation?.stoppedStartAction) return failedRunNextStep(operation, gt);
  if (operation?.workerPaused) {
    const stop = workerPausedStop(gt);
    return (
      <>
        {stop.label} · {stop.action}
      </>
    );
  }
  if (operation?.repositoryHold)
    return (
      <>
        {gt`Repository settings changed. Ask a project owner to restore the original repository, base branch and worktree directory to resume this build.`}{" "}
        {approvalGuidance(operation, gt)}
      </>
    );
  if (operation?.budgetHold) {
    return (
      <>
        {budgetStopLabel(operation, gt)}. {budgetNextStep(operation, gt)}
      </>
    );
  }
  if (operation?.mobileVerifierPlatform && operation.mobileVerifierHold)
    return (
      <>
        {mobileVerifierFix(operation.mobileVerifierPlatform, operation.mobileVerifierHold, gt)}{" "}
        {approvalGuidance(operation, gt)}
      </>
    );
  if (operation?.webVerifierHold) {
    return (
      <>
        {verifierFix(operation.webVerifierHold, gt)}{" "}
        {approvalGuidance(operation, gt) ??
          (operation.run === "waiting_approval" && operation.reviewedAtMs == null
            ? gt`No decision is listed for you. Ask a project owner to check who can review this run.`
            : gt`This build will resume automatically when the browser check is available.`)}
      </>
    );
  }
  switch (operation?.intake) {
    case "brief_changed":
      return (
        <>
          {gt`Build superseded`} ·{" "}
          {gt`The brief changed. Review it before starting a new submission.`}
        </>
      );
    case "settled":
      return (
        <>
          {gt`Build settled`} ·{" "}
          {gt`A project owner can reopen this build. Reopening puts the original submission back in the queue and may incur charges.`}
        </>
      );
    case "quarantined":
      return (
        <>
          {gt`Activity paused`} ·{" "}
          {gt`The activity record is unreadable. A project owner can rebuild it and apply queued updates.`}
        </>
      );
    case "failed":
    case "retry_pending":
      return (
        <>
          {operation.intake === "failed"
            ? gt`Build failed to start. Attempts: ${{ attempts: operation.attempts }}.`
            : gt`Build failed to start. Factory retries it automatically.`}{" "}
          {startFailureNextStep(operation, gt)}
        </>
      );
    case "claimed":
      return gt`Starting the build. Wait for it to appear on the board before queuing again.`;
    case "pending":
      return waitingForDispatch(workers.health, gt, workers.link);
    default:
      return gt`No build is showing for this yet. Check the board before queuing again.`;
  }
}

export function WorkItemQueuePanel(props: WorkItemQueuePanelProps) {
  return <ProjectQueue key={props.projectId} {...props} />;
}

function ProjectQueue(props: WorkItemQueuePanelProps) {
  const gt = useGT();
  const clock = useClientSettings((settings) => settings.timestampFormat);
  const localTime = (at: number) => at - (props.serverOffsetMs ?? 0);
  const timestamp = (at: number): string =>
    formatFullTimestamp(new Date(localTime(at)).toJSON() ?? "", clock);
  const { projectId, onTriggerPollNow } = props;
  const tickets = projectTickets(
    { workItems: props.workItems, operations: props.operations },
    projectId,
  );
  const cursors =
    props.cursors?.filter(
      (cursor) =>
        cursor.projectId === projectId && cursor.pluginName !== MANUAL_PM_PUSH_PLUGIN_NAME,
    ) ?? [];
  const [selectedSource, setSourceFilter] = useState<string | null>(null);
  const [onlyUnlinked, setOnlyUnlinked] = useState(false);
  const uniqueSources = [...new Set(tickets.map(({ item }) => item.source))].toSorted();
  const sourceFilter = uniqueSources.find((source) => source === selectedSource) ?? null;
  if (selectedSource !== sourceFilter) setSourceFilter(sourceFilter);
  const matching = tickets
    .filter(({ item }) => sourceFilter === null || item.source === sourceFilter)
    .map((ticket) => ({
      item: ticket.item,
      operation: ticket.operation,
      dispatchRun: ticket.item.workflowRunId ?? budgetStarterId(ticket),
      guidance:
        stoppedRunGuidance(ticket, gt) ??
        (ticket.item.requestId === props.reviewRequestId
          ? chatProgress(ticket, gt)
          : runProgress(ticket, gt)),
    }));
  const unlinked = matching.filter(
    ({ dispatchRun, operation }) => !dispatchRun && !operation?.runId,
  );
  const visibleItems = onlyUnlinked ? unlinked : matching;

  return (
    <section
      aria-label={gt`Intake work-item queue`}
      data-testid="work-item-queue-panel"
      className="space-y-3 [overflow-wrap:anywhere] rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">{gt`Intake work items`}</span>
          <span
            aria-live="polite"
            data-testid="work-item-count"
            className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
          >
            {visibleItems.length}
          </span>
          <span className="font-mono text-3xs text-muted-foreground">{projectId}</span>
        </div>

        <div data-testid="work-item-source-filters" className="flex flex-wrap gap-1">
          {props.onRefresh && (
            <Button type="button" size="compact" variant="outline" onClick={props.onRefresh}>
              {gt`Refresh`}
            </Button>
          )}
          {uniqueSources.length > 1 || sourceFilter !== null
            ? [null, ...uniqueSources].map((source) => (
                <Button
                  key={source ?? ""}
                  type="button"
                  size="compact"
                  title={source ?? undefined}
                  data-testid={
                    source === null ? "work-item-filter-all" : `work-item-filter-${source}`
                  }
                  aria-pressed={sourceFilter === source}
                  variant={sourceFilter === source ? "default" : "outline"}
                  onClick={() => setSourceFilter(source)}
                >
                  <span className="max-w-44 truncate">{source ?? gt`All sources`}</span>
                </Button>
              ))
            : null}
          {unlinked.length > 0 || onlyUnlinked ? (
            <Button
              type="button"
              size="compact"
              variant={onlyUnlinked ? "default" : "outline"}
              aria-pressed={onlyUnlinked}
              onClick={() => setOnlyUnlinked((value) => !value)}
            >
              {gt`No run linked (${{ count: unlinked.length }})`}
            </Button>
          ) : null}
        </div>
      </div>

      {cursors.length > 0 ? (
        <div
          data-testid="intake-cursors-bar"
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/25 p-2 text-2xs"
        >
          <span className="font-medium text-muted-foreground">{gt`Connectors:`}</span>
          {cursors.map((cursor) => (
            <Connector
              key={cursor.pluginName}
              cursor={cursor}
              retryAtMs={
                cursor.rateLimitResetAtMs === null ? null : localTime(cursor.rateLimitResetAtMs)
              }
              timestamp={timestamp}
              onTriggerPollNow={onTriggerPollNow}
            />
          ))}
        </div>
      ) : null}

      {visibleItems.length === 0 ? (
        <p data-testid="work-item-empty" className="text-2xs text-muted-foreground">
          {onlyUnlinked
            ? gt`No unlinked items match. Clear the no-run filter to see linked runs.`
            : gt`No intake work items to display.`}
        </p>
      ) : (
        <ul className="space-y-2" data-testid="work-item-list">
          {visibleItems.map(({ item, operation, guidance, dispatchRun }) => (
            <li
              key={item.workItemId}
              data-testid={`work-item-${item.workItemId}`}
              className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span
                    data-testid={`work-item-source-${item.workItemId}`}
                    className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-medium ${sourceBadgeClass(item.source)}`}
                  >
                    {item.source}
                  </span>
                  <span
                    data-testid={`work-item-severity-${item.workItemId}`}
                    className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-medium ${severityBadgeClass(item.severity)}`}
                  >
                    {severityLabel(item.severity, gt)}
                  </span>
                  <span className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                    {triggerLabel(item.trigger, gt)}
                  </span>
                  <span
                    data-testid={`work-item-occurrences-${item.workItemId}`}
                    className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs text-foreground"
                  >
                    {`×${item.occurrenceCount}`}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-3xs text-muted-foreground">
                  {item.externalPayloadRef.redactedFieldCount > 0 ? (
                    <span data-testid={`work-item-redacted-${item.workItemId}`}>
                      {gt`${{ count: item.externalPayloadRef.redactedFieldCount }} fields redacted`}
                    </span>
                  ) : null}
                  {item.sourceRecordUrl !== null && isSafeHttpUrl(item.sourceRecordUrl) ? (
                    <a
                      href={item.sourceRecordUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid={`work-item-link-${item.workItemId}`}
                      className="font-medium text-info underline underline-offset-2"
                    >
                      {gt`Source record`}
                    </a>
                  ) : null}
                </div>
              </div>

              <p
                data-testid={`work-item-summary-${item.workItemId}`}
                className="text-xs text-foreground"
              >
                {item.redactedSummary}
              </p>

              {guidance ? (
                <p className="text-xs text-muted-foreground">{guidance}</p>
              ) : operation?.mobileVerifierHold ||
                operation?.webVerifierHold ||
                operation?.repositoryHold ||
                operation?.intake === "quarantined" ||
                (item.workflowRunId === null &&
                  (!operation?.runId || operation.intake !== "claimed")) ? (
                <p className="text-xs text-warning-foreground">
                  {admissionGuidance(operation, gt, props.workers)}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-3 font-mono text-3xs text-muted-foreground">
                <span>
                  {gt`Ticket`} {item.workItemId}
                </span>
                <span>
                  {gt`Incident:`} {item.incidentKey}
                </span>
                <span>{gt`Received ${{ time: timestamp(item.createdAtMs) }}`}</span>
                {dispatchRun ? (
                  <span data-testid={`work-item-run-${item.workItemId}`}>
                    {gt`Dispatch run`} {dispatchRun}
                  </span>
                ) : null}
                {operation?.runId ? (
                  <span>
                    {gt`Workflow run`} {operation.runId}
                  </span>
                ) : null}
                {item.requestId !== null ? (
                  <span data-testid={`work-item-request-${item.workItemId}`}>
                    {gt`Request:`} {item.requestId}
                  </span>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Connector({
  cursor,
  retryAtMs,
  timestamp,
  onTriggerPollNow,
}: {
  cursor: IntakeCursorState;
  retryAtMs: number | null;
  timestamp: (at: number) => string;
  onTriggerPollNow: WorkItemQueuePanelProps["onTriggerPollNow"];
}) {
  const gt = useGT();
  const [polling, setPolling] = useState(false);
  const [unconfirmedSince, setUnconfirmedSince] = useState<number | null>(null);
  const lastPoll = cursor.lastPolledAtMs ?? -1;
  const passed = useDeadlinePassed(retryAtMs);
  const rateLimited = cursor.enabled && cursor.rateLimitResetAtMs !== null && !passed;
  const handlePoll = async () => {
    if (!onTriggerPollNow || polling || rateLimited || !cursor.enabled) return;
    setPolling(true);
    setUnconfirmedSince(null);
    try {
      await onTriggerPollNow({ projectId: cursor.projectId, pluginName: cursor.pluginName });
    } catch {
      setUnconfirmedSince(lastPoll);
    }
    setPolling(false);
  };
  return (
    <div
      data-testid={`intake-cursor-${cursor.pluginName}`}
      className="flex min-w-0 flex-wrap items-center gap-1.5 rounded border border-border bg-background px-2 py-1"
    >
      <span className="font-mono text-foreground">{cursor.pluginName}</span>
      <span className={rateLimited ? "text-warning-foreground" : "text-muted-foreground"}>
        {cursor.enabled ? (rateLimited ? gt`rate limited` : gt`enabled`) : gt`paused`}
      </span>
      {cursor.backoffAttempt > 0 ? (
        <span
          data-testid={`intake-cursor-backoff-${cursor.pluginName}`}
          className="text-warning-foreground"
        >
          {gt`backoff ×${{ attempt: cursor.backoffAttempt }}`}
        </span>
      ) : null}
      {cursor.lastPolledAtMs !== null ? (
        <span>{gt`Last poll ${{ time: timestamp(cursor.lastPolledAtMs) }}`}</span>
      ) : (
        <span>{gt`No poll recorded`}</span>
      )}
      {rateLimited && cursor.rateLimitResetAtMs !== null ? (
        <span>{gt`Retry after ${{ time: timestamp(cursor.rateLimitResetAtMs) }}`}</span>
      ) : null}
      {!cursor.enabled ? <span>{gt`Ask a project owner to enable this connector.`}</span> : null}
      {unconfirmedSince !== null && lastPoll <= unconfirmedSince ? (
        <span
          role="alert"
          className="text-destructive"
        >{gt`Poll unconfirmed. Check the last poll, connector access and retry limits before trying again.`}</span>
      ) : null}
      {onTriggerPollNow && cursor.enabled ? (
        <Button
          size="compact"
          variant="outline"
          aria-label={gt`Poll ${{ pluginName: cursor.pluginName }} now`}
          type="button"
          data-testid={`intake-poll-now-${cursor.pluginName}`}
          disabled={polling || rateLimited}
          onClick={() => {
            void handlePoll();
          }}
        >
          {polling ? gt`Polling…` : gt`Poll now`}
        </Button>
      ) : null}
    </div>
  );
}
