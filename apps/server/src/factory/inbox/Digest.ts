import type { FactoryNeedsYou, FactorySlaState } from "@t3tools/contracts/factoryInbox";

import { oldestFirst } from "./NeedsYou.ts";

export interface DigestEntry {
  readonly requestId: string;
  readonly projectId: string;
  readonly needsYou: FactoryNeedsYou;
}

export interface OwnerDigest {
  /** null groups the waits nobody can be named for; they are never dropped. */
  readonly owner: string | null;
  readonly total: number;
  readonly overdue: number;
  readonly oldestSinceMs: number | null;
  readonly projects: readonly string[];
  /** Waits whose alerts are held for the owner's quiet hours; still counted everywhere. */
  readonly held: number;
  readonly heldUntilMs: number | null;
}

export interface AlertDigest {
  readonly total: number;
  readonly held: number;
  readonly byState: Readonly<Record<FactorySlaState, number>>;
  /** The longest wait with a recorded start; an unknown start cannot claim it. */
  readonly oldest: DigestEntry | null;
  readonly overdue: readonly DigestEntry[];
  readonly owners: readonly OwnerDigest[];
}

const bySince = (a: DigestEntry, b: DigestEntry) => oldestFirst(a.needsYou, b.needsYou);

/** M5-1: one summary of everything waiting on a person, from rows the server already computed. */
export function alertDigest(entries: readonly DigestEntry[]): AlertDigest {
  const sorted = entries.toSorted(bySince);
  const byState = { overdue: 0, due_soon: 0, on_track: 0, unknown: 0 };
  for (const entry of entries) byState[entry.needsYou.sla.state] += 1;
  const groups = Map.groupBy(sorted, (entry) => entry.needsYou.owner);
  const owners = [...groups].map(([owner, rows]): OwnerDigest => ({
    owner,
    total: rows.length,
    overdue: rows.filter((entry) => entry.needsYou.sla.state === "overdue").length,
    oldestSinceMs: rows[0]?.needsYou.sinceMs ?? null,
    projects: [...new Set(rows.map((entry) => entry.projectId))].toSorted(),
    held: rows.filter((entry) => entry.needsYou.heldUntilMs !== undefined).length,
    heldUntilMs:
      rows.find((entry) => entry.needsYou.heldUntilMs !== undefined)?.needsYou.heldUntilMs ?? null,
  }));
  return {
    total: entries.length,
    held: entries.filter((entry) => entry.needsYou.heldUntilMs !== undefined).length,
    byState,
    oldest: sorted.find((entry) => entry.needsYou.sinceMs !== null) ?? null,
    overdue: sorted.filter((entry) => entry.needsYou.sla.state === "overdue"),
    owners: owners.toSorted(
      (a, b) =>
        Number(a.owner === null) - Number(b.owner === null) ||
        b.overdue - a.overdue ||
        oldestFirst({ sinceMs: a.oldestSinceMs }, { sinceMs: b.oldestSinceMs }),
    ),
  };
}
