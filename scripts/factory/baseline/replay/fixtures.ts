/**
 * Factory baseline A-6 and A-7 fixtures. Every fixture here is fabricated: no event, label or
 * timing is copied from a private trace. Live measurements live in captures/, never here.
 * Times are milliseconds relative to each fixture's anchor.
 */
import type { Fixture, TraceEvent } from "./player.ts";

interface Spec extends Partial<Omit<TraceEvent, "observed_at" | "received_at">> {
  /** Coordinator receive time. */
  readonly at: number;
  readonly kind: TraceEvent["kind"];
  /** Runner time without clock offset; defaults to `at`. */
  readonly sent?: number;
}

const s = (seconds: number) => seconds * 1000;

/** Assigns emitter sequence numbers in runner-send order and applies the runner clock offset. */
export function build(
  fixtureId: string,
  specs: ReadonlyArray<Spec>,
  options: { readonly clockOffsetMs?: number } = {},
): TraceEvent[] {
  const offset = options.clockOffsetMs ?? 0;
  const sendOrder = specs
    .map((spec, index) => ({ spec, index }))
    .toSorted(
      (a, b) => (a.spec.sent ?? a.spec.at) - (b.spec.sent ?? b.spec.at) || a.index - b.index,
    );
  const nextSeq = new Map<string, number>();
  const seqByIndex = new Map<number, number>();
  for (const { spec, index } of sendOrder) {
    if (spec.source_seq !== undefined) continue;
    const key = `${spec.emitter_id ?? "runner-1"}#${spec.emitter_epoch ?? 1}`;
    const seq = (nextSeq.get(key) ?? 0) + 1;
    nextSeq.set(key, seq);
    seqByIndex.set(index, seq);
  }
  return specs.map((spec, index) => {
    const { at, sent, ...rest } = spec;
    return {
      event_id: `${fixtureId}-${index + 1}`,
      step_id: "step-1",
      attempt_id: "attempt-1",
      turn_epoch: 1,
      emitter_id: "runner-1",
      emitter_epoch: 1,
      source_seq: seqByIndex.get(index) ?? 0,
      label: rest.kind,
      ...rest,
      observed_at: (sent ?? at) + offset,
      received_at: at,
      ...(rest.kind === "liveness" && rest.clock_offset_ms === undefined
        ? { clock_offset_ms: offset }
        : {}),
    };
  });
}

/** A connected runner checks in every 10 seconds (plan section 3.3). */
function checkIns(fromS: number, toS: number, extra: Partial<Spec> = {}): Spec[] {
  const specs: Spec[] = [];
  for (let t = fromS; t <= toS; t += 10) {
    specs.push({ at: s(t), kind: "liveness", label: "check-in", ...extra });
  }
  return specs;
}

const sortByReceipt = (specs: Spec[]) => specs.toSorted((a, b) => a.at - b.at);

export const writeSilence: Fixture = {
  id: "write-silence",
  provenance: "synthetic",
  ticket: "A-6",
  description:
    "Useful work hidden inside one phase: the builder announces a write phase, then emits only check-ins for over six minutes until the phase ends.",
  anchor_ms: 0,
  events: build(
    "write-silence",
    sortByReceipt([
      { at: s(-20), kind: "action", label: "checkout: worktree ready" },
      { at: s(0), kind: "action", label: "write: began editing" },
      ...checkIns(-20, 400),
      { at: s(401), kind: "action", label: "write: finished, 3 files changed" },
    ]),
  ),
  expect: [
    { at_s: 15, state: "working", last_action: "write: began editing", action_age_s: 15 },
    { at_s: 30, state: "waiting_unknown", last_action: "write: began editing", action_age_s: 30 },
    { at_s: 120, state: "waiting_unknown", last_action: "write: began editing", action_age_s: 120 },
    // Register § 3.3: unclassified silence warns at 240 s.
    {
      at_s: 240,
      state: "longer_than_usual",
      last_action: "write: began editing",
      action_age_s: 240,
    },
  ],
};

/** 17 builds and 16 verifies with one repeating failure, compressed from a day to 160 seconds. */
function verifyBuildCycle(): Spec[] {
  const specs: Spec[] = [];
  for (let i = 0; i < 33; i += 1) {
    const round = Math.floor(i / 2) + 1;
    specs.push(
      i % 2 === 0
        ? { at: s(i * 5), kind: "action", label: `build: started #${round}` }
        : {
            at: s(i * 5),
            kind: "action",
            label: `verify: #${round} failed criterion 2`,
            failure_signature: "verify:criterion-2:filters-reset",
          },
    );
  }
  return specs;
}

export const verifyBuildLoop: Fixture = {
  id: "verify-build-loop",
  provenance: "synthetic",
  ticket: "A-6",
  description:
    "Plenty of activity without useful progress: 17 build and 16 verify actions repeat one failure signature. The real cycle spanned a day; this fixture compresses it and preregisters a 90 second step deadline.",
  anchor_ms: 0,
  step_deadlines: { "step-1": s(90) },
  events: build("verify-build-loop", sortByReceipt([...verifyBuildCycle(), ...checkIns(0, 160)])),
  expect: [
    { at_s: 15, state: "working", last_action: "verify: #2 failed criterion 2", action_age_s: 0 },
    { at_s: 30, state: "working", last_action: "build: started #4", action_age_s: 0 },
    { at_s: 120, state: "appears_stuck", last_action: "build: started #13", action_age_s: 0 },
  ],
};

export const quietBuild: Fixture = {
  id: "quiet-build",
  provenance: "synthetic",
  ticket: "A-6",
  description:
    "Legitimate quiet work: a classified link wait with no output for 150 seconds, inside its warning threshold, then success.",
  anchor_ms: 0,
  events: build(
    "quiet-build",
    sortByReceipt([
      { at: s(-5), kind: "action", label: "build: submitted" },
      {
        at: s(0),
        kind: "wait_opened",
        label: "wait: link",
        wait: {
          id: "link",
          class: "build_link",
          unblocker: "Xcode link",
          warn_ms: s(180),
          deadline_ms: s(600),
        },
      },
      ...checkIns(-10, 160),
      { at: s(150), kind: "wait_closed", label: "wait: link closed", wait_id: "link" },
      { at: s(151), kind: "action", label: "build: linked" },
    ]),
  ),
  expect: [
    { at_s: 15, state: "waiting_on", waiting_on: "Xcode link", last_action: "build: submitted" },
    { at_s: 30, state: "waiting_on", waiting_on: "Xcode link", last_action: "build: submitted" },
    { at_s: 120, state: "waiting_on", waiting_on: "Xcode link", action_age_s: 125 },
  ],
};

export const deadWorker: Fixture = {
  id: "dead-worker",
  provenance: "synthetic",
  ticket: "A-6",
  description:
    "The runner process dies right after its anchor check-in. Nothing else arrives: no check-ins, no exit report.",
  anchor_ms: 0,
  events: build(
    "dead-worker",
    sortByReceipt([
      ...checkIns(-30, 0),
      { at: s(-2), kind: "action", label: "install: build on simulator" },
    ]),
  ),
  expect: [
    { at_s: 15, state: "working", last_action: "install: build on simulator", action_age_s: 17 },
    { at_s: 30, state: "contact_lost", last_action: "install: build on simulator" },
    {
      at_s: 120,
      state: "contact_lost",
      last_action: "install: build on simulator",
      action_age_s: 122,
    },
  ],
};

export const hungWorker: Fixture = {
  id: "hung-worker",
  provenance: "synthetic",
  ticket: "A-6",
  description:
    "The runner stays connected but its test run hangs: check-ins continue, the wait passes its 60 second deadline, and probes report no progress.",
  anchor_ms: 0,
  events: build(
    "hung-worker",
    sortByReceipt([
      { at: s(-3), kind: "action", label: "test: started" },
      {
        at: s(0),
        kind: "wait_opened",
        label: "wait: test run",
        wait: {
          id: "tests",
          class: "test_run",
          unblocker: "test run",
          warn_ms: s(45),
          deadline_ms: s(60),
        },
      },
      ...checkIns(-10, 60),
      ...checkIns(70, 200, { probe: "no_progress" }),
    ]),
  ),
  expect: [
    { at_s: 15, state: "waiting_on", waiting_on: "test run" },
    { at_s: 30, state: "waiting_on", waiting_on: "test run" },
    { at_s: 120, state: "appears_stuck", last_action: "test: started", action_age_s: 123 },
  ],
};

const guiSteps = [
  "gui: launch app",
  "gui: tap Filters",
  "gui: select Red",
  "gui: open item",
  "gui: tap Back",
  "evidence: filters still selected",
];

export const guiInteraction: Fixture = {
  id: "gui-interaction",
  provenance: "synthetic",
  ticket: "A-6",
  description:
    "Visible GUI interaction: the agent drives a simulator with an action every 6 seconds. The runner clock is 1.5 seconds ahead, inside tolerance, so ages are corrected.",
  anchor_ms: 0,
  events: build(
    "gui-interaction",
    sortByReceipt([
      ...Array.from({ length: 26 }, (_, i): Spec => {
        const label = guiSteps[i % guiSteps.length] ?? "gui: step";
        return { at: s(i * 6), kind: label.startsWith("evidence") ? "evidence" : "action", label };
      }),
      ...checkIns(0, 150),
    ]),
    { clockOffsetMs: 1_500 },
  ),
  expect: [
    { at_s: 15, state: "working", last_action: "gui: select Red", action_age_s: 3 },
    {
      at_s: 30,
      state: "working",
      last_action: "evidence: filters still selected",
      action_age_s: 0,
    },
    { at_s: 120, state: "working", last_action: "gui: select Red", action_age_s: 0 },
  ],
};

export const bufferedOldAction: Fixture = {
  id: "buffered-old-action",
  provenance: "synthetic",
  ticket: "A-7",
  description:
    "A runner reconnects after 15 minutes offline. A fresh check-in arrives first, then a ten-minute-old buffered action. The action must show its true age.",
  anchor_ms: 0,
  events: build(
    "buffered-old-action",
    sortByReceipt([
      { at: s(-900), kind: "liveness", label: "check-in" },
      { at: s(-900), kind: "action", label: "build: started" },
      { at: s(0), kind: "liveness", label: "check-in after reconnect" },
      { at: s(1), sent: s(-600), kind: "action", label: "build: linked", replayed: true },
      ...checkIns(10, 130),
    ]),
  ),
  expect: [
    { at_s: 15, state: "longer_than_usual", last_action: "build: linked", action_age_s: 615 },
    { at_s: 30, state: "longer_than_usual", last_action: "build: linked", action_age_s: 630 },
    { at_s: 120, state: "longer_than_usual", last_action: "build: linked", action_age_s: 720 },
  ],
};

export const deliveryEdgeCases: Fixture = {
  id: "delivery-edge-cases",
  provenance: "synthetic",
  ticket: "A-7",
  description:
    "Out-of-order and duplicate arrival, a wait closed before it opened, a claimed then confirmed external effect, an unknown event, a runner restart with an unmeasured clock, and a late event from the superseded epoch.",
  anchor_ms: 0,
  events: [
    ...build("delivery-edge-cases", [
      { at: s(0), kind: "liveness", label: "check-in" },
      { at: s(10), kind: "liveness", label: "check-in" },
      // Sent in order a then b, received b then a.
      { at: s(14), sent: s(10), kind: "action", label: "edit: a" },
      { at: s(13), sent: s(12), kind: "action", label: "edit: b" },
      { at: s(16), kind: "effect", label: "push: claimed", effect_state: "claimed" },
      { at: s(17), kind: "unknown", label: "provider: unmapped event" },
    ]),
    // Duplicate resend of "edit: b" (same emitter, epoch and source sequence).
    {
      event_id: "delivery-edge-cases-dup",
      step_id: "step-1",
      attempt_id: "attempt-1",
      turn_epoch: 1,
      emitter_id: "runner-1",
      emitter_epoch: 1,
      source_seq: 4,
      observed_at: s(12),
      received_at: s(15),
      kind: "action",
      label: "edit: b (resent)",
    },
    ...build(
      "delivery-edge-cases-epoch2",
      [
        { at: s(20), kind: "liveness", label: "check-in after restart", clock_offset_ms: null },
        { at: s(21), kind: "action", label: "edit: c" },
        // A short wait whose close arrives before its open.
        {
          at: s(23),
          sent: s(22),
          kind: "wait_closed",
          label: "wait: lint closed",
          wait_id: "lint",
        },
        {
          at: s(24),
          sent: s(21.5),
          kind: "wait_opened",
          label: "wait: lint",
          wait: {
            id: "lint",
            class: "lint",
            unblocker: "lint",
            warn_ms: s(60),
            deadline_ms: s(120),
          },
        },
        { at: s(25), kind: "effect", label: "push: confirmed", effect_state: "confirmed" },
        ...checkIns(30, 130, { clock_offset_ms: null }),
      ],
      {},
    ).map((event) => ({ ...event, emitter_epoch: 2 })),
    // Late: the superseded epoch-1 process still reports an action after the restart.
    {
      event_id: "delivery-edge-cases-late",
      step_id: "step-1",
      attempt_id: "attempt-1",
      turn_epoch: 1,
      emitter_id: "runner-1",
      emitter_epoch: 1,
      source_seq: 7,
      observed_at: s(18),
      received_at: s(22),
      kind: "action",
      label: "edit: stale",
    },
  ],
  expect: [
    { at_s: 15, state: "working", last_action: "edit: b", action_age_s: 3 },
    { at_s: 30, state: "working", last_action: "push: confirmed", action_age_s: "unknown" },
    {
      at_s: 120,
      state: "waiting_unknown",
      last_action: "push: confirmed",
      action_age_s: "unknown",
    },
  ],
};

export const FIXTURES: ReadonlyArray<Fixture> = [
  writeSilence,
  verifyBuildLoop,
  quietBuild,
  deadWorker,
  hungWorker,
  guiInteraction,
  bufferedOldAction,
  deliveryEdgeCases,
];
