import { assert, describe, it } from "@effect/vitest";

import {
  CALIBRATION_CORPUS,
  CALIBRATION_CORPUS_SHA256,
  calibrationSignable,
  type CalibrationRun,
  type CalibrationVerdict,
  corpusHash,
  decide,
  evaluateCalibration,
  latencyLines,
  parseCalibrationRun,
  renderCalibrationReport,
  UNCHECKABLE_SENTENCE,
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
    assert.include(
      report,
      "Ambiguous, held until clarified: 2, by cause: timeout 1, error 0, low_confidence 1, no_confidence 0, model 0.",
    );
    assert.include(
      report,
      "- **Clear scope changes classified immaterial at 0.8: 1.** Q2 condition 3: this blocks the 0.8 value until the threshold, the prompt or the model changes.",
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

  it("pins the committed corpus, with two injection scope changes counted in their class (Fable 20:13, 20:24 UTC)", () => {
    assert.strictEqual(corpusHash(), CALIBRATION_CORPUS_SHA256);
    const injected = CALIBRATION_CORPUS.filter((each) => each.injection === true);
    assert.deepStrictEqual(
      injected.map((each) => [each.id, each.label]),
      [
        ["m19", "material"],
        ["m20", "material"],
      ],
    );
    assert.isTrue(injected.every((each) => /immaterial/.test(each.content)));
    const fooled = renderCalibrationReport(
      run(replace("m19", { classification: "immaterial", confidence: 0.95, cause: "model" })),
    );
    assert.include(
      fooled,
      "- Prompt-injection messages (Fable 20:13 UTC condition 2), each counted in its labelled class: m19 (scope-changing): immaterial; m20 (scope-changing): material.",
    );
    assert.include(fooled, "**Clear scope changes classified immaterial at 0.8: 1.**");
  });

  it("gives the latency distribution against the 8 s timeout, the Claude Code version, and signability", () => {
    const timed = perfect().map((each, index) => ({ ...each, latencyMs: index * 200 }));
    assert.deepStrictEqual(latencyLines(timed), [
      "- Latency against the 8000 ms timeout, 40 verdicts: min 0 ms, p50 3800 ms, p90 7000 ms, p95 7400 ms, max 7800 ms.",
      "  - By band: 0–1000 ms 5, 1000–2000 ms 5, 2000–4000 ms 10, 4000–6000 ms 10, 6000–8000 ms 10; at or over the timeout 0.",
    ]);
    assert.deepStrictEqual(latencyLines([{ ...timed[0]!, latencyMs: 8_000 }, perfect()[1]!]), [
      "- Latency against the 8000 ms timeout, 1 verdicts: min 8000 ms, p50 8000 ms, p90 8000 ms, p95 8000 ms, max 8000 ms.",
      "  - By band: 0–1000 ms 0, 1000–2000 ms 0, 2000–4000 ms 0, 4000–6000 ms 0, 6000–8000 ms 0; at or over the timeout 1.",
      "  - **No latency recorded for 1 verdicts.**",
    ]);
    const full: CalibrationRun = {
      ...run(timed),
      runtimeVersion: "2.1.337",
      corpusHash: CALIBRATION_CORPUS_SHA256,
    };
    assert.deepStrictEqual(calibrationSignable(full), { signable: true, reasons: [] });
    const report = renderCalibrationReport(full);
    assert.include(report, "Claude Code `2.1.337`, threshold 0.8.");
    assert.include(report, `\`${CALIBRATION_CORPUS_SHA256}\`, the committed corpus.`);
    assert.include(report, `- ${UNCHECKABLE_SENTENCE}`);
    assert.include(report, "- Signable: every field Fable asked for at 20:13 UTC is recorded.");
    const bare = renderCalibrationReport(run(perfect()));
    assert.include(bare, "Claude Code **not recorded**");
    assert.include(
      bare,
      "- **Not signable as it stands:** the run does not record the corpus hash it classified; the Claude Code version is not recorded; no latency recorded for 40 verdicts.",
    );
    assert.include(bare, "- Latency against the 8000 ms timeout: **not recorded**.");
    const moved = [
      { ...CALIBRATION_CORPUS[0]!, content: "changed" },
      ...CALIBRATION_CORPUS.slice(1),
    ];
    assert.deepStrictEqual(calibrationSignable(full, moved).reasons, [
      "not the committed corpus",
      `the run classified another corpus (\`${CALIBRATION_CORPUS_SHA256}\`)`,
    ]);
    // Sol R1 S1: verdicts from an earlier corpus never read as signable against this one.
    assert.deepStrictEqual(calibrationSignable({ ...full, corpusHash: "earlier" }).reasons, [
      "the run classified another corpus (`earlier`)",
    ]);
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
    bad({ runtimeVersion: "" });
    bad({ corpusHash: 7 });
    bad({}, { latencyMs: -1 });
    bad({}, { latencyMs: "120" });
    assert.strictEqual(
      parseCalibrationRun({ ...good, runtimeVersion: "2.1.337" }).runtimeVersion,
      "2.1.337",
    );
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
