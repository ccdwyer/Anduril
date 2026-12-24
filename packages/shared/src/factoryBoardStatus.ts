import type { FactoryExecutionCorrelationView } from "@t3tools/contracts/factoryExecution";
import type { FactoryBoardReason, FactoryNeedsYouRole } from "@t3tools/contracts/factoryInbox";
import type { FactoryWorkItem, FactoryWorkItemOperation } from "@t3tools/contracts/factoryIntake";

/**
 * M5-1: the board's status rules, shared so the board and the Needs you inbox cannot disagree about
 * which requests wait on a person. The server derives inbox rows from these; the board draws lanes.
 */
export const boardLanes = [
  "queued",
  "active",
  "verifying",
  "review",
  "blocked",
  "done",
  "unknown",
] as const;
export type BoardLane = (typeof boardLanes)[number];

type Op = FactoryWorkItemOperation;

export const restoredBuildReason =
  "This build was made on the old computer. Build it again to add it here.";

export function restoredApproval(op: Op | undefined | null) {
  return (
    op?.intake === "dispatched" && op.runError === restoredBuildReason && op.restartable === "run"
  );
}

export function featureBlocker(feature: NonNullable<Op["feature"]>) {
  const notice = feature.notice;
  if (
    notice &&
    notice.code !== "checking" &&
    notice.code !== "overlap" &&
    notice.code !== "verification"
  )
    return notice;
  return (
    feature.tickets.find(
      (t) =>
        t.state === "failed" ||
        t.state === "proof" ||
        t.state === "budget" ||
        t.state === "unknown",
    ) ?? (notice?.code === "verification" ? notice : undefined)
  );
}

export function classifyOperation(op: Op | null): {
  lane: BoardLane;
  reason: FactoryBoardReason;
} {
  const status = (lane: BoardLane, reason: FactoryBoardReason) => ({ lane, reason });
  if (!op) return status("unknown", "unknown");
  if (op.intake === "settled") return status("done", "settled");
  if (op.intake === "brief_changed") return status("done", "briefChanged");
  if (op.intake === "quarantined") return status("blocked", "quarantined");
  if (restoredApproval(op)) return status("review", "waiting");
  if (op.execution === "superseded") return status("done", "superseded");
  if (op.execution === "remote_unknown_parked") return status("blocked", "remote");
  if (op.rollback === "verified_restored") return status("done", "restored");
  if (op.rollback === "pr_opened" || op.rollback === "merged") return status("review", "rollback");
  if (
    op.rollback === "remote_unknown_parked" ||
    op.rollback === "conflict_parked" ||
    op.rollback === "failed"
  )
    return status("blocked", "rollback");
  if (op.rollback) return status("active", "reverting");
  if (op.execution === "merged") return status("done", "merged");
  if (op.execution?.startsWith("pr_") && op.verification === "superseded")
    return status("blocked", "stale");
  if (op.execution === "pr_changes_requested") return status("blocked", "prChanges");
  if (op.execution === "pr_ci_failed") return status("blocked", "prCiFailed");
  if (op.execution === "pr_pending_review") return status("review", "prPendingReview");
  if (op.execution === "pr_pending_checks") return status("verifying", "prPendingChecks");
  if (op.execution === "pr_conflict") return status("blocked", "prConflict");
  if (op.execution === "pr_closed") return status("blocked", "prClosed");
  if (op.execution === "pr_blocked") return status("blocked", "prBlocked");
  if (op.run === "cancelled" || op.execution === "cancelled") return status("done", "cancelled");
  if (op.run === "budget_exceeded" || op.execution === "budget_exceeded")
    return status("blocked", "budget");
  // The inbox sends this reason to older clients too, so it stays one they know.
  if (op.checkPause?.waiting) return status("blocked", "paused");
  if (op.approvalResumeFailedAtMs != null || op.dispatchHold) return status("blocked", "reconcile");
  if (op.controlHold || op.workerPaused) return status("blocked", "paused");
  if (op.budgetHold) return status("blocked", "budget");
  if (op.repositoryHold) return status("blocked", "repository");
  if (op.webVerifierHold || op.mobileVerifierHold) return status("blocked", "verification");
  if (
    op.execution === "failed" ||
    op.execution === "timed_out" ||
    op.run === "failed" ||
    op.run === "timed_out"
  )
    return status("blocked", "failed");
  if (op.intake === "retry_pending") return status("blocked", "retry");
  if (op.intake === "failed") return status("blocked", "intake");
  if (op.feature) {
    const blocker = featureBlocker(op.feature);
    if (
      blocker &&
      "code" in blocker &&
      blocker.code === "verification" &&
      op.verification === "blocked"
    )
      return status("blocked", "verification");
    if (blocker) return status("blocked", "ticketBlocked");
    if (
      op.intake === "claimed" &&
      !op.runId &&
      !op.resuming &&
      op.feature.tickets.some((t) => t.checkingResult)
    )
      return status("verifying", "checking");
    if (op.intake === "claimed" && !op.runId) return status("active", "tickets");
  }
  if (op.verification === "blocked") return status("blocked", "verification");
  if (op.verification === "failed") return status("blocked", "verificationFailed");
  if (op.verification === "superseded") return status("blocked", "stale");
  if (op.verification === "pending" || op.verification === "running")
    return status("verifying", "checking");
  if (op.execution === "pr_opened") return status("review", "pr");
  if (op.pendingApprovals > 0) return status("review", "approval");
  if (op.checkingResult) return status("verifying", "checking");
  if (op.run === "waiting_approval")
    return op.reviewedAtMs != null ? status("active", "answered") : status("review", "waiting");
  // The build's own proof says nothing about a workflow check that still has to run.
  if (op.verification === "verified" && op.reviewedAtMs == null && !op.checkPause)
    return status("review", "verified");
  if (op.run === "completed") return status("done", "completed");
  if (op.run === "running" || op.execution === "running") return status("active", "running");
  if (op.intake === "claimed") return status("active", "dispatching");
  if (op.deferral) return status("queued", "deferred");
  if (op.intake === "pending" || op.run === "pending") return status("queued", "queued");
  return status("unknown", "unknown");
}

/**
 * The operation a work item's ticket shows: null when it belongs to another request, and without its
 * approval once the run can no longer take a decision.
 */
export function ticketOperation(
  item: Pick<FactoryWorkItem, "projectId" | "requestId" | "source">,
  operation: Op | null,
): Op | null {
  if (
    operation &&
    (operation.projectId !== item.projectId ||
      (item.requestId &&
        item.requestId !== operation.requestId &&
        (operation.requestId || operation.runId || operation.pendingApprovals)) ||
      (operation.chatId &&
        (item.source !== "manual" ||
          operation.chatId !== item.requestId ||
          operation.chatId !== operation.requestId)))
  )
    return null;
  if (
    operation &&
    (operation.approver || operation.pendingApprovals) &&
    (!operation.pendingApprovals ||
      !operation.requestId ||
      !operation.runId ||
      operation.rollback ||
      ["merged", "superseded", "failed", "cancelled", "budget_exceeded", "timed_out"].includes(
        operation.execution ?? "",
      ) ||
      ["failed", "cancelled", "completed", "timed_out", "budget_exceeded"].includes(
        operation.run ?? "",
      ) ||
      ["pending", "running", "superseded", "failed"].includes(operation.verification ?? "") ||
      (operation.verification === "blocked" &&
        !(
          operation.run === "waiting_approval" &&
          (operation.webVerifierHold || operation.mobileVerifierHold)
        )))
  )
    return { ...operation, pendingApprovals: 0, approver: null };
  return operation;
}

type DeliveryReceipt = Pick<
  FactoryExecutionCorrelationView,
  "status" | "mergeCommitSha" | "localDelivery"
> &
  Partial<Pick<FactoryExecutionCorrelationView, "mergeMethod" | "prNumber" | "pendingDelivery">>;

export function missingMergeDetails(record: DeliveryReceipt) {
  return (
    record.status === "merged" &&
    (!record.mergeCommitSha?.trim() || (!record.mergeMethod && !record.localDelivery))
  );
}

/** A reserved run or an open release gate alone says nothing about build progress. */
export function requestProgress(
  op: Op | null,
  run?:
    | (DeliveryReceipt &
        Pick<FactoryExecutionCorrelationView, "projectId" | "requestId" | "interpretedRunId">)
    | null,
  localUndoCompleted = false,
) {
  const { lane, reason } = classifyOperation(op);
  const sameRequest =
    run && (!op || (run.projectId === op.projectId && run.requestId === op.requestId));
  const differentRuns =
    sameRequest && op?.runId && run.interpretedRunId && run.interpretedRunId !== op.runId;
  if (
    sameRequest &&
    (differentRuns ||
      !op ||
      (run.interpretedRunId === op.runId && !op.rollback && op.execution !== "superseded"))
  ) {
    if (run.pendingDelivery || run.status === "remote_unknown_parked" || missingMergeDetails(run))
      return "unconfirmed";
    const openPr = ["pr_opened", "pr_pending_checks", "pr_pending_review"].includes(run.status);
    if (differentRuns) return openPr ? "pullRequest" : "syncing";
    if (run.localDelivery && (localUndoCompleted || op?.deliveryUndone)) return "undone";
    if (run.status === "merged") return run.localDelivery ? "added" : "merged";
    if (reason === "remote") return "unconfirmed";
    // The correlation keeps pr_opened while the Board records later checks and review outcomes.
    if (reason === "stale" || (lane === "blocked" && reason.startsWith("pr"))) return "blocked";
    if (openPr) return "pullRequest";
    if (op?.runId && ["failed", "timed_out", "cancelled"].includes(run.status)) {
      if (op.execution?.startsWith("pr_"))
        return lane === "blocked" && op.execution !== "pr_opened" ? "blocked" : "pullRequest";
      if (run.prNumber || op.prNumber) return "unconfirmed";
      if (reason !== "merged") return "stopped";
    }
  }
  if (reason === "remote") return "unconfirmed";
  if (reason === "failed" || reason === "cancelled") {
    if (op?.execution === "pr_opened") return "pullRequest";
    return op?.prNumber ? "unconfirmed" : "stopped";
  }
  if (reason === "retry" || reason === "intake") return "startFailed";
  if (reason === "ticketBlocked" && op?.feature?.canRebuild) {
    const ticket = featureBlocker(op.feature);
    if (
      ticket &&
      "state" in ticket &&
      (ticket.state === "failed" || ticket.state === "proof") &&
      !ticket.workflowChangedFrom &&
      ticket.rebuilds?.includes(ticket.id)
    )
      return "rebuild";
  }
  if (lane === "blocked") return "blocked";
  if (reason === "merged" && op?.deliveryUndone) return "undone";
  if (reason === "merged") return op?.deliveryKind === "local" ? "added" : "merged";
  if (reason === "pr" || reason === "prPendingChecks" || reason === "prPendingReview")
    return "pullRequest";
  if (lane === "done") return "finished";
  if (op?.resuming && (lane === "active" || reason === "checking")) return "resuming";
  if (reason === "checking") return "checking";
  if (
    op?.revising &&
    (reason === "queued" ||
      reason === "running" ||
      reason === "dispatching" ||
      reason === "tickets")
  )
    return "revising";
  if (reason === "queued") return "queued";
  if (reason === "running" || reason === "dispatching" || reason === "tickets") return "building";
  if (reason === "approval") return "approval";
  if (reason === "verified" || reason === "waiting") return "waiting";
  return null;
}

export type RequestProgress = ReturnType<typeof requestProgress>;

/** Board states where a person must act: the Blocked and Review lanes. */
export function personMustAct(op: Op | null): FactoryBoardReason | null {
  if (!op) return null;
  const { lane, reason } = classifyOperation(op);
  return lane === "blocked" || lane === "review" ? reason : null;
}

export const needsReconciliation = (op: Op | null) =>
  op?.budgetHold === "settlement_pending" || op?.budgetHold === "reserved";

const isPrDelivery = (op: Op | null) =>
  op?.execution === "remote_unknown_parked" || op?.execution?.startsWith("pr_") === true;

export interface Acting {
  readonly role: FactoryNeedsYouRole;
  /** The named person; null when anyone in the role can act. */
  readonly actorId: string | null;
}

const role = (r: FactoryNeedsYouRole, actorId: string | null = null): Acting => ({
  role: r,
  actorId,
});

/** The role a board reason sends the next action to, before steering escalations are considered. */
export function reasonRole(op: Op | null, reason: FactoryBoardReason): Acting | null {
  if (
    reason === "reconcile" &&
    (op?.dispatchHold === "outcome_unknown" ||
      op?.dispatchHold === "second_review" ||
      op?.dispatchHold === "review_builds" ||
      op?.dispatchHold === "review_started")
  )
    return role("project_owner");
  if (reason === "rollback" || reason === "reconcile") return role("operator");
  if (
    reason === "ticketBlocked" ||
    reason === "quarantined" ||
    reason === "budget" ||
    reason === "repository" ||
    reason === "paused"
  )
    return role("project_owner");
  return null;
}

/** Who else the request waits on: a verifier's setter, a charge's operator, or a named person. */
export function requestRole(op: Op | null): Acting | null {
  const hold = op?.mobileVerifierHold ?? op?.webVerifierHold;
  if (hold)
    return hold === "server" || hold === "unavailable"
      ? role("server_administrator")
      : role("project_owner");
  if ((op?.pendingCharges ?? 0) > 0 && !op?.approver) return role("operator");
  if (op?.approver != null) return role("approver", op.approver);
  if (op?.assignee != null) return role("assignee", op.assignee);
  if (op?.requester != null) return role("requester", op.requester);
  return isPrDelivery(op) ? role("project_manager") : null;
}

export const hasEscalation = (op: Op | null) =>
  op?.holdSinceMs != null || op?.blockedEscalationAtMs != null || op?.stopEscalationAtMs != null;

/** The board's own count of a ticket under Needs attention, without the server's `needsYou`. */
export const boardAttention = (op: Op | null) => {
  const { lane } = classifyOperation(op);
  return (
    lane === "blocked" ||
    lane === "review" ||
    lane === "unknown" ||
    hasEscalation(op) ||
    op?.question !== undefined ||
    (op?.pendingCharges ?? 0) > 0
  );
};
