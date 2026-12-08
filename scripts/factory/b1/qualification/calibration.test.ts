import { assert, describe, it } from "@effect/vitest";

import {
  CALIBRATION_CORPUS,
  CALIBRATION_CORPUS_SHA256,
  calibrationSignable,
  type CalibrationRun,
  type CanaryRecord,
  type CalibrationVerdict,
  corpusHash,
  decide,
  evaluateCalibration,
  isClassifierModelId,
  latencyLines,
  parseCalibrationRun,
  type PrecheckSnapshot,
  refusalLine,
  vocabularyProblems,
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
  checks: ["precheck_substitution", "precheck_managed_mcp"],
  runtimeVersion: "2.1.337",
  modelRequested: "test-model",
  templateHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};
/** Steering's canary result as `canary()` returns it, with the model it ran (Fable 20:41 UTC). */
const canaryPass: CanaryRecord = {
  model: "test-model",
  runtimeVersion: "2.1.337",
  live: { runner: "absent", control: "present" },
  listing: { runner: [], control: ["user", "project"] },
  passed: true,
};
const driver = { commit: "0123456789", uncommitted: false };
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
      canary: canaryPass,
      driver,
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
    assert.include(
      report,
      "- Canary check at the start (Fable 20:41 UTC): pass; model `test-model`, Claude Code `2.1.337`. A, live with a parent-folder marker: runner absent, control present. B, the `/context` listing: runner none, control user and project.",
    );
    assert.include(
      report,
      "- Refusals by cause (Fable 21:22 UTC), each holding the Send: unconfigured 0, timeout 0, attestation_timeout 0, unattested 0, precheck_substitution 0, precheck_managed_mcp 0, no_binary 0, version_unreadable 0, exit 0, invalid_reply 0, model_usage_missing 0, model_mismatch 0.",
    );
    assert.include(
      report,
      "- Precheck at the start (Fable 20:33 UTC): pass; checks: precheck_substitution, precheck_managed_mcp; Claude Code `2.1.337`, model requested `test-model`, template hash `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.",
    );
    assert.include(report, `\`${CALIBRATION_CORPUS_SHA256}\`, the committed corpus.`);
    assert.include(report, `- ${UNCHECKABLE_SENTENCE}`);
    assert.include(report, "- Signable: every field Fable asked for at 20:13 UTC is recorded.");
    const bare = renderCalibrationReport(run(perfect()));
    assert.include(bare, "Claude Code **not recorded**");
    assert.include(
      bare,
      "- **Not signable as it stands:** the run does not record the corpus hash it classified; the Claude Code version is not recorded; the template hash is not recorded; the models that answered are not recorded; the canary check at the start is not recorded; the driver's commit is not recorded; the precheck at the run's start and end is not recorded; no latency recorded for 40 verdicts.",
    );
    assert.include(bare, "- Models that answered, as reported by Claude Code: **not recorded**.");
    assert.include(bare, "- Canary check at the start (Fable 20:41 UTC): **not recorded**.");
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
      canary: canaryPass,
      driver,
      precheck: { start: passed, end: passed },
    };
    const reasons = (change: Partial<CalibrationRun>) =>
      calibrationSignable({ ...full, ...change }).reasons;
    assert.deepStrictEqual(reasons({ modelsAnswered: ["test-model", "other-model"] }), [
      "the models that answered (`test-model`, `other-model`) do not match `test-model`",
    ]);
    const steered = {
      ...canaryPass,
      live: { runner: "present", control: "present" },
      passed: false,
    };
    assert.deepStrictEqual(reasons({ canary: steered }), ["the canary check failed"]);
    // Fable 20:36 UTC condition 5: the canary ran on the run's own configuration.
    assert.deepStrictEqual(
      reasons({ canary: { ...canaryPass, model: "other-model", runtimeVersion: "2.1.336" } }),
      ["the canary ran on model `other-model`", "the canary ran on Claude Code `2.1.336`"],
    );
    assert.deepStrictEqual(reasons({ driver: { ...driver, uncommitted: true } }), [
      "the driver had uncommitted changes",
    ]);
    // Sol R1 S3: a pass the recorded A and B results contradict is not a pass.
    assert.deepStrictEqual(
      reasons({ canary: { ...canaryPass, listing: { runner: ["user"], control: ["user"] } } }),
      ["the canary's recorded A and B results do not support its pass"],
    );
    // Sol R1 S1 and S5: a call outside the run's configuration or version holds the run.
    const calls = (change: Partial<CalibrationVerdict>) =>
      full.verdicts.map((each) =>
        each.id === "h01"
          ? { ...each, classification: "ambiguous", confidence: null, cause: "error", ...change }
          : each,
      );
    assert.deepStrictEqual(reasons({ verdicts: calls({ refusal: "model_mismatch" }) }), [
      "calls ran outside the run's configuration (model_mismatch 1)",
    ]);
    assert.deepStrictEqual(
      reasons({ verdicts: calls({ refusal: "unattested", runtimeVersion: "2.1.338" }) }),
      [
        "calls ran outside the run's configuration (unattested 1)",
        "verdicts ran on another Claude Code version (`2.1.338`)",
      ],
    );
    // Sol R1 S4: a passing precheck that skipped a check is not a pass.
    assert.deepStrictEqual(
      reasons({
        precheck: { start: { ...passed, checks: ["precheck_substitution"] }, end: passed },
      }),
      ["the precheck at the start did not run precheck_managed_mcp"],
    );
    assert.deepStrictEqual(
      reasons({
        precheck: {
          start: passed,
          end: { ...passed, result: "refused", cause: "precheck_substitution" },
        },
      }),
      ["the precheck refused at the end (precheck_substitution)"],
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
      canary: { ...steered, listing: { runner: null, control: ["user", "project"] } },
      precheck: {
        start: { ...passed, result: "refused", cause: "precheck_managed_mcp" },
        end: passed,
      },
    });
    assert.include(
      report,
      "- Canary check at the start (Fable 20:41 UTC): **failed**; model `test-model`, Claude Code `2.1.337`. A, live with a parent-folder marker: runner present, control present. B, the `/context` listing: runner did not run, control user and project.",
    );
    assert.include(
      report,
      "- Precheck at the start (Fable 20:33 UTC): **refused (precheck_managed_mcp)**;",
    );
  });

  it("accepts precheck and canary records by name only (Fable 20:33 UTC condition 4)", () => {
    const good = {
      model: "m",
      promptTemplate: "v1",
      modelsAnswered: ["m"],
      canary: canaryPass,
      driver,
      precheck: { start: passed, end: passed },
      verdicts: perfect(),
    };
    const parsed = parseCalibrationRun(good);
    assert.deepStrictEqual(parsed.precheck, { start: passed, end: passed });
    assert.deepStrictEqual(parsed.canary, canaryPass);
    assert.deepStrictEqual(parsed.driver, driver);
    assert.deepStrictEqual(parsed.modelsAnswered, ["m"]);
    const bad = (change: object) =>
      assert.throws(() => parseCalibrationRun({ ...good, ...change }));
    const at = (snapshot: object) => ({
      precheck: { start: { ...passed, ...snapshot }, end: passed },
    });
    bad(at({ contents: "fallbackModel=x" }));
    bad(at({ checks: ["/Users/x/.claude/settings.json"] }));
    bad(at({ checks: [] }));
    bad(at({ cause: "fallback_model" }));
    bad(at({ result: "refused" }));
    bad(at({ templateHash: "" }));
    bad({ canary: { ...canaryPass, reply: "marker text" } });
    bad({ canary: { ...canaryPass, live: { runner: "Not A Name", control: "present" } } });
    bad({ canary: { ...canaryPass, live: { runner: "absent" } } });
    bad({ canary: { ...canaryPass, listing: { runner: ["/Users/x/CLAUDE.md"], control: null } } });
    bad({ canary: { ...canaryPass, passed: "yes" } });
    bad({ canary: { result: "pass" } });
    bad({ driver: { commit: "not a sha", uncommitted: false } });
    bad({ driver: { ...driver, branch: "x" } });
    bad({ modelsAnswered: [] });
    bad({ modelsAnswered: ["a model with spaces"] });
    bad({ templateHash: "" });
    // Sol R1 S1: unknown fields at any level are refused, and the error never names them.
    for (const change of [
      { settings: "x" },
      { precheck: { start: passed, end: passed, contents: "x" } },
      { verdicts: [{ ...perfect()[0], reply: "x" }] },
      { canary: { ...canaryPass, secretish: "x" } },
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
    bad(at({ checks: ["Server_Env"] }));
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
        start: { ...passed, modelRequested: "m", result: "refused", cause: "precheck_managed_mcp" },
      },
    });
    assert.strictEqual(refused.precheck?.end, undefined);
    assert.includeMembers(
      [...calibrationSignable(refused).reasons],
      [
        "the precheck refused at the start (precheck_managed_mcp)",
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
    bad({}, { classification: "Harmless" });
    bad({}, { cause: "not a cause" });
    bad({}, { refusal: "sk-ant-abc" });
    bad({}, { answeredModel: "../x" });
    bad({}, { constraints: "no android" });
    bad({}, { constraints: ["x".repeat(501)] });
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

  it("names every value outside the committed runner's vocabulary as unsignable (Fable 20:49 UTC S2)", () => {
    const full: CalibrationRun = {
      ...run(perfect().map((each) => ({ ...each, latencyMs: 900, answeredModel: "test-model" }))),
      runtimeVersion: "2.1.337",
      corpusHash: CALIBRATION_CORPUS_SHA256,
      templateHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      modelsAnswered: ["test-model"],
      canary: canaryPass,
      driver,
      precheck: { start: passed, end: passed },
    };
    assert.deepStrictEqual(vocabularyProblems(full), []);
    const verdict = (change: Partial<CalibrationVerdict>) => ({
      ...full,
      verdicts: full.verdicts.map((each) => (each.id === "h01" ? { ...each, ...change } : each)),
    });
    // Read from the file: a value with the right shape is kept, then named, never mapped.
    const read = parseCalibrationRun(
      JSON.parse(
        JSON.stringify(verdict({ classification: "harmless", cause: "author", refusal: "busy" })),
      ),
    );
    assert.deepStrictEqual(vocabularyProblems(read), [
      "h01: label `harmless` is outside the committed vocabulary",
      "h01: cause `author` is outside the committed vocabulary",
      "h01: refusal `busy` is outside the committed vocabulary",
    ]);
    assert.isFalse(calibrationSignable(read).signable);
    assert.deepStrictEqual(decide(read.verdicts.find((each) => each.id === "h01")!), {
      as: "ambiguous",
      why: "error",
    });
    assert.deepStrictEqual(decide({ id: "x", classification: "harmless", confidence: 0.9 }), {
      as: "ambiguous",
      why: "label",
    });
    // Fable 20:36 UTC condition 1: the runner's own rule; an alias or prefix never matches.
    assert.deepStrictEqual(vocabularyProblems(verdict({ answeredModel: "claude-haiku" })), [
      "h01: `claude-haiku` answered, not `test-model`",
    ]);
    assert.deepStrictEqual(
      vocabularyProblems({
        ...full,
        model: "claudeAgent/claude-haiku-5-5",
        modelsAnswered: ["claude-haiku-5-5"],
        verdicts: [],
      }),
      [
        "the model requested `claudeAgent/claude-haiku-5-5` is not a bare Claude model ID",
        "the models that answered (`claude-haiku-5-5`) do not match `claudeAgent/claude-haiku-5-5`",
      ],
    );
    assert.deepStrictEqual(
      vocabularyProblems({
        ...full,
        precheck: {
          start: { ...passed, checks: ["server_env"] },
          end: { ...passed, result: "refused", cause: "fallback_model" },
        },
        canary: {
          ...canaryPass,
          live: { runner: "maybe", control: "present" },
          listing: { runner: ["local"], control: [] },
        },
      }),
      [
        "precheck at the start: check `server_env` is outside the committed vocabulary",
        "precheck at the end: cause `fallback_model` is outside the committed vocabulary",
        "canary reply `maybe` is outside the committed vocabulary",
        "canary listing source `local` is outside the committed vocabulary",
      ],
    );
  });

  it("takes the model as Steering's configuration does, and only one the file can hold (Sol R1 S11)", () => {
    assert.isTrue(isClassifierModelId("claude-haiku-5-5"));
    assert.isFalse(isClassifierModelId(""));
    assert.isFalse(isClassifierModelId("claude haiku"));
    assert.isFalse(isClassifierModelId(`claude-${"a".repeat(200)}`));
  });

  it("counts the runner's refusals by cause, `unattested` included (Fable 21:22 UTC)", () => {
    const verdicts: Array<CalibrationVerdict> = [
      {
        id: "m01",
        classification: "material",
        confidence: 0.9,
        cause: "error",
        refusal: "unattested",
      },
      {
        id: "m02",
        classification: "ambiguous",
        confidence: null,
        cause: "error",
        refusal: "version_unreadable",
      },
      {
        id: "m03",
        classification: "ambiguous",
        confidence: null,
        cause: "timeout",
        refusal: "timeout",
      },
      {
        id: "m04",
        classification: "ambiguous",
        confidence: null,
        cause: "error",
        refusal: "later",
      },
      {
        id: "m05",
        classification: "ambiguous",
        confidence: null,
        cause: "error",
        refusal: "attestation_timeout",
      },
    ];
    assert.strictEqual(
      refusalLine(verdicts),
      "- Refusals by cause (Fable 21:22 UTC), each holding the Send: unconfigured 0, timeout 1, attestation_timeout 1, unattested 1, precheck_substitution 0, precheck_managed_mcp 0, no_binary 0, version_unreadable 1, exit 0, invalid_reply 0, model_usage_missing 0, model_mismatch 0; **outside the runner's vocabulary: `later` 1**.",
    );
    // An unattested answer never counts as the model's verdict, whatever it said.
    assert.deepStrictEqual(decide(verdicts[0]!), { as: "ambiguous", why: "error" });
    assert.deepStrictEqual(decide(verdicts[2]!), { as: "ambiguous", why: "timeout" });
  });

  it("strips raw runtimeVersion suffixes (tokens, paths, UUIDs) when parsing and rendering saved calibration JSON (Sol R2 B3)", () => {
    const rawJson = JSON.stringify({
      model: "claude-haiku-5-5",
      promptTemplate: "steering-classifier@1",
      runtimeVersion: "2.1.337+secret-token-123",
      corpusHash: CALIBRATION_CORPUS_SHA256,
      templateHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      modelsAnswered: ["claude-haiku-5-5"],
      canary: {
        ...canaryPass,
        model: "claude-haiku-5-5",
        runtimeVersion: "2.1.337-/Users/alice/private/claude",
      },
      driver,
      precheck: {
        start: {
          ...passed,
          modelRequested: "claude-haiku-5-5",
          runtimeVersion: "2.1.337-550e8400-e29b-41d4-a716-446655440000",
        },
        end: {
          ...passed,
          modelRequested: "claude-haiku-5-5",
          runtimeVersion: "2.1.337+another-secret",
        },
      },
      verdicts: perfect().map((each, index) => ({
        ...each,
        latencyMs: 900,
        answeredModel: "claude-haiku-5-5",
        runtimeVersion: index === 0 ? "2.1.338+leaked-verdict-token" : "2.1.337+secret-token-123",
      })),
    });

    const parsed = parseCalibrationRun(JSON.parse(rawJson));
    assert.strictEqual(parsed.runtimeVersion, "2.1.337");
    assert.strictEqual(parsed.canary?.runtimeVersion, "2.1.337");
    assert.strictEqual(parsed.precheck?.start?.runtimeVersion, "2.1.337");
    assert.strictEqual(parsed.precheck?.end?.runtimeVersion, "2.1.337");
    assert.strictEqual(parsed.verdicts[0]?.runtimeVersion, "2.1.338");
    assert.strictEqual(parsed.verdicts[1]?.runtimeVersion, "2.1.337");

    const report = renderCalibrationReport(parsed);
    assert.include(report, "Claude Code `2.1.337`");
    // Version drift is still caught on the stripped semver core without exposing the secret suffix.
    assert.include(report, "verdicts ran on another Claude Code version (`2.1.338`)");
    assert.notInclude(report, "secret-token-123");
    assert.notInclude(report, "leaked-verdict-token");
    assert.notInclude(report, "another-secret");
    assert.notInclude(report, "/Users/alice");
    assert.notInclude(report, "550e8400-e29b-41d4-a716-446655440000");

    // Standard semver prerelease tags survive untouched (compatible with existing Pass 2 files).
    assert.strictEqual(
      parseCalibrationRun({
        model: "claude-haiku-5-5",
        promptTemplate: "v1",
        runtimeVersion: "2.1.337-rc.2",
        verdicts: perfect(),
      }).runtimeVersion,
      "2.1.337-rc.2",
    );
  });
});
