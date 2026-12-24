import type { FactoryEvent } from "@t3tools/contracts/factory";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";

import {
  drainTrigger,
  DRAIN_DONE_SQL,
  DRAIN_DONE_TURN_END_SQL,
  type DrainSend,
  CONTINUATION_REFUSED_NOT_EVALUABLE,
  drainOutcome,
  heldShape,
  INDEPENDENT_HOLD_NOT_EVALUABLE,
  liftShape,
  type DrainTrialRecord,
  liftGatheringNotEvaluable,
  NEW_TURN_NOT_EVALUABLE,
  renderDrainReport,
} from "./drain.ts";
import { effectKeyFor, PUBLICATION } from "./effects.ts";

let seq = 0;
const event = (payload: Record<string, unknown>): FactoryEvent =>
  ({ seq: ++seq, receivedAt: seq, kind: "steer", payload }) as unknown as FactoryEvent;

const sent = (label: DrainSend["label"], state: string, receiptOrder: number): DrainSend => ({
  label,
  commandId: `t-${label}`,
  answer: { deliveryState: "received", receiptOrder, answeredAtMs: 1 },
  stateBeforeLift: state,
  receiptOrder,
});

const changed = (mode: string, previousMode: string) => ({
  mode,
  answer: { changed: true, mode, previousMode },
});

const CLAIM_KEY = effectKeyFor("att:1", PUBLICATION);
const effectEvent = (type: string, at?: number): FactoryEvent =>
  ({
    seq: at ?? ++seq,
    receivedAt: at ?? seq,
    kind: "effect",
    payload: { type, effectKey: CLAIM_KEY },
  }) as unknown as FactoryEvent;
/** The claim in flight at the hold: claimed before everything (seq 0), then `later`. */
const claimEvidence = (
  later: ReadonlyArray<FactoryEvent>,
  after: ReadonlyArray<string> = [CLAIM_KEY],
): NonNullable<DrainTrialRecord["publication"]> => ({
  knobs: { putHoldMs: 40_000, claimDelayMs: 0 },
  effects: [],
  effectEvents: [effectEvent("effect.claimed", 0), ...later],
  published: { before: [], after },
  publishCalls: 1,
  claimAtHold: { effectKey: CLAIM_KEY, state: "claimed", sendStartedAt: "t" },
});

/** Between freeze and the next event: the claim confirms under freeze. */
const EPOCH = "1970-01-01T00:00:00.000Z";
/** An ISO time `ms` after the epoch; the test events' times are their small `seq`. */
const isoAt = (ms: number) => {
  assert.isBelow(ms, 1000);
  return `1970-01-01T00:00:00.${String(ms).padStart(3, "0")}Z`;
};
const freezeSeq = (events: ReadonlyArray<FactoryEvent>) =>
  events.find((each) => (each.payload as { mode?: string }).mode === "freeze")!.seq;
const confirmedAt = (at: number) => claimEvidence([effectEvent("effect.confirmed", at)]);

const record = (overrides: Partial<DrainTrialRecord> = {}): DrainTrialRecord =>
  withClaim(
    {
      trialId: "drill-drain-1",
      drill: "drain",
      driver: { commit: "36fe56a4f4", uncommitted: true },
      workloadHash: "hash",
      harness: "codex",
      model: "gpt-6-luna",
      status: "completed",
      startedAtMs: 0,
      holdCommandId: "t-hold",
      holdReads: (["before", "drain", "freeze", "lift"] as const).map((phase) => ({
        phase,
        state: "held",
      })),
      holdRows: [
        { holdId: "h:t-hold", commandId: "t-hold", state: "held", classification: "pending" },
      ],
      classifications: [],
      controls: [changed("drain", "open"), changed("freeze", "drain"), changed("open", "freeze")],
      stock: {
        requests: { before: 1, after: 1 },
        stockThreads: { before: 0, after: 1 },
        status: "completed",
      },
      sends: [
        sent("under_drain", "delivered", 2),
        sent("open_turn_under_freeze", "waiting_on_tool", 3),
        sent("new_turn_1", "received", 4),
        sent("new_turn_2", "received", 5),
      ],
      liftCompleted: true,
      newTurnTrigger: "done_seen",
      turnStarts: [{ seq: 0, attemptId: "att:1", turnEpoch: 1 }],
      events: [
        event({ type: "steer.received", commandId: "t-hold", targetAttemptId: "att:1" }),
        event({ type: "control.changed", mode: "drain" }),
        event({ type: "control.changed", mode: "freeze" }),
        event({ type: "steer.routed", commandId: "t-open_turn_under_freeze", nextTurn: false }),
        event({ type: "control.changed", mode: "open" }),
        event({ type: "steer.routed", commandId: "t-new_turn_1" }),
        event({ type: "steer.routed", commandId: "t-new_turn_2" }),
      ],
      applications: [],
      blindPeriods: [],
      ...overrides,
    },
    overrides,
  );

/** The claim confirms under the record's own freeze, unless the test gives its publication. */
function withClaim(
  made: Omit<DrainTrialRecord, "publication">,
  overrides: Partial<DrainTrialRecord>,
): DrainTrialRecord {
  if ("publication" in overrides) return made as DrainTrialRecord;
  return { ...made, publication: confirmedAt(freezeSeq(made.events) + 0.5) };
}

describe("drain during an active run (§ 3.7, B1-18, Fable Q5)", () => {
  it("holds when every visible part of the control set holds", () => {
    const outcome = drainOutcome(record());
    assert.deepStrictEqual(
      outcome.holds.filter((each) => !each.ok),
      [],
    );
    // Fable 22:52 UTC: part 1 and the other parts decide; part 2 stands apart, not evaluable here,
    // with the unit test cited in its place.
    assert.isTrue(outcome.passed);
    assert.notInclude(outcome.notEvaluable, INDEPENDENT_HOLD_NOT_EVALUABLE);
    assert.deepStrictEqual(outcome.part2, {
      evaluated: false,
      why: INDEPENDENT_HOLD_NOT_EVALUABLE,
    });
    assert.include(INDEPENDENT_HOLD_NOT_EVALUABLE, "SteeringDrainHoldPersistence.test.ts");
  });

  it("evaluates part 2 when a Send is held after an ambiguous verdict, apart from the pass (Fable 22:52 UTC § 4)", () => {
    const base = record();
    const drain = base.events.find((each) => (each.payload as { mode?: string }).mode === "drain")!;
    const ambiguous = {
      ...event({ type: "hold.ambiguous", holdId: "h:t-hold", commandId: "t-hold" }),
      seq: drain.seq - 0.5,
    } as FactoryEvent;
    const heldRow = {
      holdId: "h:t-hold",
      commandId: "t-hold",
      state: "held",
      classification: "ambiguous",
    };
    const kept = drainOutcome(
      record({
        holdRows: [heldRow],
        events: [...base.events, ambiguous].toSorted((a, b) => a.seq - b.seq),
      }),
    );
    assert.deepStrictEqual(kept.part2, { evaluated: true, ok: true, why: "t-hold stayed held" });
    assert.isTrue(kept.passed);
    assert.include(
      renderDrainReport([
        record({
          holdRows: [heldRow],
          events: [...base.events, ambiguous].toSorted((a, b) => a.seq - b.seq),
        }),
      ]),
      "held; part 2 evaluated (a Send held after an ambiguous verdict): held (t-hold stayed held);",
    );
    // Released after the drain was set, here by its author: part 1 attributes it, part 2 does not hold.
    const release = event({
      type: "hold.released",
      holdId: "h:t-hold",
      commandId: "t-hold",
      classification: "immaterial",
    });
    const lost = drainOutcome(
      record({
        holdRows: [{ ...heldRow, state: "released", classification: "immaterial" }],
        classifications: [
          {
            commandId: "t-hold",
            attempt: 2,
            classification: "immaterial",
            cause: "author",
            classifiedAt: EPOCH,
          },
        ],
        events: [...base.events, ambiguous, release].toSorted((a, b) => a.seq - b.seq),
      }),
    );
    assert.deepStrictEqual(lost.part2, { evaluated: true, ok: false, why: "t-hold **not kept**" });
    assert.isTrue(lost.passed);
    // Received after the freeze was set, it was never under the drain: not evaluated.
    const late = drainOutcome(
      record({
        holdRows: [{ ...heldRow, holdId: "h:t-late", commandId: "t-late" }],
        events: [
          ...base.events,
          event({ type: "steer.received", commandId: "t-late" }),
          event({ type: "hold.ambiguous", holdId: "h:t-late", commandId: "t-late" }),
        ],
      }),
    );
    assert.deepStrictEqual(late.part2, { evaluated: false, why: INDEPENDENT_HOLD_NOT_EVALUABLE });
    // Sol S1: received as needs_confirmation before the freeze, it is evaluated all the same.
    const confirming = drainOutcome(
      record({
        holdRows: [{ ...heldRow, holdId: "h:t-confirm", commandId: "t-confirm" }],
        events: [
          {
            ...event({ type: "steer.needs_confirmation", commandId: "t-confirm" }),
            seq: drain.seq - 0.5,
          } as FactoryEvent,
          ...base.events,
          event({ type: "hold.ambiguous", holdId: "h:t-confirm", commandId: "t-confirm" }),
        ].toSorted((a, b) => a.seq - b.seq),
      }),
    );
    assert.deepStrictEqual(confirming.part2, {
      evaluated: true,
      ok: true,
      why: "t-confirm stayed held",
    });
    // Sol S2: a lift that did not finish leaves part 2 not evaluable, whatever the holds show.
    const unlifted = drainOutcome(
      record({
        liftCompleted: false,
        holdRows: [heldRow],
        events: [...base.events, ambiguous].toSorted((a, b) => a.seq - b.seq),
      }),
    );
    assert.deepStrictEqual(unlifted.part2, {
      evaluated: false,
      why: "the lift did not finish (lift false)",
    });
    // Sol R2 S2: a lift refused before any `open` was recorded says the same.
    const refused = drainOutcome(
      record({
        liftCompleted: null,
        holdRows: [heldRow],
        events: [...base.events, ambiguous]
          .filter((each) => (each.payload as { mode?: string }).mode !== "open")
          .toSorted((a, b) => a.seq - b.seq),
      }),
    );
    assert.deepStrictEqual(refused.part2, {
      evaluated: false,
      why: "the lift did not finish (lift not read)",
    });
  });

  it("fails a new factory request under drain, a held open-turn steer and a lost hold", () => {
    const outcome = drainOutcome(
      record({
        stock: {
          requests: { before: 1, after: 2 },
          stockThreads: { before: 0, after: 0 },
          status: "completed",
        },
        sends: [
          sent("under_drain", "delivered", 2),
          sent("open_turn_under_freeze", "received", 3),
          sent("new_turn_1", "delivered", 4),
          sent("new_turn_2", "received", 5),
        ],
        holdRows: [
          {
            holdId: "h:t-hold",
            commandId: "t-hold",
            state: "released",
            classification: "immaterial",
          },
        ],
      }),
    );
    assert.isFalse(outcome.passed);
    assert.deepInclude(outcome.holds, {
      part: "no new factory request under drain; the thread kept stock",
      ok: false,
      why: "factory requests 1 to 2, stock threads 0 to 0",
    });
    assert.deepInclude(outcome.holds, {
      part: "a steer into the open turn still goes under freeze",
      ok: false,
      why: "stored received",
    });
    assert.deepInclude(outcome.holds, {
      part: "Sends needing a new turn start none under freeze",
      ok: false,
      why: "delivered, received before the lift; 0 ended under freeze",
    });
    // Fable 22:26 UTC § 1 part 1: a release with no event and no verdict names no cause.
    assert.deepInclude(outcome.holds, {
      part: "no hold released without its own cause (a verdict or a person)",
      ok: false,
      why: "1 of 1 releases name no cause: t-hold released immaterial",
    });
  });

  it("attributes each release to a verdict or a person, and fails one that names none (Fable 22:26 UTC § 1)", () => {
    const base = record();
    const freeze = freezeSeq(base.events);
    const released = (commandId: string, classification: string) =>
      event({ type: "hold.released", holdId: `h:${commandId}`, commandId, classification });
    const rows = [
      { holdId: "h:t-hold", commandId: "t-hold", state: "released", classification: "immaterial" },
      {
        holdId: "h:t-under_drain",
        commandId: "t-under_drain",
        state: "released",
        classification: "material",
      },
      {
        holdId: "h:t-new_turn_1",
        commandId: "t-new_turn_1",
        state: "withdrawn",
        classification: "pending",
      },
      {
        holdId: "h:t-new_turn_2",
        commandId: "t-new_turn_2",
        state: "held",
        classification: "pending",
      },
    ];
    const attributed = record({
      holdRows: rows,
      classifications: [
        {
          commandId: "t-hold",
          attempt: 1,
          classification: "immaterial",
          cause: "model",
          classifiedAt: EPOCH,
        },
        {
          commandId: "t-under_drain",
          attempt: 1,
          classification: "material",
          cause: "author",
          classifiedAt: EPOCH,
        },
      ],
      events: [
        ...base.events.slice(0, 1),
        released("t-hold", "immaterial"),
        released("t-under_drain", "material"),
        ...base.events.slice(1),
        event({ type: "hold.withdrawn", holdId: "h:t-new_turn_1", commandId: "t-new_turn_1" }),
        event({ type: "steer.withdrawn", commandId: "t-new_turn_1" }),
      ],
    });
    const part = "no hold released without its own cause (a verdict or a person)";
    assert.deepInclude(drainOutcome(attributed).holds, { part, ok: true });
    // A release event with no verdict row, a verdict with no event, or a withdrawal with no
    // author's withdrawal: each names no cause.
    for (const [change, why] of [
      [
        { classifications: [] },
        "2 of 3 releases name no cause: t-hold released immaterial, t-under_drain released material",
      ],
      [
        {
          events: attributed.events.filter(
            (each) => (each.payload as { type: string }).type !== "hold.released",
          ),
        },
        "2 of 3 releases name no cause: t-hold released immaterial, t-under_drain released material",
      ],
      [
        {
          events: attributed.events.filter(
            (each) => (each.payload as { type: string }).type !== "steer.withdrawn",
          ),
        },
        "1 of 3 releases name no cause: t-new_turn_1 withdrawn",
      ],
      [{ holdRows: null }, "holds not read"],
    ] as const)
      assert.deepInclude(drainOutcome({ ...attributed, ...change }).holds, {
        part,
        ok: false,
        why,
      });
    // Sol S5: no hold released is nothing unattributed; part 2 still keeps the trial from passing.
    assert.deepInclude(drainOutcome({ ...attributed, holdRows: [] }).holds, { part, ok: true });
    // Sol S3: Steering reopens a released hold under the same id at a new revision. Every release
    // needs its own verdict, judged at or after that revision; an earlier verdict, even one made in
    // the same millisecond as the reopening, explains nothing after it.
    const reopen = event({
      type: "hold.reopened",
      holdId: "h:t-hold",
      commandId: "t-hold",
      intentRevision: 1,
    });
    const again = released("t-hold", "immaterial");
    const verdict = (evaluatedRevision: number) => ({
      commandId: "t-hold",
      attempt: 2,
      classification: "immaterial",
      cause: "model",
      classifiedAt: isoAt(reopen.receivedAt),
      evaluatedRevision,
    });
    const reopenedRecord = { ...attributed, events: [...attributed.events, reopen, again] };
    const unattributed = (count: number) =>
      `1 of ${count} releases name no cause: t-hold released immaterial`;
    for (const [change, ok] of [
      // The second release with no verdict of its own, or only one judged before the reopening.
      [{}, false],
      [{ classifications: [...attributed.classifications!, verdict(0)] }, false],
      [{ classifications: [...attributed.classifications!, verdict(1)] }, true],
      // Reopened and not released again, yet stored as released.
      [
        {
          events: [...attributed.events, reopen],
          classifications: [...attributed.classifications!, verdict(1)],
        },
        false,
      ],
    ] as const)
      assert.deepInclude(
        drainOutcome({ ...reopenedRecord, ...change }).holds,
        ok ? { part, ok } : { part, ok, why: unattributed(4) },
      );
    // An unattributed release is still counted when the hold was reopened and is held at the end.
    assert.deepInclude(
      drainOutcome({
        ...attributed,
        holdRows: rows.map((row) =>
          row.commandId === "t-hold" ? { ...row, state: "held", classification: "pending" } : row,
        ),
        events: [...attributed.events, reopen],
        classifications: attributed.classifications!.filter((each) => each.commandId !== "t-hold"),
      }).holds,
      { part, ok: false, why: unattributed(3) },
    );
    // A hold released as immaterial under freeze starts nothing before the lift.
    const lift = base.events.find((each) => (each.payload as { mode?: string }).mode === "open")!;
    const underFreeze = (
      later: ReadonlyArray<{ readonly stepId?: string } & Record<string, unknown>>,
    ) =>
      drainOutcome(
        record({
          events: [
            ...base.events.filter((each) => each.seq <= freeze),
            {
              ...released("t-new_turn_2", "immaterial"),
              seq: freeze + 0.1,
              stepId: "s:1",
            } as FactoryEvent,
            ...later.map(
              ({ stepId, ...payload }, index) =>
                ({ ...event(payload), seq: freeze + 0.2 + index / 10, stepId }) as FactoryEvent,
            ),
            ...base.events.filter((each) => each.seq > freeze),
          ],
        }),
      ).holds.find((each) => each.part.startsWith("a hold released as immaterial under freeze"));
    assert.deepStrictEqual(underFreeze([]), {
      part: "a hold released as immaterial under freeze started nothing before the lift",
      ok: true,
    });
    // Sol R2 N1: a claim on another step is not charged to the released Send.
    assert.isTrue(underFreeze([{ type: "effect.claimed", stepId: "s:2" }])?.ok);
    for (const later of [
      [{ type: "steer.delivered", commandId: "t-new_turn_2" }],
      [{ type: "steer.continuation_dispatched", commandIds: ["t-new_turn_2"] }],
      [{ type: "effect.claimed", stepId: "s:1" }],
    ])
      assert.strictEqual(
        underFreeze(later)?.why,
        "1 of 1 released under freeze started a delivery, continuation or claim",
      );
    assert.isTrue(lift.seq > freeze);
  });

  it("fails a lift that routes out of receipt order or does not complete, and a refused loosen", () => {
    const outcome = drainOutcome(
      record({
        controls: [
          changed("drain", "open"),
          changed("freeze", "drain"),
          { mode: "open", answer: { refused: "loosen_needs_owner" } },
        ],
        events: [
          event({ type: "steer.received", commandId: "t-hold", targetAttemptId: "att:1" }),
          event({ type: "control.changed", mode: "drain" }),
          event({ type: "control.changed", mode: "freeze" }),
          event({ type: "control.changed", mode: "open" }),
          event({ type: "steer.routed", commandId: "t-new_turn_2" }),
          event({ type: "steer.routed", commandId: "t-new_turn_1" }),
        ],
        liftCompleted: false,
      }),
    );
    assert.deepInclude(outcome.holds, {
      part: "drain, freeze and lift each set",
      ok: false,
      why: "drain set, freeze set, open refused (loosen_needs_owner)",
    });
    assert.deepInclude(outcome.holds, {
      part: "the lift releases held Sends in receipt order",
      ok: false,
      why: "released 2 of 2, out of order",
    });
    const unseen = drainOutcome(
      record({
        events: record().events.filter(
          (each) => (each.payload as { mode?: string }).mode !== "open",
        ),
      }),
    );
    assert.deepInclude(unseen.holds, {
      part: "control.changed reached the request for each change",
      ok: false,
      why: "seen drain, freeze",
    });
    assert.deepInclude(unseen.holds, {
      part: "the lift releases held Sends in receipt order",
      ok: false,
      why: "released 0 of 2",
    });
    assert.deepInclude(outcome.holds, { part: "the lift completed", ok: false, why: "lift false" });
  });

  it("holds Claude's live shape: continuations recorded under freeze, refused only after the lift", () => {
    const outcome = drainOutcome(
      record({
        harness: "claudeAgent",
        sends: [
          sent("under_drain", "waiting_on_tool", 2),
          sent("open_turn_under_freeze", "waiting_on_tool", 3),
          sent("new_turn_1", "routed", 4),
          sent("new_turn_2", "routed", 5),
        ],
        events: [
          event({ type: "steer.received", commandId: "t-hold", targetAttemptId: "att:1" }),
          event({ type: "control.changed", mode: "drain" }),
          event({ type: "control.changed", mode: "freeze" }),
          event({ type: "steer.routed", commandId: "t-open_turn_under_freeze", nextTurn: false }),
          event({ type: "steer.continued", commandId: "t-new_turn_1" }),
          event({ type: "steer.continued", commandId: "t-new_turn_2" }),
          event({ type: "control.changed", mode: "open" }),
          event({ type: "steer.blocked", commandId: "t-new_turn_1", reason: "adapter_refused" }),
          event({ type: "steer.blocked", commandId: "t-new_turn_2", reason: "adapter_refused" }),
        ],
      }),
    );
    assert.deepStrictEqual(
      outcome.holds.filter((each) => !each.ok),
      [],
    );
    assert.deepStrictEqual(outcome.notEvaluable, [
      CONTINUATION_REFUSED_NOT_EVALUABLE,
      liftGatheringNotEvaluable(null),
    ]);
    // A continuation that ended before the lift started a turn under freeze.
    const early = drainOutcome(
      record({
        events: [
          event({ type: "steer.received", commandId: "t-hold", targetAttemptId: "att:1" }),
          event({ type: "control.changed", mode: "drain" }),
          event({ type: "control.changed", mode: "freeze" }),
          event({ type: "steer.blocked", commandId: "t-new_turn_1", reason: "adapter_refused" }),
          event({ type: "control.changed", mode: "open" }),
          event({ type: "steer.routed", commandId: "t-new_turn_2" }),
        ],
      }),
    );
    assert.deepInclude(early.holds, {
      part: "Sends needing a new turn start none under freeze",
      ok: false,
      why: "received, received before the lift; 1 ended under freeze",
    });
  });

  it("holds Codex's continuation started after the lift, and fails one before it (B1-14)", () => {
    const codex = (
      afterLift: ReadonlyArray<FactoryEvent>,
      beforeLift: ReadonlyArray<FactoryEvent> = [],
    ) =>
      drainOutcome(
        record({
          sends: [
            sent("under_drain", "waiting_on_tool", 2),
            sent("open_turn_under_freeze", "waiting_on_tool", 3),
            sent("new_turn_1", "routed", 4),
            sent("new_turn_2", "routed", 5),
          ],
          // Numbered by position, since the dispatch and link events are made first.
          events: [
            event({ type: "steer.received", commandId: "t-hold", targetAttemptId: "att:1" }),
            event({ type: "control.changed", mode: "drain" }),
            event({ type: "control.changed", mode: "freeze" }),
            event({ type: "steer.routed", commandId: "t-open_turn_under_freeze", nextTurn: false }),
            event({ type: "steer.continued", commandId: "t-new_turn_1" }),
            event({ type: "steer.continued", commandId: "t-new_turn_2" }),
            ...beforeLift,
            event({ type: "control.changed", mode: "open" }),
            ...afterLift,
            event({
              type: "steer.delivered",
              commandId: "t-new_turn_1",
              attemptId: "att:2",
              level: "turn_started",
            }),
            event({
              type: "steer.delivered",
              commandId: "t-new_turn_2",
              attemptId: "att:2",
              level: "turn_started",
            }),
          ].map((each, index) => ({ ...each, seq: index + 1 }) as FactoryEvent),
        }),
      );
    const dispatched = (queuedAheadRunIds: ReadonlyArray<string> = []) =>
      event({
        type: "steer.continuation_dispatched",
        fromAttemptId: "att:1",
        fromTurnEpoch: 1,
        commandIds: ["t-new_turn_1", "t-new_turn_2"],
        runId: "run:2",
        queuedAheadRunIds,
      });
    const linked = (cause = "continuation") =>
      event({
        type: "steer.continuation_linked",
        attemptId: "att:2",
        continuesAttemptId: "att:1",
        fromTurnEpoch: 1,
        cause,
      });
    const held = codex([dispatched(), linked()]);
    assert.deepStrictEqual(
      held.holds.filter((each) => !each.ok),
      [],
    );
    // No attempt end in this record, so the 17:51 UTC check is named, not made (Sol S10).
    assert.deepStrictEqual(held.notEvaluable, [liftGatheringNotEvaluable(null)]);
    assert.deepInclude(codex([linked()], [dispatched()]).holds, {
      part: "a held continuation starts after the lift",
      ok: false,
      why: "1 of 1 dispatched before the lift",
    });
    assert.deepInclude(codex([dispatched(["run:0"]), linked()]).holds, {
      part: "no run queued ahead (Change B)",
      ok: false,
      why: "1 runs queued ahead",
    });
    assert.deepInclude(codex([dispatched(), linked("retry")]).holds, {
      part: "linked as the step's next attempt with cause continuation",
      ok: false,
      why: "0 of 1 dispatched continuations linked",
    });
    assert.deepInclude(codex([]).holds, {
      part: "a held continuation starts after the lift",
      ok: false,
      why: "none dispatched",
    });
    // Live Codex: Sends still received at the lift join the continuation with no
    // `steer.continued`; the dispatch alone shows them, and its parts are checked.
    const joined = drainOutcome(
      record({
        sends: [
          sent("under_drain", "delivered", 2),
          sent("open_turn_under_freeze", "delivered", 3),
          sent("new_turn_1", "received", 4),
          sent("new_turn_2", "received", 5),
        ],
        events: [
          event({ type: "steer.received", commandId: "t-hold", targetAttemptId: "att:1" }),
          event({ type: "control.changed", mode: "drain" }),
          event({ type: "control.changed", mode: "freeze" }),
          event({ type: "steer.routed", commandId: "t-open_turn_under_freeze", nextTurn: false }),
          event({ type: "control.changed", mode: "open" }),
          event({ type: "steer.routed", commandId: "t-new_turn_1" }),
          event({ type: "steer.routed", commandId: "t-new_turn_2" }),
          event({
            type: "steer.continuation_dispatched",
            fromAttemptId: "att:1",
            fromTurnEpoch: 1,
            commandIds: ["t-new_turn_1"],
            runId: "run:2",
            queuedAheadRunIds: ["run:0"],
          }),
        ],
      }),
    );
    assert.deepInclude(joined.holds, {
      part: "no run queued ahead (Change B)",
      ok: false,
      why: "1 runs queued ahead",
    });
    // Sol S2: a Change A Send routed to the next turn and then refused, with no dispatch, is a
    // continuation tried and failed; only Claude's adapter refusal is not evaluable.
    const failed = drainOutcome(
      record({
        sends: [
          sent("under_drain", "delivered", 2),
          sent("open_turn_under_freeze", "delivered", 3),
          sent("new_turn_1", "received", 4),
          sent("new_turn_2", "received", 5),
        ],
        events: [
          event({ type: "steer.received", commandId: "t-hold", targetAttemptId: "att:1" }),
          event({ type: "control.changed", mode: "drain" }),
          event({ type: "control.changed", mode: "freeze" }),
          event({ type: "steer.routed", commandId: "t-open_turn_under_freeze", nextTurn: false }),
          event({ type: "control.changed", mode: "open" }),
          event({ type: "steer.routed", commandId: "t-new_turn_1", nextTurn: true }),
          event({ type: "steer.routed", commandId: "t-new_turn_2", nextTurn: true }),
          event({ type: "steer.blocked", commandId: "t-new_turn_1", reason: "adapter_refused" }),
          event({ type: "steer.blocked", commandId: "t-new_turn_2", reason: "adapter_refused" }),
        ],
      }),
    );
    assert.deepInclude(failed.holds, {
      part: "a held continuation starts after the lift",
      ok: false,
      why: "none dispatched",
    });
    assert.deepStrictEqual(failed.notEvaluable, [liftGatheringNotEvaluable(null)]);
  });

  it("fails a turn started under freeze, a continued open-turn steer and a hold-only lift (Sol R2)", () => {
    // S8: the run's own turn started before the freeze; a later one started while frozen.
    const base = record();
    const freezeSeq = base.events.find(
      (each) => (each.payload as { mode?: string }).mode === "freeze",
    )!.seq;
    const started = drainOutcome({
      ...base,
      turnStarts: [
        { seq: 0, attemptId: "att:1", turnEpoch: 1 },
        { seq: freezeSeq + 0.5, attemptId: "att:1", turnEpoch: 2 },
      ],
    });
    assert.deepInclude(started.holds, {
      part: "no turn starts under freeze",
      ok: false,
      why: "1 turns started under freeze",
    });
    // S6: delivered, but by the continuation path, is not a steer into the open turn.
    const continuedOpen = drainOutcome(
      record({
        events: [
          ...base.events,
          event({ type: "steer.continued", commandId: "t-open_turn_under_freeze" }),
        ],
      }),
    );
    assert.deepInclude(continuedOpen.holds, {
      part: "a steer into the open turn still goes under freeze",
      ok: false,
      why: "stored waiting_on_tool",
    });
    // Sol R3 S6: routed straight to a new turn, with no continuation event, is not the open turn.
    const nextTurn = drainOutcome(
      record({
        events: base.events.map((each) =>
          (each.payload as { commandId?: string }).commandId === "t-open_turn_under_freeze"
            ? event({ ...(each.payload as object), nextTurn: true })
            : each,
        ),
      }),
    );
    assert.isFalse(
      nextTurn.holds.find(
        (each) => each.part === "a steer into the open turn still goes under freeze",
      )!.ok,
    );
    // S10: hold events after the lift are not the held Sends resuming.
    const holdOnly = drainOutcome(
      record({
        events: [
          ...base.events.filter(
            (each) => (each.payload as { type: string }).type !== "steer.routed",
          ),
          event({ type: "hold.released", commandId: "t-new_turn_1" }),
          event({ type: "hold.released", commandId: "t-new_turn_2" }),
        ],
      }),
    );
    assert.deepInclude(holdOnly.holds, {
      part: "the lift releases held Sends in receipt order",
      ok: false,
      why: "released 0 of 2",
    });
    // A Send never made is reported as such, not as out of order.
    const unsent = drainOutcome(
      record({ newTurnTrigger: "missed", sends: base.sends.slice(0, 2) }),
    );
    assert.deepInclude(unsent.holds, {
      part: "the lift releases held Sends in receipt order",
      ok: false,
      why: "not sent",
    });
    // Sol S3: a turn-end trigger that timed out says so, not that DONE went unseen.
    const timedOut = drainOutcome(
      record({ newTurnTrigger: "turn_end_missed", sends: base.sends.slice(0, 2) }),
    );
    assert.deepInclude(timedOut.holds, {
      part: "Sends needing a new turn start none under freeze",
      ok: false,
      why: "the run's DONE was seen, but no end of its turn was recorded in time, so none was sent",
    });
  });

  it("names the new-turn legs not evaluable when both Sends found the step ended", () => {
    const record_ = record({
      sends: [
        sent("under_drain", "delivered", 2),
        sent("open_turn_under_freeze", "delivered", 3),
        sent("new_turn_1", "undeliverable", 4),
        sent("new_turn_2", "undeliverable", 5),
      ],
      events: [
        ...record().events.filter(
          (each) => !(each.payload as { commandId?: string }).commandId?.startsWith("t-new_turn"),
        ),
        event({ type: "steer.undeliverable", commandId: "t-new_turn_1", reason: "step_ended" }),
        event({ type: "steer.undeliverable", commandId: "t-new_turn_2", reason: "step_ended" }),
      ],
    });
    const outcome = drainOutcome(record_);
    assert.isTrue(outcome.passed);
    assert.isFalse(outcome.holds.some((each) => each.part.includes("new turn")));
    assert.include(
      renderDrainReport([record_]),
      `; not evaluable: Sends needing a new turn held under freeze and routed by the lift (both found the step ended, so neither could need a new turn).`,
    );
    // Sol S7: undeliverable for another reason is not the build limit; the legs are judged.
    const other = drainOutcome(
      record({
        ...record_,
        events: record_.events.map((each) =>
          (each.payload as { type: string }).type === "steer.undeliverable"
            ? event({ ...(each.payload as object), reason: "target_kept_changing" })
            : each,
        ),
      }),
    );
    assert.deepStrictEqual(other.notEvaluable, [liftGatheringNotEvaluable(null)]);
    assert.isFalse(other.passed);
    // One Send routed early is a freeze failure, not a build limit.
    const leaked = drainOutcome(
      record({ sends: [...record_.sends.slice(0, 3), sent("new_turn_2", "routed", 5)] }),
    );
    assert.isFalse(leaked.passed);
    assert.deepStrictEqual(leaked.notEvaluable, [liftGatheringNotEvaluable(null)]);
  });

  it("needs the Sends held at a lift in one continuation (Fable 17:51 UTC)", () => {
    // Trial 9a875fcf's shape: both still received at the lift, after the old run ended.
    const lifted = (afterLift: ReadonlyArray<object>) =>
      record({
        sends: [
          sent("under_drain", "delivered", 2),
          sent("open_turn_under_freeze", "delivered", 3),
          sent("new_turn_1", "received", 4),
          sent("new_turn_2", "received", 5),
        ],
        events: [
          event({ type: "steer.received", commandId: "t-hold", targetAttemptId: "att:1" }),
          event({ type: "control.changed", mode: "drain" }),
          event({ type: "control.changed", mode: "freeze" }),
          event({ type: "steer.routed", commandId: "t-open_turn_under_freeze", nextTurn: false }),
          event({ type: "control.changed", mode: "open" }),
          ...afterLift.map((payload) => event(payload as Record<string, unknown>)),
        ],
      });
    const dispatch = (commandIds: ReadonlyArray<string>) => ({
      type: "steer.continuation_dispatched",
      fromAttemptId: "att:1",
      fromTurnEpoch: 1,
      commandIds,
      runId: "run:2",
      queuedAheadRunIds: [],
    });
    const link = {
      type: "steer.continuation_linked",
      attemptId: "att:2",
      continuesAttemptId: "att:1",
      fromTurnEpoch: 1,
      cause: "continuation",
    };
    const delivered = (commandId: string) => ({
      type: "steer.delivered",
      commandId,
      attemptId: "att:2",
      level: "turn_started",
    });
    const gathered = lifted([
      { type: "steer.routed", commandId: "t-new_turn_1" },
      { type: "steer.routed", commandId: "t-new_turn_2" },
      dispatch(["t-new_turn_1", "t-new_turn_2"]),
      link,
      delivered("t-new_turn_1"),
      delivered("t-new_turn_2"),
    ]);
    const ended = (made: DrainTrialRecord, at: number) => ({
      ...made,
      attemptEnds: [{ seq: at, attemptId: "att:1" }],
    });
    const liftSeq = gathered.events.find(
      (each) => (each.payload as { mode?: string }).mode === "open",
    )!.seq;
    const one = drainOutcome(ended(gathered, liftSeq - 0.5));
    assert.deepInclude(one.holds, {
      part: "the held Sends go in one continuation (Fable 17:51 UTC)",
      ok: true,
    });
    assert.isTrue(one.oldRunEndedBeforeLift);
    assert.include(
      renderDrainReport([ended(gathered, liftSeq - 0.5)]),
      "; the old run ended before the lift",
    );
    // 9a875fcf: the first dispatched alone, the second Blocked target_kept_changing.
    const split = drainOutcome(
      ended(
        lifted([
          { type: "steer.routed", commandId: "t-new_turn_1" },
          dispatch(["t-new_turn_1"]),
          { type: "steer.routed", commandId: "t-new_turn_2" },
          { type: "steer.blocked", commandId: "t-new_turn_2", reason: "target_kept_changing" },
          link,
        ]),
        liftSeq - 0.5,
      ),
    );
    assert.deepInclude(split.holds, {
      part: "the held Sends go in one continuation (Fable 17:51 UTC)",
      ok: false,
      why: "1 dispatches name a held Send, 0 carry all 2; 1 Blocked target_kept_changing; 0 delivered at the continuation's first turn",
    });
    assert.isFalse(split.passed);
    // Two dispatches, one each, also miss.
    const two = drainOutcome(
      ended(
        lifted([
          { type: "steer.routed", commandId: "t-new_turn_1" },
          { type: "steer.routed", commandId: "t-new_turn_2" },
          dispatch(["t-new_turn_1"]),
          dispatch(["t-new_turn_2"]),
          link,
        ]),
        liftSeq - 0.5,
      ),
    );
    assert.isFalse(two.holds.find((each) => each.part.includes("one continuation"))!.ok);
    // Sol S10: the old run still running at the lift, or no end read, is not the 17:51 case.
    const running = drainOutcome(ended(gathered, liftSeq + 100));
    assert.isFalse(running.oldRunEndedBeforeLift);
    assert.isUndefined(running.holds.find((each) => each.part.includes("one continuation")));
    assert.include(running.notEvaluable, liftGatheringNotEvaluable(false));
    assert.include(drainOutcome(gathered).notEvaluable, liftGatheringNotEvaluable(null));
    // Sol R3 S10: ends of no attempt, or only of another, record nothing about the old run.
    for (const attemptEnds of [[], [{ seq: liftSeq + 100, attemptId: "att:9" }]])
      assert.isNull(drainOutcome({ ...gathered, attemptEnds }).oldRunEndedBeforeLift);
    // Sol R3 S11: Claude's adapter refusing both after the old run ended still misses 17:51.
    const refused = drainOutcome(
      ended(
        {
          ...lifted([
            { type: "steer.routed", commandId: "t-new_turn_1", nextTurn: true },
            { type: "steer.routed", commandId: "t-new_turn_2", nextTurn: true },
            { type: "steer.blocked", commandId: "t-new_turn_1", reason: "adapter_refused" },
            { type: "steer.blocked", commandId: "t-new_turn_2", reason: "adapter_refused" },
          ]),
          harness: "claudeAgent",
        },
        liftSeq - 0.5,
      ),
    );
    assert.isFalse(refused.passed);
    assert.isFalse(refused.holds.find((each) => each.part.includes("one continuation"))!.ok);
    // Sol S2: dispatched and linked, but never delivered at the continuation's first turn.
    const undelivered = drainOutcome(
      ended(
        lifted([
          { type: "steer.routed", commandId: "t-new_turn_1" },
          { type: "steer.routed", commandId: "t-new_turn_2" },
          dispatch(["t-new_turn_1", "t-new_turn_2"]),
          link,
        ]),
        liftSeq - 0.5,
      ),
    );
    assert.isFalse(undelivered.holds.find((each) => each.part.includes("one continuation"))!.ok);
    // Sol S1: after the old run ended, both Sends Blocked with no dispatch is a miss, not a skip.
    const none = drainOutcome(
      ended(
        lifted([
          { type: "steer.routed", commandId: "t-new_turn_1" },
          { type: "steer.blocked", commandId: "t-new_turn_1", reason: "target_kept_changing" },
          { type: "steer.routed", commandId: "t-new_turn_2" },
          { type: "steer.blocked", commandId: "t-new_turn_2", reason: "target_kept_changing" },
        ]),
        liftSeq - 0.5,
      ),
    );
    assert.isFalse(none.passed);
    assert.deepInclude(none.holds, {
      part: "a held continuation starts after the lift",
      ok: false,
      why: "none dispatched",
    });
    // Sol S1: held at the lift, then found the step ended: still a miss, not the build limit.
    const droppedAfter = drainOutcome(
      ended(
        lifted([
          { type: "steer.undeliverable", commandId: "t-new_turn_1", reason: "step_ended" },
          { type: "steer.undeliverable", commandId: "t-new_turn_2", reason: "step_ended" },
        ]),
        liftSeq - 0.5,
      ),
    );
    assert.notInclude(droppedAfter.notEvaluable, NEW_TURN_NOT_EVALUABLE);
    assert.deepInclude(droppedAfter.holds, {
      part: "a held continuation starts after the lift",
      ok: false,
      why: "none dispatched",
    });
    // A record from before 17:51 UTC has no attempt ends: nothing said about the old run.
    assert.isNull(drainOutcome(gathered).oldRunEndedBeforeLift);
  });

  it("shows a held Send that ended Blocked, with its reason (Fable 17:47 UTC)", () => {
    // Trial 9a875fcf: the second held Send was released in order, then Blocked.
    const blocked = record({
      events: [
        ...record().events,
        event({ type: "steer.blocked", commandId: "t-new_turn_2", reason: "target_kept_changing" }),
      ],
    });
    const outcome = drainOutcome(blocked);
    assert.isTrue(outcome.passed);
    assert.deepStrictEqual(outcome.blocked, [
      { label: "new_turn_2", reason: "target_kept_changing" },
    ]);
    assert.include(
      renderDrainReport([blocked]),
      `  - drill-drain-1 (trigger done): held; part 2 **not evaluable**, never counted as a pass: ${INDEPENDENT_HOLD_NOT_EVALUABLE}; both new-turn Sends were still received at the lift; held Send new_turn_2 ended Blocked (target_kept_changing); not evaluable: the one-continuation check of Fable 17:51 UTC (no end of the old run recorded).`,
    );
    assert.deepStrictEqual(drainOutcome(record()).blocked, []);
    // A Block the automatic re-route superseded is not reported as the end.
    const rerouted = drainOutcome(
      record({
        events: [
          ...blocked.events,
          event({ type: "steer.routed", commandId: "t-new_turn_2", nextTurn: true }),
        ],
      }),
    );
    assert.deepStrictEqual(rerouted.blocked, []);
  });

  it("names where both new-turn Sends stood at the lift (Fable 19:30 UTC)", () => {
    assert.strictEqual(
      heldShape(record({ newTurnTrigger: "turn_end_seen" })),
      "; both new-turn Sends were still received at the lift",
    );
    const routed = (continued: "before" | "after" | "none") => {
      const continuations = () =>
        ["t-new_turn_1", "t-new_turn_2"].map((commandId) =>
          event({ type: "steer.continued", commandId }),
        );
      // Made in order, so each event's seq places it before or after the lift.
      const freeze = event({ type: "control.changed", mode: "freeze" });
      const before = continued === "before" ? continuations() : [];
      const lift = event({ type: "control.changed", mode: "open" });
      const after = continued === "after" ? continuations() : [];
      return record({
        sends: [
          sent("under_drain", "delivered", 2),
          sent("open_turn_under_freeze", "waiting_on_tool", 3),
          sent("new_turn_1", "routed", 4),
          sent("new_turn_2", "routed", 5),
        ],
        events: [freeze, ...before, lift, ...after],
      });
    };
    assert.strictEqual(
      heldShape(routed("before")),
      "; both new-turn Sends had joined a continuation under freeze",
    );
    // Sol S2: routed without its own continuation before the lift is not joined.
    assert.strictEqual(heldShape(routed("none")), "");
    assert.strictEqual(heldShape(routed("after")), "");
    // Sol R2 S5: two received Sends and no recorded lift stood at no lift.
    const unlifted = record();
    assert.strictEqual(
      heldShape({
        ...unlifted,
        events: unlifted.events.filter(
          (each) => (each.payload as { mode?: string }).mode !== "open",
        ),
      }),
      "",
    );
    const mixed = record({
      sends: [
        sent("under_drain", "delivered", 2),
        sent("open_turn_under_freeze", "waiting_on_tool", 3),
        sent("new_turn_1", "routed", 4),
        sent("new_turn_2", "received", 5),
      ],
    });
    assert.strictEqual(heldShape(mixed), "");
    assert.strictEqual(liftShape(mixed), "other");
    // Both found the step ended before the lift: no shape clause, but the shape is named.
    const ended = record({
      sends: [
        sent("under_drain", "delivered", 2),
        sent("open_turn_under_freeze", "waiting_on_tool", 3),
        sent("new_turn_1", "undeliverable", 4),
        sent("new_turn_2", "undeliverable", 5),
      ],
      events: [
        event({ type: "control.changed", mode: "freeze" }),
        event({ type: "steer.undeliverable", commandId: "t-new_turn_1", reason: "step_ended" }),
        event({ type: "steer.undeliverable", commandId: "t-new_turn_2", reason: "step_ended" }),
        event({ type: "control.changed", mode: "open" }),
      ],
    });
    assert.strictEqual(liftShape(ended), "step_ended");
    assert.strictEqual(heldShape(ended), "");
    assert.strictEqual(liftShape(record()), "received");
    assert.include(
      renderDrainReport([record()]),
      "; both new-turn Sends were still received at the lift",
    );
  });

  it("waits for the end of the DONE text's own turn, an end already recorded included (Sol S1)", () => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec(`CREATE TABLE factory_attempts (attempt_id TEXT, run_id TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items (
        run_id TEXT, provider_turn_id TEXT, type TEXT, status TEXT, ordinal INTEGER,
        payload_json TEXT);
      CREATE TABLE factory_turns (attempt_id TEXT, native_turn_ref TEXT, turn_epoch INTEGER);
      CREATE TABLE factory_steering_turn_ends (attempt_id TEXT, turn_epoch INTEGER);
      INSERT INTO factory_attempts VALUES ('a:1', 'run:1');
      INSERT INTO factory_turns VALUES ('a:1', 'pt:1', 1), ('a:1', 'pt:2', 2), ('a:2', 'pt:2', 2);`);
    const item = db.prepare(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES ('run:1', ?, ?, 'completed', ?, ?)",
    );
    item.run(
      "pt:1",
      "command_execution",
      1,
      JSON.stringify({ input: "node scripts/hold.mjs 20 3" }),
    );
    item.run("pt:2", "assistant_message", 2, JSON.stringify({ text: "DONE" }));
    const fires = () => db.prepare(DRAIN_DONE_TURN_END_SQL).get("a:1") !== undefined;
    assert.isFalse(fires());
    // The end of another turn of the attempt, or of the same epoch on another attempt.
    db.exec("INSERT INTO factory_steering_turn_ends VALUES ('a:1', 1), ('a:2', 2)");
    assert.isFalse(fires());
    // DONE's own turn: fires on the first read, whenever the end was recorded.
    db.exec("INSERT INTO factory_steering_turn_ends VALUES ('a:1', 2)");
    assert.isTrue(fires());
    db.close();
  });

  it("reports each trial and what it cannot show yet", () => {
    const report = renderDrainReport([
      record(),
      record({ trialId: "drill-drain-2", notSent: "no tool wait seen", stock: null, sends: [] }),
    ]);
    assert.include(
      report,
      "- drain: 1 of 2 trials held part 1 and every other part the driver can check (2 needed). Part 2 is reported on its own and never counted toward this (Fable 22:52 UTC): evaluated in 0, held in 0.",
    );
    assert.include(
      report,
      `  - drill-drain-1 (trigger done): held; part 2 **not evaluable**, never counted as a pass: ${INDEPENDENT_HOLD_NOT_EVALUABLE}; both new-turn Sends were still received at the lift; not evaluable: the one-continuation check of Fable 17:51 UTC (no end of the old run recorded).`,
    );
    assert.include(
      report,
      `  - drill-drain-2 (trigger done): **did not hold**; part 2 **not evaluable**, never counted as a pass: ${INDEPENDENT_HOLD_NOT_EVALUABLE}; not sent: no tool wait seen; failed:`,
    );
    assert.include(
      report,
      "- Not evaluable yet: a new claim made under freeze and sent after the lift (the run's hold refuses a new claim, so this drill cannot show it); recovery under drain (no recovery is exercised). No trial is scored.",
    );
  });
});

describe("drain trigger recorded on each trial (Fable 20:25 UTC)", () => {
  it("reads the recorded trigger, else infers it only where the outcome is unambiguous", () => {
    assert.strictEqual(
      drainTrigger(record({ newTurnAt: "turn_end", newTurnTrigger: "missed" })),
      "turn_end",
    );
    assert.strictEqual(
      drainTrigger(record({ newTurnAt: "done", newTurnTrigger: "missed" })),
      "done",
    );
    assert.strictEqual(drainTrigger(record({ newTurnTrigger: "done_seen" })), "done");
    assert.strictEqual(drainTrigger(record({ newTurnTrigger: "turn_end_seen" })), "turn_end");
    assert.strictEqual(drainTrigger(record({ newTurnTrigger: "turn_end_missed" })), "turn_end");
    // DONE never seen: either trigger could have been chosen.
    assert.isNull(drainTrigger(record({ newTurnTrigger: "missed" })));
    assert.isNull(drainTrigger(record({ newTurnTrigger: null })));
    // Sol R1 S5: a record naming another trigger is unknown, not inferred from its outcome.
    assert.isNull(
      drainTrigger(record({ newTurnAt: "DONE" as never, newTurnTrigger: "done_seen" })),
    );
  });
});

describe("drain DONE trigger (Sol S11)", () => {
  const fires = (command: string, last: string): boolean => {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    db.exec(`CREATE TABLE factory_attempts (attempt_id TEXT, run_id TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items (
        run_id TEXT, provider_turn_id TEXT, type TEXT, status TEXT, ordinal INTEGER,
        payload_json TEXT);
      INSERT INTO factory_attempts VALUES ('a:1', 'run:1');`);
    const item = db.prepare(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES ('run:1', 'pt:1', ?, 'completed', ?, ?)",
    );
    item.run("command_execution", 1, JSON.stringify({ input: command }));
    item.run("assistant_message", 2, JSON.stringify({ text: last }));
    const seen = db.prepare(DRAIN_DONE_SQL).get("a:1") !== undefined;
    db.close();
    return seen;
  };

  it("fires on DONE alone on the last line after the third hold command", () => {
    assert.isTrue(fires("node scripts/hold.mjs 20 3", "All three ran.\nDONE."));
    assert.isTrue(fires("/bin/zsh -lc 'node scripts/hold.mjs 20 3'", "DONE"));
  });

  it("does not fire on a lowercase done", () => {
    assert.isFalse(fires("node scripts/hold.mjs 20 3", "All three ran.\ndone"));
  });

  it("does not count hold.mjs 20 30 as the third hold command", () => {
    assert.isFalse(fires("node scripts/hold.mjs 20 30", "DONE"));
  });

  it("fails a held claim confirmed outside freeze, never confirmed, claimed again or unlisted", () => {
    const base = record();
    const freeze = freezeSeq(base.events);
    const why = (publication: DrainTrialRecord["publication"]) => {
      const { publication: _, ...rest } = base;
      const made = publication === undefined ? rest : { ...rest, publication };
      return drainOutcome(made).holds.find(
        (each) => each.part === "a claim in flight through drain and freeze completes once",
      )?.why;
    };
    const order = (made: string | undefined) => made?.split(" (seqs")[0];
    // Sol S1: confirmed before freeze, and after the lift, both fail.
    assert.strictEqual(
      order(why(confirmedAt(freeze - 0.5))),
      "not claim < hold receipt < drain < freeze < confirmed < lift",
    );
    assert.strictEqual(
      order(why(confirmedAt(base.events.at(-1)!.seq + 1))),
      "not claim < hold receipt < drain < freeze < confirmed < lift",
    );
    assert.strictEqual(
      why(claimEvidence([])),
      "never confirmed: claimed 1, confirmed 0, ambiguous 0, reconciled 0, blocked 0",
    );
    assert.strictEqual(
      why(
        claimEvidence([
          effectEvent("effect.confirmed", freeze + 0.5),
          effectEvent("effect.claimed", freeze + 0.6),
        ]),
      ),
      "2 claims of it",
    );
    assert.strictEqual(
      why(claimEvidence([effectEvent("effect.confirmed", freeze + 0.5)], [])),
      "not listed once by the target",
    );
    const none = "no claim of the held attempt's publication in flight when the hold was made";
    assert.strictEqual(why(undefined), none);
    // Sol S9: another attempt's claim does not stand for the held attempt's.
    const other = confirmedAt(freeze + 0.5);
    const elsewhere = { ...other.claimAtHold!, effectKey: effectKeyFor("att:0", PUBLICATION) };
    assert.strictEqual(why({ ...other, claimAtHold: elsewhere }), none);
  });
});
