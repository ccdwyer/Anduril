// oxlint-disable effecttsgo/global-date -- Host-side report text; plain JavaScript dates.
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
  /**
   * Steering's citation_seen (migration 22): the agent named the command in its window before it
   * closed. Null when steering ran no window-close check (still open, or decided by an action
   * or a blind period).
   */
  readonly citationSeen: boolean | null;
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
 * Fable 22:50 UTC: a hand-off still unbound when its window closed is not determined with blind
 * source "unclassified", never Ignored; whether the agent named it is counted apart.
 */
const unclassified = (row: ApplicationRow) =>
  row.cause === "not_determined" && row.blindSource === "unclassified";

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
          : `not applied (${row.cause ?? "?"}${row.blindSource === null ? "" : `, ${row.blindSource}`}${unclassified(row) && row.citationSeen === true ? "; the agent cited it" : ""})`,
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
    `- Unclassified (nothing bound the correction when its window closed): ${rows.filter(unclassified).length}, of which the agent cited ${rows.filter((row) => unclassified(row) && row.citationSeen === true).length}. Not determined, so neither Applied nor Ignored (Fable 22:50 UTC).`,
    `- Not determined (not Applied), by blind source: ${["start", "prune", "deletion", "unclassified"].map((source) => `${source} ${bySource.get(source) ?? 0}`).join(", ")}${bySource.has("unknown") ? `, unknown ${bySource.get("unknown")}` : ""}.`,
    `- Prunes overlapping a trial: ${overlaps.length === 0 ? "none" : overlaps.join("; ")}.`,
  ];
}
