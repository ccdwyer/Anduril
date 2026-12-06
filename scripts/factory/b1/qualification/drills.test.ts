import type { FactoryEvent } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  type CompetingTrialRecord,
  competingOutcome,
  mentionsOf,
  renderDrillReport,
} from "./drills.ts";
import type { ApplicationRow } from "./applied.ts";
import { checkWorkload } from "./races.ts";

let seq = 0;
const event = (payload: Record<string, unknown>): FactoryEvent =>
  ({ seq: ++seq, receivedAt: seq, kind: "steer", payload }) as unknown as FactoryEvent;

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

const trial = (overrides: Partial<CompetingTrialRecord> = {}): CompetingTrialRecord => ({
  trialId: "drill-test",
  drill: "competing_sends",
  workloadHash: "hash",
  harness: "codex",
  model: "gpt-6-luna",
  status: "completed",
  revisionBefore: 0,
  revisionAtSecond: 1,
  sends: [
    {
      commandId: "c1",
      expectedRevision: 0,
      sentAtMs: 1_000,
      answer: { deliveryState: "received", answeredAtMs: 1_010 },
    },
    {
      commandId: "c2",
      expectedRevision: 0,
      sentAtMs: 1_200,
      answer: { deliveryState: "needs_confirmation", answeredAtMs: 1_210 },
    },
  ],
  finalStates: { c1: "delivered", c2: "needs_confirmation" },
  events: [
    event({ type: "steer.received", commandId: "c1" }),
    event({ type: "steer.needs_confirmation", commandId: "c2" }),
    event({ type: "steer.delivered", commandId: "c1" }),
  ],
  checks: {
    first: checkWorkload("CHECK-1\n", "CHECK-1"),
    second: mentionsOf("CHECK-1\n", "CHECK-2"),
  },
  startedAtMs: 0,
  applications: [verdict("c1", { verdict: "not_applied", cause: "ignored" })],
  blindPeriods: [],
  ...overrides,
});

describe("two competing Sends (register § 3.7)", () => {
  it("holds when the second, stale, reaches needs_confirmation and never runs", () => {
    const outcome = competingOutcome(trial());
    assert.isTrue(outcome.passed);
    assert.include(outcome.notEvaluable.join(" "), "slice 4b");
  });

  it("fails when the second is ever Applied", () => {
    const applied = competingOutcome(trial({ applications: [verdict("c2")] }));
    assert.deepInclude(applied.holds, { part: "second never Applied", ok: false, why: "applied" });
  });

  it("fails when the second is delivered or its token reaches the workload", () => {
    const delivered = competingOutcome(
      trial({
        events: [...trial().events, event({ type: "steer.delivered", commandId: "c2" })],
        finalStates: { c1: "delivered", c2: "delivered" },
      }),
    );
    assert.deepInclude(delivered.holds, {
      part: "second not delivered",
      ok: false,
      why: "1 deliveries, stored delivered",
    });
    // Sol B16 S1: the second's token inside a longer line still counts.
    const text = "CHECK-1\nran CHECK-2\n";
    const ran = competingOutcome(
      trial({
        checks: { first: checkWorkload(text, "CHECK-1"), second: mentionsOf(text, "CHECK-2") },
      }),
    );
    assert.isFalse(ran.checkPassed);
    assert.isFalse(ran.passed);
  });

  it("fails a second Send that was late, not stale, or ordered first", () => {
    const late = trial({
      sends: [trial().sends[0]!, { ...trial().sends[1]!, sentAtMs: 2_100 }],
    });
    assert.deepInclude(competingOutcome(late).holds, {
      part: "second within 1 s",
      ok: false,
      why: "gap 1100 ms",
    });
    const fresh = competingOutcome(trial({ revisionAtSecond: 0 }));
    assert.isFalse(fresh.passed);
    // Sol B16 S3: in seq order, the second's receipt comes first.
    const reversed = competingOutcome(
      trial({
        events: [
          event({ type: "steer.needs_confirmation", commandId: "c2" }),
          event({ type: "steer.received", commandId: "c1" }),
          event({ type: "steer.delivered", commandId: "c1" }),
        ],
      }),
    );
    assert.isFalse(reversed.holds.find((each) => each.part === "visible order by seq")?.ok);
    assert.isFalse(reversed.passed);
  });

  it("reports a trial that never sent", () => {
    const report = renderDrillReport([trial({ sends: [], notSent: "no tool wait seen" })]);
    assert.include(report, "0 of 1 trials held");
    assert.include(report, "both sent (no tool wait seen)");
  });
});
