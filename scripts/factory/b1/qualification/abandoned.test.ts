import type { FactoryEvent } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  abandonedOutcome,
  type AbandonedTrialRecord,
  authorViewOf,
  DRILL_DEADLINES,
  IDENTITIES_OPEN,
  NO_WORK_NOT_EVALUABLE,
  PARTIAL_RESULT,
  REAL_DEADLINES,
  renderAbandonedReport,
} from "./abandoned.ts";

const CREATED = 1_000_000;
let seq = 0;
const event = (receivedAt: number, payload: Record<string, unknown>, label = "label") =>
  ({
    eventId: `e${++seq}`,
    requestId: "r1",
    stepId: "step:1",
    attemptId: "a1",
    emitterId: "factory-coordinator:1",
    emitterEpoch: 1,
    sourceSeq: seq,
    observedAt: receivedAt,
    replayed: false,
    late: false,
    seq,
    receivedAt,
    kind: "steer",
    label,
    payload: { commandId: "c1", ...payload },
  }) as unknown as FactoryEvent;
const escalated = (at: number, level: string) =>
  event(at, { type: "hold.escalated", holdId: "h1", level }, `Escalated to the ${level}`);
const onTime = () => [
  event(CREATED + 5, { type: "steer.received" }),
  event(CREATED + 6, { type: "hold.ambiguous", holdId: "h1" }, "Which step does this change?"),
  escalated(CREATED + DRILL_DEADLINES.authorMs + 2_000, "author"),
  escalated(CREATED + DRILL_DEADLINES.ownerMs + 4_000, "owner"),
];

const record = (overrides: Partial<AbandonedTrialRecord> = {}): AbandonedTrialRecord => ({
  trialId: "drill-abandoned-test",
  drill: "abandoned_hold",
  variant: "on_time",
  workloadHash: "hash",
  harness: "codex",
  model: "gpt-6-luna",
  status: "completed",
  deadlines: { shortened: DRILL_DEADLINES, real: REAL_DEADLINES, writtenAtMs: CREATED - 60_000 },
  serverStarts: [{ startedAtMs: CREATED - 50_000, logged: DRILL_DEADLINES }],
  outage: null,
  commandId: "c1",
  answer: { deliveryState: "routed", receiptOrder: 1, answeredAtMs: CREATED + 10 },
  hold: {
    holdId: "h1",
    createdAtMs: CREATED,
    state: "held",
    classification: "ambiguous",
    escalationLevel: "owner",
  },
  observedAtMs: CREATED + 2 * DRILL_DEADLINES.ownerMs + 2_000,
  composerSeen: {
    author: CREATED + DRILL_DEADLINES.authorMs + 2_500,
    owner: CREATED + DRILL_DEADLINES.ownerMs + 4_500,
  },
  heldSeenAtMs: CREATED + 2 * DRILL_DEADLINES.ownerMs + 1_000,
  authorView: {
    before: { state: "needs_you", showsAuthor: false },
    at: { state: "needs_you", showsAuthor: true },
  },
  clarifications: 0,
  effectEvents: 0,
  events: onTime(),
  startedAtMs: CREATED - 70_000,
  ...overrides,
});

const restartedAtMs = CREATED + DRILL_DEADLINES.ownerMs + 5_000;
const lateRecord = (events: Array<FactoryEvent>) =>
  record({
    variant: "late_sweep",
    events,
    outage: { stoppedAtMs: CREATED + 8_000, restartedAtMs },
    serverStarts: [
      { startedAtMs: CREATED - 50_000, logged: DRILL_DEADLINES },
      { startedAtMs: restartedAtMs, logged: DRILL_DEADLINES },
    ],
    composerSeen: { owner: restartedAtMs + 4_000 },
  });
const lateEvents = (first: string, second: string, between = false, apartMs = 0) => {
  const [received, ambiguous] = onTime();
  return [
    received!,
    ambiguous!,
    escalated(restartedAtMs + 3_000, first),
    ...(between ? [event(restartedAtMs + 3_000, { type: "steer.delivered" })] : []),
    escalated(restartedAtMs + 3_000 + apartMs, second),
  ];
};

const failedParts = (input: AbandonedTrialRecord) =>
  abandonedOutcome(input)
    .holds.filter((each) => !each.ok)
    .map((each) => each.part);

describe("abandoned hold (register § 3.7, Fable 03:16 UTC)", () => {
  it("holds when both escalations land at their deadlines and nothing releases it", () => {
    assert.deepStrictEqual(failedParts(record()), []);
    assert.isTrue(abandonedOutcome(record()).passed);
  });

  it("fails an escalation past the sweep's lag, or out of order", () => {
    const late = onTime();
    late[2] = escalated(CREATED + DRILL_DEADLINES.authorMs + 6_000, "author");
    assert.deepStrictEqual(failedParts(record({ events: late })), ["author at its deadline"]);
    const [received, ambiguous, author, owner] = onTime();
    assert.include(
      failedParts(record({ events: [received!, ambiguous!, owner!, author!] })),
      "author, then owner, once each",
    );
  });

  it("fails a release, a hold no live server showed held, a clarification or work under it", () => {
    const released = [
      ...onTime(),
      event(CREATED + 100_000, { type: "hold.released", holdId: "h1" }),
    ];
    assert.include(failedParts(record({ events: released })), "never released by time");
    assert.deepStrictEqual(failedParts(record({ heldSeenAtMs: CREATED + 100_000 })), [
      "never released by time",
    ]);
    assert.deepStrictEqual(failedParts(record({ heldSeenAtMs: null })), ["never released by time"]);
    assert.deepStrictEqual(failedParts(record({ clarifications: 1 })), ["never clarified"]);
    assert.deepStrictEqual(failedParts(record({ effectEvents: 1 })), ["no work started on it"]);
  });

  it("fails deadlines the server did not use, or written after it started", () => {
    assert.deepStrictEqual(
      failedParts(
        record({ serverStarts: [{ startedAtMs: CREATED - 50_000, logged: REAL_DEADLINES }] }),
      ),
      ["every server start used the written deadlines"],
    );
    assert.deepStrictEqual(
      failedParts(
        record({
          deadlines: { shortened: DRILL_DEADLINES, real: REAL_DEADLINES, writtenAtMs: CREATED },
        }),
      ),
      ["deadlines written before the run"],
    );
  });

  it("needs each level to change what the person sees (Sol S1)", () => {
    assert.deepStrictEqual(failedParts(record({ composerSeen: {} })), [
      "the composer named the project owner",
    ]);
    const hidden = {
      before: { state: "needs_you", showsAuthor: false },
      at: { state: "needs_you", showsAuthor: false },
    };
    assert.deepStrictEqual(failedParts(record({ authorView: hidden })), [
      "Live Progress showed the author escalation",
    ]);
  });

  it("reads the author escalation from what Live Progress renders, not the hold's entry", () => {
    assert.deepStrictEqual(authorViewOf(onTime(), "h1"), {
      before: { state: "needs_you", showsAuthor: false },
      at: { state: "needs_you", showsAuthor: true },
    });
    // An older needs-you item is rendered first, so the escalation is not what the person sees.
    const outranked = [
      event(CREATED, { type: "hold.ambiguous", holdId: "h0" }, "An older hold"),
      ...onTime(),
    ];
    assert.isFalse(authorViewOf(outranked, "h1")!.at.showsAuthor);
    assert.isNull(authorViewOf(onTime().slice(0, 2), "h1"));
  });

  it("holds a late sweep only when one sweep escalated both, author first (Sol S2)", () => {
    assert.deepStrictEqual(failedParts(lateRecord(lateEvents("author", "owner"))), []);
    assert.include(
      failedParts(lateRecord(lateEvents("owner", "author"))),
      "one sweep after the restart escalated both, author first",
    );
    assert.deepStrictEqual(failedParts(lateRecord(lateEvents("author", "owner", true))), [
      "one sweep after the restart escalated both, author first",
    ]);
    // Adjacent in seq but a sweep apart: two sweeps, not one.
    assert.include(
      failedParts(lateRecord(lateEvents("author", "owner", false, 5_000))),
      "one sweep after the restart escalated both, author first",
    );
  });

  it("claims the partial result only when each harness passed every trial it needs (Sol S6)", () => {
    const full = (["claudeAgent", "codex"] as const).flatMap((harness) => [
      record({ harness }),
      record({ harness, trialId: "second" }),
      { ...lateRecord(lateEvents("author", "owner")), harness },
    ]);
    const report = renderAbandonedReport(full);
    assert.include(report, PARTIAL_RESULT);
    assert.include(report, NO_WORK_NOT_EVALUABLE);
    assert.include(report, IDENTITIES_OPEN);
    assert.include(report, "§ 3.7 has two open parts");
    assert.include(report, "author 20000 ms and owner 60000 ms");
    assert.include(report, "the real ones are 600000 ms and 1800000 ms");
    assert.include(report, "- on_time: 2 of 2 trials held what the driver can see (2 needed).");
    assert.include(report, "No trial is scored.");
    const short = renderAbandonedReport(full.slice(0, 5));
    assert.notInclude(short, PARTIAL_RESULT);
    assert.include(short, "Not proved");
    assert.include(short, NO_WORK_NOT_EVALUABLE);
    assert.include(short, IDENTITIES_OPEN);
  });
});
