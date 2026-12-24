import type {
  FactoryBoardReason,
  FactoryNeedsYouKind,
  FactoryNeedsYouRole,
} from "@t3tools/contracts/factoryInbox";
import type { FactoryWorkItemOperation } from "@t3tools/contracts/factoryIntake";
import {
  type Acting,
  classifyOperation,
  personMustAct,
  reasonRole,
  requestRole,
} from "@t3tools/shared/factoryBoardStatus";

import { type SlaPolicy, type SlaReading, slaState } from "./SlaState.ts";

export type NeedsYouKind = FactoryNeedsYouKind;

type Op = FactoryWorkItemOperation;

export interface NeedsYouRow {
  readonly kind: NeedsYouKind;
  /** When the earliest wait began; null when it was never recorded. */
  readonly sinceMs: number | null;
  readonly also: readonly NeedsYouKind[];
  readonly sla: SlaReading;
  readonly reason?: FactoryBoardReason;
}

/** Waits with a recorded start sort first, oldest first; ties keep their order. */
export const oldestFirst = (
  a: { readonly sinceMs: number | null },
  b: { readonly sinceMs: number | null },
) => (a.sinceMs ?? Number.POSITIVE_INFINITY) - (b.sinceMs ?? Number.POSITIVE_INFINITY) || 0;

export interface Wait {
  readonly kind: NeedsYouKind;
  readonly sinceMs: number | null;
  readonly reason?: FactoryBoardReason;
}

const boardKind = (reason: FactoryBoardReason): NeedsYouKind =>
  reason === "approval" || reason === "reconcile" || reason === "budget" ? reason : "status";

/**
 * The waits the board records, optionally without its per-viewer steering times. Every board state
 * that needs a person (shared `personMustAct`) yields one, so the inbox and the board count alike.
 * A state with no recorded start counts from the operation's last change, as the board shows it.
 */
export function boardWaits(op: Op, steering = true): Wait[] {
  const waits: Wait[] = [];
  const add = (kind: NeedsYouKind, sinceMs: number | null | undefined, open = sinceMs != null) => {
    if (open) waits.push({ kind, sinceMs: sinceMs ?? null });
  };
  if (steering) {
    add("hold", op.holdSinceMs);
    add("blocked", op.blockedEscalationAtMs);
    add("stop", op.stopEscalationAtMs);
  }
  add("approval", op.approvalOpenedAtMs, op.pendingApprovals > 0);
  add(
    "reconcile",
    op.approvalResumeFailedAtMs,
    op.approvalResumeFailedAtMs != null || op.dispatchHold != null,
  );
  // The board projection carries no start time for a budget hold.
  add("budget", null, op.budgetHold != null);
  const reason = personMustAct(op);
  if (reason && !waits.some((wait) => wait.kind === boardKind(reason)))
    waits.push({
      kind: boardKind(reason),
      sinceMs: reason === "budget" ? null : op.updatedAtMs,
      ...(boardKind(reason) === "status" ? { reason } : {}),
    });
  add("charge", op.updatedAtMs, (op.pendingCharges ?? 0) > 0);
  // Its own kind would be a closed literal older clients cannot read; they show the build's state.
  if (op.question)
    waits.push({
      kind: "status",
      sinceMs: op.question.askedAtMs,
      reason: classifyOperation(op).reason,
    });
  return waits;
}

/** Who a non-steering wait is with, in the board's words; null for steering waits. */
export function actingFor(op: Op, wait: Wait): Acting | null {
  if (wait.kind === "hold" || wait.kind === "blocked" || wait.kind === "stop") return null;
  const reason =
    wait.reason ??
    (wait.kind === "approval" || wait.kind === "reconcile" || wait.kind === "budget"
      ? wait.kind
      : null);
  return (reason && reasonRole(op, reason)) || requestRole(op);
}

/** The earliest wait names the row; the rest are kept so nothing is hidden. */
export function rowFromWaits(
  waits: readonly Wait[],
  nowMs: number,
  policy: SlaPolicy | null,
): NeedsYouRow | null {
  const [first, ...rest] = waits.toSorted(oldestFirst);
  if (!first) return null;
  return {
    kind: first.kind,
    sinceMs: first.sinceMs,
    also: rest.map((wait) => wait.kind),
    sla: slaState({ sinceMs: first.sinceMs, nowMs, policy }),
    ...(first.reason ? { reason: first.reason } : {}),
  };
}

/** The earliest wait of `waits`, the one a row is named after. */
export const firstWait = (waits: readonly Wait[]) => waits.toSorted(oldestFirst)[0];

/** A request that is waiting on a person, from the board projection alone. */
export function needsYouRow(
  op: Op,
  nowMs: number,
  policy: SlaPolicy | null,
): (NeedsYouRow & { readonly role?: FactoryNeedsYouRole; readonly owner: string | null }) | null {
  const waits = boardWaits(op);
  const row = rowFromWaits(waits, nowMs, policy);
  const first = firstWait(waits);
  if (!row || !first) return null;
  const acting = actingFor(op, first);
  return { ...row, owner: acting?.actorId ?? null, ...(acting ? { role: acting.role } : {}) };
}
