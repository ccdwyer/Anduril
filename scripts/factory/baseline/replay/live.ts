/**
 * Factory baseline A-8 and A-9: live traces exported from an isolated stock runtime by
 * export-live-trace.ts, mapped onto the A-7 envelope. Live traces are measurements and are never
 * mixed into the synthetic fixtures.
 */
import type { TraceEvent } from "./player.ts";
import type { WaitObservation } from "./waits.ts";

export interface LiveTraceEvent {
  readonly seq: number;
  /** Milliseconds after the first event of the thread. */
  readonly t_ms: number;
  readonly type: string;
  readonly item_type?: string;
  /** Opaque ordinal of the turn item within this trace, standing in for its real id. */
  readonly item_ref?: number;
  readonly item_status?: string;
  readonly text_length?: number;
  readonly streaming?: boolean;
}

export interface LiveTrace {
  readonly provenance: "live";
  readonly note: string;
  readonly events: ReadonlyArray<LiveTraceEvent>;
}

/** Items that are the PM's own input or app notices, not agent work. */
const NOT_AGENT_WORK = new Set(["user_message", "system_notice", "checkpoint"]);

/**
 * The first running update and the completion of an agent work item are useful actions. Every
 * other persisted event only proves the runtime is alive. Stock T3 has no runner check-in, so
 * these events are the only contact signal. The coordinator and runner share one clock here.
 */
export function liveToEnvelope(trace: LiveTrace): TraceEvent[] {
  const started = new Set<number>();
  return trace.events.map((event): TraceEvent => {
    const base = {
      event_id: `live-${event.seq}`,
      step_id: "step-1",
      attempt_id: "attempt-1",
      turn_epoch: 1,
      emitter_id: "stock-runtime",
      emitter_epoch: 1,
      source_seq: event.seq,
      observed_at: event.t_ms,
      received_at: event.t_ms,
    };
    const ref = event.item_ref;
    const agentItem =
      event.item_type !== undefined && ref !== undefined && !NOT_AGENT_WORK.has(event.item_type);
    if (agentItem && event.item_status === "completed") {
      return { ...base, kind: "action", label: `${event.item_type}: completed` };
    }
    if (agentItem && event.item_status === "running" && !started.has(ref)) {
      started.add(ref);
      return { ...base, kind: "action", label: `${event.item_type}: started` };
    }
    return { ...base, kind: "liveness", label: event.type, clock_offset_ms: 0 };
  });
}

export interface SilenceWindow {
  readonly from_ms: number;
  readonly to_ms: number;
  /** The event that ended the silence. */
  readonly ended_by: string;
}

/** Gaps of at least `minMs` with no persisted event of any kind, which is also no PM-visible event. */
export function silences(trace: LiveTrace, minMs: number): SilenceWindow[] {
  const windows: SilenceWindow[] = [];
  for (let i = 1; i < trace.events.length; i += 1) {
    const before = trace.events[i - 1];
    const after = trace.events[i];
    if (before === undefined || after === undefined || after.t_ms - before.t_ms < minMs) continue;
    windows.push({
      from_ms: before.t_ms,
      to_ms: after.t_ms,
      ended_by: after.item_type ? `${after.item_type} ${after.item_status}` : after.type,
    });
  }
  return windows;
}

/**
 * Live wait observations: the silence before each file change starts, which is the provider
 * writing the edit. Other items are visible work, not waits.
 */
export function liveWaitObservations(trace: LiveTrace, source: string): WaitObservation[] {
  const started = new Set<number>();
  const observations: WaitObservation[] = [];
  trace.events.forEach((event, index) => {
    const ref = event.item_ref;
    if (event.item_type !== "file_change" || ref === undefined || started.has(ref)) return;
    if (event.item_status !== "running") return;
    started.add(ref);
    // A node update announces the file change a millisecond or so before it; skip it.
    let before = index - 1;
    while (trace.events[before]?.type === "node.updated") before -= 1;
    const previous = trace.events[before];
    if (previous === undefined) return;
    observations.push({
      provenance: "live",
      source,
      class: "silence_before_file_change",
      duration_ms: event.t_ms - previous.t_ms,
    });
  });
  return observations;
}
