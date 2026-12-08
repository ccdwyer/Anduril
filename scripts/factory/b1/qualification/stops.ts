/**
 * Stop settlement in a trial's home, for every report (Fable 05:14 and 05:48 UTC). Per harness:
 * Stops by how they settled, failed Stops, interrupt timing samples with misses and "end time
 * unknown" counted apart, inferred restarts, and every refused scheduled task, whether or not it
 * reached a step. Unscored driver output.
 */
import type * as NodeSqlite from "node:sqlite";

export interface StopRow {
  readonly commandId: string;
  /** `interrupt_requested`, `turn_end`, `startup`, `no_open_turn` or `no_live_run`; null while unsettled. */
  readonly settledBy: string | null;
  readonly receivedAtMs: number;
  /** Upstream's completion time for the stopped turn; null when upstream gave none. */
  readonly runEndedAtMs: number | null;
  /** When the factory saw the stopped turn end; null when it never did. */
  readonly runEndRecordedAtMs: number | null;
  /** The Stop failed at least once. */
  readonly failed: boolean;
}

export interface StopEvidence {
  readonly stops: ReadonlyArray<StopRow>;
  /** `stop.reapplied` with `inferredInFlight` (Fable 02:47 and 05:48 UTC). */
  readonly inferredRestarts: number;
  /** Every refusal the gate recorded; `mapped` once it was shown on a step (Sol H3). */
  readonly scheduleRefusals: ReadonlyArray<{ readonly reason: string; readonly mapped: boolean }>;
}

const ms = (iso: string | null) => (iso === null ? null : Date.parse(iso));

/** Everything in one trial's database; a trial home holds one trial. */
export function readStops(db: NodeSqlite.DatabaseSync): StopEvidence {
  const stops = (
    db
      .prepare(
        `SELECT command_id AS commandId, settled_by AS settledBy, received_at AS receivedAt,
           run_ended_at AS runEndedAt, run_end_recorded_at AS runEndRecordedAt, failed_at AS failedAt
         FROM factory_steering_stops ORDER BY received_at, command_id`,
      )
      .all() as Array<{
      commandId: string;
      settledBy: string | null;
      receivedAt: string;
      runEndedAt: string | null;
      runEndRecordedAt: string | null;
      failedAt: string | null;
    }>
  ).map((row) => ({
    commandId: row.commandId,
    settledBy: row.settledBy,
    receivedAtMs: Date.parse(row.receivedAt),
    runEndedAtMs: ms(row.runEndedAt),
    runEndRecordedAtMs: ms(row.runEndRecordedAt),
    failed: row.failedAt !== null,
  }));
  const inferredRestarts = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM factory_events
         WHERE json_extract(event_json, '$.kind') = 'steer'
           AND json_extract(event_json, '$.payload.type') = 'stop.reapplied'
           AND json_extract(event_json, '$.payload.inferredInFlight') = 1`,
      )
      .get() as { n: number }
  ).n;
  const scheduleRefusals = (
    db
      .prepare(
        `SELECT reason, surfaced_at IS NOT NULL AS mapped
         FROM factory_steering_schedule_refusals ORDER BY refused_at, command_id`,
      )
      .all() as Array<{ reason: string; mapped: number }>
  ).map((row) => ({ reason: row.reason, mapped: row.mapped === 1 }));
  return { stops, inferredRestarts, scheduleRefusals };
}

export type StopSample =
  | { readonly kind: "sample"; readonly ms: number }
  | { readonly kind: "miss" }
  | { readonly kind: "end_time_unknown" };

/** Register (Fable 04:05 UTC, Sol E4): an interrupt whose turn ends later than this is a miss. */
export const STOP_MISS_MS = 30_000;

/**
 * Fable 06:57 UTC condition 1: the resolution of upstream's turn end time, declared per harness,
 * never guessed from the value. Codex's `ServerNotification__Turn.completedAt` is integer Unix
 * seconds (its generated schema; the adapter only multiplies by 1000). Claude's is milliseconds.
 */
export const END_TIME_RESOLUTION_MS: Readonly<Record<string, number>> = {
  claudeAgent: 0,
  codex: 1_000,
};

export function endTimeResolutionMs(harness: string): number {
  const resolution = END_TIME_RESOLUTION_MS[harness];
  if (resolution === undefined) throw new Error(`no end-time resolution declared for ${harness}`);
  return resolution;
}

/**
 * Only an `interrupt_requested` Stop is a sample, from receipt to upstream's end (Fable 05:14).
 * No recorded end is a miss; no upstream time is "end time unknown". A coarse end is bounded by
 * one resolution later and by when the factory saw it (Fable 06:57 UTC).
 */
export function stopSample(row: StopRow, resolutionMs: number): StopSample | null {
  if (row.settledBy !== "interrupt_requested") return null;
  if (row.runEndRecordedAtMs === null) return { kind: "miss" };
  if (row.runEndedAtMs === null) return { kind: "end_time_unknown" };
  const end =
    resolutionMs === 0
      ? row.runEndedAtMs
      : Math.min(row.runEndedAtMs + resolutionMs, row.runEndRecordedAtMs);
  return { kind: "sample", ms: end - row.receivedAtMs };
}

const SETTLED_BY = [
  "interrupt_requested",
  "turn_end",
  "startup",
  "no_open_turn",
  "no_live_run",
] as const;

export function renderStopReport(
  records: ReadonlyArray<{
    readonly trialId: string;
    readonly harness: string;
    readonly stops?: StopEvidence | { readonly error: string };
  }>,
): string {
  const lines = ["## Stops (unscored driver output; Fable 05:14, 05:48 and 06:57 UTC)", ""];
  for (const harness of [...new Set(records.map((record) => record.harness))].toSorted()) {
    const mine = records.filter((record) => record.harness === harness);
    const resolution = endTimeResolutionMs(harness);
    const collected = mine.flatMap((record) =>
      record.stops === undefined || "error" in record.stops
        ? []
        : [{ trialId: record.trialId, evidence: record.stops }],
    );
    const stops = collected.flatMap((each) => each.evidence.stops);
    const samples = collected.flatMap(({ trialId, evidence }) =>
      evidence.stops.flatMap((row) => {
        const sample = stopSample(row, resolution);
        return sample === null ? [] : [{ trialId, sample }];
      }),
    );
    const times = samples
      .flatMap(({ sample }) => (sample.kind === "sample" ? [sample.ms] : []))
      .toSorted((a, b) => a - b);
    const count = (kind: StopSample["kind"]) =>
      samples.filter(({ sample }) => sample.kind === kind).length;
    // Fable 06:57 UTC condition 4: the 30 s bound is judged on the upper bound.
    const late = times.filter((time) => time > STOP_MISS_MS).length;
    // Condition 3: a sample still ending before the receipt is a clock anomaly, named by trial,
    // never a hit, and never used for the median or the max.
    const anomalies = samples.flatMap(({ trialId, sample }) =>
      sample.kind === "sample" && sample.ms < 0 ? [`${trialId} (${sample.ms} ms)`] : [],
    );
    const timed = times.filter((time) => time >= 0);
    const atMost = resolution === 0 ? "" : "at most ";
    const precision =
      resolution === 0
        ? ""
        : ` Upper bounds: upstream gives the turn's end in steps of ${resolution} ms, so each end is the earlier of that time plus ${resolution} ms and when the factory saw it (Fable 06:57 UTC). Interrupt timing on ${harness} cannot be measured below ${resolution / 1_000} s, and these figures are not as precise as a millisecond harness's.`;
    const refusals = collected.flatMap((each) => each.evidence.scheduleRefusals);
    const mapped = refusals.filter((refusal) => refusal.mapped).length;
    const settled = [...SETTLED_BY, null]
      .map((by) => `${by ?? "unsettled"} ${stops.filter((row) => row.settledBy === by).length}`)
      .join(", ");
    lines.push(
      `### ${harness}`,
      "",
      `- Stops: ${stops.length} (${settled}).`,
      `- Failed Stops: ${stops.filter((row) => row.failed).length}.`,
      `- Interrupt timing, receipt to upstream's end of the turn: ${times.length} samples${timed.length === 0 ? "" : ` (median ${atMost}${timed[Math.floor((timed.length - 1) / 2)]} ms, max ${atMost}${timed.at(-1)} ms${anomalies.length === 0 ? "" : `, of the ${timed.length} that end at or after the receipt`})`}; misses ${late + count("miss")} (over ${STOP_MISS_MS} ms ${late}, no end recorded ${count("miss")}); end time unknown ${count("end_time_unknown")} (end recorded without upstream's time; neither hit nor miss).${precision}`,
      ...(anomalies.length === 0
        ? []
        : [
            `- Clock anomalies: ${anomalies.length}, ending before the Stop's receipt; not hits (Fable 06:57 UTC): ${anomalies.join("; ")}.`,
          ]),
      `- Inferred restarts: ${collected.reduce((sum, each) => sum + each.evidence.inferredRestarts, 0)}.`,
      `- Refused scheduled tasks: ${refusals.length} (shown on a step ${mapped}, not mapped to a step ${refusals.length - mapped}).`,
    );
    const missing = mine.length - collected.length;
    if (missing > 0) {
      lines.push(
        `- Stop evidence not collected in ${missing} of ${mine.length} trials (recorded before collection, or the read failed).`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}
