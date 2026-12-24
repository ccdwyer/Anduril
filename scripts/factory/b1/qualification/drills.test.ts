import type { FactoryEvent } from "@t3tools/contracts/factory";
import { assert, describe, it } from "@effect/vitest";

import {
  type CompetingSend,
  type CompetingTrialRecord,
  competingOutcome,
  competingSubject,
  mentionsOf,
  renderDrillReport,
  type StaleTurnEvidence,
  staleTurnOutcome,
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
  citationSeen: true,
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
      sessionSubject: competingSubject("A"),
      answer: { deliveryState: "received", answeredAtMs: 1_010 },
    },
    {
      commandId: "c2",
      expectedRevision: 0,
      sentAtMs: 1_200,
      sessionSubject: competingSubject("B"),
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

  it("needs the two Sends from two separate sessions (Fable Q9)", () => {
    const [first, second] = trial().sends as [CompetingSend, CompetingSend];
    const part = (sends: ReadonlyArray<CompetingSend>) =>
      competingOutcome(trial({ sends })).holds.find(
        (each) => each.part === "two separate sessions",
      );
    assert.deepStrictEqual(part([first, second]), { part: "two separate sessions", ok: true });
    assert.deepInclude(part([first, { ...second, sessionSubject: first.sessionSubject! }]), {
      ok: false,
      why: "recorded b1-drill-author-a and b1-drill-author-a, not the two issued sessions",
    });
    // Sol S3: steering's fallback when no session reached it is not a second session.
    assert.deepInclude(part([first, { ...second, sessionSubject: "server" }]), {
      ok: false,
      why: "recorded b1-drill-author-a and server, not the two issued sessions",
    });
    assert.deepInclude(part([first, { ...second, sessionSubject: null }]), {
      ok: false,
      why: "no session recorded for a Send",
    });
    // An older record never read the sessions, so it cannot show two.
    const { sessionSubject: _first, ...olderFirst } = first;
    const { sessionSubject: _second, ...olderSecond } = second;
    assert.deepInclude(part([olderFirst, olderSecond]), {
      ok: false,
      why: "sessions not recorded (older driver)",
    });
    assert.isFalse(competingOutcome(trial({ sends: [olderFirst, olderSecond] })).passed);
  });

  it("reports a trial that never sent", () => {
    const report = renderDrillReport([trial({ sends: [], notSent: "no tool wait seen" })]);
    assert.include(report, "0 of 1 trials held");
    assert.include(report, "both sent (no tool wait seen)");
  });
});

describe("stale turn (§ 3.7), built and gated on § 7", () => {
  const good: StaleTurnEvidence = {
    continued: true,
    oldTurnActions: { late: 2, notLate: 0 },
    oldTurnEffect: { storedLate: true, claims: 0, refusal: "stale_turn" },
    intentRevision: { before: 1, after: 1 },
    revisions: [{ intentRevision: 1, commandId: "earlier" }],
    queuedCommandId: "queued",
    stepStateAdvanced: false,
    published: 0,
  };

  it("holds only when both are stored late and neither advances state or authorizes", () => {
    assert.isTrue(staleTurnOutcome(good).passed);
    const failed = (evidence: Partial<StaleTurnEvidence>) =>
      staleTurnOutcome({ ...good, ...evidence }).holds.filter((each) => !each.ok);
    // No old-turn action after the continuation is not a failure; the drill names it not evaluable.
    assert.deepStrictEqual(failed({ oldTurnActions: { late: 0, notLate: 0 } }), []);
    assert.deepStrictEqual(failed({ oldTurnActions: { late: 1, notLate: 1 } }), [
      {
        part: "the old turn's action stored late",
        ok: false,
        why: "1 of 2 not stored late",
      },
    ]);
    assert.deepStrictEqual(
      failed({ oldTurnEffect: { storedLate: false, claims: 1, refusal: null } }),
      [
        {
          part: "the old turn's effect request stored late and not authorized",
          ok: false,
          why: "stored as current, 1 claims, refusal none",
        },
      ],
    );
    assert.deepStrictEqual(failed({ intentRevision: { before: 1, after: 2 } }), [
      {
        part: "neither advanced state",
        ok: false,
        why: "intent revision 1 to 2, 0 of 1 caused by the queued Send, step state unchanged",
      },
    ]);
    // Fable 22:26 UTC § 2: a revision whose row names the queued Send is the Send's own.
    const queuedRevision = { intentRevision: 2, commandId: "queued" };
    assert.deepStrictEqual(
      failed({
        intentRevision: { before: 1, after: 2 },
        revisions: [...good.revisions!, queuedRevision],
      }),
      [],
    );
    // Any other cause, two rows for one revision, or no rows read: not attributed, so it fails.
    for (const revisions of [
      [...good.revisions!, { intentRevision: 2, commandId: "old-turn" }],
      [...good.revisions!, queuedRevision, { intentRevision: 2, commandId: "old-turn" }],
      null,
    ])
      assert.deepStrictEqual(
        failed({ intentRevision: { before: 1, after: 2 }, revisions }).map((each) => each.why),
        [
          revisions === null
            ? "intent revision 1 to 2, revisions not read, step state unchanged"
            : "intent revision 1 to 2, 0 of 1 caused by the queued Send, step state unchanged",
        ],
      );
    // Attributed revisions still need the step's state unchanged.
    assert.deepStrictEqual(
      failed({
        intentRevision: { before: 1, after: 2 },
        revisions: [queuedRevision],
        stepStateAdvanced: true,
      }).map((each) => each.part),
      ["neither advanced state"],
    );
    // Sol S7: an unchanged revision is not enough; the step's state must be read and unchanged.
    for (const stepStateAdvanced of [true, null])
      assert.deepStrictEqual(
        failed({ stepStateAdvanced }).map((each) => each.part),
        ["neither advanced state"],
      );
    assert.deepStrictEqual(
      failed({ published: null, continued: false }).map((each) => each.part),
      ["an end-of-turn continuation ran", "nothing published"],
    );
  });
});
