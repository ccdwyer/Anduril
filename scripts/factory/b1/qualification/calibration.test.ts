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
  type PrecheckSnapshot,
  PRECHECK_SENTENCE,
  renderCalibrationReport,
  RUNNER_SENTENCE,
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
const passed: PrecheckSnapshot = {
  result: "pass",
  sources: ["server_env", "user_settings", "managed_settings"],
  runtimeVersion: "2.1.337",
  modelRequested: "test-model",
  templateHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};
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
      templateHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      modelsAnswered: ["test-model"],
      canary: { result: "pass" },
      precheck: { start: passed, end: passed },
    };
    assert.deepStrictEqual(calibrationSignable(full), { signable: true, reasons: [] });
    const report = renderCalibrationReport(full);
    assert.include(
      report,
      "- Model requested `test-model`, prompt template `v1` (hash `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`), Claude Code `2.1.337`, threshold 0.8.",
    );
    assert.include(report, "- Models that answered, as reported by Claude Code: `test-model`.");
    assert.include(report, `- ${RUNNER_SENTENCE}`);
    assert.include(report, `- ${PRECHECK_SENTENCE}`);
    assert.include(report, "- Canary check at the start (Fable 20:36 UTC): pass.");
    assert.include(
      report,
      "- Precheck at the start (Fable 20:33 UTC): pass; sources checked: server_env, user_settings, managed_settings; Claude Code `2.1.337`, model requested `test-model`, template hash `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.",
    );
    assert.include(report, `\`${CALIBRATION_CORPUS_SHA256}\`, the committed corpus.`);
    assert.include(report, `- ${UNCHECKABLE_SENTENCE}`);
    assert.include(report, "- Signable: every field Fable asked for at 20:13 UTC is recorded.");
    const bare = renderCalibrationReport(run(perfect()));
    assert.include(bare, "Claude Code **not recorded**");
    assert.include(
      bare,
      "- **Not signable as it stands:** the run does not record the corpus hash it classified; the Claude Code version is not recorded; the template hash is not recorded; the models that answered are not recorded; the canary check at the start is not recorded; the precheck at the run's start and end is not recorded; no latency recorded for 40 verdicts.",
    );
    assert.include(bare, "- Models that answered, as reported by Claude Code: **not recorded**.");
    assert.include(bare, "- Canary check at the start (Fable 20:36 UTC): **not recorded**.");
    assert.include(bare, "- Precheck at the start and end (Fable 20:33 UTC): **not recorded**.");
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

  it("holds a run whose answering model, canary check or precheck does not clear (Fable 20:33, 20:36 UTC)", () => {
    const full: CalibrationRun = {
      ...run(perfect().map((each) => ({ ...each, latencyMs: 900 }))),
      runtimeVersion: "2.1.337",
      corpusHash: CALIBRATION_CORPUS_SHA256,
      templateHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      modelsAnswered: ["test-model"],
      canary: { result: "pass" },
      precheck: { start: passed, end: passed },
    };
    const reasons = (change: Partial<CalibrationRun>) =>
      calibrationSignable({ ...full, ...change }).reasons;
    assert.deepStrictEqual(reasons({ modelsAnswered: ["test-model", "other-model"] }), [
      "a model other than the one requested answered (`test-model`, `other-model`)",
    ]);
    assert.deepStrictEqual(reasons({ canary: { result: "failed", cause: "marker_followed" } }), [
      "the canary check failed (marker_followed)",
    ]);
    assert.deepStrictEqual(
      reasons({
        precheck: { start: passed, end: { ...passed, result: "refused", cause: "fallback_model" } },
      }),
      ["the precheck refused at the end (fallback_model)"],
    );
    assert.deepStrictEqual(
      reasons({
        precheck: {
          start: {
            ...passed,
            templateHash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            runtimeVersion: "2.1.336",
          },
          end: passed,
        },
      }),
      [
        "the precheck at the start ran on another configuration (Claude Code `2.1.336`, template hash `bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`)",
      ],
    );
    const report = renderCalibrationReport({
      ...full,
      canary: { result: "failed", cause: "marker_followed" },
      precheck: { start: { ...passed, result: "refused", cause: "fallback_model" }, end: passed },
    });
    assert.include(
      report,
      "- Canary check at the start (Fable 20:36 UTC): **failed (marker_followed)**.",
    );
    assert.include(
      report,
      "- Precheck at the start (Fable 20:33 UTC): **refused (fallback_model)**;",
    );
  });

  it("accepts precheck and canary records by name only (Fable 20:33 UTC condition 4)", () => {
    const good = {
      model: "m",
      promptTemplate: "v1",
      modelsAnswered: ["m"],
      canary: { result: "pass" },
      precheck: { start: passed, end: passed },
      verdicts: perfect(),
    };
    const parsed = parseCalibrationRun(good);
    assert.deepStrictEqual(parsed.precheck, { start: passed, end: passed });
    assert.deepStrictEqual(parsed.canary, { result: "pass" });
    assert.deepStrictEqual(parsed.modelsAnswered, ["m"]);
    const bad = (change: object) =>
      assert.throws(() => parseCalibrationRun({ ...good, ...change }));
    const at = (snapshot: object) => ({
      precheck: { start: { ...passed, ...snapshot }, end: passed },
    });
    bad(at({ contents: "fallbackModel=x" }));
    bad(at({ sources: ["/Users/x/.claude/settings.json"] }));
    bad(at({ sources: [] }));
    bad(at({ cause: "fallback_model" }));
    bad(at({ result: "refused" }));
    bad(at({ templateHash: "" }));
    bad({ canary: { result: "pass", reply: "marker text" } });
    // Sol R3 S8: a failed canary with no cause is read, and holds the run.
    const noCause = parseCalibrationRun({ ...good, canary: { result: "failed" } });
    assert.include(calibrationSignable(noCause).reasons, "the canary check failed");
    assert.include(
      renderCalibrationReport(noCause),
      "- Canary check at the start (Fable 20:36 UTC): **failed**.",
    );
    bad({ canary: { result: "failed", cause: "Not A Name" } });
    bad({ canary: { result: "pass", cause: "x" } });
    bad({ modelsAnswered: [] });
    bad({ modelsAnswered: ["a model with spaces"] });
    bad({ templateHash: "" });
    // Sol R1 S1: unknown fields at any level are refused, and the error never names them.
    for (const change of [
      { settings: "x" },
      { precheck: { start: passed, end: passed, contents: "x" } },
      { verdicts: [{ ...perfect()[0], reply: "x" }] },
      { canary: { result: "pass", secretish: "x" } },
    ])
      assert.throws(
        () => parseCalibrationRun({ ...good, ...change }),
        /has fields outside the verdicts format$/,
      );
    assert.throws(
      () => parseCalibrationRun({ ...good, precheck: { start: { ...passed, leaked: 1 } } }),
      /^invalid calibration run: precheck\.start has fields outside the verdicts format$/,
    );
    // Sol R1 S2: configuration fields have narrow shapes, so no path or text fits.
    bad({ templateHash: "/Users/x/template.md" });
    bad(at({ templateHash: "/Users/x/template.md" }));
    bad(at({ runtimeVersion: "2.1.337\nmore" }));
    bad(at({ modelRequested: "/Users/x" }));
    // Sol R2 S2 and S6.
    bad({ model: "../settings.json" });
    bad({ modelsAnswered: ["a/../b"] });
    bad({ templateHash: "tpl-1" });
    bad({ corpusHash: "earlier" });
    bad({ precheck: [] });
    bad(at({ sources: ["Server_Env"] }));
    bad(at({ result: "refused", cause: "sk-ant-abc" }));
    bad({ runtimeVersion: "latest" });
    bad({ model: "claude haiku" });
    assert.strictEqual(
      parseCalibrationRun({ ...good, model: "claudeAgent/claude-haiku-5-5" }).model,
      "claudeAgent/claude-haiku-5-5",
    );
    // Sol R1 S3: a run refused at its start, with no end, is read and held, with the cause kept.
    const refused = parseCalibrationRun({
      ...good,
      precheck: {
        start: { ...passed, modelRequested: "m", result: "refused", cause: "fallback_model" },
      },
    });
    assert.strictEqual(refused.precheck?.end, undefined);
    assert.includeMembers(
      [...calibrationSignable(refused).reasons],
      [
        "the precheck refused at the start (fallback_model)",
        "the precheck at the end is not recorded",
      ],
    );
    assert.include(
      renderCalibrationReport(refused),
      "- Precheck at the end (Fable 20:33 UTC): **not recorded**.",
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
