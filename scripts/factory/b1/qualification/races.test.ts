// oxlint-disable effecttsgo/node-builtin-import -- Throwaway folders for the transcript clean-up guard.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { FactoryEvent } from "@t3tools/contracts/factory";
import { assert, describe, it } from "@effect/vitest";

import type { ApplicationRow } from "./applied.ts";
import { applicationRows, removeClaudeTranscripts } from "./driver.ts";
import {
  checkWorkload,
  continuationPath,
  type EndOfTurnEvidence,
  endOfTurnEligibility,
  midStepCorrections,
  q8Outcome,
  raceOutcome,
  type RaceTrialRecord,
  duplicatesForFable,
  readContinuationWaits,
  readDeliveryAnomalies,
  renderDeliveryAnomalyLines,
  readEndOfTurnEvidence,
  renderContinuationWaitLines,
  renderQ8Report,
  renderRaceReport,
  renderSameConversationReport,
  stepEndedInWindow,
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
/** B1-14: delivered at the first turn of att:2, the step's next attempt. */
const intoNextAttempt = { deliveryId: "d2", attemptId: "att:2", level: "turn_started" };
/** The stored hand-off: delivery d2, continued from the ended epoch 1. */
const storedNewTurn = { deliveryId: "d2", continuedFromEpoch: 1, turnEpoch: null };
const linkedContinuation = {
  outcome: "dispatched",
  dispatched: { commandIncluded: true, runId: "run:2", queuedAheadRunIds: [] },
  linked: { attemptId: "att:2", cause: "continuation", sameStep: true, dispatchedRun: true },
  sameConversation: true,
};
/** Carried on into att:2, with old-turn output stored late. */
const nextAttempt = (overrides: Partial<EndOfTurnEvidence> = {}) =>
  endOfTurn({
    deliveryState: "delivered",
    reason: null,
    continued: [continuation],
    delivered: [intoNextAttempt],
    delivery: storedNewTurn,
    continuation: linkedContinuation,
    oldTurnAfterEnd: { late: 2, notLate: 0 },
    ...overrides,
  });
/** Condition (i)4: att:1 opened turn 2 itself and took the hand-off as an ordinary steer. */
const ownTurn = (overrides: Partial<EndOfTurnEvidence> = {}) =>
  endOfTurn({
    deliveryState: "delivered",
    reason: null,
    continued: [continuation],
    delivered: [{ deliveryId: "d3", attemptId: "att:1", level: "turn" }],
    delivery: { deliveryId: "d3", continuedFromEpoch: null, turnEpoch: 2 },
    newTurnEpochs: [2],
    continuation: {
      outcome: "rerouted",
      rowIncludesCommand: true,
      dispatched: null,
      linked: null,
      sameConversation: null,
    },
    oldTurnAfterEnd: { late: 1, notLate: 0 },
    ...overrides,
  });
const partOk = (evidence: EndOfTurnEvidence, name: string) =>
  raceOutcome(
    race({
      raceClass: "end_of_turn",
      tool: null,
      events: [event(1_020, { type: "steer.received", commandId: "race-test" })],
      endOfTurn: evidence,
    }),
  ).holds.find((each) => each.part === name)?.ok;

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

  it("holds a continuation into the step's next attempt (B1-14, Fable 15:39 UTC)", () => {
    const base = {
      raceClass: "end_of_turn" as const,
      tool: null,
      events: [event(1_020, { type: "steer.received", commandId: "race-test" })],
    };
    const held = raceOutcome(race({ ...base, endOfTurn: nextAttempt() }));
    assert.deepStrictEqual(
      held.holds.filter((each) => !each.ok),
      [],
    );
    assert.isTrue(held.passed);
    assert.strictEqual(continuationPath(nextAttempt()), "next_attempt");
    // Change A: a Send received after the turn ended joins its continuation with no
    // `steer.continued`; its stored row and the dispatch still show it (live Codex, 2026-12-07).
    assert.strictEqual(continuationPath(nextAttempt({ continued: [] })), "next_attempt");
    // Not shown: the dispatch without this command, no link, another level or attempt, or a
    // hand-off continued from another epoch.
    for (const other of [
      nextAttempt({
        continuation: {
          ...linkedContinuation,
          dispatched: { ...linkedContinuation.dispatched, commandIncluded: false },
        },
      }),
      nextAttempt({ continuation: { ...linkedContinuation, linked: null } }),
      nextAttempt({ delivered: [{ ...intoNextAttempt, level: "turn" }] }),
      nextAttempt({ delivered: [{ ...intoNextAttempt, attemptId: "att:3" }] }),
      nextAttempt({ delivery: { ...storedNewTurn, continuedFromEpoch: 0 } }),
      nextAttempt({ continuation: null }),
    ])
      assert.isFalse(partOk(other, "same-step continuation in a new turn epoch"));
    // Never a retry: cause continuation, the same step, the dispatched run.
    for (const linked of [
      { ...linkedContinuation.linked, cause: "retry" },
      { ...linkedContinuation.linked, sameStep: false },
      { ...linkedContinuation.linked, dispatchedRun: false },
    ])
      assert.isFalse(
        partOk(
          nextAttempt({ continuation: { ...linkedContinuation, linked } }),
          "linked as the step's next attempt with cause continuation",
        ),
      );
    // The same conversation, shown by the run's thread and upstream conversation.
    for (const [sameConversation, why] of [
      [false, "another thread or upstream conversation"],
      [null, "thread or upstream conversation not recorded"],
    ] as const)
      assert.deepInclude(
        raceOutcome(
          race({
            ...base,
            endOfTurn: nextAttempt({
              continuation: { ...linkedContinuation, sameConversation },
            }),
          }),
        ).holds,
        { part: "the same conversation", ok: false, why },
      );
    // Change B: any run queued ahead is a miss, and the report counts it.
    const queued = race({
      ...base,
      endOfTurn: nextAttempt({
        continuation: {
          ...linkedContinuation,
          dispatched: { ...linkedContinuation.dispatched, queuedAheadRunIds: ["run:0"] },
        },
      }),
    });
    assert.deepInclude(raceOutcome(queued).holds, {
      part: "no run queued ahead (Change B)",
      ok: false,
      why: "1 runs queued ahead",
    });
    assert.include(
      renderRaceReport([queued]),
      "Continuations with runs queued ahead (Change B; a miss in a scored trial): 1.",
    );
    assert.include(
      renderRaceReport([race({ ...base, endOfTurn: nextAttempt() })]),
      "Continued as the step's next attempt: 1 of 1 trials.",
    );
    // Fable 17:47 UTC: no old-turn output accepted as current is the pass; none seen passes, and
    // whether late storage was exercised is only reported.
    const none = race({
      ...base,
      endOfTurn: nextAttempt({ oldTurnAfterEnd: { late: 0, notLate: 0 } }),
    });
    assert.deepInclude(raceOutcome(none).holds, {
      part: "no old-turn output accepted as current",
      ok: true,
    });
    assert.include(
      renderRaceReport([none]),
      "  - Late storage exercised (a recorded fact, not a pass): 0 of 1 trials stored old-turn output late, 0 events in all. Late storage was not triggered in 1 of 1 trials; unit and ingestor tests cover late storage for now, and the stale-turn drill proves fencing once § 7 lands.",
    );
    assert.include(
      renderRaceReport([(({ endOfTurn: _, ...rest }) => rest)(none)]),
      "  - Late storage exercised (a recorded fact, not a pass): not known; evidence was not read in any of 1 trials.",
    );
    assert.include(
      renderRaceReport([(({ endOfTurn: _, ...rest }) => rest)(none), none]),
      "0 of the 1 trials whose evidence was read (not read in 1) stored old-turn output late, 0 events in all. Late storage was not triggered in 1 of 1 trials;",
    );
    assert.include(
      renderRaceReport([race({ ...base, endOfTurn: nextAttempt() })]),
      "  - Late storage exercised (a recorded fact, not a pass): 1 of 1 trials stored old-turn output late, 2 events in all.\n",
    );
    assert.deepInclude(
      raceOutcome(
        race({ ...base, endOfTurn: nextAttempt({ oldTurnAfterEnd: { late: 1, notLate: 1 } }) }),
      ).holds,
      {
        part: "no old-turn output accepted as current",
        ok: false,
        why: "1 of 2 old-turn events not stored late",
      },
    );
    // A delivery to any attempt other than the target and its linked continuation falls through.
    const fellThrough = raceOutcome(
      race({
        ...base,
        endOfTurn: nextAttempt({
          delivered: [intoNextAttempt, { ...intoNextAttempt, attemptId: "att:3" }],
          retargetedFrom: "att:1",
        }),
      }),
    );
    assert.deepInclude(fellThrough.holds, {
      part: "no fall-through to a later unrelated turn",
      ok: false,
      why: "delivered to att:2, att:3; retargeted from att:1",
    });
  });

  it("reports a turn the old attempt opened itself as condition (i)4, not a continuation", () => {
    const base = {
      raceClass: "end_of_turn" as const,
      tool: null,
      events: [event(1_020, { type: "steer.received", commandId: "race-test" })],
    };
    const own = race({ ...base, endOfTurn: ownTurn() });
    assert.strictEqual(continuationPath(ownTurn()), "own_turn");
    const outcome = raceOutcome(own);
    assert.isTrue(outcome.passed);
    assert.notInclude(
      outcome.holds.map((each) => each.part),
      "linked as the step's next attempt with cause continuation",
    );
    assert.include(
      renderRaceReport([own]),
      "Delivered as an ordinary steer into a turn the old attempt opened itself (condition (i)4, not a continuation): 1 of 1.",
    );
    // Only with the continuation recorded rerouted, in a newer turn that started on the attempt.
    for (const other of [
      ownTurn({ continuation: { ...ownTurn().continuation!, outcome: "dispatched" } }),
      ownTurn({ delivery: { deliveryId: "d3", continuedFromEpoch: null, turnEpoch: 1 } }),
      ownTurn({ newTurnEpochs: [] }),
      // Sol S6: a rerouted row that carried another Send's hand-off.
      ownTurn({ continuation: { ...ownTurn().continuation!, rowIncludesCommand: false } }),
      ownTurn({ delivered: [{ deliveryId: "d3", attemptId: "att:2", level: "turn" }] }),
    ])
      assert.strictEqual(continuationPath(other), null);
  });

  it("reports the same-conversation trial: codeword once, in the step's next attempt", () => {
    const base = {
      raceClass: "end_of_turn" as const,
      tool: null,
      variant: "same_conversation" as const,
      events: [event(1_020, { type: "steer.received", commandId: "race-test" })],
    };
    const held = renderSameConversationReport([race({ ...base, endOfTurn: nextAttempt() })]);
    assert.include(held, "- Same conversation: 1 of 1 trials held what the driver can see.");
    assert.include(held, "continued as the step's next attempt");
    const missing = renderSameConversationReport([
      race({ ...base, endOfTurn: nextAttempt(), check: checkWorkload("", "CHECK-1") }),
    ]);
    assert.include(missing, "- Same conversation: 0 of 1 trials");
    // Sol S1: the old attempt already holds the first message, so condition (i)4 does not count.
    const own = renderSameConversationReport([race({ ...base, endOfTurn: ownTurn() })]);
    assert.include(own, "- Same conversation: 0 of 1 trials");
    assert.include(
      own,
      "continued as the step's next attempt (delivered into a turn the old attempt opened itself (condition (i)4))",
    );
    // Sol S3: a record collected while a run was unfinished does not hold.
    assert.isFalse(
      raceOutcome(race({ ...base, endOfTurn: nextAttempt(), incomplete: "still running" })).passed,
    );
    assert.include(
      missing,
      "the continuation read the first message (its codeword once) (codeword on 0 line(s))",
    );
  });

  it("fails a refused continuation and reports it", () => {
    const base = {
      raceClass: "end_of_turn" as const,
      tool: null,
      events: [event(1_020, { type: "steer.received", commandId: "race-test" })],
    };
    const refused = raceOutcome(race({ ...base, endOfTurn: endOfTurn() }));
    assert.isFalse(refused.passed);
    assert.deepInclude(refused.holds, {
      part: "same-step continuation in a new turn epoch",
      ok: false,
      why: "0 continuations, 0 deliveries; ended blocked (no_open_turn)",
    });
    assert.deepInclude(refused.holds, {
      part: "no old-turn output accepted as current",
      ok: false,
      why: "no continuation, so no old turn to check",
    });
    // Claude: the continuation was attempted, then the adapter refused it (Fable 07:15 UTC).
    const attempted = race({
      ...base,
      endOfTurn: endOfTurn({
        continued: [continuation],
        reason: "adapter_refused",
        continuation: {
          outcome: "refused",
          dispatched: null,
          linked: null,
          sameConversation: null,
        },
      }),
    });
    assert.include(
      renderRaceReport([attempted]),
      "**Not met: continuation refused (B1-14)** in 1 of 1 trials.",
    );
    assert.deepInclude(raceOutcome(attempted).holds, {
      part: "same-step continuation in a new turn epoch",
      ok: false,
      why: "1 continuations, 0 deliveries; ended blocked (adapter_refused); continuation refused",
    });
    // Sol S5: no Send, or no evidence, is not reported as a refusal.
    const unsent = race({
      ...base,
      commandId: null,
      sentAtMs: [],
      notSent: "no attempt registered",
    });
    assert.notInclude(renderRaceReport([unsent]), "Not met: continuation refused");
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
      endOfTurn: nextAttempt({ sendInterval: { lo: 990, hi: 1_010 } }),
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
      CREATE TABLE factory_attempts (attempt_id TEXT, run_id TEXT, step_id TEXT);
      CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT,
        provider_thread_id TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items (run_id TEXT, provider_turn_id TEXT,
        type TEXT, updated_at TEXT);
      CREATE TABLE factory_steering_commands (command_id TEXT, delivery_state TEXT,
        blocked_reason TEXT, undeliverable_reason TEXT, retargeted_from_attempt_id TEXT,
        delivery_id TEXT, continued_from_epoch INTEGER, delivery_turn_epoch INTEGER);
      CREATE TABLE factory_steering_continuations (attempt_id TEXT, turn_epoch INTEGER,
        outcome TEXT, deliveries_json TEXT);
      INSERT INTO factory_attempts VALUES ('att:1', 'run:1', 'step:1'), ('att:2', 'run:2', 'step:1');
      INSERT INTO orchestration_v2_projection_runs VALUES ('run:1', 'th:1', 'up:1'),
        ('run:2', 'th:1', 'up:1');
      INSERT INTO factory_steering_continuations VALUES ('att:1', 1, 'dispatched',
        '[{"commandId":"cmd","deliveryId":"d2"}]');
      INSERT INTO orchestration_v2_projection_turn_items VALUES
        ('run:1', 'pt:1', 'assistant_message', '2026-12-07T10:00:00.100Z'),
        ('run:1', 'pt:1', 'assistant_message', '2026-12-07T10:00:00.400Z'),
        ('run:1', 'pt:2', 'assistant_message', '2026-12-07T10:00:09.000Z'),
        ('run:1', 'pt:1', 'command_execution', '2026-12-07T10:00:00.450Z'),
        ('run:2', 'pt:1', 'assistant_message', '2026-12-07T10:00:00.480Z');
      INSERT INTO factory_steering_commands VALUES
        ('cmd', 'delivered', NULL, NULL, NULL, 'd2', 1, NULL);
    `);
    const t0 = Date.parse("2026-12-07T10:00:00.000Z");
    const insert = db.prepare("INSERT INTO factory_events VALUES (?, ?)");
    const at = (
      ms: number,
      epoch: number | null,
      kind: string,
      late: boolean,
      payload: object,
      attemptId = "att:1",
    ) => ({
      attemptId,
      stepId: "step:1",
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
      // B1-14: dispatched once the old run ended, linked as the step's next attempt.
      at(720, null, "steer", false, {
        type: "steer.continuation_dispatched",
        fromAttemptId: "att:1",
        fromTurnEpoch: 1,
        commandIds: ["cmd"],
        runId: "run:2",
        queuedAheadRunIds: [],
      }),
      // Another turn's continuation is not this one.
      at(730, null, "steer", false, {
        type: "steer.continuation_dispatched",
        fromAttemptId: "att:1",
        fromTurnEpoch: 0,
        commandIds: [],
        runId: "run:9",
        queuedAheadRunIds: ["run:8"],
      }),
      at(
        760,
        null,
        "steer",
        false,
        {
          type: "steer.continuation_linked",
          attemptId: "att:2",
          continuesAttemptId: "att:1",
          fromTurnEpoch: 1,
          cause: "continuation",
        },
        "att:2",
      ),
      at(790, 1, "action", false, { type: "action", itemKind: "turn.started" }, "att:2"),
      at(800, 1, "action", false, { type: "action", itemKind: "assistant_message" }, "att:2"),
      at(
        810,
        null,
        "steer",
        false,
        {
          type: "steer.delivered",
          commandId: "cmd",
          attemptId: "att:2",
          deliveryId: "d2",
          level: "turn_started",
        },
        "att:2",
      ),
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
      delivered: [{ deliveryId: "d2", attemptId: "att:2", level: "turn_started" }],
      delivery: { deliveryId: "d2", continuedFromEpoch: 1, turnEpoch: null },
      continuation: {
        outcome: "dispatched",
        rowIncludesCommand: true,
        dispatched: { commandIncluded: true, runId: "run:2", queuedAheadRunIds: [] },
        linked: { attemptId: "att:2", cause: "continuation", sameStep: true, dispatchedRun: true },
        sameConversation: true,
      },
      // The next attempt's turns are not the target attempt's.
      newTurnEpochs: [],
      // Markers and steer events are not old-turn output; the next attempt is not the old turn.
      oldTurnAfterEnd: { late: 1, notLate: 0 },
      // No Claude tie table and no ran_after_turn: nothing for Q8.
      claudeTie: null,
    });
    assert.strictEqual(endOfTurnEligibility(evidence), "eligible");
    // Read with the server's envelope (no epoch on steering events), a continuation still shows.
    assert.strictEqual(continuationPath(evidence), "next_attempt");
    assert.strictEqual(unbound.window.start, t0 + 9_000);
    assert.notStrictEqual(endOfTurnEligibility(unbound), "eligible");
  });
});

describe("Question 8: Claude end-of-turn outcomes (Fable 15:39 UTC)", () => {
  it("lists the step's turns after a ran_after_turn hand-off without tying one to it", () => {
    const read = (rows: ReadonlyArray<object>) => {
      const db = new NodeSqlite.DatabaseSync(":memory:");
      db.exec(`
      CREATE TABLE factory_events (seq INTEGER, event_json TEXT);
      CREATE TABLE factory_attempts (attempt_id TEXT, run_id TEXT, step_id TEXT);
      CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT,
        provider_thread_id TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items (run_id TEXT, provider_turn_id TEXT,
        type TEXT, updated_at TEXT);
      CREATE TABLE factory_steering_commands (command_id TEXT, delivery_state TEXT,
        blocked_reason TEXT, undeliverable_reason TEXT, retargeted_from_attempt_id TEXT,
        delivery_id TEXT, continued_from_epoch INTEGER, delivery_turn_epoch INTEGER);
      CREATE TABLE factory_steering_continuations (attempt_id TEXT, turn_epoch INTEGER,
        outcome TEXT, deliveries_json TEXT);
      CREATE TABLE factory_steering_claude_ties (prompt_uuid TEXT, command_id TEXT, state TEXT,
        tied_at TEXT);
      INSERT INTO factory_steering_claude_ties VALUES ('u1', 'cmd', 'ran', '2026-12-07T10:00:00.450Z');
      INSERT INTO factory_steering_commands VALUES
        ('cmd', 'blocked', 'ran_after_turn', NULL, NULL, 'd1', NULL, 1);
    `);
      const insert = db.prepare("INSERT INTO factory_events VALUES (?, ?)");
      rows.forEach((row, index) =>
        insert.run(index + 1, JSON.stringify({ ...row, seq: index + 1 })),
      );
      const evidence = readEndOfTurnEvidence(db, {
        commandId: "cmd",
        targetAttemptId: "att:1",
        providerTurnId: null,
        sendInterval: null,
      });
      db.close();
      return evidence;
    };
    const at = (epoch: number | null, kind: string, late: boolean, payload: object) => ({
      attemptId: "att:1",
      stepId: "step:1",
      turnEpoch: epoch,
      receivedAt: 0,
      kind,
      late,
      payload,
    });
    const rows = [
      at(1, "action", false, { type: "action", itemKind: "turn.ended" }),
      at(2, "action", false, { type: "action", itemKind: "turn.started" }),
      at(2, "action", false, { type: "action", itemKind: "assistant_message" }),
      at(null, "steer", false, {
        type: "steer.blocked",
        commandId: "cmd",
        reason: "ran_after_turn",
      }),
      at(2, "action", true, { type: "action", itemKind: "command_execution" }),
    ];
    const one = read(rows);
    assert.deepStrictEqual(one.claudeTie, {
      state: "ran",
      turnsAfterEnd: [{ attemptId: "att:1", turnEpoch: 2 }],
    });
    assert.strictEqual(q8Outcome(one), "ran_after_turn");
    const two = read([
      ...rows,
      {
        ...at(1, "action", false, { type: "action", itemKind: "turn.started" }),
        attemptId: "att:2",
      },
    ]);
    assert.deepStrictEqual(two.claudeTie, {
      state: "ran",
      turnsAfterEnd: [
        { attemptId: "att:1", turnEpoch: 2 },
        { attemptId: "att:2", turnEpoch: 1 },
      ],
    });
  });

  it("counts Claude trials by outcome and names where each ran_after_turn ran", () => {
    const base = { raceClass: "end_of_turn" as const, tool: null };
    const claude = { ...base, harness: "claudeAgent" as const };
    const ran = (turns: number, trialId: string) =>
      race({
        ...claude,
        trialId,
        endOfTurn: endOfTurn({
          deliveryState: "blocked",
          reason: "ran_after_turn",
          claudeTie: {
            state: "ran",
            turnsAfterEnd: Array.from({ length: turns }, (_, index) => ({
              attemptId: "att:1",
              turnEpoch: index + 2,
            })),
          },
        }),
      });
    const records = [
      race({ ...claude, trialId: "c1", endOfTurn: nextAttempt() }),
      ran(1, "c2"),
      ran(2, "c3"),
      race({
        ...claude,
        trialId: "c4",
        endOfTurn: endOfTurn({ deliveryState: "blocked", reason: "queued_after_turn" }),
      }),
      race({
        ...claude,
        trialId: "c5",
        endOfTurn: endOfTurn({
          deliveryState: "blocked",
          reason: "ran_after_turn",
          claudeTie: null,
        }),
      }),
      race({ ...claude, trialId: "c6", endOfTurn: endOfTurn({ deliveryState: "delivered" }) }),
      // Codex trials are not Q8's.
      race({ ...base, trialId: "x1", endOfTurn: nextAttempt() }),
    ];
    const report = renderQ8Report(records);
    assert.include(
      report,
      "- Of 6 trials: factory continuation 1, ordinary steer into a turn the old attempt opened (condition (i)4) 0, `ran_after_turn` 3, `queued_after_turn` 1, `session_ended_unrun` 0, `adapter_refused` 0, other 1.",
    );
    assert.include(
      report,
      "  - c2: `ran_after_turn`; eligible; tie ran; the turn it ran in and its fence not established (steering records no turn for the echo; the step started 1 turns after the end).",
    );
    assert.include(report, "the step started 2 turns after the end).");
    // Sol S8: a round-one record, with the older tie shape, still renders.
    const old = race({
      ...claude,
      trialId: "c7",
      endOfTurn: endOfTurn({
        deliveryState: "blocked",
        reason: "ran_after_turn",
        claudeTie: JSON.parse(
          '{"state":"ran","ranAfterTurnEpoch":2,"ranInNextTurn":true,"ranTurnEvents":null}',
        ),
      }),
    });
    assert.include(
      renderQ8Report([old]),
      "the step started an uncounted number of turns after the end).",
    );
    assert.include(
      report,
      "  - c5: `ran_after_turn`; eligible; tie not read; the turn it ran in and its fence not established (steering records no turn for the echo; the step started an uncounted number of turns after the end).",
    );
    assert.include(report, "  - c6: other; eligible; tie not read (delivered, no_open_turn).");
    assert.notInclude(report, "x1");
    assert.include(renderQ8Report([records[6]!]), "- No Claude end-of-turn trial.");
  });
});

describe("mid-step corrections (R6 over R12's corrections, Fable Q4 condition 4)", () => {
  it("counts 2 per class, end of turn eligible only, Applied in its step with the check held", () => {
    const eligible = nextAttempt();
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
        status: "failed",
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
      // Fable 17:47 UTC: old-turn output accepted as current keeps it out of R6.
      race({
        trialId: "e2",
        raceClass: "end_of_turn",
        startedAtMs: 2,
        endOfTurn: nextAttempt({ oldTurnAfterEnd: { late: 1, notLate: 1 } }),
      }),
    ];
    const counted = midStepCorrections(trials);
    assert.strictEqual(counted.counted, 4);
    assert.deepStrictEqual(
      counted.byClass.map((each) => [each.raceClass, each.taken, each.counted]),
      [
        ["mid_tool", 2, 2],
        ["duplicate", 2, 1],
        ["reconnect", 1, 0],
        ["end_of_turn", 2, 1],
        ["publication", 0, 0],
      ],
    );
    const report = renderRaceReport(trials);
    assert.include(
      report,
      "- Mid-step corrections (R6): 4 of 10, each Applied in its own step with the workload check holding; per class mid-tool 2, duplicate 1, reconnect 0, end of turn 1, publication 0. Classes with fewer than 2 trials to count: reconnect 1, publication 0.",
    );
    // Fable 21:11 UTC: the check's limit, and each counted-over trial's run status.
    assert.include(
      report,
      "- Mid-step corrections (R6): 4 of 10, each Applied in its own step with the workload check holding; per class mid-tool 2, duplicate 1, reconnect 0, end of turn 1, publication 0. Classes with fewer than 2 trials to count: reconnect 1, publication 0.\n  - The check shows the correction was incorporated once. It does not show that the pending work was then finished, which B1-14 also names (Fable 21:11 UTC). The driver does not record the step's final outcome; its recorded `thread start --wait` result, per trial counted over: m1 completed, m2 completed, d1 completed, d2 failed, r1 completed, e1 completed, e2 completed.",
    );
    assert.notInclude(report, "m3 completed");
    assert.notInclude(report, "e0 completed");
    assert.include(
      report,
      "  - Send inside the end-of-turn window: eligible 2, rerun 0, inconclusive 1, unknown 0. Only eligible trials count (§ 3.6).",
    );
    assert.include(report, "- No trial is scored.");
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

describe("continuation waits and `step_ended` refusals (Fable 22:16 UTC condition 7, 22:26 UTC § 4)", () => {
  const steeringDb = (withWait: boolean) => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec(`CREATE TABLE factory_steering_commands (command_id TEXT, step_id TEXT,
        target_attempt_id TEXT, received_at TEXT, delivery_state TEXT, undeliverable_reason TEXT,
        receipt_order INTEGER, continued_from_epoch INTEGER, withdrawn_at TEXT);
      CREATE TABLE factory_steering_turn_ends (attempt_id TEXT, turn_epoch INTEGER,
        continuation TEXT, attempt_ended_at TEXT);
      CREATE TABLE factory_steering_continuations (attempt_id TEXT, turn_epoch INTEGER,
        step_id TEXT, outcome TEXT, decided_at TEXT, linked_at TEXT
        ${withWait ? ", classification_wait_ms INTEGER" : ""});
      CREATE TABLE factory_events (event_json TEXT);
      INSERT INTO factory_steering_turn_ends VALUES
        ('a:1', 1, 'started', '2026-12-07T10:00:04.000Z'),
        ('a:2', 1, 'started', '2026-12-07T10:00:04.000Z'),
        ('a:3', 1, 'pending', '2026-12-07T10:00:04.000Z'),
        ('a:4', 1, 'started', '2026-12-07T10:00:04.000Z'),
        ('a:5', 1, NULL, '2026-12-07T10:00:04.000Z');
      INSERT INTO factory_steering_continuations (attempt_id, turn_epoch, step_id, outcome,
        decided_at, linked_at) VALUES
        ('a:1', 1, 's:1', 'dispatched', '2026-12-07T10:00:07.000Z', '2026-12-07T10:00:08.000Z'),
        ('a:2', 1, 's:2', 'refused', '2026-12-07T10:00:06.000Z', NULL);
      INSERT INTO factory_steering_commands (command_id, step_id, target_attempt_id, received_at,
        delivery_state, undeliverable_reason, receipt_order, continued_from_epoch, withdrawn_at)
        VALUES
        ('carried', 's:4', 'a:4', '2026-12-07T10:00:02.000Z', 'withdrawn', NULL, 12, 1,
          '2026-12-07T10:00:06.000Z'),
        ('before-withdrawal', 's:4', 'a:4', '2026-12-07T10:00:05.000Z', 'undeliverable', 'step_ended', 13, NULL, NULL),
        ('after-withdrawal', 's:4', 'a:4', '2026-12-07T10:00:07.000Z', 'undeliverable', 'step_ended', 14, NULL, NULL);
      INSERT INTO factory_steering_commands (command_id, step_id, target_attempt_id, received_at,
        delivery_state, undeliverable_reason, receipt_order) VALUES
        ('in-window', 's:1', 'a:1', '2026-12-07T10:00:05.000Z', 'undeliverable', 'step_ended', 1),
        ('after-link', 's:1', 'a:1', '2026-12-07T10:00:09.000Z', 'undeliverable', 'step_ended', 2),
        ('before-end', 's:1', 'a:1', '2026-12-07T10:00:03.000Z', 'undeliverable', 'step_ended', 3),
        ('refused-later', 's:1', 'a:1', '2026-12-07T10:00:03.000Z', 'undeliverable', 'step_ended', 4),
        ('before-refusal', 's:2', 'a:2', '2026-12-07T10:00:05.000Z', 'undeliverable', 'step_ended', 5),
        ('after-refusal', 's:2', 'a:2', '2026-12-07T10:00:07.000Z', 'undeliverable', 'step_ended', 6),
        ('moved', 's:3', 'a:3', '2026-12-07T10:00:02.000Z', 'routed', NULL, 7),
        ('pending', 's:3', 'a:3', '2026-12-07T10:00:20.000Z', 'undeliverable', 'step_ended', 8),
        ('no-continuation', 's:5', 'a:5', '2026-12-07T10:00:05.000Z', 'undeliverable', 'step_ended', 9),
        ('other-reason', 's:1', 'a:1', '2026-12-07T10:00:05.000Z', 'undeliverable', 'unknown_step', 10),
        ('delivered', 's:1', 'a:1', '2026-12-07T10:00:05.000Z', 'delivered', NULL, 11);
      INSERT INTO factory_events VALUES (json_object('receivedAt', 1796637606000, 'payload',
        json_object('type', 'steer.undeliverable', 'commandId', 'refused-later')));`);
    if (withWait)
      db.exec(
        "UPDATE factory_steering_continuations SET classification_wait_ms = 2980 WHERE attempt_id = 'a:1'",
      );
    return db;
  };

  it("lists each refusal, in the window only between the attempt's end and the run's registration", () => {
    const db = steeringDb(false);
    const read = readContinuationWaits(db);
    db.close();
    assert.deepStrictEqual(read, {
      waits: null,
      stepEndedRefusals: [
        { commandId: "in-window", inWaitWindow: true },
        { commandId: "after-link", inWaitWindow: false },
        { commandId: "before-end", inWaitWindow: false },
        // Sol S2: received before the attempt ended, refused in the window.
        { commandId: "refused-later", inWaitWindow: true },
        // Sol S1: a continuation decided without a run closes its window then; one still
        // pending, with no decision row, keeps it open.
        { commandId: "before-refusal", inWaitWindow: true },
        { commandId: "after-refusal", inWaitWindow: false },
        { commandId: "pending", inWaitWindow: true },
        { commandId: "no-continuation", inWaitWindow: false },
        // Sol R2 S1: every Send it carried withdrawn, so no decision row: open until then.
        { commandId: "before-withdrawal", inWaitWindow: true },
        { commandId: "after-withdrawal", inWaitWindow: false },
      ],
    });
    const trials = [{ trialId: "race-1", harness: "codex", continuations: read }];
    assert.deepStrictEqual(renderContinuationWaitLines(trials), [
      "- race-1 (codex): wait not recorded by this server; `step_ended` refusals 10, **5 in the wait window** (in-window, refused-later, before-refusal, pending, before-withdrawal).",
    ]);
    assert.deepStrictEqual(stepEndedInWindow(trials).length, 5);
    assert.deepStrictEqual(
      stepEndedInWindow(trials)[0],
      "**`step_ended` refusal in the continuation wait window** in trial race-1 (codex): Send in-window. It goes to Fable (Fable 22:26 UTC § 4 condition 3).",
    );
  });

  it("reports each continuation's wait once Steering records it, and an unread trial as unread", () => {
    const db = steeringDb(true);
    const read = readContinuationWaits(db);
    db.close();
    assert.deepStrictEqual(read.waits, [
      { outcome: "refused", waitMs: null },
      { outcome: "dispatched", waitMs: 2980 },
    ]);
    assert.deepStrictEqual(
      renderContinuationWaitLines([
        {
          trialId: "race-1",
          harness: "claudeAgent",
          continuations: { ...read, stepEndedRefusals: [] },
        },
        { trialId: "race-2", harness: "claudeAgent" },
      ]),
      [
        "- race-1 (claudeAgent): continuation waits not recorded (refused), 2980 ms (dispatched); `step_ended` refusals 0.",
        "- race-2 (claudeAgent): not read.",
      ],
    );
  });

  it("shows a null wait as not recorded, never as zero (Fable 00:44 UTC, R5-6)", () => {
    const [line] = renderContinuationWaitLines([
      {
        trialId: "race-1",
        harness: "codex",
        continuations: {
          waits: [{ outcome: "rerouted", waitMs: null }],
          stepEndedRefusals: [],
        },
      },
    ]);
    assert.strictEqual(
      line,
      "- race-1 (codex): continuation waits not recorded (rerouted); `step_ended` refusals 0.",
    );
    assert.notMatch(line!, /\b0 ms/);
  });
});

describe("withdrawals after delivery, condition-4 duplicates, unconfirmed continuations (Fable 23:13 and 23:40 UTC)", () => {
  const steeringDb = (current: boolean) => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    // Sol S2: a server before migration 34 has `duplicate_at` and late receipts too.
    db.exec(`CREATE TABLE factory_steering_commands (command_id TEXT, delivery_state TEXT,
        withdrawn_at TEXT, duplicate_at TEXT, blocked_reason TEXT);
      CREATE TABLE factory_steering_turn_ends (attempt_id TEXT, turn_epoch INTEGER,
        continuation TEXT ${current ? ", continuation_check_failures INTEGER NOT NULL DEFAULT 0" : ""});
      CREATE TABLE factory_steering_late_receipts (command_id TEXT);
      CREATE TABLE factory_events (event_json TEXT);
      INSERT INTO factory_steering_commands (command_id, delivery_state, withdrawn_at) VALUES
        ('too-late', 'delivered', '2026-12-07T10:00:05.000Z'),
        ('settled-after', 'delivered', '2026-12-07T10:00:05.500Z'),
        ('withdrawn', 'withdrawn', '2026-12-07T10:00:04.000Z'),
        ('kept', 'delivered', NULL),
        ('twice', 'delivered', NULL),
        ('marked-only', 'delivered', NULL);
      -- Fable 00:55 UTC: a withdrawn \`adapter_error\` Send keeps its state, with or without a
      -- too-late flag; one never dispatched becomes withdrawn as before.
      INSERT INTO factory_steering_commands (command_id, delivery_state, withdrawn_at, blocked_reason)
        VALUES ('adapter-flagged', 'blocked', '2026-12-07T10:00:07.000Z', 'adapter_error'),
        ('adapter-quiet', 'blocked', '2026-12-07T10:00:08.000Z', 'adapter_error'),
        ('never-sent', 'withdrawn', '2026-12-07T10:00:09.000Z', NULL);`);
    db.exec(`INSERT INTO factory_events VALUES
        (json_object('payload', json_object('type', 'steer.withdrawn', 'commandId', 'too-late',
          'tooLate', json('true')))),
        (json_object('payload', json_object('type', 'steer.delivered', 'commandId', 'settled-after',
          'withdrawnTooLate', json('true')))),
        (json_object('payload', json_object('type', 'steer.withdrawn', 'commandId', 'withdrawn'))),
        (json_object('payload', json_object('type', 'steer.delivered', 'commandId', 'kept'))),
        (json_object('payload', json_object('type', 'steer.withdrawn', 'commandId', 'adapter-flagged',
          'tooLate', json('true'))));`);
    db.exec(`UPDATE factory_steering_commands SET duplicate_at = '2026-12-07T10:00:06.000Z'
        WHERE command_id IN ('twice', 'marked-only');
      INSERT INTO factory_steering_late_receipts VALUES ('twice');`);
    if (current)
      db.exec(`INSERT INTO factory_steering_turn_ends VALUES
          ('a:1', 1, 'starting', 3), ('a:2', 1, 'started', 0), ('a:3', 2, 'started', 1);
        INSERT INTO factory_events VALUES
          (json_object('payload', json_object('type', 'steer.continuation_unconfirmed')));`);
    return db;
  };

  it("counts each per run from Steering's facts, and a server without them as not recorded", () => {
    const db = steeringDb(true);
    const read = readDeliveryAnomalies(db);
    db.close();
    assert.deepStrictEqual(read, {
      withdrawnAfterDelivery: { commandIds: ["too-late", "settled-after"], withoutEvent: [] },
      withdrawnAdapterError: ["adapter-flagged", "adapter-quiet"],
      strayTooLateEvents: [],
      // Marked but with no late receipt: not a condition-4 duplicate.
      duplicates: ["twice"],
      unconfirmed: {
        continuations: [
          { attemptId: "a:1", turnEpoch: 1, state: "starting", failures: 3 },
          { attemptId: "a:3", turnEpoch: 2, state: "started", failures: 1 },
        ],
        events: 1,
      },
    });
    const trials = [{ trialId: "race-1", harness: "codex", deliveryAnomalies: read }];
    assert.deepStrictEqual(renderDeliveryAnomalyLines(trials), [
      "- race-1 (codex): withdrawn after delivery 2 (too-late, settled-after); condition-4 duplicates **1** (twice); unconfirmed continuations 2 (a:1 turn 1: 3 failed checks, now starting, a:3 turn 2: 1 failed checks, now started), `steer.continuation_unconfirmed` events 1.",
      "  - race-1: withdrawn after an `adapter_error`, so it may already have reached the agent, 2 (adapter-flagged, adapter-quiet) (Fable 00:55 UTC).",
    ]);
    assert.deepStrictEqual(duplicatesForFable(trials), [
      "**Condition-4 duplicate delivery** in trial race-1 (codex): Send twice was claimed again and reached the agent twice. It goes to Fable (Fable 23:13 UTC condition 4).",
    ]);
    const old = steeringDb(false);
    const before = readDeliveryAnomalies(old);
    old.close();
    // Sol S1 and S2: before migration 34 a late withdrawal read withdrawn and some duplicates went
    // unmarked, so nothing is counted, never zero.
    assert.isNull(before);
    assert.deepStrictEqual(
      renderDeliveryAnomalyLines([
        { trialId: "race-2", harness: "claudeAgent", deliveryAnomalies: before },
        { trialId: "race-3", harness: "claudeAgent" },
      ]),
      ["- race-2 (claudeAgent): not recorded by this server.", "- race-3 (claudeAgent): not read."],
    );
  });

  it("flags a withdrawal after delivery with no too-late event, and a too-late event counted nowhere", () => {
    const db = steeringDb(true);
    db.exec(`INSERT INTO factory_steering_commands (command_id, delivery_state, withdrawn_at)
        VALUES ('silent', 'delivered', '2026-12-07T10:00:10.000Z');
      INSERT INTO factory_events VALUES
        (json_object('payload', json_object('type', 'steer.delivered', 'commandId', 'kept',
          'withdrawnTooLate', json('true'))));`);
    const read = readDeliveryAnomalies(db);
    db.close();
    assert.deepStrictEqual(read?.withdrawnAfterDelivery.withoutEvent, ["silent"]);
    assert.deepStrictEqual(read?.strayTooLateEvents, ["kept"]);
    assert.include(
      renderDeliveryAnomalyLines([
        { trialId: "race-1", harness: "codex", deliveryAnomalies: read },
      ])[0],
      "withdrawn after delivery 3 (too-late, settled-after, silent), **no too-late event for silent**, **too-late events for Sends in neither count: kept**;",
    );
  });
});
