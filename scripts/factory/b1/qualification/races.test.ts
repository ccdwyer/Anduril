// @effect-diagnostics nodeBuiltinImport:off - Throwaway folders for the transcript clean-up guard.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { FactoryEvent } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import type { ApplicationRow } from "./applied.ts";
import { applicationRows, removeClaudeTranscripts } from "./driver.ts";
import {
  checkWorkload,
  continuedIntoNewTurn,
  type EndOfTurnEvidence,
  endOfTurnEligibility,
  midStepCorrections,
  raceOutcome,
  type RaceTrialRecord,
  readEndOfTurnEvidence,
  renderRaceReport,
} from "./races.ts";
import { type SendRecord, type SteerTrialRecord, summarizeSteering } from "./steering.ts";

let seq = 0;
const event = (receivedAt: number, payload: Record<string, unknown>): FactoryEvent =>
  ({ seq: ++seq, receivedAt, kind: "steer", payload }) as unknown as FactoryEvent;

const verdict = (commandId: string, overrides: Partial<ApplicationRow> = {}): ApplicationRow => ({
  commandId,
  deliveryId: "d1",
  stepId: "step:1",
  state: "decided",
  verdict: "applied",
  cause: null,
  blindSource: null,
  readOnlySkipped: 0,
  citationSeen: true,
  ...overrides,
});

const race = (overrides: Partial<RaceTrialRecord>): RaceTrialRecord => ({
  trialId: "race-test",
  raceClass: "mid_tool",
  workloadHash: "hash",
  harness: "codex",
  model: "gpt-6-luna",
  status: "completed",
  commandId: "race-test",
  sentAtMs: [14_000],
  tool: { waitId: "item:a", openedAt: 10_000 },
  answers: [{ deliveryState: "routed", receiptOrder: 1, answeredAtMs: 14_010 }],
  onReturn: null,
  commandRows: 1,
  events: [
    event(14_005, { type: "steer.received", commandId: "race-test" }),
    event(14_006, {
      type: "steer.waiting_on_tool",
      commandId: "race-test",
      deadlineAtMs: 40_000,
    }),
    event(30_000, { type: "steer.delivered", commandId: "race-test" }),
  ],
  check: checkWorkload("CHECK-1\n", "CHECK-1"),
  startedAtMs: 9_000,
  commandStepId: "step:1",
  applications: [verdict("race-test")],
  blindPeriods: [],
  ...overrides,
});

describe("race matrix outcomes (register § 3.6, Fable Q4 condition 4)", () => {
  it("holds a mid-tool trial sent inside the window with the workload check passing", () => {
    assert.isTrue(raceOutcome(race({})).passed);
  });

  it("needs Applied, in the same step and once; not determined is not Applied", () => {
    const undetermined = raceOutcome(
      race({
        applications: [
          verdict("race-test", {
            verdict: "not_applied",
            cause: "not_determined",
            blindSource: "prune",
          }),
        ],
      }),
    );
    assert.deepInclude(undetermined.holds, {
      part: "Applied",
      ok: false,
      why: "not applied (not_determined, prune)",
    });
    const elsewhere = raceOutcome(
      race({ applications: [verdict("race-test", { stepId: "step:2" })] }),
    );
    assert.deepInclude(elsewhere.holds, {
      part: "applied in the same step",
      ok: false,
      why: "applied in step:2",
    });
    const twice = raceOutcome(
      race({
        raceClass: "duplicate",
        sentAtMs: [14_000, 14_300],
        answers: [
          { deliveryState: "routed", receiptOrder: 3, answeredAtMs: 14_010 },
          { deliveryState: "routed", receiptOrder: 3, answeredAtMs: 14_310 },
        ],
        applications: [verdict("race-test"), verdict("race-test", { deliveryId: "d2" })],
      }),
    );
    assert.deepInclude(twice.holds, { part: "applied once", ok: false, why: "2 applied" });
  });

  it("reports not determined by source and a prune overlapping a trial", () => {
    const report = renderRaceReport([
      race({
        applications: [
          verdict("race-test", {
            verdict: "not_applied",
            cause: "not_determined",
            blindSource: "start",
          }),
          verdict("race-test", {
            deliveryId: "d2",
            verdict: "not_applied",
            cause: "not_determined",
            blindSource: "unclassified",
          }),
        ],
        blindPeriods: [
          { scope: "global", source: "start", throughMs: 1_000 },
          { scope: "global", source: "prune", throughMs: 9_500 },
        ],
      }),
    ]);
    assert.include(
      report,
      "Not determined (not Applied), by blind source: start 1, prune 0, deletion 0, unclassified 1.",
    );
    assert.include(report, "Prunes overlapping a trial: race-test (pruned through");
    assert.include(report, "Applied proves acknowledgement only");
    assert.include(report, "Not applied, by cause: not_determined 2.");
    assert.include(report, "Read-only actions skipped, per trial: race-test 0.");
  });

  it("counts an unclassified hand-off apart, with whether the agent cited it", () => {
    const unbound = race({
      applications: [
        verdict("race-test", {
          verdict: "not_applied",
          cause: "not_determined",
          blindSource: "unclassified",
        }),
        verdict("race-test", {
          deliveryId: "d2",
          verdict: "not_applied",
          cause: "not_determined",
          blindSource: "unclassified",
          citationSeen: false,
        }),
      ],
    });
    assert.deepInclude(raceOutcome(unbound).holds, {
      part: "Applied",
      ok: false,
      why: "not applied (not_determined, unclassified; the agent cited it) + not applied (not_determined, unclassified)",
    });
    assert.include(
      renderRaceReport([unbound]),
      "Unclassified (nothing bound the correction when its window closed): 2, of which the agent cited 1.",
    );
  });

  it("fails a trial whose workload check fails, even when delivery held", () => {
    for (const text of [null, "", "CHECK-1\nCHECK-1\n"]) {
      const outcome = raceOutcome(race({ check: checkWorkload(text, "CHECK-1") }));
      assert.isFalse(outcome.checkPassed);
      assert.isFalse(outcome.passed);
    }
  });

  it("fails a mid-tool Send outside 1 s after start to 5 s before the end", () => {
    const late = raceOutcome(race({ sentAtMs: [26_000] }));
    assert.deepInclude(late.holds, {
      part: "sent mid-tool",
      ok: false,
      why: "sent 16000 ms after the tool opened",
    });
  });

  it("checks a duplicate for one receipt answered twice and one delivery", () => {
    const duplicate = race({
      raceClass: "duplicate",
      sentAtMs: [14_000, 14_300],
      answers: [
        { deliveryState: "routed", receiptOrder: 3, answeredAtMs: 14_010 },
        { deliveryState: "routed", receiptOrder: 3, answeredAtMs: 14_310 },
      ],
    });
    assert.isTrue(raceOutcome(duplicate).passed);
    const twice = raceOutcome({
      ...duplicate,
      events: [
        ...duplicate.events,
        event(31_000, { type: "steer.delivered", commandId: "race-test" }),
      ],
    });
    assert.deepInclude(twice.holds, {
      part: "delivered at most once",
      ok: false,
      why: "2 deliveries",
    });
  });

  it("checks a reconnect for one command and the state learned on return", () => {
    const back = race({
      raceClass: "reconnect",
      onReturn: {
        answer: { deliveryState: "delivered", receiptOrder: 1, answeredAtMs: 45_000 },
        storedState: "delivered",
        rowsBeforeReturn: 1,
        answeredBeforeDrop: false,
      },
    });
    assert.isTrue(raceOutcome(back).passed);
    const stale = raceOutcome({
      ...back,
      onReturn: {
        answer: { deliveryState: "routed", answeredAtMs: 45_000 },
        storedState: "delivered",
        rowsBeforeReturn: 1,
        answeredBeforeDrop: false,
      },
    });
    assert.isFalse(stale.passed);
    // Sol B15 S2: the return created the only row, so the dropped Send never committed.
    const created = raceOutcome({ ...back, onReturn: { ...back.onReturn!, rowsBeforeReturn: 0 } });
    assert.deepInclude(created.holds, {
      part: "the dropped Send committed",
      ok: false,
      why: "0 rows before the return",
    });
    assert.isFalse(created.passed);
    const early = { ...back, onReturn: { ...back.onReturn!, answeredBeforeDrop: true } };
    assert.isTrue(raceOutcome(early).passed);
    assert.include(
      renderRaceReport([early]),
      "the first receipt reached the socket before the drop",
    );
    const report = renderRaceReport([back, { ...back, trialId: "race-2", check: null }]);
    assert.include(report, "- reconnect: 1 of 2 trials held what the driver can see");
    assert.include(report, "race-2: **did not hold**; applied; workload not checked");
  });

  it("fails a trial that never sent", () => {
    const outcome = raceOutcome(
      race({ commandId: null, sentAtMs: [], notSent: "no tool wait seen", check: null }),
    );
    assert.deepStrictEqual(outcome.holds, [{ part: "sent", ok: false, why: "no tool wait seen" }]);
  });
});

const endOfTurn = (overrides: Partial<EndOfTurnEvidence> = {}): EndOfTurnEvidence => ({
  sendInterval: { lo: 1_010, hi: 1_030 },
  window: { start: 1_000, end: 1_100 },
  targetAttemptId: "att:1",
  endedTurnEpoch: 1,
  deliveryState: "blocked",
  reason: "no_open_turn",
  retargetedFrom: null,
  continued: [],
  delivered: [],
  oldTurnAfterEnd: { late: 0, notLate: 0 },
  delivery: { deliveryId: null, continuedFromEpoch: null },
  newTurnEpochs: [],
  ...overrides,
});

const continuation = { deliveryId: "d2", attemptId: "att:1" };
const intoNewTurn = { deliveryId: "d2", attemptId: "att:1" };
/** The stored hand-off: delivery d2, continued from the ended epoch 1. */
const storedNewTurn = { deliveryId: "d2", continuedFromEpoch: 1 };

describe("end of turn (register § 3.6)", () => {
  it("is eligible only with the whole Send interval strictly inside the window", () => {
    assert.strictEqual(endOfTurnEligibility(endOfTurn()), "eligible");
    // Holding a boundary is inconclusive; wholly outside is a rerun.
    assert.strictEqual(
      endOfTurnEligibility(endOfTurn({ sendInterval: { lo: 990, hi: 1_010 } })),
      "inconclusive",
    );
    assert.strictEqual(
      endOfTurnEligibility(endOfTurn({ sendInterval: { lo: 1_000, hi: 1_020 } })),
      "inconclusive",
    );
    assert.strictEqual(
      endOfTurnEligibility(endOfTurn({ sendInterval: { lo: 1_101, hi: 1_120 } })),
      "rerun",
    );
    assert.strictEqual(
      endOfTurnEligibility(endOfTurn({ sendInterval: { lo: 900, hi: 990 } })),
      "rerun",
    );
    assert.strictEqual(endOfTurnEligibility(endOfTurn({ sendInterval: null })), "unknown");
    assert.strictEqual(
      endOfTurnEligibility(endOfTurn({ window: { start: 1_000, end: null } })),
      "unknown",
    );
    assert.strictEqual(endOfTurnEligibility(undefined), "unknown");
  });

  it("holds a continuation delivered in a newer epoch with old output late, and fails a refused one", () => {
    const base = {
      raceClass: "end_of_turn" as const,
      tool: null,
      events: [event(1_020, { type: "steer.received", commandId: "race-test" })],
    };
    const held = raceOutcome(
      race({
        ...base,
        endOfTurn: endOfTurn({
          deliveryState: "delivered",
          reason: null,
          continued: [continuation],
          delivered: [intoNewTurn],
          delivery: storedNewTurn,
          newTurnEpochs: [2],
          oldTurnAfterEnd: { late: 2, notLate: 0 },
        }),
      }),
    );
    assert.deepStrictEqual(
      held.holds.filter((each) => !each.ok),
      [],
    );
    assert.isTrue(held.passed);
    // Sol S3: a delivery of another hand-off, or a stored hand-off in the old epoch, is not the
    // continuation. Steering events carry no epoch, so the stored row gives it (Sol R2 S3).
    // Sol R3 S3: a continuation clears the delivery's epoch, so a newer turn start proves it.
    for (const [delivered, delivery, newTurnEpochs] of [
      [{ ...intoNewTurn, deliveryId: "d1" }, storedNewTurn, [2]],
      [intoNewTurn, { ...storedNewTurn, continuedFromEpoch: 0 }, [2]],
      [intoNewTurn, { ...storedNewTurn, deliveryId: "d3" }, [2]],
      [intoNewTurn, storedNewTurn, []],
    ] as const) {
      const other = raceOutcome(
        race({
          ...base,
          endOfTurn: endOfTurn({
            continued: [continuation],
            delivered: [delivered],
            delivery,
            newTurnEpochs,
          }),
        }),
      );
      assert.isFalse(
        other.holds.find((each) => each.part === "same-step continuation in a new turn epoch")!.ok,
      );
    }
    // Sol S3: old-turn output must be seen and stored late; none seen shows nothing.
    const quiet = raceOutcome(
      race({
        ...base,
        endOfTurn: endOfTurn({
          continued: [continuation],
          delivered: [intoNewTurn],
          delivery: storedNewTurn,
          newTurnEpochs: [2],
        }),
      }),
    );
    assert.deepInclude(quiet.holds, {
      part: "old-turn output stored late",
      ok: false,
      why: "no old-turn output seen after the end",
    });
    // This build refuses live continuation (B1-14), so the Send ends Blocked and the class fails.
    const refused = raceOutcome(race({ ...base, endOfTurn: endOfTurn() }));
    assert.isFalse(refused.passed);
    assert.deepInclude(refused.holds, {
      part: "same-step continuation in a new turn epoch",
      ok: false,
      why: "0 continuations, 0 deliveries; ended blocked (no_open_turn)",
    });
    assert.deepInclude(refused.holds, {
      part: "old-turn output stored late",
      ok: false,
      why: "no continuation, so no old turn to check",
    });
    // Live, Claude: the continuation was attempted, then the adapter refused it (Fable 07:15 UTC).
    const attempted = race({
      ...base,
      endOfTurn: endOfTurn({ continued: [continuation], reason: "adapter_refused" }),
    });
    assert.include(
      renderRaceReport([attempted]),
      "**Not met: continuation refused (B1-14)** in 1 of 1 trials.",
    );
    // Sol S5: no Send, or no evidence, is not reported as a refusal.
    const unsent = race({
      ...base,
      commandId: null,
      sentAtMs: [],
      notSent: "no attempt registered",
    });
    assert.notInclude(renderRaceReport([unsent]), "Not met: continuation refused");
    const leaked = raceOutcome(
      race({
        ...base,
        endOfTurn: endOfTurn({
          continued: [continuation],
          delivered: [intoNewTurn],
          delivery: storedNewTurn,
          newTurnEpochs: [2],
          oldTurnAfterEnd: { late: 1, notLate: 1 },
        }),
      }),
    );
    assert.deepInclude(leaked.holds, {
      part: "old-turn output stored late",
      ok: false,
      why: "1 of 2 old-turn events not stored late",
    });
    const fellThrough = raceOutcome(
      race({
        ...base,
        endOfTurn: endOfTurn({
          continued: [continuation],
          delivered: [{ ...intoNewTurn, attemptId: "att:2" }],
          retargetedFrom: "att:1",
        }),
      }),
    );
    assert.deepInclude(fellThrough.holds, {
      part: "no fall-through to a later unrelated turn",
      ok: false,
      why: "delivered to att:2; retargeted from att:1",
    });
  });

  it("judges the receipt by the stored command and counts eligible trials only (Sol S1, S4)", () => {
    const base = { raceClass: "end_of_turn" as const, tool: null };
    // Codex live: the stored command is the durable receipt, whatever the events say.
    const stored = raceOutcome(race({ ...base, events: [], endOfTurn: endOfTurn() }));
    assert.deepInclude(stored.holds, { part: "one durable receipt", ok: true });
    const lost = raceOutcome(race({ ...base, commandRows: 0, endOfTurn: endOfTurn() }));
    assert.deepInclude(lost.holds, {
      part: "one durable receipt",
      ok: false,
      why: "0 stored commands, 1 receipts",
    });
    const passing = {
      ...base,
      events: [event(1_020, { type: "steer.received", commandId: "race-test" })],
      endOfTurn: endOfTurn({
        sendInterval: { lo: 990, hi: 1_010 },
        deliveryState: "delivered",
        continued: [continuation],
        delivered: [intoNewTurn],
        delivery: storedNewTurn,
        newTurnEpochs: [2],
        oldTurnAfterEnd: { late: 1, notLate: 0 },
      }),
    };
    assert.isTrue(raceOutcome(race(passing)).passed);
    // Inconclusive, so it is listed but not counted toward the 2.
    assert.include(
      renderRaceReport([race(passing)]),
      "- end_of_turn: 0 of 0 eligible trials held what the driver can see (2 needed).",
    );
  });

  it("reads the window from the ended provider turn, the hand-offs and the old turn's events", () => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE factory_events (seq INTEGER, event_json TEXT);
      CREATE TABLE factory_attempts (attempt_id TEXT, run_id TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items (run_id TEXT, provider_turn_id TEXT,
        type TEXT, updated_at TEXT);
      CREATE TABLE factory_steering_commands (command_id TEXT, delivery_state TEXT,
        blocked_reason TEXT, undeliverable_reason TEXT, retargeted_from_attempt_id TEXT,
        delivery_id TEXT, continued_from_epoch INTEGER);
      INSERT INTO factory_attempts VALUES ('att:1', 'run:1'), ('att:2', 'run:2');
      INSERT INTO orchestration_v2_projection_turn_items VALUES
        ('run:1', 'pt:1', 'assistant_message', '2026-12-07T10:00:00.100Z'),
        ('run:1', 'pt:1', 'assistant_message', '2026-12-07T10:00:00.400Z'),
        ('run:1', 'pt:2', 'assistant_message', '2026-12-07T10:00:09.000Z'),
        ('run:1', 'pt:1', 'command_execution', '2026-12-07T10:00:00.450Z'),
        ('run:2', 'pt:1', 'assistant_message', '2026-12-07T10:00:00.480Z');
      INSERT INTO factory_steering_commands VALUES
        ('cmd', 'delivered', NULL, NULL, NULL, 'd2', 1);
    `);
    const t0 = Date.parse("2026-12-07T10:00:00.000Z");
    const insert = db.prepare("INSERT INTO factory_events VALUES (?, ?)");
    const at = (
      ms: number,
      epoch: number | null,
      kind: string,
      late: boolean,
      payload: object,
    ) => ({
      attemptId: "att:1",
      turnEpoch: epoch,
      receivedAt: t0 + ms,
      kind,
      late,
      payload,
    });
    const rows = [
      at(500, 1, "action", false, { type: "action", itemKind: "turn.ended" }),
      // Same millisecond as the end, stored after it: still old-turn output (Sol S3).
      at(500, 1, "action", true, { type: "action", itemKind: "assistant_message" }),
      at(700, 1, "action", false, { type: "action", itemKind: "attempt.ended" }),
      // Steering events are appended with no turn epoch, as the server does.
      at(640, null, "steer", false, {
        type: "steer.continued",
        commandId: "cmd",
        attemptId: "att:1",
        deliveryId: "d2",
      }),
      at(790, 2, "action", false, { type: "action", itemKind: "turn.started" }),
      at(800, 2, "action", false, { type: "action", itemKind: "assistant_message" }),
      at(810, null, "steer", false, {
        type: "steer.delivered",
        commandId: "cmd",
        attemptId: "att:1",
        deliveryId: "d2",
      }),
    ];
    rows.forEach((row, index) => insert.run(index + 1, JSON.stringify({ ...row, seq: index + 1 })));
    const read = (providerTurnId: string | null) =>
      readEndOfTurnEvidence(db, {
        commandId: "cmd",
        targetAttemptId: "att:1",
        providerTurnId,
        sendInterval: { lo: t0 + 450, hi: t0 + 460 },
      });
    const evidence = read("pt:1");
    // Sol S2: without the provider turn, a later turn's text moves the start past the end.
    const unbound = read(null);
    db.close();
    assert.deepStrictEqual(evidence, {
      sendInterval: { lo: t0 + 450, hi: t0 + 460 },
      // The new turn's text and another run's text are not the window's start.
      window: { start: t0 + 400, end: t0 + 500 },
      targetAttemptId: "att:1",
      endedTurnEpoch: 1,
      deliveryState: "delivered",
      reason: null,
      retargetedFrom: null,
      continued: [{ deliveryId: "d2", attemptId: "att:1" }],
      delivered: [{ deliveryId: "d2", attemptId: "att:1" }],
      delivery: { deliveryId: "d2", continuedFromEpoch: 1 },
      newTurnEpochs: [2],
      // Markers and steer events are not old-turn output; the new epoch is not the old turn.
      oldTurnAfterEnd: { late: 1, notLate: 0 },
    });
    assert.strictEqual(endOfTurnEligibility(evidence), "eligible");
    // Read with the server's envelope (no epoch on steering events), a continuation still shows.
    assert.isTrue(continuedIntoNewTurn(evidence));
    assert.strictEqual(unbound.window.start, t0 + 9_000);
    assert.notStrictEqual(endOfTurnEligibility(unbound), "eligible");
  });
});

describe("mid-step corrections (R6 over R12's corrections, Fable Q4 condition 4)", () => {
  it("counts 2 per class, end of turn eligible only, Applied in its step with the check held", () => {
    const eligible = endOfTurn();
    const trials = [
      race({ trialId: "m1", startedAtMs: 1 }),
      race({ trialId: "m2", startedAtMs: 2 }),
      // Only the first 2 by start count.
      race({ trialId: "m3", startedAtMs: 3 }),
      race({ trialId: "d1", raceClass: "duplicate", startedAtMs: 1 }),
      race({
        trialId: "d2",
        raceClass: "duplicate",
        startedAtMs: 2,
        check: checkWorkload("", "CHECK-1"),
      }),
      race({
        trialId: "r1",
        raceClass: "reconnect",
        startedAtMs: 1,
        applications: [verdict("race-test", { stepId: "step:2" })],
      }),
      race({
        trialId: "e0",
        raceClass: "end_of_turn",
        startedAtMs: 0,
        endOfTurn: endOfTurn({ sendInterval: { lo: 990, hi: 1_010 } }),
      }),
      race({ trialId: "e1", raceClass: "end_of_turn", startedAtMs: 1, endOfTurn: eligible }),
    ];
    const counted = midStepCorrections(trials);
    assert.strictEqual(counted.counted, 4);
    assert.deepStrictEqual(
      counted.byClass.map((each) => [each.raceClass, each.taken, each.counted]),
      [
        ["mid_tool", 2, 2],
        ["duplicate", 2, 1],
        ["reconnect", 1, 0],
        ["end_of_turn", 1, 1],
        ["publication", 0, 0],
      ],
    );
    const report = renderRaceReport(trials);
    assert.include(
      report,
      "- Mid-step corrections (R6): 4 of 10, each Applied in its own step with the workload check holding; per class mid-tool 2, duplicate 1, reconnect 0, end of turn 1, publication 0. Classes with fewer than 2 trials to count: reconnect 1, end of turn 1, publication 0 (not run by this driver yet).",
    );
    assert.include(
      report,
      "  - Send inside the end-of-turn window: eligible 1, rerun 0, inconclusive 1, unknown 0. Only eligible trials count (§ 3.6).",
    );
    assert.include(report, "- No trial is scored. Publication is not run by this driver yet.");
  });
});

describe("R8 with the session offset (register § 5, D8)", () => {
  const send = (sentAtClientMs: number): SendRecord => ({
    commandId: "c1",
    requestId: "thread:1",
    stepId: "step:1",
    attemptId: "attempt:1",
    checkAtMs: 0,
    sentAtMs: 0,
    sentAtClientMs,
    snapshot: { waits: [], effects: [] },
    decision: { scored: true, causes: [] },
    answer: { deliveryState: "routed", holds: 1 },
  });
  const trial = (calibration: SteerTrialRecord["calibration"]): SteerTrialRecord => ({
    trialId: "r10-test",
    workloadHash: "hash",
    harness: "codex",
    model: "gpt-6-luna",
    status: "completed",
    ...(calibration === undefined ? {} : { calibration }),
    sends: [send(1_000)],
    skipped: [],
    events: [event(1_150, { type: "steer.received", commandId: "c1" })],
    compactions: [],
  });

  it("maps the client send with the offset and adds its uncertainty", () => {
    seq = 0;
    const start = { offsetMs: 100, uncertaintyMs: 2, at: 0 };
    const summary = summarizeSteering("codex", [trial({ start, end: { ...start, at: 9 } })]);
    // 1150 − (1000 + 100) + 2
    assert.strictEqual(summary.r8.p95Ms, 52);
  });

  it("refuses a session over 250 ms uncertainty and voids one whose offset moved", () => {
    seq = 0;
    const loose = { offsetMs: 0, uncertaintyMs: 300, at: 0 };
    const start = { offsetMs: 0, uncertaintyMs: 1, at: 0 };
    const summary = summarizeSteering("codex", [
      trial({ start: loose, end: loose }),
      trial({ start, end: { ...start, offsetMs: 400 } }),
      trial(undefined),
    ]);
    assert.strictEqual(summary.r8.n, 0);
    assert.strictEqual(summary.r8.refusedTrials, 2);
    assert.strictEqual(summary.r8.voidedTrials, 1);
  });
});

describe("Claude transcript clean-up", () => {
  it("removes only the pilot workload's own folder", () => {
    const projects = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "b1-projects-"));
    try {
      const own = NodePath.join(projects, "-private-tmp-t3-pilot-Ab12Cd34-workload");
      const other = NodePath.join(projects, "-Users-someone-project");
      NodeFS.mkdirSync(own);
      NodeFS.writeFileSync(NodePath.join(own, "session.jsonl"), "{}\n");
      NodeFS.mkdirSync(other);
      removeClaudeTranscripts("/private/tmp/t3-pilot.Ab12Cd34", projects);
      assert.isFalse(NodeFS.existsSync(own));
      // A home that is no pilot home names no folder to remove.
      removeClaudeTranscripts("/Users/someone/project/..", projects);
      assert.isTrue(NodeFS.existsSync(other));
    } finally {
      NodeFS.rmSync(projects, { recursive: true, force: true });
    }
  });
});

describe("steering's application rows", () => {
  it("reads citation_seen as cited, not cited, or still open", () => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    try {
      db.exec(`
        CREATE TABLE factory_attempts (attempt_id TEXT, step_id TEXT);
        CREATE TABLE factory_steering_applications (command_id TEXT, delivery_id TEXT,
          attempt_id TEXT, state TEXT, verdict TEXT, cause TEXT, blind_source TEXT,
          read_only_skipped INTEGER, citation_seen INTEGER, opened_at TEXT);
        INSERT INTO factory_attempts VALUES ('a1', 'step:1');
        INSERT INTO factory_steering_applications VALUES
          ('c1', 'd1', 'a1', 'decided', 'not_applied', 'not_determined', 'unclassified', 0, 1, '1'),
          ('c1', 'd2', 'a1', 'decided', 'not_applied', 'not_determined', 'unclassified', 0, 0, '2'),
          ('c1', 'd3', 'a1', 'open', NULL, NULL, NULL, 0, NULL, '3');
      `);
      assert.deepStrictEqual(
        applicationRows(db, "c1").map((row) => [row.deliveryId, row.stepId, row.citationSeen]),
        [
          ["d1", "step:1", true],
          ["d2", "step:1", false],
          ["d3", "step:1", null],
        ],
      );
    } finally {
      db.close();
    }
  });
});
