import type {
  FactoryIntakeListWorkItemsResult,
  FactoryWorkItem,
  FactoryWorkItemOperation,
  ProjectId,
} from "@t3tools/contracts";
import {
  type BoardLane,
  boardAttention,
  classifyOperation as classify,
  ticketOperation,
} from "@t3tools/shared/factoryBoardStatus";

export { boardLanes, type BoardLane, hasEscalation } from "@t3tools/shared/factoryBoardStatus";

// Match the ledger precision so positive charges remain visible.
export const requestCost = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

export const severityOrder = ["critical", "high", "medium", "low", "info"] as const;

export type Ticket = {
  item: FactoryWorkItem;
  operation: FactoryWorkItemOperation | null;
  lane: BoardLane;
  reason: ReturnType<typeof classify>["reason"];
};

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

export function projectTickets(
  data: FactoryIntakeListWorkItemsResult,
  projectId: ProjectId | undefined,
): Ticket[] {
  const ops = new Map<string, FactoryWorkItemOperation | null>();
  for (const row of data.operations ?? []) {
    if (projectId !== undefined && row.projectId !== projectId) continue;
    ops.set(row.workItemId, ops.has(row.workItemId) ? null : row);
  }
  const tickets: Ticket[] = [];
  const seen = new Set<string>();
  for (const item of data.workItems) {
    if ((projectId !== undefined && item.projectId !== projectId) || seen.has(item.workItemId))
      continue;
    seen.add(item.workItemId);
    const operation = ticketOperation(item, ops.get(item.workItemId) ?? null);
    tickets.push({ item, operation, ...classify(operation) });
  }
  return tickets;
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
  const requests = new Map<string, number>();
  for (const { operation: op } of tickets) {
    if (op?.requestId && op.spendUsd !== null) requests.set(op.requestId, op.spendUsd);
  }
  return requests.size ? [...requests.values()].reduce((sum, value) => sum + value, 0) : null;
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
