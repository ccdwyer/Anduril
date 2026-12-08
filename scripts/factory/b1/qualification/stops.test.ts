import * as NodeSqlite from "node:sqlite";
import { assert, describe, it } from "@effect/vitest";

import {
  readStops,
  endTimeResolutionMs,
  renderStopReport,
  type StopEvidence,
  type StopRow,
  stopSample,
} from "./stops.ts";

const row = (overrides: Partial<StopRow>): StopRow => ({
  commandId: "s1",
  settledBy: "interrupt_requested",
  receivedAtMs: 1_000,
  runEndedAtMs: 3_500,
  runEndRecordedAtMs: 3_600,
  failed: false,
  ...overrides,
});

describe("Stop settlement report (Fable 05:14, 05:48 and 06:57 UTC)", () => {
  it("times only interrupt Stops, and counts a miss and an unknown end apart", () => {
    assert.deepStrictEqual(stopSample(row({}), 0), {
      kind: "sample",
      ms: 2_500,
    });
    assert.deepStrictEqual(stopSample(row({ runEndRecordedAtMs: null }), 0), { kind: "miss" });
    assert.deepStrictEqual(stopSample(row({ runEndedAtMs: null }), 0), {
      kind: "end_time_unknown",
    });
    assert.isNull(stopSample(row({ settledBy: "turn_end" }), 0));
    assert.isNull(stopSample(row({ settledBy: null }), 0));
  });

  it("bounds a whole-second end from above, by one second or by when the factory saw it", () => {
    // The live Codex sample: received .829, upstream's end 57.000, recorded .874.
    const codex = row({
      receivedAtMs: 57_829,
      runEndedAtMs: 57_000,
      runEndRecordedAtMs: 57_874,
    });
    assert.deepStrictEqual(stopSample(codex, 1_000), { kind: "sample", ms: 45 });
    // Recorded later than end + 1 s: the bound is end + 1 s.
    assert.deepStrictEqual(stopSample({ ...codex, runEndRecordedAtMs: 60_000 }, 1_000), {
      kind: "sample",
      ms: 171,
    });
    // The resolution is declared per harness, never guessed from the value.
    assert.strictEqual(endTimeResolutionMs("codex"), 1_000);
    assert.strictEqual(endTimeResolutionMs("claudeAgent"), 0);
    assert.throws(() => endTimeResolutionMs("other"), /no end-time resolution declared/);
  });

  it("gives per-harness counts and says where evidence was not collected", () => {
    const evidence: StopEvidence = {
      stops: [
        row({}),
        row({ commandId: "s2", runEndRecordedAtMs: null }),
        row({ commandId: "s3", runEndedAtMs: null }),
        row({ commandId: "s4", settledBy: "startup", failed: true }),
        row({ commandId: "s5", runEndedAtMs: 32_000, runEndRecordedAtMs: 32_100 }),
        row({ commandId: "s6", runEndedAtMs: 500, runEndRecordedAtMs: 1_100 }),
      ],
      inferredRestarts: 2,
      scheduleRefusals: [
        { reason: "step_stopped", mapped: true },
        { reason: "request_running", mapped: false },
      ],
    };
    const codex: StopEvidence = {
      stops: [
        // Upper bound min(29_500 + 1_000, 31_000) - 0 = 30_500: a miss on the upper bound.
        row({ receivedAtMs: 0, runEndedAtMs: 29_500, runEndRecordedAtMs: 31_000 }),
        row({
          commandId: "c2",
          receivedAtMs: 5_000,
          runEndedAtMs: 5_000,
          runEndRecordedAtMs: 5_200,
        }),
        // Recorded before the receipt even so: a clock anomaly.
        row({
          commandId: "c3",
          receivedAtMs: 9_000,
          runEndedAtMs: 8_000,
          runEndRecordedAtMs: 8_500,
        }),
      ],
      inferredRestarts: 0,
      scheduleRefusals: [],
    };
    const report = renderStopReport([
      { trialId: "t1", harness: "claudeAgent", stops: evidence },
      { trialId: "t2", harness: "claudeAgent", stops: { error: "no such table" } },
      { trialId: "t3", harness: "claudeAgent" },
      { trialId: "t4", harness: "codex", stops: codex },
    ]);
    assert.include(
      report,
      "- Stops: 6 (interrupt_requested 5, turn_end 0, startup 1, no_open_turn 0, no_live_run 0, unsettled 0).",
    );
    assert.include(report, "- Failed Stops: 1.");
    assert.include(
      report,
      "3 samples (median 2500 ms, max 31000 ms, of the 2 that end at or after the receipt); misses 2 (over 30000 ms 1, no end recorded 1); end time unknown 1",
    );
    assert.include(
      report,
      "- Clock anomalies: 1, ending before the Stop's receipt; not hits (Fable 06:57 UTC): t1 (-500 ms).",
    );
    // Codex: labelled upper bounds, judged on them, with its own anomaly named.
    assert.include(
      report,
      "3 samples (median at most 200 ms, max at most 30500 ms, of the 2 that end at or after the receipt); misses 1 (over 30000 ms 1, no end recorded 0)",
    );
    assert.include(report, "Interrupt timing on codex cannot be measured below 1 s");
    assert.include(report, "t4 (-500 ms)");
    assert.include(report, "- Inferred restarts: 2.");
    assert.include(
      report,
      "- Refused scheduled tasks: 2 (shown on a step 1, not mapped to a step 1).",
    );
    assert.include(report, "- Stop evidence not collected in 2 of 3 trials");
    assert.include(report, "### codex\n\n- Stops: 3");
    // Claude's figures carry no upper-bound wording.
    assert.notInclude(report.split("### codex")[0]!, "at most");
  });

  it("reads a trial's Stops, inferred restarts and every refusal from its database", () => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE factory_steering_stops (command_id TEXT, settled_by TEXT, received_at TEXT,
        run_ended_at TEXT, run_end_recorded_at TEXT, failed_at TEXT);
      CREATE TABLE factory_events (event_json TEXT);
      CREATE TABLE factory_steering_schedule_refusals (command_id TEXT, reason TEXT,
        refused_at TEXT, surfaced_at TEXT);
      INSERT INTO factory_steering_stops VALUES ('s1', 'interrupt_requested',
        '2026-12-07T06:00:00.000Z', '2026-12-07T06:00:02.000Z', '2026-12-07T06:00:02.100Z', NULL),
        ('s2', 'startup', '2026-12-07T06:01:00.000Z', NULL, NULL, '2026-12-07T06:01:01.000Z');
      INSERT INTO factory_events VALUES
        ('{"kind":"steer","payload":{"type":"stop.reapplied","inferredInFlight":true}}'),
        ('{"kind":"steer","payload":{"type":"stop.reapplied","inferredInFlight":false}}');
      INSERT INTO factory_steering_schedule_refusals VALUES
        ('c1', 'step_stopped', '2026-12-07T06:02:00.000Z', '2026-12-07T06:02:05.000Z'),
        ('c2', 'request_running', '2026-12-07T06:03:00.000Z', NULL);
    `);
    const evidence = readStops(db);
    db.close();
    assert.strictEqual(evidence.stops.length, 2);
    assert.deepStrictEqual(stopSample(evidence.stops[0]!, 0), {
      kind: "sample",
      ms: 2_000,
    });
    assert.isTrue(evidence.stops[1]!.failed);
    assert.strictEqual(evidence.inferredRestarts, 1);
    assert.deepStrictEqual(evidence.scheduleRefusals, [
      { reason: "step_stopped", mapped: true },
      { reason: "request_running", mapped: false },
    ]);
  });
});
