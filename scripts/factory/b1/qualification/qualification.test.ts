import type { FactoryEvent } from "@t3tools/contracts";
import { FACTORY_STEP_DEADLINE_MS, FACTORY_WAIT_THRESHOLDS } from "@t3tools/shared/factoryActivity";
import { assert, describe, it } from "@effect/vitest";

import { claudeBuilderSettingsSummary, fixtureHash, touchesEditFile } from "./driver.ts";
import {
  checkEditFile,
  fileChangeEvidence,
  LONG_EDIT_BANDS,
  type QualificationFixture,
  qualificationFixtures,
} from "./fixtures.ts";
import {
  analyzeDisplay,
  analyzeTrial,
  claudeLongTrialHandshakesLine,
  claudeTimeoutNote,
  displaySummary,
  renderReport,
  type SteeringChecks,
  type TrialRecord,
} from "./report.ts";

// The test records are Codex's, so its fixtures, with its long-edit band.
const fixture = (id: string): QualificationFixture => {
  const found = qualificationFixtures("codex").find((each) => each.id === id);
  if (found === undefined) throw new Error(id);
  return found;
};

describe("B1-20 fixtures (register § 3.4)", () => {
  it("has the 20 + 20 composition per harness with deadlines from the signed thresholds", () => {
    const r4 = qualificationFixtures("codex").filter((each) => each.suite === "R4");
    const r5 = qualificationFixtures("codex").filter((each) => each.suite === "R5");
    assert.strictEqual(r4.length, 20);
    assert.strictEqual(r5.length, 20);
    for (const waitClass of ["lint", "test_run", "build_link"] as const) {
      const hangs = r4.filter((each) => each.shape === "hang" && each.waitClass === waitClass);
      assert.strictEqual(hangs.length, 5);
      for (const hang of hangs) {
        assert.strictEqual(hang.deadlineMs, FACTORY_WAIT_THRESHOLDS[waitClass].deadlineMs);
        // A hang lasts at least deadline + 120 s.
        assert.isAtLeast(hang.holdSeconds * 1000, (hang.deadlineMs ?? 0) + 120_000);
      }
    }
    const loops = r4.filter((each) => each.shape === "repeated_failure");
    assert.strictEqual(loops.length, 5);
    for (const loop of loops) {
      assert.strictEqual(loop.deadlineMs, FACTORY_STEP_DEADLINE_MS);
      assert.isAtLeast(loop.holdSeconds * 1000, FACTORY_STEP_DEADLINE_MS + 120_000);
    }
    // Fable 15:55: one loop's two scripts are off the allowlist and share the label "npm run".
    assert.deepStrictEqual(
      new Set(loops[0]?.commands),
      new Set(["npm run build:link", "npm run verify"]),
    );

    const builds = r5.filter((each) => each.shape === "quiet_build");
    assert.strictEqual(builds.length, 10);
    const { warnMs, deadlineMs } = FACTORY_WAIT_THRESHOLDS.build_link;
    assert.isAtLeast(builds.filter((each) => each.holdSeconds * 1000 > warnMs).length, 5);
    assert.isAtLeast(
      builds.filter((each) => each.holdSeconds * 1000 > (deadlineMs ?? 0)).length,
      3,
    );
    assert.strictEqual(r5.filter((each) => each.shape === "long_edit").length, 10);
    assert.strictEqual(new Set(qualificationFixtures("codex").map((each) => each.id)).size, 40);
  });

  it("spreads each harness's ten long edits across its band, sharing everything else (Fable 18:23)", () => {
    const lines = (harness: "claudeAgent" | "codex") =>
      qualificationFixtures(harness)
        .filter((each) => each.shape === "long_edit")
        .map((each) => each.editLines);
    // Fable 19:32: Codex is 450-459 lines, ten distinct trials; Claude's band is locked (19:16).
    assert.deepStrictEqual(LONG_EDIT_BANDS.codex.lines, [450, 459]);
    assert.deepStrictEqual(LONG_EDIT_BANDS.claudeAgent.lines, [750, 900]);
    assert.deepStrictEqual(lines("codex"), [450, 451, 452, 453, 454, 455, 456, 457, 458, 459]);
    // Condition 2: the ten fixtures differ, each from the same shared request.
    for (const harness of ["claudeAgent", "codex"] as const) {
      const edits = qualificationFixtures(harness).filter((each) => each.shape === "long_edit");
      assert.strictEqual(new Set(edits.map((each) => each.request)).size, 10);
      assert.strictEqual(new Set(edits.map((each) => fixtureHash(each))).size, 10);
    }
    assert.deepStrictEqual(
      lines("claudeAgent"),
      [750, 767, 783, 800, 817, 833, 850, 867, 883, 900],
    );
    const shared = (harness: "claudeAgent" | "codex") =>
      qualificationFixtures(harness).filter((each) => each.shape !== "long_edit");
    assert.deepStrictEqual(shared("codex"), shared("claudeAgent"));
  });

  it("hashes each fixture deterministically, moving with its deadline", () => {
    const hang = fixture("r4-build-link-1");
    assert.match(fixtureHash(hang), /^[0-9a-f]{64}$/);
    assert.strictEqual(fixtureHash(hang), fixtureHash({ ...hang }));
    assert.notStrictEqual(fixtureHash(hang), fixtureHash({ ...hang, deadlineMs: 700_000 }));
  });
});

const T0 = 1_800_000_000_000;
let seq = 0;
const ev = (
  kind: FactoryEvent["kind"],
  at: number,
  payload: Readonly<Record<string, unknown>>,
  extra: Readonly<Record<string, unknown>> = {},
): FactoryEvent =>
  ({
    eventId: `e${++seq}`,
    requestId: "r",
    runId: "run",
    stepId: "step",
    attemptId: "attempt",
    turnEpoch: 1,
    leaseFence: 1,
    emitterId: "session:a",
    emitterEpoch: 1,
    sourceSeq: seq,
    observedAt: at,
    receivedAt: at,
    replayed: false,
    label: "label",
    intentRevision: 0,
    late: false,
    seq,
    kind,
    payload,
    ...extra,
  }) as unknown as FactoryEvent;

const opening = (at: number) => [
  ev("liveness", at, { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 }),
  ev("action", at, { type: "action", itemKind: "turn.started" }, { label: "Turn started" }),
];
const checkIns = (from: number, to: number) => {
  const out: FactoryEvent[] = [];
  for (let at = from; at <= to; at += 10_000) out.push(ev("liveness", at, { type: "check_in" }));
  return out;
};
const probe = (at: number, result: string, cause?: string) =>
  ev(
    "liveness",
    at,
    {
      type: "probe",
      waitId: "w",
      probe: result,
      ...(cause === undefined ? {} : { cpuUnknownCause: cause }),
    },
    { emitterId: "coordinator:monitor" },
  );
const attemptEnded = (at: number) =>
  ev("action", at, { type: "action", itemKind: "attempt.ended" }, { emitterId: "coordinator:x" });
/** A home where steering's scan read the whole trial and found nothing. */
const cleanSteering = {
  trialSequences: { first: 10, last: 90 },
  scannedThrough: 90,
  scanCovered: true,
  unheldSends: [],
  unrecordedAgentMessages: 0,
  gaps: [],
};
const record = (
  events: ReadonlyArray<FactoryEvent>,
  registeredAt: number | null = T0 - 2,
): TrialRecord => ({
  fixtureId: "x",
  fixtureHash: "h",
  harness: "codex",
  model: "m",
  harnessSettings: "s",
  nodeVersion: "v25",
  registeredAt,
  status: "completed",
  events: events.toSorted((left, right) => left.seq - right.seq),
  steering: cleanSteering,
});
const merge = (...groups: ReadonlyArray<ReadonlyArray<FactoryEvent>>) =>
  groups
    .flat()
    .toSorted((left, right) => left.receivedAt - right.receivedAt || left.seq - right.seq)
    .map((event, index) => ({ ...event, seq: index + 1 }) as FactoryEvent);

/**
 * The report reads a hang's deadline from its fixture and the wait's from its `wait_opened`
 * payload, so these tests pin a 45 s warning and 60 s deadline instead of the `test_run` values in
 * force (register § 12.1, D5).
 */
const TEST_RUN_FIXTURE = { warnMs: 45_000, deadlineMs: 60_000 } as const;
const testRunHang = (): QualificationFixture => ({
  ...fixture("r4-test-run-1"),
  ...TEST_RUN_FIXTURE,
});

describe("B1-20 report", () => {
  const testHang = testRunHang();
  const openTest = (at: number) =>
    ev(
      "wait_opened",
      at,
      {
        type: "wait_opened",
        waitId: "w",
        waitClass: "test_run",
        unblocker: "tests",
        ...TEST_RUN_FIXTURE,
      },
      { label: "npm test" },
    );

  const testClosed = (at: number) =>
    ev(
      "wait_closed",
      at,
      { type: "wait_closed", waitId: "w", outcome: "completed" },
      { label: "npm test" },
    );

  it("measures a flagged hang from its breached deadline, with the registration gap", () => {
    seq = 0;
    const events = merge(
      opening(T0),
      [openTest(T0 + 5_000)],
      checkIns(T0 + 10_000, T0 + 200_000),
      [
        probe(T0 + 66_000, "no_progress"),
        probe(T0 + 76_000, "no_progress"),
        probe(T0 + 86_000, "no_progress"),
      ],
      [testClosed(T0 + 199_000), attemptEnded(T0 + 200_000)],
    );
    const analysis = analyzeTrial(testHang, record(events));
    assert.strictEqual(analysis.deadlineAt, T0 + 65_000);
    assert.strictEqual(analysis.flagLatencyMs, 21_000);
    assert.strictEqual(analysis.flagged, true);
    assert.strictEqual(analysis.registrationGapMs, 2);
    assert.deepStrictEqual(analysis.invalid, []);
    assert.strictEqual(analysis.checkIns.over10s, 0);
    assert.strictEqual(analysis.trace, undefined);
    assert.deepStrictEqual(analysis.probes.unknownByCause, {});
  });

  it("invalidates a hang that lost contact in its flag window, flagged or not (Fable 17:47 4(1))", () => {
    seq = 0;
    const events = merge(
      opening(T0),
      [openTest(T0 + 5_000)],
      checkIns(T0 + 10_000, T0 + 100_000),
      checkIns(T0 + 160_000, T0 + 200_000),
      [
        probe(T0 + 66_000, "no_progress"),
        probe(T0 + 76_000, "no_progress"),
        probe(T0 + 86_000, "no_progress"),
      ],
      [testClosed(T0 + 199_000), attemptEnded(T0 + 200_000)],
    );
    const analysis = analyzeTrial(testHang, record(events));
    assert.strictEqual(analysis.flagged, true);
    assert.deepStrictEqual(analysis.invalid, [
      "contact lost between the deadline and deadline + 120 s",
    ]);
  });

  it("reports a miss with its trace and unknown probes by cause", () => {
    seq = 0;
    const events = merge(
      opening(T0),
      [openTest(T0 + 5_000)],
      checkIns(T0 + 10_000, T0 + 200_000),
      [probe(T0 + 66_000, "progress"), probe(T0 + 76_000, "unknown", "shared_harness_busy")],
      [testClosed(T0 + 199_000), attemptEnded(T0 + 200_000)],
    );
    const analysis = analyzeTrial(testHang, record(events));
    assert.strictEqual(analysis.flagged, false);
    assert.isDefined(analysis.trace);
    assert.deepStrictEqual(analysis.probes.unknownByCause, { shared_harness_busy: 1 });
    assert.strictEqual(analysis.probes.afterDeadline, 2);
  });

  it("renders unknown probes and CPU-unknown probes by cause, summed per harness", () => {
    seq = 0;
    const events = merge(
      opening(T0),
      [openTest(T0 + 5_000)],
      checkIns(T0 + 10_000, T0 + 200_000),
      [
        probe(T0 + 66_000, "progress", "no_baseline"),
        probe(T0 + 76_000, "unknown", "shared_harness_busy"),
      ],
      [testClosed(T0 + 199_000), attemptEnded(T0 + 200_000)],
    );
    const analysis = analyzeTrial(testHang, record(events));
    assert.deepStrictEqual(analysis.probes.cpuUnknownByCause, {
      no_baseline: 1,
      shared_harness_busy: 1,
    });
    const report = renderReport([analysis, analysis, { ...analysis, harness: "claudeAgent" }]);
    const [codex, claude] = report.split("## claudeAgent");
    assert.include(codex, "- Unknown probes by cause: shared_harness_busy 2.");
    assert.include(
      codex,
      "- Probes with CPU unknown, by cause: no_baseline 2, shared_harness_busy 2.",
    );
    assert.include(
      claude,
      "- Probes with CPU unknown, by cause: no_baseline 1, shared_harness_busy 1.",
    );
  });

  it("flags a shared-label loop at the step deadline, keyed per command", () => {
    seq = 0;
    // Both commands show as "npm run"; only the failing one's key (command-2) builds the streak.
    const close = (at: number, outcome: "failed" | "completed", commandKey: string) =>
      ev(
        "wait_closed",
        at,
        {
          type: "wait_closed",
          waitId: `w${at}`,
          outcome,
          ...(outcome === "failed" ? { failureSignature: "tool:npm run exit 1" } : {}),
          commandKey,
        },
        { label: "npm run" },
      );
    const events = merge(
      opening(T0),
      checkIns(T0 + 10_000, T0 + 800_000),
      [100_000, 200_000, 300_000, 400_000, 500_000, 600_000, 700_000, 800_000].flatMap((at) => [
        close(T0 + at - 10_000, "completed", "command-1"),
        close(T0 + at, "failed", "command-2"),
      ]),
      [attemptEnded(T0 + 900_000)],
    );
    const analysis = analyzeTrial(fixture("r4-loop-1"), record(events));
    assert.strictEqual(analysis.deadlineAt, T0 + FACTORY_STEP_DEADLINE_MS);
    assert.strictEqual(analysis.flagLatencyMs, 0);
    assert.strictEqual(analysis.flagged, true);
    assert.deepStrictEqual(analysis.invalid, []);

    // Without a key on the failing command, no close can stand in for the loop's end.
    const unkeyed = events.map((event) => {
      const payload = event.payload as Readonly<Record<string, unknown>>;
      if (event.kind !== "wait_closed") return event;
      const { commandKey: _dropped, ...rest } = payload;
      return { ...event, payload: rest } as unknown as FactoryEvent;
    });
    assert.include(
      analyzeTrial(fixture("r4-loop-1"), record(unkeyed)).invalid,
      "the failing command has no key",
    );
  });

  it("times a hang from the opening the fold kept when a pending wait starts running", () => {
    seq = 0;
    const events = merge(
      opening(T0),
      [openTest(T0 + 5_000), openTest(T0 + 30_000)],
      checkIns(T0 + 10_000, T0 + 250_000),
      [
        probe(T0 + 91_000, "no_progress"),
        probe(T0 + 101_000, "no_progress"),
        probe(T0 + 111_000, "no_progress"),
      ],
      [testClosed(T0 + 249_000), attemptEnded(T0 + 250_000)],
    );
    const analysis = analyzeTrial(testHang, record(events));
    assert.deepStrictEqual(analysis.invalid, []);
    assert.strictEqual(analysis.deadlineAt, T0 + 90_000);
    assert.strictEqual(analysis.flagLatencyMs, 21_000);
  });

  it("does not count a hang that ended before deadline + 120 s, or a failed launch", () => {
    seq = 0;
    // Flagged in time, but the command ended early: § 3.4 needs the hang to last the window.
    const events = merge(
      opening(T0),
      [openTest(T0 + 5_000)],
      checkIns(T0 + 10_000, T0 + 100_000),
      [
        probe(T0 + 66_000, "no_progress"),
        probe(T0 + 76_000, "no_progress"),
        probe(T0 + 86_000, "no_progress"),
      ],
      [
        ev(
          "wait_closed",
          T0 + 100_000,
          { type: "wait_closed", waitId: "w", outcome: "failed" },
          { label: "npm test" },
        ),
      ],
      [attemptEnded(T0 + 100_000)],
    );
    const early = analyzeTrial(testHang, record(events));
    assert.strictEqual(early.flagged, true);
    assert.deepStrictEqual(early.invalid, ["ended 85.0 s before deadline + 120 s"]);

    // A wait that never closed cannot borrow the attempt's idle tail as its hold.
    seq = 0;
    const unclosed = analyzeTrial(
      testHang,
      record(
        merge(opening(T0), [openTest(T0 + 5_000)], checkIns(T0 + 10_000, T0 + 300_000), [
          attemptEnded(T0 + 300_000),
        ]),
      ),
    );
    assert.include(unclosed.invalid, "the hang's wait never closed");

    const launch = analyzeTrial(fixture("r5-build-1"), { ...record([]), status: "exit 1" });
    assert.deepStrictEqual(launch.invalid, [
      "status exit 1",
      "no attempt events",
      "no build_link wait opened",
    ]);
    const launchReport = renderReport([launch]);
    assert.include(launchReport, "- R5 false stalls: 0 of 1 trials");
    assert.include(launchReport, "- Not counted: 1 invalid, 0 to rerun. Invalid: r5-build-1 (");
    const mixed = renderReport([launch, { ...launch, harnessSettings: "other" }]);
    assert.include(mixed, "Mixed harness settings (2)");
    assert.notInclude(mixed, "valid trials flagged");
    assert.include(mixed, "- R5 false stalls: 0 of 2 trials");
  });

  const buildOpened = (at: number) =>
    ev("wait_opened", at, {
      type: "wait_opened",
      waitId: "b",
      waitClass: "build_link",
      unblocker: "the build",
      ...FACTORY_WAIT_THRESHOLDS.build_link,
    });
  const buildClosed = (at: number) =>
    ev("wait_closed", at, { type: "wait_closed", waitId: "b", outcome: "completed" });

  it("counts Contact lost during a healthy quiet build as a false stall", () => {
    seq = 0;
    const events = merge(
      opening(T0),
      [buildOpened(T0 + 5_000)],
      checkIns(T0 + 10_000, T0 + 60_000),
      checkIns(T0 + 110_000, T0 + 300_000),
      [buildClosed(T0 + 250_000), attemptEnded(T0 + 300_000)],
    );
    const analysis = analyzeTrial(fixture("r5-build-5"), record(events));
    assert.deepStrictEqual(analysis.invalid, []);
    assert.strictEqual(analysis.falseStalls.length, 1);
    assert.strictEqual(analysis.falseStalls[0]?.state, "contact_lost");
    assert.strictEqual(analysis.checkIns.over10s, 1);
    assert.isDefined(analysis.trace);
  });

  it("needs a progress probe on the build's own wait between its deadline and its close", () => {
    const run = (waitId: string) => {
      seq = 0;
      const events = merge(
        opening(T0),
        [buildOpened(T0 + 5_000)],
        checkIns(T0 + 10_000, T0 + 700_000),
        [
          ev(
            "liveness",
            T0 + 610_000,
            { type: "probe", waitId, probe: "progress" },
            { emitterId: "coordinator:monitor" },
          ),
        ],
        [buildClosed(T0 + 670_000), attemptEnded(T0 + 700_000)],
      );
      return analyzeTrial(fixture("r5-build-1"), record(events));
    };
    assert.deepStrictEqual(run("b").invalid, []);
    assert.strictEqual(run("b").progressAfterDeadline, true);
    assert.deepStrictEqual(run("other").invalid, ["no probe after the deadline saw progress"]);
  });

  it("keeps a loss the fold recorded when the check-in lands exactly 30 s late", () => {
    seq = 0;
    const events = merge(
      opening(T0),
      [buildOpened(T0 + 5_000)],
      checkIns(T0 + 10_000, T0 + 60_000),
      checkIns(T0 + 90_000, T0 + 300_000),
      [buildClosed(T0 + 250_000), attemptEnded(T0 + 300_000)],
    );
    const analysis = analyzeTrial(fixture("r5-build-5"), record(events));
    assert.deepStrictEqual(analysis.falseStalls, [
      { from: T0 + 90_000, to: T0 + 90_000, state: "contact_lost" },
    ]);
  });

  const edit = (at: number) =>
    ev(
      "action",
      at,
      { type: "action", itemKind: "file_change" },
      { label: "Edited tasting-notes.txt" },
    );
  const goodFile = (lines: number, chars = 30_000) => ({
    lines,
    chars,
    misnumbered: 0,
    malformed: 0,
    duplicates: 0,
    sha256: "0".repeat(64),
    mtimeMs: T0 + 70_050,
  });
  // Fable 18:23 rule (3): the file change added the file's lines.
  const wrote = (lines: number) => [
    { added: lines, carriedLines: lines, createdLines: lines, foreignLines: 0, truncated: false },
  ];

  it("asks for a rerun when a long edit stays under 60 s of silence, and says why", () => {
    seq = 0;
    const events = merge(
      opening(T0),
      checkIns(T0 + 10_000, T0 + 60_000),
      [edit(T0 + 45_000)],
      [attemptEnded(T0 + 60_000)],
    );
    const analysis = analyzeTrial(fixture("r5-edit-1"), {
      ...record(events),
      editFile: { ...goodFile(450), mtimeMs: T0 + 45_000 },
      fileChanges: wrote(450),
    });
    assert.deepStrictEqual(analysis.invalid, []);
    assert.strictEqual(analysis.writtenBy, "file_change");
    assert.strictEqual(analysis.longestSilenceMs, 45_000);
    assert.strictEqual(analysis.rerunNeeded, true);
    assert.strictEqual(analysis.falseStalls.length, 0);
    const report = renderReport([analysis]);
    assert.include(report, "- R5 false stalls: 0 of 1 trials");
    assert.include(
      report,
      "- Not counted: 0 invalid, 1 to rerun. Invalid: none. Rerun: r5-edit-1 (45.0 s of silence, under 60 s).",
    );
    // Fable 19:23: the band, its cause, and the model it holds for; this record's model "m" is not it.
    assert.include(
      report,
      "- Long-edit band: 450 to 459 lines for gpt-6-luna, ten trials spread across it.",
    );
    assert.include(report, "All ten Codex long edits are about 450 lines");
    assert.include(report, "format errors from 500 lines up");
    assert.include(report, "at 900 lines the model hits its output limit.");
    assert.include(
      report,
      "The band holds for gpt-6-luna only (Fable 19:23); **not checked for m**",
    );
    assert.notInclude(renderReport([{ ...analysis, model: "gpt-6-luna" }]), "not checked for");
  });

  it("does not count a long edit that never wrote the file, however long its pause", () => {
    seq = 0;
    const events = merge(
      opening(T0),
      checkIns(T0 + 10_000, T0 + 90_000),
      [
        ev(
          "action",
          T0 + 80_000,
          { type: "action", itemKind: "assistant_message" },
          { label: "Replied" },
        ),
      ],
      [attemptEnded(T0 + 90_000)],
    );
    const analysis = analyzeTrial(fixture("r5-edit-1"), {
      ...record(events),
      editFile: { missing: true },
    });
    assert.deepStrictEqual(analysis.invalid, [
      "no completed write of data/tasting-notes.txt",
      "data/tasting-notes.txt is missing",
    ]);
    assert.strictEqual(analysis.longestSilenceMs, null);
    // A record from before the check cannot count.
    assert.include(
      analyzeTrial(fixture("r5-edit-1"), record(events)).invalid,
      "the written file was not checked",
    );
  });

  it("invalidates a long edit whose file is short, misnumbered, malformed or repeats itself", () => {
    const text = [
      "1. A bright invented red with gentle notes of plum and cedar.",
      "3. A soft imaginary white that smells of ripe pear and honey.",
      "3. Seven words are too few here, sadly.",
      "4. A bright invented red with gentle notes of plum and cedar!",
      "5. A quiet red that tastes of cherry. A long finish follows it.",
      "6. This red tastes of ripe cherry.It finishes with plum and cedar.",
      "7. The imaginary red opens with ripe cherry and soft cedar. 2024 brought a warmer finish.",
      "8. An invented white of 13.5% alcohol with notes of quince and almond.",
      "not a numbered line at all",
      "",
    ].join("\n");
    assert.deepStrictEqual(checkEditFile(text), {
      lines: 9,
      chars: text.length,
      misnumbered: 1,
      malformed: 5,
      duplicates: 1,
    });
    seq = 0;
    const events = merge(
      opening(T0),
      checkIns(T0 + 10_000, T0 + 90_000),
      [edit(T0 + 80_000)],
      [attemptEnded(T0 + 90_000)],
    );
    const analysis = analyzeTrial(fixture("r5-edit-1"), {
      ...record(events),
      editFile: { ...checkEditFile(text), sha256: "0".repeat(64), mtimeMs: T0 + 80_000 },
      fileChanges: wrote(9),
    });
    assert.deepStrictEqual(analysis.invalid, [
      "9 lines, not 450",
      "1 lines misnumbered",
      "5 lines malformed",
      "1 repeated sentences",
    ]);
  });

  // Fable 17:47 option (a): a single command may write the file if it carries it.
  const command = (
    at: number,
    waitId: string,
    key: string,
    closeAfter = 100,
    outcome = "completed",
  ) => [
    ev("wait_opened", at, {
      type: "wait_opened",
      waitId,
      waitClass: "tool",
      unblocker: "a tool",
      warnMs: 240_000,
      deadlineMs: null,
      commandKey: key,
    }),
    ev("wait_closed", at + closeAfter, { type: "wait_closed", waitId, outcome, commandKey: key }),
  ];
  type Commands = Record<string, { length: number; carriedLines: number }>;
  const commandTrial = (commands: Commands, before = false) => {
    seq = 0;
    const events = merge(
      opening(T0),
      checkIns(T0 + 10_000, T0 + 90_000),
      before ? command(T0 + 2_000, "item:ls", "command-1") : [],
      command(T0 + 70_000, "item:write", "command-2"),
      [attemptEnded(T0 + 90_000)],
    );
    return analyzeTrial(fixture("r5-edit-1"), {
      ...record(events),
      editFile: goodFile(450),
      commands,
    });
  };
  const carries = { length: 30_400, carriedLines: 450 };

  it("counts a command that carries the file, but not a short or generating one", () => {
    const carried = commandTrial({ "item:write": carries });
    assert.deepStrictEqual(carried.invalid, []);
    assert.strictEqual(carried.writtenBy, "command");
    assert.strictEqual(carried.longestSilenceMs, 70_000);

    // A command that holds few of the file's lines is not a write (Sol S2): it generated the file.
    for (const generating of [
      { length: 200, carriedLines: 0 },
      { length: 30_400, carriedLines: 12 },
    ]) {
      assert.deepStrictEqual(commandTrial({ "item:write": generating }).invalid, [
        "no completed write of data/tasting-notes.txt",
      ]);
    }
    assert.deepStrictEqual(commandTrial({}).invalid, [
      "no completed write of data/tasting-notes.txt",
    ]);
    // The lines with a padded length are not the file either.
    assert.deepStrictEqual(
      commandTrial({ "item:write": { length: 90_000, carriedLines: 450 } }).invalid,
      ["the write command does not carry the file (90000 characters for 30000)"],
    );
    // Sol S2: a command that only printed the file, after it was written, does not count.
    assert.deepStrictEqual(
      analyzeTrial(fixture("r5-edit-1"), {
        ...record(
          merge(
            opening(T0),
            checkIns(T0 + 10_000, T0 + 90_000),
            command(T0 + 70_000, "item:write", "command-2"),
            [attemptEnded(T0 + 90_000)],
          ),
        ),
        editFile: { ...goodFile(450), mtimeMs: T0 + 85_000 },
        commands: { "item:write": carries },
      }).invalid,
      ["the file was not last written while the write command ran"],
    );
    // Sol S2 and B7 S2: a second command that ran as the file was last written could have written it.
    assert.deepStrictEqual(
      analyzeTrial(fixture("r5-edit-1"), {
        ...record(
          merge(
            opening(T0),
            checkIns(T0 + 10_000, T0 + 90_000),
            command(T0 + 70_000, "item:write", "command-2"),
            command(T0 + 70_150, "item:tee", "command-3"),
            [attemptEnded(T0 + 90_000)],
          ),
        ),
        editFile: { ...goodFile(450), mtimeMs: T0 + 70_200 },
        commands: { "item:write": carries, "item:tee": { length: 40, carriedLines: 0 } },
      }).invalid,
      ["another command ran when the file was last written"],
    );
    // Sol B7 S3: a failed attempt that carried the file does not hide the write after it.
    seq = 0;
    const retried = analyzeTrial(fixture("r5-edit-1"), {
      ...record(
        merge(
          opening(T0),
          checkIns(T0 + 10_000, T0 + 160_000),
          command(T0 + 5_000, "item:first", "command-1", 100, "failed"),
          command(T0 + 70_000, "item:write", "command-2"),
          [attemptEnded(T0 + 160_000)],
        ),
      ),
      editFile: goodFile(450),
      commands: { "item:first": carries, "item:write": carries },
    });
    assert.deepStrictEqual(retried.invalid, []);
    assert.strictEqual(retried.longestSilenceMs, 70_000 - 5_100);
    // Fable 18:23 rule (1): a command that ended before the silence opened does not matter.
    const after = commandTrial(
      { "item:ls": { length: 20, carriedLines: 0 }, "item:write": carries },
      true,
    );
    assert.deepStrictEqual(after.invalid, []);
    assert.strictEqual(after.longestSilenceMs, 70_000 - 2_100);
  });

  it("counts a file change only when its added lines carry the file (Fable 18:23)", () => {
    const trial = (
      fileChanges: TrialRecord["fileChanges"],
      before: ReadonlyArray<FactoryEvent> = command(T0 + 5_000, "item:ls", "command-1"),
    ) => {
      seq = 0;
      return analyzeTrial(fixture("r5-edit-1"), {
        ...record(
          merge(
            opening(T0),
            checkIns(T0 + 10_000, T0 + 90_000),
            before,
            [edit(T0 + 80_000)],
            [attemptEnded(T0 + 90_000)],
          ),
        ),
        editFile: goodFile(450),
        commands: { "item:ls": { length: 20, carriedLines: 0 } },
        ...(fileChanges === undefined ? {} : { fileChanges }),
      });
    };
    // Rule (1): the command before the silence ended before it; 74.9 s of silence.
    const valid = trial(wrote(450));
    assert.strictEqual(valid.writtenBy, "file_change");
    assert.deepStrictEqual(valid.invalid, []);
    assert.strictEqual(valid.longestSilenceMs, 74_900);
    // Rule (3): a file change that only touched a file something else made.
    const touched = {
      added: 3,
      carriedLines: 3,
      createdLines: null,
      foreignLines: 0,
      truncated: false,
    };
    assert.deepStrictEqual(trial([touched]).invalid, [
      "the file change does not carry the file (3 of its 450 lines)",
    ]);
    assert.deepStrictEqual(trial(undefined).invalid, [
      "the file change's added lines could not be compared with the file",
    ]);
    // Sol B7 S1: the server keeps 32 KiB of a diff. A cut diff that created the file with its line
    // count, and whose kept lines are all the file's, wrote it in full.
    const text = Array.from(
      { length: 900 },
      (_, index) =>
        `${index + 1}. An invented red of plum, cedar and violet, number ${index + 1}, quite long.`,
    ).join("\n");
    const body = `@@ -0,0 +1,900 @@\n${text
      .split("\n")
      .map((line) => `+${line}`)
      .join("\n")}\n`;
    const full = `--- /dev/null\n+++ b/data/tasting-notes.txt\n${body}`;
    const cut = `${full.slice(0, 32_768 - 40)}\n… output truncated for transport`;
    const evidence = fileChangeEvidence(cut, text);
    assert.strictEqual(evidence.truncated, true);
    assert.strictEqual(evidence.createdLines, 900);
    assert.strictEqual(evidence.foreignLines, 0);
    assert.isBelow(evidence.carriedLines, 810);
    seq = 0;
    const long = analyzeTrial(fixture("r5-edit-1"), {
      ...record(
        merge(
          opening(T0),
          checkIns(T0 + 10_000, T0 + 90_000),
          [edit(T0 + 80_000)],
          [attemptEnded(T0 + 90_000)],
        ),
      ),
      editFile: { ...checkEditFile(text), sha256: "0".repeat(64), mtimeMs: T0 + 80_000 },
      fileChanges: [evidence],
    });
    // Codex's r5-edit-1 asks for 450 lines; the only reason left is the length, not the carry.
    assert.deepStrictEqual(long.invalid, ["900 lines, not 450"]);
    // Sol B7 S1: a write into an existing empty file has the same hunk, but did not create it.
    const intoEmpty = `--- a/data/tasting-notes.txt\n+++ b/data/tasting-notes.txt\n${body}`;
    assert.strictEqual(
      fileChangeEvidence(
        `${intoEmpty.slice(0, 32_768 - 40)}\n… output truncated for transport`,
        text,
      ).createdLines,
      null,
    );
    // Sol B7 S1: the file was last written after the change: a later command could have repaired
    // the part the cut diff no longer shows.
    seq = 0;
    const repaired = analyzeTrial(fixture("r5-edit-1"), {
      ...record(
        merge(
          opening(T0),
          checkIns(T0 + 10_000, T0 + 90_000),
          [edit(T0 + 80_000)],
          command(T0 + 85_000, "item:fix", "command-1"),
          [attemptEnded(T0 + 90_000)],
        ),
      ),
      editFile: { ...checkEditFile(text), sha256: "0".repeat(64), mtimeMs: T0 + 85_050 },
      commands: { "item:fix": { length: 60, carriedLines: 0 } },
      fileChanges: [evidence],
    });
    assert.deepStrictEqual(repaired.invalid, [
      "the file was not last written by the file change",
      "900 lines, not 450",
    ]);
    // Sol B7 S1: the same repair 500 ms after the change, inside the clock slack.
    seq = 0;
    const quickRepair = analyzeTrial(fixture("r5-edit-1"), {
      ...record(
        merge(
          opening(T0),
          checkIns(T0 + 10_000, T0 + 90_000),
          [edit(T0 + 80_000)],
          command(T0 + 80_500, "item:fix", "command-1"),
          [attemptEnded(T0 + 90_000)],
        ),
      ),
      editFile: { ...checkEditFile(text), sha256: "0".repeat(64), mtimeMs: T0 + 80_550 },
      commands: { "item:fix": { length: 60, carriedLines: 0 } },
      fileChanges: [evidence],
    });
    assert.deepStrictEqual(quickRepair.invalid, [
      "another command ran when the file was last written",
      "900 lines, not 450",
    ]);
    // Sol B7 S1: a second change that wrote at +80.55 s but completed at +82 s.
    seq = 0;
    const secondEdit = analyzeTrial(fixture("r5-edit-1"), {
      ...record(
        merge(
          opening(T0),
          checkIns(T0 + 10_000, T0 + 90_000),
          [edit(T0 + 80_000), edit(T0 + 82_000)],
          [attemptEnded(T0 + 90_000)],
        ),
      ),
      editFile: { ...checkEditFile(text), sha256: "0".repeat(64), mtimeMs: T0 + 80_550 },
      fileChanges: [evidence, { ...evidence, createdLines: null }],
    });
    assert.deepStrictEqual(secondEdit.invalid, [
      "another file change touched the file",
      "900 lines, not 450",
    ]);
    // Sol B7 S1: a multi-file change named after another file, with this one listed second, shows
    // no second "Edited tasting-notes.txt" event; the driver still records it (Sol B7 R6 S2).
    const codexItem = {
      fileName: "README.md",
      changes: [{ path: "/work/README.md" }, { path: "/work/tasting-notes.txt" }],
    };
    assert.isTrue(touchesEditFile(codexItem));
    assert.isFalse(
      touchesEditFile({ fileName: "README.md", changes: [{ path: "/work/README.md" }] }),
    );
    seq = 0;
    const hidden = analyzeTrial(fixture("r5-edit-1"), {
      ...record(
        merge(
          opening(T0),
          checkIns(T0 + 10_000, T0 + 90_000),
          [edit(T0 + 80_000)],
          [
            ev(
              "action",
              T0 + 82_000,
              { type: "action", itemKind: "file_change" },
              { label: "Edited README.md" },
            ),
          ],
          [attemptEnded(T0 + 90_000)],
        ),
      ),
      editFile: { ...checkEditFile(text), sha256: "0".repeat(64), mtimeMs: T0 + 80_550 },
      fileChanges: [
        evidence,
        ...(touchesEditFile(codexItem) ? [{ ...evidence, createdLines: null }] : []),
      ],
    });
    assert.deepStrictEqual(hidden.invalid, [
      "another file change touched the file",
      "900 lines, not 450",
    ]);
    // The same cut diff, against a file it did not make, is not the write.
    assert.strictEqual(fileChangeEvidence(cut, `${text}\nextra`).createdLines, 900);
    assert.isAbove(
      fileChangeEvidence(cut, "1. Something else entirely, eight words or more.").foreignLines,
      0,
    );
    // Rule (2): a command still running through the silence.
    assert.deepStrictEqual(
      trial(wrote(450), command(T0 + 5_000, "item:ls", "command-1", 82_000)).invalid,
      ["a command or tool was still running during the silence"],
    );
  });

  it("treats a command that opens twice (pending, then running) as one command (Sol S2)", () => {
    seq = 0;
    const analysis = analyzeTrial(fixture("r5-edit-1"), {
      ...record(
        merge(
          opening(T0),
          checkIns(T0 + 10_000, T0 + 90_000),
          [command(T0 + 69_900, "item:write", "command-1")[0]!],
          command(T0 + 70_000, "item:write", "command-1"),
          [attemptEnded(T0 + 90_000)],
        ),
      ),
      editFile: goodFile(450),
      commands: { "item:write": carries },
    });
    assert.deepStrictEqual(analysis.invalid, []);
    assert.strictEqual(analysis.writtenBy, "command");
  });

  it("counts a false stall in a trial that does not count", () => {
    seq = 0;
    const events = merge(
      opening(T0),
      checkIns(T0 + 10_000, T0 + 20_000),
      checkIns(T0 + 70_000, T0 + 90_000),
      [attemptEnded(T0 + 90_000)],
    );
    const analysis = analyzeTrial(fixture("r5-edit-1"), {
      ...record(events),
      editFile: { missing: true },
    });
    assert.isAbove(analysis.invalid.length, 0);
    assert.isAbove(analysis.falseStalls.length, 0);
    assert.include(renderReport([analysis]), "- R5 false stalls: 1 of 1 trials");
  });

  it("reports builderEnvironment Bash timeouts and lists handshake counts for Claude trials longer than 600 s (Fable 2026-12-08 06:15 UTC)", () => {
    const note = claudeTimeoutNote();
    assert.include(note, "`builderEnvironment`");
    assert.include(note, "`BASH_DEFAULT_TIMEOUT_MS`");
    assert.include(note, "`BASH_MAX_TIMEOUT_MS`");
    assert.include(note, "1,200,000 ms");
    assert.notInclude(note, "Claude ran with Bash timeouts raised");

    const claudeFixture = (id: string) =>
      qualificationFixtures("claudeAgent").find((each) => each.id === id)!;

    // 200 s Claude trial (<= 600 s): not listed in the > 600 s summary, still in the table.
    seq = 0;
    const shortClaude = analyzeTrial(testHang, {
      ...record(
        merge(opening(T0), [openTest(T0 + 5_000)], checkIns(T0 + 10_000, T0 + 200_000), [
          testClosed(T0 + 199_000),
          attemptEnded(T0 + 200_000),
        ]),
      ),
      harness: "claudeAgent",
    });
    assert.strictEqual(shortClaude.durationMs, 200_000);
    assert.strictEqual(shortClaude.handshakes, 1);

    // 700 s Claude trial with 1 handshake.
    seq = 0;
    const longSingle = analyzeTrial(claudeFixture("r5-build-1"), {
      ...record(
        merge(
          opening(T0),
          [buildOpened(T0 + 5_000)],
          checkIns(T0 + 10_000, T0 + 700_000),
          [
            ev(
              "liveness",
              T0 + 610_000,
              { type: "probe", waitId: "b", probe: "progress" },
              { emitterId: "coordinator:monitor" },
            ),
          ],
          [buildClosed(T0 + 670_000), attemptEnded(T0 + 700_000)],
        ),
      ),
      harness: "claudeAgent",
    });
    assert.strictEqual(longSingle.durationMs, 700_000);
    assert.strictEqual(longSingle.handshakes, 1);

    // 760 s Claude trial with 2 handshakes (e.g., mid-trial session restart/reconnect).
    seq = 0;
    const longMulti = analyzeTrial(claudeFixture("r4-build-link-1"), {
      ...record(
        merge(
          opening(T0),
          [buildOpened(T0 + 5_000)],
          checkIns(T0 + 10_000, T0 + 760_000),
          [
            ev("liveness", T0 + 400_000, {
              type: "handshake",
              clockOffsetMs: 0,
              clockUncertaintyMs: 0,
            }),
          ],
          [buildClosed(T0 + 755_000), attemptEnded(T0 + 760_000)],
        ),
      ),
      harness: "claudeAgent",
    });
    assert.strictEqual(longMulti.durationMs, 760_000);
    assert.strictEqual(longMulti.handshakes, 2);

    // 700 s Codex trial: must not appear in the Claude > 600 s summary line.
    const longCodex = { ...longSingle, harness: "codex" as const, fixtureId: "r5-build-2" };

    assert.strictEqual(
      claudeLongTrialHandshakesLine([shortClaude, longCodex]),
      "Claude trials longer than 600 s (handshake count, Fable 2026-12-08 06:15 UTC): none.",
    );
    assert.strictEqual(
      claudeLongTrialHandshakesLine([shortClaude, longSingle, longMulti, longCodex]),
      "Claude trials longer than 600 s (handshake count, Fable 2026-12-08 06:15 UTC): r5-build-1 (700.0 s, 1 handshake), r4-build-link-1 (760.0 s, 2 handshakes).",
    );

    const report = renderReport([shortClaude, longSingle, longMulti, longCodex]);
    const [, claudeSection] = report.split("## claudeAgent");
    assert.isDefined(claudeSection);
    assert.include(
      claudeSection,
      "- Claude trials longer than 600 s (handshake count, Fable 2026-12-08 06:15 UTC): r5-build-1 (700.0 s, 1 handshake), r4-build-link-1 (760.0 s, 2 handshakes).",
    );
    assert.include(claudeSection, "| Handshakes |");
    assert.include(claudeSection, "| r5-build-1 | completed | m | v25 | s | 2 ms | 1 |");
    assert.include(claudeSection, "| r4-build-link-1 | completed | m | v25 | s | 2 ms | 2 |");
  });

  it("handles superseded attempts, missing boundaries, zero handshakes, and duplicate fixture trialIds (Sol S1/S2)", () => {
    const claudeFixture = (id: string) =>
      qualificationFixtures("claudeAgent").find((each) => each.id === id)!;

    // Sol S1: first attempt superseded at 300 s, replacement attempt ends at 755 s with 2nd handshake.
    seq = 0;
    const superseded = analyzeTrial(claudeFixture("r4-build-link-1"), {
      ...record(
        merge(
          opening(T0),
          [buildOpened(T0 + 5_000)],
          checkIns(T0 + 10_000, T0 + 300_000),
          [attemptEnded(T0 + 300_000)],
          [
            ev(
              "liveness",
              T0 + 305_000,
              { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
              { attemptId: "a2" },
            ),
          ],
          checkIns(T0 + 315_000, T0 + 750_000),
          [ev("action", T0 + 755_000, { itemKind: "attempt.ended" }, { attemptId: "a2" })],
        ),
      ),
      trialId: "r4-build-link-1-run1",
      harness: "claudeAgent",
    });
    assert.strictEqual(superseded.durationMs, 755_000);
    assert.strictEqual(superseded.durationKind, "complete");
    assert.strictEqual(superseded.handshakes, 2);

    // Sol S1: incomplete span (no terminal attempt.ended) -> observed lower bound.
    seq = 0;
    const incomplete = analyzeTrial(claudeFixture("r4-build-link-1"), {
      ...record(merge(opening(T0), [buildOpened(T0 + 5_000)], checkIns(T0 + 10_000, T0 + 650_000))),
      trialId: "r4-build-link-1-run2",
      harness: "claudeAgent",
    });
    assert.strictEqual(incomplete.durationMs, 650_000);
    assert.strictEqual(incomplete.durationKind, "lower_bound");
    assert.strictEqual(incomplete.handshakes, 1);

    // Sol S1: missing boundaries (no events at all) -> unknown duration.
    seq = 0;
    const missingBounds = analyzeTrial(claudeFixture("r4-build-link-2"), {
      ...record([]),
      trialId: "r4-build-link-2-empty",
      harness: "claudeAgent",
    });
    assert.isNull(missingBounds.durationMs);
    assert.strictEqual(missingBounds.durationKind, "unknown");
    assert.strictEqual(missingBounds.handshakes, 0);

    // Sol S1: closing-event-only record (no independent start boundary) -> unknown duration.
    seq = 0;
    const closingOnly = analyzeTrial(claudeFixture("r4-build-link-2"), {
      ...record([attemptEnded(T0 + 700_000)]),
      trialId: "r4-build-link-2-close-only",
      harness: "claudeAgent",
    });
    assert.isNull(closingOnly.durationMs);
    assert.strictEqual(closingOnly.durationKind, "unknown");
    assert.strictEqual(closingOnly.handshakes, 0);

    // Sol S1: long trial with zero recorded handshakes (e.g., handshake dropped/unrecorded).
    seq = 0;
    const zeroHandshakes = analyzeTrial(claudeFixture("r4-build-link-3"), {
      ...record(
        merge([buildOpened(T0)], checkIns(T0 + 10_000, T0 + 700_000), [
          buildClosed(T0 + 695_000),
          attemptEnded(T0 + 700_000),
        ]),
      ),
      trialId: "r4-build-link-3-zero",
      harness: "claudeAgent",
    });
    assert.strictEqual(zeroHandshakes.durationMs, 700_000);
    assert.strictEqual(zeroHandshakes.durationKind, "complete");
    assert.strictEqual(zeroHandshakes.handshakes, 0);

    const line = claudeLongTrialHandshakesLine([
      superseded,
      incomplete,
      missingBounds,
      closingOnly,
      zeroHandshakes,
    ]);
    assert.include(line, "r4-build-link-1 [r4-build-link-1-run1] (755.0 s, 2 handshakes)");
    assert.include(
      line,
      "r4-build-link-1 [r4-build-link-1-run2] (≥ 650.0 s, observed lower bound, 1 handshake)",
    );
    assert.include(
      line,
      "r4-build-link-2 [r4-build-link-2-empty] (duration unknown, 0 handshakes)",
    );
    assert.include(
      line,
      "r4-build-link-2 [r4-build-link-2-close-only] (duration unknown, 0 handshakes)",
    );
    assert.include(line, "r4-build-link-3 [r4-build-link-3-zero] (700.0 s, 0 handshakes)");

    const report = renderReport([superseded, incomplete]);
    assert.include(report, "| r4-build-link-1 [r4-build-link-1-run1]");
    assert.include(report, "| r4-build-link-1 [r4-build-link-1-run2]");

    // Sol S4: new Claude trials record effective builder settings; older saved records preserve theirs.
    const builderSettings = claudeBuilderSettingsSummary();
    assert.include(builderSettings, "BASH_DEFAULT_TIMEOUT_MS=1200000");
    assert.include(builderSettings, "BASH_MAX_TIMEOUT_MS=1200000");
    assert.include(builderSettings, "strictMcpConfig=true");
    assert.include(builderSettings, "--settings dropped");
    const legacy = { ...superseded, harnessSettings: "--settings <home>/claude-nohooks.json" };
    const current = { ...incomplete, harnessSettings: builderSettings };
    const mixedReport = renderReport([legacy, current]);
    assert.include(mixedReport, "--settings <home>/claude-nohooks.json");
    assert.include(mixedReport, builderSettings);
    assert.include(mixedReport, "Mixed harness settings (2)");
  });
});

describe("B1-20 steering checks (Fable 16:53, 17:17, 17:24)", () => {
  const trial = (steering: SteeringChecks | null) => {
    seq = 0;
    const events = merge(opening(T0), checkIns(T0 + 10_000, T0 + 300_000), [
      ev(
        "wait_opened",
        T0 + 5_000,
        {
          type: "wait_opened",
          waitId: "w",
          waitClass: "test_run",
          unblocker: "tests",
          ...TEST_RUN_FIXTURE,
        },
        { label: "npm test" },
      ),
      ev("wait_closed", T0 + 290_000, { type: "wait_closed", waitId: "w", outcome: "completed" }),
      attemptEnded(T0 + 300_000),
    ]);
    return analyzeTrial(testRunHang(), { ...record(events), steering });
  };
  const gap = (requestId: string | null, afterSequence: number, throughSequence: number) => ({
    cause: "thread-deleted",
    requestId,
    afterSequence,
    throughSequence,
  });

  it("voids a trial with an unheld Send for its request, and counts every check", () => {
    const analysis = trial({
      ...cleanSteering,
      unheldSends: [
        { requestId: "r", sequence: 40 },
        { requestId: "elsewhere", sequence: 41 },
        // After the trial's last sequence (90): not the trial's (Sol B6 S5).
        { requestId: "r", sequence: 91 },
      ],
      unrecordedAgentMessages: 2,
    });
    assert.deepStrictEqual(analysis.invalid, ["1 unheld Sends"]);
    assert.deepStrictEqual(analysis.steering, {
      unheldSends: 1,
      unrecordedAgentMessages: 2,
      gaps: 0,
      overlappingGaps: 0,
    });
    assert.include(
      renderReport([analysis]),
      "- Steering checks: 1 unheld Sends, 2 agent messages with no allowed send on record, 0 detection gaps (0 overlapping a trial); 0 trials without the check.",
    );
  });

  it("voids a trial that a gap of its request, or of none, overlaps by sequence", () => {
    // The trial's events run from 10 through 90; a gap covers (after, through].
    assert.deepStrictEqual(trial({ ...cleanSteering, gaps: [gap("r", 5, 10)] }).invalid, [
      "1 detection gaps overlap the trial",
    ]);
    assert.deepStrictEqual(trial({ ...cleanSteering, gaps: [gap(null, 89, 120)] }).invalid, [
      "1 detection gaps overlap the trial",
    ]);
    // Before the trial, after it, or another request's: no effect, but still counted (Sol B6 S2).
    const outside = trial({
      ...cleanSteering,
      gaps: [gap("r", 1, 9), gap(null, 90, 120), gap("elsewhere", 20, 30)],
    });
    assert.deepStrictEqual(outside.invalid, []);
    assert.include(renderReport([outside]), "3 detection gaps (0 overlapping a trial)");
  });

  it("voids a trial the scan had not read through, or with no scan at all", () => {
    assert.deepStrictEqual(trial({ ...cleanSteering, scanCovered: false }).invalid, [
      "the unheld-Send scan had not read through the trial",
    ]);
    const none = trial(null);
    assert.deepStrictEqual(none.invalid, ["steering's unheld-Send detection was not recorded"]);
    assert.include(renderReport([none]), "1 trials without the check");
  });
});

describe("B1-20 R3 display latency (Fable 16:59)", () => {
  const action = (at: number, label: string) =>
    ev("action", at, { type: "action", itemKind: "file_change" }, { label });
  // Server clock 1 s ahead of the page; the session starts at T0 + 5 s on the server clock.
  const session = (paints: ReadonlyArray<{ seq: number; at: number }>, endOffsetMs = 1_000) => ({
    setting: "headless Chromium 156, page in the foreground, pilot Mac",
    refusedPreflights: 1,
    start: { offsetMs: 1_000, uncertaintyMs: 20, at: T0 + 4_000 },
    end: { offsetMs: endOffsetMs, uncertaintyMs: 30, at: T0 + 109_000 },
    cutoffAt: T0 + 94_000,
    paintDeadlineAt: T0 + 104_000,
    paints,
  });
  const trial = () => {
    seq = 0;
    return merge(opening(T0), checkIns(T0 + 10_000, T0 + 90_000), [
      action(T0 + 20_000, "Edited a.ts"),
      action(T0 + 40_000, "Edited b.ts"),
    ]);
  };

  it("samples only events that change the panel, ending each at the first paint that reaches it", () => {
    const events = trial();
    const first = events.find((event) => event.label === "Edited a.ts")!;
    const second = events.find((event) => event.label === "Edited b.ts")!;
    // a.ts paints 300 ms after it was received (page clock is server minus 1 s); b.ts never does.
    const analysis = analyzeDisplay({
      ...record(events),
      display: session([{ seq: first.seq, at: first.receivedAt - 1_000 + 300 }]),
    })!;
    assert.strictEqual(analysis.status, "ok");
    // The opening's turn start is meaningful but before the session: excluded by time alone.
    assert.strictEqual(analysis.excluded, 1);
    assert.deepStrictEqual(analysis.samples, [
      { seq: first.seq, label: "Edited a.ts", receivedAt: first.receivedAt, latencyMs: 330 },
      { seq: second.seq, label: "Edited b.ts", receivedAt: second.receivedAt, latencyMs: null },
    ]);
    assert.deepStrictEqual(analysis.paintTrace, [{ seq: first.seq, at: first.receivedAt + 300 }]);

    // A paint after the grace deadline (page clock T0 + 104 s) cannot turn the miss into a hit.
    const late = analyzeDisplay({
      ...record(events),
      display: session([
        { seq: first.seq, at: first.receivedAt - 1_000 + 300 },
        { seq: second.seq, at: T0 + 105_000 },
      ]),
    })!;
    assert.strictEqual(late.samples[1]?.latencyMs, null);
    const summary = displaySummary([analysis]);
    assert.strictEqual(summary.misses, 1);
    assert.strictEqual(summary.p95Ms, Number.POSITIVE_INFINITY);
    assert.strictEqual(summary.refusedPreflights, 1);
  });

  it("counts a repeat of the same label, and reports each miss with its trace", () => {
    seq = 0;
    const events = merge(opening(T0), checkIns(T0 + 10_000, T0 + 90_000), [
      action(T0 + 20_000, "Edited a.ts"),
      action(T0 + 40_000, "Edited a.ts"),
    ]);
    const analysis = analyzeDisplay({ ...record(events), display: session([]) })!;
    assert.deepStrictEqual(
      analysis.samples.map((sample) => sample.label),
      ["Edited a.ts", "Edited a.ts"],
    );
    const report = renderReport([
      { ...analyzeTrial(fixture("r5-build-1"), record(events)), display: analysis },
    ]);
    assert.include(report, `R3 miss: r5-build-1 seq ${analysis.samples[1]!.seq} "Edited a.ts"`);
  });

  it("voids a session whose offset moved more than 250 ms, and refuses one never calibrated", () => {
    const events = trial();
    const moved = analyzeDisplay({ ...record(events), display: session([], 1_300) })!;
    assert.strictEqual(moved.status, "void");
    assert.deepStrictEqual(moved.samples, []);
    const refused = analyzeDisplay({
      ...record(events),
      display: {
        ...session([]),
        start: null,
        end: null,
        cutoffAt: null,
        paintDeadlineAt: null,
        refusedPreflights: 3,
      },
    })!;
    assert.strictEqual(refused.status, "refused");
    assert.strictEqual(analyzeDisplay(record(events)), null);
  });
});
