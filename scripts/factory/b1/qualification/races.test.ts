// @effect-diagnostics nodeBuiltinImport:off - Throwaway folders for the transcript clean-up guard.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { FactoryEvent } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import type { ApplicationRow } from "./applied.ts";
import { applicationRows, removeClaudeTranscripts } from "./driver.ts";
import { checkWorkload, raceOutcome, type RaceTrialRecord, renderRaceReport } from "./races.ts";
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
  atClose: false,
  bound: "immaterial",
  citations: 1,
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

  it("says an ignored verdict at an unbound close is not the agent ignoring it", () => {
    const unbound = race({
      applications: [
        verdict("race-test", {
          verdict: "not_applied",
          cause: "ignored",
          atClose: true,
          bound: null,
        }),
      ],
    });
    assert.deepInclude(raceOutcome(unbound).holds, {
      part: "Applied",
      ok: false,
      why: "not applied (ignored at an unbound close; the agent cited it)",
    });
    assert.include(
      renderRaceReport([unbound]),
      "Ignored at an unbound close: 1, of which the agent cited 1.",
    );
    // Sol S1: an action decided it, so the agent's action named nothing, whatever binds it later.
    const byAction = race({
      applications: [
        verdict("race-test", { verdict: "not_applied", cause: "ignored", bound: null }),
      ],
    });
    assert.deepInclude(raceOutcome(byAction).holds, {
      part: "Applied",
      ok: false,
      why: "not applied (ignored)",
    });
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

describe("binding as of the verdict (Sol S1)", () => {
  // One command closed as ignored at seq `verdict`; `events` are its other events, by seq.
  const bindingAt = (verdict: number, events: ReadonlyArray<[number, Record<string, unknown>]>) => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE factory_events (request_id TEXT, seq INTEGER, event_json TEXT);
      CREATE TABLE factory_attempts (attempt_id TEXT, step_id TEXT);
      CREATE TABLE factory_steering_commands (command_id TEXT, request_id TEXT);
      CREATE TABLE factory_steering_applications (command_id TEXT, delivery_id TEXT,
        attempt_id TEXT, state TEXT, verdict TEXT, cause TEXT, blind_source TEXT,
        read_only_skipped INTEGER, deciding_action_id TEXT, opened_at TEXT);
      CREATE TABLE factory_steering_holds (hold_id TEXT, command_id TEXT);
      CREATE TABLE factory_steering_citations (item_id TEXT, command_id TEXT, revision INTEGER,
        attempt_id TEXT);
      INSERT INTO factory_attempts VALUES ('a1', 'step:1');
      INSERT INTO factory_steering_commands VALUES ('c1', 'r1');
      INSERT INTO factory_steering_applications VALUES ('c1', 'd1', 'a1', 'decided',
        'not_applied', 'ignored', NULL, 0, NULL, '2026-12-06T00:00:02Z');
      INSERT INTO factory_steering_holds VALUES ('h1', 'c1');
      INSERT INTO factory_steering_citations VALUES ('m1', 'c1', 0, 'a1'), ('m1', 'c1', 3, 'a1');
    `);
    const insert = db.prepare("INSERT INTO factory_events VALUES ('r1', ?, ?)");
    for (const [seq, payload] of [
      ...events,
      [verdict, { type: "steer.not_applied", commandId: "c1", deliveryId: "d1" }] as const,
    ]) {
      insert.run(seq, JSON.stringify({ kind: "steer", payload }));
    }
    try {
      return applicationRows(db, "c1")[0]!;
    } finally {
      db.close();
    }
  };
  const released = (classification: string) =>
    ({ type: "hold.released", holdId: "h1", commandId: "c1", classification }) as const;
  const reopened = { type: "hold.reopened", holdId: "h1", commandId: "c1" } as const;

  it("keeps an immaterial close bound when its hold reopens only afterwards", () => {
    const row = bindingAt(2, [
      [1, released("immaterial")],
      [3, reopened],
    ]);
    assert.strictEqual(row.bound, "immaterial");
    assert.isTrue(row.atClose);
    assert.isNull(
      bindingAt(3, [
        [1, released("immaterial")],
        [2, reopened],
      ]).bound,
    );
  });

  it("orders a material revision against the verdict by seq, not by time", () => {
    assert.isNull(bindingAt(1, [[2, released("material")]]).bound);
    assert.strictEqual(bindingAt(2, [[1, released("material")]]).bound, "material");
  });

  it("counts one message naming the command and a revision once (Sol S3)", () => {
    assert.strictEqual(bindingAt(1, []).citations, 1);
  });
});
