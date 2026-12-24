// oxlint-disable effecttsgo/node-builtin-import -- A throwaway SQLite home for the driver's own query.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { FactoryEvent } from "@t3tools/contracts/factory";
import { assert, describe, it } from "@effect/vitest";

import { readSteeringChecks } from "./driver.ts";
import { claudeCodeVersionLine } from "./report.ts";
import {
  CONDITION_5,
  decideSend,
  nearestRank,
  renderSteeringReport,
  type SendRecord,
  type SendSnapshot,
  snapshotWaits,
  type SteerTrialRecord,
  steerSamples,
  summarizeSteering,
} from "./steering.ts";

const ATTEMPT = "attempt:1";
const wait = (id: string, waitClass: string, attemptId: string | null = ATTEMPT) => ({
  id,
  waitClass,
  label: "node",
  attemptId,
  openedAt: 1_000,
  deadlineAt: null,
});
const snapshot = (
  waits: SendSnapshot["waits"],
  effects: SendSnapshot["effects"] = [],
): SendSnapshot => ({ waits, effects });

describe("R10 Send decision (Fable 20:08 and 20:26 UTC)", () => {
  it("scores a Send with only tool, command or person waits open", () => {
    const decision = decideSend(
      snapshot([wait("item:a", "tool"), wait("item:b", "lint"), wait("approval:c", "approval")]),
      ATTEMPT,
    );
    assert.deepStrictEqual(decision, { scored: true, causes: [] });
  });

  it("unscores a Send while build_link or dependency install is open on the target attempt", () => {
    assert.deepStrictEqual(decideSend(snapshot([wait("item:a", "build_link")]), ATTEMPT), {
      scored: false,
      causes: ["build_link"],
    });
    assert.deepStrictEqual(decideSend(snapshot([wait("item:a", "dependency_install")]), ATTEMPT), {
      scored: false,
      causes: ["dependency_install"],
    });
    // Another attempt's held tool is not the target's.
    assert.isTrue(
      decideSend(snapshot([wait("item:a", "build_link", "attempt:2")]), ATTEMPT).scored,
    );
  });

  it("unscores on an unsettled effect, and fails closed when effects cannot be read", () => {
    const effect = {
      effectKey: "push:1",
      effectType: "push",
      state: "ambiguous",
      claim: 1,
      claimedAt: "2026-12-06T20:00:00.000Z",
      sendStartedAt: null,
    };
    assert.deepStrictEqual(decideSend(snapshot([], [effect]), ATTEMPT).causes, ["outbound_effect"]);
    assert.deepStrictEqual(decideSend(snapshot([], null), ATTEMPT).causes, ["effects_unread"]);
  });

  it("logs every open wait with its absolute deadline and never the command key", () => {
    const waits = snapshotWaits({
      "item:b": {
        waitClass: "build_link",
        label: "npm run build",
        commandKey: "secret-key",
        attemptId: ATTEMPT,
        openedAt: 2_000,
        deadlineMs: 600_000,
      },
      "approval:a": {
        waitClass: "approval",
        label: "Approve",
        attemptId: ATTEMPT,
        openedAt: 1_000,
        deadlineMs: null,
      },
    });
    assert.deepStrictEqual(
      waits.map((each) => [each.id, each.deadlineAt]),
      [
        ["approval:a", null],
        ["item:b", 602_000],
      ],
    );
    assert.notInclude(JSON.stringify(waits), "secret-key");
  });
});

let seq = 0;
const event = (receivedAt: number, payload: Record<string, unknown>): FactoryEvent =>
  ({ seq: ++seq, receivedAt, kind: "steer", payload }) as unknown as FactoryEvent;
const send = (commandId: string, scored = true): SendRecord => ({
  commandId,
  requestId: "thread:1",
  stepId: "step:thread:1",
  attemptId: ATTEMPT,
  checkAtMs: 0,
  sentAtMs: 0,
  snapshot: snapshot([]),
  decision: scored ? { scored: true, causes: [] } : { scored: false, causes: ["build_link"] },
  answer: { deliveryState: "routed", holds: 1 },
});
const trial = (
  sends: ReadonlyArray<SendRecord>,
  events: ReadonlyArray<FactoryEvent>,
  compactions: SteerTrialRecord["compactions"] = [],
): SteerTrialRecord => ({
  trialId: "r10-test",
  workloadHash: "hash",
  harness: "codex",
  model: "gpt-6-luna",
  status: "completed",
  sends,
  skipped: [],
  events,
  compactions,
});

describe("R10, R9 and N6 samples on the coordinator clock", () => {
  it("times receipt to delivered, route and classification from the command's events", () => {
    seq = 0;
    const [sample] = steerSamples(
      trial(
        [send("c1")],
        [
          event(10_000, { type: "steer.received", commandId: "c1", deliveryState: "received" }),
          event(10_400, { type: "steer.routed", commandId: "c1", deliveryState: "routed" }),
          event(10_900, { type: "hold.ambiguous", commandId: "c1", holdId: "h" }),
          event(12_500, { type: "steer.delivered", commandId: "c1", deliveryState: "delivered" }),
          event(12_600, {
            type: "steer.delivered",
            commandId: "other",
            deliveryState: "delivered",
          }),
        ],
      ),
    );
    assert.deepStrictEqual(sample!.r10, { end: "delivered", ms: 2_500 });
    assert.strictEqual(sample!.r9Ms, 400);
    assert.strictEqual(sample!.n6Ms, 900);
  });

  it("keeps a sent sample with no end as an unreached miss with its trace", () => {
    seq = 0;
    const both: SendRecord = {
      ...send("c4", false),
      decision: { scored: false, causes: ["build_link", "outbound_effect"] },
    };
    const record = trial(
      [send("c1"), send("c2"), send("c3", false), both],
      [
        event(0, { type: "steer.received", commandId: "c1", deliveryState: "received" }),
        event(10, { type: "steer.routed", commandId: "c1", deliveryState: "routed" }),
        event(20, { type: "hold.ambiguous", commandId: "c1", holdId: "h1" }),
        event(1_000, {
          type: "steer.blocked",
          commandId: "c1",
          deliveryState: "blocked",
          reason: "no_open_turn",
        }),
        event(0, { type: "steer.received", commandId: "c2", deliveryState: "received" }),
      ],
    );
    const summary = summarizeSteering("codex", [record]);
    assert.strictEqual(summary.r10.n, 2);
    // An unreached end ranks above every reached one and survives JSON (Sol B14 S8).
    assert.strictEqual(summary.r10.p95Ms, "unreached");
    assert.strictEqual(JSON.parse(JSON.stringify(summary)).r10.p95Ms, "unreached");
    assert.deepStrictEqual(summary.r10.blocked.reasons, { no_open_turn: 1 });
    // Sol B14 S6: Sends, not causes, are counted outside the 100.
    assert.strictEqual(summary.unscoredSends, 2);
    assert.deepStrictEqual(summary.unscoredCauses, { build_link: 2, outbound_effect: 1 });
    assert.deepStrictEqual(summary.effectAnomalies, ["c4: build_link, outbound_effect"]);
    assert.deepStrictEqual(summary.noReceipt, ["c3", "c4"]);
    // Sol B14 S1: a receipt never routed or never classified is a miss, not dropped.
    assert.deepStrictEqual(
      summary.r10.misses.map((miss) => miss.commandId),
      ["c2"],
    );
    assert.strictEqual(summary.r9.n, 2);
    // c1's route was blocked for no_open_turn, so it was no hand-off either (Sol B14 S9).
    assert.deepStrictEqual(
      summary.r9.misses.map((miss) => miss.commandId),
      ["c1", "c2"],
    );
    assert.deepStrictEqual(
      summary.n6.misses.map((miss) => [miss.commandId, miss.why]),
      [["c2", "never classified"]],
    );
    const report = renderSteeringReport([summary]);
    assert.include(
      report,
      "R10 miss c2: no delivered or blocked (last received). Trace: 5 steer.received.",
    );
    assert.include(report, "R9 miss c2: never handed off or needs_confirmation.");
    assert.include(report, "2 Sends (causes: build_link 2, outbound_effect 1)");
    assert.include(report, CONDITION_5);
  });

  it("keeps a held receipt in N6 when its reply was lost, and a blocked route out of R9", () => {
    seq = 0;
    const lost: SendRecord = { ...send("c1"), answer: { refused: "steering.send timed out" } };
    const summary = summarizeSteering("codex", [
      trial(
        [lost, send("c2")],
        [
          event(0, { type: "steer.received", commandId: "c1", deliveryState: "received" }),
          event(5, { type: "steer.routed", commandId: "c1", deliveryState: "routed" }),
          event(900, { type: "steer.delivered", commandId: "c1", deliveryState: "delivered" }),
          event(0, { type: "steer.received", commandId: "c2", deliveryState: "received" }),
          event(5, { type: "steer.routed", commandId: "c2", deliveryState: "routed" }),
          event(10, { type: "hold.ambiguous", commandId: "c2", holdId: "h2" }),
          event(20, {
            type: "steer.blocked",
            commandId: "c2",
            deliveryState: "blocked",
            reason: "no_next_turn",
          }),
        ],
      ),
    ]);
    // Sol B14 R2 S1: the receipt held its step, so a missing classification is an N6 miss.
    assert.deepStrictEqual(
      summary.n6.misses.map((miss) => [miss.commandId, miss.why]),
      [["c1", "never classified"]],
    );
    // Sol B14 S9: a route claimed and then blocked before the adapter is no hand-off.
    assert.deepStrictEqual(
      summary.r9.misses.map((miss) => [miss.commandId, miss.why]),
      [["c2", "routed, then blocked (no_next_turn) without a hand-off"]],
    );
    assert.strictEqual(summary.r10.blocked.n, 1);
    // Sol B14 R3 S10: a block with no route names no route.
    seq = 0;
    const unrouted = summarizeSteering("codex", [
      trial(
        [send("c3")],
        [
          event(0, { type: "steer.received", commandId: "c3", deliveryState: "received" }),
          event(4, {
            type: "steer.blocked",
            commandId: "c3",
            deliveryState: "blocked",
            reason: "adapter_cannot_deliver",
          }),
        ],
      ),
    ]);
    assert.deepStrictEqual(
      unrouted.r9.misses.map((miss) => miss.why),
      ["blocked before hand-off (adapter_cannot_deliver)"],
    );
  });

  it("counts a sample spanning a compaction in full and reports the first in detail", () => {
    seq = 0;
    const record = {
      ...trial(
        [send("c1")],
        [
          event(10_000, { type: "steer.received", commandId: "c1", deliveryState: "received" }),
          event(20_000, { type: "steer.delivered", commandId: "c1", deliveryState: "delivered" }),
        ],
        [
          { startedAt: 11_000, completedAt: 19_000, beforeTokenCount: 986_000 },
          { startedAt: 30_000, completedAt: 70_000, beforeTokenCount: 990_000 },
          { startedAt: 80_000, completedAt: null, beforeTokenCount: null },
        ],
      ),
      harness: "claudeAgent" as const,
    };
    const summary = summarizeSteering("claudeAgent", [record]);
    assert.strictEqual(summary.r10.p95Ms, 10_000);
    assert.strictEqual(summary.compactions.spanningScoredSends, 1);
    assert.strictEqual(summary.compactions.firstWithSteerPending?.commandId, "c1");
    // Sol B14 S5: every window is listed; unfinished ones are counted apart from overruns.
    assert.strictEqual(summary.compactions.overBound, 1);
    assert.strictEqual(summary.compactions.unfinished, 1);
    const report = renderSteeringReport([summary]);
    assert.include(report, "Compactions: 3; 1 over 33.00 s, 1 unfinished.");
    assert.include(
      report,
      "r10-test: started 1970-01-01T00:00:30.000Z, 40.00 s, 990000 tokens before.",
    );
    assert.include(report, "unfinished, ? tokens before.");
  });

  it("ranks p95 as sample ⌈0.95 n⌉", () => {
    assert.strictEqual(
      nearestRank(
        Array.from({ length: 100 }, (_unused, index) => index + 1),
        95,
      ),
      95,
    );
    assert.strictEqual(nearestRank([3, 1, 2], 95), 3);
    assert.strictEqual(nearestRank([], 95), null);
  });
});

describe("Claude Code version (Fable 20:42 UTC)", () => {
  it("names each version and calls out a missing or different one", () => {
    const same = claudeCodeVersionLine(["2.1.337 (Claude Code)", "2.1.337 (Claude Code)"]);
    assert.include(same, "Claude Code version: 2.1.337 (Claude Code), recorded");
    assert.notInclude(same, "must be repeated");
    assert.notInclude(same, "not recorded");
    const upgraded = claudeCodeVersionLine(["2.1.340 (Claude Code)", null]);
    assert.include(upgraded, "**not recorded for 1 trial**");
    assert.include(upgraded, "resume-replay check must be repeated");
  });
});

describe("unrecorded agent messages (d062f9ba88, Sol B13 nit)", () => {
  it("skips a root thread's launch prompt and keeps every other agent send", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "b1-steer-test-"));
    try {
      NodeFS.mkdirSync(NodePath.join(home, "userdata"));
      const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata/statev2.sqlite"));
      db.exec(`
        CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, role TEXT, payload_json TEXT);
        CREATE TABLE factory_steering_agent_sends (message_id TEXT, outcome TEXT);
        CREATE TABLE factory_attempts (attempt_id TEXT, request_id TEXT);
        CREATE TABLE factory_steering_unheld_scan (id INTEGER, scanned_through INTEGER);
        CREATE TABLE factory_steering_unheld_sends (request_id TEXT, sequence INTEGER);
        CREATE TABLE factory_steering_unheld_gaps (gap_id INTEGER, cause TEXT, request_id TEXT, after_sequence INTEGER, through_sequence INTEGER);
        INSERT INTO factory_attempts VALUES ('attempt:1', 'thread:root');
        INSERT INTO factory_steering_unheld_scan VALUES (1, 10);
      `);
      const agent = JSON.stringify({ createdBy: "agent", creationSource: "mcp" });
      const insert = db.prepare(
        "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, 'user', ?)",
      );
      // The root's launch prompt: excluded.
      insert.run("thread:root", "thread:root", agent);
      // A later agent send into the root, a subagent's launch prompt (its thread roots no
      // request), and a workflow step's prompt (request `workflow:<runId>`): all counted.
      insert.run("message:later", "thread:root", agent);
      insert.run("thread:child", "thread:child", agent);
      insert.run("thread:step", "thread:step", agent);
      // A delegated-task message and an allowed send: excluded as before.
      insert.run("message:delegated-task:1", "thread:root", agent);
      insert.run("message:allowed", "thread:root", agent);
      db.exec("INSERT INTO factory_steering_agent_sends VALUES ('message:allowed', 'allowed')");
      db.exec("INSERT INTO factory_attempts VALUES ('attempt:2', 'workflow:run-1')");
      db.close();
      const checks = readSteeringChecks(home, { setupThrough: 0, last: 10 });
      assert.strictEqual(checks?.unrecordedAgentMessages, 3);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
});
