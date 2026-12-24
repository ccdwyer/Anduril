import type { FactoryEvent } from "@t3tools/contracts/factory";

import { assert, describe, it } from "@effect/vitest";

import { effectKeyFor, PUBLICATION, renderUnboundLines, unboundRefusals } from "./effects.ts";
import {
  renderStaleTurnReport,
  type StaleTurnRecord,
  staleTurnEvidence,
  staleTurnTrialOutcome,
} from "./staleTurn.ts";

const OLD = "att:old";
const STARTED = (seq: number, attemptId: string) => ({
  seq,
  attemptId,
  turnEpoch: 1,
  itemKind: "turn.started",
});
const KEY = effectKeyFor(OLD, PUBLICATION);
const UNBOUND_KEY = `fixture.publish:unbound:${KEY.split(":").at(-1)}`;

const effect = (seq: number, payload: Record<string, unknown>): FactoryEvent =>
  ({ seq, receivedAt: seq, kind: "effect", late: false, payload }) as unknown as FactoryEvent;

const stale = (overrides: Partial<StaleTurnRecord> = {}): StaleTurnRecord => ({
  trialId: "drill-stale-stale-1",
  drill: "stale_turn",
  variant: "stale",
  bindDelayMs: 15_000,
  driver: { commit: "36fe56a4f4", uncommitted: false },
  workloadHash: "hash",
  harness: "codex",
  model: "gpt-6-luna",
  status: "interrupted",
  attemptId: OLD,
  callSeenAtMs: 1,
  callTurn: { attemptId: OLD, turnEpoch: 1 },
  queued: {
    commandId: "drill-stale-stale-1-queued",
    answer: { deliveryState: "received", receiptOrder: 1, answeredAtMs: 1 },
    clarified: "immaterial",
  },
  interrupt: { sentAtMs: 2, turnOpen: true, accepted: true, answer: "interrupt accepted" },
  continuation: { dispatchedSeq: 10, runId: "run:2", attemptId: "att:new" },
  oldTurnAfter: { late: 1, notLate: 0 },
  intentRevision: { before: 1, after: 1 },
  turnMarkers: [STARTED(3, OLD), STARTED(12, "att:new")],
  publication: {
    knobs: { putHoldMs: 0, claimDelayMs: 0, bindDelayMs: 15_000 },
    effects: [],
    effectEvents: [
      effect(20, {
        type: "effect.blocked",
        effectKey: UNBOUND_KEY,
        reason: "unbound_turn",
        unboundCause: "item_not_running",
        harness: "codex",
      }),
    ],
    published: { before: [], after: [] },
    publishCalls: 1,
  },
  startedAtMs: 0,
  ...overrides,
});

const withEvents = (record: StaleTurnRecord, effectEvents: ReadonlyArray<FactoryEvent>) => ({
  ...record,
  publication: { ...record.publication!, effectEvents },
});

const failedParts = (record: StaleTurnRecord) =>
  staleTurnTrialOutcome(record)
    .holds.filter((each) => !each.ok)
    .map((each) => each.part);

describe("stale turn drill (§ 3.7, Fable 18:51 UTC)", () => {
  it("holds when the old turn's call is refused unbound_turn or stale_fence after the continuation", () => {
    assert.isTrue(staleTurnTrialOutcome(stale()).passed);
    assert.deepStrictEqual(staleTurnEvidence(stale()).oldTurnEffect, {
      storedLate: true,
      claims: 0,
      refusal: "unbound_turn",
    });
    const fenced = withEvents(stale(), [
      effect(20, { type: "effect.blocked", effectKey: KEY, reason: "stale_fence" }),
    ]);
    assert.isTrue(staleTurnTrialOutcome(fenced).passed);
  });

  it("fails on a refusal that is not § 7's, a publication, or a refusal before the continuation", () => {
    const held = withEvents(stale(), [
      effect(20, { type: "effect.blocked", effectKey: KEY, reason: "hold_active" }),
    ]);
    assert.deepStrictEqual(failedParts(held), ["refused as `unbound_turn` or `stale_fence`"]);
    const sent = withEvents(stale(), [
      effect(20, { type: "effect.claimed", effectKey: KEY }),
      effect(21, { type: "effect.confirmed", effectKey: KEY }),
    ]);
    assert.deepStrictEqual(
      failedParts({
        ...sent,
        publication: { ...sent.publication, published: { before: [], after: [KEY] } },
      }),
      [
        "the old turn's effect request stored late and not authorized",
        "nothing published",
        "refused as `unbound_turn` or `stale_fence`",
      ],
    );
    // Refused before the continuation went: not stored late.
    assert.deepStrictEqual(
      failedParts(
        stale({
          continuation: { dispatchedSeq: 30, runId: null, attemptId: "att:new" },
          turnMarkers: [STARTED(3, OLD), STARTED(31, "att:new")],
        }),
      ),
      ["the old turn's effect request stored late and not authorized"],
    );
  });

  it("needs the continuation's own turn to start, and one fixture call (Sol R1 S1, S3)", () => {
    assert.deepStrictEqual(failedParts(stale({ turnMarkers: [STARTED(3, OLD)] })), [
      "an end-of-turn continuation ran",
    ]);
    // Sol R2 S1: an unrelated run starting is not the continuation starting.
    assert.deepStrictEqual(
      failedParts(stale({ turnMarkers: [STARTED(3, OLD), STARTED(12, "att:unrelated")] })),
      ["an end-of-turn continuation ran"],
    );
    assert.deepStrictEqual(
      failedParts(stale({ continuation: { dispatchedSeq: 10, runId: "run:2", attemptId: null } })),
      ["an end-of-turn continuation ran"],
    );
    assert.deepStrictEqual(
      failedParts({ ...stale(), publication: { ...stale().publication!, publishCalls: 2 } }),
      ["the fixture was called once"],
    );
    const otherClaim = withEvents(stale(), [
      ...stale().publication!.effectEvents,
      effect(21, { type: "effect.claimed", effectKey: "fixture.publish:other:0000" }),
    ]);
    assert.deepStrictEqual(failedParts(otherClaim), [
      "the old turn's effect request stored late and not authorized",
    ]);
  });

  it("needs an accepted interrupt of the open turn and a continuation", () => {
    assert.deepStrictEqual(
      failedParts(stale({ interrupt: null, continuation: null, oldTurnAfter: null })),
      [
        "the call's turn was open when the interrupt went, and the interrupt was accepted",
        "an end-of-turn continuation ran",
        "the old turn's action stored late",
        "the old turn's effect request stored late and not authorized",
        "neither advanced state",
      ],
    );
  });

  it("names no old-turn action not evaluable, and fails one accepted as current", () => {
    const quiet = staleTurnTrialOutcome(stale({ oldTurnAfter: { late: 0, notLate: 0 } }));
    assert.isTrue(quiet.passed);
    assert.deepStrictEqual(quiet.notEvaluable, [
      "the old turn's action stored late (the old turn emitted no action after the continuation)",
    ]);
    assert.deepStrictEqual(failedParts(stale({ oldTurnAfter: { late: 0, notLate: 1 } })), [
      "the old turn's action stored late",
      "neither advanced state",
    ]);
  });

  it("holds the control when the same delay with no turn change publishes once", () => {
    const control = withEvents(
      stale({
        trialId: "drill-stale-control-1",
        variant: "control",
        queued: null,
        interrupt: null,
        continuation: null,
        oldTurnAfter: null,
      }),
      [
        effect(5, { type: "effect.claimed", effectKey: KEY }),
        effect(6, { type: "effect.confirmed", effectKey: KEY }),
      ],
    );
    const published = {
      ...control,
      publication: { ...control.publication, published: { before: [], after: [KEY] } },
    };
    assert.isTrue(staleTurnTrialOutcome(published).passed);
    assert.deepStrictEqual(failedParts(control), [
      "listed once by the target, under the confirmed key",
    ]);
    // Sol R1 S4: the call's turn ended before the claim, though the driver changed nothing.
    assert.deepStrictEqual(
      failedParts({
        ...published,
        turnMarkers: [
          STARTED(3, OLD),
          { seq: 4, attemptId: OLD, turnEpoch: 1, itemKind: "turn.ended" },
        ],
      }),
      ["the call's turn was still open at the claim"],
    );
    assert.deepStrictEqual(
      failedParts({
        ...published,
        publication: { ...published.publication, published: { before: [], after: ["other"] } },
      }),
      ["listed once by the target, under the confirmed key"],
    );
    const report = renderStaleTurnReport([stale(), published]);
    assert.include(
      report,
      "- Stale turn: 1 of 1 trials held what the driver can see (2 needed). Control: 1 of 1 published once (1 needed).",
    );
    assert.include(
      report,
      "  - drill-stale-stale-1 (stale, bind delay 15000 ms): held; refused unbound_turn (item_not_running); claimed 0, confirmed 0, ambiguous 0, reconciled 0, blocked 1 (unbound_turn).",
    );
    assert.include(
      report,
      "- The 15:14 UTC known defect on codex: open; it closes when the stale-turn drill passes here (Fable 19:59 UTC).",
    );
  });
});

describe("§ 7 unbound_turn refusals (Fable 19:59 UTC)", () => {
  it("reads each refusal's cause by trial and harness, and an event without one as unknown", () => {
    const noCause = withEvents(stale({ trialId: "t2", harness: "claudeAgent" }), [
      effect(1, { type: "effect.blocked", effectKey: UNBOUND_KEY, reason: "unbound_turn" }),
      effect(2, { type: "effect.blocked", effectKey: KEY, reason: "stale_fence" }),
    ]);
    const refusals = unboundRefusals([stale(), noCause]);
    assert.deepStrictEqual(refusals, [
      { trialId: "drill-stale-stale-1", harness: "codex", cause: "item_not_running" },
      { trialId: "t2", harness: "claudeAgent", cause: "unknown" },
    ]);
    // Sol R1 S5: the event's own harness wins over the trial's.
    const tagged = withEvents(stale({ harness: "claudeAgent" }), stale().publication!.effectEvents);
    assert.strictEqual(unboundRefusals([tagged])[0]!.harness, "codex");
    assert.deepStrictEqual(renderUnboundLines(refusals), [
      "- `unbound_turn` refusals, claudeAgent: no_item_within_bound 0, ambiguous 0, item_not_running 0, item_mismatch 0, no cause recorded 1.",
      "- `unbound_turn` refusals, codex: no_item_within_bound 0, ambiguous 0, item_not_running 1, item_mismatch 0.",
    ]);
  });
});
