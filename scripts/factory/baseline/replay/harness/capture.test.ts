import { assert, describe, it } from "@effect/vitest";

import { type PmView, playUntil, playWithReconnect } from "../player.ts";
import { loadWorkerCaptures } from "../report.ts";
import { expectedOutcome, parsePsTime, probeVerdict, type WorkerCapture } from "./capture.ts";
import { SCENARIOS, type WaitStep } from "./scenarios.ts";

const captures = loadWorkerCaptures();
const byId = (id: string) => {
  const capture = captures.find((candidate) => candidate.id === id);
  if (capture === undefined) throw new Error(`no capture ${id}`);
  return capture;
};
/** Every whole second from the first receipt to the end of recording. */
const everySecond = (capture: WorkerCapture) => {
  const first = Math.ceil(Math.min(...capture.events.map((event) => event.received_at)) / 1000);
  return Array.from(
    { length: Math.floor(capture.end_ms / 1000) - first + 1 },
    (_, index) => (first + index) * 1000,
  );
};
const states = (capture: WorkerCapture) =>
  everySecond(capture).map((now) => ({ now, view: playUntil(capture, now) }));

describe("A gate live worker captures", () => {
  it("has one capture per preregistered scenario, with the scenario's expectations unchanged", () => {
    assert.deepStrictEqual(
      captures.map((capture) => capture.id).toSorted(),
      SCENARIOS.map((scenario) => scenario.id).toSorted(),
    );
    for (const scenario of SCENARIOS) {
      assert.deepStrictEqual(byId(scenario.id).expect, scenario.expect, scenario.id);
    }
  });

  it("shows each capture's preregistered PM state at 15, 30 and 120 seconds", () => {
    const problems = captures.flatMap((capture) =>
      capture.expect.flatMap((expectation) => {
        const view: PmView = playUntil(capture, capture.anchor_ms + expectation.at_s * 1000);
        const where = `${capture.id} at ${expectation.at_s}s`;
        return [
          ...(expectation.states.includes(view.state)
            ? []
            : [`${where}: state ${view.state}, expected ${expectation.states.join(" or ")}`]),
          ...(expectation.waiting_on === undefined || view.waiting_on === expectation.waiting_on
            ? []
            : [`${where}: waiting on ${view.waiting_on}`]),
          ...(expectation.last_action === undefined || view.last_action === expectation.last_action
            ? []
            : [`${where}: last action ${view.last_action}`]),
        ];
      }),
    );
    assert.deepStrictEqual(problems, []);
  });

  it("matches uninterrupted playback after a reconnect halfway", () => {
    for (const capture of captures) {
      const halfway = capture.end_ms / 2;
      for (const now of everySecond(capture).filter((time) => time >= halfway)) {
        assert.deepStrictEqual(
          playWithReconnect(capture, halfway, now),
          playUntil(capture, now),
          `${capture.id} at ${now}`,
        );
      }
    }
  });

  it("never shows a false stall during healthy quiet work or GUI interaction", () => {
    for (const id of ["public-workloads", "quiet-build", "gui-interaction"]) {
      const stalls = states(byId(id)).filter(
        ({ view }) => view.state === "appears_stuck" || view.state === "contact_lost",
      );
      assert.deepStrictEqual(stalls, [], id);
    }
  });

  it("flags the hung test run within 120 s of its deadline while contact holds", () => {
    const capture = byId("hung-worker");
    const opened = capture.events.find((event) => event.wait?.id === "hung-tests");
    assert.isDefined(opened);
    const deadline = (opened?.received_at ?? 0) + (opened?.wait?.deadline_ms ?? 0);
    const views = states(capture);
    const flagged = views.find(({ view }) => view.state === "appears_stuck");
    assert.isDefined(flagged);
    assert.isAtMost((flagged?.now ?? Infinity) - deadline, 120_000);
    assert.isFalse(views.some(({ view }) => view.state === "contact_lost"));
  });

  it("loses contact with the killed runner 30 s after its last check-in", () => {
    const capture = byId("dead-worker");
    const killedAt = capture.runner_killed_at_ms ?? 0;
    assert.isTrue(capture.events.every((event) => event.received_at <= killedAt));
    const lastCheckIn = Math.max(
      ...capture.events.filter((event) => event.kind === "liveness").map((e) => e.received_at),
    );
    assert.notStrictEqual(playUntil(capture, lastCheckIn + 29_999).state, "contact_lost");
    assert.strictEqual(playUntil(capture, lastCheckIn + 30_000).state, "contact_lost");
  });

  it("ends every wait the way its step expects", () => {
    for (const capture of captures) {
      const steps = SCENARIOS.find((scenario) => scenario.id === capture.id)?.steps ?? [];
      for (const event of capture.events.filter((e) => e.kind === "wait_closed")) {
        const step = steps.find((s): s is WaitStep => s.kind === "wait" && s.id === event.wait_id);
        assert.isDefined(step, `${capture.id} ${event.wait_id}`);
        if (step === undefined) continue;
        assert.strictEqual(event.label, `wait: ${step.unblocker} ${expectedOutcome(step)}`);
      }
    }
  });

  it("repeats one failure signature in the verify-build loop", () => {
    const signatures = byId("verify-build-loop").events.flatMap((event) =>
      event.failure_signature === undefined ? [] : [event.failure_signature],
    );
    assert.isAtLeast(signatures.length, 3);
    assert.strictEqual(new Set(signatures).size, 1);
  });

  it("keeps only scenario labels and structural fields, no path or process output", () => {
    const allowed = new Set([
      "check-in",
      ...SCENARIOS.flatMap((scenario) =>
        scenario.steps.flatMap((step) => {
          if (step.kind === "action") return [step.label];
          if (step.kind !== "wait") return [];
          return [
            step.started,
            step.done,
            `wait: ${step.unblocker}`,
            `wait: ${step.unblocker} stopped`,
            ...[0, 1, 2].map((code) => `wait: ${step.unblocker} exit ${code}`),
          ];
        }),
      ),
    ]);
    const gui = /^(gui: (open app|screenshot|click counter)|evidence: counter (reads \d+|wrong))$/;
    for (const capture of captures) {
      for (const event of capture.events) {
        assert.isTrue(allowed.has(event.label) || gui.test(event.label), event.label);
        if (event.failure_signature !== undefined) {
          assert.match(event.failure_signature, /^test_run:[0-9a-f]{12}$/);
        }
      }
      assert.notMatch(JSON.stringify(capture), /\/(Users|private|tmp|home|var)\//);
    }
  });

  it("parses ps CPU time and judges probe progress", () => {
    assert.strictEqual(parsePsTime("0:01.50"), 1_500);
    assert.strictEqual(parsePsTime("1:02:03.04"), 3_723_040);
    assert.strictEqual(parsePsTime("2-00:00:01.00"), 172_801_000);
    const base = { cpu_ms: 1_000, output_bytes: 10 };
    assert.strictEqual(probeVerdict(base, { cpu_ms: 1_999, output_bytes: 10 }), "no_progress");
    assert.strictEqual(probeVerdict(base, { cpu_ms: 2_000, output_bytes: 10 }), "progress");
    assert.strictEqual(probeVerdict(base, { cpu_ms: 1_000, output_bytes: 11 }), "progress");
  });
});
