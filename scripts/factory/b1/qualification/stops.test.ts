import * as NodeSqlite from "node:sqlite";
import { assert, describe, it } from "@effect/vitest";

import {
  readStops,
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

describe("Stop settlement report (Fable 05:14 and 05:48 UTC)", () => {
  it("times only interrupt Stops, and counts a miss and an unknown end apart", () => {
    assert.deepStrictEqual(stopSample(row({})), { kind: "sample", ms: 2_500 });
    assert.deepStrictEqual(stopSample(row({ runEndRecordedAtMs: null })), { kind: "miss" });
    assert.deepStrictEqual(stopSample(row({ runEndedAtMs: null })), { kind: "end_time_unknown" });
    assert.isNull(stopSample(row({ settledBy: "turn_end" })));
    assert.isNull(stopSample(row({ settledBy: null })));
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
    const report = renderStopReport([
      { harness: "claudeAgent", stops: evidence },
      { harness: "claudeAgent", stops: { error: "no such table" } },
      { harness: "claudeAgent" },
      { harness: "codex", stops: { stops: [], inferredRestarts: 0, scheduleRefusals: [] } },
    ]);
    assert.include(
      report,
      "- Stops: 6 (interrupt_requested 5, turn_end 0, startup 1, no_open_turn 0, unsettled 0).",
    );
    assert.include(report, "- Failed Stops: 1.");
    assert.include(
      report,
      "3 samples (median 2500 ms, max 31000 ms, of the 2 that end at or after the receipt); misses 2 (over 30000 ms 1, no end recorded 1); end time unknown 1",
    );
    assert.include(
      report,
      "Ending before the Stop's receipt: 1 (upstream's end time is coarser than the receipt; no delivery time).",
    );
    assert.include(report, "- Inferred restarts: 2.");
    assert.include(
      report,
      "- Refused scheduled tasks: 2 (shown on a step 1, not mapped to a step 1).",
    );
    assert.include(report, "- Stop evidence not collected in 2 of 3 trials");
    assert.include(report, "### codex\n\n- Stops: 0");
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
    assert.deepStrictEqual(stopSample(evidence.stops[0]!), { kind: "sample", ms: 2_000 });
    assert.isTrue(evidence.stops[1]!.failed);
    assert.strictEqual(evidence.inferredRestarts, 1);
    assert.deepStrictEqual(evidence.scheduleRefusals, [
      { reason: "step_stopped", mapped: true },
      { reason: "request_running", mapped: false },
    ]);
  });
});
