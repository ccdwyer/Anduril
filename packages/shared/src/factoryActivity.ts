import type {
  FactoryActivityProjection,
  FactoryActivityState,
  FactoryEvent,
  FactoryWaitClass,
} from "@t3tools/contracts/factory";

/**
 * The PM-visible activity state (engineering plan 3.2 and 3.3), as frozen by the A-11 register.
 * One pure fold shared by the coordinator, which persists the projection for expired cursors
 * (B1-6), and by clients, which derive the time-dependent state locally from `now`.
 */

/** R2: no current check-in for this long is contact lost (A-11 3.1). */
export const FACTORY_CONTACT_STALE_MS = 30_000;
/** D4: an offset measured with more uncertainty, or larger, counts as unmeasured. */
const FACTORY_CLOCK_TOLERANCE_MS = 2_000;
/** A useful action newer than this reads as Working; after it the state says what we wait on. */
const FACTORY_WORKING_WINDOW_MS = 30_000;
/** A-11 3.3: unclassified silence and classes without a deadline warn at 240 s, never stuck. */
export const FACTORY_UNCLASSIFIED_WARN_MS = 240_000;
/** D5: the same failure signature this many times in a row counts as repeated. */
const FACTORY_REPEATED_SIGNATURE_COUNT = 3;
/** Fable's three-probe amendment: the latest three probes at or after the deadline. */
const FACTORY_STUCK_PROBE_COUNT = 3;
const RECENT_ACTIONS = 5;

const BUILD_LINK_DEADLINE_MS = 600_000;
/**
 * Fable, 2026-12-06 15:36 UTC: the step deadline is the `build_link` deadline in force. It runs from
 * the start of the step's current attempt (15:38 UTC).
 */
export const FACTORY_STEP_DEADLINE_MS = BUILD_LINK_DEADLINE_MS;

/**
 * A-11 3.3 cold-start values, with register § 12.1 D5 for pilot project P1 in force: `test_run`
 * warns at 340 s with a 510 s deadline. Classes not listed there warn at 240 s and have no deadline.
 */
export const FACTORY_WAIT_THRESHOLDS: Readonly<
  Record<FactoryWaitClass, { readonly warnMs: number; readonly deadlineMs: number | null }>
> = {
  build_link: { warnMs: 180_000, deadlineMs: BUILD_LINK_DEADLINE_MS },
  test_run: { warnMs: 340_000, deadlineMs: 510_000 },
  lint: { warnMs: 60_000, deadlineMs: 120_000 },
  dependency_install: { warnMs: FACTORY_UNCLASSIFIED_WARN_MS, deadlineMs: null },
  tool: { warnMs: FACTORY_UNCLASSIFIED_WARN_MS, deadlineMs: null },
  approval: { warnMs: FACTORY_UNCLASSIFIED_WARN_MS, deadlineMs: null },
  user_input: { warnMs: FACTORY_UNCLASSIFIED_WARN_MS, deadlineMs: null },
  scheduler_slot: { warnMs: FACTORY_UNCLASSIFIED_WARN_MS, deadlineMs: null },
  path_overlap: { warnMs: FACTORY_UNCLASSIFIED_WARN_MS, deadlineMs: null },
  unclassified: { warnMs: FACTORY_UNCLASSIFIED_WARN_MS, deadlineMs: null },
};

/** `action` item kinds the ingestor uses to mark a harness turn starting and ending. */
export const FACTORY_TURN_STARTED = "turn.started";
export const FACTORY_TURN_ENDED = "turn.ended";
/** The coordinator closed an attempt (reassignment or end): its turn and waits end, no work. */
export const FACTORY_ATTEMPT_ENDED = "attempt.ended";

/**
 * Emitters the coordinator runs in-process (Steering, the monitor). Their time is the coordinator's
 * clock, they open on first use and they never lose contact.
 */
export const FACTORY_COORDINATOR_EMITTER_PREFIX = "coordinator:";
const isCoordinatorEmitter = (emitterId: string) =>
  emitterId.startsWith(FACTORY_COORDINATOR_EMITTER_PREFIX);

export const emptyFactoryActivityProjection: FactoryActivityProjection = {
  cursor: 0,
  contact: {},
  contactGaps: [],
  lastUseful: null,
  quietSince: null,
  lastEvidence: null,
  lastDecision: null,
  recentActions: [],
  clockOffsets: {},
  activeTurns: {},
  openWaits: {},
  closedWaits: [],
  failureStreaks: {},
  stepAttempts: {},
  needsYou: {},
  blocked: {},
  corrections: {},
  stopFailures: {},
  controlMode: "open",
  probeSignals: {},
  lateCount: 0,
  unknownCount: 0,
};

const epochKey = (emitterId: string, emitterEpoch: number) => `${emitterId}#${emitterEpoch}`;

const payloadType = (event: FactoryEvent): string | undefined => {
  const type = (event.payload as { readonly type?: unknown }).type;
  return typeof type === "string" ? type : undefined;
};

const payloadString = (event: FactoryEvent, key: string): string | undefined => {
  const value = (event.payload as Readonly<Record<string, unknown>>)[key];
  return typeof value === "string" ? value : undefined;
};

/**
 * Plan 3.2: builder work is a current action or a confirmed effect. Liveness never counts, and
 * neither does an effect reconciled as not sent.
 */
const isBuilderWork = (event: FactoryEvent): boolean =>
  (event.kind === "action" && payloadString(event, "itemKind") !== FACTORY_ATTEMPT_ENDED) ||
  (event.kind === "effect" &&
    (payloadType(event) === "effect.confirmed" ||
      (payloadType(event) === "effect.reconciled" && payloadString(event, "outcome") === "sent")));

/** Source time on the coordinator clock, or undefined when the offset is unknown or too large. */
function correctedAt(
  offsets: FactoryActivityProjection["clockOffsets"],
  emitterId: string,
  emitterEpoch: number,
  observedAt: number,
): number | undefined {
  const offset = offsets[epochKey(emitterId, emitterEpoch)];
  if (offset === undefined || offset === null || Math.abs(offset) > FACTORY_CLOCK_TOLERANCE_MS) {
    return undefined;
  }
  return observedAt - offset;
}

/** When the event was taken, on the coordinator clock; undefined when that is unknown. */
const takenAt = (
  offsets: FactoryActivityProjection["clockOffsets"],
  event: Pick<FactoryEvent, "emitterId" | "emitterEpoch" | "observedAt">,
) =>
  isCoordinatorEmitter(event.emitterId)
    ? event.observedAt
    : correctedAt(offsets, event.emitterId, event.emitterEpoch, event.observedAt);

const stepKey = (stepId: string | null) => stepId ?? "";
const turnKey = (event: FactoryEvent) => event.attemptId ?? event.emitterId;
const streakPrefix = (stepId: string | null) => `${stepKey(stepId)}\u0000`;
const streakKey = (stepId: string | null, work: string) => `${streakPrefix(stepId)}${work}`;

const withoutStepStreaks = (
  streaks: FactoryActivityProjection["failureStreaks"],
  stepId: string | null,
) =>
  Object.fromEntries(
    Object.entries(streaks).filter(([key]) => !key.startsWith(streakPrefix(stepId))),
  );

/**
 * Fable 15:38: a new attempt id (reassignment or re-lease) restarts the step clock and clears the
 * step's streaks; a continuation turn does not, and an ended attempt drops both. Only fenced runner
 * events start an attempt: a monitor probe can still name a replaced one.
 */
function trackAttempt(
  projection: FactoryActivityProjection,
  event: FactoryEvent,
): FactoryActivityProjection {
  if (event.stepId === null || event.attemptId === null) return projection;
  const key = stepKey(event.stepId);
  const current = projection.stepAttempts[key];
  const ended =
    event.kind === "action" && payloadString(event, "itemKind") === FACTORY_ATTEMPT_ENDED;
  if (ended) {
    if (current?.attemptId !== event.attemptId) return projection;
    return {
      ...projection,
      stepAttempts: withoutKey(projection.stepAttempts, key),
      failureStreaks: withoutStepStreaks(projection.failureStreaks, event.stepId),
    };
  }
  if (current?.attemptId === event.attemptId || isCoordinatorEmitter(event.emitterId)) {
    return projection;
  }
  return {
    ...projection,
    stepAttempts: {
      ...projection.stepAttempts,
      [key]: { attemptId: event.attemptId, startedAt: event.receivedAt },
    },
    failureStreaks: withoutStepStreaks(projection.failureStreaks, event.stepId),
  };
}

type StreamLast = FactoryActivityProjection["lastUseful"];

/** Whether the event is newer than a stream's latest: source order, never arrival order. */
function supersedes(
  projection: FactoryActivityProjection,
  last: StreamLast,
  event: FactoryEvent,
): boolean {
  if (last === null) return true;
  if (event.emitterId === last.emitterId && event.emitterEpoch === last.emitterEpoch) {
    return event.sourceSeq > last.sourceSeq;
  }
  if (event.emitterId === last.emitterId) return event.emitterEpoch > last.emitterEpoch;
  // Different emitters share no sequence. Times on the coordinator clock (its own emitters, or
  // corrected runner time) decide when both are known; otherwise only a live event is newer.
  const eventAt = takenAt(projection.clockOffsets, event);
  const lastAt = takenAt(projection.clockOffsets, last);
  if (eventAt !== undefined && lastAt !== undefined) return eventAt > lastAt;
  return !event.replayed;
}

const withoutKey = <V>(record: Readonly<Record<string, V>>, key: string) => {
  const { [key]: _removed, ...rest } = record;
  return rest;
};

/** Steering's open and close types for "Needs you" and "Blocked" (agreed with B1 Steering). */
function applySteering(
  projection: FactoryActivityProjection,
  event: FactoryEvent,
): FactoryActivityProjection {
  const type = payloadType(event);
  const commandId = payloadString(event, "commandId");
  const holdId = payloadString(event, "holdId");
  const decisionId = payloadString(event, "decisionId");
  const effectKey = payloadString(event, "effectKey");
  const open = (
    field: "needsYou" | "blocked",
    key: string | undefined,
  ): FactoryActivityProjection =>
    key === undefined
      ? projection
      : { ...projection, [field]: { ...projection[field], [key]: event.label } };
  const close = (
    field: "needsYou" | "blocked",
    key: string | undefined,
  ): FactoryActivityProjection =>
    key === undefined ? projection : { ...projection, [field]: withoutKey(projection[field], key) };
  switch (type) {
    case "steer.needs_confirmation":
      return open("needsYou", commandId);
    case "steer.confirmed":
    case "steer.withdrawn": {
      const closed = close("needsYou", commandId);
      return commandId === undefined
        ? closed
        : { ...closed, blocked: withoutKey(closed.blocked, commandId) };
    }
    case "hold.ambiguous":
    case "hold.escalated":
      return open("needsYou", holdId);
    case "hold.released":
    case "hold.withdrawn":
      return close("needsYou", holdId);
    case "decision.opened":
      return open("needsYou", decisionId);
    case "decision.closed":
      return close("needsYou", decisionId);
    case "control.changed": {
      const mode = payloadString(event, "mode");
      return mode === "open" || mode === "drain" || mode === "freeze"
        ? { ...projection, controlMode: mode }
        : projection;
    }
    // A failed Stop holds nothing, so its step is never Blocked by it: it is a notice until
    // Steering clears it (Fable 04:19 UTC). A hold that stopped holding is Blocked until released.
    case "stop.failed":
      // A retried Stop keeps its notice's first time and shows its latest failure (Sol S3).
      return commandId === undefined
        ? projection
        : {
            ...projection,
            stopFailures: {
              ...projection.stopFailures,
              [commandId]: {
                label: event.label,
                since: Object.hasOwn(projection.stopFailures, commandId)
                  ? projection.stopFailures[commandId]!.since
                  : event.receivedAt,
              },
            },
          };
    case "stop.failure_cleared":
      return commandId === undefined
        ? projection
        : { ...projection, stopFailures: withoutKey(projection.stopFailures, commandId) };
    case "steer.blocked":
    case "stop.not_holding":
      return open("blocked", commandId);
    case "stop.released":
      return close("blocked", commandId);
    case "steer.delivered":
    case "steer.applied":
    case "steer.retargeted":
    case "steer.undeliverable":
      return close("blocked", commandId);
    // The dispatcher's outcome is unknown until a person or a read-back settles it (B1-15).
    case "effect.ambiguous":
      return open("needsYou", effectKey);
    case "effect.claimed": {
      // A re-claim follows reconciliation; the first claim changes no state.
      const claim = (event.payload as { readonly claim?: unknown }).claim;
      return typeof claim === "number" && claim >= 2 ? close("needsYou", effectKey) : projection;
    }
    case "effect.confirmed":
    case "effect.reconciled":
      return close("needsYou", effectKey);
    default:
      return projection;
  }
}

function applyContact(
  projection: FactoryActivityProjection,
  event: FactoryEvent,
  isHandshake: boolean,
): FactoryActivityProjection {
  const payload = event.payload as Readonly<Record<string, unknown>>;
  const known = projection.contact[event.emitterId];
  // A-11 3.1: only a handshake that opens a newer epoch, or contact on the current epoch, counts.
  const opens = isHandshake && (known === undefined || event.emitterEpoch > known.emitterEpoch);
  // After the opening handshake, only a check-in on the current epoch refreshes contact.
  if (!opens && (isHandshake || known === undefined || event.emitterEpoch !== known.emitterEpoch)) {
    return projection;
  }
  let result = projection;
  // Contact after 30 s of silence follows a declared loss: keep the gap, even across epochs.
  if (known !== undefined && event.receivedAt - known.lastContactAt >= FACTORY_CONTACT_STALE_MS) {
    result = {
      ...result,
      contactGaps: [
        ...result.contactGaps,
        {
          emitterId: event.emitterId,
          lostAt: known.lastContactAt + FACTORY_CONTACT_STALE_MS,
          restoredAt: event.receivedAt,
        },
      ],
    };
  }
  result = {
    ...result,
    contact: {
      ...result.contact,
      [event.emitterId]: {
        emitterEpoch: event.emitterEpoch,
        lastContactAt: opens
          ? event.receivedAt
          : Math.max(known?.lastContactAt ?? -Infinity, event.receivedAt),
      },
    },
  };
  const offset = payload["clockOffsetMs"];
  const uncertainty = payload["clockUncertaintyMs"];
  if (offset !== undefined) {
    const measured =
      typeof offset === "number" &&
      (typeof uncertainty !== "number" || uncertainty <= FACTORY_CLOCK_TOLERANCE_MS)
        ? offset
        : null;
    result = {
      ...result,
      clockOffsets: {
        ...result.clockOffsets,
        [epochKey(event.emitterId, event.emitterEpoch)]: measured,
      },
    };
  }
  // A check-in that calibrates the clock makes the last action's time known.
  const last = result.lastUseful;
  if (
    last !== null &&
    last.emitterId === event.emitterId &&
    last.emitterEpoch === event.emitterEpoch
  ) {
    const at = correctedAt(result.clockOffsets, last.emitterId, last.emitterEpoch, last.observedAt);
    if (at !== undefined) {
      result = { ...result, quietSince: Math.max(result.quietSince ?? -Infinity, at) };
    }
  }
  return result;
}

// Own keys only: a run id such as "constructor" must not read an inherited property.
const probeSignalsOf = (projection: FactoryActivityProjection, runId: string) =>
  Object.hasOwn(projection.probeSignals, runId) ? projection.probeSignals[runId]! : [];

/** Any probe counts toward its run's label, whether or not its wait is still open or past due. */
function recordProbeSignals(
  projection: FactoryActivityProjection,
  event: FactoryEvent,
): FactoryActivityProjection {
  const measured = (event.payload as Readonly<Record<string, unknown>>)["measuredSignals"];
  if (event.runId === null || !Array.isArray(measured)) return projection;
  const seen = probeSignalsOf(projection, event.runId);
  const added = measured.filter(
    (signal): signal is "output" | "cpu" =>
      (signal === "output" || signal === "cpu") && !seen.includes(signal),
  );
  if (added.length === 0) return projection;
  return {
    ...projection,
    probeSignals: {
      ...projection.probeSignals,
      [event.runId]: [...new Set([...seen, ...added])].sort(),
    },
  };
}

/**
 * B1-4 run label (Fable's ruling) for one run on this request: "output_only" when some probe
 * measured output and none measured CPU, "none" when no probe measured anything, else "with_cpu".
 */
export function factoryProbeCoverage(
  projection: FactoryActivityProjection,
  runId: string,
): "none" | "output_only" | "with_cpu" {
  const signals = probeSignalsOf(projection, runId);
  if (signals.includes("cpu")) return "with_cpu";
  return signals.includes("output") ? "output_only" : "none";
}

function applyProbe(
  projection: FactoryActivityProjection,
  event: FactoryEvent,
): FactoryActivityProjection {
  const waitId = payloadString(event, "waitId");
  const wait = waitId === undefined ? undefined : projection.openWaits[waitId];
  if (waitId === undefined || wait === undefined || wait.deadlineMs === null) return projection;
  const probe = (event.payload as Readonly<Record<string, unknown>>)["probe"];
  const at = takenAt(projection.clockOffsets, event);
  // Only probes taken at or after the deadline count; "consecutive" is sample order, so a delayed
  // sample lands where it was taken, and the latest three decide.
  if (at === undefined || at - wait.openedAt < wait.deadlineMs) return projection;
  // An unknown sample stays in the latest three, so it breaks a no-progress run.
  if (probe !== "progress" && probe !== "no_progress" && probe !== "unknown") return projection;
  const sample: (typeof wait.probesAfterDeadline)[number] = { takenAt: at, probe };
  const probes = [...wait.probesAfterDeadline, sample]
    .sort((left, right) => left.takenAt - right.takenAt)
    .slice(-FACTORY_STUCK_PROBE_COUNT);
  return {
    ...projection,
    openWaits: { ...projection.openWaits, [waitId]: { ...wait, probesAfterDeadline: probes } },
  };
}

/** A correction's hand-off until its verdict: one entry per command, the latest delivery. */
function applyCorrection(
  projection: FactoryActivityProjection,
  event: FactoryEvent,
): FactoryActivityProjection {
  const commandId = payloadString(event, "commandId");
  if (commandId === undefined) return projection;
  const deliveryId = payloadString(event, "deliveryId");
  const pending = projection.corrections[commandId];
  const handOff = (
    phase: FactoryActivityProjection["corrections"][string]["phase"],
    label: string,
  ): FactoryActivityProjection =>
    deliveryId === undefined
      ? projection
      : {
          ...projection,
          corrections: {
            ...projection.corrections,
            [commandId]: {
              phase,
              deliveryId,
              label,
              since: takenAt(projection.clockOffsets, event) ?? event.receivedAt,
            },
          },
        };
  const settle = (): FactoryActivityProjection =>
    pending === undefined
      ? projection
      : { ...projection, corrections: withoutKey(projection.corrections, commandId) };
  switch (payloadType(event)) {
    case "steer.waiting_on_tool":
      return handOff("waiting_on_tool", payloadString(event, "label") ?? event.label);
    // Only a hand-off that reached "delivered" gets a verdict; an acknowledgment that leaves the
    // command awaiting confirmation or withdrawn opens nothing.
    case "steer.delivered":
      return payloadString(event, "deliveryState") === "delivered"
        ? handOff("delivered", event.label)
        : projection;
    // The open turn ended unread, so the hand-off moved to a continuation turn (B1-14). Verdicts
    // name the new delivery; a continuation of an already-replaced hand-off moves nothing.
    case "steer.continued":
      return pending !== undefined &&
        deliveryId !== undefined &&
        pending.deliveryId === payloadString(event, "fromDeliveryId")
        ? {
            ...projection,
            corrections: {
              ...projection.corrections,
              [commandId]: { ...pending, deliveryId },
            },
          }
        : projection;
    // A verdict settles only the hand-off it names, so a stale one leaves a newer delivery.
    case "steer.applied":
    case "steer.not_applied":
      return pending?.deliveryId === deliveryId ? settle() : projection;
    // Asking the PM to confirm again also ends the hand-off: no verdict comes until delivery.
    case "steer.needs_confirmation":
    case "steer.blocked":
    case "steer.undeliverable":
    case "steer.withdrawn":
    case "steer.retargeted":
      return settle();
    default:
      return projection;
  }
}

export function applyFactoryEvent(
  projection: FactoryActivityProjection,
  event: FactoryEvent,
): FactoryActivityProjection {
  if (event.seq <= projection.cursor) return projection;
  const next: FactoryActivityProjection = { ...projection, cursor: event.seq };
  if (event.late) return { ...next, lateCount: projection.lateCount + 1 };

  let result = trackAttempt(next, event);
  const payload = event.payload as Readonly<Record<string, unknown>>;
  switch (event.kind) {
    case "liveness": {
      const type = payloadType(event);
      if (type === "probe") result = applyProbe(recordProbeSignals(result, event), event);
      else if (type === "handshake" || type === "check_in") {
        result = applyContact(result, event, type === "handshake");
      }
      break;
    }
    case "wait_opened": {
      const waitId = payloadString(event, "waitId");
      if (waitId === undefined) break;
      const commandKey = payloadString(event, "commandKey");
      if (result.closedWaits.includes(waitId)) {
        result = { ...result, closedWaits: result.closedWaits.filter((id) => id !== waitId) };
        break;
      }
      result = {
        ...result,
        openWaits: {
          ...result.openWaits,
          [waitId]: {
            waitClass: payload["waitClass"] as FactoryWaitClass,
            unblocker: String(payload["unblocker"] ?? ""),
            label: event.label,
            ...(commandKey === undefined ? {} : { commandKey }),
            emitterId: event.emitterId,
            attemptId: event.attemptId,
            stepId: event.stepId,
            openedAt: event.receivedAt,
            warnMs: payload["warnMs"] as number,
            deadlineMs: (payload["deadlineMs"] as number | null) ?? null,
            probesAfterDeadline: [],
          },
        },
      };
      break;
    }
    case "wait_closed": {
      const waitId = payloadString(event, "waitId");
      if (waitId === undefined) break;
      // The work is the command (Fable 15:55): its key, or the label for a wait without one.
      const opened = result.openWaits[waitId];
      const work = opened?.label ?? event.label;
      const command = payloadString(event, "commandKey") ?? opened?.commandKey ?? work;
      result =
        waitId in result.openWaits
          ? { ...result, openWaits: withoutKey(result.openWaits, waitId) }
          : { ...result, closedWaits: [...result.closedWaits, waitId].slice(-64) };
      // D5, per command (Fable 15:38, 15:55): the same signature in a row for this command. Any
      // other outcome of it ends its streak; other commands' outcomes leave it alone.
      const key = streakKey(event.stepId, command);
      const signature = payloadString(event, "failureSignature");
      const streak = result.failureStreaks[key];
      result = {
        ...result,
        failureStreaks:
          payload["outcome"] === "failed" && signature !== undefined
            ? {
                ...result.failureStreaks,
                [key]:
                  streak !== undefined && streak.signature === signature
                    ? { label: work, signature, count: streak.count + 1 }
                    : { label: work, signature, count: 1 },
              }
            : withoutKey(result.failureStreaks, key),
      };
      break;
    }
    case "action": {
      const itemKind = payloadString(event, "itemKind");
      const key = turnKey(event);
      if (itemKind === FACTORY_TURN_STARTED) {
        result = {
          ...result,
          activeTurns: { ...result.activeTurns, [key]: { emitterId: event.emitterId } },
        };
      }
      if (itemKind === FACTORY_TURN_ENDED || itemKind === FACTORY_ATTEMPT_ENDED) {
        // That attempt's waits end with its turn; other steps keep theirs.
        result = {
          ...result,
          activeTurns: withoutKey(result.activeTurns, key),
          openWaits: Object.fromEntries(
            Object.entries(result.openWaits).filter(
              ([, wait]) => (wait.attemptId ?? wait.emitterId) !== key,
            ),
          ),
        };
      }
      break;
    }
    case "steer":
      result = applyCorrection(applySteering(result, event), event);
      break;
    case "decision":
    case "effect":
      result = applySteering(result, event);
      break;
    case "unknown":
      result = { ...result, unknownCount: result.unknownCount + 1 };
      break;
  }

  const stream = { label: event.label, seq: event.seq, receivedAt: event.receivedAt };
  const latest: NonNullable<StreamLast> = {
    ...stream,
    kind: event.kind,
    emitterId: event.emitterId,
    emitterEpoch: event.emitterEpoch,
    sourceSeq: event.sourceSeq,
    observedAt: event.observedAt,
  };
  // Each stream keeps its own latest, ordered like builder work (plan 3.2).
  if (event.kind === "evidence" && supersedes(result, result.lastEvidence, event)) {
    result = { ...result, lastEvidence: latest };
  }
  if (event.kind === "decision" && supersedes(result, result.lastDecision, event)) {
    result = { ...result, lastDecision: latest };
  }
  if (isBuilderWork(event)) {
    const at =
      takenAt(result.clockOffsets, event) ?? (event.replayed ? undefined : event.receivedAt);
    if (at !== undefined) {
      result = { ...result, quietSince: Math.max(result.quietSince ?? -Infinity, at) };
    }
    if (supersedes(result, result.lastUseful, event)) result = { ...result, lastUseful: latest };
  }
  // Rows that change no state: a reopened hold, a correction's verdict, check or move to a
  // continuation turn, an escalation that leaves it blocked, a Stop's outcome, reapply or run end,
  // a mode change, a hold kept by freeze, and a refused publication (terminal for its effect).
  // A failed Stop's notice opening and closing, and a refused scheduled task, are rows too.
  const type = payloadType(event);
  const informational =
    (event.kind === "steer" &&
      (type === "hold.reopened" ||
        type === "steer.applied" ||
        type === "steer.not_applied" ||
        type === "steer.escalated" ||
        type === "stop.delivered" ||
        type === "stop.failed" ||
        type === "stop.reapplied" ||
        type === "stop.run_ended" ||
        type === "stop.failure_cleared" ||
        type === "schedule.refused" ||
        type === "steer.verified" ||
        type === "steer.continued" ||
        type === "control.changed" ||
        type === "hold.frozen")) ||
    (event.kind === "effect" && type === "effect.blocked");
  if (
    isBuilderWork(event) ||
    event.kind === "evidence" ||
    event.kind === "decision" ||
    informational
  ) {
    result = { ...result, recentActions: [...result.recentActions, stream].slice(-RECENT_ACTIONS) };
  }
  return result;
}

export const foldFactoryEvents = (
  events: ReadonlyArray<FactoryEvent>,
  from: FactoryActivityProjection = emptyFactoryActivityProjection,
) => events.reduce(applyFactoryEvent, from);

/** Who acts next, so a PM can tell at a glance whether to intervene (R17 / B1-5). */
export type FactoryActivityNextActor = "builder" | "pm_or_operator" | "none";

export interface FactoryActivityView {
  readonly state: FactoryActivityState;
  /** Who should act next, derived purely from the PM-visible state (view-model only). */
  readonly nextActor: FactoryActivityNextActor;
  /** Whether the PM or operator should intervene now (view-model only). */
  readonly interventionNeeded: boolean;
  /** Waiting on (name), or the label of what needs you, is blocked, or was waited on when contact was lost. */
  readonly detail?: string;
  /** Since the wait opened, for waits. */
  readonly waitingForMs?: number;
  readonly lastAction?: string;
  /** Corrected source-time age, or "unknown" when the runner clock offset is unmeasured. */
  readonly actionAgeMs?: number | "unknown";
  /** Shown instead of an age when the age is unknown. Never presented as the action's age. */
  readonly actionReceivedAt?: number;
  /** Contact lost only: time since the last check-in, counting up. */
  readonly sinceCheckInMs?: number;
  /** B1-18: the factory's mode when it is not open, shown on every active run (Fable Q5). */
  readonly controlMode?: "drain" | "freeze";
  /** Corrections handed off and not yet decided, oldest first, with their age. */
  readonly corrections?: ReadonlyArray<{
    readonly commandId: string;
    readonly phase: "waiting_on_tool" | "delivered";
    readonly label: string;
    readonly ageMs: number;
  }>;
  /** Failed Stops not yet cleared, oldest first (Fable 04:19 UTC): notices, never Blocked. */
  readonly stopFailures?: ReadonlyArray<{ readonly commandId: string; readonly label: string }>;
}

function nextActorForState(state: FactoryActivityState): {
  readonly nextActor: FactoryActivityNextActor;
  readonly interventionNeeded: boolean;
} {
  switch (state) {
    case "contact_lost":
    case "appears_stuck":
    case "needs_you":
    case "blocked":
      return { nextActor: "pm_or_operator", interventionNeeded: true };
    case "working":
    case "waiting_on":
    case "waiting_unknown":
    case "longer_than_usual":
      return { nextActor: "builder", interventionNeeded: false };
    case "idle":
    case "paused":
      return { nextActor: "none", interventionNeeded: false };
  }
}

/** What the PM sees at coordinator time `now`. */
export function factoryActivityViewAt(
  projection: FactoryActivityProjection,
  now: number,
): FactoryActivityView {
  const raw = activityStateAt(projection, now);
  const mode = projection.controlMode;
  // Freeze never interrupts a running turn, so only a run with nothing open is paused by it.
  const state = mode === "freeze" && raw.state === "idle" ? "paused" : raw.state;
  const paused: FactoryActivityView = {
    ...raw,
    state,
    ...nextActorForState(state),
  };
  const view: FactoryActivityView = mode === "open" ? paused : { ...paused, controlMode: mode };
  const corrections = Object.entries(projection.corrections)
    .sort(([, left], [, right]) => left.since - right.since)
    .map(([commandId, { phase, label, since }]) => ({
      commandId,
      phase,
      label,
      ageMs: Math.max(0, now - since),
    }));
  const stopFailures = Object.entries(projection.stopFailures)
    .sort(([, left], [, right]) => left.since - right.since)
    .map(([commandId, { label }]) => ({ commandId, label }));
  const withCorrections = corrections.length === 0 ? view : { ...view, corrections };
  return stopFailures.length === 0 ? withCorrections : { ...withCorrections, stopFailures };
}

type RawActivityView = Omit<FactoryActivityView, "nextActor" | "interventionNeeded">;

function activityStateAt(projection: FactoryActivityProjection, now: number): RawActivityView {
  const last = projection.lastUseful;
  const at =
    last === null
      ? undefined
      : correctedAt(projection.clockOffsets, last.emitterId, last.emitterEpoch, last.observedAt);
  const lastAction: Pick<FactoryActivityView, "lastAction" | "actionAgeMs" | "actionReceivedAt"> =
    last === null
      ? {}
      : at === undefined
        ? { lastAction: last.label, actionAgeMs: "unknown", actionReceivedAt: last.receivedAt }
        : { lastAction: last.label, actionAgeMs: Math.max(0, now - at) };

  const waits = Object.values(projection.openWaits).sort((a, b) => b.openedAt - a.openedAt);
  const turns = Object.values(projection.activeTurns);

  if (turns.length > 0 || waits.length > 0) {
    // Every runner the open work depends on must be in contact (A-11 3.1, per emitter).
    const runners = new Set(
      [...turns, ...waits]
        .map((item) => item.emitterId as string)
        .filter((emitterId) => !isCoordinatorEmitter(emitterId)),
    );
    const lostRunners = new Set<string>();
    let sinceCheckInMs: number | undefined;
    for (const emitterId of runners) {
      const contact = projection.contact[emitterId];
      if (contact === undefined) {
        lostRunners.add(emitterId);
      } else if (now - contact.lastContactAt >= FACTORY_CONTACT_STALE_MS) {
        lostRunners.add(emitterId);
        sinceCheckInMs = Math.max(sinceCheckInMs ?? 0, now - contact.lastContactAt);
      }
    }
    if (lostRunners.size > 0) {
      // G2: preserve what the lost runner itself was waiting on; never attribute a healthy runner's wait (Sol R2).
      const lostWait = waits.find((wait) => lostRunners.has(wait.emitterId));
      const detail =
        lostWait === undefined ? undefined : lostWait.unblocker || lostWait.label || undefined;
      return {
        state: "contact_lost",
        ...(detail === undefined ? {} : { detail }),
        ...(lostWait === undefined ? {} : { waitingForMs: Math.max(0, now - lostWait.openedAt) }),
        ...(sinceCheckInMs === undefined ? {} : { sinceCheckInMs }),
        ...lastAction,
      };
    }
    const stuck = waits.find((wait) => {
      if (wait.deadlineMs === null || now - wait.openedAt < wait.deadlineMs) return false;
      // Repetition counts only for the same work whose deadline is breached (A-11 3.4).
      const streak =
        projection.failureStreaks[streakKey(wait.stepId, wait.commandKey ?? wait.label)];
      return (
        (streak !== undefined && streak.count >= FACTORY_REPEATED_SIGNATURE_COUNT) ||
        (wait.probesAfterDeadline.length >= FACTORY_STUCK_PROBE_COUNT &&
          wait.probesAfterDeadline.every((sample) => sample.probe === "no_progress"))
      );
    });
    if (stuck !== undefined) {
      return {
        state: "appears_stuck",
        detail: stuck.label,
        waitingForMs: now - stuck.openedAt,
        ...lastAction,
      };
    }
    // Fable 15:38: a step past its deadline whose latest three closed waits of one label failed
    // with one signature. No open wait is needed; before the deadline, repetition shows nothing.
    for (const [step, attempt] of Object.entries(projection.stepAttempts)) {
      if (now - attempt.startedAt < FACTORY_STEP_DEADLINE_MS) continue;
      const loop = Object.entries(projection.failureStreaks).find(
        ([key, streak]) =>
          key.startsWith(streakPrefix(step)) && streak.count >= FACTORY_REPEATED_SIGNATURE_COUNT,
      );
      if (loop !== undefined) {
        return { state: "appears_stuck", detail: loop[1].label, ...lastAction };
      }
    }
  }

  const needsYou = Object.values(projection.needsYou)[0];
  const personWait = waits.find(
    (wait) => wait.waitClass === "approval" || wait.waitClass === "user_input",
  );
  if (needsYou !== undefined) return { state: "needs_you", detail: needsYou, ...lastAction };
  if (personWait !== undefined) {
    return {
      state: "needs_you",
      detail: personWait.label,
      waitingForMs: now - personWait.openedAt,
      ...lastAction,
    };
  }
  const blocked = Object.values(projection.blocked)[0];
  if (blocked !== undefined) return { state: "blocked", detail: blocked, ...lastAction };

  const wait = waits[0];
  if (wait !== undefined) {
    const waitingForMs = now - wait.openedAt;
    return {
      state: waitingForMs >= wait.warnMs ? "longer_than_usual" : "waiting_on",
      detail: wait.unblocker,
      waitingForMs,
      ...lastAction,
    };
  }
  if (turns.length === 0) return { state: "idle", ...lastAction };

  const quietFor = projection.quietSince === null ? undefined : now - projection.quietSince;
  if (quietFor !== undefined && quietFor < FACTORY_WORKING_WINDOW_MS) {
    return { state: "working", ...lastAction };
  }
  if (quietFor !== undefined && quietFor >= FACTORY_UNCLASSIFIED_WARN_MS) {
    return { state: "longer_than_usual", ...lastAction };
  }
  return { state: "waiting_unknown", ...lastAction };
}
