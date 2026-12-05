import { assert, describe, it } from "@effect/vitest";

import { sanitizeRow } from "./export-live-trace.ts";
import { bufferedOldAction, build, FIXTURES } from "./fixtures.ts";
import { liveToEnvelope, silences } from "./live.ts";
import {
  checkExpectation,
  fold,
  ingest,
  playUntil,
  playWithReconnect,
  type TraceEvent,
  viewAt,
} from "./player.ts";
import { loadCaptures } from "./report.ts";
import { nearestRank, summarizeWaits, type WaitObservation } from "./waits.ts";

describe("factory baseline fixture player", () => {
  it("shows each fixture's required PM state at 15, 30 and 120 seconds", () => {
    const problems = FIXTURES.flatMap((fixture) =>
      fixture.expect.flatMap((expectation) =>
        checkExpectation(
          fixture,
          expectation,
          playUntil(fixture, fixture.anchor_ms + expectation.at_s * 1000),
        ),
      ),
    );
    assert.deepStrictEqual(problems, []);
  });

  it("matches uninterrupted playback after a reconnect halfway", () => {
    for (const fixture of FIXTURES) {
      const receipts = fixture.events.map((event) => event.received_at);
      const first = Math.min(...receipts);
      const last = Math.max(...receipts);
      const halfway = first + (last - first) / 2;
      const checks = [...fixture.expect.map((e) => fixture.anchor_ms + e.at_s * 1000), last];
      for (const now of checks.filter((time) => time >= halfway)) {
        assert.deepStrictEqual(
          playWithReconnect(fixture, halfway, now),
          playUntil(fixture, now),
          `${fixture.id} at ${now}`,
        );
      }
    }
  });

  it("shows a ten-minute-old buffered action that arrives after a fresh heartbeat as old", () => {
    const view = playUntil(bufferedOldAction, bufferedOldAction.anchor_ms + 15_000);
    assert.strictEqual(view.last_action, "build: linked");
    assert.isAtLeast(view.action_age_ms as number, 600_000);
    assert.notStrictEqual(view.state, "working");

    // With the runner clock unmeasured, the age is unknown and the replay still is not fresh work.
    const unmeasured = {
      ...bufferedOldAction,
      events: bufferedOldAction.events.map((event) =>
        event.kind === "liveness" ? { ...event, clock_offset_ms: null } : event,
      ),
    };
    const unknownAge = playUntil(unmeasured, unmeasured.anchor_ms + 15_000);
    assert.strictEqual(unknownAge.action_age_ms, "unknown");
    // Silence still counts from the last work of known time, 15 minutes ago.
    assert.strictEqual(unknownAge.state, "longer_than_usual");

    // A check-in that calibrates the clock after a recent replay makes that work count again.
    const calibratedLater = {
      ...bufferedOldAction,
      events: build("calibrated-later", [
        { at: -200_000, kind: "liveness", clock_offset_ms: 0 },
        { at: -200_000, kind: "action", label: "build: started" },
        { at: 0, kind: "liveness", clock_offset_ms: null },
        { at: 6_000, sent: 5_000, kind: "action", label: "build: linked", replayed: true },
        { at: 8_000, kind: "liveness", clock_offset_ms: 0 },
        // The runner restarts and replays an action before its new clock is measured.
        { at: 10_000, kind: "action", label: "build: tested", replayed: true, emitter_epoch: 2 },
      ]),
    };
    const calibrated = playUntil(calibratedLater, 9_000);
    assert.strictEqual(calibrated.action_age_ms, 4_000);
    assert.strictEqual(calibrated.state, "working");
    assert.strictEqual(playUntil(calibratedLater, 10_000).state, "working");
  });

  it("replays each live A-8 capture with a silence no PM-visible event breaks", () => {
    const captures = loadCaptures();
    assert.deepStrictEqual(
      captures.map(({ name }) => name),
      ["a8-codex-long-edit", "a8-long-edit"],
    );
    for (const capture of captures) {
      const windows = silences(capture.trace, 30_000);
      assert.isNotEmpty(windows, capture.name);
      const records = ingest(liveToEnvelope(capture.trace));
      for (const window of windows) {
        const now = window.from_ms + 30_000;
        const view = viewAt(fold(records.filter((r) => r.event.received_at <= now)), now);
        // Stock T3 sends no check-in, so a busy provider looks exactly like a dead one.
        assert.strictEqual(view.state, "contact_lost", capture.name);
      }
    }
  });

  it("refreshes contact only from current-epoch check-ins and keeps each gap", () => {
    const at = (events: TraceEvent[], now: number) => {
      const projection = fold(ingest(events).filter((r) => r.event.received_at <= now));
      return { view: viewAt(projection, now), gaps: projection.contact_gaps };
    };

    // Actions do not refresh contact, and an action while contact is lost does not restore it.
    const actions = build("contact-actions", [
      { at: 0, kind: "liveness" },
      { at: 29_000, kind: "action", label: "edit: a" },
      { at: 35_000, kind: "action", label: "edit: b" },
      { at: 45_000, kind: "liveness" },
    ]);
    assert.deepStrictEqual(at(actions, 30_000).view, {
      state: "contact_lost",
      since_check_in_ms: 30_000,
      last_action: "edit: a",
      action_age_ms: 1_000,
    });
    assert.strictEqual(at(actions, 40_000).view.state, "contact_lost");
    assert.strictEqual(at(actions, 40_000).view.last_action, "edit: b");
    // The first check-in restores contact at once, and the gap stays in the timeline.
    assert.strictEqual(at(actions, 45_000).view.state, "working");
    assert.deepStrictEqual(at(actions, 45_000).gaps, [{ lost_at: 30_000, restored_at: 45_000 }]);

    // A check-in exactly at the deadline is a recovery.
    const boundary = build("contact-boundary", [
      { at: 0, kind: "liveness" },
      { at: 10_000, kind: "action", label: "edit: a" },
      { at: 30_000, kind: "liveness" },
    ]);
    assert.strictEqual(at(boundary, 30_000).view.state, "working");
    assert.deepStrictEqual(at(boundary, 30_000).gaps, [{ lost_at: 30_000, restored_at: 30_000 }]);

    // A check-in from a superseded epoch refreshes nothing.
    const staleEpoch = build("contact-stale-epoch", [
      { at: 0, kind: "liveness" },
      { at: 5_000, kind: "liveness", emitter_epoch: 2 },
      { at: 20_000, kind: "action", label: "edit: a", emitter_epoch: 2 },
      { at: 34_000, kind: "liveness" },
    ]);
    assert.strictEqual(at(staleEpoch, 35_000).view.state, "contact_lost");
  });

  it("exports only structural fields from a live event", () => {
    const payload = {
      id: "item-secret-id",
      threadId: "thread-secret",
      type: "file_change",
      status: "running",
      title: "Edit /Users/someone/private/app.ts",
      text: "customer data",
      streaming: false,
    };
    const exported = sanitizeRow(
      {
        sequence: 7,
        event_type: "turn-item.updated",
        occurred_at: "2026-01-01T00:00:01.500Z",
        payload_json: JSON.stringify(payload),
      },
      Date.parse("2026-01-01T00:00:00.000Z"),
      new Map(),
    );
    assert.deepStrictEqual(exported, {
      seq: 7,
      t_ms: 1_500,
      type: "turn-item.updated",
      item_type: "file_change",
      item_ref: 1,
      item_status: "running",
      text_length: 13,
      streaming: false,
    });
  });

  it("reports cold-start limits below 30 observations and nearest-rank percentiles above", () => {
    const observations = (provenance: "live" | "synthetic", waitClass: string, n: number) =>
      Array.from({ length: n }, (_, i): WaitObservation => ({
        provenance,
        source: "test",
        class: waitClass,
        duration_ms: (i + 1) * 1000,
      }));
    const rows = summarizeWaits([
      ...observations("live", "build_link", 40),
      ...observations("live", "test_run", 29),
      ...observations("synthetic", "build_link", 2),
    ]);
    assert.deepStrictEqual(
      rows.map((row) => [row.provenance, row.class, row.n, row.p50_ms, row.p95_ms]),
      [
        ["live", "build_link", 40, 20_000, 38_000],
        ["live", "test_run", 29, null, null],
        ["synthetic", "build_link", 2, null, null],
      ],
    );
    assert.strictEqual(nearestRank([5], 95), 5);
  });
});
