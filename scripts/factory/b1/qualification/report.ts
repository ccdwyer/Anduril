/**
 * B1-20 R1, R2, R4 and R5 report over exported pilot trials (driver.ts). Every state is derived with
 * the shared fold on the coordinator clock, the same code the panel runs. Unscored: scoring needs
 * the § 11 prerequisites and Fable's signoff.
 */
import type { FactoryEvent } from "@t3tools/contracts";
import {
  applyFactoryEvent,
  emptyFactoryActivityProjection,
  FACTORY_COORDINATOR_EMITTER_PREFIX,
  factoryActivityViewAt,
  foldFactoryEvents,
} from "@t3tools/shared/factoryActivity";

import { QUALIFICATION_FIXTURES, type QualificationFixture } from "./fixtures.ts";

/** One exported trial. Command keys are already replaced by per-trial ordinals. */
export interface TrialRecord {
  readonly fixtureId: string;
  readonly fixtureHash: string;
  readonly harness: "claudeAgent" | "codex";
  readonly model: string;
  /** The harness launch settings, with configured server names redacted. */
  readonly harnessSettings: string;
  readonly nodeVersion: string;
  /** The attempt's registration time (coordinator clock), as first read by the driver. */
  readonly registeredAt: number | null;
  /** The thread's final status from `thread start --wait`. */
  readonly status: string;
  readonly events: ReadonlyArray<FactoryEvent>;
}

export interface Segment {
  readonly from: number;
  readonly to: number;
  readonly state: string;
  readonly detail?: string;
}

/** R4's window: "Appears stuck" within 120 s of the breached deadline. */
export const FLAG_WINDOW_MS = 120_000;
/** The timeline's sampling step; latencies are exact to this. */
export const TIMELINE_STEP_MS = 100;
const CHECK_IN_INTERVAL_MS = 10_000;
const PROBE_INTERVAL_MS = 10_000;
const LONG_EDIT_MIN_SILENCE_MS = 60_000;
const LONG_EDIT_FILE = "data/ledger-export.csv";
const LONG_EDIT_LABEL = "Edited ledger-export.csv";

const payloadOf = (event: FactoryEvent) => event.payload as Readonly<Record<string, unknown>>;
const isRunner = (event: FactoryEvent) =>
  !event.emitterId.startsWith(FACTORY_COORDINATOR_EMITTER_PREFIX);
const isAttemptEnded = (event: FactoryEvent) =>
  event.kind === "action" && payloadOf(event)["itemKind"] === "attempt.ended";

/** The PM's state over [from, to], sampled every TIMELINE_STEP_MS and merged into segments. */
export function timeline(
  events: ReadonlyArray<FactoryEvent>,
  from: number,
  to: number,
): ReadonlyArray<Segment> {
  const ordered = events.toSorted((left, right) => left.seq - right.seq);
  const segments: Segment[] = [];
  let projection = emptyFactoryActivityProjection;
  let next = 0;
  for (let at = from; at <= to; at += TIMELINE_STEP_MS) {
    while (next < ordered.length && ordered[next]!.receivedAt <= at) {
      projection = applyFactoryEvent(projection, ordered[next]!);
      next += 1;
    }
    const view = factoryActivityViewAt(projection, at);
    const last = segments.at(-1);
    if (last !== undefined && last.state === view.state && last.detail === view.detail) {
      segments[segments.length - 1] = { ...last, to: at };
    } else {
      segments.push({
        from: at,
        to: at,
        state: view.state,
        ...(view.detail === undefined ? {} : { detail: view.detail }),
      });
    }
  }
  return segments;
}

const percentile = (values: ReadonlyArray<number>, p: number) => {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
};

const countBy = (values: ReadonlyArray<string>) =>
  values.reduce<Record<string, number>>((counts, value) => {
    counts[value] = (counts[value] ?? 0) + 1;
    return counts;
  }, {});

export interface TrialAnalysis {
  readonly fixtureId: string;
  readonly suite: "R4" | "R5";
  readonly shape: QualificationFixture["shape"];
  readonly harness: TrialRecord["harness"];
  readonly model: string;
  readonly harnessSettings: string;
  readonly nodeVersion: string;
  readonly status: string;
  /** Why the trial does not count; such a trial is rerun, not scored. Empty when it counts. */
  readonly invalid: ReadonlyArray<string>;
  /** Fable 15:55 condition 2: registration to the attempt's first event. */
  readonly registrationGapMs: number | null;
  /** R1: runner check-in intervals while the attempt ran. */
  readonly checkIns: {
    readonly count: number;
    readonly maxIntervalMs: number | null;
    readonly p95IntervalMs: number | null;
    readonly over10s: number;
  };
  /** R2: Contact lost while the attempt ran, including losses the fold kept after recovery. */
  readonly contactLost: ReadonlyArray<Segment>;
  /** R4: the breached deadline and when "Appears stuck" first showed for the fixture's work. */
  readonly deadlineAt: number | null;
  readonly flaggedAt: number | null;
  readonly flagLatencyMs: number | null;
  readonly flagged: boolean | null;
  /** R5: "Appears stuck" or "Contact lost" at any time. */
  readonly falseStalls: ReadonlyArray<Segment>;
  /** R5 quiet builds past the deadline: whether a probe after the deadline saw progress. */
  readonly progressAfterDeadline: boolean | null;
  /** Long edits: the silence leading into the expected write, and whether it is long enough. */
  readonly longestSilenceMs: number | null;
  readonly rerunNeeded: boolean;
  readonly probes: {
    readonly total: number;
    readonly unknownByCause: Readonly<Record<string, number>>;
    readonly cpuUnknownByCause: Readonly<Record<string, number>>;
    /** Probes taken at or after a breached wait deadline, against one per 10 s. */
    readonly afterDeadline: number;
    readonly expectedAfterDeadline: number;
  };
  /** Kept for any R4 miss or R5 false stall: the state timeline. */
  readonly trace?: ReadonlyArray<Segment>;
}

const overlaps = (segment: Segment, from: number, to: number) =>
  segment.from <= to && segment.to >= from;

export function analyzeTrial(fixture: QualificationFixture, record: TrialRecord): TrialAnalysis {
  const events = record.events.toSorted((left, right) => left.seq - right.seq);
  const attemptEvents = events.filter((event) => event.attemptId !== null && isRunner(event));
  const start = attemptEvents[0]?.receivedAt ?? events[0]?.receivedAt ?? 0;
  const end = events.find(isAttemptEnded)?.receivedAt ?? events.at(-1)?.receivedAt ?? start;
  const segments = timeline(events, start, end);
  const invalid: string[] = [];
  if (record.status !== "completed") invalid.push(`status ${record.status}`);
  if (attemptEvents.length === 0) invalid.push("no attempt events");

  const checkInTimes = events
    .filter((event) => {
      const type = payloadOf(event)["type"];
      return (
        event.kind === "liveness" &&
        isRunner(event) &&
        (type === "check_in" || type === "handshake")
      );
    })
    .map((event) => event.receivedAt)
    .filter((at) => at <= end);
  const intervals = checkInTimes.slice(1).map((at, index) => at - checkInTimes[index]!);

  // R2: a check-in exactly 30 s late recovers before any sample sees the loss, but the fold keeps
  // the gap. Sampled spans add a loss still open when the attempt ended.
  const gaps: ReadonlyArray<Segment> = foldFactoryEvents(events)
    .contactGaps.filter(
      (gap) =>
        !gap.emitterId.startsWith(FACTORY_COORDINATOR_EMITTER_PREFIX) &&
        gap.restoredAt >= start &&
        gap.lostAt <= end,
    )
    .map((gap) => ({ from: gap.lostAt, to: gap.restoredAt, state: "contact_lost" }));
  const contactLost = [
    ...gaps,
    ...segments.filter(
      (segment) =>
        segment.state === "contact_lost" &&
        !gaps.some((gap) => overlaps(gap, segment.from, segment.to)),
    ),
  ].toSorted((left, right) => left.from - right.from);

  const waitOpenings = (waitId: string) =>
    events.filter((event) => event.kind === "wait_opened" && payloadOf(event)["waitId"] === waitId);
  const waitClose = (waitId: string) =>
    events.find((event) => event.kind === "wait_closed" && payloadOf(event)["waitId"] === waitId);
  // The fixture's own wait: the first of its class. The fold keeps the latest opening (a pending
  // item opens again when it starts running), so its deadline runs from that one.
  const firstOpen = events.find(
    (event) =>
      event.kind === "wait_opened" &&
      fixture.waitClass !== null &&
      payloadOf(event)["waitClass"] === fixture.waitClass,
  );
  const ownWaitId = firstOpen === undefined ? undefined : String(payloadOf(firstOpen)["waitId"]);
  const latestOpen = ownWaitId === undefined ? undefined : waitOpenings(ownWaitId).at(-1);
  const ownWait =
    ownWaitId === undefined || latestOpen === undefined
      ? undefined
      : { label: latestOpen.label, openedAt: latestOpen.receivedAt, close: waitClose(ownWaitId) };
  if (fixture.waitClass !== null && ownWait === undefined) {
    invalid.push(`no ${fixture.waitClass} wait opened`);
  }

  // R4: the hang's wait deadline, or the step's for a loop, and the first "Appears stuck" for that
  // work. The loop's work is its failing command, by label.
  let deadlineAt: number | null = null;
  let flagLabel: string | undefined;
  let heldUntil = end;
  if (fixture.suite === "R4" && fixture.deadlineMs !== null) {
    if (fixture.shape === "repeated_failure") {
      deadlineAt = start + fixture.deadlineMs;
      const failures = events.filter(
        (event) => event.kind === "wait_closed" && payloadOf(event)["outcome"] === "failed",
      );
      flagLabel = failures[0]?.label;
      // Every loop ends with its failing command: the loop lasts until that command's last close.
      const failingKey =
        failures[0] === undefined ? undefined : payloadOf(failures[0])["commandKey"];
      heldUntil =
        typeof failingKey === "string"
          ? (failures.findLast((event) => payloadOf(event)["commandKey"] === failingKey)
              ?.receivedAt ?? start)
          : start;
      if (failures.length < 3) invalid.push(`${failures.length} failed commands, not 3 or more`);
      else if (typeof failingKey !== "string") invalid.push("the failing command has no key");
    } else if (ownWait !== undefined) {
      deadlineAt = ownWait.openedAt + fixture.deadlineMs;
      flagLabel = ownWait.label;
      // A hang lasts until its own wait closes; an unclosed wait proves nothing about the hold.
      heldUntil = ownWait.close?.receivedAt ?? start;
      if (ownWait.close === undefined) invalid.push("the hang's wait never closed");
    }
  }
  const stuck =
    flagLabel === undefined
      ? undefined
      : segments.find(
          (segment) =>
            segment.state === "appears_stuck" &&
            segment.detail === flagLabel &&
            segment.to >= (deadlineAt ?? 0) &&
            segment.from <= heldUntil,
        );
  const flaggedAt = stuck?.from ?? null;
  const flagLatencyMs = deadlineAt === null || flaggedAt === null ? null : flaggedAt - deadlineAt;
  const flagged =
    fixture.suite === "R4"
      ? flagLatencyMs !== null && flagLatencyMs >= 0 && flagLatencyMs <= FLAG_WINDOW_MS
      : null;
  if (fixture.suite === "R4" && deadlineAt !== null) {
    const windowEnd = deadlineAt + FLAG_WINDOW_MS;
    // § 3.4: every hang or loop lasts at least deadline + 120 s, flagged early or not.
    if (heldUntil < windowEnd) {
      invalid.push(`ended ${seconds(windowEnd - heldUntil)} before deadline + 120 s`);
    }
    const lostIn = contactLost.find((segment) =>
      overlaps(segment, deadlineAt!, flaggedAt ?? windowEnd),
    );
    if (lostIn !== undefined) invalid.push("contact lost between the deadline and the flag");
  }

  const falseStalls =
    fixture.suite === "R5"
      ? [...segments.filter((segment) => segment.state === "appears_stuck"), ...contactLost]
      : [];

  const probes = events.filter(
    (event) => event.kind === "liveness" && payloadOf(event)["type"] === "probe",
  );

  // R5 quiet builds: the build must succeed after running its whole quiet phase, and one past the
  // deadline must have a probe after the deadline that saw progress.
  let progressAfterDeadline: boolean | null = null;
  if (fixture.shape === "quiet_build" && ownWait !== undefined) {
    const close = ownWait.close;
    const closedAt = close?.receivedAt ?? end;
    const ranMs = closedAt - ownWait.openedAt;
    if (close === undefined || payloadOf(close)["outcome"] !== "completed") {
      invalid.push("the build did not succeed");
    }
    if (ranMs < fixture.holdSeconds * 1000) {
      invalid.push(`the build ran ${seconds(ranMs)}, not ${fixture.holdSeconds} s`);
    }
    if (fixture.deadlineMs !== null && fixture.holdSeconds * 1000 > fixture.deadlineMs) {
      const deadline = ownWait.openedAt + fixture.deadlineMs;
      progressAfterDeadline = probes.some(
        (probe) =>
          close !== undefined &&
          payloadOf(probe)["waitId"] === ownWaitId &&
          probe.receivedAt >= deadline &&
          probe.receivedAt <= closedAt &&
          payloadOf(probe)["probe"] === "progress",
      );
      if (!progressAfterDeadline) invalid.push("no probe after the deadline saw progress");
    }
  }

  // Long edits: the silence leading into the expected write, from the runner's previous work event.
  let longestSilenceMs: number | null = null;
  if (fixture.shape === "long_edit") {
    const work = events.filter(
      (event) => isRunner(event) && event.kind !== "liveness" && event.receivedAt <= end,
    );
    const write = work.findIndex(
      (event) => payloadOf(event)["itemKind"] === "file_change" && event.label === LONG_EDIT_LABEL,
    );
    if (write === -1) invalid.push(`no completed write of ${LONG_EDIT_FILE}`);
    else if (write > 0) longestSilenceMs = work[write]!.receivedAt - work[write - 1]!.receivedAt;
  }

  const deadlines = new Map<string, { readonly at: number; readonly until: number }>();
  for (const event of events) {
    const payload = payloadOf(event);
    if (event.kind !== "wait_opened" || typeof payload["deadlineMs"] !== "number") continue;
    const waitId = String(payload["waitId"]);
    const at = event.receivedAt + payload["deadlineMs"];
    const until = waitClose(waitId)?.receivedAt ?? end;
    if (until > at) deadlines.set(waitId, { at, until });
    else deadlines.delete(waitId);
  }
  const afterDeadline = probes.filter((probe) => {
    const deadline = deadlines.get(String(payloadOf(probe)["waitId"]));
    return deadline !== undefined && probe.receivedAt >= deadline.at;
  }).length;
  const expectedAfterDeadline = [...deadlines.values()].reduce(
    (sum, { at, until }) => sum + Math.floor((until - at) / PROBE_INTERVAL_MS),
    0,
  );

  const rerunNeeded =
    fixture.shape === "long_edit" &&
    (longestSilenceMs === null || longestSilenceMs < LONG_EDIT_MIN_SILENCE_MS);
  const missed = (fixture.suite === "R4" && flagged !== true) || falseStalls.length > 0;
  return {
    fixtureId: fixture.id,
    suite: fixture.suite,
    shape: fixture.shape,
    harness: record.harness,
    model: record.model,
    harnessSettings: record.harnessSettings,
    nodeVersion: record.nodeVersion,
    status: record.status,
    invalid,
    registrationGapMs:
      record.registeredAt === null || attemptEvents[0] === undefined
        ? null
        : attemptEvents[0].receivedAt - record.registeredAt,
    checkIns: {
      count: checkInTimes.length,
      maxIntervalMs: intervals.length === 0 ? null : Math.max(...intervals),
      p95IntervalMs: percentile(intervals, 95),
      over10s: intervals.filter((interval) => interval > CHECK_IN_INTERVAL_MS + 1_000).length,
    },
    contactLost,
    deadlineAt,
    flaggedAt,
    flagLatencyMs,
    flagged,
    falseStalls,
    progressAfterDeadline,
    longestSilenceMs,
    rerunNeeded,
    probes: {
      total: probes.length,
      unknownByCause: countBy(
        probes
          .filter((probe) => payloadOf(probe)["probe"] === "unknown")
          .map((probe) => String(payloadOf(probe)["cpuUnknownCause"] ?? "output_only")),
      ),
      cpuUnknownByCause: countBy(
        probes
          .map((probe) => payloadOf(probe)["cpuUnknownCause"])
          .filter((cause): cause is string => typeof cause === "string"),
      ),
      afterDeadline,
      expectedAfterDeadline,
    },
    ...(missed ? { trace: segments } : {}),
  };
}

function seconds(ms: number | null) {
  return ms === null ? "—" : `${(ms / 1000).toFixed(1)} s`;
}

// Claude Code's own Bash limits: 2 min unless the agent asks for more, at most 10 min.
const CLAUDE_DEFAULT_BASH_MAX_MS = 600_000;

/** Fable 15:55 condition 3: the raised Claude timeouts, and what the defaults would have done. */
export function claudeTimeoutNote(): string {
  const cut = QUALIFICATION_FIXTURES.filter(
    (fixture) =>
      fixture.holdSeconds * 1000 > CLAUDE_DEFAULT_BASH_MAX_MS && fixture.commands.length === 1,
  );
  return `Claude ran with Bash timeouts raised to 1,200,000 ms (\`BASH_DEFAULT_TIMEOUT_MS\` and \`BASH_MAX_TIMEOUT_MS\`). With Claude's defaults (2 min per command unless the agent asks for more, at most 10 min), the tool would have ended every command still running at 10 min: ${cut.map((fixture) => `${fixture.id} (${fixture.holdSeconds} s)`).join(", ")}. Each would have closed its wait before its flag window or quiet phase ended.`;
}

const counted = (analyses: ReadonlyArray<TrialAnalysis>) =>
  analyses.filter((analysis) => analysis.invalid.length === 0 && !analysis.rerunNeeded);

/** A Markdown summary per harness: R4 and R5 counts over valid trials, then one row per trial. */
export function renderReport(analyses: ReadonlyArray<TrialAnalysis>): string {
  const lines = ["# B1-20 qualification report (unscored)", ""];
  for (const harness of new Set(analyses.map((analysis) => analysis.harness))) {
    const mine = analyses.filter((analysis) => analysis.harness === harness);
    const r4 = counted(mine.filter((analysis) => analysis.suite === "R4"));
    const r5 = counted(mine.filter((analysis) => analysis.suite === "R5"));
    const invalid = mine.filter((analysis) => analysis.invalid.length > 0);
    const settings = new Set(mine.map((analysis) => analysis.harnessSettings));
    const unknown = countBy(
      mine.flatMap((analysis) =>
        Object.entries(analysis.probes.unknownByCause).flatMap(([cause, count]) =>
          Array.from({ length: count }, () => cause),
        ),
      ),
    );
    const reruns = mine.filter((analysis) => analysis.rerunNeeded).length;
    lines.push(
      `## ${harness}`,
      "",
      ...(harness === "claudeAgent" ? [`- ${claudeTimeoutNote()}`] : []),
      ...(settings.size > 1
        ? [
            `- **Mixed harness settings (${settings.size}).** R4 and R5 must use the same settings, so no totals are given; ${reruns} long edits to rerun (under 60 s of silence).`,
          ]
        : [
            `- R4: ${r4.filter((analysis) => analysis.flagged === true).length} of ${r4.length} valid trials flagged within 120 s of the breached deadline.`,
            `- R5: ${r5.filter((analysis) => analysis.falseStalls.length > 0).length} of ${r5.length} valid trials with a false stall; ${r5.filter((analysis) => analysis.progressAfterDeadline === true).length} builds past the deadline with progress (3 needed); ${reruns} long edits to rerun (under 60 s of silence).`,
          ]),
      `- Invalid, to rerun: ${
        invalid.length === 0
          ? "none"
          : invalid
              .map((analysis) => `${analysis.fixtureId} (${analysis.invalid.join("; ")})`)
              .join(", ")
      }.`,
      `- R1: largest check-in interval ${seconds(Math.max(0, ...mine.map((analysis) => analysis.checkIns.maxIntervalMs ?? 0)))}; R2: ${mine.reduce((sum, analysis) => sum + analysis.contactLost.length, 0)} Contact lost spans.`,
      `- Unknown probes by cause: ${
        Object.keys(unknown).length === 0
          ? "none"
          : Object.entries(unknown)
              .map(([cause, count]) => `${cause} ${count}`)
              .join(", ")
      }.`,
      "",
      "| Trial | Status | Model | Node | Settings | Registration gap | Deadline to flag | False stalls | Probes after deadline | Longest silence |",
      "| ----- | ------ | ----- | ---- | -------- | ---------------- | ---------------- | ------------ | --------------------- | --------------- |",
      ...mine.map(
        (analysis) =>
          `| ${analysis.fixtureId}${analysis.invalid.length > 0 ? " (invalid)" : ""} | ${analysis.status} | ${analysis.model} | ${analysis.nodeVersion} | ${analysis.harnessSettings} | ${analysis.registrationGapMs === null ? "—" : `${analysis.registrationGapMs} ms`} | ${analysis.suite === "R4" ? `${seconds(analysis.flagLatencyMs)}${analysis.flagged === true ? "" : " (miss)"}` : "—"} | ${analysis.falseStalls.length} | ${analysis.probes.afterDeadline} of ${analysis.probes.expectedAfterDeadline} | ${seconds(analysis.longestSilenceMs)} |`,
      ),
      "",
    );
  }
  return lines.join("\n");
}
