/**
 * A-7 fixture player: replays plan section 3.2 envelopes through coordinator ingest and a client
 * projection, then derives the section 3.3 PM state. Baseline tooling, not product code.
 * Constants marked NEW are placeholders that A-11 freezes or replaces.
 */

export type EventKind =
  | "action"
  | "wait_opened"
  | "wait_closed"
  | "liveness"
  | "effect"
  | "decision"
  | "steer"
  | "evidence"
  | "unknown";

export interface TraceEvent {
  readonly event_id: string;
  readonly step_id: string;
  readonly attempt_id: string;
  readonly turn_epoch: number;
  readonly emitter_id: string;
  readonly emitter_epoch: number;
  readonly source_seq: number;
  /** Runner clock, milliseconds. */
  readonly observed_at: number;
  /** Coordinator clock, milliseconds. Arrival order. */
  readonly received_at: number;
  /** Arrived from a runner buffer or a replay. */
  readonly replayed?: boolean;
  readonly kind: EventKind;
  readonly label: string;
  /** Liveness only: runner clock minus coordinator clock, or null when it could not be measured. */
  readonly clock_offset_ms?: number | null;
  /** wait_opened only. */
  readonly wait?: {
    readonly id: string;
    readonly class: string;
    readonly unblocker: string;
    readonly warn_ms: number;
    readonly deadline_ms: number;
  };
  /** wait_closed only. */
  readonly wait_id?: string;
  /** effect only. */
  readonly effect_state?: "claimed" | "confirmed" | "ambiguous" | "reconciled";
  /** Result of a liveness probe on the outstanding work. */
  readonly probe?: "progress" | "no_progress";
  readonly failure_signature?: string;
}

export type PmState =
  | "working"
  | "waiting_on"
  | "waiting_unknown"
  | "longer_than_usual"
  | "appears_stuck"
  | "contact_lost";

export interface Expectation {
  /** Seconds after the fixture anchor. */
  readonly at_s: number;
  readonly state: PmState;
  readonly last_action?: string;
  /** Whole seconds, or "unknown" when the runner clock offset is unmeasured or out of tolerance. */
  readonly action_age_s?: number | "unknown";
  readonly waiting_on?: string;
}

export interface Fixture {
  readonly id: string;
  /** Synthetic fixtures are fabricated. Live captures never use this type. */
  readonly provenance: "synthetic";
  readonly ticket: string;
  readonly description: string;
  /** Coordinator time the 15, 30 and 120 second checks count from. */
  readonly anchor_ms: number;
  /** Preregistered step deadlines, coordinator time. */
  readonly step_deadlines?: Readonly<Record<string, number>>;
  readonly events: ReadonlyArray<TraceEvent>;
  readonly expect: ReadonlyArray<Expectation>;
}

export const CONTACT_STALE_MS = 30_000;
/** NEW: a current useful action older than this no longer counts as Working. */
export const QUIET_AFTER_MS = 30_000;
/** Register § 3.3 (A-11): cold-start warning for silence with no classified wait; no deadline. */
export const UNKNOWN_WAIT_WARN_MS = 240_000;
/** NEW: largest runner clock offset for which a corrected action age is shown. */
export const CLOCK_TOLERANCE_MS = 2_000;
/** NEW: occurrences of one failure signature that count as repeated. */
export const REPEATED_SIGNATURE_COUNT = 3;
/** Plan section 3.3: a wait class needs this many observations before its p95 sets thresholds. */
export const MIN_OBSERVATIONS = 30;

export interface IngestRecord {
  /** Coordinator order, the client cursor. */
  readonly seq: number;
  readonly event: TraceEvent;
  /** Superseded emitter or turn epoch: kept for the developer trace, never advances state. */
  readonly late: boolean;
}

const dedupeKey = (event: TraceEvent) =>
  `${event.emitter_id}\u0000${event.emitter_epoch}\u0000${event.source_seq}`;

/** Coordinator side: arrival order, deduplication by emitter key, epoch fencing. */
export function ingest(events: ReadonlyArray<TraceEvent>): IngestRecord[] {
  const arrival = events
    .map((event, index) => ({ event, index }))
    .toSorted((a, b) => a.event.received_at - b.event.received_at || a.index - b.index);
  const seen = new Set<string>();
  const emitterEpoch = new Map<string, number>();
  const turnEpoch = new Map<string, number>();
  const records: IngestRecord[] = [];
  for (const { event } of arrival) {
    const key = dedupeKey(event);
    if (seen.has(key)) continue;
    seen.add(key);
    const currentEmitter = emitterEpoch.get(event.emitter_id) ?? -Infinity;
    const currentTurn = turnEpoch.get(event.step_id) ?? -Infinity;
    const late = event.emitter_epoch < currentEmitter || event.turn_epoch < currentTurn;
    if (!late) {
      emitterEpoch.set(event.emitter_id, event.emitter_epoch);
      turnEpoch.set(event.step_id, event.turn_epoch);
    }
    records.push({ seq: records.length + 1, event, late });
  }
  return records;
}

interface LastUseful {
  readonly label: string;
  readonly emitter_id: string;
  readonly emitter_epoch: number;
  readonly source_seq: number;
  readonly observed_at: number;
  readonly received_at: number;
}

interface OpenWait {
  readonly class: string;
  readonly unblocker: string;
  readonly opened_at: number;
  readonly warn_ms: number;
  readonly deadline_ms: number;
}

/** Client side. Plain JSON so a reconnecting client can persist and restore it. */
export interface Projection {
  readonly cursor: number;
  /** Receipt of the last current-epoch check-in. No other event refreshes contact. */
  readonly last_contact_at: number | null;
  /** Kept for the timeline: each loss of contact and the check-in that restored it. */
  readonly contact_gaps: ReadonlyArray<{ readonly lost_at: number; readonly restored_at: number }>;
  readonly last_useful: LastUseful | null;
  /**
   * Coordinator time of the newest useful work whose time is known: corrected source time, or
   * receipt for a live event. A replayed event of unknown age never moves it.
   */
  readonly quiet_since: number | null;
  /** Keyed by emitter id and epoch. */
  readonly clock_offsets: Readonly<Record<string, number | null>>;
  readonly open_waits: Readonly<Record<string, OpenWait>>;
  /** Waits whose close arrived before their open, so the late open is ignored. */
  readonly closed_waits: ReadonlyArray<string>;
  readonly current_step: string | null;
  readonly last_probe: "progress" | "no_progress" | null;
  readonly failure_signatures: Readonly<Record<string, number>>;
  readonly late_count: number;
  readonly unknown_count: number;
}

export const emptyProjection: Projection = {
  cursor: 0,
  last_contact_at: null,
  contact_gaps: [],
  last_useful: null,
  quiet_since: null,
  clock_offsets: {},
  open_waits: {},
  closed_waits: [],
  current_step: null,
  last_probe: null,
  failure_signatures: {},
  late_count: 0,
  unknown_count: 0,
};

const isUseful = (event: TraceEvent) =>
  event.kind === "action" ||
  event.kind === "decision" ||
  event.kind === "evidence" ||
  (event.kind === "effect" &&
    (event.effect_state === "confirmed" || event.effect_state === "reconciled"));

const epochKey = (emitter: string, epoch: number) => `${emitter}#${epoch}`;

/** Source time on the coordinator clock, or undefined when the offset is unknown or too large. */
function correctedAt(
  offsets: Projection["clock_offsets"],
  source: { readonly emitter_id: string; readonly emitter_epoch: number },
  observedAt: number,
): number | undefined {
  const offset = offsets[epochKey(source.emitter_id, source.emitter_epoch)];
  if (offset === undefined || offset === null || Math.abs(offset) > CLOCK_TOLERANCE_MS) {
    return undefined;
  }
  return observedAt - offset;
}

function supersedes(
  event: TraceEvent,
  last: LastUseful | null,
  offsets: Projection["clock_offsets"],
): boolean {
  if (last === null) return true;
  if (event.emitter_id === last.emitter_id && event.emitter_epoch === last.emitter_epoch) {
    return event.source_seq > last.source_seq;
  }
  if (event.emitter_id === last.emitter_id) return event.emitter_epoch > last.emitter_epoch;
  // Different emitters share no sequence or clock. Corrected times decide when both are known;
  // otherwise a live event is the newer one and a replayed one never is.
  const eventAt = correctedAt(offsets, event, event.observed_at);
  const lastAt = correctedAt(offsets, last, last.observed_at);
  if (eventAt !== undefined && lastAt !== undefined) return eventAt > lastAt;
  return event.replayed !== true;
}

export function apply(projection: Projection, record: IngestRecord): Projection {
  if (record.seq <= projection.cursor) return projection;
  const { event } = record;
  const next = { ...projection, cursor: record.seq };
  if (record.late) return { ...next, late_count: projection.late_count + 1 };

  let result: Projection = {
    ...next,
    current_step: event.step_id,
  };
  if (event.probe !== undefined) result = { ...result, last_probe: event.probe };
  if (event.failure_signature !== undefined) {
    const count = (projection.failure_signatures[event.failure_signature] ?? 0) + 1;
    result = {
      ...result,
      failure_signatures: { ...result.failure_signatures, [event.failure_signature]: count },
    };
  }
  switch (event.kind) {
    case "liveness": {
      const previous = projection.last_contact_at;
      // A check-in at or past the deadline arrives after loss was declared: it is a recovery.
      if (previous !== null && event.received_at - previous >= CONTACT_STALE_MS) {
        result = {
          ...result,
          contact_gaps: [
            ...result.contact_gaps,
            { lost_at: previous + CONTACT_STALE_MS, restored_at: event.received_at },
          ],
        };
      }
      result = { ...result, last_contact_at: Math.max(previous ?? -Infinity, event.received_at) };
      if (event.clock_offset_ms !== undefined) {
        result = {
          ...result,
          clock_offsets: {
            ...result.clock_offsets,
            [epochKey(event.emitter_id, event.emitter_epoch)]: event.clock_offset_ms,
          },
        };
      }
      break;
    }
    case "wait_opened":
      if (event.wait !== undefined && result.closed_waits.includes(event.wait.id)) {
        result = {
          ...result,
          closed_waits: result.closed_waits.filter((id) => id !== event.wait?.id),
        };
      } else if (event.wait !== undefined) {
        const { id, ...wait } = event.wait;
        result = {
          ...result,
          open_waits: { ...result.open_waits, [id]: { ...wait, opened_at: event.received_at } },
        };
      }
      break;
    case "wait_closed":
      if (event.wait_id !== undefined && event.wait_id in result.open_waits) {
        const { [event.wait_id]: _closed, ...rest } = result.open_waits;
        result = { ...result, open_waits: rest };
      } else if (event.wait_id !== undefined) {
        result = { ...result, closed_waits: [...result.closed_waits, event.wait_id] };
      }
      break;
    case "unknown":
      result = { ...result, unknown_count: result.unknown_count + 1 };
      break;
  }
  // A check-in that calibrates the clock makes the last action's time known.
  const last = result.last_useful;
  if (
    event.kind === "liveness" &&
    last !== null &&
    last.emitter_id === event.emitter_id &&
    last.emitter_epoch === event.emitter_epoch
  ) {
    const at = correctedAt(result.clock_offsets, last, last.observed_at);
    if (at !== undefined) {
      result = { ...result, quiet_since: Math.max(result.quiet_since ?? -Infinity, at) };
    }
  }
  if (isUseful(event)) {
    const at =
      correctedAt(result.clock_offsets, event, event.observed_at) ??
      (event.replayed === true ? undefined : event.received_at);
    if (at !== undefined) {
      result = { ...result, quiet_since: Math.max(result.quiet_since ?? -Infinity, at) };
    }
  }
  if (isUseful(event) && supersedes(event, result.last_useful, result.clock_offsets)) {
    result = {
      ...result,
      last_useful: {
        label: event.label,
        emitter_id: event.emitter_id,
        emitter_epoch: event.emitter_epoch,
        source_seq: event.source_seq,
        observed_at: event.observed_at,
        received_at: event.received_at,
      },
    };
  }
  return result;
}

export const fold = (records: ReadonlyArray<IngestRecord>, from: Projection = emptyProjection) =>
  records.reduce(apply, from);

export interface PmView {
  readonly state: PmState;
  readonly waiting_on?: string;
  readonly last_action?: string;
  readonly action_age_ms?: number | "unknown";
  /** Shown instead of an age when the age is unknown. Never presented as the action's age. */
  readonly action_received_at?: number;
  /** Contact lost only: time since the last check-in, counting up. */
  readonly since_check_in_ms?: number;
}

/** Age of the last useful action from corrected source time, or "unknown". */
function actionAge(projection: Projection, now: number): number | "unknown" | undefined {
  const last = projection.last_useful;
  if (last === null) return undefined;
  const at = correctedAt(projection.clock_offsets, last, last.observed_at);
  return at === undefined ? "unknown" : now - at;
}

export function viewAt(
  projection: Projection,
  now: number,
  stepDeadlines: Readonly<Record<string, number>> = {},
): PmView {
  const last = projection.last_useful;
  const age = actionAge(projection, now);
  const lastAction =
    last === null
      ? {}
      : {
          last_action: last.label,
          action_age_ms: age,
          ...(age === "unknown" ? { action_received_at: last.received_at } : {}),
        };

  if (projection.last_contact_at === null) return { state: "contact_lost", ...lastAction };
  if (now - projection.last_contact_at >= CONTACT_STALE_MS) {
    return {
      state: "contact_lost",
      since_check_in_ms: now - projection.last_contact_at,
      ...lastAction,
    };
  }

  const waits = Object.values(projection.open_waits).toSorted((a, b) => b.opened_at - a.opened_at);
  const stepDeadline =
    projection.current_step === null ? undefined : stepDeadlines[projection.current_step];
  const deadlineBreached =
    waits.some((wait) => now - wait.opened_at >= wait.deadline_ms) ||
    (stepDeadline !== undefined && now >= stepDeadline);
  const repeatedFailure = Object.values(projection.failure_signatures).some(
    (count) => count >= REPEATED_SIGNATURE_COUNT,
  );
  if (deadlineBreached && (projection.last_probe === "no_progress" || repeatedFailure)) {
    return { state: "appears_stuck", ...lastAction };
  }

  const wait = waits[0];
  if (wait !== undefined) {
    const state = now - wait.opened_at >= wait.warn_ms ? "longer_than_usual" : "waiting_on";
    return { state, waiting_on: wait.unblocker, ...lastAction };
  }

  const quietFor = projection.quiet_since === null ? undefined : now - projection.quiet_since;
  if (quietFor !== undefined && quietFor < QUIET_AFTER_MS)
    return { state: "working", ...lastAction };
  if (quietFor !== undefined && quietFor >= UNKNOWN_WAIT_WARN_MS) {
    return { state: "longer_than_usual", ...lastAction };
  }
  return { state: "waiting_unknown", ...lastAction };
}

/** What the player needs from a trace: a synthetic fixture or a live worker capture. */
export type Replayable = Pick<Fixture, "events" | "step_deadlines">;

/** Everything a client connected throughout would show at `now`. */
export function playUntil(fixture: Replayable, now: number): PmView {
  const records = ingest(fixture.events).filter((record) => record.event.received_at <= now);
  return viewAt(fold(records), now, fixture.step_deadlines);
}

/**
 * A client that disconnects at `disconnectAt`, keeps its projection as JSON, and reconnects at
 * `now` replaying from its cursor.
 */
export function playWithReconnect(fixture: Replayable, disconnectAt: number, now: number): PmView {
  const records = ingest(fixture.events).filter((record) => record.event.received_at <= now);
  const before = fold(records.filter((record) => record.event.received_at <= disconnectAt));
  const restored = JSON.parse(JSON.stringify(before)) as Projection;
  const resumed = fold(
    records.filter((record) => record.seq > restored.cursor),
    restored,
  );
  return viewAt(resumed, now, fixture.step_deadlines);
}

export function checkExpectation(fixture: Fixture, expectation: Expectation, view: PmView) {
  const problems: string[] = [];
  if (view.state !== expectation.state) {
    problems.push(`state ${view.state}, expected ${expectation.state}`);
  }
  if (expectation.last_action !== undefined && view.last_action !== expectation.last_action) {
    problems.push(`last action ${view.last_action}, expected ${expectation.last_action}`);
  }
  if (expectation.action_age_s !== undefined) {
    const actual =
      typeof view.action_age_ms === "number"
        ? Math.floor(view.action_age_ms / 1000)
        : view.action_age_ms;
    if (actual !== expectation.action_age_s) {
      problems.push(`action age ${actual}s, expected ${expectation.action_age_s}s`);
    }
  }
  if (expectation.waiting_on !== undefined && view.waiting_on !== expectation.waiting_on) {
    problems.push(`waiting on ${view.waiting_on}, expected ${expectation.waiting_on}`);
  }
  return problems.map((problem) => `${fixture.id} at ${expectation.at_s}s: ${problem}`);
}
