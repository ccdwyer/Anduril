/**
 * Factory baseline A-9: wait distributions per wait class. Synthetic and live observations are
 * summarized separately and never pooled. Percentiles are nearest-rank (plan section 3.8).
 */
import { ingest, MIN_OBSERVATIONS, type TraceEvent } from "./player.ts";

export type Provenance = "synthetic" | "live";

export interface WaitObservation {
  readonly provenance: Provenance;
  readonly source: string;
  readonly class: string;
  readonly wait_id?: string;
  /** Coordinator receive time of close minus open. */
  readonly duration_ms: number;
}

/** Closed waits only; a wait still open at the end of a trace has no duration. */
export function waitObservations(
  events: ReadonlyArray<TraceEvent>,
  provenance: Provenance,
  source: string,
): WaitObservation[] {
  const open = new Map<string, { readonly class: string; readonly at: number }>();
  const observations: WaitObservation[] = [];
  for (const { event, late } of ingest(events)) {
    if (late) continue;
    if (event.kind === "wait_opened" && event.wait !== undefined) {
      open.set(event.wait.id, { class: event.wait.class, at: event.received_at });
    } else if (event.kind === "wait_closed" && event.wait_id !== undefined) {
      const opened = open.get(event.wait_id);
      if (opened === undefined) continue;
      open.delete(event.wait_id);
      observations.push({
        provenance,
        source,
        class: opened.class,
        wait_id: event.wait_id,
        duration_ms: event.received_at - opened.at,
      });
    }
  }
  return observations;
}

export function nearestRank(sortedAscending: ReadonlyArray<number>, percentile: number): number {
  const rank = Math.max(1, Math.ceil((percentile / 100) * sortedAscending.length));
  const value = sortedAscending[rank - 1];
  if (value === undefined) throw new Error("nearestRank needs at least one value");
  return value;
}

export interface WaitClassRow {
  readonly provenance: Provenance;
  readonly class: string;
  readonly n: number;
  readonly min_ms: number;
  readonly max_ms: number;
  /** Null below MIN_OBSERVATIONS: the class runs on its cold-start limit. */
  readonly p50_ms: number | null;
  readonly p95_ms: number | null;
}

export function summarizeWaits(observations: ReadonlyArray<WaitObservation>): WaitClassRow[] {
  const groups = new Map<string, number[]>();
  for (const observation of observations) {
    const key = `${observation.provenance}\u0000${observation.class}`;
    groups.set(key, [...(groups.get(key) ?? []), observation.duration_ms]);
  }
  return [...groups.entries()]
    .map(([key, durations]): WaitClassRow => {
      const [provenance, waitClass] = key.split("\u0000") as [Provenance, string];
      const sorted = durations.toSorted((a, b) => a - b);
      const enough = sorted.length >= MIN_OBSERVATIONS;
      return {
        provenance,
        class: waitClass,
        n: sorted.length,
        min_ms: sorted[0] ?? 0,
        max_ms: sorted.at(-1) ?? 0,
        p50_ms: enough ? nearestRank(sorted, 50) : null,
        p95_ms: enough ? nearestRank(sorted, 95) : null,
      };
    })
    .toSorted((a, b) => a.provenance.localeCompare(b.provenance) || a.class.localeCompare(b.class));
}
