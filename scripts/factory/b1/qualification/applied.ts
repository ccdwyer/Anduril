// @effect-diagnostics globalDate:off - Host-side report text; plain JavaScript dates.
/**
 * Q4 Applied as steering records it (slice 4a), read into race and drill records. Fable 20:45 and
 * 21:21 UTC: "not determined" is not Applied, its counts are reported by blind source, and any
 * prune overlapping a trial is reported.
 */
export interface ApplicationRow {
  readonly commandId: string;
  readonly deliveryId: string;
  /** The step of the attempt the hand-off went to; null when that attempt is unknown. */
  readonly stepId: string | null;
  readonly state: string;
  readonly verdict: string | null;
  readonly cause: string | null;
  readonly blindSource: string | null;
  readonly readOnlySkipped: number;
  /** Decided when the attempt's window closed, not by an action. */
  readonly atClose: boolean;
  /**
   * What bound the command when the verdict was decided, rebuilt the way steering's `bindingOf`
   * reads it from the events before the verdict's own: null while nothing did.
   */
  readonly bound: "material" | "immaterial" | null;
  /** The agent's messages in this attempt that named the command (no text is kept). */
  readonly citations: number;
}

export interface BlindPeriod {
  readonly scope: string;
  readonly source: string;
  readonly throughMs: number;
}

export const APPLIED_PROVES =
  "Applied proves acknowledgement only: the agent named the command before acting, and every constraint is uncheckable for now (Fable 20:45 UTC).";

export const appliedRows = (rows: ReadonlyArray<ApplicationRow>, commandId: string) =>
  rows.filter((row) => row.commandId === commandId && row.verdict === "applied");

/**
 * Steering, 2026-12-06: an "ignored" closed while nothing bound the command comes from the close
 * itself; steering never read the citation, so it says nothing about the agent.
 */
const unboundClose = (row: ApplicationRow) =>
  row.cause === "ignored" && row.atClose && row.bound === null;

/** One line per command's verdicts: applied, the not-applied causes, or still open. */
export function verdictText(rows: ReadonlyArray<ApplicationRow>, commandId: string): string {
  const mine = rows.filter((row) => row.commandId === commandId);
  if (mine.length === 0) return "no verdict";
  return mine
    .map((row) =>
      row.state !== "decided"
        ? "undecided"
        : row.verdict === "applied"
          ? "applied"
          : unboundClose(row)
            ? `not applied (ignored at an unbound close${row.citations > 0 ? "; the agent cited it" : ""})`
            : `not applied (${row.cause ?? "?"}${row.blindSource === null ? "" : `, ${row.blindSource}`})`,
    )
    .join(" + ");
}

/** A prune whose blind period reaches past the trial's start. */
export const prunesOverlapping = (periods: ReadonlyArray<BlindPeriod>, startedAtMs: number) =>
  periods.filter((period) => period.source === "prune" && period.throughMs >= startedAtMs);

interface Audited {
  readonly trialId: string;
  readonly startedAtMs: number;
  readonly applications: ReadonlyArray<ApplicationRow>;
  readonly blindPeriods: ReadonlyArray<BlindPeriod>;
}

/** The report's Applied lines for one harness's trials. */
export function appliedReportLines(records: ReadonlyArray<Audited>): Array<string> {
  const rows = records.flatMap((record) => record.applications);
  const bySource = new Map<string, number>();
  for (const row of rows) {
    if (row.cause !== "not_determined") continue;
    const source = row.blindSource ?? "unknown";
    bySource.set(source, (bySource.get(source) ?? 0) + 1);
  }
  const overlaps = records.flatMap((record) =>
    prunesOverlapping(record.blindPeriods, record.startedAtMs).map(
      (period) => `${record.trialId} (pruned through ${new Date(period.throughMs).toISOString()})`,
    ),
  );
  const byCause = new Map<string, number>();
  for (const row of rows) {
    if (row.verdict !== "not_applied") continue;
    byCause.set(row.cause ?? "unknown", (byCause.get(row.cause ?? "unknown") ?? 0) + 1);
  }
  // Q4 condition 6: not-applied counts by cause and read-only skips per trial, beside the rate.
  const skips = records.map(
    (record) =>
      `${record.trialId} ${record.applications.reduce((sum, row) => sum + row.readOnlySkipped, 0)}`,
  );
  return [
    `- Applied: ${rows.filter((row) => row.verdict === "applied").length} of ${rows.length} hand-offs. ${APPLIED_PROVES}`,
    `- Not applied, by cause: ${[...byCause].map(([cause, count]) => `${cause} ${count}`).join(", ") || "none"}.`,
    `- Read-only actions skipped, per trial: ${skips.join(", ") || "none"}.`,
    `- Ignored at an unbound close: ${rows.filter(unboundClose).length}, of which the agent cited ${rows.filter((row) => unboundClose(row) && row.citations > 0).length}. No binding was in effect when the window closed (no material revision, no standing immaterial verdict), so steering closed the window without reading the citation; this is not the agent ignoring the correction (Steering). Fable 22:50 UTC: these close as not determined, source unclassified, once steering records that.`,
    `- Not determined (not Applied), by blind source: ${["start", "prune", "deletion", "unclassified"].map((source) => `${source} ${bySource.get(source) ?? 0}`).join(", ")}${bySource.has("unknown") ? `, unknown ${bySource.get("unknown")}` : ""}.`,
    `- Prunes overlapping a trial: ${overlaps.length === 0 ? "none" : overlaps.join("; ")}.`,
  ];
}
