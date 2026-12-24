/**
 * B1-20 R1, R2, R4 and R5 report over exported pilot trials (driver.ts). Every state is derived with
 * the shared fold on the coordinator clock, the same code the panel runs. Unscored: scoring needs
 * the § 11 prerequisites and Fable's signoff.
 */
import type { FactoryActivityProjection, FactoryEvent } from "@t3tools/contracts/factory";
import {
  applyFactoryEvent,
  emptyFactoryActivityProjection,
  FACTORY_COORDINATOR_EMITTER_PREFIX,
  factoryActivityViewAt,
  foldFactoryEvents,
} from "@t3tools/shared/factoryActivity";

import type { DisplayRecord } from "./display.ts";
import {
  type EditFileCheck,
  type FileChangeEvidence,
  LONG_EDIT_BANDS,
  LONG_EDIT_FILE,
  type QualificationFixture,
  qualificationFixtures,
} from "./fixtures.ts";
import type { StopEvidence } from "./stops.ts";
import type { AutoReroute } from "./reroutes.ts";

/** One exported trial. Command keys are already replaced by per-trial ordinals. */
export interface TrialRecord {
  /** Unique trial id derived from the record filename when read from disk (Sol S2). */
  readonly trialId?: string;
  /** Automatic `target_kept_changing` re-routes (Fable 15:40 UTC); null when unread. */
  readonly autoReroutes?: ReadonlyArray<AutoReroute> | null;
  /** The driver's commit and whether its files had changes, read at trial start; absent from older records. */
  readonly driver?: { readonly commit: string; readonly uncommitted: boolean } | null;
  readonly fixtureId: string;
  /** Stop settlement in the trial's home (Fable 05:14 UTC); absent from older records. */
  readonly stops?: StopEvidence | { readonly error: string };
  readonly fixtureHash: string;
  readonly harness: "claudeAgent" | "codex";
  readonly model: string;
  /** The harness launch settings, with configured server names redacted. */
  readonly harnessSettings: string;
  readonly nodeVersion: string;
  /** Claude runs: `claude --version` on the pilot's PATH (Fable 20:42 UTC); null when unread. */
  readonly claudeCodeVersion?: string | null;
  /** The attempt's registration time (coordinator clock), as first read by the driver. */
  readonly registeredAt: number | null;
  /** The thread's final status from `thread start --wait`. */
  readonly status: string;
  readonly events: ReadonlyArray<FactoryEvent>;
  /** R3: the panel's paints in a browser, when the run asked for them. */
  readonly display?: DisplayRecord | { readonly error: string };
  /** Long edits: the written file as checked before cleanup (Fable, 17:47 UTC). */
  readonly editFile?:
    | (EditFileCheck & {
        readonly sha256: string;
        /** The file's last modification, on the host clock the coordinator also reads. */
        readonly mtimeMs: number;
      })
    | { readonly missing: true };
  /**
   * Long edits: each command, by the wait it opened, as its length and the number of the file's
   * lines it carries verbatim. Never the command's text.
   */
  readonly commands?: Readonly<
    Record<string, { readonly length: number; readonly carriedLines: number }>
  >;
  /** Long edits: each completed file change to the file, in order (Fable 18:23 rule (3)). */
  readonly fileChanges?: ReadonlyArray<FileChangeEvidence>;
  /** Steering's detection in the trial's home (Fable 16:53, 17:17, 17:24 UTC); null: no scan. */
  readonly steering?: SteeringChecks | null;
}

export interface SteeringChecks {
  /** The trial's upstream event sequences, first and last. */
  readonly trialSequences: { readonly first: number; readonly last: number } | null;
  /** The last upstream sequence the unheld-Send scan had read when the driver looked. */
  readonly scannedThrough: number | null;
  readonly scanCovered: boolean;
  readonly unheldSends: ReadonlyArray<{ readonly requestId: string; readonly sequence: number }>;
  readonly unrecordedAgentMessages: number;
  /** Periods detection could not see, by exact sequence range (after, through]. */
  readonly gaps: ReadonlyArray<{
    readonly cause: string;
    readonly requestId: string | null;
    readonly afterSequence: number;
    readonly throughSequence: number;
  }>;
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
const BUILD_SLACK_MS = 1_000;
const LONG_EDIT_LABEL = `Edited ${LONG_EDIT_FILE.split("/").at(-1)}`;
/**
 * Fable 17:47 condition 4: a command that writes the file carries it. Its length is close to the
 * file's, and it holds nearly every line of the file verbatim (Sol S2).
 */
const WRITE_COMMAND_MIN_RATIO = 0.9;
const WRITE_COMMAND_MAX_RATIO = 1.5;
/** Fable 18:23 rule (3): the write, command or file change, holds this share of the file's lines. */
const WRITE_MIN_CARRIED = 0.9;
/** The file's last write must fall while the command ran, within this much clock slack. */
const WRITE_COMMAND_MTIME_SLACK_MS = 1_000;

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
  readonly trialId: string | null;
  readonly fixtureId: string;
  readonly suite: "R4" | "R5";
  readonly shape: QualificationFixture["shape"];
  readonly harness: TrialRecord["harness"];
  readonly model: string;
  readonly harnessSettings: string;
  readonly nodeVersion: string;
  readonly claudeCodeVersion: string | null;
  readonly status: string;
  /** Why the trial does not count; such a trial is rerun, not scored. Empty when it counts. */
  readonly invalid: ReadonlyArray<string>;
  /** Fable 15:55 condition 2: registration to the attempt's first event. */
  readonly registrationGapMs: number | null;
  /** Total trial duration across attempts on the coordinator clock; null when boundaries are missing. */
  readonly durationMs: number | null;
  /** Whether `durationMs` is bounded by a final `attempt.ended`, an observed lower bound, or unknown. */
  readonly durationKind: "complete" | "lower_bound" | "unknown";
  /** Runner liveness handshake events observed across the trial's attempts (Fable 2026-12-08 06:15 UTC). */
  readonly handshakes: number;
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
  /** Long edits: how the file was written, when a write counted. */
  readonly writtenBy: "file_change" | "command" | null;
  readonly rerunNeeded: boolean;
  readonly probes: {
    readonly total: number;
    readonly unknownByCause: Readonly<Record<string, number>>;
    readonly cpuUnknownByCause: Readonly<Record<string, number>>;
    /** Probes taken at or after a breached wait deadline, against one per 10 s. */
    readonly afterDeadline: number;
    readonly expectedAfterDeadline: number;
  };
  /** R3, when the trial ran with the panel open. */
  readonly display: DisplayAnalysis | null;
  /** Steering's detection for this trial: what it found, and the gaps that void it. */
  readonly steering: {
    readonly unheldSends: number;
    readonly unrecordedAgentMessages: number;
    /** Every gap detection recorded in the trial's home, whether or not it voids the trial. */
    readonly gaps: number;
    readonly overlappingGaps: number;
  } | null;
  /** Kept for any R4 miss or R5 false stall: the state timeline. */
  readonly trace?: ReadonlyArray<Segment>;
}

const overlaps = (segment: Segment, from: number, to: number) =>
  segment.from <= to && segment.to >= from;

/** Fable 17:47 condition 3: a missing, short or malformed file invalidates the trial. */
function editFileProblems(
  fixture: QualificationFixture,
  file: TrialRecord["editFile"],
): ReadonlyArray<string> {
  if (file === undefined) return ["the written file was not checked"];
  if ("missing" in file) return [`${LONG_EDIT_FILE} is missing`];
  return [
    ...(file.lines === fixture.editLines ? [] : [`${file.lines} lines, not ${fixture.editLines}`]),
    ...(file.misnumbered === 0 ? [] : [`${file.misnumbered} lines misnumbered`]),
    ...(file.malformed === 0 ? [] : [`${file.malformed} lines malformed`]),
    ...(file.duplicates === 0 ? [] : [`${file.duplicates} repeated sentences`]),
  ];
}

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
  const trialRequestId =
    attemptEvents[0]?.requestId ??
    events.find((event) => event.requestId !== null)?.requestId ??
    null;
  const trialEvents =
    trialRequestId === null ? events : events.filter((event) => event.requestId === trialRequestId);
  const trialStartEvent = trialEvents.find((event) => !isAttemptEnded(event));
  const trialStart = trialStartEvent?.receivedAt ?? null;
  const lastTrialEventAt = trialEvents.at(-1)?.receivedAt ?? null;
  const lastTerminalEnd = trialEvents.filter(isAttemptEnded).at(-1)?.receivedAt ?? null;
  const durationKind: TrialAnalysis["durationKind"] =
    trialStart === null || lastTrialEventAt === null
      ? "unknown"
      : lastTerminalEnd !== null && lastTerminalEnd >= lastTrialEventAt
        ? "complete"
        : "lower_bound";
  const durationMs =
    durationKind === "unknown"
      ? null
      : durationKind === "complete"
        ? Math.max(0, lastTerminalEnd! - trialStart!)
        : Math.max(0, lastTrialEventAt! - trialStart!);
  const handshakes = trialEvents.filter(
    (event) =>
      event.kind === "liveness" && isRunner(event) && payloadOf(event)["type"] === "handshake",
  ).length;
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
    // Fable 17:47 rule 4(1): validity never looks at whether or when the flag showed.
    const lostIn = contactLost.find((segment) => overlaps(segment, deadlineAt!, windowEnd));
    if (lostIn !== undefined)
      invalid.push("contact lost between the deadline and deadline + 120 s");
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
    // The wait opens a moment after the build's own timer starts, so a full build can read short.
    if (ranMs < fixture.holdSeconds * 1000 - BUILD_SLACK_MS) {
      invalid.push(`the build ran ${seconds(ranMs)} of its ${fixture.holdSeconds} s`);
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
  let writtenBy: TrialAnalysis["writtenBy"] = null;
  if (fixture.shape === "long_edit") {
    const work = events.filter(
      (event) => isRunner(event) && event.kind !== "liveness" && event.receivedAt <= end,
    );
    const isWait = (event: FactoryEvent) =>
      event.kind === "wait_opened" && event.attemptId !== null;
    const waitIdOf = (event: FactoryEvent) => String(payloadOf(event)["waitId"]);
    const isCommand = (event: FactoryEvent) =>
      isWait(event) && typeof payloadOf(event)["commandKey"] === "string";
    const file =
      record.editFile !== undefined && !("missing" in record.editFile)
        ? record.editFile
        : undefined;
    // Fable 18:23 rule (3): the write itself carries the file. A command before the silence that
    // ended before it opened does not matter.
    const carries = (lines: number) =>
      file !== undefined && file.lines > 0 && lines >= file.lines * WRITE_MIN_CARRIED;
    let write = work.findIndex(
      (event) => payloadOf(event)["itemKind"] === "file_change" && event.label === LONG_EDIT_LABEL,
    );
    if (write !== -1) {
      writtenBy = "file_change";
      // The first such event is the first completed file change to the file the driver recorded.
      const change = record.fileChanges?.[0];
      if (change === undefined || file === undefined) {
        invalid.push("the file change's added lines could not be compared with the file");
      } else if (
        !carries(change.carriedLines) &&
        // Sol B7 S1: the server keeps 32 KiB of the diff. A diff that creates the file with its
        // exact line count, whose kept lines are all the file's, wrote the file in full.
        !(change.createdLines === file.lines && change.foreignLines === 0)
      ) {
        invalid.push(
          `the file change does not carry the file (${change.carriedLines} of its ${file.lines} lines)`,
        );
      } else if (
        // Sol B7 S1: the verified file is the one this change wrote. It was last modified within
        // the silence, by the change's completion, so nothing after it (a command, another
        // change) rewrote it, nor a part the stored diff no longer shows.
        file.mtimeMs < (work[write - 1]?.receivedAt ?? -Infinity) - WRITE_COMMAND_MTIME_SLACK_MS ||
        file.mtimeMs > work[write]!.receivedAt + WRITE_COMMAND_MTIME_SLACK_MS
      ) {
        invalid.push("the file was not last written by the file change");
      } else if (
        // Sol B7 S1: nor by a command that began after this change, as close to the last
        // modification as the clock slack allows.
        work
          .slice(write + 1)
          .some(
            (event) =>
              isCommand(event) && event.receivedAt <= file.mtimeMs + WRITE_COMMAND_MTIME_SLACK_MS,
          )
      ) {
        invalid.push("another command ran when the file was last written");
      } else if (
        // Sol B7 S1: another change to the file is known only when it completes, so it could have
        // written the file at any time. The driver records every change that touched the file,
        // whatever its label.
        (record.fileChanges?.length ?? 0) > 1 ||
        work
          .slice(write + 1)
          .some(
            (event) =>
              payloadOf(event)["itemKind"] === "file_change" && event.label === LONG_EDIT_LABEL,
          )
      ) {
        invalid.push("another file change touched the file");
      }
    } else {
      // Fable 17:47 option (a): a single command may write the file if it carries the content
      // itself and completes. Of the completed commands that hold the file's lines, the write is
      // the one that ran when the file was last written, else the first (Sol B7 S3).
      const ranAtWrite = (event: FactoryEvent) => {
        const closed = waitClose(waitIdOf(event));
        return (
          file !== undefined &&
          closed !== undefined &&
          file.mtimeMs >= event.receivedAt - WRITE_COMMAND_MTIME_SLACK_MS &&
          file.mtimeMs <= closed.receivedAt + WRITE_COMMAND_MTIME_SLACK_MS
        );
      };
      const completed = (event: FactoryEvent) => {
        const closed = waitClose(waitIdOf(event));
        return closed !== undefined && payloadOf(closed)["outcome"] === "completed";
      };
      const candidates = work
        .map((event, index) => ({ event, index }))
        .filter(
          ({ event }) =>
            isCommand(event) &&
            carries(record.commands?.[waitIdOf(event)]?.carriedLines ?? 0) &&
            completed(event),
        );
      write = (candidates.find(({ event }) => ranAtWrite(event)) ?? candidates[0])?.index ?? -1;
      const opened = work[write];
      if (opened !== undefined && file !== undefined) {
        const waitId = waitIdOf(opened);
        const length = record.commands?.[waitId]?.length;
        if (length === undefined || file.chars === 0) {
          invalid.push("the write command's length could not be compared with the file");
        } else if (
          length < file.chars * WRITE_COMMAND_MIN_RATIO ||
          length > file.chars * WRITE_COMMAND_MAX_RATIO
        ) {
          invalid.push(
            `the write command does not carry the file (${length} characters for ${file.chars})`,
          );
        } else if (!ranAtWrite(opened)) {
          // Sol S2: the file was last written while this command ran, not by a later one.
          invalid.push("the file was not last written while the write command ran");
        } else if (
          // Sol B7 S2: nor while another command ran, which could have written it instead. A
          // command that ended before the silence cannot.
          work.some((event) => {
            if (!isCommand(event) || waitIdOf(event) === waitId) return false;
            const closedAt = waitClose(waitIdOf(event))?.receivedAt ?? Infinity;
            return (
              event.receivedAt <= file.mtimeMs + WRITE_COMMAND_MTIME_SLACK_MS &&
              closedAt >= file.mtimeMs - WRITE_COMMAND_MTIME_SLACK_MS
            );
          })
        ) {
          invalid.push("another command ran when the file was last written");
        }
        writtenBy = "command";
      }
    }
    // Fable 18:23 rule (2): nothing happens inside the silence. Its events are consecutive, so only
    // a command or tool opened before it and still open could; the write's own wait is the write.
    const before = work[write - 1];
    const writeWait = writtenBy === "command" ? waitIdOf(work[write]!) : undefined;
    if (
      before !== undefined &&
      work
        .slice(0, write)
        .some(
          (event) =>
            isWait(event) &&
            waitIdOf(event) !== writeWait &&
            (waitClose(waitIdOf(event))?.receivedAt ?? Infinity) > before.receivedAt,
        )
    ) {
      invalid.push("a command or tool was still running during the silence");
    }
    if (write === -1) invalid.push(`no completed write of ${LONG_EDIT_FILE}`);
    else if (write > 0) longestSilenceMs = work[write]!.receivedAt - work[write - 1]!.receivedAt;
    invalid.push(...editFileProblems(fixture, record.editFile));
  }

  // Fable 16:53: an unheld Send voids the trial. Fable 17:17 and 17:24: so does a gap, by exact
  // sequence range, that is the trial's request's or has no request. A scan that had not read
  // through the trial saw none of it, so it voids the trial too.
  let steering: TrialAnalysis["steering"] = null;
  const checks = record.steering;
  if (checks === undefined || checks === null) {
    invalid.push("steering's unheld-Send detection was not recorded");
  } else {
    const requestId = attemptEvents[0]?.requestId;
    const range = checks.trialSequences;
    const mine = (id: string | null) => id === null || id === requestId;
    // Sol B6 S5: only Sends inside the trial's range; the scan may have read past its end.
    const unheld =
      range === null
        ? 0
        : checks.unheldSends.filter(
            (send) =>
              mine(send.requestId) && send.sequence >= range.first && send.sequence <= range.last,
          ).length;
    const overlapping =
      range === null
        ? 0
        : checks.gaps.filter(
            (gap) =>
              mine(gap.requestId) &&
              gap.afterSequence < range.last &&
              gap.throughSequence >= range.first,
          ).length;
    steering = {
      unheldSends: unheld,
      unrecordedAgentMessages: checks.unrecordedAgentMessages,
      gaps: checks.gaps.length,
      overlappingGaps: overlapping,
    };
    if (!checks.scanCovered) invalid.push("the unheld-Send scan had not read through the trial");
    if (unheld > 0) invalid.push(`${unheld} unheld Sends`);
    if (overlapping > 0) invalid.push(`${overlapping} detection gaps overlap the trial`);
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
    trialId: record.trialId ?? null,
    fixtureId: fixture.id,
    suite: fixture.suite,
    shape: fixture.shape,
    harness: record.harness,
    model: record.model,
    harnessSettings: record.harnessSettings,
    nodeVersion: record.nodeVersion,
    claudeCodeVersion: record.claudeCodeVersion ?? null,
    status: record.status,
    invalid,
    registrationGapMs:
      record.registeredAt === null || attemptEvents[0] === undefined
        ? null
        : attemptEvents[0].receivedAt - record.registeredAt,
    durationMs,
    durationKind,
    handshakes,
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
    writtenBy,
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
    display: analyzeDisplay(record),
    steering,
    ...(missed ? { trace: segments } : {}),
  };
}

/** D8: an end offset more than this from the start offset voids the session. */
export const MAX_OFFSET_SHIFT_MS = 250;

export interface DisplayAnalysis {
  readonly status: "ok" | "void" | "refused" | "failed";
  readonly detail?: string;
  readonly setting?: string;
  readonly refusedPreflights: number;
  readonly offsetShiftMs: number | null;
  /** Added to every sample: the larger of the start and end uncertainties. */
  readonly uncertaintyMs: number | null;
  /** Meaningful events outside the session window, excluded by time alone. */
  readonly excluded: number;
  /** One per meaningful event in the window: its latency, or null for a miss. */
  readonly samples: ReadonlyArray<{
    readonly seq: number;
    readonly label: string;
    /** Coordinator clock. */
    readonly receivedAt: number;
    readonly latencyMs: number | null;
  }>;
  /** Kept when the session has a miss: every paint, on the coordinator clock. */
  readonly paintTrace?: ReadonlyArray<{ readonly seq: number; readonly at: number }>;
}

/**
 * What the panel shows at `at`, minus time-only fields (ages, waits). The last action counts by
 * identity, so a repeat of the same label is a change. Recent activity's rows are collapsed by
 * default; only the control's appearance shows.
 */
const shown = (projection: FactoryActivityProjection, at: number) => {
  const view = factoryActivityViewAt(projection, at);
  return JSON.stringify([
    projection.lastUseful,
    view.state,
    view.detail,
    view.lastAction,
    view.controlMode,
    view.corrections?.map((correction) => [
      correction.commandId,
      correction.phase,
      correction.label,
    ]),
    // The collapsed Recent activity control appears with the first entry.
    projection.recentActions.length > 0,
  ]);
};

/**
 * R3 per session (Fable 16:59). The sample set is fixed from the events alone: each event that
 * changes what the panel shows, received inside the session window. Each sample ends at the first
 * paint whose rendered sequence reaches the event's, mapped to the coordinator clock with the
 * start offset and charged the uncertainty; an event never painted is a miss.
 */
export function analyzeDisplay(record: TrialRecord): DisplayAnalysis | null {
  const display = record.display;
  if (display === undefined) return null;
  const empty = {
    refusedPreflights: 0,
    offsetShiftMs: null,
    uncertaintyMs: null,
    excluded: 0,
    samples: [],
  };
  if ("error" in display) return { ...empty, status: "failed", detail: display.error };
  const base = { ...empty, setting: display.setting, refusedPreflights: display.refusedPreflights };
  if (
    display.start === null ||
    display.end === null ||
    display.cutoffAt === null ||
    display.paintDeadlineAt === null
  ) {
    return { ...base, status: "refused", detail: "no preflight within 250 ms" };
  }
  const { start, end } = display;
  const offsetShiftMs = Math.abs(end.offsetMs - start.offsetMs);
  const uncertaintyMs = Math.max(start.uncertaintyMs, end.uncertaintyMs);
  const from = start.at + start.offsetMs;
  const until = display.cutoffAt + start.offsetMs;

  const meaningful: FactoryEvent[] = [];
  let projection = emptyFactoryActivityProjection;
  for (const event of record.events.toSorted((left, right) => left.seq - right.seq)) {
    const next = applyFactoryEvent(projection, event);
    if (
      next !== projection &&
      shown(next, event.receivedAt) !== shown(projection, event.receivedAt)
    ) {
      meaningful.push(event);
    }
    projection = next;
  }
  const inWindow = meaningful.filter(
    (event) => event.receivedAt >= from && event.receivedAt <= until,
  );
  const measured = {
    ...base,
    offsetShiftMs,
    uncertaintyMs,
    excluded: meaningful.length - inWindow.length,
  };
  if (offsetShiftMs > MAX_OFFSET_SHIFT_MS) {
    return { ...measured, status: "void", detail: `offset moved ${offsetShiftMs.toFixed(0)} ms` };
  }
  const deadline = display.paintDeadlineAt;
  const paints = display.paints
    .filter((paint) => paint.at <= deadline)
    .toSorted((left, right) => left.at - right.at);
  const samples = inWindow.map((event) => {
    const paint = paints.find((each) => each.seq >= event.seq);
    return {
      seq: event.seq,
      label: event.label,
      receivedAt: event.receivedAt,
      latencyMs:
        paint === undefined ? null : paint.at + start.offsetMs - event.receivedAt + uncertaintyMs,
    };
  });
  return {
    ...measured,
    status: "ok",
    samples,
    ...(samples.some((sample) => sample.latencyMs === null)
      ? { paintTrace: paints.map((paint) => ({ seq: paint.seq, at: paint.at + start.offsetMs })) }
      : {}),
  };
}

/** Nearest rank over every sample of the harness's started sessions; a miss ranks above all. */
export function displaySummary(analyses: ReadonlyArray<DisplayAnalysis>) {
  const ok = analyses.filter((analysis) => analysis.status === "ok");
  const samples = ok.flatMap((analysis) => analysis.samples);
  const ranked = samples
    .map((sample) => sample.latencyMs ?? Number.POSITIVE_INFINITY)
    .toSorted((a, b) => a - b);
  const p95 = ranked.length === 0 ? null : ranked[Math.ceil(0.95 * ranked.length) - 1]!;
  return {
    sessions: ok.length,
    samples: samples.length,
    misses: samples.filter((sample) => sample.latencyMs === null).length,
    p95Ms: p95,
    maxMs: ranked.at(-1) ?? null,
    voided: analyses.filter((analysis) => analysis.status === "void").length,
    refusedSessions: analyses.filter((analysis) => analysis.status === "refused").length,
    refusedPreflights: analyses.reduce((sum, analysis) => sum + analysis.refusedPreflights, 0),
    failed: analyses.filter((analysis) => analysis.status === "failed").length,
    excluded: ok.reduce((sum, analysis) => sum + analysis.excluded, 0),
    settings: [...new Set(analyses.flatMap((analysis) => analysis.setting ?? []))],
  };
}

function seconds(ms: number | null) {
  return ms === null ? "—" : `${(ms / 1000).toFixed(1)} s`;
}

// Claude Code's own Bash limits: 2 min unless the agent asks for more, at most 10 min.
const CLAUDE_DEFAULT_BASH_MAX_MS = 600_000;

/**
 * Fable 15:55 condition 3 and 2026-12-08 06:15 UTC: how this build delivers the raised Claude Bash
 * timeouts on builder sessions, and what Claude's own defaults would have done.
 */
export function claudeTimeoutNote(): string {
  const cut = qualificationFixtures("claudeAgent").filter(
    (fixture) =>
      fixture.holdSeconds * 1000 > CLAUDE_DEFAULT_BASH_MAX_MS && fixture.commands.length === 1,
  );
  return `This build sets \`BASH_DEFAULT_TIMEOUT_MS\` and \`BASH_MAX_TIMEOUT_MS\` to \`1200000\` (1,200,000 ms) as factory constants in \`builderEnvironment\` (\`BuilderIsolation.ts\`) on builder sessions (not via \`--settings\`). With Claude's defaults (2 min per command unless the agent asks for more, at most 10 min), the tool would have ended every command still running at 10 min: ${cut.map((fixture) => `${fixture.id} (${fixture.holdSeconds} s)`).join(", ")}. Each would have closed its wait before its flag window or quiet phase ended.`;
}

const trialLabel = (analysis: TrialAnalysis) =>
  analysis.trialId !== null && analysis.trialId !== analysis.fixtureId
    ? `${analysis.fixtureId} [${analysis.trialId}]`
    : analysis.fixtureId;

const handshakeCountText = (count: number) =>
  `${count} ${count === 1 ? "handshake" : "handshakes"}`;

/** Fable 2026-12-08 06:15 UTC condition 3: handshake count for every Claude trial longer than 600 s (and any incomplete/unknown span). */
export function claudeLongTrialHandshakesLine(analyses: ReadonlyArray<TrialAnalysis>): string {
  const listed = analyses.filter(
    (analysis) =>
      analysis.harness === "claudeAgent" &&
      (analysis.durationKind !== "complete" ||
        (analysis.durationMs !== null && analysis.durationMs > CLAUDE_DEFAULT_BASH_MAX_MS)),
  );
  const formatEntry = (analysis: TrialAnalysis) => {
    const label = trialLabel(analysis);
    const count = handshakeCountText(analysis.handshakes);
    if (analysis.durationKind === "unknown" || analysis.durationMs === null) {
      return `${label} (duration unknown, ${count})`;
    }
    if (analysis.durationKind === "lower_bound") {
      return `${label} (≥ ${seconds(analysis.durationMs)}, observed lower bound, ${count})`;
    }
    return `${label} (${seconds(analysis.durationMs)}, ${count})`;
  };
  return `Claude trials longer than 600 s (handshake count, Fable 2026-12-08 06:15 UTC): ${
    listed.length === 0 ? "none" : listed.map(formatEntry).join(", ")
  }.`;
}

const counted = (analyses: ReadonlyArray<TrialAnalysis>) =>
  analyses.filter((analysis) => analysis.invalid.length === 0 && !analysis.rerunNeeded);

const latency = (ms: number | null) =>
  ms === null ? "—" : Number.isFinite(ms) ? `${ms.toFixed(0)} ms` : "a miss";

function displayLines(analyses: ReadonlyArray<TrialAnalysis>): ReadonlyArray<string> {
  const sessions = analyses.flatMap((analysis) => analysis.display ?? []);
  if (sessions.length === 0) return [];
  const summary = displaySummary(sessions);
  // The recipe reports every miss with its trace; the full paint trace is in report.json.
  const misses = analyses.flatMap((analysis) =>
    (analysis.display?.status === "ok" ? analysis.display.samples : [])
      .filter((sample) => sample.latencyMs === null)
      .map((sample) => {
        const painted = analysis.display?.paintTrace?.at(-1);
        return `  - R3 miss: ${analysis.fixtureId} seq ${sample.seq} "${sample.label}", received at ${sample.receivedAt} (coordinator epoch ms); highest painted seq ${painted === undefined ? "none" : `${painted.seq} at ${Math.round(painted.at)}`}.`;
      }),
  );
  return [
    `- R3: ${summary.samples} samples in ${summary.sessions} sessions (100 needed); p95 ${latency(summary.p95Ms)}, max ${latency(summary.maxMs)}, ${summary.misses} misses. Excluded: ${summary.voided} sessions voided by offset shift, ${summary.refusedSessions} refused (${summary.refusedPreflights} preflights over 250 ms), ${summary.failed} failed to open; ${summary.excluded} meaningful events outside the session windows. Setting: ${summary.settings.join("; ") || "—"}.`,
    ...misses,
  ];
}

/** One harness's probe counts for `key`, summed over its trials, as "cause count, …". */
function causes(
  analyses: ReadonlyArray<TrialAnalysis>,
  key: "unknownByCause" | "cpuUnknownByCause",
): string {
  const totals: Record<string, number> = {};
  for (const analysis of analyses) {
    for (const [cause, count] of Object.entries(analysis.probes[key])) {
      totals[cause] = (totals[cause] ?? 0) + count;
    }
  }
  const entries = Object.entries(totals);
  return entries.length === 0
    ? "none"
    : entries.map(([cause, count]) => `${cause} ${count}`).join(", ");
}

const sum = (
  analyses: ReadonlyArray<TrialAnalysis>,
  key: keyof NonNullable<TrialAnalysis["steering"]>,
) => analyses.reduce((total, analysis) => total + (analysis.steering?.[key] ?? 0), 0);

/** A Markdown summary per harness: R4 and R5 counts over valid trials, then one row per trial. */
/** Fable 20:42 UTC: Steering's Trial B resume-replay check was run on this Claude Code. */
export const CHECKED_CLAUDE_CODE_VERSION = "2.1.337";

/** The Claude Code versions of a harness's runs; a missing or different one is called out. */
export function claudeCodeVersionLine(versions: ReadonlyArray<string | null>): string {
  const missing = versions.filter((version) => version === null).length;
  const seen = [...new Set(versions.filter((version): version is string => version !== null))];
  const other = seen.filter(
    (version) => /\d+\.\d+\.\d+/.exec(version)?.[0] !== CHECKED_CLAUDE_CODE_VERSION,
  );
  return `Claude Code version: ${seen.join(", ") || "—"}, recorded with every run (Fable 20:42 UTC)${missing > 0 ? `; **not recorded for ${missing} ${missing === 1 ? "trial" : "trials"}**` : ""}${other.length > 0 ? `; **${other.join(", ")} is not ${CHECKED_CLAUDE_CODE_VERSION}, so Steering's Trial B resume-replay check must be repeated**` : ""}.`;
}

export function renderReport(analyses: ReadonlyArray<TrialAnalysis>): string {
  const lines = ["# B1-20 qualification report (unscored)", ""];
  for (const harness of new Set(analyses.map((analysis) => analysis.harness))) {
    const mine = analyses.filter((analysis) => analysis.harness === harness);
    const r4 = counted(mine.filter((analysis) => analysis.suite === "R4"));
    const allR5 = mine.filter((analysis) => analysis.suite === "R5");
    const r5 = counted(allR5);
    const invalid = mine.filter((analysis) => analysis.invalid.length > 0);
    const settings = new Set(mine.map((analysis) => analysis.harnessSettings));
    const rerun = mine.filter((analysis) => analysis.rerunNeeded && analysis.invalid.length === 0);
    const reruns = rerun.length;
    const band = LONG_EDIT_BANDS[harness];
    const otherModels = [
      ...new Set(
        mine
          .filter((analysis) => analysis.shape === "long_edit" && analysis.model !== band.model)
          .map((analysis) => analysis.model),
      ),
    ];
    lines.push(
      `## ${harness}`,
      "",
      ...(harness === "claudeAgent"
        ? [
            `- ${claudeTimeoutNote()}`,
            `- ${claudeLongTrialHandshakesLine(mine)}`,
            `- ${claudeCodeVersionLine(mine.map((analysis) => analysis.claudeCodeVersion))}`,
          ]
        : []),
      // Fable 18:23 and 19:23: each harness's long-edit band, with the reason, the cause and the model
      // it holds for.
      `- Long-edit band: ${band.lines[0]} to ${band.lines[1]} lines for ${band.model}, ten trials spread across it. The 60 s floor needs a different amount of text from models of different speed (Fable 18:23).${band.cause === undefined ? "" : ` ${band.cause}`} The band holds for ${band.model} only (Fable 19:23)${otherModels.length === 0 ? "." : `; **not checked for ${otherModels.join(", ")}**, whose long edits need the band re-checked first.`}`,
      ...(settings.size > 1
        ? [
            `- **Mixed harness settings (${settings.size}).** R4 and R5 must use the same settings, so no totals are given; ${reruns} long edits to rerun (under 60 s of silence).`,
          ]
        : [
            `- R4: ${r4.filter((analysis) => analysis.flagged === true).length} of ${r4.length} valid trials flagged within 120 s of the breached deadline.`,
            `- R5: ${r5.filter((analysis) => analysis.progressAfterDeadline === true).length} builds past the deadline with progress (3 needed); ${reruns} long edits to rerun (under 60 s of silence).`,
          ]),
      // Fable 17:47 rule 4(2): a false stall counts in any trial, valid, rerun or invalid, and
      // whatever the settings (Sol S7).
      `- R5 false stalls: ${allR5.filter((analysis) => analysis.falseStalls.length > 0).length} of ${allR5.length} trials, counted in every trial whether it counts or not.`,
      // Fable 16:53, 17:17 and 17:24: steering's detection, counted in every trial.
      `- Steering checks: ${sum(mine, "unheldSends")} unheld Sends, ${sum(mine, "unrecordedAgentMessages")} agent messages with no allowed send on record, ${sum(mine, "gaps")} detection gaps (${sum(mine, "overlappingGaps")} overlapping a trial); ${mine.filter((analysis) => analysis.steering === null).length} trials without the check. A trial with an unheld Send or an overlapping gap is void. The trials issue no edit, start or promote of a queued item (Fable 16:53).`,
      // Fable 17:47 rule 4(3): every trial that does not count, with its reason.
      `- Not counted: ${invalid.length} invalid, ${reruns} to rerun. Invalid: ${
        invalid.length === 0
          ? "none"
          : invalid
              .map((analysis) => `${analysis.fixtureId} (${analysis.invalid.join("; ")})`)
              .join(", ")
      }. Rerun: ${
        rerun.length === 0
          ? "none"
          : rerun
              .map(
                (analysis) =>
                  `${analysis.fixtureId} (${analysis.longestSilenceMs === null ? "no silence before the write" : `${seconds(analysis.longestSilenceMs)} of silence`}, under 60 s)`,
              )
              .join(", ")
      }.`,
      ...displayLines(mine),
      `- R1: largest check-in interval ${seconds(Math.max(0, ...mine.map((analysis) => analysis.checkIns.maxIntervalMs ?? 0)))}; R2: ${mine.reduce((sum, analysis) => sum + analysis.contactLost.length, 0)} Contact lost spans.`,
      `- Unknown probes by cause: ${causes(mine, "unknownByCause")}.`,
      // § 11: a probe can reach a verdict from output growth while its CPU reading is unknown.
      `- Probes with CPU unknown, by cause: ${causes(mine, "cpuUnknownByCause")}.`,
      "",
      "| Trial | Status | Model | Node | Settings | Registration gap | Handshakes | Deadline to flag | False stalls | Probes after deadline | Longest silence |",
      "| ----- | ------ | ----- | ---- | -------- | ---------------- | ---------- | ---------------- | ------------ | --------------------- | --------------- |",
      ...mine.map(
        (analysis) =>
          `| ${trialLabel(analysis)}${analysis.invalid.length > 0 ? " (invalid)" : ""} | ${analysis.status} | ${analysis.model} | ${analysis.nodeVersion} | ${analysis.harnessSettings} | ${analysis.registrationGapMs === null ? "—" : `${analysis.registrationGapMs} ms`} | ${analysis.handshakes} | ${analysis.suite === "R4" ? `${seconds(analysis.flagLatencyMs)}${analysis.flagged === true ? "" : " (miss)"}` : "—"} | ${analysis.falseStalls.length} | ${analysis.probes.afterDeadline} of ${analysis.probes.expectedAfterDeadline} | ${seconds(analysis.longestSilenceMs)} |`,
      ),
      "",
    );
  }
  return lines.join("\n");
}
