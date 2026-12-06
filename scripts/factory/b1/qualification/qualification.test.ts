import type { FactoryEvent } from "@t3tools/contracts";
import { FACTORY_STEP_DEADLINE_MS, FACTORY_WAIT_THRESHOLDS } from "@t3tools/shared/factoryActivity";
import { assert, describe, it } from "@effect/vitest";

import { fixtureHash } from "./driver.ts";
import { QUALIFICATION_FIXTURES, type QualificationFixture } from "./fixtures.ts";
import { analyzeTrial, renderReport, type TrialRecord } from "./report.ts";

const fixture = (id: string): QualificationFixture => {
  const found = QUALIFICATION_FIXTURES.find((each) => each.id === id);
  if (found === undefined) throw new Error(id);
  return found;
};

describe("B1-20 fixtures (register § 3.4)", () => {
  it("has the 20 + 20 composition per harness with deadlines from the signed thresholds", () => {
    const r4 = QUALIFICATION_FIXTURES.filter((each) => each.suite === "R4");
    const r5 = QUALIFICATION_FIXTURES.filter((each) => each.suite === "R5");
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
    assert.strictEqual(new Set(QUALIFICATION_FIXTURES.map((each) => each.id)).size, 40);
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
});
const merge = (...groups: ReadonlyArray<ReadonlyArray<FactoryEvent>>) =>
  groups
    .flat()
    .toSorted((left, right) => left.receivedAt - right.receivedAt || left.seq - right.seq)
    .map((event, index) => ({ ...event, seq: index + 1 }) as FactoryEvent);

describe("B1-20 report", () => {
  const testHang = fixture("r4-test-run-1");
  const openTest = (at: number) =>
    ev(
      "wait_opened",
      at,
      {
        type: "wait_opened",
        waitId: "w",
        waitClass: "test_run",
        unblocker: "tests",
        ...FACTORY_WAIT_THRESHOLDS.test_run,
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
    assert.include(renderReport([launch]), "0 of 0 valid trials with a false stall");
    const mixed = renderReport([launch, { ...launch, harnessSettings: "other" }]);
    assert.include(mixed, "Mixed harness settings (2)");
    assert.notInclude(mixed, "valid trials");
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

  it("asks for a rerun when a long edit stays under 60 s of silence", () => {
    seq = 0;
    const edit = (at: number) =>
      ev(
        "action",
        at,
        { type: "action", itemKind: "file_change" },
        { label: "Edited ledger-export.csv" },
      );
    const events = merge(
      opening(T0),
      checkIns(T0 + 10_000, T0 + 60_000),
      [edit(T0 + 45_000)],
      [attemptEnded(T0 + 60_000)],
    );
    const analysis = analyzeTrial(fixture("r5-edit-1"), record(events));
    assert.strictEqual(analysis.longestSilenceMs, 45_000);
    assert.strictEqual(analysis.rerunNeeded, true);
    assert.strictEqual(analysis.falseStalls.length, 0);
    assert.include(renderReport([analysis]), "0 of 0 valid trials with a false stall");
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
    const analysis = analyzeTrial(fixture("r5-edit-1"), record(events));
    assert.deepStrictEqual(analysis.invalid, ["no completed write of data/ledger-export.csv"]);
    assert.strictEqual(analysis.longestSilenceMs, null);
  });
});
