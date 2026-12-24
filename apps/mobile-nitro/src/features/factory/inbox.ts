import { itemName } from "@t3tools/shared/factoryInbox";
import { needsUpdate } from "@t3tools/shared/factoryInboxCount";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type {
  FactoryIntakeListWorkItemsResult,
  FactoryWorkItemOperation,
} from "@t3tools/contracts/factoryIntake";

/** Where a request stands, as the phone words it: decisions, holds and progress. */
export type RequestStatus =
  | { readonly kind: "notice"; readonly operation: FactoryWorkItemOperation }
  | { readonly kind: "update" }
  | { readonly kind: "settled" }
  | { readonly kind: "decision"; readonly count: number }
  | { readonly kind: "paused"; readonly hold: "drain" | "freeze" | "worker" }
  | { readonly kind: "held"; readonly sinceMs: number }
  | { readonly kind: "budget" }
  | { readonly kind: "failed" }
  /** A worker could not run a check. The build waits, or has ended there. */
  | { readonly kind: "checkNotRun"; readonly waiting: boolean }
  | { readonly kind: "stuck" }
  | { readonly kind: "verifying" }
  | { readonly kind: "pullRequestReview" }
  | { readonly kind: "running" }
  | { readonly kind: "queued"; readonly wait?: FactoryWorkItemOperation["queueWait"] }
  | { readonly kind: "done" }
  | { readonly kind: "unknown" };

export function requestStatus(op: FactoryWorkItemOperation | undefined): RequestStatus {
  if (needsUpdate(op)) return { kind: "update" };
  if (op === undefined) return { kind: "unknown" };
  if (op.intake === "settled") return { kind: "settled" };
  if (op.buildNotice && op.buildNotice[0] !== "locations") return { kind: "notice", operation: op };
  if (op.checkPause?.waiting) return { kind: "checkNotRun", waiting: true };
  if (op.pendingApprovals > 0) return { kind: "decision", count: op.pendingApprovals };
  if (op.controlHold) return { kind: "paused", hold: op.controlHold };
  if (op.workerPaused) return { kind: "paused", hold: "worker" };
  const heldSince = op.holdSinceMs ?? op.blockedEscalationAtMs ?? op.stopEscalationAtMs;
  if (heldSince != null) return { kind: "held", sinceMs: heldSince };
  if (op.intake === "brief_changed" || op.execution === "superseded") return { kind: "done" };
  if (op.run === "budget_exceeded" || op.execution === "budget_exceeded") return { kind: "budget" };
  if (
    op.run === "failed" ||
    op.run === "timed_out" ||
    op.execution === "failed" ||
    op.execution === "timed_out" ||
    op.intake === "failed" ||
    op.verification === "failed"
  )
    return op.checkNotRun ? { kind: "checkNotRun", waiting: false } : { kind: "failed" };
  if (
    op.intake === "quarantined" ||
    op.execution === "remote_unknown_parked" ||
    op.rollback === "remote_unknown_parked" ||
    op.rollback === "conflict_parked" ||
    op.rollback === "failed" ||
    (op.execution?.startsWith("pr_") === true &&
      op.execution !== "pr_pending_review" &&
      op.execution !== "pr_pending_checks")
  )
    return { kind: "stuck" };
  if (op.execution === "pr_pending_review") return { kind: "pullRequestReview" };
  if (op.execution === "pr_pending_checks") return { kind: "verifying" };
  if (
    op.execution === "merged" ||
    op.rollback === "verified_restored" ||
    op.run === "completed" ||
    op.run === "cancelled" ||
    op.execution === "cancelled"
  )
    return { kind: "done" };
  if (op.verification === "pending" || op.verification === "running") return { kind: "verifying" };
  if (op.run === "running" || op.execution === "running" || op.intake === "claimed")
    return { kind: "running" };
  if (op.waitingForBuilder) return { kind: "notice", operation: op };
  if (op.intake === "pending" || op.run === "pending")
    return { kind: "queued", wait: op.queueWait };
  return { kind: "unknown" };
}

export type InboxGroup = "decision" | "blocked" | "active" | "finished";

const groupOf = (status: RequestStatus): InboxGroup => {
  switch (status.kind) {
    case "notice":
      return status.operation.buildNotice === "restart_limit" ||
        status.operation.buildNotice === "remote_unknown"
        ? "blocked"
        : "active";
    case "decision":
      return "decision";
    case "update":
    case "paused":
    case "held":
    case "budget":
    case "failed":
    case "checkNotRun":
    case "stuck":
      return "blocked";
    case "settled":
    case "done":
      return "finished";
    default:
      return "active";
  }
};

export interface InboxRow {
  readonly workItemId: string;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly title: string;
  readonly status: RequestStatus;
  readonly group: InboxGroup;
  /** How long it has waited in its group, for the oldest-first order. */
  readonly sinceMs: number;
}

const GROUP_ORDER: Readonly<Record<InboxGroup, number>> = {
  decision: 0,
  blocked: 1,
  active: 2,
  finished: 3,
};

// Older servers can return the entire project even for a request-scoped read.
export function requestWork(
  result: FactoryIntakeListWorkItemsResult | null,
  requestId: FactoryRequestId,
) {
  const operation = result?.operations?.find((candidate) => candidate.requestId === requestId);
  const update =
    needsUpdate(operation) ||
    result?.workItems.some(
      (item) =>
        (item.requestId === requestId ||
          (item.requestId === null && item.workItemId === operation?.workItemId)) &&
        needsUpdate(item),
    ) === true;
  return { operation, update };
}

/** Requests with their work item and current operation, the ones waiting on people first. */
export function inboxRows(result: FactoryIntakeListWorkItemsResult): ReadonlyArray<InboxRow> {
  const operations = new Map((result.operations ?? []).map((op) => [op.workItemId, op]));
  return result.workItems
    .flatMap((item): ReadonlyArray<InboxRow> => {
      if (item.requestId === null) return [];
      const op = operations.get(item.workItemId);
      const status: RequestStatus = needsUpdate(item) ? { kind: "update" } : requestStatus(op);
      const group = groupOf(status);
      const sinceMs =
        status.kind === "decision"
          ? (op?.approvalOpenedAtMs ?? item.createdAtMs)
          : status.kind === "held"
            ? status.sinceMs
            : Math.max(op?.updatedAtMs ?? 0, item.updatedAtMs);
      return [
        {
          workItemId: item.workItemId,
          projectId: item.projectId,
          requestId: item.requestId,
          title: itemName(item),
          status,
          group,
          sinceMs,
        },
      ];
    })
    .toSorted((left, right) => {
      const byGroup = GROUP_ORDER[left.group] - GROUP_ORDER[right.group];
      if (byGroup !== 0) return byGroup;
      // People's queues read oldest first; work in progress newest first.
      return left.group === "decision" || left.group === "blocked"
        ? left.sinceMs - right.sinceMs
        : right.sinceMs - left.sinceMs;
    });
}
