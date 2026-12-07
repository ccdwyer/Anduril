import { assert, describe, it } from "@effect/vitest";

import {
  B1_16_WORDING,
  type B1ReportInput,
  type Evidence,
  GATES,
  Q6_SENTENCE,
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

/** Every gate and drill with records on both harnesses, every drill held twice. */
const full = (): B1ReportInput => ({
  evidence: {
    run: both([undefined]),
    steer: both([undefined]),
    race: both([true, true]),
    end_of_turn: both([true]),
    continuation: both([true]),
    competing_sends: both([true, true]),
    immaterial: both([true, true]),
    abandoned_hold: both([true, true]),
    drain: both([true, true]),
    publication_hold: both([true, true]),
    fence: both([true]),
  },
  sections: ["## Section A", "## Section B"],
});

describe("B1-20 qualification report", () => {
  it("never reads as a B1 pass, even with every gate and drill covered", () => {
    const report = renderB1Report(full());
    assert.include(report, UNSCORED_HEADLINE);
    assert.notMatch(report, /\bB1 (is )?passed\b/);
    for (const gate of GATES)
      assert.include(report, `| ${gate.id} | ${gate.title} | ${gate.target} |`);
    assert.include(
      report,
      "| R6 | Mid-step corrections | 10 of 10 per harness, each incorporated inside the step | race 2 trials, 2 held | race 2 trials, 2 held | unscored evidence, not a pass |",
    );
    // The stale-turn drill cannot run on this build, so the report is never complete.
    assert.include(
      report,
      "- Stale turn: not runnable on this build: it waits on § 7 (an effect request tied to its turn)",
    );
    assert.include(report, "## Section A\n## Section B");
    assert.isBelow(report.indexOf("## Missing or not evaluable"), report.indexOf("## Section A"));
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

  it("flags each gate and drill missing a harness, and drills short of 2 held", () => {
    const { immaterial: _dropped, ...evidence } = full().evidence;
    const report = renderB1Report({
      sections: [],
      evidence: {
        ...evidence,
        steer: trials("claudeAgent", [undefined]),
        continuation: trials("codex", [true]),
        end_of_turn: [],
        drain: [...trials("claudeAgent", [true, false]), ...trials("codex", [true, true])],
      },
    });
    for (const gate of ["R8", "R9", "R10"])
      assert.include(report, `- ${gate}: no records on codex`);
    // R7 also reads the race records, which codex has.
    assert.notInclude(report, "- R7:");
    assert.include(report, "- B1-14: no records on claudeAgent");
    assert.include(
      report,
      "| Drain during active run | 2 trials, 1 held | 2 trials, 2 held | **fewer than 2 held on claudeAgent** |",
    );
    assert.include(
      report,
      "| Immaterial message | none | none | **fewer than 2 held on claudeAgent and codex** |",
    );
    assert.include(report, "- Immaterial message: fewer than 2 held on claudeAgent and codex");
  });

  it("keeps the claim-time fence check apart from the stale-turn drill", () => {
    const report = renderB1Report(full());
    assert.include(
      report,
      "## Claim-time fence check (Fable 17:00 UTC; a separate check, not the stale-turn drill)\n\n- claudeAgent: 1 trial, 1 held; codex: 1 trial, 1 held.",
    );
  });

  it("names the pilot project only as P1, and no local path", () => {
    const report = renderB1Report(full());
    assert.include(report, "## D5 and D3 bounds (pilot project P1)");
    assert.notMatch(report, /\/Users\/|\/private\/|~\//);
  });

  it("counts each trial once in the provenance line, and older records as not recorded", () => {
    const input = full();
    const report = renderB1Report({
      ...input,
      evidence: { ...input.evidence, run: [{ harness: "codex" }, { harness: "codex" }] },
    });
    // 2 runs without a driver; 30 others with one; end_of_turn repeats race and is left out.
    assert.include(report, "- Driver: not recorded (2), `1818bc90fa` (30).");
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
