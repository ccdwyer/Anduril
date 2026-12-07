import { assert, describe, it } from "@effect/vitest";

import {
  B1_16_WORDING,
  type B1ReportInput,
  type Evidence,
  GATES,
  Q6_SENTENCE,
  Q9_SENTENCE,
  renderB1Report,
  UNSCORED_HEADLINE,
} from "./b1Report.ts";
import { driverLine } from "./races.ts";

const trials = (harness: Evidence["harness"], held: Array<boolean | undefined>): Array<Evidence> =>
  held.map((each) => ({
    harness,
    driver: { commit: "1818bc90fa376f70150edab5a0ab96535fb10f6c", uncommitted: false },
    ...(each === undefined ? {} : { held: each }),
  }));
const both = (held: Array<boolean | undefined>) => [
  ...trials("claudeAgent", held),
  ...trials("codex", held),
];

/** Every gate and drill variant with records on both harnesses, each holding as often as needed. */
const full = (): B1ReportInput => ({
  evidence: {
    hang: both([undefined]),
    quiet: both([undefined]),
    steer: both([undefined]),
    race: both([true, true]),
    end_of_turn: both([true]),
    continuation: both([true]),
    competing_sends: both([true, true]),
    immaterial: both([true, true]),
    abandoned_on_time: both([true, true]),
    abandoned_late_sweep: both([true, true, true]),
    drain: both([true, true]),
    publication_held: both([true, true]),
    publication_control: both([true, true]),
    fence: both([true]),
  },
  sections: ["## Section A", "## Section B"],
});

const missingLines = (report: string) =>
  report
    .slice(report.indexOf("## Missing or not evaluable"), report.indexOf("## Section A"))
    .split("\n")
    .filter((line) => line.startsWith("- "));

describe("B1-20 qualification report", () => {
  it("never reads as a B1 pass, even with every gate and drill covered", () => {
    const report = renderB1Report(full());
    assert.include(report, UNSCORED_HEADLINE);
    assert.notMatch(report, /\bB1 (is )?passed\b/);
    for (const gate of GATES)
      assert.include(report, `| ${gate.id} | ${gate.title} | ${gate.target} |`);
    // The stale-turn drill cannot run on this build, so the report is never complete.
    assert.deepStrictEqual(missingLines(report), [
      "- Stale turn: not runnable on this build: it waits on § 7 (an effect request tied to its turn)",
      "- Not-evaluable lines inside each section below also stand; none counts as held.",
    ]);
    assert.include(report, "## Section A\n## Section B");
  });

  it("states B1-16 in Fable's wording with the Q6 sentence", () => {
    const report = renderB1Report(full());
    assert.strictEqual(
      B1_16_WORDING,
      "part one passed; part two not met, accepted by Chris on 2026-12-07",
    );
    assert.include(report, `- B1-16: ${B1_16_WORDING}. ${Q6_SENTENCE}`);
    assert.include(report, `- Q6: ${Q6_SENTENCE}`);
  });

  it("says that author, PM and owner were never separated between real people (Fable Q9)", () => {
    const report = renderB1Report(full());
    assert.strictEqual(
      Q9_SENTENCE,
      "separation of author, PM and owner between real people was not exercised, and everyone with an operate session held every power",
    );
    // Sol S4: said once, by the gates.
    assert.strictEqual(report.split(Q9_SENTENCE).length, 2);
    assert.include(
      report,
      `acted as one principal, \`environment-owner\`; ${Q9_SENTENCE}. Two principals were tested only at the identity lookup`,
    );
  });

  it("needs each source of a gate on each harness (Sol S1, S2, S6)", () => {
    const input = full();
    const report = renderB1Report({
      ...input,
      evidence: {
        ...input.evidence,
        // Hang fixtures only on Claude: R5 is missing there, R4 is not.
        quiet: trials("codex", [undefined]),
        steer: trials("claudeAgent", [undefined]),
        // An ordinary end-of-turn race does not stand in for the same-conversation trial.
        continuation: trials("codex", [true]),
      },
    });
    const missing = missingLines(report);
    assert.include(missing, "- R5: no quiet on claudeAgent records");
    assert.notInclude(missing.join("\n"), "R4:");
    for (const gate of ["R7", "R8", "R9", "R10"])
      assert.include(missing, `- ${gate}: no steer on codex records`);
    assert.include(missing, "- B1-14: no continuation on claudeAgent records");
    assert.include(
      report,
      "| R7 | Lost instructions, duplicate applications, newly authorized stale publications | 0 | steer 1 trial; race 2 trials, 2 held | steer none; race 2 trials, 2 held | **missing: no steer on codex records** |",
    );
  });

  it("counts each drill variant apart against its own threshold (Sol S3)", () => {
    const input = full();
    const report = renderB1Report({
      ...input,
      evidence: {
        ...input.evidence,
        // Two passing controls do not stand in for a held publication.
        publication_held: trials("codex", [true, true]),
        abandoned_late_sweep: both([true, true]),
        drain: [...trials("claudeAgent", [true, false]), ...trials("codex", [true, true])],
      },
    });
    const missing = missingLines(report);
    assert.include(missing, "- Publication under a hold: fewer than 2 held on claudeAgent");
    assert.include(
      missing,
      "- Abandoned hold, late sweep (Fable 06:07 UTC): fewer than 3 held on claudeAgent and codex",
    );
    assert.include(
      report,
      "| Drain during active run | 2 | 2 trials, 1 held | 2 trials, 2 held | **fewer than 2 held on claudeAgent** |",
    );
  });

  it("adds a gate's own count, and lists unreadable record sets (Sol S5, S7, S12)", () => {
    const report = renderB1Report({
      ...full(),
      gateDetail: {
        R6: { claudeAgent: { text: "R6 counted 7 of 10" }, codex: { text: "R6 counted 10 of 10" } },
        // Steer records, but none eligible for R8 on codex: no evidence for the gate.
        R8: {
          claudeAgent: { text: "3 eligible samples" },
          codex: { text: "0 eligible samples", gap: "eligible sample" },
        },
      },
      unreadable: ["steer records (Error: ran a different steer workload)"],
    });
    assert.include(missingLines(report), "- R8: no eligible sample on codex records");
    assert.include(
      report,
      "| steer 1 trial; 3 eligible samples | steer 1 trial; 0 eligible samples | **missing: no eligible sample on codex records** |",
    );
    assert.include(
      report,
      "| race 2 trials, 2 held; R6 counted 7 of 10 | race 2 trials, 2 held; R6 counted 10 of 10 |",
    );
    assert.include(
      missingLines(report),
      "- not evaluable, record set unreadable: steer records (Error: ran a different steer workload)",
    );
  });

  it("keeps the claim-time fence check apart, and names the project only as P1", () => {
    const report = renderB1Report(full());
    assert.include(
      report,
      "## Claim-time fence check (Fable 17:00 UTC; a separate check, not the stale-turn drill)\n\n- claudeAgent: 1 trial, 1 held; codex: 1 trial, 1 held.",
    );
    assert.include(report, "## D5 and D3 bounds (pilot project P1)");
    assert.include(report, "| 30 observations per class | Not required for scoring;");
    assert.notMatch(report, /\/Users\/|\/private\/|~\//);
  });

  it("flags uncommitted, unrecorded and mixed drivers on drill, race and continuation records", () => {
    const clean = renderB1Report(full());
    assert.notInclude(clean, "not clean committed evidence");
    assert.notInclude(clean, "Mixed drivers");

    const input = full();
    const dirty = { commit: "1818bc90fa376f70150edab5a0ab96535fb10f6c", uncommitted: true };
    const other = { commit: "c3ba8729d88eddc3c1e7f9f1dd3da7a0d6893c28", uncommitted: false };
    const report = renderB1Report({
      ...input,
      evidence: {
        ...input.evidence,
        drain: [
          ...trials("claudeAgent", [true, true]),
          { harness: "codex", held: true, driver: dirty },
          { harness: "codex", held: true, driver: dirty },
          { harness: "codex", held: true, driver: null },
        ],
        // Another commit: mixed. One dirty end-of-turn race, also in end_of_turn (Sol S2).
        race: [
          ...both([true]),
          { harness: "claudeAgent", held: true, driver: other },
          { harness: "codex", held: true, driver: dirty },
        ],
        continuation: [...trials("claudeAgent", [true]), { harness: "codex", held: true }],
        end_of_turn: [{ harness: "codex", held: true, driver: dirty }],
      },
    });
    const missing = missingLines(report);
    assert.includeMembers(missing, [
      "- not clean committed evidence: drain on codex, 2 with uncommitted driver changes and 1 with no driver recorded",
      "- not clean committed evidence: continuation on codex, 1 with no driver recorded",
    ]);
    // The trial is flagged once, under race, never under end_of_turn.
    assert.deepStrictEqual(
      missing.filter((line) => /not clean committed evidence: (race|end_of_turn)/.test(line)),
      ["- not clean committed evidence: race on codex, 1 with uncommitted driver changes"],
    );
    assert.include(
      report,
      "- **Mixed drivers:** the trials ran on 2 driver commits. Each is listed above; a scored report names the one build it scores.",
    );
  });

  it("counts each trial once in the provenance line, and older records as not recorded", () => {
    const input = full();
    const report = renderB1Report({
      ...input,
      evidence: { ...input.evidence, hang: [{ harness: "codex" }, { harness: "codex" }] },
    });
    // 2 hang trials without a driver; 42 others with one; end_of_turn repeats race and is left out.
    assert.include(report, "- Driver: not recorded (2), `1818bc90fa` (42).");
    assert.strictEqual(
      driverLine([
        { driver: { commit: "abcdef0123456789", uncommitted: true } },
        {},
        { driver: null },
      ]),
      "- Driver: `abcdef0123` with uncommitted driver changes (1), not recorded (2).",
    );
    assert.strictEqual(driverLine([]), "- Driver: no trials.");
  });
});
