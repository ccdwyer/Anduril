import * as NodeSqlite from "node:sqlite";
import { assert, describe, it } from "@effect/vitest";

import {
  readRestartedRuns,
  renderStopTrialReport,
  type RestartedRun,
  runActions,
  type StopTrialRecord,
  stopTrialOutcome,
} from "./stopTrials.ts";

const run = (ordinal: number, items: Record<string, number>): RestartedRun => ({
  runId: `run-${ordinal}`,
  ordinal,
  status: "interrupted",
  requestedAtMs: 1_000,
  completedAtMs: 2_000,
  items,
});

const state = (digest: string) => ({ head: "abc", status: [], digest });

const record = (overrides: Partial<StopTrialRecord>): StopTrialRecord => ({
  trialId: "stop-1",
  trial: "stop",
  variant: "steer_pending",
  driver: { commit: "e2c1d169f1", uncommitted: true },
  workloadHash: "hash",
  harness: "claudeAgent",
  model: "claude-haiku-5-5",
  status: "interrupted",
  startedAtMs: 0,
  steer: {
    commandId: "stop-1-steer",
    answer: { deliveryState: "routed", answeredAtMs: 1 },
    tieAtStop: "offered",
  },
  stop: { commandId: "stop-1-stop", sentAtMs: 2, answer: { state: "delivered", duplicate: false } },
  restartedRuns: [],
  hold: { state: "holding", inferred: false, reapplied: false, notHolding: false },
  runningAtEnd: 0,
  workload: { atStop: state("d1"), atEnd: state("d1") },
  ...overrides,
});

describe("Stop trials (Fable 06:02 UTC)", () => {
  it("counts a restarted run's assistant messages, tool calls and file changes, and nothing inert", () => {
    // Composer's live recheck: run 2 had only these items, so it did not act.
    const quiet = runActions(
      run(2, { notification: 1, checkpoint: 1, run_interrupt_request: 1, run_interrupt_result: 1 }),
    );
    assert.deepStrictEqual(quiet, {
      assistantMessages: 0,
      toolCalls: 0,
      fileChanges: 0,
      reasoning: 0,
      acted: false,
    });
    const busy = runActions(
      run(2, { assistant_message: 1, command_execution: 2, file_change: 1, reasoning: 3 }),
    );
    assert.deepStrictEqual(busy, {
      assistantMessages: 1,
      toolCalls: 3,
      fileChanges: 1,
      reasoning: 3,
      acted: true,
    });
    // An item type the driver does not know counts as acting, never as inert.
    assert.isTrue(runActions(run(2, { something_new: 1 })).acted);
    // Reasoning alone is reported, not acting.
    assert.isFalse(runActions(run(2, { reasoning: 1 })).acted);
  });

  it("sends a trial to Fable when a restarted run acted or the workload changed after the Stop", () => {
    assert.isFalse(
      stopTrialOutcome(record({ restartedRuns: [run(2, { notification: 1 })] })).toFable,
    );
    assert.isTrue(
      stopTrialOutcome(record({ restartedRuns: [run(2, { assistant_message: 1 })] })).toFable,
    );
    const changed = stopTrialOutcome(
      record({ workload: { atStop: state("d1"), atEnd: state("d2") } }),
    );
    assert.isTrue(changed.workloadChanged);
    assert.isTrue(changed.toFable);
    // Restarted runs that could not be read are not read as none (Sol S3).
    const runsUnread = stopTrialOutcome(record({ restartedRuns: null }));
    assert.isTrue(runsUnread.toFable);
    assert.include(
      renderStopTrialReport([
        record({ restartedRuns: null, runningAtEnd: null, hold: "not read" }),
      ]),
      "hold not read; restarted runs not read; workload unchanged after the Stop; runs still open at the end not read.",
    );
    // A workload that could not be read is not read as unchanged.
    const unread = stopTrialOutcome(record({ workload: { atStop: state("d1"), atEnd: null } }));
    assert.isNull(unread.workloadChanged);
    assert.isTrue(unread.toFable);
  });

  it("reports each trial, each restarted run and the Stop section", () => {
    const report = renderStopTrialReport([
      record({
        restartedRuns: [run(2, { notification: 1 })],
        hold: { state: "holding", inferred: true, reapplied: false, notHolding: false },
      }),
      record({
        trialId: "stop-2",
        restartedRuns: [run(2, { assistant_message: 1 })],
      }),
      record({ trialId: "stop-3", harness: "codex", variant: "no_steer", steer: null }),
    ]);
    assert.include(report, "Fable has not allowed scoring");
    assert.include(
      report,
      "- stop-1 (steer_pending): Stop delivered; steer routed, Claude tie at Stop offered; hold holding, a restart inferred and stopped again; restarted runs 1; workload unchanged after the Stop; runs still open at the end 0.",
    );
    assert.include(
      report,
      "  - run 2 (interrupted): did not act: assistant messages 0, tool calls 0, file changes 0; reasoning 0; items: notification 1.",
    );
    assert.include(report, "**acted**: assistant messages 1");
    assert.include(report, "stop-2 (steer_pending)");
    assert.match(report, /stop-2 .*\*\*Goes to Fable before it counts\.\*\*/);
    assert.notMatch(report, /stop-1 .*Goes to Fable/);
    assert.include(report, "- stop-3 (no_steer): Stop delivered; no steer;");
    assert.include(report, "  - driver: e2c1d169f1 with uncommitted changes");
    assert.include(report, "## Stops (unscored driver output");
  });

  it("shows smoke 7's release of the Stop's hold, with the hold before it (Fable 23:01 UTC)", () => {
    const noSteer = { variant: "no_steer" as const, steer: null };
    const report = renderStopTrialReport([
      record({
        ...noSteer,
        hold: { state: "released", inferred: false, reapplied: false, notHolding: false },
        release: {
          sentAtMs: 9,
          holdBefore: "holding",
          answer: { outcome: "released", heldBy: null },
        },
      }),
      record({
        ...noSteer,
        trialId: "stop-2",
        release: { sentAtMs: 9, holdBefore: "holding", answer: { refused: "not_permitted" } },
      }),
      record({ ...noSteer, trialId: "stop-3", release: null }),
    ]);
    assert.include(
      report,
      "- stop-1 (no_steer): Stop delivered; no steer; hold released; release released, hold before holding; restarted runs 0;",
    );
    assert.include(
      report,
      "- stop-2 (no_steer): Stop delivered; no steer; hold holding; **release refused** (not_permitted), hold before holding;",
    );
    assert.include(
      report,
      "- stop-3 (no_steer): Stop delivered; no steer; hold holding; **release asked for but not sent**;",
    );
  });

  it("reads the runs requested after the Stop on its thread, with their items", () => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE factory_steering_stops (command_id TEXT, attempt_id TEXT, received_at TEXT);
      CREATE TABLE factory_attempts (attempt_id TEXT, run_id TEXT);
      CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER,
        status TEXT, requested_at TEXT, completed_at TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items (run_id TEXT, type TEXT);
      INSERT INTO factory_steering_stops VALUES ('s', 'a1', '2026-12-07T05:42:48.000Z');
      INSERT INTO factory_attempts VALUES ('a1', 'r1');
      INSERT INTO orchestration_v2_projection_runs VALUES
        ('r1', 't', 1, 'interrupted', '2026-12-07T05:41:58.633Z', '2026-12-07T05:42:48.102Z'),
        ('r2', 't', 2, 'interrupted', '2026-12-07T05:42:48.094Z', '2026-12-07T05:42:51.528Z'),
        ('r3', 't', 3, 'running', '2026-12-07T05:43:00.000Z', NULL),
        ('x1', 'other', 1, 'running', '2026-12-07T05:43:00.000Z', NULL);
      INSERT INTO orchestration_v2_projection_turn_items VALUES
        ('r1', 'command_execution'), ('r2', 'notification'), ('r2', 'checkpoint'),
        ('r3', 'assistant_message'), ('x1', 'assistant_message');
    `);
    const runs = readRestartedRuns(db, "s");
    // Sol S3: a Stop whose thread is not found is unread, not "no restarts".
    db.exec(
      "INSERT INTO factory_steering_stops VALUES ('lost', 'gone', '2026-12-07T05:42:48.000Z')",
    );
    assert.throws(() => readRestartedRuns(db, "lost"), /no thread found for Stop lost/);
    db.close();
    assert.deepStrictEqual(
      runs.map((each) => [each.ordinal, each.status, each.completedAtMs, each.items]),
      [
        [
          2,
          "interrupted",
          Date.parse("2026-12-07T05:42:51.528Z"),
          { checkpoint: 1, notification: 1 },
        ],
        [3, "running", null, { assistant_message: 1 }],
      ],
    );
  });
});
