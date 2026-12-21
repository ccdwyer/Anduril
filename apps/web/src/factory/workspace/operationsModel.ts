import { boardAttention } from "@t3tools/shared/factoryBoardStatus";
import type { Ticket } from "@t3tools/shared/factoryInbox";
export {
  type Ticket,
  itemName,
  itemText,
  requestCost,
  projectTickets,
} from "@t3tools/shared/factoryInbox";
export { boardLanes, type BoardLane, hasEscalation } from "@t3tools/shared/factoryBoardStatus";

export const severityOrder = ["critical", "high", "medium", "low", "info"] as const;

// A cap can stop the starter before intake receives its dispatch receipt.
export function budgetStarterId({ item, operation, reason }: Ticket) {
  if (
    (reason !== "budget" && reason !== "paused") ||
    !operation?.budgetHold ||
    !operation.budgetHoldRunId ||
    !item.requestId ||
    operation.requestId !== item.requestId
  )
    return null;
  if (operation.intake === "retry_pending" && !item.workflowRunId) return operation.budgetHoldRunId;
  return operation.intake === "dispatched" && item.workflowRunId === operation.budgetHoldRunId
    ? item.workflowRunId
    : null;
}

export function sourceLink(value: string | null) {
  if (!value || !/^https?:\/\//i.test(value) || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.username || url.password ? null : url;
}

// The server lists who must act on every operation, the same rows the Needs you inbox shows; an
// older server sends none, and the board uses the shared rules the server derives them from.
export const needsAttention = (ticket: Ticket) =>
  ticket.lane === "unknown" ||
  (ticket.operation?.needsYou === undefined
    ? boardAttention(ticket.operation)
    : ticket.operation.needsYou !== null);
export const lastUpdate = (ticket: Ticket) =>
  Math.max(
    ticket.operation?.updatedAtMs ?? 0,
    ticket.operation?.reviewedAtMs ?? 0,
    ticket.operation?.approvalResumeFailedAtMs ?? 0,
    ticket.item.updatedAtMs,
  );
export const totalSpend = (tickets: Ticket[]) => {
  const requests = new Map<string, NonNullable<Ticket["operation"]>>();
  let incomplete = false;
  for (const { operation: op } of tickets) {
    if (op?.requestId) requests.set(JSON.stringify([op.projectId, op.requestId]), op);
    else incomplete = true;
  }
  let amount: number | null = null;
  let estimated = false;
  for (const op of requests.values()) {
    if (op.spendIncludedIn && requests.has(JSON.stringify([op.projectId, op.spendIncludedIn])))
      continue;
    const value = op.spendUsd ?? op.spendAtLeastUsd;
    if (op.spendUsd == null || op.pendingCharges) incomplete = true;
    if (value != null) amount = (amount ?? 0) + value;
    if (op.estimatedCharges) estimated = true;
  }
  return amount === null || (incomplete && !amount) ? null : { amount, incomplete, estimated };
};

export function openDecisionCount(tickets: Ticket[]) {
  const counts = new Map<string, number>();
  for (const { operation } of tickets) {
    if (operation?.requestId && operation.pendingApprovals) {
      counts.set(operation.requestId, operation.pendingApprovals);
    }
  }
  return [...counts.values()].reduce((sum, count) => sum + count, 0);
}
