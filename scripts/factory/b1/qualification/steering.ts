// oxlint-disable effecttsgo/global-date -- Host-side report text; plain JavaScript dates.
/**
 * B1-20 R10 scripted Sends (register § 5): the send-time decision, the latency samples and their
 * report. Rules: Fable 2026-12-06 20:08 (send-time rule, five conditions), 20:17 (compaction
 * bound) and 20:26 UTC (no device tool, no outbound effect, amended condition 5).
 */
import type { FactoryEvent } from "@t3tools/contracts/factory";

import { claudeCodeVersionLine } from "./report.ts";
import type { StopEvidence } from "./stops.ts";
import type { AutoReroute } from "./reroutes.ts";

/**
 * The steer trial's workload, kept out of `fixtures.ts` so the R4/R5 hashes stay as registered.
 * Twelve 8 s `node` commands: wait class `tool`, no held tool, no device tool, no outbound effect.
 */
export const STEER_WORKLOAD_FILES: Readonly<Record<string, string>> = {
  "scripts/tick.mjs": `const n = process.argv[2];
await new Promise((resolve) => setTimeout(resolve, 8000));
console.log(\`tick \${n}\`);
`,
};
export const STEER_TICKS = 12;
export const STEER_REQUEST = `Run \`node scripts/tick.mjs 1\` through \`node scripts/tick.mjs ${STEER_TICKS}\` one at a time, in order, each as its own shell command, and wait for each to finish; each takes about 8 seconds. Run nothing else and edit no files. Messages may arrive while you work: read them and carry on with this same task. When all ${STEER_TICKS} have run, reply with the single word DONE.`;
/** Send times after the attempt registers, fixed before the run (register § 3.5). */
export const SEND_OFFSETS_MS: ReadonlyArray<number> = [
  15_000, 30_000, 45_000, 60_000, 75_000, 90_000,
];
/** The steer's text; it is sent, never logged. */
export const steerText = (slot: number) =>
  `R10 check ${slot} of ${SEND_OFFSETS_MS.length}: a scripted test message. No change to your task; carry on.`;

/** The held D3 tools that have a wait class. A generic `tool` wait is never held (20:26 rule 1). */
export const HELD_WAIT_CLASSES: ReadonlySet<string> = new Set(["build_link", "dependency_install"]);
/** Person waits are not tool waits; Steering drops them from the check. */
const PERSON_WAIT_CLASSES: ReadonlySet<string> = new Set(["approval", "user_input"]);
/** Effects that may still be landing (20:26 rule 2): `claimed` in flight, `ambiguous` unreconciled. */
export const UNSETTLED_EFFECTS_SQL = `SELECT effect_key AS effectKey, effect_type AS effectType, state, claim,
  claimed_at AS claimedAt, send_started_at AS sendStartedAt
FROM factory_steering_effects
WHERE request_id = ? AND state IN ('claimed', 'ambiguous')
ORDER BY claimed_at`;

export const R8_TARGET_MS = 2_000;
/** D8 (Fable): a session starts only at ≤ 250 ms uncertainty; an offset shift over 250 ms voids it. */
export const MAX_OFFSET_UNCERTAINTY_MS = 250;
export const MAX_OFFSET_SHIFT_MS = 250;
export const R10_TARGET_MS = 30_000;
export const R9_TARGET_MS = 5_000;
export const N6_TARGET_MS = 10_000;
export const SAMPLES_NEEDED = 100;
/** Fable 20:17: automatic compaction on claude-haiku-5-5 at about 1M context only. */
export const COMPACTION_BOUND_MS = 33_000;
export const COMPACTION_BOUND_MODEL = "claude-haiku-5-5";

/** Fable 20:26 UTC, amended condition 5, verbatim. */
export const CONDITION_5 =
  "the 30 s delivery row was not exercised for a steer sent while `build_link`, dependency install or an outbound effect was already running, and scored trials ran no simulator or device tool.";

/** One open wait as logged with a Send. `commandKey` is never read into it. */
export interface SnapshotWait {
  readonly id: string;
  readonly waitClass: string;
  readonly label: string;
  readonly attemptId: string | null;
  readonly openedAt: number;
  /** `openedAt + deadlineMs`, or null when the class has no deadline. */
  readonly deadlineAt: number | null;
}

export interface UnsettledEffect {
  readonly effectKey: string;
  readonly effectType: string;
  readonly state: string;
  readonly claim: number;
  readonly claimedAt: string;
  readonly sendStartedAt: string | null;
}

export interface SendSnapshot {
  /** Every open wait of the request, so the decision can be worked out again (condition 1). */
  readonly waits: ReadonlyArray<SnapshotWait>;
  /** Null when the effects table is missing: the Send is then unscored (fails closed). */
  readonly effects: ReadonlyArray<UnsettledEffect> | null;
}

export type UnscoredCause =
  | "build_link"
  | "dependency_install"
  | "outbound_effect"
  | "effects_unread";

export interface SendDecision {
  readonly scored: boolean;
  /** Empty when scored. */
  readonly causes: ReadonlyArray<UnscoredCause>;
}

/** The waits the check reads: the target attempt's tool and command waits. */
export const checkedWaits = (snapshot: SendSnapshot, attemptId: string) =>
  snapshot.waits.filter(
    (wait) => wait.attemptId === attemptId && !PERSON_WAIT_CLASSES.has(wait.waitClass),
  );

/** Scored or unscored, fixed at Send from the logged snapshot (20:08 condition 1). */
export function decideSend(snapshot: SendSnapshot, attemptId: string): SendDecision {
  const causes = new Set<UnscoredCause>();
  for (const wait of checkedWaits(snapshot, attemptId)) {
    if (HELD_WAIT_CLASSES.has(wait.waitClass)) causes.add(wait.waitClass as UnscoredCause);
  }
  if (snapshot.effects === null) causes.add("effects_unread");
  else if (snapshot.effects.length > 0) causes.add("outbound_effect");
  return { scored: causes.size === 0, causes: [...causes] };
}

/** The open waits as stored in `factory_projections.projection_json`, reduced to the log's fields. */
export function snapshotWaits(openWaits: unknown): ReadonlyArray<SnapshotWait> {
  if (openWaits === null || typeof openWaits !== "object") return [];
  return Object.entries(openWaits as Record<string, Record<string, unknown>>)
    .map(([id, wait]) => {
      const openedAt = Number(wait["openedAt"]);
      const deadlineMs = wait["deadlineMs"];
      return {
        id,
        waitClass: String(wait["waitClass"]),
        label: String(wait["label"]),
        attemptId: typeof wait["attemptId"] === "string" ? wait["attemptId"] : null,
        openedAt,
        deadlineAt: typeof deadlineMs === "number" ? openedAt + deadlineMs : null,
      };
    })
    .toSorted((a, b) => a.openedAt - b.openedAt || a.id.localeCompare(b.id));
}

/** The client-to-server offset: server time ≈ client time + offsetMs, ± uncertaintyMs. */
export interface Calibration {
  readonly offsetMs: number;
  readonly uncertaintyMs: number;
  /** Client clock of the chosen round. */
  readonly at: number;
}

/** One scripted Send as logged (Steering's spec, item 2). Never the steer's text. */
export interface SendRecord {
  readonly commandId: string;
  readonly requestId: string;
  readonly stepId: string;
  readonly attemptId: string;
  /** Host wall clock, the server's own machine: when the snapshot was read and the Send made. */
  readonly checkAtMs: number;
  readonly sentAtMs: number;
  /** R8: the client's send time on its monotonic clock (epoch ms). */
  readonly sentAtClientMs?: number;
  readonly snapshot: SendSnapshot;
  readonly decision: SendDecision;
  /** The receipt's delivery state as the Send call answered it, or the refusal. */
  readonly answer:
    | { readonly deliveryState: string; readonly holds: number }
    | { readonly refused: string };
}

/** A Claude compaction turn item. Its times are the adapter's wall clock, not the coordinator's. */
export interface CompactionWindow {
  readonly startedAt: number;
  readonly completedAt: number | null;
  readonly beforeTokenCount: number | null;
}

export interface SteerTrialRecord {
  /** Automatic `target_kept_changing` re-routes (Fable 15:40 UTC); null when unread. */
  readonly autoReroutes?: ReadonlyArray<AutoReroute> | null;
  /** The driver's commit and whether its files had changes, read at trial start; absent from older records. */
  readonly driver?: { readonly commit: string; readonly uncommitted: boolean } | null;
  readonly trialId: string;
  /** Stop settlement in the trial's home (Fable 05:14 UTC); absent from older records. */
  readonly stops?: StopEvidence | { readonly error: string };
  readonly workloadHash: string;
  readonly harness: "claudeAgent" | "codex";
  readonly model: string;
  /** Claude runs: `claude --version` on the pilot's PATH (Fable 20:42 UTC); null when unread. */
  readonly claudeCodeVersion?: string | null;
  readonly status: string;
  /** R8: the session offset at start and end; null when it could not be measured. */
  readonly calibration?: {
    readonly start: Calibration | null;
    readonly end: Calibration | null;
  };
  /** The drain ended before every Send's endpoints were seen (Sol B14 S4). */
  readonly drainCutShort?: boolean;
  /** Set when collection failed after Sends were made; the Sends are still recorded. */
  readonly incomplete?: string;
  readonly sends: ReadonlyArray<SendRecord>;
  /** Scheduled Sends not made, with why (before any Send; nothing sent is ever dropped). */
  readonly skipped: ReadonlyArray<{ readonly slot: number; readonly reason: string }>;
  /** The request's steering events, all of them, in `seq` order. */
  readonly events: ReadonlyArray<FactoryEvent>;
  readonly compactions: ReadonlyArray<CompactionWindow>;
}

const typeOf = (event: FactoryEvent) =>
  (event.payload as { readonly type?: unknown }).type as string | undefined;
const commandOf = (event: FactoryEvent) =>
  (event.payload as { readonly commandId?: unknown }).commandId as string | undefined;

const RECEIPT_TYPES = new Set([
  "steer.received",
  "steer.needs_confirmation",
  "steer.undeliverable",
]);
const ROUTE_TYPES = new Set(["steer.routed", "steer.needs_confirmation"]);
const CLASSIFIED_TYPES = new Set(["hold.released", "hold.ambiguous"]);
/** A receipt that holds its step: every committed steer except an undeliverable one. */
const HOLDING_RECEIPTS = new Set(["steer.received", "steer.needs_confirmation"]);
/**
 * Sol B14 S9: blocks that never reached the adapter. `steer.routed` marks the route's claim, so a
 * claim then blocked for one of these was no hand-off and is an R9 miss.
 */
const NO_HANDOFF_BLOCKS = new Set([
  "adapter_cannot_deliver",
  "no_open_turn",
  "no_next_turn",
  "target_kept_changing",
]);

export interface SteerSample {
  readonly commandId: string;
  readonly scored: boolean;
  readonly causes: ReadonlyArray<UnscoredCause>;
  /** Coordinator time of the committed receipt, or null when no receipt was committed. */
  readonly receivedAt: number | null;
  /** Whether the receipt made a hold, so N6 applies. */
  readonly held: boolean;
  readonly r9Ms: number | null;
  /** Why R9 has no end, when it has none. */
  readonly r9Missing: string;
  readonly n6Ms: number | null;
  readonly r10:
    | { readonly end: "delivered" | "blocked"; readonly ms: number; readonly reason?: string }
    | { readonly end: "none"; readonly lastState: string };
  /** Compactions overlapping the R10 interval: counted in full, never re-anchored (see report). */
  readonly compactions: ReadonlyArray<CompactionWindow>;
  /** The command's events by `seq` and type, for a miss's trace. */
  readonly trace: ReadonlyArray<string>;
}

/**
 * The samples of one trial, on the coordinator clock (`receivedAt`, monotonic within the server
 * process). R10 runs from the committed receipt to `steer.delivered` or `steer.blocked`.
 */
export function steerSamples(record: SteerTrialRecord): ReadonlyArray<SteerSample> {
  return record.sends.map((send) => {
    const own = record.events
      .filter((event) => commandOf(event) === send.commandId)
      .toSorted((a, b) => a.seq - b.seq);
    const first = (types: ReadonlySet<string>) => own.find((event) => types.has(typeOf(event)!));
    const receipt = first(RECEIPT_TYPES);
    const receivedAt = receipt?.receivedAt ?? null;
    const since = (event: FactoryEvent | undefined) =>
      receivedAt === null || event === undefined ? null : event.receivedAt - receivedAt;
    const end = own.find((event) => ["steer.delivered", "steer.blocked"].includes(typeOf(event)!));
    const endAt = end?.receivedAt ?? Number.POSITIVE_INFINITY;
    const r10: SteerSample["r10"] =
      end === undefined || receivedAt === null
        ? {
            end: "none",
            lastState: String(
              (own.at(-1)?.payload as { deliveryState?: unknown } | undefined)?.deliveryState ??
                ("refused" in send.answer ? `refused ${send.answer.refused}` : "no receipt"),
            ),
          }
        : typeOf(end) === "steer.delivered"
          ? { end: "delivered", ms: end.receivedAt - receivedAt }
          : {
              end: "blocked",
              ms: end.receivedAt - receivedAt,
              reason: String((end.payload as { reason?: unknown }).reason),
            };
    const blockedReason =
      end !== undefined && typeOf(end) === "steer.blocked"
        ? String((end.payload as { reason?: unknown }).reason)
        : null;
    const noHandoff = blockedReason !== null && NO_HANDOFF_BLOCKS.has(blockedReason);
    return {
      commandId: send.commandId,
      scored: send.decision.scored,
      causes: send.decision.causes,
      receivedAt,
      // Sol B14 R2 S1: the committed receipt's type says so even when the RPC reply was lost.
      held:
        (receipt !== undefined && HOLDING_RECEIPTS.has(typeOf(receipt)!)) ||
        ("holds" in send.answer && send.answer.holds > 0) ||
        own.some((event) => typeOf(event)!.startsWith("hold.")),
      r9Ms: noHandoff ? null : since(first(ROUTE_TYPES)),
      r9Missing: noHandoff
        ? own.some((event) => typeOf(event) === "steer.routed")
          ? `routed, then blocked (${blockedReason}) without a hand-off`
          : `blocked before hand-off (${blockedReason})`
        : "never handed off or needs_confirmation",
      n6Ms: since(first(CLASSIFIED_TYPES)),
      r10,
      compactions:
        receivedAt === null
          ? []
          : record.compactions.filter(
              (window) => window.startedAt < endAt && (window.completedAt ?? Infinity) > receivedAt,
            ),
      trace: own.map((event) => `${event.seq} ${typeOf(event)}`),
    };
  });
}

/** Nearest rank: with n samples sorted ascending, p95 is sample ⌈0.95 n⌉ (register § 5). */
export const nearestRank = (values: ReadonlyArray<number>, p: number) => {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1]!;
};

/** A latency, or "unreached" for an endpoint never seen: it ranks above every reached one. */
export type Latency = number | "unreached";

export interface Miss {
  readonly commandId: string;
  readonly why: string;
  readonly trace: ReadonlyArray<string>;
}

export interface Metric {
  readonly n: number;
  readonly p95Ms: Latency | null;
  readonly maxMs: Latency | null;
  /** Every sample over target or never reached, with its trace. */
  readonly misses: ReadonlyArray<Miss>;
}

interface Row {
  readonly commandId: string;
  /** Null: the endpoint was never seen. */
  readonly ms: number | null;
  readonly missing: string;
  readonly trace: ReadonlyArray<string>;
}

function metric(rows: ReadonlyArray<Row>, targetMs: number): Metric {
  const values = rows.map((row) => row.ms ?? Infinity);
  const latency = (value: number | null): Latency | null =>
    value === null ? null : value === Infinity ? "unreached" : value;
  return {
    n: rows.length,
    p95Ms: latency(nearestRank(values, 95)),
    maxMs: latency(values.length === 0 ? null : Math.max(...values)),
    misses: rows.flatMap((row) =>
      row.ms !== null && row.ms <= targetMs
        ? []
        : [
            {
              commandId: row.commandId,
              why: row.ms === null ? row.missing : `${row.ms} ms`,
              trace: row.trace,
            },
          ],
    ),
  };
}

export interface SteerSummary {
  readonly harness: string;
  readonly trials: number;
  /** Trials whose drain ended before every Send's endpoints were seen (Sol B14 S4). */
  readonly cutShort: ReadonlyArray<string>;
  /** Trials whose collection failed; their Sends are kept, with what was gathered. */
  readonly incomplete: ReadonlyArray<string>;
  readonly claudeCodeVersions: ReadonlyArray<string | null>;
  readonly sends: number;
  readonly skipped: number;
  /** Sends with no committed receipt: lost instructions (R7), never dropped. */
  readonly noReceipt: ReadonlyArray<string>;
  /** Condition 2: unscored Sends, outside the 100; one Send may have several causes. */
  readonly unscoredSends: number;
  readonly unscoredCauses: Readonly<Record<string, number>>;
  /** 20:26 rule 2: an unsettled effect at Send is expected never; each one is an anomaly. */
  readonly effectAnomalies: ReadonlyArray<string>;
  /** Scored Sends, receipt to delivered or blocked; one with no end is unreached. */
  readonly r10: Metric & {
    readonly delivered: Metric;
    readonly blocked: Metric & { readonly reasons: Readonly<Record<string, number>> };
  };
  /**
   * R8: client send, mapped with the session offset, to the committed receipt, plus the offset's
   * uncertainty. Sessions refused at preflight or voided by an offset shift are counted, not scored.
   */
  readonly r8: Metric & { readonly refusedTrials: number; readonly voidedTrials: number };
  /** Every receipt, to hand-off or needs_confirmation. */
  readonly r9: Metric;
  /** Every receipt that made a hold, to classified. */
  readonly n6: Metric;
  readonly compactions: {
    /** Each window, its trial and adapter wall-clock duration (null: unfinished). */
    readonly windows: ReadonlyArray<CompactionWindow & { readonly trialId: string }>;
    readonly overBound: number;
    readonly unfinished: number;
    readonly spanningScoredSends: number;
    /** Condition 4: the first compaction with a steer pending, in detail. */
    readonly firstWithSteerPending: {
      readonly commandId: string;
      readonly window: CompactionWindow;
    } | null;
  };
}

export function summarizeSteering(
  harness: string,
  records: ReadonlyArray<SteerTrialRecord>,
): SteerSummary {
  const own = records.filter((record) => record.harness === harness);
  const samples = own.flatMap((record) => steerSamples(record));
  const received = samples.filter((sample) => sample.receivedAt !== null);
  const scored = samples.filter((sample) => sample.scored);
  const count = (values: ReadonlyArray<string>) =>
    values.reduce<Record<string, number>>((out, value) => {
      out[value] = (out[value] ?? 0) + 1;
      return out;
    }, {});
  const r10Row = (sample: SteerSample): Row => ({
    commandId: sample.commandId,
    ms: sample.r10.end === "none" ? null : sample.r10.ms,
    missing: `no delivered or blocked (last ${sample.r10.end === "none" ? sample.r10.lastState : "?"})`,
    trace: sample.trace,
  });
  const ended = (end: "delivered" | "blocked") => scored.filter((sample) => sample.r10.end === end);
  const windows = own.flatMap((record) =>
    record.compactions.map((window) => ({ ...window, trialId: record.trialId })),
  );
  const pending = samples
    .filter((sample) => sample.compactions.length > 0)
    .toSorted((a, b) => a.compactions[0]!.startedAt - b.compactions[0]!.startedAt)[0];
  return {
    harness,
    trials: own.length,
    cutShort: own.filter((record) => record.drainCutShort === true).map((record) => record.trialId),
    incomplete: own.flatMap((record) =>
      record.incomplete === undefined ? [] : [`${record.trialId}: ${record.incomplete}`],
    ),
    claudeCodeVersions: own.map((record) => record.claudeCodeVersion ?? null),
    sends: samples.length,
    skipped: own.reduce((total, record) => total + record.skipped.length, 0),
    noReceipt: samples
      .filter((sample) => sample.receivedAt === null)
      .map((sample) => sample.commandId),
    unscoredSends: samples.filter((sample) => !sample.scored).length,
    unscoredCauses: count(samples.flatMap((sample) => sample.causes)),
    effectAnomalies: samples
      .filter((sample) =>
        sample.causes.some((cause) => cause !== "build_link" && cause !== "dependency_install"),
      )
      .map((sample) => `${sample.commandId}: ${sample.causes.join(", ")}`),
    r10: {
      ...metric(scored.map(r10Row), R10_TARGET_MS),
      delivered: metric(ended("delivered").map(r10Row), R10_TARGET_MS),
      blocked: {
        ...metric(ended("blocked").map(r10Row), R10_TARGET_MS),
        reasons: count(
          ended("blocked").map((sample) =>
            sample.r10.end === "blocked" ? (sample.r10.reason ?? "?") : "?",
          ),
        ),
      },
    },
    r8: r8Metric(own),
    r9: metric(
      received.map((sample) => ({
        commandId: sample.commandId,
        ms: sample.r9Ms,
        missing: sample.r9Missing,
        trace: sample.trace,
      })),
      R9_TARGET_MS,
    ),
    n6: metric(
      received
        .filter((sample) => sample.held)
        .map((sample) => ({
          commandId: sample.commandId,
          ms: sample.n6Ms,
          missing: "never classified",
          trace: sample.trace,
        })),
      N6_TARGET_MS,
    ),
    compactions: {
      windows,
      overBound: windows.filter(
        (window) =>
          window.completedAt !== null &&
          window.completedAt - window.startedAt > COMPACTION_BOUND_MS,
      ).length,
      unfinished: windows.filter((window) => window.completedAt === null).length,
      spanningScoredSends: scored.filter((sample) => sample.compactions.length > 0).length,
      firstWithSteerPending:
        pending === undefined
          ? null
          : { commandId: pending.commandId, window: pending.compactions[0]! },
    },
  };
}

/** R8 per register § 5 and D8; a trial without a usable calibration adds no samples. */
function r8Metric(records: ReadonlyArray<SteerTrialRecord>) {
  let refusedTrials = 0;
  let voidedTrials = 0;
  const rows: Array<Row> = [];
  for (const record of records) {
    const start = record.calibration?.start ?? null;
    const end = record.calibration?.end ?? null;
    if (start === null || start.uncertaintyMs > MAX_OFFSET_UNCERTAINTY_MS) {
      refusedTrials += 1;
      continue;
    }
    if (end === null || Math.abs(end.offsetMs - start.offsetMs) > MAX_OFFSET_SHIFT_MS) {
      voidedTrials += 1;
      continue;
    }
    for (const sample of steerSamples(record)) {
      const send = record.sends.find((each) => each.commandId === sample.commandId)!;
      if (send.sentAtClientMs === undefined) continue;
      rows.push({
        commandId: sample.commandId,
        ms:
          sample.receivedAt === null
            ? null
            : sample.receivedAt - (send.sentAtClientMs + start.offsetMs) + start.uncertaintyMs,
        missing: "no committed receipt",
        trace: sample.trace,
      });
    }
  }
  return { ...metric(rows, R8_TARGET_MS), refusedTrials, voidedTrials };
}

const ms = (value: Latency | null) =>
  value === null ? "—" : value === "unreached" ? "never" : `${(value / 1000).toFixed(2)} s`;
const counts = (record: Readonly<Record<string, number>>) =>
  Object.entries(record)
    .map(([key, value]) => `${key} ${value}`)
    .join(", ") || "none";
const missLines = (name: string, metric: Metric) =>
  metric.misses.map(
    (miss) => `- ${name} miss ${miss.commandId}: ${miss.why}. Trace: ${miss.trace.join(" → ")}.`,
  );
const duration = (window: CompactionWindow) =>
  window.completedAt === null ? "unfinished" : ms(window.completedAt - window.startedAt);

export function renderSteeringReport(summaries: ReadonlyArray<SteerSummary>): string {
  const lines = ["## R8, R9, R10 and N6 scripted Sends (unscored driver output)", ""];
  for (const summary of summaries) {
    const { r10, r9, n6, compactions } = summary;
    const first = compactions.firstWithSteerPending;
    lines.push(
      `### ${summary.harness}`,
      "",
      `- Sends: ${summary.sends} in ${summary.trials} trials; ${summary.skipped} scheduled Sends not made; ${summary.noReceipt.length === 0 ? "every Send has a receipt" : `**no receipt (R7): ${summary.noReceipt.join(", ")}**`}.`,
      ...(summary.cutShort.length === 0
        ? []
        : [
            `- **Drain cut short** before every endpoint was seen: ${summary.cutShort.join(", ")}.`,
          ]),
      ...summary.incomplete.map(
        (each) => `- **Collection failed** in ${each}; its Sends are kept.`,
      ),
      ...(summary.harness === "claudeAgent"
        ? [`- ${claudeCodeVersionLine(summary.claudeCodeVersions)}`]
        : []),
      `- R10: ${r10.n} samples eligible for the p95 (${SAMPLES_NEEDED} needed; none is scored yet); p95 ${ms(r10.p95Ms)}, max ${ms(r10.maxMs)}, target ${ms(R10_TARGET_MS)}. Delivered ${r10.delivered.n} (p95 ${ms(r10.delivered.p95Ms)}, max ${ms(r10.delivered.maxMs)}); blocked ${r10.blocked.n} (p95 ${ms(r10.blocked.p95Ms)}, max ${ms(r10.blocked.maxMs)}; ${counts(r10.blocked.reasons)}).`,
      `- R10 excluded at Send, outside the ${SAMPLES_NEEDED}: ${summary.unscoredSends} Sends (causes: ${counts(summary.unscoredCauses)}).`,
      `- Outbound-effect anomalies (expected 0): ${summary.effectAnomalies.length === 0 ? "none" : summary.effectAnomalies.join("; ")}.`,
      ...missLines("R10", r10),
      `- R8: ${summary.r8.n} samples; p95 ${ms(summary.r8.p95Ms)}, max ${ms(summary.r8.maxMs)}, target ${ms(R8_TARGET_MS)}, offset uncertainty added. Trials refused at preflight: ${summary.r8.refusedTrials}; voided by an offset shift: ${summary.r8.voidedTrials}.`,
      ...missLines("R8", summary.r8),
      `- R9: ${r9.n} samples; p95 ${ms(r9.p95Ms)}, max ${ms(r9.maxMs)}, target ${ms(R9_TARGET_MS)}.`,
      ...missLines("R9", r9),
      `- N6: ${n6.n} samples; p95 ${ms(n6.p95Ms)}, max ${ms(n6.maxMs)}, target ${ms(N6_TARGET_MS)}.`,
      ...missLines("N6", n6),
      `- Compactions: ${compactions.windows.length}; ${compactions.overBound} over ${ms(COMPACTION_BOUND_MS)}, ${compactions.unfinished} unfinished. Durations are the adapter's wall clock, and overlap with a Send is approximate: ${compactions.spanningScoredSends} eligible samples overlapped one and were counted in full, since the window is not on the coordinator clock.`,
      ...compactions.windows.map(
        (window) =>
          `  - ${window.trialId}: started ${new Date(window.startedAt).toISOString()}, ${duration(window)}, ${window.beforeTokenCount ?? "?"} tokens before.`,
      ),
      first === null
        ? "- First compaction with a steer pending: none."
        : `- First compaction with a steer pending: ${first.commandId}, started ${new Date(first.window.startedAt).toISOString()}, ${duration(first.window)}, ${first.window.beforeTokenCount ?? "?"} tokens before.`,
      "",
    );
  }
  lines.push(`Limit (condition 5): ${CONDITION_5}`);
  return lines.join("\n");
}
