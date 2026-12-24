import type { FactoryEvent } from "@t3tools/contracts/factory";
import { assert, describe, it } from "@effect/vitest";

import {
  abandonedOutcome,
  type AbandonedTrialRecord,
  authorViewOf,
  DRILL_DEADLINES,
  escalationRecipients,
  IDENTITIES_OPEN,
  INVALID_BY_NOTE,
  NO_WORK_NOT_EVALUABLE,
  ON_TIME_RESULT,
  ownerViewOf,
  PARTIAL_RESULT,
  REAL_DEADLINES,
  renderAbandonedReport,
  renderEscalationRecipientLines,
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
  ownerView: {
    before: { state: "needs_you", showsOwner: false },
    at: { state: "needs_you", showsOwner: true },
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

  it("needs Live Progress to name the owner level apart from the author level (896dcafccd)", () => {
    assert.deepStrictEqual(ownerViewOf(onTime(), "h1"), {
      before: { state: "needs_you", showsOwner: false },
      at: { state: "needs_you", showsOwner: true },
    });
    const hidden = {
      before: { state: "needs_you", showsOwner: true },
      at: { state: "needs_you", showsOwner: true },
    };
    assert.deepStrictEqual(failedParts(record({ ownerView: hidden })), [
      "Live Progress showed the owner escalation",
    ]);
    // A trial collected before the owner label merged is not checked for it, and the report says so.
    const { ownerView: _dropped, ...before896 } = record();
    assert.deepStrictEqual(failedParts(before896), []);
    assert.include(
      renderAbandonedReport([before896, record({ trialId: "after" })]),
      "was checked in 1 of 2 valid trials; the other 1 were not checked (collected before it merged, or made no hold), which is not a pass.",
    );
  });

  it("counts an invalid trial as neither held nor failed, and says why (Fable 06:07 UTC)", () => {
    const invalid = record({
      trialId: "collided",
      invalid: "both harnesses started on port 47500",
    });
    assert.isFalse(abandonedOutcome(invalid).passed);
    const report = renderAbandonedReport([record(), invalid]);
    assert.include(report, "- on_time: 1 of 1 valid trials held");
    assert.include(report, "collided: **invalid**: both harnesses started on port 47500.");
    assert.include(report, "- Invalid: 1 trial, counted as neither held nor failed");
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

  it("keeps what the driver measured apart from notes written after the run (Fable 06:23)", () => {
    const report = renderAbandonedReport([
      record({ driver: { commit: "abc123", uncommitted: true } }),
      record({ trialId: "noted", driverNote: "d9a45d36be plus uncommitted changes" }),
      record({ trialId: "failed", clarifications: 1, failureCause: "a driver bug" }),
      record({ trialId: "collided", invalid: INVALID_BY_NOTE, invalidNote: "port shared" }),
    ]);
    assert.include(report, "    - driver: abc123 with uncommitted changes");
    assert.include(
      report,
      "    - note added after the run, driver: d9a45d36be plus uncommitted changes",
    );
    assert.include(report, "    - note added after the run, cause: a driver bug");
    assert.include(report, "collided: **invalid**: marked invalid by a note added after the run.");
    assert.include(report, "    - note added after the run, invalid: port shared");
    assert.include(report, "collided (marked invalid by a note added after the run)");
    assert.notInclude(report, "collided (port shared)");
    assert.notInclude(report, "; cause:");
  });

  it("claims the late-sweep order only after three late sweeps per harness (Sol S6, Fable 06:07)", () => {
    const run = (lateTrials: number) =>
      (["claudeAgent", "codex"] as const).flatMap((harness) => [
        record({ harness }),
        record({ harness, trialId: "second" }),
        ...Array.from({ length: lateTrials }, (_unused, index) => ({
          ...lateRecord(lateEvents("author", "owner")),
          harness,
          trialId: `late-${index}`,
        })),
      ]);
    const full = renderAbandonedReport(run(3));
    assert.include(full, PARTIAL_RESULT);
    assert.include(full, NO_WORK_NOT_EVALUABLE);
    assert.include(full, IDENTITIES_OPEN);
    assert.include(full, "§ 3.7 has two open parts");
    assert.include(full, "author 20000 ms and owner 60000 ms");
    assert.include(full, "the real ones are 600000 ms and 1800000 ms");
    assert.include(full, "- on_time: 2 of 2 valid trials held what the driver can see (2 needed).");
    assert.include(full, "No trial is scored.");
    const once = renderAbandonedReport(run(1));
    assert.notInclude(once, PARTIAL_RESULT);
    assert.include(once, ON_TIME_RESULT);
    assert.include(once, "observed in 1 trial for claudeAgent and 1 trial for codex");
    assert.include(full, "was checked in 10 of 10 valid trials.");
    // Sol S2: late-sweep counts are stated even when another harness has none or on time failed.
    const lopsided = renderAbandonedReport(run(1).filter((each) => each.harness === "claudeAgent"));
    assert.include(lopsided, "Not proved: each harness needs 2 on-time trials that held.");
    assert.include(lopsided, "observed in 1 trial for claudeAgent and 0 trials for codex");
    // Codex's late sweep missing: on time stands, and the late count says 0 for codex.
    const short = renderAbandonedReport(run(1).slice(0, 5));
    assert.include(short, ON_TIME_RESULT);
    assert.include(short, "observed in 1 trial for claudeAgent and 0 trials for codex");
    assert.include(short, NO_WORK_NOT_EVALUABLE);
    assert.include(short, IDENTITIES_OPEN);
  });

  it("counts escalations by recipient, a null one apart as an anomaly (Fable 19:59 UTC rule 5)", () => {
    const at = (level: string, extra: Record<string, unknown>) =>
      event(CREATED, { type: "hold.escalated", holdId: "h1", level, ...extra });
    const escalations = escalationRecipients([
      record({
        trialId: "named",
        events: [at("author", { recipient: "owner:1" }), at("owner", { recipient: "owner:1" })],
      }),
      record({
        trialId: "no-owner",
        events: [
          at("author", { recipient: "owner:1" }),
          at("owner", { recipient: null, recipientMissingReason: "no_project_owner" }),
        ],
      }),
      record({
        trialId: "odd",
        harness: "claudeAgent",
        events: [at("author", { recipient: null }), at("owner", { recipient: "" }), ...onTime()],
      }),
    ]);
    assert.deepStrictEqual(
      escalations.map((each) => [each.trialId, each.level, each.recipient, each.why]),
      [
        ["named", "author", "named", undefined],
        ["named", "owner", "named", undefined],
        ["no-owner", "author", "named", undefined],
        ["no-owner", "owner", "none", "no_project_owner"],
        ["odd", "author", "none", "no reason recorded"],
        ["odd", "owner", "none", "recipient empty or malformed"],
        ["odd", "author", "unrecorded", undefined],
        ["odd", "owner", "unrecorded", undefined],
      ],
    );
    assert.deepStrictEqual(renderEscalationRecipientLines(escalations), [
      "- `hold.escalated`, claudeAgent: 0 with a named recipient; 2 with no recipient (an anomaly); 2 with no recipient field (written before it existed).",
      "  - **Anomaly: `hold.escalated` with no recipient in trial odd** (claudeAgent, author level): no reason recorded (Fable 19:59 UTC).",
      "  - **Anomaly: `hold.escalated` with no recipient in trial odd** (claudeAgent, owner level): recipient empty or malformed (Fable 19:59 UTC).",
      "- `hold.escalated`, codex: 3 with a named recipient; 1 with no recipient (an anomaly).",
      "  - **Anomaly: `hold.escalated` with no recipient in trial no-owner** (codex, owner level): no_project_owner (Fable 19:59 UTC).",
    ]);
    assert.include(
      renderAbandonedReport([
        record({ events: [at("owner", { recipient: null, recipientMissingReason: "no_author" })] }),
      ]),
      "  - **Anomaly: `hold.escalated` with no recipient in trial drill-abandoned-test** (codex, owner level): no_author (Fable 19:59 UTC).",
    );
  });
});
