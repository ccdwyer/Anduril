/**
 * Fable 15:40 UTC: every report counts the sweep's automatic `target_kept_changing` re-routes per
 * harness, and names each trial that used one. Read from the commands' stored count.
 */
import type * as NodeSqlite from "node:sqlite";

export interface AutoReroute {
  readonly commandId: string;
  readonly count: number;
}

/** One pilot home holds one trial, so every command in it is the trial's. */
export const AUTO_REROUTES_SQL = `SELECT command_id AS commandId, auto_reroutes AS count
FROM factory_steering_commands WHERE auto_reroutes > 0 ORDER BY receipt_order`;

/** The trial's re-routes, or null when the count could not be read (never read as zero). */
export function readAutoReroutes(db: NodeSqlite.DatabaseSync): ReadonlyArray<AutoReroute> | null {
  try {
    return db.prepare(AUTO_REROUTES_SQL).all() as unknown as Array<AutoReroute>;
  } catch {
    return null;
  }
}

/**
 * Fable 19:13 UTC (Steering's open limit, Sol R5 L1): the sweep can spend one retry when upstream
 * reports a continuation's run ended before the factory took in its registration. The Send is
 * still routed at that attempt's first turn, so only the count is high.
 */
export const REROUTE_OVERCOUNT_NOTE =
  "- These counts can be one too high per Send: once upstream reports a continuation's run ended and before the factory takes in its registration, a sweep can spend one re-route, though the Send is still routed at that attempt's first turn (Fable 19:13 UTC).";

/**
 * One line per harness with trials, then the over-count note; a record without the count is listed
 * as not recorded.
 */
export function rerouteLines(
  records: ReadonlyArray<{
    readonly trialId: string;
    readonly harness: string;
    readonly autoReroutes?: ReadonlyArray<AutoReroute> | null;
  }>,
): Array<string> {
  const lines: Array<string> = [];
  for (const harness of ["claudeAgent", "codex"]) {
    const mine = records.filter((record) => record.harness === harness);
    if (mine.length === 0) continue;
    const read = mine.filter((record) => record.autoReroutes != null);
    const used = read
      .map((record) => ({
        trialId: record.trialId,
        count: record.autoReroutes!.reduce((sum, each) => sum + each.count, 0),
      }))
      .filter((each) => each.count > 0);
    const total = used.reduce((sum, each) => sum + each.count, 0);
    const unread = mine.length - read.length;
    lines.push(
      `- Automatic \`target_kept_changing\` re-routes, ${harness} (Fable 15:40 UTC): ${total} across ${read.length} trials${used.length === 0 ? "" : `; used by ${used.map((each) => `${each.trialId} (${each.count})`).join(", ")}`}${unread === 0 ? "" : `; not recorded for ${unread} trials`}.`,
    );
  }
  return lines.length === 0 ? lines : [...lines, REROUTE_OVERCOUNT_NOTE];
}

/** The report section every report command appends. */
export const renderRerouteReport = (records: Parameters<typeof rerouteLines>[0]) =>
  ["## Automatic re-routes (unscored driver output)", "", ...rerouteLines(records)].join("\n");
