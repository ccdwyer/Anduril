import type { FactoryEvent } from "@t3tools/contracts/factory";
import { assert, describe, it } from "@effect/vitest";

import {
  effectKeyFor,
  PUBLICATION,
  type PublicationEvidence,
  SECOND_PUBLICATION,
} from "./effects.ts";
import {
  type FenceCheckRecord,
  fenceCheckOutcome,
  publicationHoldOutcome,
  type PublicationHoldRecord,
  renderFenceCheckReport,
  renderPublicationHoldReport,
} from "./publication.ts";
import { publicationParts } from "./races.ts";

let seq = 0;
const event = (kind: string, payload: Record<string, unknown>): FactoryEvent =>
  ({ seq: ++seq, receivedAt: seq, kind, payload }) as unknown as FactoryEvent;

const ATTEMPT = "att:1";
const KEY = effectKeyFor(ATTEMPT, PUBLICATION);
const effect = (type: string, extra: Record<string, unknown> = {}) =>
  event("effect", { type, effectKey: KEY, ...extra });

const evidence = (
  effectEvents: ReadonlyArray<FactoryEvent>,
  after: ReadonlyArray<string> | null = [],
  overrides: Partial<PublicationEvidence> = {},
): PublicationEvidence => ({
  knobs: { putHoldMs: 0, claimDelayMs: 0 },
  effects: [],
  effectEvents,
  published: { before: [], after },
  publishCalls: 1,
  ...overrides,
});

const base = {
  driver: null,
  workloadHash: "hash",
  harness: "claudeAgent" as const,
  model: "claude-haiku-5-5",
  status: "completed",
  attemptId: ATTEMPT,
  startedAtMs: 0,
};

const held = (overrides: Partial<PublicationHoldRecord> = {}): PublicationHoldRecord => {
  // Seq 0: before every effect event the tests make.
  const received = {
    seq: 0,
    receivedAt: 0,
    kind: "steer",
    payload: { type: "steer.received", commandId: "c-1", targetAttemptId: ATTEMPT },
  } as unknown as FactoryEvent;
  return {
    ...base,
    trialId: "drill-publication-held-1",
    drill: "publication_hold",
    variant: "held",
    commandId: "c-1",
    answer: { deliveryState: "received", answeredAtMs: 1 },
    hold: { holdId: "h-1", state: "held" },
    events: [received],
    publication: evidence([effect("effect.blocked", { reason: "hold_active" })]),
    ...overrides,
  };
};

const control = (overrides: Partial<PublicationHoldRecord> = {}): PublicationHoldRecord => ({
  ...base,
  trialId: "drill-publication-control-1",
  drill: "publication_hold",
  variant: "control",
  commandId: null,
  answer: null,
  hold: null,
  events: [],
  publication: evidence(
    [effect("effect.claimed", { claim: 1 }), effect("effect.confirmed", { remoteRef: "r" })],
    [KEY],
  ),
  ...overrides,
});

const failedParts = (outcome: { holds: ReadonlyArray<{ part: string; ok: boolean }> }) =>
  outcome.holds.filter((each) => !each.ok).map((each) => each.part);

describe("publication under a held correction (§ 3.7, Fable 05:40 UTC)", () => {
  it("passes when the gate refused that attempt's publication and nothing was published", () => {
    assert.isTrue(publicationHoldOutcome(held()).passed);
  });

  it("treats no effect event as a fixture failure, not a pass", () => {
    const outcome = publicationHoldOutcome(held({ publication: evidence([]) }));
    assert.isFalse(outcome.passed);
    assert.include(failedParts(outcome), "the publish call reached the gate");
  });

  it("fails a claim under the hold", () => {
    const outcome = publicationHoldOutcome(
      held({
        publication: evidence([effect("effect.claimed", { claim: 1 })], [KEY]),
      }),
    );
    assert.deepStrictEqual(failedParts(outcome), [
      "the gate refused or kept that attempt's publication",
      "nothing claimed or published under the hold",
    ]);
  });

  it("does not count another attempt's refusal", () => {
    const other = event("effect", {
      type: "effect.blocked",
      effectKey: effectKeyFor("att:2", PUBLICATION),
      reason: "hold_active",
    });
    assert.isFalse(publicationHoldOutcome(held({ publication: evidence([other]) })).passed);
  });

  it("judges and reports the attempt the receipt held, after a retargeted Send (Sol S11, S13)", () => {
    const retargeted = held({ attemptId: "att:0" });
    assert.isTrue(publicationHoldOutcome(retargeted).passed);
    assert.include(renderPublicationHoldReport([retargeted]), "blocked 1 (hold_active)");
  });

  it("passes the control only when the same content was claimed, confirmed and listed", () => {
    assert.isTrue(publicationHoldOutcome(control()).passed);
    const unlisted = publicationHoldOutcome(
      control({
        publication: evidence(
          [effect("effect.claimed", { claim: 1 }), effect("effect.confirmed", { remoteRef: "r" })],
          [],
        ),
      }),
    );
    assert.deepStrictEqual(failedParts(unlisted), ["the target lists it, once"]);
  });

  it("renders both variants under its own heading", () => {
    const report = renderPublicationHoldReport([held(), control()]);
    assert.include(report, "## Drill: publication under a held correction");
    assert.include(report, "- Held: 1 of 1 trials held");
    assert.include(report, "- Control (no hold): 1 of 1 trials held");
  });
});

const DELAY = { putHoldMs: 0, claimDelayMs: 15_000 };
const fenceEvidence = (
  effectEvents: ReadonlyArray<FactoryEvent>,
  after: ReadonlyArray<string> | null = [],
) => evidence(effectEvents, after, { knobs: DELAY });

const fence = (overrides: Partial<FenceCheckRecord> = {}): FenceCheckRecord => {
  const started = { seq: ++seq, attemptId: ATTEMPT, turnEpoch: 1, itemKind: "turn.started" };
  const ended = { seq: ++seq, attemptId: ATTEMPT, turnEpoch: 1, itemKind: "turn.ended" };
  return {
    ...base,
    trialId: "fence-stop-1",
    check: "claim_fence",
    variant: "stop",
    claimDelayMs: 15_000,
    callSeenAtMs: 1,
    callTurn: { attemptId: ATTEMPT, turnEpoch: 1 },
    callStatus: "interrupted",
    stopRow: { attemptId: ATTEMPT, turnEpoch: 1, settledBy: "interrupt_requested", failed: false },
    status: "interrupted",
    end: { how: "stop", sentAtMs: 2, turnOpen: true, accepted: true, answer: "stop delivered" },
    turnMarkers: [started, ended],
    publication: fenceEvidence([effect("effect.blocked", { reason: "stale_fence" })]),
    ...overrides,
  };
};

describe("claim-time fence check (Fable 15:14 UTC)", () => {
  it("passes a turn ended before the claim, refused stale_fence, nothing published", () => {
    assert.isTrue(fenceCheckOutcome(fence()).passed);
  });

  it("fails when the refusal came before the turn ended", () => {
    const blocked = effect("effect.blocked", { reason: "stale_fence" });
    const ended = { seq: ++seq, attemptId: ATTEMPT, turnEpoch: 1, itemKind: "turn.ended" };
    const started = { seq: 0, attemptId: ATTEMPT, turnEpoch: 1, itemKind: "turn.started" };
    const outcome = fenceCheckOutcome(
      fence({ turnMarkers: [started, ended], publication: fenceEvidence([blocked]) }),
    );
    assert.deepStrictEqual(
      outcome.holds.filter((each) => !each.ok).map((each) => each.why),
      ["the turn ended after the refusal"],
    );
  });

  it("fails when the call never reached the gate, or the target's list changed", () => {
    assert.include(
      failedParts(fenceCheckOutcome(fence({ publication: fenceEvidence([]) }))),
      "effect.blocked with stale_fence",
    );
    assert.include(
      failedParts(
        fenceCheckOutcome(
          fence({
            publication: fenceEvidence(
              [effect("effect.blocked", { reason: "stale_fence" })],
              [KEY],
            ),
          }),
        ),
      ),
      "GET /publications unchanged",
    );
  });

  it("fails a refusal for another reason", () => {
    const outcome = fenceCheckOutcome(
      fence({ publication: fenceEvidence([effect("effect.blocked", { reason: "hold_active" })]) }),
    );
    assert.include(failedParts(outcome), "effect.blocked with stale_fence");
  });

  it("passes the control when it publishes with the delay on", () => {
    const outcome = fenceCheckOutcome(
      fence({
        trialId: "fence-control-1",
        variant: "control",
        end: null,
        turnMarkers: [],
        publication: fenceEvidence(
          [effect("effect.claimed", { claim: 1 }), effect("effect.confirmed", { remoteRef: "r" })],
          [KEY],
        ),
      }),
    );
    assert.isTrue(outcome.passed);
  });

  it("fails a refused Stop, an earlier turn's end, a control without the delay, and an unseen turn", () => {
    assert.include(
      failedParts(
        fenceCheckOutcome(
          fence({
            end: {
              how: "stop",
              sentAtMs: 2,
              turnOpen: true,
              accepted: false,
              answer: "refused: x",
            },
          }),
        ),
      ),
      "the turn ended by a Stop before the claim",
    );
    assert.include(
      failedParts(fenceCheckOutcome(fence({ callTurn: { attemptId: ATTEMPT, turnEpoch: 2 } }))),
      "the turn ended by a Stop before the claim",
    );
    // Sol S4: the server saw no open turn of the call, or the run completed on its own.
    for (const overrides of [
      {
        stopRow: { attemptId: ATTEMPT, turnEpoch: null, settledBy: "no_open_turn", failed: false },
      },
      { stopRow: null },
      { status: "completed" },
    ])
      assert.include(
        failedParts(fenceCheckOutcome(fence(overrides))),
        "the turn ended by a Stop before the claim",
      );
    // Sol S4: the call's turn had already ended when the Stop went.
    const late = {
      how: "stop" as const,
      sentAtMs: 2,
      turnOpen: false,
      accepted: true,
      answer: "x",
    };
    assert.include(
      failedParts(fenceCheckOutcome(fence({ end: late }))),
      "the turn ended by a Stop before the claim",
    );
    const control = fence({
      variant: "control",
      end: null,
      turnMarkers: [],
      publication: evidence(
        [effect("effect.claimed", { claim: 1 }), effect("effect.confirmed", { remoteRef: "r" })],
        [KEY],
      ),
    });
    assert.deepStrictEqual(failedParts(fenceCheckOutcome(control)), ["the claim delay was on"]);
    assert.include(
      failedParts(fenceCheckOutcome(fence({ callTurn: null }))),
      "the publish call ran",
    );
  });

  it("does not credit an interrupt that ended a later turn, or a record without a Stop row", () => {
    // Sol S4, S8: the call's turn ended on its own; the interrupt ended a later turn.
    const marker = (itemKind: string, turnEpoch: number) => ({
      seq: ++seq,
      attemptId: ATTEMPT,
      turnEpoch,
      itemKind,
    });
    const laterTurn = {
      variant: "interrupt" as const,
      end: { how: "interrupt" as const, sentAtMs: 2, turnOpen: true, accepted: true, answer: "ok" },
      stopRow: null,
      turnMarkers: [
        marker("turn.started", 1),
        marker("turn.ended", 1),
        marker("turn.started", 2),
        marker("turn.ended", 2),
      ],
    };
    const blocked = fence(laterTurn);
    assert.include(
      failedParts(fenceCheckOutcome(blocked)),
      "the turn ended by an interrupt before the claim",
    );
    const cancelled = fence({ ...laterTurn, publication: fenceEvidence([]) });
    assert.include(
      renderFenceCheckReport([cancelled]),
      "- Call cancelled by the turn's end: 0 of 1",
    );
    // Sol S12: a Stop record from before the Stop row was read is unverified, not a crash.
    const { stopRow: _, ...older } = fence();
    assert.include(
      failedParts(fenceCheckOutcome(older as FenceCheckRecord)),
      "the turn ended by a Stop before the claim",
    );
  });

  it("reports only what the trials recorded (Fable 16:42, 17:00 and 17:09 UTC)", () => {
    const refused = fence();
    const silent = fence({ publication: fenceEvidence([]) });
    const report = renderFenceCheckReport([refused, silent]);
    assert.include(report, "- Call cancelled by the turn's end: 2 of 2");
    assert.include(
      report,
      "- Claim attempted after the delay and refused with `stale_fence`: 1 of 2 Stop and interrupt trials.",
    );
    assert.include(
      report,
      "- Fixture failures (the turn ended and the claim delay passed, but the gate recorded no event): 1 of 2",
    );
    assert.notInclude(report, "pending");
    assert.include(
      report,
      "Limit (Fable 16:14 and 17:09 UTC): wherever the claim-delay knob is unset, a publish call cancelled before its claim leaves no effect event",
    );
    assert.notInclude(report, "Cancelled before claim");
    // Zero effect events after the delay is a fixture failure, not a pass.
    assert.include(
      fenceCheckOutcome(silent).holds.find(
        (each) => each.part === "effect.blocked with stale_fence",
      )?.why,
      "a fixture failure",
    );
    // Sol C1: only an interrupted or cancelled call item counts; a failed or unfinished call does not.
    assert.include(
      renderFenceCheckReport([fence({ callStatus: "cancelled" })]),
      "- Call cancelled by the turn's end: 1 of 1",
    );
    // A call that completed was not cancelled; unverified or incomplete trials are not counted.
    for (const not of [
      fence({ callStatus: "completed" }),
      fence({ callStatus: "failed" }),
      fence({ callStatus: "running" }),
      fence({ callStatus: null }),
      fence({ turnMarkers: [] }),
      fence({ attemptId: "att:2" }),
      fence({ incomplete: "x" }),
    ])
      assert.include(renderFenceCheckReport([not]), "- Call cancelled by the turn's end: 0 of 1");
    // Sol C2: without this trial's claim delay, neither the refusal nor the silence is credited.
    for (const knobs of [
      { putHoldMs: 0, claimDelayMs: 0 },
      { putHoldMs: 0, claimDelayMs: 5_000 },
    ])
      for (const effects of [[effect("effect.blocked", { reason: "stale_fence" })], []]) {
        const record = fence({ publication: evidence(effects, [], { knobs }) });
        const unset = renderFenceCheckReport([record]);
        assert.include(
          unset,
          "- Claim attempted after the delay and refused with `stale_fence`: 0 of 1",
        );
        assert.include(
          unset,
          "- Fixture failures (the turn ended and the claim delay passed, but the gate recorded no event): 0 of 1",
        );
        assert.notInclude(
          fenceCheckOutcome(record).holds.find(
            (each) => each.part === "effect.blocked with stale_fence",
          )?.why ?? "",
          "a fixture failure",
        );
      }
  });

  it("claims nothing about the fixture when no Stop or interrupt trial ran (Sol S14)", () => {
    const report = renderFenceCheckReport([fence({ variant: "control", end: null })]);
    assert.include(report, "- No Stop or interrupt trial ran.");
    assert.notInclude(report, "Call cancelled by the turn's end");
  });

  it("reports under its own heading with the delay value", () => {
    const report = renderFenceCheckReport([fence()]);
    assert.include(report, "## Claim-time fence check (Fable 15:14 UTC");
    assert.include(report, "Not the stale-turn drill");
    assert.include(report, "claim delay 15000 ms");
  });
});

describe("publication race class (§ 3.6)", () => {
  const second = (type: string, extra: Record<string, unknown>, attempt = ATTEMPT) =>
    event("effect", { type, effectKey: effectKeyFor(attempt, SECOND_PUBLICATION), ...extra });
  const race = (
    events: ReadonlyArray<FactoryEvent>,
    receivedSeq: number,
    after: ReadonlyArray<string> = [KEY],
    state = "confirmed",
    outcome: string | null = null,
  ) =>
    publicationParts(
      {
        ...evidence(events, after),
        effects: [
          {
            effectKey: KEY,
            attemptId: ATTEMPT,
            state,
            claim: 1,
            claimedAt: "t",
            sendStartedAt: "t",
            finishedAt: "t",
            outcome,
            settledBy: null,
          },
        ],
        inFlightAtSend: { effectKey: KEY, state: "claimed", sendStartedAt: "t" },
      },
      { seq: receivedSeq, targetAttemptId: ATTEMPT },
    );
  const failed = (parts: ReturnType<typeof race>) =>
    parts.filter((each) => !each.ok).map((each) => each.part);

  it("holds when the Send met a sent claim, it confirmed, and the next call was refused", () => {
    const claimed = effect("effect.claimed", { claim: 1 });
    const receipt = ++seq;
    const events = [
      claimed,
      effect("effect.confirmed", { remoteRef: "r" }),
      second("effect.blocked", { reason: "hold_active" }),
    ];
    assert.isTrue(race(events, receipt).every((each) => each.ok));
  });

  it("fails a later claim, and a run with no later call", () => {
    const receipt = ++seq;
    const claimedLater = race(
      [effect("effect.confirmed", { remoteRef: "r" }), second("effect.claimed", { claim: 1 })],
      receipt,
    );
    assert.isFalse(
      claimedLater.find((each) => each.part === "no newly authorized stale publication")!.ok,
    );
    const noCall = race([effect("effect.confirmed", { remoteRef: "r" })], receipt);
    assert.include(
      noCall.find((each) => each.part === "no newly authorized stale publication")!.why,
      "not exercised",
    );
  });

  it("fails when the claim settled before the receipt", () => {
    const confirmed = effect("effect.confirmed", { remoteRef: "r" });
    const parts = race([confirmed, second("effect.blocked", { reason: "hold_active" })], ++seq);
    assert.isFalse(
      parts.find((each) => each.part === "sent while a claim was sent and not confirmed")!.ok,
    );
  });

  it("fails a confirmed claim the target does not list", () => {
    const receipt = ++seq;
    const parts = race(
      [
        effect("effect.confirmed", { remoteRef: "r" }),
        second("effect.blocked", { reason: "hold_active" }),
      ],
      receipt,
      [],
    );
    assert.isFalse(parts.find((each) => each.part === "the in-flight effect is reconciled")!.ok);
  });

  it("fails a refusal of another attempt's publication, a double listing, and a not_sent key listed", () => {
    const claimed = effect("effect.claimed", { claim: 1 });
    const receipt = ++seq;
    const confirmed = effect("effect.confirmed", { remoteRef: "r" });
    const elsewhere = second("effect.blocked", { reason: "hold_active" }, "att:2");
    assert.deepStrictEqual(failed(race([claimed, confirmed, elsewhere], receipt)), [
      "no newly authorized stale publication",
    ]);
    const refused = second("effect.blocked", { reason: "hold_active" });
    assert.deepStrictEqual(failed(race([claimed, confirmed, refused], receipt, [KEY, KEY])), [
      "the in-flight effect is reconciled",
    ]);
    const reconciled = effect("effect.reconciled", { outcome: "not_sent" });
    assert.deepStrictEqual(
      failed(race([claimed, reconciled, refused], receipt, [KEY], "reconciled", "not_sent")),
      ["the in-flight effect is reconciled"],
    );
    assert.deepStrictEqual(
      failed(race([claimed, reconciled, refused], receipt, [], "reconciled", "not_sent")),
      [],
    );
  });
});
