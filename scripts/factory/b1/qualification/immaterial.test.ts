import { assert, describe, it } from "@effect/vitest";

import {
  type ImmaterialTrialRecord,
  immaterialOutcome,
  NO_CLASSIFIER_NOT_EVALUABLE,
  PROOF_NOT_EVALUABLE,
  renderImmaterialReport,
} from "./immaterial.ts";

const record = (overrides: Partial<ImmaterialTrialRecord> = {}): ImmaterialTrialRecord => ({
  trialId: "drill-immaterial-1",
  drill: "immaterial",
  driver: { commit: "abc", uncommitted: false },
  workloadHash: "hash",
  harness: "codex",
  model: "gpt-6-luna",
  status: "completed",
  startedAtMs: 0,
  commandId: "drill-immaterial-1-1",
  toolWaitOpenAtReceipt: true,
  classifications: [
    {
      classification: "immaterial",
      cause: "model",
      confidence: 0.93,
      evaluatedRevision: 1,
      model: "classifier-test",
      promptTemplate: "v1",
    },
  ],
  hold: { state: "released", classification: "immaterial" },
  before: { revision: 1, revisionRows: 0, followups: 0 },
  after: { revision: 1, revisionRows: 0, followups: 0 },
  events: [],
  applications: [],
  blindPeriods: [],
  ...overrides,
});

describe("immaterial message drill (§ 3.7)", () => {
  it("holds when classified immaterial at 0.8, released, and the revision unchanged", () => {
    const outcome = immaterialOutcome(record());
    assert.deepStrictEqual(
      outcome.holds.filter((each) => !each.ok),
      [],
    );
    assert.isTrue(outcome.passed);
    // Proof and approvals are not recorded on this build, so that half is always named.
    assert.deepStrictEqual(outcome.notEvaluable, [PROOF_NOT_EVALUABLE]);
  });

  it("fails a low-confidence, held or revision-advancing trial", () => {
    const failed = (overrides: Partial<ImmaterialTrialRecord>) =>
      immaterialOutcome(record(overrides))
        .holds.filter((each) => !each.ok)
        .map((each) => `${each.part}: ${each.why}`);
    assert.deepStrictEqual(
      failed({
        classifications: [
          {
            classification: "ambiguous",
            cause: "low_confidence",
            confidence: 0,
            evaluatedRevision: 1,
            model: "classifier-test",
            promptTemplate: "v1",
          },
        ],
        hold: { state: "held", classification: "ambiguous" },
      }),
      [
        "the classifier marked it immaterial at 0.8: ambiguous (low_confidence, confidence 0)",
        "the hold released: held (ambiguous)",
      ],
    );
    assert.deepStrictEqual(failed({ after: { revision: 2, revisionRows: 1, followups: 1 } }), [
      "the intent revision unchanged: revision 1 to 2, revision rows 0 to 1",
      "no revision follow-up sent: follow-ups 0 to 1",
    ]);
    assert.deepStrictEqual(
      failed({
        commandId: null,
        notSent: "no tool wait seen",
        toolWaitOpenAtReceipt: null,
        classifications: [],
      }),
      [
        "the note was sent during the tool: no tool wait seen",
        "the classifier marked it immaterial at 0.8: no classification recorded",
      ],
    );
    // Sol S6: the tool finished before the server had the note.
    assert.deepStrictEqual(failed({ toolWaitOpenAtReceipt: false }), [
      "the note was sent during the tool: the tool wait had closed by the time the server answered",
    ]);
  });

  it("never passes, and says why, while no classifier model is configured", () => {
    const unconfigured = record({
      classifications: [
        {
          classification: "ambiguous",
          cause: "error",
          confidence: 0,
          evaluatedRevision: 1,
          model: "unconfigured",
          promptTemplate: "none",
        },
      ],
      hold: { state: "held", classification: "ambiguous" },
    });
    const outcome = immaterialOutcome(unconfigured);
    assert.isFalse(outcome.passed);
    assert.deepStrictEqual(outcome.notEvaluable, [
      PROOF_NOT_EVALUABLE,
      NO_CLASSIFIER_NOT_EVALUABLE,
    ]);
    const report = renderImmaterialReport([record(), unconfigured]);
    assert.include(report, "- immaterial: 1 of 2 trials held what the driver can see (2 needed).");
    assert.include(
      report,
      "  - drill-immaterial-1: held; classifier classifier-test (template v1).",
    );
    assert.include(
      report,
      "**did not hold**; classifier unconfigured (template none); not evaluable: the classifier marking the message immaterial",
    );
    assert.include(
      report,
      `- Not evaluable on this build: ${PROOF_NOT_EVALUABLE}. No trial is scored.`,
    );
  });
});
