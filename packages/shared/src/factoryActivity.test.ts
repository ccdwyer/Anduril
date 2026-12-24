import { assert, describe, it } from "@effect/vitest";
import { FactoryActivityProjection, type FactoryEvent } from "@t3tools/contracts/factory";
import * as Schema from "effect/Schema";

import {
  FACTORY_ATTEMPT_ENDED,
  FACTORY_CONTACT_STALE_MS,
  FACTORY_STEP_DEADLINE_MS,
  FACTORY_TURN_ENDED,
  FACTORY_TURN_STARTED,
  FACTORY_WAIT_THRESHOLDS,
  FACTORY_UNCLASSIFIED_WARN_MS,
  type FactoryActivityView,
  emptyFactoryActivityProjection,
  factoryActivityViewAt,
  factoryProbeCoverage,
  foldFactoryEvents,
} from "./factoryActivity.ts";

// Older stored projections lack newer fields; the schema's decoding defaults fill them.
const decodeProjection = Schema.decodeUnknownSync(FactoryActivityProjection);

const MIN = 60_000;
const T0 = 1_000_000;
/**
 * The fold reads a wait's thresholds from its `wait_opened` payload, so these tests pin their own
 * 45 s warning and 60 s deadline instead of the `test_run` values in force (register § 12.1, D5).
 */
const TEST_RUN_FIXTURE = { warnMs: 45_000, deadlineMs: 60_000 } as const;

let seq = 0;
const ev = (partial: {
  readonly kind: FactoryEvent["kind"];
  readonly payload: Readonly<Record<string, unknown>>;
  readonly receivedAt: number;
  readonly [field: string]: unknown;
}): FactoryEvent =>
  ({
    eventId: `e${++seq}`,
    requestId: "thread",
    runId: "run",
    stepId: "step",
    attemptId: "attempt",
    turnEpoch: 1,
    leaseFence: 1,
    emitterId: "session:a",
    emitterEpoch: 1,
    sourceSeq: seq,
    observedAt: partial.receivedAt,
    replayed: false,
    label: "label",
    intentRevision: 0,
    late: false,
    seq,
    ...partial,
  }) as unknown as FactoryEvent;

const handshake = (at: number, emitterEpoch = 1, clockOffsetMs: number | null = 0) =>
  ev({
    kind: "liveness",
    receivedAt: at,
    emitterEpoch,
    payload: { type: "handshake", clockOffsetMs, clockUncertaintyMs: 0 },
  });
const checkIn = (at: number, emitterEpoch = 1) =>
  ev({ kind: "liveness", receivedAt: at, emitterEpoch, payload: { type: "check_in" } });
const turnStarted = (at: number) =>
  ev({
    kind: "action",
    receivedAt: at,
    label: "Turn started",
    payload: { type: "action", itemKind: FACTORY_TURN_STARTED },
  });
const action = (at: number, label: string, extra: Readonly<Record<string, unknown>> = {}) =>
  ev({
    kind: "action",
    receivedAt: at,
    label,
    payload: { type: "action", itemKind: "file_change" },
    ...extra,
  });
const checkIns = (from: number, to: number) => {
  const out: FactoryEvent[] = [];
  for (let at = from; at <= to; at += 10_000) out.push(checkIn(at));
  return out;
};
const view = (events: ReadonlyArray<FactoryEvent>, now: number): FactoryActivityView =>
  factoryActivityViewAt(foldFactoryEvents(events), now);

describe("factoryActivity liveness and freshness (B1-3)", () => {
  it("keeps the last useful action unchanged through ten minutes of check-ins", () => {
    const events = [handshake(T0), turnStarted(T0), action(T0 + 1_000, "Edited App.tsx")];
    events.push(...checkIns(T0 + 10_000, T0 + 10 * MIN));
    const result = view(events, T0 + 10 * MIN);
    assert.strictEqual(result.lastAction, "Edited App.tsx");
    assert.strictEqual(result.actionAgeMs, 10 * MIN - 1_000);
    assert.strictEqual(result.state, "longer_than_usual");
  });

  it("shows a buffered old action with its true age", () => {
    const events = [handshake(T0), turnStarted(T0), checkIn(T0 + 10 * MIN)];
    events.push(action(T0 + 10 * MIN + 500, "Ran the build", { observedAt: T0, replayed: true }));
    const result = view(events, T0 + 10 * MIN + 1_000);
    assert.strictEqual(result.lastAction, "Ran the build");
    assert.strictEqual(result.actionAgeMs, 10 * MIN + 1_000);
    assert.notStrictEqual(result.state, "working");
  });

  it("says age unknown when the runner clock offset is unmeasured", () => {
    const events = [handshake(T0, 1, null), turnStarted(T0), action(T0 + 1_000, "Edited")];
    const result = view(events, T0 + 5_000);
    assert.strictEqual(result.actionAgeMs, "unknown");
    assert.strictEqual(result.actionReceivedAt, T0 + 1_000);
  });

  it("ignores events and check-ins from a superseded epoch", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      action(T0 + 1_000, "Current"),
      handshake(T0 + 2_000, 2),
      ev({ ...action(T0 + 3_000, "Old epoch"), emitterEpoch: 1, late: true }),
      checkIn(T0 + 20_000, 1),
    ];
    const projection = foldFactoryEvents(events);
    assert.strictEqual(projection.lastUseful?.label, "Current");
    assert.strictEqual(projection.contact["session:a"]?.lastContactAt, T0 + 2_000);
    assert.strictEqual(projection.lateCount, 1);
  });

  it("loses contact at 30 s despite a buffered action, and recovers on the next check-in", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      action(T0 + 29_000, "Buffered", { observedAt: T0 + 1_000, replayed: true }),
    ];
    const lost = view(events, T0 + FACTORY_CONTACT_STALE_MS);
    assert.strictEqual(lost.state, "contact_lost");
    assert.strictEqual(lost.sinceCheckInMs, FACTORY_CONTACT_STALE_MS);
    assert.strictEqual(lost.lastAction, "Buffered");

    const recovered = foldFactoryEvents([...events, checkIn(T0 + 45_000)]);
    assert.deepStrictEqual(recovered.contactGaps as ReadonlyArray<unknown>, [
      { emitterId: "session:a", lostAt: T0 + FACTORY_CONTACT_STALE_MS, restoredAt: T0 + 45_000 },
    ]);
    assert.notStrictEqual(factoryActivityViewAt(recovered, T0 + 46_000).state, "contact_lost");
  });

  it("keeps an outage when the runner re-handshakes on the same or a newer epoch", () => {
    const base = [handshake(T0), turnStarted(T0)];
    // A same-epoch handshake is not a check-in: it neither refreshes contact nor ends the loss.
    const same = foldFactoryEvents([...base, handshake(T0 + 50_000)]);
    assert.strictEqual(same.contactGaps.length, 0);
    assert.strictEqual(same.contact["session:a"]?.lastContactAt, T0);
    assert.strictEqual(factoryActivityViewAt(same, T0 + 51_000).state, "contact_lost");
    const newer = foldFactoryEvents([...base, handshake(T0 + 50_000, 2)]);
    assert.deepStrictEqual(newer.contactGaps as ReadonlyArray<unknown>, [
      { emitterId: "session:a", lostAt: T0 + FACTORY_CONTACT_STALE_MS, restoredAt: T0 + 50_000 },
    ]);
    assert.strictEqual(newer.contact["session:a"]?.emitterEpoch, 2);
  });

  it("ignores a late handshake that names a newer epoch (Fable, 15:36 UTC)", () => {
    // A fenced-off runner's handshake is stored late: it neither sets contact nor ends the loss.
    const fenced = foldFactoryEvents([
      handshake(T0),
      turnStarted(T0),
      ev({ ...handshake(T0 + 50_000, 2), late: true }),
    ]);
    assert.strictEqual(fenced.contactGaps.length, 0);
    assert.strictEqual(fenced.contact["session:a"]?.lastContactAt, T0);
    assert.strictEqual(fenced.contact["session:a"]?.emitterEpoch, 1);
    assert.strictEqual(factoryActivityViewAt(fenced, T0 + 51_000).state, "contact_lost");
  });

  it("keeps a fresh decision or evidence from hiding stale builder work", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      action(T0 + 1_000, "Edited App.tsx"),
      ...checkIns(T0 + 10_000, T0 + 5 * MIN),
      ev({ kind: "decision", receivedAt: T0 + 5 * MIN, label: "Approved", payload: { type: "x" } }),
      ev({
        kind: "evidence",
        receivedAt: T0 + 5 * MIN,
        label: "Screenshot",
        payload: { type: "y" },
      }),
    ];
    events.push(
      ev({
        kind: "decision",
        receivedAt: T0 + 5 * MIN + 1,
        observedAt: T0,
        replayed: true,
        label: "Older approval",
        sourceSeq: 0,
        payload: { type: "x" },
      }),
    );
    const result = view(events, T0 + 5 * MIN);
    assert.strictEqual(result.lastAction, "Edited App.tsx");
    assert.strictEqual(result.state, "longer_than_usual");
    const projection = foldFactoryEvents(events);
    assert.strictEqual(projection.lastDecision?.label, "Approved");
    // Two buffered decisions from one emitter: source order, not arrival, picks the latest.
    const buffered = (sourceSeq: number, label: string) =>
      ev({
        kind: "decision",
        receivedAt: T0 + 6 * MIN,
        observedAt: T0 + sourceSeq,
        replayed: true,
        emitterId: "session:b",
        sourceSeq,
        label,
        payload: { type: "x" },
      });
    const reordered = foldFactoryEvents([buffered(11, "Second"), buffered(10, "First")]);
    assert.strictEqual(reordered.lastDecision?.label, "Second");
    assert.strictEqual(reordered.lastDecision?.observedAt, T0 + 11);
    // Across emitters, coordinator time decides: the coordinator's own clock, or corrected runner time.
    const decision = (at: number, observedAt: number, emitterId: string, replayed: boolean) =>
      ev({
        kind: "decision",
        receivedAt: at,
        observedAt,
        replayed,
        emitterId,
        label: `${emitterId}@${observedAt}`,
        payload: { type: "x" },
      });
    const crossed = foldFactoryEvents([
      handshake(T0),
      decision(T0 + 10, T0 + 5, "coordinator:steering:thread", false),
      decision(T0 + 20, T0 + 8, "session:a", true),
      decision(T0 + 30, T0 + 1, "coordinator:steering:thread", false),
    ]);
    assert.strictEqual(crossed.lastDecision?.label, `session:a@${T0 + 8}`);
    assert.strictEqual(projection.lastEvidence?.label, "Screenshot");
  });

  it("is idle, not contact lost, between turns", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      action(T0 + 1_000, "Replied"),
      ev({
        kind: "action",
        receivedAt: T0 + 2_000,
        label: "Turn finished",
        payload: { type: "action", itemKind: FACTORY_TURN_ENDED },
      }),
    ];
    assert.strictEqual(view(events, T0 + 10 * MIN).state, "idle");
  });
});

describe("factoryActivity waits (B1-4)", () => {
  const openTest = (at: number) =>
    ev({
      kind: "wait_opened",
      receivedAt: at,
      label: "vp test run",
      payload: {
        type: "wait_opened",
        waitId: "w1",
        waitClass: "test_run",
        unblocker: "Tests",
        ...TEST_RUN_FIXTURE,
      },
    });
  const probe = (at: number, result: "progress" | "no_progress") =>
    ev({
      kind: "liveness",
      receivedAt: at,
      payload: { type: "probe", waitId: "w1", probe: result },
    });

  it("flags appears stuck only after three no-progress probes at or after the deadline", () => {
    const base = [
      handshake(T0),
      turnStarted(T0),
      openTest(T0),
      ...checkIns(T0 + 10_000, T0 + 120_000),
    ];
    assert.strictEqual(view(base, T0 + 30_000).state, "waiting_on");
    assert.strictEqual(view(base, T0 + 50_000).state, "longer_than_usual");
    const two = [...base, probe(T0 + 60_000, "no_progress"), probe(T0 + 70_000, "no_progress")];
    assert.strictEqual(view(two, T0 + 75_000).state, "longer_than_usual");
    const before = [...base, probe(T0 + 50_000, "no_progress"), ...two.slice(base.length)];
    assert.strictEqual(view(before, T0 + 75_000).state, "longer_than_usual");
    const three = [...two, probe(T0 + 80_000, "no_progress")];
    const stuck = view(three, T0 + 81_000);
    assert.strictEqual(stuck.state, "appears_stuck");
    assert.strictEqual(stuck.detail, "vp test run");
  });

  it("counts probes by when they were taken, not when they arrived", () => {
    const buffered = (taken: number, received: number) =>
      ev({
        kind: "liveness",
        receivedAt: received,
        observedAt: taken,
        replayed: true,
        payload: { type: "probe", waitId: "w1", probe: "no_progress" },
      });
    const events = [
      handshake(T0),
      turnStarted(T0),
      openTest(T0),
      ...checkIns(T0 + 10_000, T0 + 120_000),
      buffered(T0 + 20_000, T0 + 61_000),
      buffered(T0 + 30_000, T0 + 62_000),
      buffered(T0 + 40_000, T0 + 63_000),
    ];
    assert.strictEqual(view(events, T0 + 64_000).state, "longer_than_usual");
    // Samples order by when they were taken: delayed progress between them breaks the run.
    const run = [
      ...events,
      probe(T0 + 60_000, "no_progress"),
      probe(T0 + 70_000, "no_progress"),
      probe(T0 + 80_000, "no_progress"),
    ];
    assert.strictEqual(view(run, T0 + 81_000).state, "appears_stuck");
    const delayed = ev({
      kind: "liveness",
      receivedAt: T0 + 85_000,
      observedAt: T0 + 75_000,
      replayed: true,
      payload: { type: "probe", waitId: "w1", probe: "progress" },
    });
    assert.strictEqual(view([...run, delayed], T0 + 86_000).state, "longer_than_usual");
  });

  it("resets the probe run when a probe reports progress", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      openTest(T0),
      ...checkIns(T0 + 10_000, T0 + 120_000),
      probe(T0 + 60_000, "no_progress"),
      probe(T0 + 70_000, "no_progress"),
      probe(T0 + 80_000, "progress"),
      probe(T0 + 90_000, "no_progress"),
    ];
    assert.strictEqual(view(events, T0 + 95_000).state, "longer_than_usual");
  });

  it("flags a repeated failure signature with a breached deadline", () => {
    const loop: FactoryEvent[] = [handshake(T0), turnStarted(T0)];
    for (let index = 0; index < 3; index += 1) {
      loop.push(
        ev({
          kind: "wait_closed",
          receivedAt: T0 + index * 1_000,
          label: "vp test run",
          payload: {
            type: "wait_closed",
            waitId: `f${index}`,
            outcome: "failed",
            failureSignature: "tsc:TS2322",
          },
        }),
      );
    }
    const other = [...loop];
    loop.push(openTest(T0 + 5_000), ...checkIns(T0 + 10_000, T0 + 70_000));
    assert.strictEqual(view(loop, T0 + 64_000).state, "longer_than_usual");
    assert.strictEqual(view(loop, T0 + 65_000).state, "appears_stuck");
    // Failures of other work in the same step never mark this wait stuck.
    other.push(
      ev({ ...openTest(T0 + 5_000), label: "vp lint" }),
      ...checkIns(T0 + 10_000, T0 + 70_000),
    );
    assert.strictEqual(view(other, T0 + 65_000).state, "longer_than_usual");
  });

  it("ties a failure streak to its own step", () => {
    const events: FactoryEvent[] = [handshake(T0), turnStarted(T0)];
    for (let index = 0; index < 3; index += 1) {
      events.push(
        ev({
          kind: "wait_closed",
          receivedAt: T0 + index * 1_000,
          stepId: "child-step",
          payload: {
            type: "wait_closed",
            waitId: `f${index}`,
            outcome: "failed",
            failureSignature: "tsc:TS2322",
          },
        }),
      );
    }
    events.push(openTest(T0 + 5_000), ...checkIns(T0 + 10_000, T0 + 70_000));
    assert.strictEqual(view(events, T0 + 65_000).state, "longer_than_usual");
  });

  describe("step deadline (Fable, 2026-12-06 15:38 UTC)", () => {
    const DEADLINE = FACTORY_STEP_DEADLINE_MS;
    const closed = (
      at: number,
      label: string,
      outcome: "succeeded" | "failed",
      extra: Readonly<Record<string, unknown>> = {},
      signature = "verify:npm run verify exit 1",
    ) =>
      ev({
        kind: "wait_closed",
        receivedAt: at,
        label,
        payload: {
          type: "wait_closed",
          waitId: `c${at}`,
          outcome,
          ...(outcome === "failed" ? { failureSignature: signature } : {}),
        },
        ...extra,
      });
    // Contact at `now`, from a check-in that names no attempt, so it never moves the step clock.
    const stateAt = (events: ReadonlyArray<FactoryEvent>, now: number) =>
      view([...events, ev({ ...checkIn(now - 1_000), attemptId: null })], now).state;
    const BUILD = "npm run build:link";
    const VERIFY = "npm run verify";
    // Build succeeds, then verify fails three times with one signature.
    const buildThenVerifyLoop = () => [
      handshake(T0),
      turnStarted(T0),
      closed(T0 + 10_000, BUILD, "succeeded"),
      closed(T0 + 60_000, VERIFY, "failed"),
      closed(T0 + 120_000, VERIFY, "failed"),
      closed(T0 + 180_000, VERIFY, "failed"),
    ];

    it("flags the loop at the deadline, from the attempt start, with no open wait", () => {
      const events = buildThenVerifyLoop();
      assert.notStrictEqual(stateAt(events, T0 + DEADLINE - 1), "appears_stuck");
      const at = view(
        [...events, ev({ ...checkIn(T0 + DEADLINE), attemptId: null })],
        T0 + DEADLINE,
      );
      assert.strictEqual(at.state, "appears_stuck");
      assert.strictEqual(at.detail, VERIFY);
    });

    it("shows nothing new for the same streak before the deadline", () => {
      const healthy = [
        handshake(T0),
        turnStarted(T0),
        closed(T0 + 10_000, BUILD, "succeeded"),
        closed(T0 + 60_000, VERIFY, "succeeded"),
        closed(T0 + 120_000, VERIFY, "succeeded"),
        closed(T0 + 180_000, VERIFY, "succeeded"),
      ];
      for (const now of [T0 + 190_000, T0 + 300_000, T0 + DEADLINE - 1]) {
        assert.strictEqual(stateAt(buildThenVerifyLoop(), now), stateAt(healthy, now));
      }
    });

    it("resets on a success of the same label, not of a different label", () => {
      const start = [handshake(T0), turnStarted(T0)];
      const otherSuccess = [
        ...start,
        closed(T0 + 60_000, VERIFY, "failed"),
        closed(T0 + 120_000, VERIFY, "failed"),
        closed(T0 + 150_000, BUILD, "succeeded"),
        closed(T0 + 180_000, VERIFY, "failed"),
      ];
      assert.strictEqual(stateAt(otherSuccess, T0 + DEADLINE), "appears_stuck");
      const sameSuccess = [
        ...start,
        closed(T0 + 60_000, VERIFY, "failed"),
        closed(T0 + 120_000, VERIFY, "failed"),
        closed(T0 + 150_000, VERIFY, "succeeded"),
        closed(T0 + 180_000, VERIFY, "failed"),
      ];
      assert.notStrictEqual(stateAt(sameSuccess, T0 + DEADLINE), "appears_stuck");
      // A later success of that label clears a raised flag; an edit does not.
      const flagged = buildThenVerifyLoop();
      flagged.push(action(T0 + DEADLINE + 1_000, "Edited src/verify.ts"));
      assert.strictEqual(stateAt(flagged, T0 + DEADLINE + 2_000), "appears_stuck");
      flagged.push(closed(T0 + DEADLINE + 3_000, VERIFY, "succeeded"));
      assert.notStrictEqual(stateAt(flagged, T0 + DEADLINE + 4_000), "appears_stuck");
    });

    it("resets on a different signature for the same label", () => {
      const events = [
        handshake(T0),
        turnStarted(T0),
        closed(T0 + 60_000, VERIFY, "failed"),
        closed(T0 + 120_000, VERIFY, "failed"),
        closed(T0 + 180_000, VERIFY, "failed", {}, "verify:npm run verify exit 2"),
      ];
      assert.notStrictEqual(stateAt(events, T0 + DEADLINE), "appears_stuck");
      const flagged = buildThenVerifyLoop();
      flagged.push(closed(T0 + DEADLINE + 1_000, VERIFY, "failed", {}, "other"));
      assert.notStrictEqual(stateAt(flagged, T0 + DEADLINE + 2_000), "appears_stuck");
    });

    it("restarts the clock and the streak on a new attempt, not on a continuation turn", () => {
      const second = { attemptId: "attempt-2" };
      const reassigned = [
        ...buildThenVerifyLoop(),
        ev({ ...turnStarted(T0 + 300_000), ...second }),
        closed(T0 + 310_000, VERIFY, "failed", second),
        closed(T0 + 320_000, VERIFY, "failed", second),
      ];
      // The first attempt's failures do not carry over, and its clock no longer counts.
      assert.notStrictEqual(stateAt(reassigned, T0 + DEADLINE), "appears_stuck");
      assert.notStrictEqual(stateAt(reassigned, T0 + 300_000 + DEADLINE), "appears_stuck");
      // A monitor probe for the replaced attempt, stored late, neither restarts nor clears this one.
      reassigned.push(
        ev({
          kind: "liveness",
          receivedAt: T0 + 325_000,
          emitterId: "coordinator:monitor",
          payload: { type: "probe", waitId: "w-old", probe: "no_progress" },
        }),
      );
      reassigned.push(closed(T0 + 330_000, VERIFY, "failed", second));
      assert.notStrictEqual(stateAt(reassigned, T0 + 300_000 + DEADLINE - 1), "appears_stuck");
      assert.strictEqual(stateAt(reassigned, T0 + 300_000 + DEADLINE), "appears_stuck");
      // A new attempt also clears a raised flag.
      const cleared = [...buildThenVerifyLoop(), ev({ ...turnStarted(T0 + DEADLINE), ...second })];
      assert.notStrictEqual(stateAt(cleared, T0 + DEADLINE + 1_000), "appears_stuck");

      const continued = [
        ...buildThenVerifyLoop(),
        ev({
          kind: "action",
          receivedAt: T0 + 300_000,
          label: "Turn finished",
          payload: { type: "action", itemKind: FACTORY_TURN_ENDED },
        }),
        turnStarted(T0 + 310_000),
      ];
      assert.strictEqual(stateAt(continued, T0 + DEADLINE), "appears_stuck");
    });

    it("counts per command key, not per coarse label (Fable 15:55)", () => {
      // `npm run build:link` and `npm run verify` share the label "npm run".
      const keyed = (at: number, key: string, outcome: "succeeded" | "failed") =>
        ev({
          ...closed(at, "npm run", outcome),
          payload: {
            ...closed(at, "npm run", outcome).payload,
            commandKey: key,
          },
        });
      const loop = [handshake(T0), turnStarted(T0)];
      for (let index = 0; index < 3; index += 1) {
        loop.push(keyed(T0 + 60_000 * (2 * index + 1), "build", "succeeded"));
        loop.push(keyed(T0 + 60_000 * (2 * index + 2), "verify", "failed"));
      }
      const at = view([...loop, ev({ ...checkIn(T0 + DEADLINE), attemptId: null })], T0 + DEADLINE);
      assert.strictEqual(at.state, "appears_stuck");
      assert.strictEqual(at.detail, "npm run");
      // A success of the same command still resets it.
      loop.push(keyed(T0 + DEADLINE + 1_000, "verify", "succeeded"));
      assert.notStrictEqual(stateAt(loop, T0 + DEADLINE + 2_000), "appears_stuck");
    });

    it("flags a breached wait only for the command whose key failed (Fable 15:55)", () => {
      const withKey = (key: string) => {
        const events = [handshake(T0), turnStarted(T0)];
        for (let index = 0; index < 3; index += 1) {
          const failure = closed(T0 + index * 1_000, "npm run", "failed");
          events.push(ev({ ...failure, payload: { ...failure.payload, commandKey: "verify" } }));
        }
        events.push(
          ev({
            kind: "wait_opened",
            receivedAt: T0 + 5_000,
            label: "npm run",
            payload: {
              type: "wait_opened",
              waitId: "w-keyed",
              waitClass: "test_run",
              unblocker: "tests",
              commandKey: key,
              ...TEST_RUN_FIXTURE,
            },
          }),
        );
        return events;
      };
      // Well before the step deadline: only the breached wait's own command counts.
      assert.strictEqual(stateAt(withKey("verify"), T0 + 70_000), "appears_stuck");
      assert.notStrictEqual(stateAt(withKey("build"), T0 + 70_000), "appears_stuck");
    });

    it("never flags a healthy quiet build", () => {
      const events = [
        handshake(T0),
        turnStarted(T0),
        closed(T0 + 30_000, "npm test", "succeeded"),
        ev({
          kind: "wait_opened",
          receivedAt: T0 + 60_000,
          label: BUILD,
          payload: {
            type: "wait_opened",
            waitId: "build",
            waitClass: "build_link",
            unblocker: "the build",
            ...FACTORY_WAIT_THRESHOLDS.build_link,
          },
        }),
      ];
      for (const now of [T0 + DEADLINE, T0 + 60_000 + DEADLINE, T0 + 2 * DEADLINE]) {
        assert.strictEqual(stateAt(events, now), "longer_than_usual");
      }
    });
  });

  it("never reads stuck for a class without a deadline", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      ev({
        kind: "wait_opened",
        receivedAt: T0,
        label: "pod install",
        payload: {
          type: "wait_opened",
          waitId: "w2",
          waitClass: "dependency_install",
          unblocker: "Dependency install",
          warnMs: FACTORY_UNCLASSIFIED_WARN_MS,
          deadlineMs: null,
        },
      }),
      ...checkIns(T0 + 10_000, T0 + 20 * MIN),
    ];
    assert.strictEqual(view(events, T0 + 20 * MIN).state, "longer_than_usual");
  });

  it("reads unclassified silence as waiting, then longer than usual at 240 s", () => {
    const events = [handshake(T0), turnStarted(T0), ...checkIns(T0 + 10_000, T0 + 300_000)];
    assert.strictEqual(view(events, T0 + 10_000).state, "working");
    assert.strictEqual(view(events, T0 + 60_000).state, "waiting_unknown");
    assert.strictEqual(view(events, T0 + FACTORY_UNCLASSIFIED_WARN_MS).state, "longer_than_usual");
  });

  it("labels each run from the signals its probes measured (Fable's B1-4 ruling)", () => {
    const measured = (at: number, runId: string, measuredSignals: ReadonlyArray<string>) =>
      ev({
        kind: "liveness",
        receivedAt: at,
        runId,
        payload: { type: "probe", waitId: "w1", probe: "unknown", measuredSignals },
      });
    const base = [handshake(T0), turnStarted(T0), openTest(T0)];
    assert.strictEqual(factoryProbeCoverage(foldFactoryEvents(base), "run"), "none");
    // A probe that could see nothing measured nothing; it leaves the run unlabelled.
    const blind = [...base, measured(T0 + 10_000, "run", [])];
    assert.strictEqual(factoryProbeCoverage(foldFactoryEvents(blind), "run"), "none");
    // Probes before the deadline still count: the label is about what the run could see.
    const outputOnly = [...blind, measured(T0 + 20_000, "run", ["output"])];
    assert.strictEqual(factoryProbeCoverage(foldFactoryEvents(outputOnly), "run"), "output_only");
    // A queued follow-up is its own run on the same request, with its own label.
    const followUp = [...outputOnly, measured(T0 + 30_000, "run-2", [])];
    assert.strictEqual(factoryProbeCoverage(foldFactoryEvents(followUp), "run-2"), "none");
    const withCpu = [...followUp, measured(T0 + 40_000, "run-2", ["output", "cpu"])];
    const projection = foldFactoryEvents(withCpu);
    assert.deepStrictEqual(projection.probeSignals, {
      run: ["output"],
      "run-2": ["cpu", "output"],
    });
    assert.strictEqual(factoryProbeCoverage(projection, "run"), "output_only");
    assert.strictEqual(factoryProbeCoverage(projection, "run-2"), "with_cpu");
    // A run id that names an inherited property is still just a run id.
    assert.strictEqual(factoryProbeCoverage(projection, "constructor"), "none");
    const named = foldFactoryEvents([...base, measured(T0 + 20_000, "constructor", ["output"])]);
    assert.strictEqual(factoryProbeCoverage(named, "constructor"), "output_only");
  });
});

describe("factoryActivity nested steps", () => {
  it("tracks contact, turns and waits per emitter and attempt", () => {
    const child = { emitterId: "session:child", attemptId: "child-attempt", stepId: "child" };
    const events = [
      handshake(T0),
      turnStarted(T0),
      ev({
        kind: "wait_opened",
        receivedAt: T0 + 1_000,
        label: "vp test run",
        payload: {
          type: "wait_opened",
          waitId: "parent-wait",
          waitClass: "test_run",
          unblocker: "Tests",
          ...FACTORY_WAIT_THRESHOLDS.test_run,
        },
      }),
      ev({ ...handshake(T0 + 2_000), ...child }),
      ev({ ...turnStarted(T0 + 2_000), ...child }),
      ...checkIns(T0 + 10_000, T0 + 20_000),
      ev({
        ...checkIn(T0 + 20_000),
        ...child,
      }),
      ev({
        kind: "action",
        receivedAt: T0 + 21_000,
        label: "Turn finished",
        payload: { type: "action", itemKind: FACTORY_TURN_ENDED },
        ...child,
      }),
    ];
    const projection = foldFactoryEvents(events);
    // The coordinator's attempt closure ends that attempt's turn and waits, and is not work.
    const closed = foldFactoryEvents(
      [
        ev({
          kind: "action",
          receivedAt: T0 + 22_000,
          emitterId: "coordinator:attempts:thread",
          label: "Attempt ended",
          payload: { type: "action", itemKind: FACTORY_ATTEMPT_ENDED },
        }),
      ],
      projection,
    );
    assert.deepStrictEqual(closed.activeTurns, {});
    assert.deepStrictEqual(closed.openWaits, {});
    assert.strictEqual(closed.lastUseful?.label, projection.lastUseful?.label);
    assert.strictEqual(projection.contact["session:a"]?.lastContactAt, T0 + 20_000);
    assert.deepStrictEqual(Object.keys(projection.activeTurns), ["attempt"]);
    assert.deepStrictEqual(Object.keys(projection.openWaits), ["parent-wait"]);
    assert.strictEqual(factoryActivityViewAt(projection, T0 + 22_000).state, "waiting_on");
    // The parent going silent is contact lost even while the child stays in touch.
    const silent = [...events.slice(0, 5), ev({ ...checkIn(T0 + 40_000), ...child })];
    assert.strictEqual(view(silent, T0 + 41_000).state, "contact_lost");
  });
});

describe("factoryActivity steering states", () => {
  it("opens and closes needs-you and blocked items on the agreed payload types", () => {
    const steer = (at: number, type: string, extra: Record<string, unknown>, label = type) =>
      ev({ kind: "steer", receivedAt: at, label, payload: { type, ...extra } });
    const events = [
      handshake(T0),
      turnStarted(T0),
      steer(T0 + 1, "steer.needs_confirmation", { commandId: "c1" }, "Confirm the scope change"),
    ];
    assert.strictEqual(view(events, T0 + 2).state, "needs_you");
    assert.strictEqual(view(events, T0 + 2).detail, "Confirm the scope change");
    events.push(steer(T0 + 3, "steer.confirmed", { commandId: "c1" }));
    events.push(steer(T0 + 4, "steer.blocked", { commandId: "c2" }, "Adapter cannot deliver"));
    assert.strictEqual(view(events, T0 + 5).state, "blocked");
    events.push(steer(T0 + 6, "steer.delivered", { commandId: "c2" }));
    assert.strictEqual(view(events, T0 + 7).state, "working");
  });

  describe("Stop events (Stop-hold guard; Fable 04:19 UTC Decision A)", () => {
    const stop = (at: number, type: string, label: string) =>
      ev({ kind: "steer", receivedAt: at, label, payload: { type, commandId: "s1" } });
    const lastRow = (events: Array<FactoryEvent>) =>
      foldFactoryEvents(events).recentActions.at(-1)?.label;

    it("lists a failed Stop and its later delivery as rows; the running step is never blocked", () => {
      const events = [
        handshake(T0),
        turnStarted(T0),
        stop(T0 + 1, "stop.failed", "Stop did not take"),
      ];
      assert.strictEqual(view(events, T0 + 2).state, "working");
      assert.strictEqual(lastRow(events), "Stop did not take");
      events.push(stop(T0 + 3, "stop.delivered", "Stop sent: the factory asked the run to stop"));
      assert.strictEqual(view(events, T0 + 4).state, "working");
      assert.strictEqual(lastRow(events), "Stop sent: the factory asked the run to stop");
      events.push(stop(T0 + 5, "stop.run_ended", "Stopped"));
      assert.strictEqual(lastRow(events), "Stopped");
    });

    it("is blocked from not holding until released, and a late reapply does not reopen it", () => {
      const events = [
        handshake(T0),
        turnStarted(T0),
        stop(T0 + 1, "stop.delivered", "Stop sent: the factory asked the run to stop"),
        stop(T0 + 2, "stop.reapplied", "Stop sent again"),
      ];
      assert.strictEqual(view(events, T0 + 3).state, "working");
      assert.strictEqual(lastRow(events), "Stop sent again");
      events.push(stop(T0 + 4, "stop.not_holding", "The step kept running after the Stop"));
      assert.strictEqual(view(events, T0 + 5).state, "blocked");
      assert.strictEqual(view(events, T0 + 5).detail, "The step kept running after the Stop");
      events.push(stop(T0 + 6, "stop.run_ended", "Stopped"));
      assert.strictEqual(view(events, T0 + 7).state, "blocked");
      events.push(stop(T0 + 8, "stop.released", "Stop hold released"));
      assert.strictEqual(view(events, T0 + 9).state, "working");
    });

    it("keeps a failed Stop as a notice until Steering clears it, never Blocked (Fable 04:19)", () => {
      const failed = "Stop did not take: the server restarted before it reached the run";
      const events = [handshake(T0), turnStarted(T0), stop(T0 + 1, "stop.failed", failed)];
      assert.deepStrictEqual(view(events, T0 + 2).stopFailures, [
        { commandId: "s1", label: failed },
      ]);
      assert.strictEqual(view(events, T0 + 2).state, "working");
      // Only stop.failure_cleared closes it: a later delivery or run end does not.
      events.push(
        stop(T0 + 3, "stop.delivered", "Stop sent"),
        stop(T0 + 4, "stop.run_ended", "Stopped"),
      );
      assert.strictEqual(view(events, T0 + 5).stopFailures?.length, 1);
      // A retry of the same Stop that fails again shows its latest failure (Sol S3).
      events.push(stop(T0 + 5, "stop.failed", "Stop failed"));
      assert.deepStrictEqual(view(events, T0 + 5).stopFailures, [
        { commandId: "s1", label: "Stop failed" },
      ]);
      events.push(
        stop(T0 + 6, "stop.failure_cleared", "Failed Stop closed: a newer Stop was sent"),
      );
      assert.isUndefined(view(events, T0 + 7).stopFailures);
      assert.strictEqual(lastRow(events), "Failed Stop closed: a newer Stop was sent");
    });

    it("lists a refused scheduled task as a row without changing the state", () => {
      const events = [
        handshake(T0),
        turnStarted(T0),
        stop(T0 + 1, "schedule.refused", "Scheduled task not sent: a person stopped this step"),
      ];
      assert.strictEqual(view(events, T0 + 2).state, "working");
      assert.strictEqual(lastRow(events), "Scheduled task not sent: a person stopped this step");
    });

    it("stays unblocked when the guard's own stop lands after a lift (Fable 03:30 UTC)", () => {
      const events = [
        handshake(T0),
        turnStarted(T0),
        stop(T0 + 1, "stop.delivered", "Stopped"),
        stop(T0 + 2, "stop.released", "Stop hold released"),
        stop(T0 + 3, "stop.reapplied", "Stop sent again"),
      ];
      assert.strictEqual(view(events, T0 + 4).state, "working");
      assert.strictEqual(lastRow(events), "Stop sent again");
    });
  });

  it("lists a reopened hold as an informational row without changing the state", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      ev({
        kind: "steer",
        receivedAt: T0 + 1,
        label: "Re-checking against revision 3",
        payload: { type: "hold.reopened", holdId: "h1" },
      }),
    ];
    const projection = foldFactoryEvents(events);
    assert.strictEqual(projection.recentActions.at(-1)?.label, "Re-checking against revision 3");
    assert.strictEqual(factoryActivityViewAt(projection, T0 + 2).state, "working");
  });

  it("lists an escalation as a row and leaves the command blocked (B1-13)", () => {
    const steer = (at: number, type: string, label: string) =>
      ev({ kind: "steer", receivedAt: at, label, payload: { type, commandId: "c1" } });
    const escalated = "Blocked correction escalated to the project owner: tool_wait_deadline";
    const projection = foldFactoryEvents([
      handshake(T0),
      turnStarted(T0),
      steer(T0 + 1, "steer.blocked", "Waited too long"),
      steer(T0 + 2, "steer.escalated", escalated),
    ]);
    assert.strictEqual(projection.recentActions.at(-1)?.label, escalated);
    const view = factoryActivityViewAt(projection, T0 + 3);
    assert.strictEqual(view.state, "blocked");
    assert.strictEqual(view.detail, "Waited too long");
  });
});

describe("factoryActivity publication effects (B1-15)", () => {
  const effect = (at: number, type: string, extra: Record<string, unknown>, label = type) =>
    ev({ kind: "effect", receivedAt: at, label, payload: { type, effectKey: "fx1", ...extra } });

  it("asks for a person while a publication's outcome is unknown, until it settles", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      effect(T0 + 1, "effect.claimed", { claim: 1 }),
      effect(T0 + 2, "effect.ambiguous", {}, "Publication outcome unknown: release notes"),
    ];
    assert.strictEqual(view(events, T0 + 3).state, "needs_you");
    assert.strictEqual(view(events, T0 + 3).detail, "Publication outcome unknown: release notes");
    for (const settle of [
      effect(T0 + 4, "effect.confirmed", { remoteRef: "r1" }),
      effect(T0 + 4, "effect.reconciled", { outcome: "not_sent", settledBy: "person" }),
      effect(T0 + 4, "effect.claimed", { claim: 2 }),
    ]) {
      assert.strictEqual(view([...events, settle], T0 + 5).state, "working");
    }
    // Neither a first claim for this effect nor a re-claim of another settles it.
    for (const unrelated of [
      effect(T0 + 4, "effect.claimed", { claim: 1 }),
      effect(T0 + 4, "effect.claimed", { claim: 2, effectKey: "fx2" }),
    ]) {
      assert.strictEqual(view([...events, unrelated], T0 + 5).state, "needs_you");
    }
  });

  it("lists a refused publication as a row and counts only a sent reconciliation as work", () => {
    const base = [handshake(T0), turnStarted(T0)];
    const refused = foldFactoryEvents([
      ...base,
      effect(
        T0 + 1,
        "effect.blocked",
        { reason: "stale_intent" },
        "Publication refused: stale intent",
      ),
    ]);
    assert.strictEqual(refused.recentActions.at(-1)?.label, "Publication refused: stale intent");
    assert.strictEqual(factoryActivityViewAt(refused, T0 + 2).state, "working");

    const notSent = foldFactoryEvents([
      ...base,
      effect(T0 + 1, "effect.reconciled", { outcome: "not_sent", settledBy: "readback" }),
    ]);
    const sent = foldFactoryEvents([
      ...base,
      effect(T0 + 1, "effect.reconciled", { outcome: "sent", settledBy: "readback" }),
    ]);
    assert.strictEqual(notSent.lastUseful?.label, "Turn started");
    assert.strictEqual(notSent.quietSince, T0);
    assert.strictEqual(sent.lastUseful?.label, "effect.reconciled");
    assert.strictEqual(sent.quietSince, T0 + 1);
  });
});

describe("factoryActivity corrections (B1-13, B1-17)", () => {
  const steer = (at: number, type: string, extra: Record<string, unknown>, label = type) =>
    ev({
      kind: "steer",
      receivedAt: at,
      emitterId: "coordinator:steering:thread",
      label,
      payload: { type, commandId: "c1", ...extra },
    });

  it("shows a hand-off with its age until the verdict for that delivery", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      steer(T0 + 1_000, "steer.waiting_on_tool", { deliveryId: "d1", label: "build submission" }),
    ];
    assert.deepStrictEqual(view(events, T0 + 5_000).corrections, [
      {
        commandId: "c1",
        phase: "waiting_on_tool",
        label: "build submission",
        ageMs: 4_000,
      },
    ]);
    events.push(
      steer(
        T0 + 6_000,
        "steer.delivered",
        { deliveryId: "d2", deliveryState: "delivered" },
        "Delivered",
      ),
    );
    assert.deepStrictEqual(view(events, T0 + 9_000).corrections, [
      { commandId: "c1", phase: "delivered", label: "Delivered", ageMs: 3_000 },
    ]);
    // A verdict for an earlier hand-off leaves the newer delivery pending.
    events.push(steer(T0 + 9_500, "steer.not_applied", { deliveryId: "d1", cause: "ignored" }));
    assert.strictEqual(view(events, T0 + 10_000).corrections?.length, 1);
    events.push(
      steer(
        T0 + 11_000,
        "steer.not_applied",
        { deliveryId: "d2", cause: "contradicted" },
        "Correction not applied: contradicted",
      ),
    );
    const settled = foldFactoryEvents(events);
    assert.isUndefined(factoryActivityViewAt(settled, T0 + 12_000).corrections);
    assert.strictEqual(settled.recentActions.at(-1)?.label, "Correction not applied: contradicted");
    assert.strictEqual(factoryActivityViewAt(settled, T0 + 12_000).state, "working");
  });

  it("opens nothing for an acknowledgment that leaves the command awaiting confirmation", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      steer(T0 + 1, "steer.delivered", { deliveryId: "d1", deliveryState: "needs_confirmation" }),
    ];
    assert.isUndefined(view(events, T0 + 2).corrections);
  });

  it("drops a hand-off that goes back to awaiting confirmation, from either phase", () => {
    for (const handOff of [
      steer(T0 + 1, "steer.waiting_on_tool", { deliveryId: "d1", label: "build submission" }),
      steer(T0 + 1, "steer.delivered", { deliveryId: "d1", deliveryState: "delivered" }),
    ]) {
      const events = [
        handshake(T0),
        turnStarted(T0),
        handOff,
        steer(T0 + 2, "steer.needs_confirmation", {}, "Confirm the scope change"),
      ];
      assert.isUndefined(view(events, T0 + 3).corrections);
      assert.strictEqual(view(events, T0 + 3).state, "needs_you");
    }
  });

  it("follows a hand-off into its continuation turn, keeping its age", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      steer(T0 + 1_000, "steer.waiting_on_tool", { deliveryId: "d1", label: "build submission" }),
      // A continuation of some older hand-off moves nothing.
      steer(T0 + 1_500, "steer.continued", {
        deliveryState: "routed",
        attemptId: "attempt",
        fromDeliveryId: "d0",
        deliveryId: "dx",
        fromTurnEpoch: 1,
      }),
      steer(
        T0 + 2_000,
        "steer.continued",
        {
          deliveryState: "routed",
          attemptId: "attempt",
          fromDeliveryId: "d1",
          deliveryId: "d2",
          fromTurnEpoch: 1,
        },
        "Correction moved to a continuation turn",
      ),
    ];
    const moved = foldFactoryEvents(events);
    assert.deepStrictEqual(moved.corrections["c1"], {
      phase: "waiting_on_tool",
      deliveryId: "d2",
      label: "build submission",
      since: T0 + 1_000,
    });
    assert.strictEqual(
      moved.recentActions.at(-1)?.label,
      "Correction moved to a continuation turn",
    );
    // The old delivery's verdict no longer settles it; the new one's does.
    const stale = steer(T0 + 3_000, "steer.not_applied", { deliveryId: "d1", cause: "ignored" });
    assert.strictEqual(view([...events, stale], T0 + 4_000).corrections?.length, 1);
    const applied = steer(
      T0 + 3_000,
      "steer.applied",
      { deliveryId: "d2", actionId: "a1" },
      "Correction acknowledged by the agent (not proof the work was done)",
    );
    assert.isUndefined(view([...events, applied], T0 + 4_000).corrections);
    // An Applied verdict is a row too, as a not-applied one is.
    assert.strictEqual(
      foldFactoryEvents([...events, applied]).recentActions.at(-1)?.label,
      "Correction acknowledged by the agent (not proof the work was done)",
    );
  });

  it("decodes a projection stored before corrections existed", () => {
    const { corrections: _corrections, ...stored } = emptyFactoryActivityProjection;
    const decoded = decodeProjection(stored);
    assert.deepStrictEqual(decoded.corrections, {});
  });

  it("drops a hand-off that is blocked, and lists a check result as a row", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      steer(T0 + 1, "steer.delivered", { deliveryId: "d1", deliveryState: "delivered" }),
      steer(T0 + 2, "steer.blocked", { reason: "tool_wait_deadline" }, "Waited too long"),
    ];
    assert.isUndefined(view(events, T0 + 3).corrections);
    assert.strictEqual(view(events, T0 + 3).state, "blocked");
    const checked = foldFactoryEvents([
      ...events,
      steer(T0 + 4, "steer.verified", { checkRef: "k1", passed: false }, "Check failed: build"),
    ]);
    assert.strictEqual(checked.recentActions.at(-1)?.label, "Check failed: build");
  });
});

describe("factoryActivity factory mode (B1-18)", () => {
  const control = (at: number, mode: string, label = `Factory ${mode}`) =>
    ev({
      kind: "steer",
      receivedAt: at,
      emitterId: "coordinator:steering:thread",
      label,
      payload: { type: "control.changed", mode, previousMode: "open", setBy: "pm", reason: "test" },
    });

  it("shows the mode on the run and pauses a run with nothing open under freeze", () => {
    const between = [
      handshake(T0),
      turnStarted(T0),
      ev({
        kind: "action",
        receivedAt: T0 + 1_000,
        label: "Turn finished",
        payload: { type: "action", itemKind: FACTORY_TURN_ENDED },
      }),
    ];
    assert.strictEqual(view([...between, control(T0 + 2_000, "drain")], T0 + 3_000).state, "idle");
    assert.strictEqual(
      view([...between, control(T0 + 2_000, "drain")], T0 + 3_000).controlMode,
      "drain",
    );
    const frozen = foldFactoryEvents([...between, control(T0 + 2_000, "freeze", "Factory frozen")]);
    assert.strictEqual(frozen.recentActions.at(-1)?.label, "Factory frozen");
    assert.deepStrictEqual(
      [
        factoryActivityViewAt(frozen, T0 + 3_000).state,
        factoryActivityViewAt(frozen, T0 + 3_000).controlMode,
      ],
      ["paused", "freeze"],
    );
    // A hold kept by freeze is a row only: no one needs to act on it.
    const held = foldFactoryEvents(
      [
        ev({
          kind: "steer",
          receivedAt: T0 + 2_500,
          emitterId: "coordinator:steering:thread",
          label: "Held: the factory is frozen",
          payload: { type: "hold.frozen", holdId: "hold-1", commandId: "cmd-1" },
        }),
      ],
      frozen,
    );
    assert.strictEqual(held.recentActions.at(-1)?.label, "Held: the factory is frozen");
    assert.strictEqual(factoryActivityViewAt(held, T0 + 3_000).state, "paused");
    // Freeze never interrupts a running turn: it keeps its own state.
    const running = [handshake(T0), turnStarted(T0), control(T0 + 1_000, "freeze")];
    assert.strictEqual(view(running, T0 + 2_000).state, "working");
    // Lifting returns the run to its plain state, with no mode shown.
    const lifted = [...between, control(T0 + 2_000, "freeze"), control(T0 + 2_500, "open")];
    assert.deepStrictEqual(
      [view(lifted, T0 + 3_000).state, view(lifted, T0 + 3_000).controlMode],
      ["idle", undefined],
    );
  });
});

describe("factoryActivity reconnect (B1-6)", () => {
  it("matches uninterrupted playback after a JSON round trip at any cut", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      action(T0 + 1_000, "Edited"),
      ...checkIns(T0 + 10_000, T0 + 60_000),
      action(T0 + 61_000, "Ran tests", { observedAt: T0 + 2_000, replayed: true }),
      checkIn(T0 + 95_000),
    ];
    const whole = foldFactoryEvents(events);
    for (let cut = 0; cut <= events.length; cut += 1) {
      const restored = JSON.parse(JSON.stringify(foldFactoryEvents(events.slice(0, cut))));
      const resumed = foldFactoryEvents(
        events.filter((event) => event.seq > restored.cursor),
        restored,
      );
      assert.deepStrictEqual(resumed, whole);
      // A resend of already applied events changes nothing.
      assert.deepStrictEqual(foldFactoryEvents(events, resumed), whole);
    }
  });
});

describe("factoryActivity R17 view-model gaps (G1, G2, G3)", () => {
  it("reports waitingForMs and builder next-actor cue for a quiet-build wait (G1, G3)", () => {
    const events = [
      handshake(T0),
      turnStarted(T0),
      action(T0 + 1_000, "build: Xcode build started"),
      ev({
        kind: "wait_opened",
        receivedAt: T0 + 1_000,
        label: "wait: Xcode build",
        payload: {
          type: "wait_opened",
          waitId: "xcode-build",
          waitClass: "build_link",
          unblocker: "Xcode build",
          ...FACTORY_WAIT_THRESHOLDS.build_link,
        },
      }),
      ...checkIns(T0 + 10_000, T0 + 200_000),
    ];

    const at30 = view(events, T0 + 31_000);
    assert.strictEqual(at30.state, "waiting_on");
    assert.strictEqual(at30.detail, "Xcode build");
    assert.strictEqual(at30.waitingForMs, 30_000);
    assert.strictEqual(at30.nextActor, "builder");
    assert.strictEqual(at30.interventionNeeded, false);

    const at120 = view(events, T0 + 121_000);
    assert.strictEqual(at120.state, "waiting_on");
    assert.strictEqual(at120.detail, "Xcode build");
    assert.strictEqual(at120.waitingForMs, 120_000);
    assert.strictEqual(at120.nextActor, "builder");
    assert.strictEqual(at120.interventionNeeded, false);

    const pastWarn = view(events, T0 + 186_000);
    assert.strictEqual(pastWarn.state, "longer_than_usual");
    assert.strictEqual(pastWarn.detail, "Xcode build");
    assert.strictEqual(pastWarn.waitingForMs, 185_000);
    assert.strictEqual(pastWarn.nextActor, "builder");
    assert.strictEqual(pastWarn.interventionNeeded, false);
  });

  it("retains wait detail and sets PM/operator intervene cue on dead-worker contact_lost (G2, G3)", () => {
    const events = [
      handshake(T0),
      action(T0 + 50, "install: started"),
      ev({
        kind: "wait_opened",
        receivedAt: T0 + 50,
        label: "wait: dependency install",
        payload: {
          type: "wait_opened",
          waitId: "expo-install",
          waitClass: "dependency_install",
          unblocker: "dependency install",
          warnMs: FACTORY_UNCLASSIFIED_WARN_MS,
          deadlineMs: null,
        },
      }),
    ];

    const beforeLoss = view(events, T0 + 15_000);
    assert.strictEqual(beforeLoss.state, "waiting_on");
    assert.strictEqual(beforeLoss.detail, "dependency install");
    assert.strictEqual(beforeLoss.waitingForMs, 14_950);
    assert.strictEqual(beforeLoss.nextActor, "builder");
    assert.strictEqual(beforeLoss.interventionNeeded, false);

    const lostAt120 = view(events, T0 + 130_000);
    assert.strictEqual(lostAt120.state, "contact_lost");
    assert.strictEqual(lostAt120.detail, "dependency install");
    assert.strictEqual(lostAt120.waitingForMs, 129_950);
    assert.strictEqual(lostAt120.sinceCheckInMs, 130_000);
    assert.strictEqual(lostAt120.lastAction, "install: started");
    assert.strictEqual(lostAt120.nextActor, "pm_or_operator");
    assert.strictEqual(lostAt120.interventionNeeded, true);
  });

  it("omits detail on contact_lost without open wait and prefers the lost runner's wait (G2)", () => {
    const noWait = view([handshake(T0), turnStarted(T0)], T0 + 40_000);
    assert.strictEqual(noWait.state, "contact_lost");
    assert.isUndefined(noWait.detail);
    assert.isUndefined(noWait.waitingForMs);

    const emptyUnblocker = view(
      [
        handshake(T0),
        ev({
          kind: "wait_opened",
          receivedAt: T0 + 1_000,
          label: "npm install",
          payload: {
            type: "wait_opened",
            waitId: "w-empty-unblocker",
            waitClass: "dependency_install",
            unblocker: "",
            warnMs: FACTORY_UNCLASSIFIED_WARN_MS,
            deadlineMs: null,
          },
        }),
      ],
      T0 + 40_000,
    );
    assert.strictEqual(emptyUnblocker.state, "contact_lost");
    assert.strictEqual(emptyUnblocker.detail, "npm install");

    const child = { emitterId: "session:child", attemptId: "child-attempt", stepId: "child" };
    const multiRunner = view(
      [
        handshake(T0),
        ev({
          kind: "wait_opened",
          receivedAt: T0 + 1_000,
          label: "wait: parent build",
          payload: {
            type: "wait_opened",
            waitId: "w-parent",
            waitClass: "build_link",
            unblocker: "parent build",
            ...FACTORY_WAIT_THRESHOLDS.build_link,
          },
        }),
        ev({ ...handshake(T0 + 2_000), ...child }),
        ev({
          kind: "wait_opened",
          receivedAt: T0 + 3_000,
          label: "wait: child lint",
          payload: {
            type: "wait_opened",
            waitId: "w-child",
            waitClass: "lint",
            unblocker: "child lint",
            ...FACTORY_WAIT_THRESHOLDS.lint,
          },
          ...child,
        }),
        ev({ ...checkIn(T0 + 35_000), ...child }),
      ],
      T0 + 40_000,
    );
    assert.strictEqual(multiRunner.state, "contact_lost");
    assert.strictEqual(multiRunner.detail, "parent build");
  });

  it("classifies nextActor and interventionNeeded for all PM-visible states (G3)", () => {
    // Working & waiting_unknown -> builder, no intervention.
    const active = [handshake(T0), turnStarted(T0), ...checkIns(T0 + 10_000, T0 + 60_000)];
    assert.strictEqual(view(active, T0 + 5_000).nextActor, "builder");
    assert.strictEqual(view(active, T0 + 5_000).interventionNeeded, false);
    assert.strictEqual(view(active, T0 + 45_000).state, "waiting_unknown");
    assert.strictEqual(view(active, T0 + 45_000).nextActor, "builder");
    assert.strictEqual(view(active, T0 + 45_000).interventionNeeded, false);

    // needs_you & blocked -> pm_or_operator, intervene.
    const needsYou = view(
      [
        handshake(T0),
        turnStarted(T0),
        ev({
          kind: "steer",
          receivedAt: T0 + 1_000,
          label: "Confirm deploy",
          payload: { type: "steer.needs_confirmation", commandId: "c1" },
        }),
      ],
      T0 + 2_000,
    );
    assert.strictEqual(needsYou.state, "needs_you");
    assert.strictEqual(needsYou.nextActor, "pm_or_operator");
    assert.strictEqual(needsYou.interventionNeeded, true);

    const blocked = view(
      [
        handshake(T0),
        turnStarted(T0),
        ev({
          kind: "steer",
          receivedAt: T0 + 1_000,
          label: "Adapter cannot deliver",
          payload: { type: "steer.blocked", commandId: "c2" },
        }),
      ],
      T0 + 2_000,
    );
    assert.strictEqual(blocked.state, "blocked");
    assert.strictEqual(blocked.nextActor, "pm_or_operator");
    assert.strictEqual(blocked.interventionNeeded, true);

    // idle & paused -> none, no intervention.
    const ended = [
      handshake(T0),
      turnStarted(T0),
      ev({
        kind: "action",
        receivedAt: T0 + 1_000,
        label: "Turn finished",
        payload: { type: "action", itemKind: FACTORY_TURN_ENDED },
      }),
    ];
    assert.strictEqual(view(ended, T0 + 2_000).state, "idle");
    assert.strictEqual(view(ended, T0 + 2_000).nextActor, "none");
    assert.strictEqual(view(ended, T0 + 2_000).interventionNeeded, false);

    const paused = view(
      [
        ...ended,
        ev({
          kind: "steer",
          receivedAt: T0 + 2_000,
          emitterId: "coordinator:steering:thread",
          label: "Factory frozen",
          payload: { type: "control.changed", mode: "freeze" },
        }),
      ],
      T0 + 3_000,
    );
    assert.strictEqual(paused.state, "paused");
    assert.strictEqual(paused.nextActor, "none");
    assert.strictEqual(paused.interventionNeeded, false);
  });

  it("does not attribute a healthy child runner's open wait to a silent parent runner on contact_lost (Sol R2)", () => {
    const events = [
      ev({
        kind: "liveness",
        emitterId: "runner-parent",
        attemptId: "attempt-parent",
        receivedAt: T0,
        label: "Parent connected",
        payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
      ev({
        kind: "action",
        emitterId: "runner-parent",
        attemptId: "attempt-parent",
        receivedAt: T0,
        label: "Parent turn started",
        payload: { type: "action", itemKind: FACTORY_TURN_STARTED },
      }),
      ev({
        kind: "liveness",
        emitterId: "runner-child",
        attemptId: "attempt-child",
        receivedAt: T0,
        label: "Child connected",
        payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
      }),
      ev({
        kind: "wait_opened",
        emitterId: "runner-child",
        attemptId: "attempt-child",
        receivedAt: T0 + 2_000,
        label: "child lint",
        payload: {
          waitId: "w-child-lint",
          waitClass: "lint",
          unblocker: "child lint",
          warnMs: 60_000,
          deadlineMs: 120_000,
        },
      }),
      // Healthy child keeps checking in while parent goes silent for 40 s.
      ev({
        kind: "liveness",
        emitterId: "runner-child",
        attemptId: "attempt-child",
        receivedAt: T0 + 10_000,
        label: "Child check-in",
        payload: { type: "check_in" },
      }),
      ev({
        kind: "liveness",
        emitterId: "runner-child",
        attemptId: "attempt-child",
        receivedAt: T0 + 20_000,
        label: "Child check-in",
        payload: { type: "check_in" },
      }),
      ev({
        kind: "liveness",
        emitterId: "runner-child",
        attemptId: "attempt-child",
        receivedAt: T0 + 30_000,
        label: "Child check-in",
        payload: { type: "check_in" },
      }),
      ev({
        kind: "liveness",
        emitterId: "runner-child",
        attemptId: "attempt-child",
        receivedAt: T0 + 40_000,
        label: "Child check-in",
        payload: { type: "check_in" },
      }),
    ];

    const v = view(events, T0 + 40_000);
    assert.strictEqual(v.state, "contact_lost");
    assert.isUndefined(v.detail);
    assert.isUndefined(v.waitingForMs);
    assert.strictEqual(v.sinceCheckInMs, 40_000);
    assert.strictEqual(v.nextActor, "pm_or_operator");
    assert.strictEqual(v.interventionNeeded, true);
  });
});
