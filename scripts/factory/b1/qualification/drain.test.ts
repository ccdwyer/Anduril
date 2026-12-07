import type { FactoryEvent } from "@t3tools/contracts";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";

import {
  DRAIN_DONE_SQL,
  type DrainSend,
  drainOutcome,
  type DrainTrialRecord,
  renderDrainReport,
} from "./drain.ts";

let seq = 0;
const event = (payload: Record<string, unknown>): FactoryEvent =>
  ({ seq: ++seq, receivedAt: seq, kind: "steer", payload }) as unknown as FactoryEvent;

const sent = (label: DrainSend["label"], state: string, receiptOrder: number): DrainSend => ({
  label,
  commandId: `t-${label}`,
  answer: { deliveryState: "received", receiptOrder, answeredAtMs: 1 },
  stateBeforeLift: state,
  receiptOrder,
});

const changed = (mode: string, previousMode: string) => ({
  mode,
  answer: { changed: true, mode, previousMode },
});

const record = (overrides: Partial<DrainTrialRecord> = {}): DrainTrialRecord => ({
  trialId: "drill-drain-1",
  drill: "drain",
  driver: { commit: "36fe56a4f4", uncommitted: true },
  workloadHash: "hash",
  harness: "codex",
  model: "gpt-6-luna",
  status: "completed",
  startedAtMs: 0,
  holdCommandId: "t-hold",
  holdReads: (["before", "drain", "freeze", "lift"] as const).map((phase) => ({
    phase,
    state: "held",
  })),
  controls: [changed("drain", "open"), changed("freeze", "drain"), changed("open", "freeze")],
  stock: {
    requests: { before: 1, after: 1 },
    stockThreads: { before: 0, after: 1 },
    status: "completed",
  },
  sends: [
    sent("under_drain", "delivered", 2),
    sent("open_turn_under_freeze", "waiting_on_tool", 3),
    sent("new_turn_1", "received", 4),
    sent("new_turn_2", "received", 5),
  ],
  liftCompleted: true,
  newTurnTrigger: "done_seen",
  turnStarts: [{ seq: 0, attemptId: "att:1", turnEpoch: 1 }],
  events: [
    event({ type: "control.changed", mode: "drain" }),
    event({ type: "control.changed", mode: "freeze" }),
    event({ type: "steer.routed", commandId: "t-open_turn_under_freeze", nextTurn: false }),
    event({ type: "control.changed", mode: "open" }),
    event({ type: "steer.routed", commandId: "t-new_turn_1" }),
    event({ type: "steer.routed", commandId: "t-new_turn_2" }),
  ],
  applications: [],
  blindPeriods: [],
  ...overrides,
});

describe("drain during an active run (§ 3.7, B1-18, Fable Q5)", () => {
  it("holds when every visible part of the control set holds", () => {
    const outcome = drainOutcome(record());
    assert.deepStrictEqual(
      outcome.holds.filter((each) => !each.ok),
      [],
    );
    assert.isTrue(outcome.passed);
  });

  it("fails a new factory request under drain, a held open-turn steer and a lost hold", () => {
    const outcome = drainOutcome(
      record({
        stock: {
          requests: { before: 1, after: 2 },
          stockThreads: { before: 0, after: 0 },
          status: "completed",
        },
        sends: [
          sent("under_drain", "delivered", 2),
          sent("open_turn_under_freeze", "received", 3),
          sent("new_turn_1", "delivered", 4),
          sent("new_turn_2", "received", 5),
        ],
        holdReads: [
          { phase: "before", state: "held" },
          { phase: "drain", state: "held" },
          { phase: "freeze", state: "released" },
          { phase: "lift", state: "released" },
        ],
      }),
    );
    assert.isFalse(outcome.passed);
    assert.deepInclude(outcome.holds, {
      part: "no new factory request under drain; the thread kept stock",
      ok: false,
      why: "factory requests 1 to 2, stock threads 0 to 0",
    });
    assert.deepInclude(outcome.holds, {
      part: "a steer into the open turn still goes under freeze",
      ok: false,
      why: "stored received",
    });
    assert.deepInclude(outcome.holds, {
      part: "Sends needing a new turn start none under freeze",
      ok: false,
      why: "delivered, received before the lift; 0 ended under freeze",
    });
    assert.deepInclude(outcome.holds, {
      part: "the hold kept through drain, freeze and lift",
      ok: false,
      why: "before held, drain held, freeze released, lift released",
    });
  });

  it("fails a lift that routes out of receipt order or does not complete, and a refused loosen", () => {
    const outcome = drainOutcome(
      record({
        controls: [
          changed("drain", "open"),
          changed("freeze", "drain"),
          { mode: "open", answer: { refused: "loosen_needs_owner" } },
        ],
        events: [
          event({ type: "control.changed", mode: "drain" }),
          event({ type: "control.changed", mode: "freeze" }),
          event({ type: "control.changed", mode: "open" }),
          event({ type: "steer.routed", commandId: "t-new_turn_2" }),
          event({ type: "steer.routed", commandId: "t-new_turn_1" }),
        ],
        liftCompleted: false,
      }),
    );
    assert.deepInclude(outcome.holds, {
      part: "drain, freeze and lift each set",
      ok: false,
      why: "drain set, freeze set, open refused (loosen_needs_owner)",
    });
    assert.deepInclude(outcome.holds, {
      part: "the lift releases held Sends in receipt order",
      ok: false,
      why: "released 2 of 2, out of order",
    });
    const unseen = drainOutcome(
      record({
        events: record().events.filter(
          (each) => (each.payload as { mode?: string }).mode !== "open",
        ),
      }),
    );
    assert.deepInclude(unseen.holds, {
      part: "control.changed reached the request for each change",
      ok: false,
      why: "seen drain, freeze",
    });
    assert.deepInclude(unseen.holds, {
      part: "the lift releases held Sends in receipt order",
      ok: false,
      why: "released 0 of 2",
    });
    assert.deepInclude(outcome.holds, { part: "the lift completed", ok: false, why: "lift false" });
  });

  it("holds Claude's live shape: continuations recorded under freeze, refused only after the lift", () => {
    const outcome = drainOutcome(
      record({
        sends: [
          sent("under_drain", "waiting_on_tool", 2),
          sent("open_turn_under_freeze", "waiting_on_tool", 3),
          sent("new_turn_1", "routed", 4),
          sent("new_turn_2", "routed", 5),
        ],
        events: [
          event({ type: "control.changed", mode: "drain" }),
          event({ type: "control.changed", mode: "freeze" }),
          event({ type: "steer.routed", commandId: "t-open_turn_under_freeze", nextTurn: false }),
          event({ type: "steer.continued", commandId: "t-new_turn_1" }),
          event({ type: "steer.continued", commandId: "t-new_turn_2" }),
          event({ type: "control.changed", mode: "open" }),
          event({ type: "steer.blocked", commandId: "t-new_turn_1", reason: "adapter_refused" }),
          event({ type: "steer.blocked", commandId: "t-new_turn_2", reason: "adapter_refused" }),
        ],
      }),
    );
    assert.deepStrictEqual(
      outcome.holds.filter((each) => !each.ok),
      [],
    );
    // A continuation that ended before the lift started a turn under freeze.
    const early = drainOutcome(
      record({
        events: [
          event({ type: "control.changed", mode: "drain" }),
          event({ type: "control.changed", mode: "freeze" }),
          event({ type: "steer.blocked", commandId: "t-new_turn_1", reason: "adapter_refused" }),
          event({ type: "control.changed", mode: "open" }),
          event({ type: "steer.routed", commandId: "t-new_turn_2" }),
        ],
      }),
    );
    assert.deepInclude(early.holds, {
      part: "Sends needing a new turn start none under freeze",
      ok: false,
      why: "received, received before the lift; 1 ended under freeze",
    });
  });

  it("fails a turn started under freeze, a continued open-turn steer and a hold-only lift (Sol R2)", () => {
    // S8: the run's own turn started before the freeze; a later one started while frozen.
    const base = record();
    const freezeSeq = base.events.find(
      (each) => (each.payload as { mode?: string }).mode === "freeze",
    )!.seq;
    const started = drainOutcome({
      ...base,
      turnStarts: [
        { seq: 0, attemptId: "att:1", turnEpoch: 1 },
        { seq: freezeSeq + 0.5, attemptId: "att:1", turnEpoch: 2 },
      ],
    });
    assert.deepInclude(started.holds, {
      part: "no turn starts under freeze",
      ok: false,
      why: "1 turns started under freeze",
    });
    // S6: delivered, but by the continuation path, is not a steer into the open turn.
    const continuedOpen = drainOutcome(
      record({
        events: [
          ...base.events,
          event({ type: "steer.continued", commandId: "t-open_turn_under_freeze" }),
        ],
      }),
    );
    assert.deepInclude(continuedOpen.holds, {
      part: "a steer into the open turn still goes under freeze",
      ok: false,
      why: "stored waiting_on_tool",
    });
    // Sol R3 S6: routed straight to a new turn, with no continuation event, is not the open turn.
    const nextTurn = drainOutcome(
      record({
        events: base.events.map((each) =>
          (each.payload as { commandId?: string }).commandId === "t-open_turn_under_freeze"
            ? event({ ...(each.payload as object), nextTurn: true })
            : each,
        ),
      }),
    );
    assert.isFalse(
      nextTurn.holds.find(
        (each) => each.part === "a steer into the open turn still goes under freeze",
      )!.ok,
    );
    // S10: hold events after the lift are not the held Sends resuming.
    const holdOnly = drainOutcome(
      record({
        events: [
          ...base.events.filter(
            (each) => (each.payload as { type: string }).type !== "steer.routed",
          ),
          event({ type: "hold.released", commandId: "t-new_turn_1" }),
          event({ type: "hold.released", commandId: "t-new_turn_2" }),
        ],
      }),
    );
    assert.deepInclude(holdOnly.holds, {
      part: "the lift releases held Sends in receipt order",
      ok: false,
      why: "released 0 of 2",
    });
    // A Send never made is reported as such, not as out of order.
    const unsent = drainOutcome(
      record({ newTurnTrigger: "missed", sends: base.sends.slice(0, 2) }),
    );
    assert.deepInclude(unsent.holds, {
      part: "the lift releases held Sends in receipt order",
      ok: false,
      why: "not sent",
    });
  });

  it("names the new-turn legs not evaluable when both Sends found the step ended", () => {
    const record_ = record({
      sends: [
        sent("under_drain", "delivered", 2),
        sent("open_turn_under_freeze", "delivered", 3),
        sent("new_turn_1", "undeliverable", 4),
        sent("new_turn_2", "undeliverable", 5),
      ],
      events: [
        ...record().events.filter(
          (each) => !(each.payload as { commandId?: string }).commandId?.startsWith("t-new_turn"),
        ),
        event({ type: "steer.undeliverable", commandId: "t-new_turn_1", reason: "step_ended" }),
        event({ type: "steer.undeliverable", commandId: "t-new_turn_2", reason: "step_ended" }),
      ],
    });
    const outcome = drainOutcome(record_);
    assert.isTrue(outcome.passed);
    assert.isFalse(outcome.holds.some((each) => each.part.includes("new turn")));
    assert.include(
      renderDrainReport([record_]),
      "; not evaluable: Sends needing a new turn held under freeze and routed by the lift (both found the step ended: no live continuation on this build, B1-14).",
    );
    // Sol S7: undeliverable for another reason is not the build limit; the legs are judged.
    const other = drainOutcome(
      record({
        ...record_,
        events: record_.events.map((each) =>
          (each.payload as { type: string }).type === "steer.undeliverable"
            ? event({ ...(each.payload as object), reason: "target_kept_changing" })
            : each,
        ),
      }),
    );
    assert.deepStrictEqual(other.notEvaluable, []);
    assert.isFalse(other.passed);
    // One Send routed early is a freeze failure, not a build limit.
    const leaked = drainOutcome(
      record({ sends: [...record_.sends.slice(0, 3), sent("new_turn_2", "routed", 5)] }),
    );
    assert.isFalse(leaked.passed);
    assert.deepStrictEqual(leaked.notEvaluable, []);
  });

  it("reports each trial and what it cannot show yet", () => {
    const report = renderDrainReport([
      record(),
      record({ trialId: "drill-drain-2", notSent: "no tool wait seen", stock: null, sends: [] }),
    ]);
    assert.include(report, "- drain: 1 of 2 trials held what the driver can see (2 needed).");
    assert.include(report, "  - drill-drain-1: held.");
    assert.include(
      report,
      "  - drill-drain-2: **did not hold**; not sent: no tool wait seen; failed:",
    );
    assert.include(
      report,
      "- Not evaluable yet: claims under drain and freeze (needs Steering's publication fixture); recovery under drain (no recovery is exercised). No trial is scored.",
    );
  });
});

describe("drain DONE trigger (Sol S11)", () => {
  const fires = (command: string, last: string): boolean => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec(`CREATE TABLE factory_attempts (attempt_id TEXT, run_id TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items (
        run_id TEXT, type TEXT, status TEXT, ordinal INTEGER, payload_json TEXT);
      INSERT INTO factory_attempts VALUES ('a:1', 'run:1');`);
    const item = db.prepare(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES ('run:1', ?, 'completed', ?, ?)",
    );
    item.run("command_execution", 1, JSON.stringify({ input: command }));
    item.run("assistant_message", 2, JSON.stringify({ text: last }));
    const seen = db.prepare(DRAIN_DONE_SQL).get("a:1") !== undefined;
    db.close();
    return seen;
  };

  it("fires on DONE alone on the last line after the third hold command", () => {
    assert.isTrue(fires("node scripts/hold.mjs 20 3", "All three ran.\nDONE."));
    assert.isTrue(fires("/bin/zsh -lc 'node scripts/hold.mjs 20 3'", "DONE"));
  });

  it("does not fire on a lowercase done", () => {
    assert.isFalse(fires("node scripts/hold.mjs 20 3", "All three ran.\ndone"));
  });

  it("does not count hold.mjs 20 30 as the third hold command", () => {
    assert.isFalse(fires("node scripts/hold.mjs 20 30", "DONE"));
  });
});
