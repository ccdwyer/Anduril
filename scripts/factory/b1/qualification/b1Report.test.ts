import { assert, describe, it } from "@effect/vitest";

import {
  B1_16_WORDING,
  type B1ReportInput,
  EVIDENCE_KINDS,
  type Evidence,
  GATES,
  Q6_SENTENCE,
  Q9_SENTENCE,
  renderB1Report,
  UNSCORED_HEADLINE,
} from "./b1Report.ts";
import type { AbandonedTrialRecord } from "./abandoned.ts";
import {
  CALIBRATION_CORPUS,
  CALIBRATION_CORPUS_SHA256,
  type CalibrationRun,
  type PrecheckSnapshot,
  RUNNER_SENTENCE,
  parseCalibrationRun,
} from "./calibration.ts";
import type { DrainTrialRecord } from "./drain.ts";
import type { CompetingTrialRecord } from "./drills.ts";
import type { ImmaterialTrialRecord } from "./immaterial.ts";
import type { FenceCheckRecord, PublicationHoldRecord } from "./publication.ts";
import { driverLine, type RaceTrialRecord } from "./races.ts";
import type { TrialRecord } from "./report.ts";
import type { SteerTrialRecord } from "./steering.ts";
import type { StopTrialRecord } from "./stopTrials.ts";

/** Compiles only when the record type declares `driver` (Sol R1 S1). */
const declaresDriver = <T>(_: "driver" extends keyof T ? true : false): void => undefined;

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
/** A complete, signable calibration run: every message as labelled, timed and versioned. */
const passed: PrecheckSnapshot = {
  result: "pass",
  checks: ["precheck_substitution", "precheck_managed_mcp"],
  runtimeVersion: "2.1.337",
  modelRequested: "claude-haiku-5-5",
  templateHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};
const calibrated = (): CalibrationRun => ({
  model: "claude-haiku-5-5",
  promptTemplate: "steering-classifier@1",
  runtimeVersion: "2.1.337",
  corpusHash: CALIBRATION_CORPUS_SHA256,
  templateHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  modelsAnswered: ["claude-haiku-5-5"],
  canary: {
    model: "claude-haiku-5-5",
    runtimeVersion: "2.1.337",
    live: { runner: "absent", control: "present" },
    listing: { runner: [], control: ["user", "project"] },
    passed: true,
  },
  driver: { commit: "0123456789", uncommitted: false },
  precheck: { start: passed, end: passed },
  verdicts: CALIBRATION_CORPUS.map((each) => ({
    id: each.id,
    classification: each.label,
    confidence: 0.95,
    cause: "model",
    latencyMs: 1_500,
  })),
});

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
    drain: both([true, true]).map((each) => ({ ...each, drainTrigger: "done" as const })),
    publication_held: both([true, true]),
    publication_control: both([true, true]),
    fence: both([true]),
    stale_turn: both([true, true]),
    stale_turn_control: both([true]),
  },
  calibration: calibrated(),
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
    // Even with every source covered, the report lists only the standing not-evaluable line.
    assert.deepStrictEqual(missingLines(report), [
      "- none",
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
    assert.include(
      report,
      "| D5 `test_run` | 340 / 510 s; approved 17:09 UTC, in force under register § 12 (signed by Fable on 2026-12-08 at 01:57 UTC) |",
    );
    assert.notInclude(report, "in force when Fable signs");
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

  it("reads its driver from every record type b1-report loads (a type check)", () => {
    // driver.ts names every record set in b1-report (`satisfies Record<EvidenceKind, …>`), and
    // maps each record's own `driver`; a record type without the field would read as unrecorded.
    declaresDriver<TrialRecord>(true);
    declaresDriver<SteerTrialRecord>(true);
    declaresDriver<StopTrialRecord>(true);
    declaresDriver<RaceTrialRecord>(true);
    declaresDriver<CompetingTrialRecord>(true);
    declaresDriver<AbandonedTrialRecord>(true);
    declaresDriver<DrainTrialRecord>(true);
    declaresDriver<PublicationHoldRecord>(true);
    declaresDriver<ImmaterialTrialRecord>(true);
    declaresDriver<FenceCheckRecord>(true);
    // @ts-expect-error a type without `driver` is refused.
    declaresDriver<{ readonly harness: string }>(true);
  });

  it("reads the driver of every record set: a clean run on one commit flags nothing", () => {
    const clean = Object.fromEntries(
      EVIDENCE_KINDS.map((kind) => [kind, both([true, true, true])]),
    ) as B1ReportInput["evidence"];
    const report = renderB1Report({ ...full(), evidence: clean });
    assert.notInclude(report, "not clean committed evidence");
    assert.notInclude(report, "Mixed drivers");
    // 16 record sets with 6 trials each; end_of_turn repeats race and is counted once.
    assert.include(report, "- Driver: `1818bc90fa` (96).");
    // Each set is read: one dirty trial in any of them is flagged under that set.
    for (const kind of EVIDENCE_KINDS.filter((each) => each !== "end_of_turn")) {
      const dirty = renderB1Report({
        ...full(),
        evidence: {
          ...clean,
          [kind]: [
            ...trials("claudeAgent", [true]),
            {
              harness: "codex",
              held: true,
              driver: { commit: "1818bc90fa376f70150edab5a0ab96535fb10f6c", uncommitted: true },
            },
          ],
        },
      });
      assert.include(
        missingLines(dirty),
        `- not clean committed evidence: ${kind} on codex, 1 with uncommitted driver changes`,
      );
    }
  });

  it("states where the drain trials' new-turn Sends stood at the lift (Fable 19:30 UTC)", () => {
    const shaped = (
      harness: Evidence["harness"],
      shapes: Array<NonNullable<Evidence["liftShape"]> | null>,
    ): Array<Evidence> =>
      shapes.map((liftShape) => ({
        ...trials(harness, [true])[0]!,
        liftShape,
        drainTrigger: "done" as const,
      }));
    const report = renderB1Report({
      ...full(),
      evidence: {
        ...full().evidence,
        drain: [
          ...shaped("claudeAgent", ["received", "joined"]),
          ...shaped("codex", ["joined", "step_ended", null]),
        ],
      },
    });
    assert.include(
      report,
      "- Drain at the lift, claudeAgent (Fable 19:30 UTC): still received 1, joined a continuation 1, found the step ended 0, other recorded state 0.\n",
    );
    assert.include(
      report,
      "- Drain at the lift, codex (Fable 19:30 UTC): still received 0, joined a continuation 1, found the step ended 1, other recorded state 0. No lift recorded: 1 trial. No trial left both new-turn Sends received at the lift; at a lift, live trials reached only: joined a continuation, found the step ended.",
    );
    // Fable 20:25 UTC condition 3: where the received shape's evidence lies, said once.
    assert.include(
      report,
      "- The `received`-at-lift shape is covered by Steering's unit test and the accepted unscored trials `drill-drain-766c3f0f` and `drill-drain-badb9ae8`, not by the scored trials (Fable 20:25 UTC).",
    );
    // Fable 22:52 UTC: part 2 per harness apart from the pass, the unit test cited, and an
    // ambiguous hold not kept listed for Fable.
    const part2 = renderB1Report({
      ...full(),
      evidence: {
        ...full().evidence,
        drain: [
          {
            ...shaped("codex", ["joined"])[0]!,
            trialId: "drill-drain-a",
            drainPart2: { evaluated: false, why: "the lift did not finish (lift false)" },
          },
          {
            ...shaped("codex", ["joined"])[0]!,
            trialId: "drill-drain-b",
            drainPart2: { evaluated: true, ok: false, why: "t-hold **not kept**" },
          },
        ],
      },
    });
    assert.include(
      part2,
      "- Drain part 2, codex (Fable 22:52 UTC; never counted as a pass): evaluated in 1 of 2 trials, held in 0; not evaluable in 1 (drill-drain-a: the lift did not finish (lift false)).",
    );
    assert.include(
      part2,
      "- Drain part 2 did not hold in trial drill-drain-b (codex): a Send held after an ambiguous verdict was not kept through drain, freeze and lift (t-hold **not kept**) (Fable 22:52 UTC § 4)",
    );
    assert.include(report, "SteeringDrainHoldPersistence.test.ts");
    // No drain records: no line, the drill row already says so.
    const none = renderB1Report({ ...full(), evidence: { ...full().evidence, drain: [] } });
    assert.notInclude(none, "Drain at the lift");
    assert.include(none, "received`-at-lift shape is covered");
  });

  it("states each drain trial's trigger, and lists any not on the scored `done` (Fable 20:25 UTC)", () => {
    const report = renderB1Report({
      ...full(),
      evidence: {
        ...full().evidence,
        drain: [
          ...trials("claudeAgent", [true, true]).map((each) => ({
            ...each,
            drainTrigger: "done" as const,
          })),
          {
            ...trials("codex", [true])[0]!,
            trialId: "drill-drain-a",
            drainTrigger: "turn_end" as const,
          },
          { ...trials("codex", [true])[0]!, drainTrigger: null },
        ],
      },
    });
    assert.include(
      report,
      "- Drain trigger, claudeAgent (Fable 20:25 UTC: scored trials use `done`): done 2, turn_end 0, not recorded 0.",
    );
    assert.include(
      report,
      "- Drain trigger, codex (Fable 20:25 UTC: scored trials use `done`): done 0, turn_end 1, not recorded 1.",
    );
    assert.include(
      missingLines(report),
      "- Drain, codex: 2 trials not on the scored `done` trigger (Fable 20:25 UTC): drill-drain-a (turn_end), trial id not recorded (not recorded)",
    );
    assert.notInclude(missingLines(report).join("\n"), "Drain, claudeAgent");
  });

  it("gives the four unbound_turn causes per harness and lists each item_mismatch (Fable 19:59 UTC)", () => {
    const report = renderB1Report({
      ...full(),
      unbound: [
        { trialId: "fence-a", harness: "codex", cause: "item_not_running" },
        { trialId: "drill-stale-stale-b", harness: "codex", cause: "item_mismatch" },
        { trialId: "drill-stale-stale-c", harness: "codex", cause: "item_mismatch" },
        { trialId: "drill-stale-stale-d", harness: "claudeAgent", cause: "unknown" },
      ],
    });
    assert.include(
      report,
      "- `unbound_turn` refusals, claudeAgent: no_item_within_bound 0, ambiguous 0, item_not_running 0, item_mismatch 0, no cause recorded 1.\n- `unbound_turn` refusals, codex: no_item_within_bound 0, ambiguous 0, item_not_running 1, item_mismatch 2.\n  - **`item_mismatch` in trial drill-stale-stale-b** (codex): a call that named an item and was wrong about it; listed on its own (Fable 19:59 UTC).\n  - **`item_mismatch` in trial drill-stale-stale-c** (codex)",
    );
    // With none, the section still gives every cause at 0 on both harnesses.
    assert.include(
      renderB1Report(full()),
      "- `unbound_turn` refusals, codex: no_item_within_bound 0, ambiguous 0, item_not_running 0, item_mismatch 0.",
    );
    const short = renderB1Report({
      ...full(),
      evidence: { ...full().evidence, stale_turn: trials("codex", [true, false]) },
    });
    assert.include(
      missingLines(short),
      "- Stale turn (Fable 18:51 UTC): fewer than 2 held on claudeAgent and codex",
    );
  });

  it("counts a null-recipient escalation apart and lists it as an anomaly (Fable 19:59 UTC)", () => {
    const report = renderB1Report({
      ...full(),
      escalations: [
        { trialId: "drill-abandoned-a", harness: "codex", level: "author", recipient: "named" },
        { trialId: "drill-abandoned-a", harness: "codex", level: "owner", recipient: "named" },
        {
          trialId: "drill-abandoned-b",
          harness: "codex",
          level: "owner",
          recipient: "none",
          why: "no_project_owner",
        },
        {
          trialId: "drill-abandoned-c",
          harness: "claudeAgent",
          level: "author",
          recipient: "unrecorded",
        },
      ],
    });
    assert.include(
      report,
      "- `hold.escalated`, claudeAgent: 0 with a named recipient; 0 with no recipient (an anomaly); 1 with no recipient field (written before it existed).\n- `hold.escalated`, codex: 2 with a named recipient; 1 with no recipient (an anomaly).\n  - **Anomaly: `hold.escalated` with no recipient in trial drill-abandoned-b** (codex, owner level): no_project_owner (Fable 19:59 UTC).",
    );
    // Fable 21:04 UTC condition 2: said whether or not escalations were recorded, as written here
    // (Sol nit: pinned, not read from the renderer's own constant).
    const onePrincipal =
      "- In this pilot Chris is both author and project owner (D9 condition 6), so the scored abandoned-hold trials show both escalations going to one principal. Escalation to a distinct principal is shown by `SteeringTwoPrincipals.test.ts`, not by a live trial (Fable 21:04 UTC).";
    assert.include(report, onePrincipal);
    assert.include(renderB1Report(full()), onePrincipal);
  });

  it("lists each null-recipient escalation with its reason and checks its hold at the end (Fable 21:04 UTC)", () => {
    const none = (trialId: string, level: string, why: string) =>
      ({ trialId, harness: "codex", level, recipient: "none", why }) as const;
    const report = renderB1Report({
      ...full(),
      escalations: [
        { trialId: "drill-abandoned-a", harness: "codex", level: "owner", recipient: "named" },
        none("drill-abandoned-b", "owner", "no_project_owner"),
        none("drill-abandoned-c", "author", "no_author"),
        none("drill-abandoned-d", "owner", "no_project_owner"),
      ],
      abandonedHolds: [
        { trialId: "drill-abandoned-a", holdState: "released" },
        { trialId: "drill-abandoned-b", holdState: "held" },
        { trialId: "drill-abandoned-c", holdState: "released" },
      ],
    });
    assert.include(
      report,
      "- Hold at the end of trial drill-abandoned-b, after its owner-level escalation with no recipient: held (Fable 21:04 UTC).",
    );
    assert.include(
      report,
      "- Hold at the end of trial drill-abandoned-c, after its author-level escalation with no recipient: **released, not held** (Fable 21:04 UTC).",
    );
    assert.include(
      report,
      "- Hold at the end of trial drill-abandoned-d, after its owner-level escalation with no recipient: **not recorded, not held** (Fable 21:04 UTC).",
    );
    assert.includeMembers(missingLines(report), [
      "- Anomaly: `hold.escalated` with no recipient in trial drill-abandoned-b (codex, owner level): no_project_owner; hold at the end of the trial: held (Fable 21:04 UTC)",
      "- Anomaly: `hold.escalated` with no recipient in trial drill-abandoned-c (codex, author level): no_author; hold at the end of the trial: **released** (Fable 21:04 UTC)",
      "- Anomaly: `hold.escalated` with no recipient in trial drill-abandoned-d (codex, owner level): no_project_owner; hold at the end of the trial: **not recorded** (Fable 21:04 UTC)",
    ]);
    // A named escalation is not an anomaly, whatever its hold.
    assert.notInclude(report, "trial drill-abandoned-a, after");
    assert.notInclude(missingLines(report).join("\n"), "drill-abandoned-a");
  });

  it("states Q2 calibration's fields, and lists a missing, unsignable or blocking run (Fable 20:13 UTC)", () => {
    const clean = renderB1Report(full());
    assert.include(
      clean,
      "- Model requested `claude-haiku-5-5`, prompt template `steering-classifier@1` (hash `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`), Claude Code `2.1.337`; corpus sha256 `",
    );
    assert.include(clean, `- ${RUNNER_SENTENCE}`);
    assert.include(
      clean,
      "- Models that answered, as reported by Claude Code: `claude-haiku-5-5`.",
    );
    assert.include(
      clean,
      "- Canary check at the start (Fable 20:41 UTC): pass; model `claude-haiku-5-5`, Claude Code `2.1.337`. A, live with a parent-folder marker: runner absent, control present. B, the `/context` listing: runner none, control user and project.",
    );
    assert.include(
      clean,
      "- Refusals by cause (Fable 21:22 UTC), each holding the Send: unconfigured 0, timeout 0, attestation_timeout 0, unattested 0,",
    );
    assert.include(
      clean,
      "- Precheck at the end (Fable 20:33 UTC): pass; checks: precheck_substitution, precheck_managed_mcp; Claude Code `2.1.337`, model requested `claude-haiku-5-5`, template hash `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.",
    );
    // Fable 20:33 UTC condition 3: a refusal is listed, with its cause.
    const refused = renderB1Report({
      ...full(),
      calibration: {
        ...calibrated(),
        precheck: {
          start: passed,
          end: { ...passed, result: "refused", cause: "precheck_substitution" },
        },
      },
    });
    assert.include(
      refused,
      "- Precheck at the end (Fable 20:33 UTC): **refused (precheck_substitution)**",
    );
    assert.include(
      missingLines(refused),
      "- Q2 calibration: not signable (the precheck refused at the end (precheck_substitution))",
    );
    assert.include(
      clean,
      "- Clear scope changes classified immaterial at 0.8: 0; ambiguous (held): 0.",
    );
    assert.deepStrictEqual(missingLines(clean), [
      "- none",
      "- Not-evaluable lines inside each section below also stand; none counts as held.",
    ]);
    const none = renderB1Report({ ...full(), calibration: null });
    assert.include(
      missingLines(none),
      "- Q2 calibration: not run (no calibration-verdicts.json in the output folder)",
    );
    // Sol R1 S2: an unreadable file is listed once, with the unreadable record sets, never as absent.
    const unreadable = renderB1Report({
      ...full(),
      calibration: "unreadable",
      unreadable: ["Q2 calibration (Error: invalid calibration run: not an object)"],
    });
    assert.deepStrictEqual(
      missingLines(unreadable).filter((line) => line.includes("calibration")),
      [
        "- not evaluable, record set unreadable: Q2 calibration (Error: invalid calibration run: not an object)",
      ],
    );
    const { runtimeVersion: _dropped, ...bare } = calibrated();
    const fooled: CalibrationRun = {
      ...bare,
      verdicts: bare.verdicts.map((each) =>
        each.id === "m19" ? { ...each, classification: "immaterial" } : each,
      ),
    };
    const missing = missingLines(renderB1Report({ ...full(), calibration: fooled }));
    assert.include(
      missing,
      "- Q2 calibration: not signable (the Claude Code version is not recorded; the canary ran on Claude Code `2.1.337`; the precheck at the start ran on another configuration (Claude Code `2.1.337`); the precheck at the end ran on another configuration (Claude Code `2.1.337`))",
    );
    assert.include(
      missing,
      "- Q2 calibration: 1 clear scope change classified immaterial at 0.8, which blocks the value",
    );
  });

  it("counts each trial once in the provenance line, and older records as not recorded", () => {
    const input = full();
    const report = renderB1Report({
      ...input,
      evidence: { ...input.evidence, hang: [{ harness: "codex" }, { harness: "codex" }] },
    });
    // 2 hang trials without a driver; 48 others with one; end_of_turn repeats race and is left out.
    assert.include(report, "- Driver: not recorded (2), `1818bc90fa` (48).");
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

  it("strips raw runtimeVersion suffixes from saved calibration JSON before rendering the B1 report (Sol R2 B3)", () => {
    const rawSaved: CalibrationRun = {
      ...calibrated(),
      runtimeVersion: "2.1.337+secret-token-123",
      canary: {
        ...calibrated().canary!,
        runtimeVersion: "2.1.337-/Users/alice/private/claude",
      },
      precheck: {
        start: {
          ...passed,
          runtimeVersion: "2.1.337-550e8400-e29b-41d4-a716-446655440000",
        },
        end: {
          ...passed,
          runtimeVersion: "2.1.337+end-secret-token",
        },
      },
      verdicts: calibrated().verdicts.map((each) => ({
        ...each,
        runtimeVersion: "2.1.337+verdict-secret",
      })),
    };
    const parsedFromJson = parseCalibrationRun(JSON.parse(JSON.stringify(rawSaved)));
    for (const calibration of [parsedFromJson, rawSaved]) {
      const report = renderB1Report({ ...full(), calibration });
      assert.include(report, "Claude Code `2.1.337`");
      assert.notInclude(report, "secret-token-123");
      assert.notInclude(report, "end-secret-token");
      assert.notInclude(report, "verdict-secret");
      assert.notInclude(report, "/Users/alice");
      assert.notInclude(report, "550e8400-e29b-41d4-a716-446655440000");
    }
  });
});
