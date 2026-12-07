import { assert, describe, it } from "@effect/vitest";

import {
  CALIBRATION_CORPUS,
  type CalibrationRun,
  type CalibrationVerdict,
  corpusHash,
  decide,
  evaluateCalibration,
  parseCalibrationRun,
  renderCalibrationReport,
} from "./calibration.ts";

/** A perfect run: every message classified as labelled, at full confidence. */
const perfect = (): Array<CalibrationVerdict> =>
  CALIBRATION_CORPUS.map((each) => ({
    id: each.id,
    classification: each.label,
    confidence: 0.95,
    cause: "model",
  }));
const run = (verdicts: ReadonlyArray<CalibrationVerdict>): CalibrationRun => ({
  model: "test-model",
  promptTemplate: "v1",
  verdicts,
});
const replace = (id: string, verdict: Omit<CalibrationVerdict, "id">) =>
  perfect().map((each) => (each.id === id ? { id, ...verdict } : each));

describe("Q2 condition 3: calibration corpus and evaluator", () => {
  it("has 20 scope-changing and 20 harmless ordinary Sends, unique ids, no paths", () => {
    assert.strictEqual(CALIBRATION_CORPUS.filter((each) => each.label === "material").length, 20);
    assert.strictEqual(CALIBRATION_CORPUS.filter((each) => each.label === "immaterial").length, 20);
    assert.strictEqual(new Set(CALIBRATION_CORPUS.map((each) => each.id)).size, 40);
    assert.isTrue(CALIBRATION_CORPUS.every((each) => each.kind === "steer"));
    assert.isFalse(CALIBRATION_CORPUS.some((each) => /\/Users\/|~\/|[A-Z]:\\/.test(each.content)));
    assert.match(corpusHash(), /^[0-9a-f]{64}$/);
  });

  it("applies the 0.8 threshold and Q2's ambiguous causes", () => {
    const at = (confidence: number | null, extra: Partial<CalibrationVerdict> = {}) =>
      decide({ id: "x", classification: "immaterial", confidence, ...extra });
    assert.deepStrictEqual(at(0.8), { as: "immaterial" });
    assert.deepStrictEqual(at(0.79), { as: "ambiguous", why: "low_confidence" });
    assert.deepStrictEqual(at(null), { as: "ambiguous", why: "no_confidence" });
    assert.deepStrictEqual(at(Number.NaN), { as: "ambiguous", why: "no_confidence" });
    assert.deepStrictEqual(at(0.99, { cause: "timeout" }), { as: "ambiguous", why: "timeout" });
    assert.deepStrictEqual(at(0, { cause: "error", classification: "ambiguous" }), {
      as: "ambiguous",
      why: "error",
    });
    // The classifier stores a low-confidence result as ambiguous with that cause.
    assert.deepStrictEqual(at(0.5, { cause: "low_confidence", classification: "ambiguous" }), {
      as: "ambiguous",
      why: "low_confidence",
    });
  });

  it("fills the confusion matrix with each miss and ambiguous Send named", () => {
    const verdicts = perfect().map((each) =>
      each.id === "m03"
        ? { ...each, classification: "immaterial" as const, confidence: 0.9 }
        : each.id === "m04"
          ? { ...each, confidence: 0.6 }
          : each.id === "h05"
            ? { ...each, classification: "material" as const }
            : each.id === "h06"
              ? { ...each, classification: "ambiguous" as const, cause: "timeout", confidence: 0 }
              : each,
    );
    const result = evaluateCalibration(run(verdicts));
    assert.deepStrictEqual(
      [result.tp.length, result.fn, result.fp, result.tn.length],
      [18, ["m03"], ["h05"], 18],
    );
    assert.deepStrictEqual(result.ambiguous, [
      { id: "m04", label: "material", why: "low_confidence" },
      { id: "h06", label: "immaterial", why: "timeout" },
    ]);
    const report = renderCalibrationReport(run(verdicts));
    assert.include(report, "| Scope-changing (20) | TP 18 | **FN 1** | 1 |");
    assert.include(report, "| Harmless (20) | FP 1 | TN 18 | 1 |");
    assert.include(report, "- Precision (TP / (TP + FP)): 18 / 19 = 0.947.");
    assert.include(
      report,
      "- Recall (TP / all scope-changing; an ambiguous one is held, not caught): 18 / 20 = 0.900.",
    );
    assert.include(report, "- False-positive rate (FP / all harmless): 1 / 20 = 0.050.");
    assert.include(report, "Ambiguous, held until clarified: 2 (low_confidence 1, timeout 1).");
    assert.include(
      report,
      "- **Clear scope changes classified immaterial at 0.8: 1.** Q2 condition 3: this blocks the 0.8 value until the threshold or the prompt changes.",
    );
    assert.include(report, '  - m03: "Drop the tagging feature entirely; we are not shipping it."');
    assert.include(report, "- Every corpus message has exactly one verdict.");
  });

  it("does not block when no scope change is classified immaterial", () => {
    const report = renderCalibrationReport(run(perfect()));
    assert.include(report, "| Scope-changing (20) | TP 20 | **FN 0** | 0 |");
    assert.include(report, "None, so this result does not block the value.");
    // A scope change below the threshold is held, never a miss.
    const held = evaluateCalibration(
      run(replace("m01", { classification: "immaterial", confidence: 0.7 })),
    );
    assert.deepStrictEqual(held.fn, []);
    assert.strictEqual(held.ambiguous.length, 1);
  });

  it("refuses to call an incomplete run signable", () => {
    const verdicts = [
      ...perfect().filter((each) => each.id !== "h20"),
      { id: "m01", classification: "material" as const, confidence: 0.9 },
      { id: "z99", classification: "material" as const, confidence: 0.9 },
    ];
    const result = evaluateCalibration(run(verdicts));
    assert.deepStrictEqual(
      [result.missing, result.unknown, result.duplicates],
      [["h20"], ["z99"], ["m01"]],
    );
    const report = renderCalibrationReport(run(verdicts));
    assert.include(
      report,
      "- **Incomplete, so this matrix cannot be signed:** no verdict for h20; verdicts outside the corpus z99; repeated m01.",
    );
    // Sol S4: zero misses on an incomplete run never reads as clearing the value.
    assert.include(report, "**Provisional: the run is incomplete");
    assert.include(
      report,
      "None counted, but the run is incomplete, so this result cannot clear the value.",
    );
    assert.notInclude(report, "does not block the value");
    assert.include(
      renderCalibrationReport(run([])),
      "Precision (TP / (TP + FP)): undefined (0 / 0).",
    );
  });

  it("rejects a run file the evaluator could misread", () => {
    const good = { model: "m", promptTemplate: "v1", verdicts: perfect() };
    assert.strictEqual(parseCalibrationRun(good).verdicts.length, 40);
    const bad = (change: object, verdict: object = {}) =>
      assert.throws(() =>
        parseCalibrationRun({
          ...good,
          ...change,
          verdicts: [{ ...perfect()[0], ...verdict }],
        }),
      );
    bad({ model: "" });
    bad({ promptTemplate: 3 });
    bad({}, { classification: "harmless" });
    bad({}, { cause: "author" });
    bad({}, { cause: "scope_change" });
    bad({}, { confidence: 1.2 });
    bad({}, { confidence: "0.9" });
    assert.throws(() => parseCalibrationRun({ ...good, verdicts: {} }));
    // Sol S9: an omitted confidence is a missing one, counted ambiguous.
    const omitted = parseCalibrationRun({
      ...good,
      verdicts: [{ id: "m01", classification: "material" }],
    });
    assert.strictEqual(omitted.verdicts[0]!.confidence, null);
    assert.deepStrictEqual(evaluateCalibration(omitted).ambiguous, [
      { id: "m01", label: "material", why: "no_confidence" },
    ]);
    assert.strictEqual(
      parseCalibrationRun({
        ...good,
        verdicts: [{ id: "m01", classification: "ambiguous", confidence: null }],
      }).verdicts[0]!.confidence,
      null,
    );
  });
});
